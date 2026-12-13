import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.join(__dirname, '..', 'interface', 'client.mjs');
const PANEL = path.join(__dirname, '..', 'panel', 'server.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}

// 每个 home 播自己的 registry + mailbox（面板只读自己 home 里的文件）
function seed(home, peers, messages) {
  fs.mkdirSync(home, { recursive: true });
  const instances = {};
  for (const p of peers) instances[p] = { kind: 'qoder', displayName: p, reportedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(home, 'registry.json'), JSON.stringify({ instances }, null, 2));
  fs.mkdirSync(path.join(home, 'mailbox'), { recursive: true });
  for (const m of messages) {
    fs.appendFileSync(path.join(home, 'mailbox', `${m.to}.jsonl`), JSON.stringify(m) + '\n');
  }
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

function startProc(script, env) {
  return spawn(process.execPath, [script], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
}

function startPanel(home, port) {
  const proc = startProc(PANEL, { AGENT_LINK_HOME: home, PANEL_PORT: String(port) });
  return waitJson(`http://127.0.0.1:${port}/api/index`).then(() => ({ proc, port })).catch((e) => { proc.kill(); throw e; });
}

function startClient(home, port, extraEnv = {}) {
  const proc = startProc(CLIENT, { AGENT_LINK_HOME: home, CLIENT_PORT: String(port), AGENT_LINK_CLIENT_AUTOCONNECT: '0', ...extraEnv });
  return waitJson(`http://127.0.0.1:${port}/api/health`).then((h) => ({ proc, port, health: h })).catch((e) => { proc.kill(); throw e; });
}

const post = (base, p, obj) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj) }).then((x) => x.json());

