// 会话感知 mail-waker 验收：per-session pending、wakeTarget、A/B 隔离、legacy 单会话、
// 多会话 AMBIGUOUS_RECIPIENT、不写 ack/readCursor、不重复唤醒。
// 全程临时 AGENT_LINK_HOME / TREE_HOME；桥用 dry-run 或本进程假桥，不碰生产信箱与真实实例。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WAKER = path.join(REPO, 'delivery', 'mail-waker.mjs');
const prevHome = process.env.AGENT_LINK_HOME;
const prevTree = process.env.AGENT_LINK_TREE_HOME;
const homes = [];

const mb = await import('#delivery/mailbox.mjs');
const reg = await import('#core/registry.mjs');
const { createSession, TOOLS } = await import('#protocol/mcp-core.mjs');

test.after(() => {
  if (prevHome == null) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prevHome;
  if (prevTree == null) delete process.env.AGENT_LINK_TREE_HOME; else process.env.AGENT_LINK_TREE_HOME = prevTree;
  for (const h of homes) fs.rmSync(h, { recursive: true, force: true });
});

function makeHome(instances = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'session-waker-'));
  homes.push(home);
  fs.mkdirSync(path.join(home, 'mailbox'), { recursive: true });
  fs.mkdirSync(path.join(home, 'log'), { recursive: true });
  fs.writeFileSync(path.join(home, 'bridge-config.json'), JSON.stringify({ instances }, null, 2));
  return home;
}

function useHome(home) {
  process.env.AGENT_LINK_HOME = home;
  process.env.AGENT_LINK_TREE_HOME = path.join(home, 'project-tree');
  return home;
}

function writeBridgeConfig(home, instances, peersPath = null) {
  const cfg = { instances };
  if (peersPath) cfg.peersPath = peersPath;
  fs.writeFileSync(path.join(home, 'bridge-config.json'), JSON.stringify(cfg, null, 2));
}

function writePeers(home) {
  const p = path.join(home, 'bridge-peers.json');
  fs.writeFileSync(p, JSON.stringify([{ label: 'wt-label', keyHex: 'ab'.repeat(32) }]));
  return p;
}

function endpointOf(inst, sid) { return `${inst}~${mb.sessionTag(sid)}`; }

function seedLedger(home, rows) {
  fs.writeFileSync(path.join(home, 'log', 'delivery.jsonl'), rows
    .map((r) => JSON.stringify({ at: '2026-01-01T00:00:00Z', evt: 'seeded', ...r }))
    .join('\n') + '\n');
}

