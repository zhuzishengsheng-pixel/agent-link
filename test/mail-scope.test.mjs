// 消息语义分离：direct（用户↔实例）/ group（用户群发）/ agent（Agent 协作）。
// 覆盖：写侧 scope、读侧 legacy 归类（不改原文件、不丢消息）、MCP link_send/inbox 携带 scope、
// 客户端聚合标注与「私聊不混入 Agent 协作」。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const CLIENT = path.join(ROOT, 'interface', 'client.mjs');
const PANEL = path.join(ROOT, 'panel', 'server.mjs');
const MCP_SERVER = path.join(ROOT, 'mcp-server.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmpHome(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `agent-link-scope-${prefix}-${process.pid}-`));
}

function appendLegacy(home, to, msg) {
  fs.mkdirSync(path.join(home, 'mailbox'), { recursive: true });
  fs.appendFileSync(path.join(home, 'mailbox', `${to}.jsonl`), JSON.stringify(msg) + '\n');
}

function mailboxBytes(home, name) {
  return fs.readFileSync(path.join(home, 'mailbox', `${name}.jsonl`), 'utf8');
}

// ---------------------------------------------------------------- 单元：mailbox scope 模型

test('mailbox scope：写侧落 scope + 读侧 legacy 归类（不改原文件、不丢消息）', async (t) => {
  const home = tmpHome('unit');
  const prevHome = process.env.AGENT_LINK_HOME;
  process.env.AGENT_LINK_HOME = home;
  const mb = await import('#delivery/mailbox.mjs');
  t.after(() => {
    if (prevHome == null) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prevHome;
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* 清理 */ }
  });

  await t.test('显式 scope 写盘并原样回传', async () => {
    const d = await mb.deliver({ from: 'win-sec', to: 'main', text: 'agent-hop', scope: 'agent' });
    assert.equal(d.ok, true);
    assert.equal(d.message.scope, 'agent');
    const line = JSON.parse(mailboxBytes(home, 'main').trim().split('\n').at(-1));
    assert.equal(line.scope, 'agent');
  });

  await t.test('缺省 scope 按身份推导：控制台=用户(direct)，Agent=agent', async () => {
    assert.equal((await mb.deliver({ from: 'panel', to: 'main', text: 'from console' })).message.scope, 'direct');
    assert.equal((await mb.deliver({ from: 'user', to: 'main', text: 'from user' })).message.scope, 'direct');
    assert.equal((await mb.deliver({ from: 'win-sec', to: 'main', text: 'peer talk' })).message.scope, 'agent');
  });

  await t.test('非法 scope 返回 BAD_INPUT，不落盘', async () => {
    const before = mailboxBytes(home, 'main');
    const r = await mb.deliver({ from: 'win-sec', to: 'main', text: 'bad', scope: 'broadcast' });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'BAD_INPUT');
    assert.equal(mailboxBytes(home, 'main'), before);
  });

  await t.test('legacy 消息（无 scope）：from/to 任一为 user → direct，其余 agent；meta.scope 优先；文件不被改写', () => {
    appendLegacy(home, 'legacy', { from: 'user', to: 'legacy', text: 'legacy-user', at: '2026-01-01T00:00:01.000Z' });
    appendLegacy(home, 'legacy', { from: 'win-sec', to: 'legacy', text: 'legacy-agent', at: '2026-01-01T00:00:02.000Z' });
    appendLegacy(home, 'legacy', { from: 'legacy', to: 'user', text: 'agent-reply-to-user', at: '2026-01-01T00:00:03.000Z' });
    appendLegacy(home, 'legacy', { from: 'linux', to: 'legacy', text: 'legacy-group', at: '2026-01-01T00:00:04.000Z', meta: { scope: 'group' } });
    const before = mailboxBytes(home, 'legacy');
    const r = mb.inbox({ name: 'legacy', since: 0, limit: 50 });
    assert.equal(r.ok, true);
    assert.equal(r.total, 4, 'legacy 消息一条都不能丢');
    const byText = Object.fromEntries(r.messages.map((m) => [m.text, m]));
    assert.equal(byText['legacy-user'].scope, 'direct');
    assert.equal(byText['legacy-user'].fromKind, 'user');
    assert.equal(byText['legacy-agent'].scope, 'agent');
    assert.equal(byText['legacy-agent'].fromKind, 'agent');
    assert.equal(byText['agent-reply-to-user'].scope, 'direct', '实例→user 也是私聊');
    assert.equal(byText['agent-reply-to-user'].toKind, 'user');
    assert.equal(byText['legacy-group'].scope, 'group', 'meta.scope 穿过面板 hop');
    assert.deepEqual(r.scopes, { direct: 2, group: 1, agent: 1 });
    assert.equal(mailboxBytes(home, 'legacy'), before, '读侧归类绝不改写原始文件');
  });

  await t.test('isDirectBetween：私聊只认用户两端，Agent↔Agent 排除', () => {
    const msgs = mb.inbox({ name: 'legacy', since: 0, limit: 50 }).messages;
    const direct = msgs.filter((m) => mb.isDirectBetween(m, 'legacy')).map((m) => m.text);
    assert.deepEqual(direct.sort(), ['agent-reply-to-user', 'legacy-user'].sort(), 'group/agent 都不进私聊');
    const agentMsg = msgs.find((m) => m.text === 'legacy-agent');
    assert.equal(mb.isDirectBetween(agentMsg, 'legacy'), false);
    assert.equal(mb.isDirectBetween(msgs.find((m) => m.text === 'legacy-group'), 'legacy'), false, '群发不是私聊');
  });

  await t.test('wait 立即返回时同样带 scope 注解', async () => {
    const r = await mb.wait({ name: 'legacy', since: 0, timeoutMs: 500 });
    assert.equal(r.timedOut, false);
    assert.ok(r.messages.every((m) => ['direct', 'group', 'agent'].includes(m.scope)));
    assert.ok(r.messages.every((m) => ['user', 'agent'].includes(m.fromKind)));
  });
});

