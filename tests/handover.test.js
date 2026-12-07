import assert from 'node:assert/strict';
import test from 'node:test';
import { closeCustody, closeEntrustment } from '../exchange/wire.js';
import {
  accept, authorized, connect, entrust, grant, handedOver, issue, NOW, offer, pair,
  prepare, relayed,
} from './fixture.js';

function send(env, overrides = {}) {
  issue(env.lab);
  return offer(env.lab, prepare(env.lab, 1, overrides).message);
}

function deliver(env, relay, message, overrides = {}) {
  const result = handedOver(env, relay, message, overrides);
  return { ...result, accepted: accept(env, result.delivery) };
}

test('受托保管与正式收取分开，接诊方采用后才成为送达', (t) => {
  const env = pair(t);
  authorized(env);
  const relay = relayed(env);
  const sent = send(env);
  const { held, courierAck } = handedOver(env, relay, sent.message);
  assert.equal(held.state, 'HELD');
  assert.equal(courierAck.state, 'CUSTODY');
  assert.equal(env.lab.outgoingDetail({ message: sent.message }).state, 'OFFERED');
  assert.throws(() => env.hospital.report({ peer: 'lab', report: 'report-a' }), { code: 'UNKNOWN_REPORT' });
  assert.equal(env.lab.handoverStatus({ message: sent.message }).receipt, null);
  const delivered = relay.relay({ message: sent.message });
  const received = accept(env, delivered);
  assert.equal(received.outcome, 'APPLIED');
  assert.equal(received.via, 'RELAY');
  assert.equal(received.courier, 'relay');
  assert.equal(env.hospital.report({ peer: 'lab', report: 'report-a' }).sourceMessage, sent.message);
  const acknowledged = env.lab.acknowledge(received.receipt);
  assert.equal(acknowledged.state, 'DELIVERED');
  assert.equal(acknowledged.handover.responsibility, 'COURIER_CUSTODY');
  assert.equal(acknowledged.handover.custodyHash, held.custodyHash);
  assert.equal(env.lab.handoverStatus({ message: sent.message }).state, 'DELIVERED');
  const recipient = env.hospital.handoverStatus({ message: sent.message });
  assert.equal(recipient.adopted.version, 1);
  assert.equal(recipient.lastCustodian, 'relay');
  assert.equal(env.lab.verify().handover.entangled, 1);
  assert.equal(env.lab.verify().handover.custodied, 1);
  assert.equal(env.hospital.verify().receive.applied, 1);
  assert.equal(relay.verify().handover.held, 1);
});

test('中继未交接时发送方仍可经恢复的直达路径再次提供，医院只正式采用一次', (t) => {
  const env = pair(t);
  authorized(env);
  const relay = relayed(env);
  const sent = send(env);
  const { entrusted, packet, held } = handedOver(env, relay, sent.message);
  env.lab.custodyAck({ custody: held.custody });
  // 中继失联，未送达接诊方。
  env.advance();
  const status = env.lab.handoverStatus({ message: sent.message });
  assert.equal(status.state, 'CUSTODY');
  assert.equal(status.lastCustodian, 'relay');
  assert.equal(status.continuable, true);
  // 中继确实持有所托原件，但发送方决定改用直达路径。
  assert.equal(relay.handoverStatus({ message: sent.message }).state, 'HELD');
  const recovered = env.lab.recover({ message: sent.message });
  assert.deepEqual(recovered.packet, packet);
  assert.equal(env.lab.handoverStatus({ message: sent.message }).phase, 'DIRECT');
  // 已恢复直达后的重复恢复不产生新记录。
  assert.deepEqual(env.lab.recover({ message: sent.message }).packet, packet);
  const direct = env.hospital.receive(env.lab.transfer({ message: sent.message }).packet);
  assert.equal(direct.outcome, 'APPLIED');
  assert.equal(direct.via, 'DIRECT');
  assert.equal(direct.courier, null);
  assert.equal(env.lab.acknowledge(direct.receipt).state, 'DELIVERED');
  assert.equal(env.hospital.grants()[0].used, 1);
  assert.equal(env.hospital.timeline({ referral: 'referral-a', peer: 'lab' }).length, 1);
  assert.equal(env.hospital.handoverStatus({ message: sent.message }).adopted.version, 1);
  assert.equal(env.lab.verify().send.delivered, 1);
});