function readLedger(home) {
  try {
    return fs.readFileSync(path.join(home, 'log', 'delivery.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  } catch { return []; }
}

function readAudit(home) {
  try {
    return fs.readFileSync(path.join(home, 'log', 'mail-waker-audit.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  } catch { return []; }
}

function wakerEnv(home, extra = {}) {
  const env = {
    ...process.env,
    AGENT_LINK_HOME: home,
    AGENT_LINK_TREE_HOME: path.join(home, 'project-tree'),
    AGENT_LINK_SELF: 'waker-tests',
    ...extra,
  };
  delete env.AGENT_LINK_CONFIG;
  delete env.AGENT_LINK_MAIL_WAKER_WAKE_BACKLOG;
  if (!('AGENT_LINK_MAIL_WAKER_DRY_RUN' in extra)) delete env.AGENT_LINK_MAIL_WAKER_DRY_RUN;
  return env;
}

function runWaker(home, extra = {}) {
  const r = spawnSync(process.execPath, [WAKER, '--once'], {
    cwd: REPO, env: wakerEnv(home, extra), encoding: 'utf8', timeout: 30000,
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return r;
}

function runWakerAsync(home, extra = {}) {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [WAKER, '--once'], { cwd: REPO, env: wakerEnv(home, extra), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { out += d; });
    c.on('error', reject);
    c.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`waker exit=${code}\n${out}`))));
  });
}

test('registry/MCP wakeTarget：缺省=sessionId、可清空、非法拒绝；枚举按稳定 tag 映射回 sessionId', async () => {
  const home = useHome(makeHome());
  const inst = 'enum-x';
  const sid = 'sess/α beta';

  assert.equal(reg.registerAgent({ name: inst, sessionId: sid, wakeTarget: 'wt-1' }).ok, true);
  let entries = reg.agentSessionEntries(inst);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].sessionId, sid);
  assert.equal(entries[0].wakeTarget, 'wt-1');

  reg.registerAgent({ name: inst, sessionId: sid });
  assert.equal(reg.agentSessionEntries(inst)[0].wakeTarget, 'wt-1', '不传 wakeTarget 保留旧值');
  reg.registerAgent({ name: inst, sessionId: sid, wakeTarget: '' });
  assert.equal(reg.agentSessionEntries(inst)[0].wakeTarget, null, '显式空串清掉自定义目标');

  assert.equal(reg.registerAgent({ name: inst, sessionId: sid, wakeTarget: 'anonymous' }).error.code, 'BAD_INPUT');
  assert.equal(reg.registerAgent({ name: inst, wakeTarget: 'wt' }).error.code, 'BAD_INPUT', 'wakeTarget 必须挂在会话上');
  assert.equal(reg.registerAgent({ name: inst, sessionId: sid, wakeTarget: 42 }).error.code, 'BAD_INPUT');

  const d = await mb.deliver({ from: 'x', to: inst, toSession: sid, text: 'hello' });
  assert.equal(d.ok, true);
  const en = mb.listSessionMailboxes(inst);
  assert.equal(en.ok, true);
  const row = en.sessions.find((s) => s.sessionId === sid);
  assert.ok(row, '枚举必须把会话信箱映射回 sessionId');
  assert.equal(row.base, endpointOf(inst, sid));
  assert.equal(row.file, mb.sessionFileFor(inst, sid));
  assert.equal(row.exists, true);
  assert.equal(row.wakeTarget, sid, '未声明 wakeTarget 时缺省=sessionId');

  const orphanBase = `${inst}~orphan-tag`;
  fs.writeFileSync(path.join(home, 'mailbox', `${orphanBase}.jsonl`), '');
  const en2 = mb.listSessionMailboxes(inst);
  assert.deepEqual(en2.unmapped.map((u) => u.base), [orphanBase], 'registry 不认识的会话信箱只列 unmapped，不猜 sessionId');
  assert.equal(en2.sessionBases, 2);

  const tool = TOOLS.find((t) => t.name === 'link_register');
  assert.ok(tool.inputSchema.properties.wakeTarget, 'link_register 要有 wakeTarget');
  const s = createSession({});
  const r = JSON.parse((await s.callTool('link_register', { name: 'mcp-wt', sessionId: 'ms1', wakeTarget: 'wt-mcp' })).content[0].text);
  assert.equal(r.ok, true);
  assert.equal(reg.agentSessionEntries('mcp-wt')[0].wakeTarget, 'wt-mcp');
});

test('同实例 A/B：只有有未读的会话被叫醒，另一会话不动', async () => {
  const home = makeHome({ 'sw-ab': { kind: 'local-app', port: 1, managementSession: 'mgmt' } });
  useHome(home);
  const inst = 'sw-ab';
  reg.registerAgent({ name: inst, sessionId: 'sa' });
  reg.registerAgent({ name: inst, sessionId: 'sb' });
  await mb.deliver({ from: 'x', to: inst, toSession: 'sb', text: 'to-b' });
  const ea = endpointOf(inst, 'sa');
  const eb = endpointOf(inst, 'sb');
  seedLedger(home, [{ to: ea, upTo: 0 }, { to: eb, upTo: 0 }]);

  runWaker(home, { AGENT_LINK_MAIL_WAKER_DRY_RUN: '1' });

  const ev = readLedger(home);
  const woke = ev.filter((e) => e.evt === 'woke');
  assert.equal(woke.length, 1, '只叫有信的会话');
  assert.equal(woke[0].to, eb);
  assert.equal(woke[0].sessionId, 'sb');
  assert.ok(woke[0].requestId.startsWith(`mailwake-${eb.replace(/~/g, '-')}-1-`), woke[0].requestId);
  assert.equal(ev.some((e) => e.to === ea && e.evt !== 'seeded'), false, 'A 没有任何信的会话不该被叫');
  const wokenAudit = readAudit(home).filter((a) => a.action === 'woken');
  assert.equal(wokenAudit.length, 1);
  assert.equal(wokenAudit[0].peer, inst);
  assert.equal(wokenAudit[0].sessionId, 'sb');
  assert.equal(wokenAudit[0].wakeTarget, 'sb');
});