// ---------------------------------------------------------------- MCP：Agent 可区分消息来源

class Mcp {
  constructor(home) {
    this.seq = 0;
    this.pending = new Map();
    this.buf = '';
    this.child = spawn(process.execPath, [MCP_SERVER], { env: { ...process.env, AGENT_LINK_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d) => {
      this.buf += d;
      let idx;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        let j; try { j = JSON.parse(line); } catch { continue; }
        if (j.id !== undefined && this.pending.has(j.id)) {
          const { resolve, reject } = this.pending.get(j.id);
          this.pending.delete(j.id);
          if (j.error) reject(new Error(JSON.stringify(j.error))); else resolve(j.result);
        }
      }
    });
    this.child.stderr.on('data', () => { /* MCP 日志不参与断言 */ });
  }
  rpc(method, params) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async call(name, args = {}) {
    const r = await this.rpc('tools/call', { name, arguments: args });
    return { obj: JSON.parse(r.content[0].text), isError: !!r.isError };
  }
  close() { try { this.child.kill(); } catch { /* 已退 */ } }
}

test('MCP：link_send 标 agent，link_inbox 带 scope 与 from 身份', async (t) => {
  const home = tmpHome('mcp');
  const mcp = new Mcp(home);
  t.after(() => { mcp.close(); try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* 清理 */ } });
  await mcp.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'scope-test', version: '0' } });

  await t.test('Agent→Agent 出站：返回体与落盘都带 scope=agent', async () => {
    await mcp.call('link_register', { name: 'alpha' });
    await mcp.call('link_register', { name: 'beta' });
    const s = await mcp.call('link_send', { to: 'beta', text: 'agent-only' });
    assert.equal(s.obj.ok, true);
    assert.equal(s.obj.message.scope, 'agent');
    const line = JSON.parse(fs.readFileSync(path.join(home, 'mailbox', 'beta.jsonl'), 'utf8').trim().split('\n').at(-1));
    assert.equal(line.scope, 'agent');
  });

  await t.test('Agent 收件箱能分清「用户私聊」与「别的 Agent」', async () => {
    // 面板写入的旧消息：无 scope、from=panel → 读侧归为 direct / 人侧
    fs.appendFileSync(path.join(home, 'mailbox', 'beta.jsonl'),
      JSON.stringify({ from: 'panel', to: 'beta', text: 'user-said-hi', at: '2026-01-01T00:00:00.000Z', meta: null }) + '\n');
    const r = await mcp.call('link_inbox', { name: 'beta', since: 0 });
    assert.equal(r.obj.ok, true);
    assert.equal(r.obj.messages.length, 2);
    const byText = Object.fromEntries(r.obj.messages.map((m) => [m.text, m]));
    assert.equal(byText['agent-only'].scope, 'agent');
    assert.equal(byText['agent-only'].fromKind, 'agent');
    assert.equal(byText['user-said-hi'].scope, 'direct');
    assert.equal(byText['user-said-hi'].fromKind, 'user');
    assert.deepEqual(r.obj.scopes, { direct: 1, group: 0, agent: 1 });
  });

  await t.test('onboard 讲清 scope 约定', async () => {
    const g = await mcp.call('link_onboard');
    assert.match(g.obj.conventions.scope, /direct/);
    const inboxTool = g.obj.tools.find((x) => x.name === 'link_inbox');
    assert.match(inboxTool.description, /fromKind=user/);
  });
});

