import {
  checkCustody, checkEntrustment, closeCustody, closeEntrustment, envelopeRoute,
  ensure, hash, id, int, shape,
} from '../exchange/wire.js';
import { event, json } from './database.js';

const maximumWindow = 90 * 24 * 3600 * 1000;
const clockSkew = 300_000;
const openPhase = ['ENTRUSTED', 'CUSTODY'];

function window(value) {
  int(value.starts);
  int(value.ends);
  ensure(value.starts < value.ends && value.ends - value.starts <= maximumWindow,
    'FORMAT', '受托转交期限无效');
}

function summary(row) {
  return {
    message: row.message,
    sender: row.sender,
    recipient: row.recipient,
    courier: row.courier,
    packetHash: row.packet_hash,
    starts: row.starts,
    ends: row.ends,
    phase: row.phase,
    custody: row.custody ? JSON.parse(row.custody).body : null,
    custodyHash: row.custody_hash,
    created: row.created,
    updated: row.updated,
  };
}

export class Handover {
  constructor(db, identity, authority, reports, intake) {
    this.db = db;
    this.identity = identity;
    this.authority = authority;
    this.reports = reports;
    this.intake = intake;
  }

  handoverRow(message) {
    return this.db.one('SELECT * FROM handovers WHERE message=?', id(message));
  }

  findByMessage(message) {
    return this.db.one('SELECT * FROM handovers WHERE message=?', id(message));
  }

  heldRow(message) {
    return this.db.one('SELECT * FROM held WHERE message=?', id(message));
  }

  outgoingRow(message) {
    return this.db.one('SELECT * FROM outgoing WHERE message=?', id(message));
  }

  // 发送方只把这一份原件的转运职责授予一位事先认可的受托机构，声明不含病例内容。
  entrust(input, now) {
    shape(input, ['message', 'courier', 'starts', 'ends']);
    const message = id(input.message);
    const courierName = id(input.courier);
    window(input);
    const row = this.outgoingRow(message);
    ensure(row, 'UNKNOWN_MESSAGE', '找不到送件');
    const trustee = this.authority.trustee(courierName);
    ensure(trustee.institution === courierName, 'UNKNOWN_TRUSTEE', '受托机构未登记');
    ensure(row.peer !== courierName, 'ROUTE', '接诊医院不能作为该送件的受托机构');
    ensure(now >= input.starts && now < input.ends, 'FORMAT', '受托期限尚未生效或已经过期');
    ensure(now < row.expires, 'EXPIRED', '送件密封件已经到期');
    if (row.stop_reason !== null || ['DELIVERED', 'REJECTED', 'STOPPED'].includes(row.state)) {
      ensure(false, 'OUTGOING_CLOSED', '送件已经终止，不能转交');
    }
    const packet = JSON.parse(row.packet);
    ensure(hash(packet) === row.packet_hash, 'INTEGRITY', '待转交密封件摘要不一致');
    const existing = this.handoverRow(message);
    if (existing) {
      ensure(existing.courier === courierName && existing.starts === input.starts
        && existing.ends === input.ends && existing.packet_hash === row.packet_hash,
      'HANDOVER_CONFLICT', '该送件已有不同的受托转交授权');
      return event(message, summary(existing));
    }
    const entrustment = closeEntrustment({
      recipient: row.peer,
      courier: courierName,
      message,
      packetHash: row.packet_hash,
      starts: input.starts,
      ends: input.ends,
    }, this.identity);
    this.db.run(`INSERT INTO handovers(message,sender,recipient,courier,packet_hash,starts,ends,
      entrustment,entrust_hash,phase,created,updated)
      VALUES (?,?,?,?,?,?,?,?,?,'ENTRUSTED',?,?)`,
    message, this.identity.institution, row.peer, courierName, row.packet_hash,
    input.starts, input.ends, json(entrustment), hash(entrustment), now, now);
    return event(message, { ...summary(this.handoverRow(message)), entrustment }, {
      courier: courierName, entrustHash: hash(entrustment),
    });
  }

