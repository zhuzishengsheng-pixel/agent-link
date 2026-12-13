// 会话级寻址（协议 v0 §2/§6/§7/§12）验收：
// endpoint=(实例, sessionId)；同实例多会话各读各的、A 的 ack 不推进 B、新会话不继承旧游标；
// 无 toSession 的旧消息在多会话下 AMBIGUOUS_RECIPIENT；anonymous 拒收；msgId 冲突；autoAck+session。
// 全部在临时 AGENT_LINK_HOME 里跑，不碰生产信箱。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LINK = path.join(REPO, 'link.mjs');

const prevHome = process.env.AGENT_LINK_HOME;
const prevTree = process.env.AGENT_LINK_TREE_HOME;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-session-scope-'));
const treeHome = path.join(home, 'project-tree');
process.env.AGENT_LINK_HOME = home;
process.env.AGENT_LINK_TREE_HOME = treeHome;
fs.mkdirSync(path.join(home, 'mailbox'), { recursive: true });

const mb = await import('#delivery/mailbox.mjs');
const reg = await import('#core/registry.mjs');
const ledger = await import('#core/delivery-ledger.mjs');
const { createSession, TOOLS } = await import('#protocol/mcp-core.mjs');

test.after(() => {
  if (prevHome == null) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prevHome;
  if (prevTree == null) delete process.env.AGENT_LINK_TREE_HOME; else process.env.AGENT_LINK_TREE_HOME = prevTree;
  fs.rmSync(home, { recursive: true, force: true });
});

function cli(args) {
  const env = { ...process.env, AGENT_LINK_HOME: home, AGENT_LINK_TREE_HOME: treeHome };
  delete env.AGENT_LINK_SESSION_ID;
  delete env.AGENT_LINK_INSTANCE_NAME;
  const r = spawnSync(process.execPath, [LINK, ...args], { cwd: REPO, env, encoding: 'utf8', timeout: 30000 });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* 断言里会看到 stdout */ }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

test('MCP 工具表暴露会话字段：link_register/link_send/link_inbox/link_wait/link_ack', () => {
  const byName = (n) => TOOLS.find((t) => t.name === n);
  assert.ok(byName('link_register').inputSchema.properties.sessionId, 'link_register 要有 sessionId');
  assert.ok(byName('link_register').inputSchema.properties.sessionEpoch, 'link_register 要有 sessionEpoch');
  assert.ok(byName('link_send').inputSchema.properties.toSession, 'link_send 要有 toSession');
  assert.ok(byName('link_send').inputSchema.properties.fromSession, 'link_send 要有 fromSession');
  assert.ok(byName('link_inbox').inputSchema.properties.sessionId, 'link_inbox 要有 sessionId');
  assert.ok(byName('link_wait').inputSchema.properties.sessionId, 'link_wait 要有 sessionId');
  assert.ok(byName('link_ack').inputSchema.properties.sessionId, 'link_ack 要有 sessionId');
});

test('同实例 A/B 互发：完整信封（msgId/toSession/fromSession），各读各的，ack 可用', async () => {
  const inst = 'room-a';
  reg.registerAgent({ name: inst, sessionId: 'sa' });
  reg.registerAgent({ name: inst, sessionId: 'sb' });
  const ab = await mb.deliver({ from: inst, fromSession: 'sa', to: inst, toSession: 'sb', text: 'A→B' });
  const ba = await mb.deliver({ from: inst, fromSession: 'sb', to: inst, toSession: 'sa', text: 'B→A' });
  assert.equal(ab.ok, true);
  assert.match(ab.message.msgId, /^msg_/, '同实例 local-direct 也必须有 msgId');
  assert.equal(ab.message.toSession, 'sb');
  assert.equal(ab.message.fromSession, 'sa');
  assert.equal(ab.message.seq, 1);
  assert.equal(ba.message.seq, 1, '两个 endpoint 各自的 seq 空间互不影响');
  assert.notEqual(mb.sessionFileFor(inst, 'sa'), mb.sessionFileFor(inst, 'sb'));
  assert.ok(fs.existsSync(mb.sessionFileFor(inst, 'sb')));

  const rb = mb.inbox({ name: inst, sessionId: 'sb', since: 0 });
  assert.equal(rb.source, 'session');
  assert.deepEqual(rb.messages.map((m) => m.text), ['A→B']);
  assert.equal(rb.messages[0].toSession, 'sb');
  assert.equal(rb.messages[0].fromSession, 'sa');
  const ra = mb.inbox({ name: inst, sessionId: 'sa', since: 0 });
  assert.deepEqual(ra.messages.map((m) => m.text), ['B→A']);

  const a = await mb.ack({ name: inst, sessionId: 'sb', upTo: 1 });
  assert.equal(a.acked, true);
  assert.equal(a.cursorScope, 'session');
  assert.equal(a.ackedUpTo, 1);
});