test('wakeTarget≠sessionId：桥收到的 sessionId 是 wakeTarget；同一条消息不重复唤醒', async () => {
  const hits = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { /* keep null */ }
      hits.push({ url: req.url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, steps: ['queued'] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const home = makeHome();
  const peersPath = writePeers(home);
  writeBridgeConfig(home, {
    'sw-wt': { kind: 'local-app', port, managementSession: 'mgmt-1', keyLabel: 'wt-label', peerLabel: 'waker-tests' },
  }, peersPath);
  useHome(home);

  const inst = 'sw-wt';
  reg.registerAgent({ name: inst, sessionId: 's-real', wakeTarget: 'wt-real' });
  await mb.deliver({ from: 'x', to: inst, toSession: 's-real', text: 'wake me' });
  const ep = endpointOf(inst, 's-real');
  seedLedger(home, [{ to: ep, upTo: 0 }]);

  try {
    await runWakerAsync(home);
    assert.equal(hits.length, 1, '应当只发一次桥调用');
    assert.equal(hits[0].url, '/inject');
    const body = hits[0].body;
    assert.equal(body.sessionId, 'wt-real', '桥收到的 sessionId 必须是 wakeTarget');
    assert.notEqual(body.sessionId, 's-real');
    assert.match(body.prompt, /link_inbox --session s-real/);
    assert.ok(body.requestId.startsWith(`mailwake-${ep.replace(/~/g, '-')}-1-`), body.requestId);
    assert.equal(body.interrupt, false);

    const ev = readLedger(home);
    const woke = ev.filter((e) => e.evt === 'woke');
    assert.equal(woke.length, 1);
    assert.equal(woke[0].to, ep);
    assert.equal(woke[0].sessionId, 's-real');
    assert.equal(woke[0].accepted, true);

    await runWakerAsync(home);
    assert.equal(hits.length, 1, '提醒窗内不得重复唤醒同一条消息');
    assert.equal(readLedger(home).filter((e) => e.evt === 'woke' && e.to === ep).length, 1);
    assert.equal(fs.existsSync(mb.ackCursorPath(inst, 's-real')), false, 'waker 不写 ack');
    assert.equal(fs.existsSync(mb.inboxCursorPath(inst, 's-real')), false, 'waker 不写 readCursor');
  } finally {
    await new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); });
  }
});

test('legacy 单会话：会话信箱未建立时照旧走实例级信箱', async () => {
  const home = makeHome({ 'sw-legacy': { kind: 'local-app', port: 1, managementSession: 'mgmt' } });
  useHome(home);
  const inst = 'sw-legacy';
  reg.registerAgent({ name: inst, sessionId: 'only' });
  fs.writeFileSync(path.join(home, 'mailbox', `${inst}.jsonl`), JSON.stringify({
    from: 'old', to: inst, text: 'm1', at: '2026-01-01T00:00:00Z',
  }) + '\n');
  seedLedger(home, [{ to: inst, upTo: 0 }]);

  runWaker(home, { AGENT_LINK_MAIL_WAKER_DRY_RUN: '1' });

  const ev = readLedger(home);
  const woke = ev.filter((e) => e.evt === 'woke');
  assert.equal(woke.length, 1);
  assert.equal(woke[0].to, inst, '单会话仍走实例级消费面');
  assert.equal(woke[0].sessionId, undefined);
  assert.equal(woke[0].throughSeq, 1);
  assert.equal(fs.existsSync(mb.sessionFileFor(inst, 'only')), false, '不因唤醒而新建会话信箱');
});

test('多会话 AMBIGUOUS：旧实例信箱里没有 toSession 的消息不叫任何会话', async () => {
  const home = makeHome({ 'sw-multi': { kind: 'local-app', port: 1, managementSession: 'mgmt' } });
  useHome(home);
  const inst = 'sw-multi';
  reg.registerAgent({ name: inst, sessionId: 'm1' });
  reg.registerAgent({ name: inst, sessionId: 'm2' });
  fs.writeFileSync(path.join(home, 'mailbox', `${inst}.jsonl`), [
    JSON.stringify({ from: 'old', to: inst, text: 'legacy-1', at: '2026-01-01T00:00:00Z' }),
    JSON.stringify({ from: 'old', to: inst, text: 'legacy-2', at: '2026-01-01T00:00:01Z' }),
  ].join('\n') + '\n');

  runWaker(home, { AGENT_LINK_MAIL_WAKER_DRY_RUN: '1' });

  const ev = readLedger(home);
  assert.equal(ev.some((e) => e.evt === 'woke'), false, '归属不明的旧消息不许默认叫某个会话');
  assert.equal(ev.some((e) => e.to === inst), false, '实例级不再作为唤醒面');
  assert.ok(ev.some((e) => e.evt === 'seeded' && e.to === endpointOf(inst, 'm1')));
  assert.ok(ev.some((e) => e.evt === 'seeded' && e.to === endpointOf(inst, 'm2')));
  const amb = readAudit(home).find((a) => a.action === 'ambiguous-recipient');
  assert.ok(amb, '必须审计 AMBIGUOUS_RECIPIENT');
  assert.equal(amb.code, 'AMBIGUOUS_RECIPIENT');
  assert.equal(amb.peer, inst);
  assert.equal(amb.pending, 2);
});