  // 受托机构核对声明与原件后签出保管确认；该确认只证明保管，不是接诊方的正式回执。
  custody(input, now) {
    shape(input, ['packet', 'entrustment']);
    const header = envelopeRoute(input.packet);
    const entrustment = input.entrustment;
    shape(entrustment, ['protocol', 'body', 'signature']);
    ensure(entrustment.body && typeof entrustment.body === 'object', 'FORMAT', '无法识别受托声明');
    id(entrustment.body.sender);
    const sender = this.authority.peer(entrustment.body.sender, false);
    const body = checkEntrustment(entrustment, sender);
    ensure(entrustment.body.courier === this.identity.institution, 'ROUTE', '受托声明不属于本机构');
    ensure(header.to === body.recipient && header.from === body.sender
      && header.message === body.message && hash(input.packet) === body.packetHash,
    'HANDOVER_MISMATCH', '密件与受托声明不是同一原件');
    ensure(now >= body.starts && now < body.ends, 'HANDOVER_WINDOW', '受托期限尚未生效或已经过期');
    ensure(header.expires > now, 'EXPIRED', '原密封件已经到期');
    const existing = this.heldRow(body.message);
    if (existing) {
      ensure(existing.packet_hash === body.packetHash && existing.entrust_hash === hash(entrustment),
        'HANDOVER_CONFLICT', '同一送件已按另一份受托声明保管');
      return event(body.message, this.heldSummary(existing));
    }
    const custody = closeCustody({
      sender: body.sender,
      recipient: body.recipient,
      message: body.message,
      packetHash: body.packetHash,
      starts: body.starts,
      ends: body.ends,
      takenAt: now,
    }, this.identity);
    this.db.run(`INSERT INTO held(message,sender,recipient,courier,packet,packet_hash,entrustment,
      entrust_hash,starts,ends,received_at,custody,custody_hash,state)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?, 'HELD')`,
    body.message, body.sender, body.recipient, this.identity.institution,
    json(input.packet), body.packetHash, json(entrustment), hash(entrustment),
    body.starts, body.ends, now, json(custody), hash(custody));
    return event(body.message, { ...this.heldSummary(this.heldRow(body.message)), custody }, {
      custodyHash: hash(custody), entrustHash: hash(entrustment),
    });
  }

  heldSummary(row) {
    return {
      message: row.message,
      sender: row.sender,
      recipient: row.recipient,
      courier: row.courier,
      packetHash: row.packet_hash,
      starts: row.starts,
      ends: row.ends,
      receivedAt: row.received_at,
      state: row.state,
      custody: JSON.parse(row.custody).body,
      custodyHash: row.custody_hash,
      entrustment: JSON.parse(row.entrustment),
      entrustHash: row.entrust_hash,
    };
  }

  // 受托机构把仍有效的原件交给接诊医院，附上受托声明与保管确认供医院核验。
  deliver(input, now) {
    shape(input, ['message']);
    const row = this.heldRow(input.message);
    ensure(row, 'UNKNOWN_MESSAGE', '受托机构没有保管该送件');
    ensure(row.state !== 'RETURNED', 'HANDOVER_RETURNED', '该送件已经交还发送方');
    ensure(row.state !== 'HANDED', 'HANDOVER_HANDED', '该送件已经交给接诊医院');
    ensure(now < row.ends, 'HANDOVER_WINDOW', '受托期限已经过期');
    ensure(now < JSON.parse(row.packet).header.expires, 'EXPIRED', '原密封件已经到期');
    const refusal = this.continueRefusal(row, now);
    ensure(refusal === null, refusal ?? 'HANDOVER_OK', '受托机构已不能继续办理该交接');
    this.db.run("UPDATE held SET state='HANDED' WHERE message=?", row.message);
    return event(row.message, {
      message: row.message,
      sender: row.sender,
      recipient: row.recipient,
      packetHash: row.packet_hash,
      packet: JSON.parse(row.packet),
      entrustment: JSON.parse(row.entrustment),
      custody: JSON.parse(row.custody),
    }, { packetHash: row.packet_hash });
  }

  // 受托机构本地对于“是否还能继续交接”的判断：受托资格停用或授权期已过即不可继续。
  continueRefusal(row, now) {
    const sender = this.authority.peerRow(row.sender);
    if (sender?.disabled != null) {
      return 'PEER_DISABLED';
    }
    const trustee = this.authority.trusteeRow(row.recipient);
    if (trustee?.disabled != null) {
      return 'PEER_DISABLED';
    }
    if (now >= row.ends) {
      return 'HANDOVER_WINDOW';
    }
    return null;
  }