test('A 的 ack 不推进 B：游标、ack、台账都按 endpoint 分开', async () => {
  const inst = 'ack-split';
  reg.registerAgent({ name: inst, sessionId: 'sa' });
  reg.registerAgent({ name: inst, sessionId: 'sb' });
  await mb.deliver({ from: 'x', to: inst, toSession: 'sb', text: 'm1' });
  await mb.deliver({ from: 'x', to: inst, toSession: 'sb', text: 'm2' });
  await mb.deliver({ from: 'x', to: inst, toSession: 'sa', text: 'only-a' });

  const a = await mb.ack({ name: inst, sessionId: 'sb', upTo: 2 });
  assert.equal(a.acked, true);
  assert.equal(a.ackedUpTo, 2);
  assert.equal(mb.readAckCursor(inst, 'sb'), 2);
  assert.equal(mb.readAckCursor(inst, 'sa'), 0, 'B 的 ack 不许推进 A');
  assert.equal(mb.readAckCursor(inst), 0, '实例级旧 ack 游标不动');

  const r = cli(['ack', '--name', inst, '--session', 'sa', '--up-to', '1']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.acked, true);
  assert.equal(r.json.cursorScope, 'session');
  assert.equal(mb.readAckCursor(inst, 'sa'), 1);
  assert.equal(mb.readAckCursor(inst, 'sb'), 2, 'A 的 ack 不推进 B');
  assert.ok(fs.existsSync(mb.ackCursorPath(inst, 'sa')));
  assert.notEqual(mb.ackCursorPath(inst, 'sa'), mb.ackCursorPath(inst, 'sb'));

  const tag = mb.sessionTag('sb');
  assert.equal(ledger.peerState(`${inst}~${tag}`).ackUpTo, 2, '台账按 endpoint 记账');
  assert.equal(ledger.peerState(inst).ackUpTo, 0, '实例级台账不被会话 ack 污染');
});

test('B 离线：消息留在会话信箱，投递不产生 ack；上线能读', async () => {
  const inst = 'offline-b';
  reg.registerAgent({ name: inst, sessionId: 'sb' });
  const d = await mb.deliver({ from: 'x', to: inst, toSession: 'sb', text: 'while away' });
  assert.equal(d.ok, true);
  assert.equal(d.message.seq, 1);
  assert.equal(fs.existsSync(mb.ackCursorPath(inst, 'sb')), false, '写入信箱不等于对方确认，不许造 ack');
  assert.equal(mb.readAckCursor(inst, 'sb'), 0);
  const r = mb.inbox({ name: inst, sessionId: 'sb', since: 0 });
  assert.deepEqual(r.messages.map((m) => m.text), ['while away']);
});

test('新会话不继承旧游标：换 sessionId 从 0 开始，读不到旧会话的信', async () => {
  const inst = 'restart-b';
  reg.registerAgent({ name: inst, sessionId: 'fold' });
  await mb.deliver({ from: 'x', to: inst, toSession: 'fold', text: 'old mail' });
  const rOld = cli(['inbox', '--name', inst, '--session', 'fold', '--since', '0', '--auto-ack']);
  assert.equal(rOld.status, 0, rOld.stderr);
  assert.equal(rOld.json.autoAck.state, 'acked');
  assert.equal(mb.readAckCursor(inst, 'fold'), 1);

  reg.registerAgent({ name: inst, sessionId: 'fnew' });
  assert.equal(mb.readCursor(inst, 'fnew'), 0, '新会话读游标不继承');
  assert.equal(mb.readAckCursor(inst, 'fnew'), 0, '新会话 ack 游标不继承');
  assert.equal(mb.inbox({ name: inst, sessionId: 'fnew', since: 0 }).messages.length, 0, '旧会话消息不投给新会话');
  assert.notEqual(mb.inboxCursorPath(inst, 'fnew'), mb.inboxCursorPath(inst, 'fold'));
  assert.notEqual(mb.ackCursorPath(inst, 'fnew'), mb.ackCursorPath(inst, 'fold'));

  await mb.deliver({ from: 'x', to: inst, toSession: 'fnew', text: 'new mail' });
  const rNew = mb.inbox({ name: inst, sessionId: 'fnew', since: 0 });
  assert.deepEqual(rNew.messages.map((m) => m.text), ['new mail']);
});