// ---------------------------------------------------------------- 集成：客户端聚合标注 + 私聊过滤

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}

function startProc(script, env) {
  return spawn(process.execPath, [script], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
}

function waitJson(url, timeoutMs = 9000) {
  return (async () => {
    const started = Date.now();
    let lastErr = null;
    while (Date.now() - started < timeoutMs) {
      try {
        const r = await fetch(url);
        if (r.ok) return await r.json();
        lastErr = new Error(`HTTP ${r.status}`);
      } catch (e) { lastErr = e; }
      await sleep(180);
    }
    throw lastErr || new Error(`timeout ${url}`);
  })();
}

function seedPanelHome(home, peers, messages) {
  fs.mkdirSync(home, { recursive: true });
  const instances = {};
  for (const p of peers) instances[p] = { kind: 'qoder', displayName: p, reportedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(home, 'registry.json'), JSON.stringify({ instances }, null, 2));
  fs.mkdirSync(path.join(home, 'mailbox'), { recursive: true });
  for (const m of messages) {
    fs.appendFileSync(path.join(home, 'mailbox', `${m.to}.jsonl`), JSON.stringify(m) + '\n');
  }
}

const post = (base, p, obj) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj) }).then((x) => x.json());

test('客户端聚合：每条带 scope；私聊只含用户↔实例；群发/协作不混入', { timeout: 120000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-scope-agg-'));
  const panelHome = path.join(root, 'panel-home');
  const clientHome = path.join(root, 'client-home');
  const regDir = path.join(root, 'reg');
  fs.mkdirSync(clientHome, { recursive: true });
  fs.mkdirSync(regDir, { recursive: true });

  // 面板信箱：用户私聊(旧式 from=panel) / 群发(meta.scope) / Agent 协作两条（其中一条来自第三方 Agent 发给我方实例）
  seedPanelHome(panelHome, ['alpha', 'gamma'], [
    { from: 'panel', to: 'alpha', text: 'user-private', at: '2026-01-01T00:00:01.000Z', meta: null },
    { from: 'panel', to: 'alpha', text: 'user-group-cast', at: '2026-01-01T00:00:02.000Z', meta: { scope: 'group' } },
    { from: 'gamma', to: 'alpha', text: 'agent-talk-in', at: '2026-01-01T00:00:03.000Z' },
    { from: 'alpha', to: 'gamma', text: 'agent-talk-out', at: '2026-01-01T00:00:04.000Z' },
  ]);
  fs.writeFileSync(path.join(clientHome, 'app-instances.json'), JSON.stringify({
    schema: 'agent-link-app-instances-v1',
    registrySource: regDir,
    default: 'inst',
    instances: { inst: { label: '实例', transport: 'local', panel: { port: 0 }, hub: { port: 1 } } },
  }, null, 2));

  const panelPort = await freePort();
  const proxyPort = await freePort();
  let blockIndex = false;
  let blockedIndexRequests = 0;
  const cfg = JSON.parse(fs.readFileSync(path.join(clientHome, 'app-instances.json'), 'utf8'));
  cfg.instances.inst.panel.port = proxyPort;
  fs.writeFileSync(path.join(clientHome, 'app-instances.json'), JSON.stringify(cfg, null, 2));

  const panel = startProc(PANEL, { AGENT_LINK_HOME: panelHome, PANEL_PORT: String(panelPort), AGENT_LINK_MCP_PORT: String(await freePort()) });
  const clientPort = await freePort();
  let client = null;
  let proxy = null;
  t.after(() => {
    try { panel.kill(); } catch { /* 已退 */ }
    if (client) { try { client.kill(); } catch { /* 已退 */ } }
    if (proxy) { try { proxy.closeAllConnections(); proxy.close(); } catch { /* 已关 */ } }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 清理 */ }
  });

  await waitJson(`http://127.0.0.1:${panelPort}/api/index`);
  proxy = http.createServer((req, res) => {
    if (blockIndex && req.url.split('?')[0] === '/api/index') {
      blockedIndexRequests++;
      res.writeHead(503, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: { code: 'TEST_INDEX_BLOCKED' } }));
    }
    const upstream = http.request({
      host: '127.0.0.1', port: panelPort, path: req.url, method: req.method,
      headers: { ...req.headers, host: `127.0.0.1:${panelPort}` },
    }, (upRes) => {
      res.writeHead(upRes.statusCode, upRes.headers);
      upRes.pipe(res);
    });
    upstream.on('error', () => {
      if (res.headersSent) res.destroy();
      else { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: { code: 'TEST_PROXY_ERROR' } })); }
    });
    req.pipe(upstream);
  });
  await new Promise((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(proxyPort, '127.0.0.1', () => { proxy.off('error', reject); resolve(); });
  });
  client = startProc(CLIENT, { AGENT_LINK_HOME: clientHome, CLIENT_PORT: String(clientPort), AGENT_LINK_CLIENT_AUTOCONNECT: '0' });
  await waitJson(`http://127.0.0.1:${clientPort}/api/health`);
  const base = `http://127.0.0.1:${clientPort}`;

  await t.test('每条消息带 scope/fromKind/toKind，总数不丢', async () => {
    const agg = await waitJson(`${base}/api/aggregate?limit=50`);
    assert.equal(agg.ok, true);
    assert.equal(agg.messages.length, 4);
    const byText = Object.fromEntries(agg.messages.map((m) => [m.text, m]));
    assert.equal(byText['user-private'].scope, 'direct');
    assert.equal(byText['user-private'].fromKind, 'user');
    assert.equal(byText['user-group-cast'].scope, 'group');
    assert.equal(byText['agent-talk-in'].scope, 'agent');
    assert.equal(byText['agent-talk-in'].fromKind, 'agent');
    assert.equal(byText['agent-talk-out'].scope, 'agent');
    assert.deepEqual(agg.totals.scopes, { direct: 1, group: 1, agent: 2 });
  });

  await t.test('私聊集合（与前端同口径）：只含用户↔实例，Agent 协作流被排除', async () => {
    const agg = await waitJson(`${base}/api/aggregate?limit=50`);
    const { isDirectBetween } = await import('#delivery/mailbox.mjs');
    const priv = agg.messages.filter((m) => isDirectBetween(m, 'alpha')).map((m) => m.text);
    assert.deepEqual(priv, ['user-private'], 'group 与 agent 都不得混入私聊');
    assert.ok(!priv.includes('agent-talk-in') && !priv.includes('agent-talk-out'));
  });

  await t.test('客户端私聊发送：落盘 meta.scope=direct，聚合显示 scope=direct', async () => {
    const primed = await fetch(`${base}/api/instances?fresh=1`).then((x) => x.json());
    assert.equal(primed.ok, true, JSON.stringify(primed));
    assert.equal(primed.instances.find((x) => x.name === 'inst')?.status, 'online');
    // 发送只能复用刚取得的 online 缓存，不能重新构建 /api/index。
    blockIndex = true;
    let r;
    try {
      r = await post(base, '/api/send', { instance: 'inst', to: 'alpha', text: 'new-private' });
      assert.equal(blockedIndexRequests, 0, '发送时不应再次请求 /api/index');
    } finally { blockIndex = false; }
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.delivered, false);
    assert.equal(r.deliveryState, 'queued');
    const line = JSON.parse(fs.readFileSync(path.join(panelHome, 'mailbox', 'alpha.jsonl'), 'utf8').trim().split('\n').at(-1));
    assert.equal(line.meta.scope, 'direct', 'scope 穿过面板 hop 落在 meta');
    const agg = await waitJson(`${base}/api/aggregate?limit=50`);
    const m = agg.messages.find((x) => x.text === 'new-private');
    assert.equal(m.scope, 'direct');
    assert.equal(m.fromKind, 'user');
  });

  await t.test('客户端群发：每个收件人落 meta.scope=group，聚合显示 group', async () => {
    const r = await post(base, '/api/send', { instance: 'inst', to: '__group__', text: 'new-group' });
    assert.equal(r.ok, true, JSON.stringify(r));
    for (const name of ['alpha', 'gamma']) {
      const line = JSON.parse(fs.readFileSync(path.join(panelHome, 'mailbox', `${name}.jsonl`), 'utf8').trim().split('\n').at(-1));
      assert.equal(line.meta.scope, 'group', `${name} 的群发副本要带 group`);
    }
    const agg = await waitJson(`${base}/api/aggregate?limit=50`);
    const groups = agg.messages.filter((x) => x.text === 'new-group');
    assert.equal(groups.length, 2);
    assert.ok(groups.every((x) => x.scope === 'group'));
  });
});