test('验收声明确实对应原件，不能挪用于另一件或另一家医院', (t) => {
  const env = pair(t);
  authorized(env);
  const relay = relayed(env);
  issue(env.lab);
  issue(env.lab, 1);
  const first = prepare(env.lab, 1);
  const second = prepare(env.lab, 2);
  const one = offer(env.lab, first.message);
  const two = offer(env.lab, second.message);
  const entrusted = entrust(env, first.message);
  const held = relay.custody({ packet: one.packet, entrustment: entrusted.entrustment });
  // 另一件原件不能借用这份受托声明取得保管凭据。
  assert.throws(() => relay.custody({ packet: two.packet, entrustment: entrusted.entrustment }),
    { code: 'HANDOVER_MISMATCH' });
  assert.equal(held.packetHash, held.custody.body.packetHash);
  const delivery = relay.relay({ message: first.message });
  assert.throws(() => env.hospital.accept({
    packet: two.packet, entrustment: delivery.entrustment, custody: delivery.custody,
  }), { code: 'HANDOVER_MISMATCH' });
  const foreign = closeEntrustment({
    recipient: 'other-hospital', courier: 'relay', message: first.message,
    packetHash: held.custody.body.packetHash, starts: NOW, ends: NOW + 60_000,
  }, env.endpoints.lab);
  assert.throws(() => env.hospital.accept({
    packet: delivery.packet, entrustment: foreign, custody: delivery.custody,
  }), { code: 'ROUTE' });
  const forged = closeCustody({
    sender: 'lab', recipient: 'hospital', message: first.message, packetHash: held.custody.body.packetHash,
    starts: NOW, ends: NOW + 60_000, takenAt: NOW,
  }, env.endpoints.unknown);
  assert.throws(() => env.hospital.accept({
    packet: delivery.packet, entrustment: delivery.entrustment, custody: forged,
  }), { code: 'ROUTE' });
  // 原件本身仍可经该受托路径正式采用。
  const received = accept(env, delivery);
  assert.equal(received.outcome, 'APPLIED');
  assert.equal(received.courier, 'relay');
});

test('正式回执晚于保管凭据到达时以医院正式回执为准，责任与采用可分别核对', (t) => {
  const env = pair(t);
  authorized(env);
  const relay = relayed(env);
  const sent = send(env);
  const { held, courierAck } = handedOver(env, relay, sent.message);
  env.lab.custodyAck({ custody: held.custody });
  const delivered = relay.relay({ message: sent.message });
  const received = accept(env, delivered);
  env.advance();
  // 中继的保管凭据继续保存在发送侧，但不代表送达；直到医院回执登记才成为送达。
  assert.equal(env.lab.handoverStatus({ message: sent.message }).state, 'CUSTODY');
  const acknowledged = env.lab.acknowledge(received.receipt);
  assert.equal(acknowledged.state, 'DELIVERED');
  assert.equal(env.lab.handoverStatus({ message: sent.message }).receipt.outcome, 'APPLIED');
  assert.equal(env.lab.handoverStatus({ message: sent.message }).custodyHash, courierAck.custodyHash);
  // 同一原件重复到达只确认一次采用，转运责任仍归受托方。
  assert.deepEqual(env.hospital.receive(delivered.packet).receipt, received.receipt);
  assert.equal(env.hospital.grants()[0].used, 1);
  assert.equal(env.hospital.handoverStatus({ message: sent.message }).adopted.version, 1);
});

test('授权到期或被停用时查询最后可核验的保管人与可继续状态', (t) => {
  const env = pair(t);
  authorized(env);
  const relay = relayed(env);
  const sent = send(env);
  const { held } = handedOver(env, relay, sent.message);
  env.lab.custodyAck({ custody: held.custody });
  const expires = env.lab.handoverStatus({ message: sent.message }).ends;
  env.advance(expires - env.now() + 1);
  const stopped = env.lab.handoverStatus({ message: sent.message });
  assert.equal(stopped.state, 'EXPIRED');
  assert.equal(stopped.lastCustodian, 'relay');
  assert.equal(stopped.continuable, false);
  assert.throws(() => relay.relay({ message: sent.message }), { code: 'HANDOVER_WINDOW' });
  assert.equal(relay.handoverStatus({ message: sent.message }).transferable, false);
});