test('client 聚合：两实例联系人与消息合并 + 不可达显式标 + 按实例投递（L2 审计）', { timeout: 120000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-agg-'));
  const homeA = path.join(root, 'home-a');
  const homeB = path.join(root, 'home-b');
  const clientHome = path.join(root, 'client-home');
  const regDir = path.join(root, 'reg');
  seed(homeA, ['alpha', 'shared'], [
    { from: 'alpha', to: 'shared', text: 'from-a', at: '2026-01-01T00:00:01.000Z' },
  ]);
  seed(homeB, ['beta', 'shared'], [
    { from: 'beta', to: 'shared', text: 'from-b', at: '2026-01-01T00:00:02.000Z' },
  ]);
  const panelA = await startPanel(homeA, await freePort());
  const panelB = await startPanel(homeB, await freePort());
  const deadPort = await freePort(); // 拿完就关着，制造「不可达」
  // 假 Qoder session-bridge：/health 200，用来证明“经 harness 可投递”来自探测而不是名字
  const bridge = http.createServer((req, res) => {
    if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); return; }
    res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not found"}');
  });
  await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve));
  const bridgePort = bridge.address().port;

  // 客户端 config：两个 local 实例 + 一个挂掉的；registry 源里有 harness win-main，供 /api/declare 声明
  fs.mkdirSync(clientHome, { recursive: true });
  fs.mkdirSync(regDir, { recursive: true });
  fs.writeFileSync(path.join(regDir, 'instances.json'), JSON.stringify({
    version: 2,
    instances: { 'win-main': { kind: 'local-app', productId: 'qoder', port: bridgePort } },
  }, null, 2));
  // 隔离：route-status 的 bridge-config 走临时 home，别读仓库旁的真实配置
  fs.writeFileSync(path.join(clientHome, 'bridge-config.json'), JSON.stringify({ instances: {} }, null, 2));
  fs.writeFileSync(path.join(clientHome, 'app-instances.json'), JSON.stringify({
    schema: 'agent-link-app-instances-v1',
    registrySource: regDir,
    default: 'inst-b',
    instances: {
      'inst-a': { label: '实例A', transport: 'local', panel: { port: panelA.port }, hub: { port: 1 } },
      'inst-b': { label: '实例B', transport: 'local', panel: { port: panelB.port }, hub: { port: 1 } },
      dead: { label: '挂掉的', transport: 'local', panel: { port: deadPort }, hub: { port: 1 } },
    },
  }, null, 2));
  // 隔离：别读真实 ~/.workbuddy/mcp.json
  const fakeMcp = path.join(clientHome, 'workbuddy-mcp.json');
  fs.writeFileSync(fakeMcp, JSON.stringify({
    mcpServers: { agent_link: { type: 'stdio', command: 'node', env: { AGENT_LINK_INSTANCE_NAME: 'workbuddy', AGENT_LINK_INSTANCE_KIND: 'workbuddy', AGENT_LINK_INSTANCE_LABEL: 'WorkBuddy' } } },
  }, null, 2));

  const clientPort = await freePort();
  const client = await startClient(clientHome, clientPort, { AGENT_LINK_WORKBUDDY_MCP: fakeMcp, AGENT_LINK_WB_CDP_PROBE: 'off' });
  const base = `http://127.0.0.1:${clientPort}`;
  t.after(() => {
    client.proc.kill();
    panelA.proc.kill();
    panelB.proc.kill();
    bridge.close();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 已删 */ }
  });

  // 0) 启动即声明：win-main + workbuddy 进 registry（declared），没有 mcp-register 记录
  const reg = JSON.parse(fs.readFileSync(path.join(clientHome, 'registry.json'), 'utf8'));
  assert.equal(reg.instances['win-main'].source, 'declared');
  assert.equal(reg.instances.workbuddy.source, 'declared');

  // 1) 聚合：联系人并集（同名 shared 去重、标注两个实例）+ 消息按时间合并 + 每条带实例标签
  const agg = await waitJson(`${base}/api/aggregate?limit=50`);
  assert.equal(agg.ok, true);
  assert.equal(agg.defaultInstance, 'inst-b');
  assert.equal(agg.totals.instances, 4, '两个 local 实例 + dead + 真源登记项 win-main');
  assert.equal(agg.totals.reachable, 2, 'dead/win-main 没有消息聚合但整体不挂');
  const byInstance = Object.fromEntries(agg.instances.map((x) => [x.name, x]));
  assert.equal(byInstance['inst-a'].reachable, true);
  assert.equal(byInstance['inst-b'].reachable, true);
  assert.equal(byInstance.dead.reachable, false);
  assert.equal(byInstance.dead.status, 'offline');
  assert.ok(byInstance.dead.error && byInstance.dead.error.message, '不可达要带原因');
  assert.ok(byInstance.dead.error.next, '不可达要带下一步');
  assert.equal(byInstance['win-main'].reachable, false, '登记项没有面板地址：仍不进消息聚合');
  // 经 harness 探测证实 http-inject：可以标可投递，但绝不改成 reachable/假绿
  assert.equal(byInstance['win-main'].deliverable, true);
  assert.equal(byInstance['win-main'].route.verified, true);
  assert.equal(byInstance['win-main'].route.harness, 'qoder');
  assert.equal(byInstance['win-main'].error, null, '已验证可投递的成员不该在聚合里打红条');

  const contacts = Object.fromEntries(agg.contacts.map((c) => [c.name, c]));
  assert.deepEqual(Object.keys(contacts).sort(), ['alpha', 'beta', 'shared']);
  assert.deepEqual(contacts.shared.instances.slice().sort(), ['inst-a', 'inst-b']);

  const texts = agg.messages.map((m) => m.text);
  assert.deepEqual(texts, ['from-a', 'from-b'], '按时间排序');
  assert.equal(agg.messages[0].instance, 'inst-a');
  assert.equal(agg.messages[0].instanceLabel, '实例A');
  assert.equal(agg.messages[1].instanceLabel, '实例B');

  // 2) 前端骨架：对话/项目 tab + 聚合接口挂上
  const html = await fetch(`${base}/`).then((x) => x.text());
  assert.match(html, /data-view="chat"/);
  assert.match(html, /data-view="project"/);
  assert.match(html, /id="session-overlay"/);
  assert.equal((await fetch(`${base}/app.js`)).status, 200);

  // 3) 按实例投递：投到 inst-b，消息真的进了那边 mailbox；L2 审计留痕
  const sent = await post(base, '/api/send', { instance: 'inst-b', to: 'beta', text: 'hello-agg' });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(sent.delivered, false);
  assert.equal(sent.deliveryState, 'queued');
  assert.equal(sent.tier, 2);
  assert.equal(sent.verb, 'client.send');
  assert.ok(sent.auditRef && sent.auditRef.seq > 0, 'send 必须落审计链');
  const mailB = fs.readFileSync(path.join(homeB, 'mailbox', 'beta.jsonl'), 'utf8');
  assert.match(mailB, /hello-agg/);

  // 4) 不传 instance 时用配置默认（inst-b）
  const defaulted = await post(base, '/api/send', { to: 'beta', text: 'default-target' });
  assert.equal(defaulted.ok, true, JSON.stringify(defaulted));
  assert.equal(defaulted.instance, 'inst-b');
  assert.match(fs.readFileSync(path.join(homeB, 'mailbox', 'beta.jsonl'), 'utf8'), /default-target/);

  // 5) 投到不可达实例：结构化失败，带原因与下一步，不是静默
  const deadSend = await post(base, '/api/send', { instance: 'dead', to: 'beta', text: 'nope' });
  assert.equal(deadSend.ok, false);
  assert.equal(deadSend.error.code, 'UNREACHABLE');
  assert.ok(deadSend.error.next);

  // 6) POST /api/declare 幂等补声明；审计为 L1
  const decl1 = await post(base, '/api/declare', {});
  assert.equal(decl1.ok, true, JSON.stringify(decl1));
  assert.equal(decl1.tier, 1);
  assert.equal(decl1.verb, 'client.declare');
  const decl2 = await post(base, '/api/declare', {});
  assert.equal(decl2.ok, true);
  assert.deepEqual(decl2.declared, [], '第二次不新增');
  assert.deepEqual(decl2.unchanged.slice().sort(), ['win-main', 'workbuddy']);
  const reg2 = JSON.parse(fs.readFileSync(path.join(clientHome, 'registry.json'), 'utf8'));
  assert.equal(reg2.instances['win-main'].session ?? null, null);
  assert.equal(reg2.instances['win-main'].port ?? null, null);

  // 7) 审计链里两种动作都在
  const auditPath = path.join(clientHome, 'project-tree', 'audit.jsonl');
  assert.ok(fs.existsSync(auditPath), '审计文件应存在');
  const audit = fs.readFileSync(auditPath, 'utf8');
  assert.match(audit, /"verb":"client\.send"/);
  assert.match(audit, /"verb":"client\.declare"/);
});