  // 接诊医院核验“事先认可的受托机构”及其保管确认后，才按本机构许可实际收取。
  accept(input, now) {
    shape(input, ['packet', 'entrustment', 'custody']);
    const header = envelopeRoute(input.packet);
    ensure(header.to === this.identity.institution, 'ROUTE', '密封件不是寄给本机构');
    shape(input.entrustment, ['protocol', 'body', 'signature']);
    ensure(input.entrustment.body && typeof input.entrustment.body === 'object', 'FORMAT', '无法识别受托声明');
    id(input.entrustment.body.sender);
    const sender = this.authority.peer(input.entrustment.body.sender, false);
    const entitlement = checkEntrustment(input.entrustment, sender);
    ensure(entitlement.recipient === this.identity.institution, 'ROUTE', '受托声明不是指向本机构');
    ensure(entitlement.sender === header.from && entitlement.message === header.message
      && entitlement.packetHash === hash(input.packet), 'HANDOVER_MISMATCH', '密件与受托声明不是同一原件');
    ensure(now < entitlement.ends, 'HANDOVER_WINDOW', '受托转交授权已经到期');
    const courier = this.authority.trustee(entitlement.courier);
    const confirmation = checkCustody(input.custody, courier);
    ensure(confirmation.courier === entitlement.courier && confirmation.sender === entitlement.sender
      && confirmation.recipient === entitlement.recipient && confirmation.message === entitlement.message
      && confirmation.packetHash === entitlement.packetHash
      && confirmation.starts === entitlement.starts && confirmation.ends === entitlement.ends,
    'HANDOVER_MISMATCH', '保管确认与受托声明不是同一授权');
    ensure(confirmation.takenAt <= now + clockSkew, 'HANDOVER_TIME', '保管确认时间超出可接受时差');
    const custodyHash = hash(input.custody);
    const known = this.heldRow(entitlement.message);
    if (known) {
      ensure(known.state !== 'RETURNED' && known.custody_hash === custodyHash,
        'HANDOVER_CONFLICT', '受托保管凭据已经交还或与本件不同');
    }
    return this.intake.receive(input.packet, now, {
      courier: entitlement.courier,
      entrustment: input.entrustment,
      entrustHash: hash(input.entrustment),
      custodyHash,
    });
  }

  // 发送方登记中继已保管；登记成功后仍要等待接诊医院自己的正式回执。
  recordCustody(input, now) {
    shape(input, ['custody']);
    shape(input.custody, ['protocol', 'body', 'signature']);
    ensure(input.custody.body && typeof input.custody.body === 'object', 'FORMAT', '无法识别保管确认');
    id(input.custody.body.courier);
    const courier = this.authority.trustee(input.custody.body.courier, false);
    const body = checkCustody(input.custody, courier);
    const row = this.handoverRow(body.message);
    ensure(row, 'UNKNOWN_HANDOVER', '没有该送件的受托转交记录');
    ensure(body.sender === this.identity.institution && body.recipient === row.recipient
      && body.courier === row.courier && body.message === row.message
      && body.packetHash === row.packet_hash && body.starts === row.starts && body.ends === row.ends,
    'HANDOVER_MISMATCH', '保管确认不属于本送件的受托声明');
    const serialized = json(input.custody);
    if (row.custody !== null) {
      ensure(row.custody === serialized, 'HANDOVER_CONFLICT', '该送件已登记另一份保管确认');
      return event(body.message, this.statusValue(row, now));
    }
    ensure(row.phase !== 'DELIVERED', 'HANDOVER_CLOSED', '受托转交已经结束');
    const phase = row.phase === 'ENTRUSTED' ? 'CUSTODY' : row.phase;
    this.db.run('UPDATE handovers SET custody=?,custody_hash=?,phase=?,custodian=?,custodied_at=?,updated=? WHERE message=?',
      serialized, hash(input.custody), phase, body.courier, body.takenAt, now, body.message);
    return event(body.message, this.statusValue(this.handoverRow(body.message), now), {
      custodian: body.courier, custodyHash: hash(input.custody),
    });
  }

