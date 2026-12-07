import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newIdentity } from '../exchange/wire.js';

const NOW = Date.now();

function command(directory, name, method, input) {
  const args = ['--no-warnings', 'bin/desk.js', '--db', join(directory, name + '.sqlite'),
    '--identity', join(directory, name + '.json'), method];
  const result = spawnSync(process.execPath, input === undefined ? args : [...args, '-'],
    { encoding: 'utf8', input: input === undefined ? undefined : JSON.stringify(input) });
  return result;
}

function execute(directory, name, method, input) {
  const result = command(directory, name, method, input);
  assert.equal(result.status, 0, `${method}: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

function denied(directory, name, method, input) {
  const result = command(directory, name, method, input);
  assert.equal(result.status, 1, `${method} 应被拒绝`);
  return JSON.parse(result.stderr);
}

test('命令行按受托流程办理保管、送达、取件与回签，并区分转运责任和正式采用', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'clinical-desk-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const parties = ['lab', 'hospital', 'relay'];
  const identities = {
    lab: newIdentity('lab'),
    hospital: newIdentity('hospital'),
    relay: newIdentity('relay'),
  };
  for (const party of parties) {
    writeFileSync(join(directory, party + '.json'), JSON.stringify(identities[party]), { mode: 0o600 });
  }
  const card = (party) => {
    const { institution, signPublic, boxPublic } = identities[party];
    return { institution, signPublic, boxPublic };
  };

  execute(directory, 'lab', 'peer-add', card('hospital'));
  execute(directory, 'hospital', 'peer-add', card('lab'));
  execute(directory, 'relay', 'peer-add', card('lab'));
  execute(directory, 'relay', 'peer-add', card('hospital'));
  execute(directory, 'lab', 'trustee-add', card('relay'));
  execute(directory, 'hospital', 'trustee-add', card('relay'));
  assert.equal(execute(directory, 'lab', 'trustees').length, 1);

  const base = { referral: 'referral-a', subject: 'case-token', purpose: 'consultation',
    starts: NOW - 60000, ends: NOW + 30 * 60_000 };
  execute(directory, 'lab', 'grant-add',
    { ...base, id: 'permission', direction: 'out', peer: 'hospital', allowance: 1 });
  execute(directory, 'hospital', 'grant-add',
    { ...base, id: 'permission', direction: 'in', peer: 'lab', allowance: 1 });
  execute(directory, 'lab', 'issue', {
    report: 'report-a', referral: 'referral-a', subject: 'case-token', expectedVersion: 0,
    content: { kind: 'synthetic-lab-summary', summary: '合成结论' },
  });
  const prepared = execute(directory, 'lab', 'prepare',
    { grantId: 'permission', report: 'report-a', version: 1, ttlMs: 30_000 });
  const offered = execute(directory, 'lab', 'offer', { message: prepared.message });
  const entrusted = execute(directory, 'lab', 'entrust',
    { message: prepared.message, courier: 'relay', starts: NOW, ends: NOW + 5 * 60_000 });
  const held = execute(directory, 'relay', 'custody',
    { packet: offered.packet, entrustment: entrusted.entrustment });
  assert.equal(held.state, 'HELD');
  const recorded = execute(directory, 'lab', 'custody-ack', { custody: held.custody });
  assert.equal(recorded.state, 'CUSTODY');
  assert.equal(recorded.lastCustodian, 'relay');
  const relayed = execute(directory, 'relay', 'relay', { message: prepared.message });
  const accepted = execute(directory, 'hospital', 'accept', {
    packet: relayed.packet, entrustment: relayed.entrustment, custody: relayed.custody,
  });
  assert.equal(accepted.outcome, 'APPLIED');
  assert.equal(accepted.via, 'RELAY');
  assert.equal(accepted.courier, 'relay');
  const acknowledged = execute(directory, 'lab', 'ack', { ...accepted.receipt, protocol: 'referral-receipt/1' });
  assert.equal(acknowledged.state, 'DELIVERED');
  assert.equal(acknowledged.handover.responsibility, 'COURIER_CUSTODY');
  const status = execute(directory, 'lab', 'handover', { message: prepared.message });
  assert.equal(status.state, 'DELIVERED');
  assert.equal(status.lastCustodian, 'relay');
  const view = execute(directory, 'hospital', 'handover', { message: prepared.message });
  assert.equal(view.adopted.version, 1);
  assert.equal(execute(directory, 'lab', 'verify').handover.custodied, 1);
  assert.equal(execute(directory, 'hospital', 'verify').receive.applied, 1);
  assert.equal(execute(directory, 'relay', 'verify').handover.held, 1);
  // 医院只正式采用一次。
  const duplicate = execute(directory, 'hospital', 'accept', {
    packet: relayed.packet, entrustment: relayed.entrustment, custody: relayed.custody,
  });
  assert.equal(duplicate.outcome, 'APPLIED');
  assert.deepEqual(duplicate.receipt, accepted.receipt);
  assert.equal(execute(directory, 'hospital', 'grants')[0].used, 1);
});

test('命令行拒绝为另一件或另一目标医院签发有效转交授权', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'clinical-desk-cli-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const identities = { lab: newIdentity('lab'), hospital: newIdentity('hospital'), other: newIdentity('other') };
  for (const [name, identity] of Object.entries(identities)) {
    writeFileSync(join(directory, name + '.json'), JSON.stringify(identity), { mode: 0o600 });
  }
  const card = (name) => {
    const { institution, signPublic, boxPublic } = identities[name];
    return { institution, signPublic, boxPublic };
  };
  execute(directory, 'lab', 'peer-add', card('hospital'));
  execute(directory, 'lab', 'trustee-add', card('other'));
  execute(directory, 'other', 'peer-add', card('lab'));
  const base = { referral: 'referral-a', subject: 'case-token', purpose: 'consultation',
    starts: NOW - 60000, ends: NOW + 30 * 60_000 };
  execute(directory, 'lab', 'grant-add',
    { ...base, id: 'permission', direction: 'out', peer: 'hospital', allowance: 2 });
  execute(directory, 'hospital', 'peer-add', card('lab'));
  execute(directory, 'hospital', 'grant-add',
    { ...base, id: 'permission', direction: 'in', peer: 'lab', allowance: 2 });
  execute(directory, 'lab', 'issue', {
    report: 'report-a', referral: 'referral-a', subject: 'case-token', expectedVersion: 0,
    content: { kind: 'synthetic-lab-summary', summary: '合成结论' },
  });
  execute(directory, 'lab', 'issue', {
    report: 'report-a', referral: 'referral-a', subject: 'case-token', expectedVersion: 1,
    content: { kind: 'synthetic-lab-summary', summary: '补充结论' },
  });
  const first = execute(directory, 'lab', 'prepare',
    { grantId: 'permission', report: 'report-a', version: 1, ttlMs: 30_000 });
  const second = execute(directory, 'lab', 'prepare',
    { grantId: 'permission', report: 'report-a', version: 2, ttlMs: 30_000 });
  // 接诊医院本身不能作为中继（未登记为受托方）。
  assert.equal(denied(directory, 'lab', 'entrust',
    { message: first.message, courier: 'hospital', starts: NOW, ends: NOW + 5 * 60_000 }).code,
  'UNKNOWN_TRUSTEE');
  const one = execute(directory, 'lab', 'offer', { message: first.message });
  const two = execute(directory, 'lab', 'offer', { message: second.message });
  const entrusted = execute(directory, 'lab', 'entrust',
    { message: first.message, courier: 'other', starts: NOW, ends: NOW + 5 * 60_000 });
  // 另一件不能借用这份声明确认保管。
  assert.equal(denied(directory, 'other', 'custody',
    { packet: two.packet, entrustment: entrusted.entrustment }).code, 'HANDOVER_MISMATCH');
  const held = execute(directory, 'other', 'custody',
    { packet: one.packet, entrustment: entrusted.entrustment });
  const delivered = execute(directory, 'other', 'relay', { message: first.message });
  // 未在接诊医院登记的受托方不能送达。
  execute(directory, 'hospital', 'peer-add', card('lab'));
  assert.equal(denied(directory, 'hospital', 'accept',
    { packet: delivered.packet, entrustment: delivered.entrustment, custody: delivered.custody }).code,
  'UNKNOWN_TRUSTEE');
  assert.equal(execute(directory, 'other', 'verify').handover.held, 1);
  assert.equal(held.message, first.message);
  // 接诊医院改为直达时也只采用同一原件一次。
  const recovered = execute(directory, 'lab', 'recover', { message: first.message });
  assert.deepEqual(recovered.packet.header, one.packet.header);
  assert.equal(recovered.packet.ciphertext, one.packet.ciphertext);
  assert.equal(denied(directory, 'hospital', 'accept',
    { packet: delivered.packet, entrustment: delivered.entrustment, custody: delivered.custody }).code,
  'UNKNOWN_TRUSTEE');
  const direct = execute(directory, 'hospital', 'receive', recovered.packet);
  assert.equal(direct.outcome, 'APPLIED');
  assert.equal(direct.via, 'DIRECT');
  const transferred = execute(directory, 'lab', 'transfer', { message: first.message });
  assert.equal(transferred.packet.ciphertext, one.packet.ciphertext);
  assert.equal(transferred.packetHash, recovered.packetHash);
  assert.equal(execute(directory, 'hospital', 'grants')[0].used, 1);
  // 只为这一件、这一目标医院签发的转交证明不能挪用：另一件得到各自的授权。
  const secondEntrustment = execute(directory, 'lab', 'entrust',
    { message: second.message, courier: 'other', starts: NOW, ends: NOW + 5 * 60_000 });
  assert.notEqual(secondEntrustment.entrustment.body.message, entrusted.entrustment.body.message);
  assert.equal(secondEntrustment.entrustment.body.recipient, 'hospital');
  assert.deepEqual(execute(directory, 'lab', 'handovers').map((entry) => entry.message),
    [first.message, second.message]);
});
