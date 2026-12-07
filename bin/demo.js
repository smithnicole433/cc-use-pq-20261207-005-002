import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExchangeDesk } from '../desk/clinic.js';
import { newIdentity } from '../exchange/wire.js';

function setup(path) {
  const identities = {
    lab: newIdentity('demo-lab'),
    hospital: newIdentity('demo-hospital'),
    relay: newIdentity('demo-relay'),
  };
  let now = 1_800_000_000_000;
  const open = (name) => new ExchangeDesk(join(path, name + '.sqlite'), identities[name], { clock: () => now });
  return { identities, open, advance: () => { now += 1000; }, get now() { return now; } };
}

function signReport(desk, expectedVersion, summary) {
  return desk.issue({
    report: 'demo-report',
    referral: 'demo-referral',
    subject: 'person-token',
    expectedVersion,
    content: { kind: 'synthetic-lab-summary', summary },
  });
}

function exchange(directory) {
  const environment = setup(directory);
  const lab = environment.open('lab');
  const relay = environment.open('relay');
  let hospital = environment.open('hospital');
  try {
    lab.connect(hospital.card());
    hospital.connect(lab.card());
    relay.connect(lab.card());
    relay.connect(hospital.card());
    lab.trusteeAdd(relay.card());
    hospital.trusteeAdd(relay.card());
    const access = {
      id: 'test-consult',
      referral: 'demo-referral',
      subject: 'person-token',
      purpose: 'consultation',
      starts: environment.now - 1000,
      ends: environment.now + 60_000,
      allowance: 2,
    };
    lab.grant({ ...access, peer: hospital.card().institution, direction: 'out' });
    hospital.grant({ ...access, peer: lab.card().institution, direction: 'in' });
    const deliveryAccess = {
      ...access, id: 'test-delivery', allowance: 2,
      starts: environment.now - 1000, ends: environment.now + 500_000,
    };
    lab.grant({ ...deliveryAccess, peer: hospital.card().institution, direction: 'out' });
    hospital.grant({ ...deliveryAccess, peer: lab.card().institution, direction: 'in' });
    const issued = signReport(lab, 0, '示例原始结论');
    signReport(lab, 1, '示例补充说明');

    const first = lab.prepare({ grantId: access.id, report: issued.report, version: 1, ttlMs: 30_000 });
    const second = lab.prepare({ grantId: access.id, report: issued.report, version: 2, ttlMs: 30_000 });
    const late = lab.offer({ message: second.message });
    assert.equal(JSON.stringify(late.packet).includes('示例补充说明'), false);
    const pending = hospital.receive(late.packet);
    assert.equal(pending.reason, 'PREDECESSOR_MISSING');
    assert.equal(lab.acknowledge(pending.receipt).state, 'DEFERRED');
    hospital.close();
    hospital = null;
    hospital = environment.open('hospital');
    environment.advance();

    const earlier = hospital.receive(lab.offer({ message: first.message }).packet);
    assert.equal(earlier.outcome, 'APPLIED');
    assert.equal(lab.acknowledge(earlier.receipt).state, 'DELIVERED');
    const current = hospital.retry({ peer: lab.card().institution, message: second.message });
    assert.equal(current.outcome, 'APPLIED');
    assert.equal(lab.acknowledge(current.receipt).state, 'DELIVERED');
    assert.deepEqual(hospital.receive(late.packet).receipt, current.receipt);
    const report = hospital.report({ peer: lab.card().institution, report: issued.report });
    assert.equal(report.version, 2);

    const stopped = lab.withdraw({ id: access.id, direction: 'out', reason: '示例办理完成' });
    assert.equal(stopped.stopped, 0);

    // 受托转交：实验室把补充报告交给地区中继保管，中继送达后医院正式收取，
    // 实验室仍要等到医院自己的回执才记为送达，并保留转运责任。
    signReport(lab, 2, '示例第三次说明');
    const supplement = lab.prepare({ grantId: deliveryAccess.id, report: issued.report, version: 3, ttlMs: 30_000 });
    const transferred = lab.offer({ message: supplement.message });
    const entitlement = lab.entrust({
      message: supplement.message, courier: 'demo-relay',
      starts: environment.now, ends: environment.now + 10_000,
    });
    const paid = relay.custody({ packet: transferred.packet, entrustment: entitlement.entrustment });
    const custodyRecord = lab.custodyAck({ custody: paid.custody });
    assert.equal(custodyRecord.state, 'CUSTODY');
    assert.equal(lab.outgoingDetail({ message: supplement.message }).state, 'OFFERED');
    const handed = relay.relay({ message: supplement.message });
    const relayed = hospital.accept({
      packet: handed.packet, entrustment: handed.entrustment, custody: handed.custody,
    });
    const receipted = lab.acknowledge(relayed.receipt);
    assert.equal(receipted.handover.responsibility, 'COURIER_CUSTODY');
    assert.equal(hospital.timeline({ referral: 'demo-referral', peer: lab.card().institution }).length, 3);

    // 中继失联未交接：实验室经恢复的直达路径再次提供同一原件，医院只正式采用一次。
    signReport(lab, 3, '示例第四次说明');
    const stranded = lab.prepare({ grantId: deliveryAccess.id, report: issued.report, version: 4, ttlMs: 30_000 });
    const strandedPacket = lab.offer({ message: stranded.message });
    const strandedEntitlement = lab.entrust({
      message: stranded.message, courier: 'demo-relay',
      starts: environment.now, ends: environment.now + 10_000,
    });
    relay.custody({ packet: strandedPacket.packet, entrustment: strandedEntitlement.entrustment });
    environment.advance();
    assert.equal(lab.handoverStatus({ message: stranded.message }).continuable, true);
    const recovered = lab.recover({ message: stranded.message });
    assert.equal(recovered.packet.ciphertext, strandedPacket.packet.ciphertext);
    const direct = hospital.receive(lab.transfer({ message: stranded.message }).packet);
    assert.equal(direct.via, 'DIRECT');
    assert.equal(lab.acknowledge(direct.receipt).state, 'DELIVERED');
    assert.equal(hospital.grants().find((entry) => entry.id === 'test-delivery').used, 2);
    assert.equal(hospital.timeline({ referral: 'demo-referral', peer: lab.card().institution }).length, 4);

    return {
      firstReceivingDecision: pending.reason,
      repairedReportVersion: report.version,
      deliveredVersions: lab.outgoing({ state: 'DELIVERED' }).map((entry) => entry.version).sort(),
      relayedResponsibility: receipted.handover,
      strandedContinuation: lab.handoverStatus({ message: stranded.message }),
      receiverAudit: hospital.verify(),
      senderAudit: lab.verify(),
      courierAudit: relay.verify(),
    };
  } finally {
    lab.close();
    relay.close();
    hospital?.close();
  }
}

const directory = mkdtempSync(join(tmpdir(), 'clinical-exchange-demo-'));
try {
  console.log(JSON.stringify(exchange(directory), null, 2));
} finally {
  rmSync(directory, { force: true, recursive: true });
}