  // 发送方恢复直达后，把同一份原密文交还本机构经由普通取件再次送达。
  transfer(message) {
    const row = this.handoverRow(message);
    ensure(row, 'UNKNOWN_HANDOVER', '没有该送件的受托转交记录');
    ensure(row.phase === 'DIRECT', 'HANDOVER_NOT_RECOVERED', '受托转交尚未恢复为直达路径');
    const outgoing = this.outgoingRow(message);
    ensure(outgoing, 'UNKNOWN_MESSAGE', '找不到送件');
    const packet = JSON.parse(outgoing.packet);
    ensure(hash(packet) === row.packet_hash, 'INTEGRITY', '送件密文摘要不一致');
    return { message, packet, packetHash: row.packet_hash };
  }

  recover(input, now) {
    shape(input, ['message']);
    const row = this.handoverRow(input.message);
    ensure(row, 'UNKNOWN_HANDOVER', '没有该送件的受托转交记录');
    ensure(row.phase !== 'DELIVERED', 'HANDOVER_CLOSED', '受托送件已经正式交付');
    const outgoing = this.outgoingRow(row.message);
    ensure(outgoing, 'UNKNOWN_MESSAGE', '找不到送件');
    ensure(outgoing.stop_reason === null, 'OUTGOING_CLOSED', '送件已无合法送发依据');
    const grant = this.authority.requireGrantById(outgoing.grant_id);
    ensure(grant.direction === 'out', 'OUTGOING_CLOSED', '送件已无合法送发依据');
    ensure(grant.withdrawn === null, 'GRANT_WITHDRAWN', '发送授权已经撤回');
    ensure(now < outgoing.expires, 'EXPIRED', '原密封件已经到期');
    const packet = JSON.parse(outgoing.packet);
    ensure(hash(packet) === row.packet_hash, 'INTEGRITY', '送件密文摘要不一致');
    if (row.phase !== 'DIRECT') {
      this.db.run("UPDATE handovers SET phase='DIRECT',updated=? WHERE message=?", now, row.message);
    }
    return event(row.message, { ...summary(this.handoverRow(row.message)), packet }, {
      packetHash: row.packet_hash,
    });
  }

  // 受托资格停用：开放中的转交一并挂起，事后仍能查到最后的可核验保管人。
  suspend(courier, now) {
    return this.db.run(`UPDATE handovers SET phase='SUSPENDED',updated=?
      WHERE courier=? AND phase IN ('ENTRUSTED','CUSTODY')`, now, id(courier)).changes;
  }

  // 受托机构在期限结束或收到发送方要求时交还原件，此后不再转交。
  release(input, now) {
    shape(input, ['message']);
    const row = this.heldRow(input.message);
    ensure(row, 'UNKNOWN_MESSAGE', '受托机构没有保管该送件');
    ensure(row.state !== 'RETURNED', 'HANDOVER_RETURNED', '该送件已经交还发送方');
    this.db.run("UPDATE held SET state='RETURNED' WHERE message=?", row.message);
    return event(row.message, { ...this.heldSummary(this.heldRow(row.message)),
      packet: JSON.parse(row.packet) }, { packetHash: row.packet_hash });
  }

  // 记录正式回执已到：以接诊方回执为准，同时保留此前的保管凭据。
  conclude(message, outcome, now) {
    if (!['APPLIED', 'ALREADY_CURRENT'].includes(outcome)) {
      return null;
    }
    const row = this.findByMessage(message);
    if (!row) {
      return null;
    }
    if (row.phase !== 'DELIVERED') {
      this.db.run("UPDATE handovers SET phase='DELIVERED',updated=? WHERE message=?", now, row.message);
    }
    return {
      message,
      courier: row.courier,
      custodyHash: row.custody_hash,
      custody: row.custody ? JSON.parse(row.custody).body : null,
      responsibility: row.custody !== null ? 'COURIER_CUSTODY' : 'NO_CUSTODY_RECORD',
    };
  }

