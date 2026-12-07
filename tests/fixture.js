import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ExchangeDesk } from '../desk/clinic.js';
import { newIdentity } from '../exchange/wire.js';

export const NOW = 1_800_002_000_000;

export function pair(t) {
  const directory = mkdtempSync(join(tmpdir(), 'clinical-desk-test-'));
  const lab = newIdentity('lab');
  const hospital = newIdentity('hospital');
  const relay = newIdentity('relay');
  const unknown = newIdentity('other-hospital');
  const endpoints = { lab, hospital, relay, unknown };
  const opened = new Set();
  let clock = NOW;
  const open = (endpoint, at = () => clock) => {
    const desk = new ExchangeDesk(join(directory, endpoint + '.sqlite'), endpoints[endpoint], { clock: at });
    opened.add(desk);
    return desk;
  };
  const close = (desk) => {
    opened.delete(desk);
    desk.close();
  };
  t.after(() => {
    for (const desk of opened) {
      desk.close();
    }
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    endpoints,
    lab: open('lab'),
    hospital: open('hospital'),
    open,
    close,
    now: () => clock,
    advance: (amount = 1000) => { clock += amount; },
  };
}

export function grant(overrides = {}) {
  return {
    id: 'permission',
    direction: 'out',
    peer: 'hospital',
    referral: 'referral-a',
    subject: 'case-token',
    purpose: 'consultation',
    starts: NOW - 1000,
    ends: NOW + 100_000,
    allowance: 4,
    ...overrides,
  };
}

export function connect({ lab, hospital }) {
  lab.connect(hospital.card());
  hospital.connect(lab.card());
}

export function authorized(env, overrides = {}, inboundOverrides = {}) {
  connect(env);
  env.lab.grant(grant(overrides));
  env.hospital.grant(grant({ ...overrides, direction: 'in', peer: 'lab', ...inboundOverrides }));
}

export function issue(desk, version = 0, overrides = {}) {
  return desk.issue({
    report: 'report-a',
    referral: 'referral-a',
    subject: 'case-token',
    expectedVersion: version,
    content: { kind: 'synthetic-lab-summary', summary: '合成摘要 ' + version, note: '非临床数据' },
    ...overrides,
  });
}

export function prepare(desk, version = 1, overrides = {}) {
  return desk.prepare({ grantId: 'permission', report: 'report-a', version, ttlMs: 30_000, ...overrides });
}

export function offer(desk, message) {
  return desk.offer({ message });
}

export function relayed(env) {
  const desk = env.open('relay');
  desk.connect(env.lab.card());
  desk.connect(env.hospital.card());
  env.lab.trusteeAdd(desk.card());
  env.hospital.trusteeAdd(desk.card());
  return desk;
}

export function entrust(env, message, overrides = {}) {
  return env.lab.entrust({
    message,
    courier: 'relay',
    starts: NOW,
    ends: NOW + 60_000,
    ...overrides,
  });
}

// 办理受托保管前半段：发送方授权、受托方取件并确认保管、发送方登记保管凭据。
export function handedOver(env, relay, message, overrides = {}) {
  const entrusted = entrust(env, message, overrides);
  const packet = offer(env.lab, message).packet;
  const held = relay.custody({ packet, entrustment: entrusted.entrustment });
  const courierAck = env.lab.custodyAck({ custody: held.custody });
  return { entrusted, packet, held, courierAck };
}

export function accept(env, delivery) {
  return env.hospital.accept({
    packet: delivery.packet,
    entrustment: delivery.entrustment,
    custody: delivery.custody,
  });
}