test('只选实际消费面：有会话信箱时旧实例信箱不叫；waker 不写 ack/readCursor', async () => {
  const home = makeHome({ 'sw-surf': { kind: 'local-app', port: 1, managementSession: 'mgmt' } });
  useHome(home);
  const inst = 'sw-surf';
  reg.registerAgent({ name: inst, sessionId: 's1' });
  await mb.deliver({ from: 'x', to: inst, toSession: 's1', text: 'session mail' });
  fs.writeFileSync(path.join(home, 'mailbox', `${inst}.jsonl`), [
    JSON.stringify({ from: 'old', to: inst, text: 'legacy-1', at: '2026-01-01T00:00:00Z' }),
    JSON.stringify({ from: 'old', to: inst, text: 'legacy-2', at: '2026-01-01T00:00:01Z' }),
  ].join('\n') + '\n');
  const ep = endpointOf(inst, 's1');
  seedLedger(home, [{ to: ep, upTo: 0 }]);

  runWaker(home, { AGENT_LINK_MAIL_WAKER_DRY_RUN: '1' });
  runWaker(home, { AGENT_LINK_MAIL_WAKER_DRY_RUN: '1' });

  const ev = readLedger(home);
  assert.equal(ev.filter((e) => e.evt === 'woke').length, 1, '同一条消息只唤醒一次');
  assert.equal(ev.filter((e) => e.evt === 'woke')[0].to, ep);
  assert.equal(ev.some((e) => e.to === inst), false, '旧实例信箱不许重复叫');
  assert.ok(readAudit(home).some((a) => a.action === 'legacy-unrouted' && a.code === 'LEGACY_UNROUTED' && a.pending === 2));
  assert.equal(fs.existsSync(mb.ackCursorPath(inst, 's1')), false, 'waker 不写 ack 游标');
  assert.equal(fs.existsSync(mb.inboxCursorPath(inst, 's1')), false, 'waker 不写 readCursor');
  assert.equal(ev.some((e) => e.evt === 'ack'), false, 'waker 不写 ack 台账');
});

test('B 无桥/离线：没桥的实例不叫不崩；桥拒连如实记 no-channel，不伪造送达', async () => {
  const home = makeHome({ 'sw-on': { kind: 'local-app', port: 1, managementSession: 'mgmt' } });
  useHome(home);
  reg.registerAgent({ name: 'sw-on', sessionId: 'on1' });
  reg.registerAgent({ name: 'sw-off', sessionId: 'off1' });
  await mb.deliver({ from: 'x', to: 'sw-on', toSession: 'on1', text: 'on' });
  await mb.deliver({ from: 'x', to: 'sw-off', toSession: 'off1', text: 'off' });
  seedLedger(home, [{ to: endpointOf('sw-on', 'on1'), upTo: 0 }, { to: endpointOf('sw-off', 'off1'), upTo: 0 }]);

  runWaker(home, { AGENT_LINK_MAIL_WAKER_DRY_RUN: '1' });
  const ev = readLedger(home);
  assert.equal(ev.some((e) => e.evt === 'woke' && e.to === endpointOf('sw-on', 'on1')), true);
  assert.equal(ev.some((e) => e.evt === 'woke' && e.to === endpointOf('sw-off', 'off1')), false, '没有桥就不叫');

  const probe = http.createServer(() => {});
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const deadPort = probe.address().port;
  await new Promise((r) => { probe.close(() => r()); probe.closeAllConnections?.(); });

  const home2 = makeHome();
  const peersPath = writePeers(home2);
  writeBridgeConfig(home2, {
    'sw-down': { kind: 'local-app', port: deadPort, managementSession: 'mgmt', keyLabel: 'wt-label', peerLabel: 'waker-tests' },
  }, peersPath);
  useHome(home2);
  reg.registerAgent({ name: 'sw-down', sessionId: 'd1' });
  await mb.deliver({ from: 'x', to: 'sw-down', toSession: 'd1', text: 'offline' });
  seedLedger(home2, [{ to: endpointOf('sw-down', 'd1'), upTo: 0 }]);

  runWaker(home2);
  const ev2 = readLedger(home2);
  const woke2 = ev2.find((e) => e.evt === 'woke');
  assert.ok(woke2, '桥拒连也要记一笔真实结果');
  assert.equal(woke2.accepted, false, '不许把连不上写成已唤醒/已送达');
  assert.ok(['NO_CHANNEL', 'TIMEOUT', 'BLOCKED'].includes(woke2.error), String(woke2.error));
  assert.ok(readAudit(home2).some((a) => a.action === 'no-channel'));
  assert.equal(fs.existsSync(mb.ackCursorPath('sw-down', 'd1')), false, '失败也不许造 ack');
});