  statusValue(row, now) {
    const outgoing = this.outgoingRow(row.message);
    const trustee = this.authority.trusteeRow(row.courier);
    const disabled = trustee?.disabled != null;
    const expired = now >= row.ends;
    let state;
    if (row.phase === 'DELIVERED' || outgoing?.state === 'DELIVERED') {
      state = 'DELIVERED';
    } else if (row.phase === 'DIRECT') {
      state = 'DIRECT';
    } else if (disabled || row.phase === 'SUSPENDED') {
      state = 'TRUSTEE_DISABLED';
    } else if (expired) {
      state = 'EXPIRED';
    } else if (row.phase === 'CUSTODY') {
      state = 'CUSTODY';
    } else {
      state = 'ENTRUSTED';
    }
    const directAvailable = outgoing !== undefined && ['READY', 'OFFERED', 'DEFERRED'].includes(outgoing.state)
      && now < outgoing.expires && outgoing.stop_reason === null;
    const relayAvailable = ['ENTRUSTED', 'CUSTODY'].includes(row.phase) && !disabled && !expired;
    const receipt = outgoing?.receipt ? JSON.parse(outgoing.receipt).body : null;
    return {
      role: 'sender',
      message: row.message,
      sender: row.sender,
      recipient: row.recipient,
      courier: row.courier,
      courierDisabled: disabled,
      packetHash: row.packet_hash,
      starts: row.starts,
      ends: row.ends,
      phase: row.phase,
      state,
      custody: row.custody ? JSON.parse(row.custody).body : null,
      custodyHash: row.custody_hash,
      lastCustodian: row.custody ? JSON.parse(row.custody).body.courier : null,
      directAvailable,
      relayAvailable,
      continuable: directAvailable || relayAvailable,
      receipt,
      outgoing: outgoing ? { state: outgoing.state, stopReason: outgoing.stop_reason, expires: outgoing.expires } : null,
    };
  }

  status(input, now) {
    shape(input, ['message']);
    const held = this.heldRow(input.message);
    if (held) {
      const transferable = held.state !== 'RETURNED' && now < held.ends
        && now < JSON.parse(held.packet).header.expires;
      return {
        role: 'courier',
        message: held.message,
        sender: held.sender,
        recipient: held.recipient,
        courier: held.courier,
        packetHash: held.packet_hash,
        starts: held.starts,
        ends: held.ends,
        state: held.state,
        custody: JSON.parse(held.custody).body,
        custodyHash: held.custody_hash,
        entrustHash: held.entrust_hash,
        lastCustodian: held.courier,
        transferable,
        continuable: transferable && held.state !== 'HANDED',
      };
    }
    const row = this.handoverRow(input.message);
    if (row) {
      return this.statusValue(row, now);
    }
    return this.recipientView(input.message, now);
  }

  // 接诊医院视角：区分“保管凭据已到”与“报告已被正式采用”，并给出最后可核验的保管人。
  recipientView(message, now) {
    const row = this.db.one('SELECT * FROM incoming WHERE message=? ORDER BY last_attempt DESC LIMIT 1',
      id(message));
    ensure(row, 'UNKNOWN_MESSAGE', '没有该送件的收件记录');
    const adopted = this.db.one('SELECT report,version,received_at FROM received_reports WHERE source_message=?',
      row.message);
    const current = adopted === undefined ? null
      : this.db.one('SELECT MAX(version) AS version FROM received_reports WHERE peer=? AND report=?',
        row.peer, adopted.report)?.version;
    const formal = adopted !== undefined && (row.outcome === 'APPLIED' || row.outcome === 'ALREADY_CURRENT');
    return {
      role: 'recipient',
      message: row.message,
      sender: row.peer,
      recipient: this.identity.institution,
      courier: row.courier,
      packetHash: row.packet_hash,
      via: row.via_relay === 1 ? 'RELAY' : 'DIRECT',
      outcome: row.outcome,
      reason: row.reason,
      state: formal ? 'DELIVERED' : row.outcome,
      custody: row.custody ? JSON.parse(row.custody).body : null,
      custodyHash: row.custody_hash,
      entrustHash: row.entrust_hash,
      lastCustodian: row.courier,
      adopted: adopted === undefined ? null
        : { report: adopted.report, version: adopted.version, adoptedAt: adopted.received_at },
      currentVersion: current ?? null,
      continuable: ['DEFERRED'].includes(row.outcome) || row.outcome === 'ALREADY_CURRENT',
    };
  }

  list(query) {
    shape(query, [], ['courier', 'sender', 'limit']);
    const courier = query.courier === undefined ? null : id(query.courier);
    const sender = query.sender === undefined ? null : id(query.sender);
    return this.db.all(`SELECT * FROM handovers WHERE (? IS NULL OR courier=?) AND (? IS NULL OR sender=?)
      ORDER BY created,message LIMIT ?`, courier, courier, sender, sender, int(query.limit ?? 100, 1, 500))
      .map(summary);
  }
}