test('转运资格在交接未完结时被停用，仍可查到最后保管人且不可再送达', (t) => {
  const env = pair(t);
  authorized(env);
  const relay = relayed(env);
  const sent = send(env);
  const { held } = handedOver(env, relay, sent.message);
  env.lab.custodyAck({ custody: held.custody });
  const disabled = env.lab.trusteeDisable({ institution: 'relay', reason: '转运资格暂停' });
  assert.equal(disabled.stopped, 1);
  const view = env.lab.handoverStatus({ message: sent.message });
  assert.equal(view.state, 'TRUSTEE_DISABLED');
  assert.equal(view.phase, 'SUSPENDED');
  assert.equal(view.lastCustodian, 'relay');
  assert.equal(view.relayAvailable, false);
  assert.equal(view.directAvailable, true);
  assert.equal(view.continuable, true);
  assert.equal(view.custodyHash, held.custodyHash);
  // 受托方本地若也未再登记本机构，则不能继续办理；但其保管凭据仍可核验。
  relay.disable({ institution: 'lab', reason: '通道停用' });
  assert.throws(() => relay.relay({ message: sent.message }), { code: 'PEER_DISABLED' });
  const status = relay.handoverStatus({ message: sent.message });
  assert.equal(status.state, 'HELD');
  assert.equal(status.transferable, true);
  // 停用不影响接诊医院最终采用同一原件，也不改变转运责任的记录。
  const delivery = env.lab.recover({ message: sent.message }).packet;
  const accepted = env.hospital.receive(delivery);
  assert.equal(accepted.outcome, 'APPLIED');
  // 医院侧未见过任何受托凭据，只有送方与受托方留有转运责任记录。
  assert.equal(env.hospital.handoverStatus({ message: sent.message }).lastCustodian, null);
  assert.equal(env.lab.handoverStatus({ message: sent.message }).lastCustodian, 'relay');
});

test('恢复直达要求仍有合法送发依据，中继不能被当作接诊方', (t) => {
  const env = pair(t);
  authorized(env);
  const relay = relayed(env);
  const sent = send(env);
  handedOver(env, relay, sent.message);
  env.lab.recover({ message: sent.message });
  env.hospital.withdraw({ id: 'permission', direction: 'in', reason: '本地授权撤回' });
  env.advance();
  const late = env.hospital.receive(env.lab.transfer({ message: sent.message }).packet);
  assert.equal(late.outcome, 'REJECTED');
  assert.equal(late.reason, 'GRANT_WITHDRAWN');
  assert.equal(env.lab.acknowledge(late.receipt).state, 'REJECTED');
  assert.equal(env.hospital.handoverStatus({ message: sent.message }).adopted, null);
  // 发送授权撤回后不能再恢复或再次提供。
  env.lab.withdraw({ id: 'permission', direction: 'out', reason: '发送授权撤回' });
  assert.throws(() => env.lab.recover({ message: sent.message }), { code: 'GRANT_WITHDRAWN' });
});

test('未事先登记的受托机构不能保管，接诊医院本身不能作为中继', (t) => {
  const env = pair(t);
  connect(env);
  env.lab.grant(grant());
  const stray = env.open('unknown');
  stray.connect(env.lab.card());
  issue(env.lab);
  const sent = offer(env.lab, prepare(env.lab).message);
  assert.throws(() => env.lab.trusteeAdd(env.hospital.card()), { code: 'ROUTE' });
  assert.throws(() => env.lab.entrust({
    message: sent.message, courier: 'hospital', starts: NOW, ends: NOW + 60_000,
  }), { code: 'UNKNOWN_TRUSTEE' });
  assert.throws(() => env.lab.entrust({
    message: sent.message, courier: 'other-hospital', starts: NOW, ends: NOW + 60_000,
  }), { code: 'UNKNOWN_TRUSTEE' });
  // 即便受托方自行保管，接诊医院也不会接受未事先登记的转运方。
  const foreign = closeEntrustment({
    recipient: 'hospital', courier: 'other-hospital', message: sent.message,
    packetHash: env.lab.outgoingDetail({ message: sent.message }).packetHash,
    starts: NOW, ends: NOW + 60_000,
  }, env.endpoints.lab);
  const held = stray.custody({ packet: sent.packet, entrustment: foreign });
  const delivery = stray.relay({ message: sent.message });
  assert.throws(() => env.hospital.accept({
    packet: delivery.packet, entrustment: delivery.entrustment, custody: delivery.custody,
  }), { code: 'UNKNOWN_TRUSTEE' });
  assert.equal(env.lab.verify().handover.entangled, 0);
  assert.equal(held.state, 'HELD');
  // 未经中继的普通收发仍按普通路径办理（医院尚未登记本机构接收许可，先暂存）。
  const direct = env.hospital.receive(sent.packet);
  assert.equal(direct.outcome, 'DEFERRED');
  assert.equal(direct.reason, 'UNKNOWN_GRANT');
  assert.equal(direct.via, 'DIRECT');
  assert.equal(direct.courier, null);
});