test('legacy：单会话可读旧实例信箱；多会话下无 toSession 的消息 AMBIGUOUS_RECIPIENT', async () => {
  const inst = 'legacy-x';
  const legacyFile = path.join(home, 'mailbox', `${inst}.jsonl`);
  fs.writeFileSync(legacyFile, JSON.stringify({ from: 'old', to: inst, text: 'old-instance-mail', at: '2026-01-01T00:00:00Z' }) + '\n');
  reg.registerAgent({ name: inst, sessionId: 'only' });

  const r1 = mb.inbox({ name: inst, sessionId: 'only', since: 0 });
  assert.equal(r1.source, 'legacy', '单会话且会话信箱未建立：回退读旧实例信箱');
  assert.deepEqual(r1.messages.map((m) => m.text), ['old-instance-mail']);
  assert.equal(mb.inbox({ name: inst, since: 0 }).messages.length, 1, '实例级旧读原样可用');

  reg.registerAgent({ name: inst, sessionId: 'second' });
  const d = await mb.deliver({ from: 'x', to: inst, text: 'no toSession' });
  assert.equal(d.ok, false);
  assert.equal(d.error.code, 'AMBIGUOUS_RECIPIENT', '多会话下没有 toSession 不默认投递');
  assert.equal(fs.readFileSync(legacyFile, 'utf8').trim().split('\n').length, 1, '拒收不写盘');

  const r2 = mb.inbox({ name: inst, sessionId: 'only', since: 0 });
  assert.equal(r2.source, 'session');
  assert.equal(r2.messages.length, 0, '旧消息不默认投给某个会话');
  assert.equal(r2.legacy.code, 'AMBIGUOUS_RECIPIENT');
  assert.equal(r2.legacy.count, 1);
  assert.equal(r2.legacy.included, false);
  const r3 = mb.inbox({ name: inst, sessionId: 'second', since: 0 });
  assert.equal(r3.legacy.code, 'AMBIGUOUS_RECIPIENT');
});

test('迁移兼容：回退读旧信箱只推进实例游标，会话信箱随后从 1 起不被超前游标吞掉', async () => {
  const inst = 'migrate-x';
  const legacyFile = path.join(home, 'mailbox', `${inst}.jsonl`);
  fs.writeFileSync(legacyFile, [
    JSON.stringify({ from: 'old', to: inst, text: 'old-1', at: '2026-01-01T00:00:00Z' }),
    JSON.stringify({ from: 'old', to: inst, text: 'old-2', at: '2026-01-01T00:00:01Z' }),
  ].join('\n') + '\n');
  reg.registerAgent({ name: inst, sessionId: 'c1' });
  const r0 = mb.inbox({ name: inst, sessionId: 'c1', since: 0 });
  assert.equal(r0.source, 'legacy');
  const obs = await mb.recordObservedFromRead(inst, r0, { sessionId: 'c1' });
  assert.equal(obs.recorded, true);
  assert.equal(mb.readCursor(inst, 'c1'), 0, '旧文件 seq 不许记进会话游标');
  assert.equal(mb.readCursor(inst), 2, 'observed 记到实例级游标');
  const ackR = await mb.recordAckFromRead(inst, r0, { sessionId: 'c1' });
  assert.equal(ackR.state, 'acked');
  assert.equal(ackR.ackedUpTo, 2);
  assert.equal(ackR.cursorScope, 'instance');
  assert.equal(mb.readAckCursor(inst, 'c1'), 0);
  assert.equal(mb.readAckCursor(inst), 2);

  await mb.deliver({ from: 'x', to: inst, toSession: 'c1', text: 'post-migration' });
  const r1 = mb.inbox({ name: inst, sessionId: 'c1', since: mb.readCursor(inst, 'c1') });
  assert.equal(r1.source, 'session');
  assert.deepEqual(r1.messages.map((m) => m.text), ['post-migration'], '新会话消息不许被超前游标吞掉');
});

