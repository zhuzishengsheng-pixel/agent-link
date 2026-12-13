import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const prevHome = process.env.AGENT_LINK_HOME;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-mailbox-v2-'));
process.env.AGENT_LINK_HOME = home;
const mb = await import('#delivery/mailbox.mjs');
const ledger = await import('#core/delivery-ledger.mjs');

test.after(() => {
  if (prevHome == null) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prevHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function writeLegacy(name, rows) {
  fs.mkdirSync(path.join(home, 'mailbox'), { recursive: true });
  fs.writeFileSync(path.join(home, 'mailbox', `${name}.jsonl`), rows.map((r) => typeof r === 'string' ? r : JSON.stringify(r)).join('\n') + '\n');
}

test('坏行不让新消息 seq 平移，坏行可见', async () => {
  writeLegacy('badline', [
    { from: 'a', to: 'badline', text: 'one', at: '2026-01-01T00:00:00Z' },
    '{broken',
    { from: 'a', to: 'badline', text: 'three', at: '2026-01-01T00:00:02Z' },
  ]);
  const d = await mb.deliver({ from: 'a', to: 'badline', text: 'new' });
  assert.equal(d.ok, true);
  assert.equal(d.message.seq, 4, 'legacy 第 1/3 行是 seq 1/3，坏行不占新 seq');
  const r = mb.inbox({ name: 'badline', since: 0, limit: 50 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.messages.map((m) => m.text), ['one', 'three', 'new']);
  assert.equal(r.badFrames.length, 1);
  assert.equal(r.badFrames[0].line, 2);
  assert.equal(r.nextSince, 4);
});

test('同一 msgId 重试不追加第二行', async () => {
  const first = await mb.deliver({ from: 'a', to: 'dedupe', text: 'once', msgId: 'msg_fixed_1' });
  const second = await mb.deliver({ from: 'a', to: 'dedupe', text: 'once', msgId: 'msg_fixed_1' });
  assert.equal(first.ok, true);
  assert.equal(second.duplicate, true);
  const raw = fs.readFileSync(path.join(home, 'mailbox', 'dedupe.jsonl'), 'utf8').trim().split('\n');
  assert.equal(raw.length, 1);
  const r = mb.inbox({ name: 'dedupe', since: 0 });
  assert.equal(r.messages.length, 1);
  assert.equal(r.messages[0].msgId, 'msg_fixed_1');
});

test('同进程并发 deliver 不产生重复 seq', async () => {
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => mb.deliver({ from: 'a', to: 'concurrent', text: `m${i}` })));
  assert.ok(results.every((r) => r.ok));
  const r = mb.inbox({ name: 'concurrent', since: 0, limit: 100 });
  assert.equal(r.total, 20);
  const seqs = r.messages.map((m) => m.seq).sort((a, b) => a - b);
  assert.deepEqual(seqs, Array.from({ length: 20 }, (_, i) => i + 1));
});

test('读与 ack 分离：读游标前进不等于 ack', async () => {
  const d = await mb.deliver({ from: 'a', to: 'ackcheck', text: 'hello' });
  assert.equal(d.ok, true);
  const seq = d.message.seq;
  const rc = await mb.recordReadCursor('ackcheck', seq);
  assert.equal(rc.persisted, true);
  assert.equal(rc.ledgerState, 'written');
  assert.equal(mb.readCursor('ackcheck'), seq);
  assert.equal(mb.readAckCursor('ackcheck'), 0, '只读不产生 ack');
  const a = await mb.ack({ name: 'ackcheck', upTo: seq });
  assert.equal(a.ok, true);
  assert.equal(a.acked, true);
  assert.equal(a.ackCursorPersisted, true);
  assert.equal(mb.readAckCursor('ackcheck'), seq);
  assert.equal(a.observedCursor, seq);
});

test('P0 回归：旧快照不能把已推进的游标压低', async () => {
  const d1 = await mb.deliver({ from: 'a', to: 'stalecap', text: 'one' });
  assert.equal(d1.message.seq, 1);
  const snapshotMaxSeq = mb.readMailbox('stalecap').maxSeq; // 调用方在 seq1 时读到的快照＝1
  const d2 = await mb.deliver({ from: 'a', to: 'stalecap', text: 'two' });
  assert.equal(d2.message.seq, 2);
  // 正常推进到 2
  assert.equal((await mb.recordReadCursor('stalecap', 2)).cursor, 2);
  assert.equal((await mb.recordAckCursor('stalecap', 2)).cursor, 2);
  // 再拿那次旧快照（顶=1）来写 1：两个游标都必须停在 2，不许回滚
  const read = await mb.recordReadCursor('stalecap', 1);
  assert.equal(read.cursor, 2, '读游标不被旧快照压低');
  assert.equal(read.unchanged, true);
  const acked = await mb.recordAckCursor('stalecap', 1);
  assert.equal(acked.cursor, 2, 'ack 游标同理');
  const a = await mb.ack({ name: 'stalecap', upTo: 1 });
  assert.equal(a.cursor, 2);
  assert.equal(a.clamped, false, '1 本来就在顶以内，不是夹顶');
  assert.equal(mb.readMailbox('stalecap').maxSeq, 2, '信箱真值没动');
});

test('游标比信箱还新：只报诊断，不在正常读里自动回滚', async () => {
  const d = await mb.deliver({ from: 'a', to: 'ahead', text: 'one' });
  assert.equal(d.ok, true);
  fs.mkdirSync(path.join(home, 'run'), { recursive: true });
  fs.writeFileSync(mb.inboxCursorPath('ahead'), JSON.stringify({ name: 'ahead', cursor: 900, at: '2026-01-01T00:00:00Z' }) + '\n');
  const r = await mb.recordReadCursor('ahead', 1);
  assert.equal(r.cursor, 900, '正常读不降游标');
  assert.equal(r.anomaly.code, 'CURSOR_AHEAD_OF_MAILBOX');
  assert.equal(r.anomaly.maxSeq, 1, '诊断里给出真实上界，交给人工核对');
  assert.equal(mb.readCursor('ahead'), 900);
});

test('同 msgId 换正文＝冲突，不吞新正文也不入箱', async () => {
  const first = await mb.deliver({ from: 'a', to: 'conflict', text: '原文', msgId: 'msg_conf_1' });
  assert.equal(first.ok, true);
  const retry = await mb.deliver({ from: 'a', to: 'conflict', text: '原文', msgId: 'msg_conf_1' });
  assert.equal(retry.duplicate, true, '同 ID 同正文＝重试，去重');
  const changed = await mb.deliver({ from: 'a', to: 'conflict', text: '改了内容', msgId: 'msg_conf_1' });
  assert.equal(changed.ok, false);
  assert.equal(changed.error.code, 'MSGID_CONFLICT');
  const raw = fs.readFileSync(path.join(home, 'mailbox', 'conflict.jsonl'), 'utf8').trim().split('\n');
  assert.equal(raw.length, 1, '冲突的正文不许入箱');
  assert.equal(JSON.parse(raw[0]).text, '原文', '也不许覆盖原记录');
});

test('不同 msgId 相同正文＝两次发送（用户有意重复）', async () => {
  const a1 = await mb.deliver({ from: 'a', to: 'repeat', text: '同一句说了两遍', msgId: 'msg_r_1' });
  const a2 = await mb.deliver({ from: 'a', to: 'repeat', text: '同一句说了两遍', msgId: 'msg_r_2' });
  assert.equal(a1.ok, true);
  assert.equal(a2.ok, true);
  assert.notEqual(a2.duplicate, true);
  const r = mb.inbox({ name: 'repeat', since: 0 });
  assert.equal(r.messages.length, 2);
  assert.deepEqual(r.messages.map((m) => m.seq), [1, 2]);
});

test('空页与 since 超顶不写游标：请求里的 since 不是已读事实', async () => {
  const d = await mb.deliver({ from: 'a', to: 'future', text: 'only one' });
  assert.equal(d.ok, true);
  // 新 peer 有 1 封未读，第一次读就报 since=900 ⇒ 返回空页，绝不能把 0→1 记成已读
  const r = mb.inbox({ name: 'future', since: 900, limit: 50 });
  assert.equal(r.messages.length, 0);
  assert.equal(r.sinceClamped, true);
  assert.equal(r.nextSince, 1, 'nextSince 夹回真实 maxSeq，供调用方纠错');
  const skip = await mb.recordObservedFromRead('future', r);
  assert.equal(skip.attempted, false, '空页不去写游标');
  assert.equal(skip.recorded, false);
  assert.equal(skip.cursor, 0, '回报的是当前持久状态，不是请求里的 since');
  assert.equal(mb.readCursor('future'), 0);

  // 正常分页：真拿到正文才推进
  const page = mb.inbox({ name: 'future', since: 0 });
  const got = await mb.recordObservedFromRead('future', page);
  assert.equal(got.recorded, true);
  assert.equal(got.cursor, 1);
  assert.equal(mb.readCursor('future'), 1);

  const later = await mb.deliver({ from: 'a', to: 'future', text: 'second' });
  assert.equal(later.message.seq, 2);
  assert.equal(mb.inbox({ name: 'future', since: mb.readCursor('future') }).messages.length, 1, '没写过未来游标，后续消息不会被屏蔽');

  // wait 超时路径同样不写：返回 timedOut + 空 messages
  const t = await mb.wait({ name: 'future', since: 2, timeoutMs: 200 });
  assert.equal(t.timedOut, true);
  const idle = await mb.recordObservedFromRead('future', t);
  assert.equal(idle.attempted, false);
  assert.equal(mb.readCursor('future'), 1, '游标停在真正读到的位置');

  // 直接递一个未来值：以锁内现读 maxSeq 为顶，只夹不降
  const poison = await mb.recordReadCursor('future', 900);
  assert.equal(poison.clamped, true);
  assert.equal(poison.cursor, 2);
});

test('同 msgId 的语义 payload 比对：换 meta.session 冲突，键序不同等价', async () => {
  const first = await mb.deliver({ from: 'a', to: 'metaconf', text: '同一句', meta: { session: 'old', extra: 1 }, msgId: 'msg_m_1' });
  assert.equal(first.ok, true);
  const samePayload = await mb.deliver({ from: 'a', to: 'metaconf', text: '同一句', meta: { extra: 1, session: 'old' }, msgId: 'msg_m_1' });
  assert.equal(samePayload.duplicate, true, 'meta 键序不同但内容相同＝同一次发送，仍去重');
  const newSession = await mb.deliver({ from: 'a', to: 'metaconf', text: '同一句', meta: { session: 'new', extra: 1 }, msgId: 'msg_m_1' });
  assert.equal(newSession.ok, false, '目的会话变了就不是同一次逻辑发送');
  assert.equal(newSession.error.code, 'MSGID_CONFLICT');
  const noMeta = await mb.deliver({ from: 'a', to: 'metaconf', text: '同一句', msgId: 'msg_m_1' });
  assert.equal(noMeta.ok, false, 'meta 从有到无同样是冲突');
  const noSession = await mb.deliver({ from: 'a', to: 'metaconf', text: '同一句', meta: { session: 'old', extra: 1 }, msgId: 'msg_m_2' });
  assert.equal(noSession.ok, true, '换 ID 就是新一次发送');
  const rows = fs.readFileSync(path.join(home, 'mailbox', 'metaconf.jsonl'), 'utf8').trim().split('\n');
  assert.equal(rows.length, 2);
  assert.deepEqual(JSON.parse(rows[0]).meta, { session: 'old', extra: 1 }, '原记录不被覆盖');
});

test('游标写不进去返回可辨失败，不假报已持久', async () => {
  const d = await mb.deliver({ from: 'a', to: 'writefail', text: 'x' });
  assert.equal(d.ok, true);
  // 夹具：把游标目标路径占成目录 ⇒ tmp→目标 的 rename 必失败（不碰生产权限）
  fs.mkdirSync(path.join(home, 'run'), { recursive: true });
  fs.mkdirSync(mb.inboxCursorPath('writefail'), { recursive: true });
  const rc = await mb.recordReadCursor('writefail', 1);
  assert.equal(rc.ok, false);
  assert.equal(rc.persisted, false);
  assert.equal(rc.error.code, 'CURSOR_PERSIST_FAILED');
  assert.equal(rc.ledgerState, 'skipped', '游标没落盘就没什么可投影');
  const a = await mb.ack({ name: 'writefail', upTo: 1 });
  assert.equal(a.ok, true, 'ack 游标本身可写');
  assert.equal(a.ackCursorPersisted, true);
  assert.equal(a.observedPersisted, false, '读游标落不下去要如实标出来');
  assert.equal(a.observedError.code, 'CURSOR_PERSIST_FAILED');
});

test('台账投影失败：游标如实报已落盘，同值重试补齐且 messageState 变真', async () => {
  const d = await mb.deliver({ from: 'a', to: 'gapfill', text: 'x' });
  const seq = d.message.seq;
  // 夹具：把 log/delivery.jsonl 占成目录 ⇒ ledgerAppend 必失败。共用临时 home，先把真台账挪开再还原。
  const led = path.join(home, 'log', 'delivery.jsonl');
  fs.mkdirSync(path.dirname(led), { recursive: true });
  const savedLedger = fs.existsSync(led) ? fs.readFileSync(led) : null;
  if (savedLedger) fs.rmSync(led);
  fs.mkdirSync(led);
  try {
    const r1 = await mb.recordReadCursor('gapfill', seq);
    assert.equal(r1.ok, true);
    assert.equal(r1.persisted, true, '游标确实落了盘，不伪回滚');
    assert.equal(r1.ledgerState, 'failed');
    assert.equal(r1.ledgerPersisted, false);
    assert.equal(r1.ledgerError.code, 'LEDGER_PERSIST_FAILED');
    assert.equal(ledger.peerState('gapfill').observedUpTo, 0, '投影还没进台账');
    const a1 = await mb.ack({ name: 'gapfill', upTo: seq });
    assert.equal(a1.ackCursorPersisted, true, 'ack 游标也真落了盘');
    assert.equal(a1.acked, true, '游标落了盘就是真确认，不伪回滚');
    assert.equal(a1.ledgerState, 'failed');
    assert.equal(a1.ok, false, '投影没补齐不能算全绿');
    assert.equal(a1.error.code, 'LEDGER_INCOMPLETE');

    // 撤掉故障：同一个游标重试 ⇒ 只补缺失的投影，不重复刷
    fs.rmSync(led, { recursive: true, force: true });
    if (savedLedger) fs.writeFileSync(led, savedLedger);
    const r2 = await mb.recordReadCursor('gapfill', seq);
    assert.equal(r2.unchanged, true);
    assert.equal(r2.ledgerState, 'written', '缺失的 observed 被补上');
    const a2 = await mb.ack({ name: 'gapfill', upTo: seq });
    assert.equal(a2.ok, true);
    assert.equal(a2.unchanged, true);
    assert.equal(a2.ledgerState, 'written');
  } finally {
    if (fs.existsSync(led) && fs.statSync(led).isDirectory()) fs.rmSync(led, { recursive: true, force: true });
    if (savedLedger && !fs.existsSync(led)) fs.writeFileSync(led, savedLedger);
  }
  const st = ledger.peerState('gapfill');
  assert.equal(st.observedUpTo, seq);
  assert.equal(st.ackUpTo, seq);
  assert.equal(ledger.messageState(st, seq, seq), 'acknowledged');
  const r3 = await mb.recordReadCursor('gapfill', seq);
  assert.equal(r3.ledgerState, 'already', '已投影过就不重复写');
});

test('observed 即时进投递台账：stalled 之后读到立刻可见', async () => {
  const d = await mb.deliver({ from: 'a', to: 'stalledpeer', text: 'wake me' });
  const seq = d.message.seq;
  const led = path.join(home, 'log', 'delivery.jsonl');
  fs.mkdirSync(path.join(home, 'log'), { recursive: true });
  fs.appendFileSync(led, JSON.stringify({ at: '2026-01-01T00:00:00Z', evt: 'woke', to: 'stalledpeer', upTo: seq, throughSeq: seq, ok: true, accepted: true }) + '\n');
  fs.appendFileSync(led, JSON.stringify({ at: '2026-01-01T00:00:01Z', evt: 'stalled', to: 'stalledpeer', upTo: seq, stalledUpTo: seq, error: 'accepted-no-read' }) + '\n');
  const before = ledger.peerState('stalledpeer');
  assert.equal(before.stalled, true);
  assert.equal(ledger.messageState(before, seq, seq), 'stalled');
  const rc = await mb.recordReadCursor('stalledpeer', seq);
  assert.equal(rc.ledgerPersisted, true);
  const after = ledger.peerState('stalledpeer');
  assert.equal(after.observedUpTo, seq, '不用等下一封邮件，observed 当场入账');
  assert.equal(ledger.messageState(after, seq, seq), 'observed', '历史 stalled 布尔不盖住每条消息的真实状态');
});

test('wait 的 since 报得过大：基线只在开头夹一次顶，后续新消息不被吞', async () => {
  const first = await mb.deliver({ from: 'a', to: 'waitbase', text: 'one' });
  assert.equal(first.message.seq, 1);
  const pending = mb.wait({ name: 'waitbase', since: 9999, timeoutMs: 8000 });
  const second = await mb.deliver({ from: 'a', to: 'waitbase', text: 'two' });
  assert.equal(second.message.seq, 2);
  const r = await pending;
  assert.equal(r.timedOut, false, '不能因为每封新邮件都重新夹顶而一直跳过刚到的消息');
  assert.deepEqual(r.messages.map((m) => m.seq), [2]);
  assert.equal(r.sinceClamped, true, '仍要提示调用方：请求里的 since 超过真实上界');
  assert.equal(r.nextSince, 2);
  const rec = await mb.recordObservedFromRead('waitbase', r);
  assert.equal(rec.recorded, true);
  assert.equal(rec.anomaly, null);
  assert.equal(mb.readCursor('waitbase'), 2);
});

test('幂等比较不做深度截断：8 层嵌套叶子不同＝冲突，键序不同＝同一次发送', async () => {
  const deep = (leaf) => ({ a: 1, list: [1, 2, { x: 1, y: 2 }], deep: { d1: { d2: { d3: { d4: { d5: { d6: { d7: { other: 1, leaf } } } } } } } } });
  const reordered = { deep: { d1: { d2: { d3: { d4: { d5: { d6: { d7: { leaf: 'A', other: 1 } } } } } } } }, list: [1, 2, { y: 2, x: 1 }], a: 1 };
  const first = await mb.deliver({ from: 'a', to: 'deepmeta', text: '同一句', meta: deep('A'), msgId: 'msg_deep_1' });
  assert.equal(first.ok, true);
  const retry = await mb.deliver({ from: 'a', to: 'deepmeta', text: '同一句', meta: deep('A'), msgId: 'msg_deep_1' });
  assert.equal(retry.duplicate, true, '逐层相同的深层 payload 仍是同一次发送');
  const keyOrder = await mb.deliver({ from: 'a', to: 'deepmeta', text: '同一句', meta: reordered, msgId: 'msg_deep_1' });
  assert.equal(keyOrder.duplicate, true, '深层键序不同但内容等价＝还是一次发送');
  const leafChanged = await mb.deliver({ from: 'a', to: 'deepmeta', text: '同一句', meta: deep('B'), msgId: 'msg_deep_1' });
  assert.equal(leafChanged.ok, false, '第 8 层叶子 A→B 不许被截断成相同');
  assert.equal(leafChanged.error.code, 'MSGID_CONFLICT');
  const arrayChanged = await mb.deliver({ from: 'a', to: 'deepmeta', text: '同一句', meta: { a: 1, list: [1, 2, { x: 1, y: 3 }], deep: deep('A').deep }, msgId: 'msg_deep_1' });
  assert.equal(arrayChanged.ok, false, '数组元素不同同样是另一次发送');
  const rows = fs.readFileSync(path.join(home, 'mailbox', 'deepmeta.jsonl'), 'utf8').trim().split('\n');
  assert.equal(rows.length, 1, '冲突与重试都不许往信箱里加行');
  assert.equal(JSON.parse(rows[0]).meta.deep.d1.d2.d3.d4.d5.d6.d7.leaf, 'A', '原记录不被覆盖');
});

test('超前游标只诊断：不伪记 observed/ack，不写错投影，原值不动', async () => {
  const d = await mb.deliver({ from: 'a', to: 'dirtycursor', text: 'one' });
  const seq = d.message.seq;
  const forge = (p, cursor, kind) => fs.writeFileSync(p, JSON.stringify({ name: 'dirtycursor', kind, cursor, at: '2026-01-01T00:00:00Z' }) + '\n');
  fs.mkdirSync(path.join(home, 'run'), { recursive: true });
  forge(mb.inboxCursorPath('dirtycursor'), 99);
  forge(mb.ackCursorPath('dirtycursor'), 99, 'ack');

  const page = mb.inbox({ name: 'dirtycursor', since: 0 });
  assert.equal(page.messages.length, 1);
  const rec = await mb.recordObservedFromRead('dirtycursor', page);
  assert.equal(rec.recorded, false, '超前游标不能伪报已读');
  assert.equal(rec.persisted, true, '盘上那个值确实还在，不假装回滚');
  assert.equal(rec.anomaly.code, 'CURSOR_AHEAD_OF_MAILBOX');
  assert.equal(rec.error.code, 'CURSOR_AHEAD_OF_MAILBOX');
  assert.equal(rec.ledgerState, 'skipped');
  assert.equal(ledger.projectedUpTo('dirtycursor', 'observed'), 0, '没有生成 observed 事件');

  const a = await mb.ack({ name: 'dirtycursor', upTo: seq });
  assert.equal(a.ok, false);
  assert.equal(a.acked, false, '超前 ack 游标不算确认');
  assert.equal(a.ackCursorPersisted, true, 'ack 游标文件本身没坏，值仍在盘上');
  assert.equal(a.anomaly.code, 'CURSOR_AHEAD_OF_MAILBOX');
  assert.equal(a.error.code, 'CURSOR_AHEAD_OF_MAILBOX');
  assert.equal(a.ledgerState, 'skipped');
  assert.equal(ledger.projectedUpTo('dirtycursor', 'ack'), 0);
  assert.equal(mb.readAckCursor('dirtycursor'), 99, '异常值保留，不回滚');
  assert.equal(mb.readMailbox('dirtycursor').maxSeq, seq, '信箱真值没动');

  // 只有读游标脏、ack 游标干净：ack 本身合法（upTo 在上界内），但 observed 仍不投影
  forge(mb.ackCursorPath('dirtycursor'), 0, 'ack');
  const a2 = await mb.ack({ name: 'dirtycursor', upTo: seq });
  assert.equal(a2.ok, true);
  assert.equal(a2.acked, true);
  assert.equal(a2.observedLedgerState, 'skipped');
  assert.equal(a2.observedAnomaly.code, 'CURSOR_AHEAD_OF_MAILBOX');
  assert.equal(ledger.projectedUpTo('dirtycursor', 'ack'), seq, '合法 ack 照样入账');
  assert.equal(ledger.projectedUpTo('dirtycursor', 'observed'), 0);

  // 人工把读游标改回真实位置后，同一次读正常投影
  forge(mb.inboxCursorPath('dirtycursor'), 0);
  const rec2 = await mb.recordObservedFromRead('dirtycursor', mb.inbox({ name: 'dirtycursor', since: 0 }));
  assert.equal(rec2.recorded, true);
  assert.equal(rec2.anomaly, null);
  assert.equal(ledger.projectedUpTo('dirtycursor', 'observed'), seq, '修好后补齐投影');
});