test('anonymous 拒收：匿名/缺失 from 不入信箱；MCP 未注册发送返回 ANONYMOUS_SENDER', async () => {
  const inst = 'anon-x';
  reg.registerAgent({ name: inst, sessionId: 's1' });
  for (const from of ['anonymous', 'ANONYMOUS', 'anon', 'unknown', undefined, null, '']) {
    const d = await mb.deliver({ from, to: inst, toSession: 's1', text: 'x' });
    assert.equal(d.ok, false, `from=${String(from)} 必须拒收`);
    assert.equal(d.error.code, 'ANONYMOUS_SENDER');
  }
  assert.equal(fs.existsSync(mb.sessionFileFor(inst, 's1')), false, '拒收的消息一条都不许落盘');

  const s = createSession({});
  const r = JSON.parse((await s.callTool('link_send', { to: inst, toSession: 's1', text: 'x' })).content[0].text);
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'ANONYMOUS_SENDER');

  const badSid = mb.inbox({ name: inst, sessionId: 'anonymous' });
  assert.equal(badSid.ok, false);
  assert.equal(badSid.error.code, 'BAD_INPUT', 'sessionId 也不许用 anonymous 占位');
});

test('msgId：同会话同载荷去重、换载荷/换发件会话冲突；不同会话是不同 endpoint', async () => {
  const inst = 'conf-x';
  reg.registerAgent({ name: inst, sessionId: 's1' });
  reg.registerAgent({ name: inst, sessionId: 's2' });
  const first = await mb.deliver({ from: 'x', fromSession: 'f1', to: inst, toSession: 's1', text: '原文', msgId: 'msg_fixed' });
  assert.equal(first.ok, true);
  const retry = await mb.deliver({ from: 'x', fromSession: 'f1', to: inst, toSession: 's1', text: '原文', msgId: 'msg_fixed' });
  assert.equal(retry.duplicate, true);

  const changedText = await mb.deliver({ from: 'x', fromSession: 'f1', to: inst, toSession: 's1', text: '改了内容', msgId: 'msg_fixed' });
  assert.equal(changedText.ok, false);
  assert.equal(changedText.error.code, 'MSGID_CONFLICT');
  const changedFrom = await mb.deliver({ from: 'x', fromSession: 'f2', to: inst, toSession: 's1', text: '原文', msgId: 'msg_fixed' });
  assert.equal(changedFrom.ok, false);
  assert.equal(changedFrom.error.code, 'MSGID_CONFLICT', '发件会话变了就不是同一次逻辑发送');

  const otherSession = await mb.deliver({ from: 'x', fromSession: 'f1', to: inst, toSession: 's2', text: '另一会话', msgId: 'msg_fixed' });
  assert.equal(otherSession.ok, true, '不同 endpoint 的同名 msgId 各有各的日志');
  assert.notEqual(otherSession.duplicate, true);
  const s1Lines = fs.readFileSync(mb.sessionFileFor(inst, 's1'), 'utf8').trim().split('\n');
  assert.equal(s1Lines.length, 1, '冲突与重试都不许往会话信箱加行');
});

test('autoAck+session：读收回执只推进该会话游标（CLI 与 MCP 同口径）', async () => {
  const inst = 'aa-x';
  reg.registerAgent({ name: inst, sessionId: 's1' });
  await mb.deliver({ from: 'x', to: inst, toSession: 's1', text: 'a' });
  await mb.deliver({ from: 'x', to: inst, toSession: 's1', text: 'b' });
  const r = cli(['inbox', '--name', inst, '--session', 's1', '--since', '0', '--auto-ack']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.source, 'session');
  assert.deepEqual(r.json.messages.map((m) => m.seq), [1, 2]);
  assert.equal(r.json.autoAck.state, 'acked');
  assert.equal(r.json.autoAck.ackedUpTo, 2);
  assert.equal(r.json.autoAck.ackKind, 'read');
  assert.equal(r.json.autoAck.cursorScope, 'session');
  const f = JSON.parse(fs.readFileSync(mb.ackCursorPath(inst, 's1'), 'utf8'));
  assert.equal(f.cursor, 2);
  assert.equal(f.sessionId, 's1');
  assert.equal(mb.readAckCursor(inst, 's1'), 2);
  assert.equal(mb.readAckCursor(inst), 0, '实例级 ack 不受影响');

  const a = createSession({});
  const b = createSession({});
  await a.callTool('link_register', { name: 'aa-mcp-sender', sessionId: 'ms1' });
  await b.callTool('link_register', { name: 'aa-mcp-peer', sessionId: 'ms2' });
  const sent = JSON.parse((await a.callTool('link_send', { to: 'aa-mcp-peer', toSession: 'ms2', text: 'mcp mail' })).content[0].text);
  assert.equal(sent.ok, true);
  assert.equal(sent.message.fromSession, 'ms1', 'fromSession 默认取登记会话');
  assert.equal(sent.message.toSession, 'ms2');
  const got = JSON.parse((await b.callTool('link_inbox', { since: 0, autoAck: true })).content[0].text);
  assert.equal(got.ok, true);
  assert.equal(got.messages.length, 1);
  assert.equal(got.autoAck.state, 'acked');
  assert.equal(got.autoAck.ackedUpTo, 1);
  assert.equal(mb.readAckCursor('aa-mcp-peer', 'ms2'), 1);
  const aInbox = JSON.parse((await a.callTool('link_inbox', { since: 0 })).content[0].text);
  assert.equal(aInbox.messages.length, 0, '发件会话读自己的箱子是空的');
});

test('wait+session：只看该会话信箱，别的会话来信不唤醒', async () => {
  const inst = 'wait-x';
  reg.registerAgent({ name: inst, sessionId: 'w1' });
  reg.registerAgent({ name: inst, sessionId: 'w2' });
  await mb.deliver({ from: 'x', to: inst, toSession: 'w2', text: 'other session' });
  const pending = mb.wait({ name: inst, sessionId: 'w1', since: 0, timeoutMs: 1500 });
  await new Promise((res) => setTimeout(res, 100));
  await mb.deliver({ from: 'x', to: inst, toSession: 'w1', text: 'mine' });
  const r = await pending;
  assert.equal(r.timedOut, false);
  assert.deepEqual(r.messages.map((m) => m.text), ['mine'], '别的会话来信不许冒充本会话消息');
});

test('registry 多会话累积：同一实例多条 session 不互相覆盖；非法 sessionId 拒绝', () => {
  const inst = 'reg-x';
  const r1 = reg.registerAgent({ name: inst, sessionId: 'r1' });
  assert.equal(r1.ok, true);
  const r2 = reg.registerAgent({ name: inst, sessionId: 'r2', sessionEpoch: '2' });
  assert.equal(r2.ok, true);
  const regJson = JSON.parse(fs.readFileSync(path.join(home, 'registry.json'), 'utf8'));
  assert.deepEqual(Object.keys(regJson.instances[inst].sessions).sort(), ['r1', 'r2'], '后注册的会话不许覆盖先注册的');
  assert.equal(regJson.instances[inst].sessions.r2.epoch, '2');
  assert.deepEqual(reg.agentSessions(inst).sort(), ['r1', 'r2']);
  const peer = reg.listPeers().peers.find((p) => p.name === inst);
  assert.deepEqual(peer.sessions.slice().sort(), ['r1', 'r2']);
  const bad = reg.registerAgent({ name: inst, sessionId: 'anonymous' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'BAD_INPUT');
});

test('CLI mail：--to-session 投会话信箱；多会话实例不带它拒 AMBIGUOUS_RECIPIENT', async () => {
  const inst = 'cli-x';
  reg.registerAgent({ name: inst, sessionId: 'c1' });
  reg.registerAgent({ name: inst, sessionId: 'c2' });
  const ok = cli(['mail', '--from', 'cli-sender', '--to', inst, '--to-session', 'c1', '--from-session', 'cs', '--text', 'cli mail']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.message.toSession, 'c1');
  assert.equal(ok.json.message.fromSession, 'cs');
  const amb = cli(['mail', '--from', 'cli-sender', '--to', inst, '--text', 'ambiguous one']);
  assert.equal(amb.status, 1);
  assert.equal(amb.json.ok, false);
  assert.equal(amb.json.error.code, 'AMBIGUOUS_RECIPIENT');
  const r = cli(['inbox', '--name', inst, '--session', 'c1', '--since', '0']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.json.messages.map((m) => m.text), ['cli mail']);
});