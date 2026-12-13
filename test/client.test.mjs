import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { removeTempDir } from './helpers/temp-dir.mjs';
// 纯函数单测（不起服务、不探端口）：只验证注册成员的状态文案。
import { registryRouteView } from '#interface/client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.join(__dirname, '..', 'interface', 'client.mjs');
const PANEL = path.join(__dirname, '..', 'panel', 'server.mjs');
const FAKE_SSH = path.join(__dirname, 'fixtures', 'fake-ssh.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function seed(home, peers) {
  fs.mkdirSync(home, { recursive: true });
  const instances = {};
  for (const p of peers) instances[p] = { kind: 'qoder', displayName: p, reportedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(home, 'registry.json'), JSON.stringify({ instances }, null, 2));
  fs.mkdirSync(path.join(home, 'mailbox'), { recursive: true });
  fs.writeFileSync(path.join(home, 'mailbox', `${peers[0]}.jsonl`), JSON.stringify({ from: 'x', to: peers[0], text: 'hi', at: new Date().toISOString() }) + '\n');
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

// 起一个面板：独立 home + 随机端口，等它报 [panel]
function startPanel(home, port) {
  const proc = startProc(PANEL, { AGENT_LINK_HOME: home, PANEL_PORT: String(port) });
  return waitJson(`http://127.0.0.1:${port}/api/index`).then(() => ({ proc, port })).catch((e) => { proc.kill(); throw e; });
}

function startClient(home, port, extraEnv = {}) {
  const proc = startProc(CLIENT, { AGENT_LINK_HOME: home, CLIENT_PORT: String(port), AGENT_LINK_CLIENT_AUTOCONNECT: '0', ...extraEnv });
  return waitJson(`http://127.0.0.1:${port}/api/health`).then((h) => ({ proc, port, health: h })).catch((e) => { proc.kill(); throw e; });
}

test('client：实例列表 + 本机面板在线 + SSH 通道连接/断开/重连（假 ssh 转发）', { timeout: 120000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-client-'));
  const homeA = path.join(root, 'home-a');
  const homeB = path.join(root, 'home-b');
  const clientHome = path.join(root, 'client-home');
  seed(homeA, ['alpha']);
  seed(homeB, ['beta', 'gamma']);

  const panelA = await startPanel(homeA, await freePort());
  const panelB = await startPanel(homeB, await freePort());
  const tunnelLocal = await freePort();
  const registryDir = path.join(root, 'reg');
  fs.mkdirSync(registryDir, { recursive: true });
  fs.writeFileSync(path.join(registryDir, 'instances.json'), JSON.stringify({
    version: 2,
    instances: { outside: { kind: 'local-app', productId: 'qoder', host: 'somewhere/OS', port: panelB.port } },
  }, null, 2));

  // 本地实例 + 远端实例（bin=node 跑 fake-ssh；args 模板里的 {fwdPanel} 由客户端填成本机口→远端口）
  fs.mkdirSync(clientHome, { recursive: true });
  fs.writeFileSync(path.join(clientHome, 'app-instances.json'), JSON.stringify({
    schema: 'agent-link-app-instances-v1',
    registrySource: registryDir,
    default: 'local',
    instances: {
      local: { label: '本机', transport: 'local', panel: { port: panelA.port }, hub: { port: 1 } },
      remote: {
        label: '远端', transport: 'ssh', autoConnect: false,
        ssh: { bin: process.execPath, target: 'fake-target', args: [FAKE_SSH, '{fwdPanel}', '{target}'] },
        remote: { panelPort: panelB.port },
        local: { panelPort: tunnelLocal },
      },
    },
  }, null, 2));

  const clientPort = await freePort();
  const client = await startClient(clientHome, clientPort);
  const base = `http://127.0.0.1:${clientPort}`;
  t.after(() => {
    client.proc.kill();
    panelA.proc.kill();
    panelB.proc.kill();
    removeTempDir(root);
  });

  // 1) 列表：本机在线（带真实 peer 统计），远端离线（通道未连），真源登记项也在
  const list = await waitJson(`${base}/api/instances?fresh=1`);
  assert.equal(list.ok, true);
  assert.equal(list.home, path.resolve(clientHome));
  assert.ok(list.registry.found, '应读到实例真源');
  const byName = Object.fromEntries(list.instances.map((x) => [x.name, x]));
  assert.equal(byName.local.status, 'online');
  assert.equal(byName.local.detail.peerCount, 1);
  assert.equal(byName.local.panelUrl, `http://127.0.0.1:${panelA.port}/`);
  assert.equal(byName.remote.status, 'offline');
  assert.equal(byName.remote.tunnel.state, 'down');
  assert.equal(byName.outside.source, 'registry');
  // 仅注册成员不按 TCP 连通放绿：要有 route-status 探测证据才算可投递。
  assert.equal(byName.outside.route.verified, false, '不能因为 registry 有名字/端口在听就显示 verified');
  assert.equal(byName.outside.status, 'registered');
  assert.equal(byName.outside.statusLabel, '仅登记·无投递通道');

  // 2) 连接远端：客户端自己拉起 ssh 转发，能看到远端面板的数据
  const conn = await fetch(`${base}/api/connect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'remote' }) }).then((x) => x.json());
  assert.equal(conn.ok, true, JSON.stringify(conn));
  assert.equal(conn.panelUrl, `http://127.0.0.1:${tunnelLocal}/`);
  const remoteIndex = await fetch(conn.panelUrl + 'api/index').then((x) => x.json());
  assert.equal(remoteIndex.ok, true);
  assert.equal(remoteIndex.home, path.resolve(homeB));
  assert.equal(remoteIndex.peerCount, 2);

  const state = JSON.parse(fs.readFileSync(path.join(clientHome, 'client-state.json'), 'utf8'));
  assert.equal(state.current, 'remote');
  assert.equal(state.tunnels.remote.state, 'up');
  assert.ok(state.tunnels.remote.pid > 0);
  assert.equal(state.tunnels.remote.localPanelPort, tunnelLocal);

  // 状态记忆：再查一次列表，current 仍是 remote
  const list2 = await waitJson(`${base}/api/instances?fresh=1`);
  assert.equal(list2.current, 'remote');
  assert.equal(list2.instances.find((x) => x.name === 'remote').status, 'online');

  // 3) /open 会 302 到当前实例的面板
  const openRes = await fetch(`${base}/open`, { redirect: 'manual' });
  assert.equal(openRes.status, 302);
  assert.equal(openRes.headers.get('location'), `http://127.0.0.1:${tunnelLocal}/`);

  // 4) 通道断开：停掉转发进程，列表如实标离线；再点重连能恢复
  const tunnelPid = state.tunnels.remote.pid;
  process.kill(tunnelPid);
  await sleep(800);
  const list3 = await waitJson(`${base}/api/instances?fresh=1`);
  const remote3 = list3.instances.find((x) => x.name === 'remote');
  assert.equal(remote3.status, 'offline');
  assert.equal(remote3.tunnel.state, 'down');

  const restarted = await fetch(`${base}/api/tunnel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'remote', action: 'restart' }) }).then((x) => x.json());
  assert.equal(restarted.ok, true, JSON.stringify(restarted));
  assert.equal(restarted.instance.status, 'online');
  assert.equal(restarted.instance.tunnel.state, 'up');

  // 5) 页面与静态资源
  const html = await fetch(`${base}/`).then((x) => x.text());
  assert.match(html, /Agent Link 客户端/);
  assert.equal((await fetch(`${base}/app.js`)).status, 200);
  assert.equal((await fetch(`${base}/style.css`)).status, 200);
  // API 只读入口形状
  const status = await waitJson(`${base}/api/status`);
  assert.equal(status.ok, true);
  assert.equal(status.current, 'remote');
  assert.ok(Array.isArray(status.instances));
});

test('client：单次超时为待证实，连续超时才离线，本机与 SSH 同口径', { timeout: 60000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-client-timeout-'));
  const home = path.join(root, 'home');
  const slowPort = await freePort();
  const deadPort = await freePort();
  let delayed = true;
  const slow = http.createServer((req, res) => {
    const respond = () => {
      if (req.url === '/api/index') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, home }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    };
    if (delayed) setTimeout(respond, 2400);
    else respond();
  });
  await new Promise((resolve) => slow.listen(slowPort, '127.0.0.1', resolve));

  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'app-instances.json'), JSON.stringify({
    schema: 'agent-link-app-instances-v1',
    default: 'local',
    instances: {
      local: { label: '慢本机', transport: 'local', panel: { port: slowPort }, hub: { port: 1 } },
      remote: {
        label: '慢 SSH', transport: 'ssh', autoConnect: false,
        ssh: { bin: process.execPath, target: 'unused', args: [FAKE_SSH, '{fwdPanel}', '{target}'] },
        remote: { panelPort: slowPort }, local: { panelPort: slowPort },
      },
      dead: { label: '明确拒连', transport: 'local', panel: { port: deadPort }, hub: { port: 1 } },
    },
  }, null, 2));
  fs.writeFileSync(path.join(home, 'client-state.json'), JSON.stringify({
    version: 1, current: 'local',
    tunnels: { remote: { pid: process.pid, localPanelPort: slowPort, localHubPort: null, state: 'up' } },
  }, null, 2));

  const port = await freePort();
  const client = await startClient(home, port);
  t.after(() => {
    client.proc.kill();
    slow.close();
    if (typeof slow.closeAllConnections === 'function') slow.closeAllConnections();
    removeTempDir(root);
  });
  const base = `http://127.0.0.1:${port}`;
  const byName = (list) => Object.fromEntries(list.instances.map((x) => [x.name, x]));

  const first = byName(await waitJson(`${base}/api/instances?fresh=1`));
  for (const name of ['local', 'remote']) {
    assert.equal(first[name].status, 'unknown', `${name} 单次 1600ms 超时不能判离线`);
    assert.equal(first[name].statusLabel, '待证实');
    assert.equal(first[name].error, 'timeout');
  }
  assert.equal(first.dead.status, 'offline', '明确 ECONNREFUSED 应立即离线');

  const second = byName(await waitJson(`${base}/api/instances?fresh=1`));
  for (const name of ['local', 'remote']) assert.equal(second[name].status, 'offline', `${name} 连续两次超时才离线`);

  delayed = false;
  const recovered = byName(await waitJson(`${base}/api/instances?fresh=1`));
  for (const name of ['local', 'remote']) assert.equal(recovered[name].status, 'online', `${name} 成功响应后清零连续失败`);

  delayed = true;
  const afterReset = byName(await waitJson(`${base}/api/instances?fresh=1`));
  for (const name of ['local', 'remote']) assert.equal(afterReset[name].status, 'unknown', `${name} 清零后再次超时应回到待证实`);
});

test('client：仅注册成员按 route-status 判定（Qoder 经 harness 可投递、无证据不放绿）', { timeout: 90000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-client-route-'));
  const clientHome = path.join(root, 'client-home');
  const regDir = path.join(root, 'reg');
  const deadPort = await freePort();
  // 假 Qoder session-bridge：只在 /health 回 200；只读探测，不投递任何消息
  const bridge = http.createServer((req, res) => {
    if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); return; }
    res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not found"}');
  });
  await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve));
  const bridgePort = bridge.address().port;

  fs.mkdirSync(regDir, { recursive: true });
  fs.writeFileSync(path.join(regDir, 'instances.json'), JSON.stringify({
    version: 2,
    instances: {
      'win-main': { kind: 'qoder', displayName: 'WIN-MAIN', reach: 'stdio:mcp-server', port: bridgePort },
      'win-sec': { kind: 'qoder', displayName: 'WIN-SEC', reach: 'stdio:mcp-server', port: deadPort },
      workbuddy: { kind: 'workbuddy', displayName: 'WorkBuddy', reach: 'stdio:mcp-server' },
    },
  }, null, 2));
  fs.mkdirSync(clientHome, { recursive: true });
  fs.writeFileSync(path.join(clientHome, 'app-instances.json'), JSON.stringify({
    schema: 'agent-link-app-instances-v1',
    registrySource: regDir,
    default: 'local',
    instances: { local: { label: '本机', transport: 'local', panel: { port: deadPort }, hub: { port: 1 } } },
  }, null, 2));
  // 隔离：route-status 的 bridge-config 走临时 home，别读仓库旁的真实配置
  fs.writeFileSync(path.join(clientHome, 'bridge-config.json'), JSON.stringify({ instances: {} }, null, 2));
  const fakeMcp = path.join(clientHome, 'mcp.json');
  fs.writeFileSync(fakeMcp, JSON.stringify({ mcpServers: {} }, null, 2));

  const port = await freePort();
  // 关掉真实管道发现 + CDP 状态探测：WorkBuddy 判定要可复现，不能被本机是否有活会话/9223 左右（只会更保守）。
  const client = await startClient(clientHome, port, { AGENT_LINK_WORKBUDDY_MCP: fakeMcp, AGENT_LINK_WB_DISCOVERY: 'off', AGENT_LINK_WB_CDP_PROBE: 'off' });
  t.after(() => {
    client.proc.kill();
    bridge.close();
    removeTempDir(root);
  });

  const base = `http://127.0.0.1:${port}`;
  const list = await waitJson(`${base}/api/instances?fresh=1`);
  const byName = Object.fromEntries(list.instances.map((x) => [x.name, x]));

  // 探测证实 http-inject 活着：可以放绿，但只证明可投递
  assert.equal(byName['win-main'].status, 'route-verified');
  assert.equal(byName['win-main'].route.verified, true);
  assert.equal(byName['win-main'].route.harness, 'qoder');
  assert.equal(byName['win-main'].route.selected.type, 'http-inject');
  assert.match(byName['win-main'].statusLabel, /可投递/);

  // 端口没监听：探测失败就不是 verified，也不能退回“桥口在线”的假绿
  assert.equal(byName['win-sec'].route.verified, false);
  assert.equal(byName['win-sec'].status, 'registered');
  assert.equal(byName['win-sec'].statusLabel, '仅登记·无投递通道');

  // 有可尝试通道（CDP 9223 未证实 + gateway 无管道）但未证实可送达：只算 attemptable
  assert.equal(byName.workbuddy.route.attemptable, true);
  assert.equal(byName.workbuddy.route.verified, false);
  assert.equal(byName.workbuddy.route.verifiedVia, null, '没证实就不点名通道');
  assert.equal(byName.workbuddy.status, 'route-attemptable');
  assert.equal(byName.workbuddy.statusLabel, '有通道·待证实');

  // 聚合视图：verified 成员不产生红条（没有面板，reachable 仍为 false）；其余两种如实标
  const agg = await waitJson(`${base}/api/aggregate?limit=20`);
  const aggByName = Object.fromEntries(agg.instances.map((x) => [x.name, x]));
  assert.equal(aggByName['win-main'].reachable, false);
  assert.equal(aggByName['win-main'].deliverable, true);
  assert.equal(aggByName['win-main'].error, null, '已验证可投递的成员不该带红条原因');
  assert.equal(aggByName['win-sec'].deliverable, false);
  assert.ok(aggByName['win-sec'].error, '两条通道都不可用的成员要如实给原因');
  assert.equal(aggByName.workbuddy.attemptable, true);
  assert.equal(aggByName.workbuddy.error, null, '有可尝试通道时不打红条，只标未证实');
});

test('client：注册成员状态文案——CDP 已证实就点名 cdp，不再写「有通道·待证实」', () => {
  // 事故口径：gateway sidecar 未发现、CDP 页面唯一匹配成功 → 标签必须是「可投递（cdp）」。
  const cdpVerified = registryRouteView({
    verified: true,
    attemptable: true,
    harness: 'workbuddy',
    selected: { id: 'gateway', type: 'http-api', status: 'unresolved' },
    verifiedVia: { id: 'cdp', type: 'http-api', adapter: 'wb-cdp' },
    routes: [
      { id: 'gateway', type: 'http-api', status: 'unresolved', verified: false, attemptable: true },
      { id: 'cdp', type: 'http-api', status: 'ok', verified: true, attemptable: true },
    ],
  });
  assert.equal(cdpVerified.status, 'route-verified');
  assert.equal(cdpVerified.statusLabel, '可投递（cdp）');
  assert.equal(cdpVerified.statusLabel.includes('待证实'), false);
  assert.match(cdpVerified.message, /^探测证实 cdp（http-api）可用/);
  assert.match(cdpVerified.message, /gateway sidecar 未发现/);
  assert.equal(/探测证实 gateway/.test(cdpVerified.message), false, 'cdp 被证实时不得改口说 gateway');

  // gateway 被证实：点名 gateway，不提 cdp。
  const gwVerified = registryRouteView({
    verified: true,
    attemptable: true,
    selected: { id: 'gateway', type: 'http-api', status: 'ok' },
    verifiedVia: { id: 'gateway', type: 'http-api', adapter: 'wb-gateway' },
    routes: [
      { id: 'gateway', type: 'http-api', status: 'ok', verified: true, attemptable: true },
      { id: 'cdp', type: 'http-api', status: 'unresolved', verified: false, attemptable: true },
    ],
  });
  assert.equal(gwVerified.statusLabel, '可投递（gateway）');
  assert.equal(/sidecar 未发现/.test(gwVerified.message), false);

  // 没有通道被证实：才允许「有通道·待证实」；全不可尝试：仅登记。
  const pending = registryRouteView({ verified: false, attemptable: true, note: 'cdp 探测：9223 不可达', selected: { id: 'gateway', type: 'http-api' }, verifiedVia: null, routes: [] });
  assert.equal(pending.status, 'route-attemptable');
  assert.equal(pending.statusLabel, '有通道·待证实');
  assert.equal(pending.message, 'cdp 探测：9223 不可达', '未证实要保留真实探测原因');
  const none = registryRouteView({ verified: false, attemptable: false, verifiedVia: null, routes: [] });
  assert.equal(none.status, 'registered');
  assert.equal(none.statusLabel, '仅登记·无投递通道');
});

test('client：真源优先级——home registry 优先，legacy 只作 observation（显式 opt-in 才当成员）', { timeout: 90000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-client-source-'));
  const clientHome = path.join(root, 'client-home');
  const deadPort = await freePort();
  const legacyDir = path.join(__dirname, '..', '..', 'reverse-20261101');
  fs.mkdirSync(clientHome, { recursive: true });
  fs.writeFileSync(path.join(clientHome, 'app-instances.json'), JSON.stringify({
    schema: 'agent-link-app-instances-v1',
    registrySource: '',
    default: 'local',
    instances: { local: { label: '本机', transport: 'local', panel: { port: deadPort }, hub: { port: 1 } } },
  }, null, 2));
  // 活的自注册 registry：只放一个自造成员，便于与 legacy 里的 win-* 区分
  fs.writeFileSync(path.join(clientHome, 'registry.json'), JSON.stringify({
    instances: { 'home-member': { kind: 'qoder', displayName: 'HOME', reach: 'stdio:mcp-server', reportedAt: new Date().toISOString(), source: 'mcp-register' } },
  }, null, 2));
  fs.writeFileSync(path.join(clientHome, 'bridge-config.json'), JSON.stringify({ instances: {} }, null, 2));
  const fakeMcp = path.join(clientHome, 'mcp.json');
  fs.writeFileSync(fakeMcp, JSON.stringify({ mcpServers: {} }, null, 2));

  const env = { ...process.env };
  delete env.AGENT_LINK_REGISTRY_DIR;
  delete env.AGENT_LINK_LEGACY_REGISTRY;

  const port = await freePort();
  const client = spawn(process.execPath, [CLIENT], { env: { ...env, AGENT_LINK_HOME: clientHome, CLIENT_PORT: String(port), AGENT_LINK_CLIENT_AUTOCONNECT: '0', AGENT_LINK_WORKBUDDY_MCP: fakeMcp, AGENT_LINK_WB_CDP_PROBE: 'off' }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { client.kill(); });
  const base = `http://127.0.0.1:${port}`;
  await waitJson(`${base}/api/health`);
  const list = await waitJson(`${base}/api/instances?fresh=1`);
  const names = list.instances.map((x) => x.name);
  assert.ok(names.includes('home-member'), 'home registry 的成员必须出现');
  assert.equal(list.registry.path, path.join(clientHome, 'registry.json'));
  if (fs.existsSync(legacyDir)) {
    assert.ok(!names.includes('win-main'), '默认不把 legacy instances.json 当成员源');
  }

  // 显式 opt-in：同样的 home 加 AGENT_LINK_LEGACY_REGISTRY=1，legacy 成员才进来
  client.kill();
  await sleep(400);
  if (!fs.existsSync(legacyDir)) { t.skip('没有 reverse-20261101，跳过 opt-in 分支'); return; }
  const port2 = await freePort();
  const client2 = spawn(process.execPath, [CLIENT], { env: { ...env, AGENT_LINK_HOME: clientHome, CLIENT_PORT: String(port2), AGENT_LINK_CLIENT_AUTOCONNECT: '0', AGENT_LINK_WORKBUDDY_MCP: fakeMcp, AGENT_LINK_LEGACY_REGISTRY: '1', AGENT_LINK_WB_CDP_PROBE: 'off' }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { client2.kill(); removeTempDir(root); });
  const base2 = `http://127.0.0.1:${port2}`;
  await waitJson(`${base2}/api/health`);
  const list2 = await waitJson(`${base2}/api/instances?fresh=1`);
  const names2 = list2.instances.map((x) => x.name);
  assert.ok(names2.includes('win-main'), '显式 opt-in 后 legacy 成员才作为登记项出现');
});

test('client：没有配置时按当前端口生成 app-instances.json，且不覆盖已有配置', { timeout: 60000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-client-boot-'));
  const home = path.join(root, 'home');
  const port = await freePort();
  const panelPort = await freePort();
  const client = await startClient(home, port, { PANEL_PORT: String(panelPort), AGENT_LINK_MCP_PORT: '1' });
  t.after(() => {
    client.proc.kill();
    removeTempDir(root);
  });

  const cfgPath = path.join(home, 'app-instances.json');
  assert.ok(fs.existsSync(cfgPath), '首次启动应生成配置');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.equal(cfg.instances.local.panel.port, panelPort, '本机实例的面板端口应取当前安装端口');
  assert.ok(cfg.instances.local.hub, '应带 hub 配置');

  // 用户改了配置之后，重启客户端不许覆盖
  cfg.instances.custom = { label: '手工加的', transport: 'local', panel: { port: panelPort }, hub: { port: 1 } };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  client.proc.kill();
  await sleep(400);
  const client2 = await startClient(home, port, { PANEL_PORT: String(panelPort), AGENT_LINK_MCP_PORT: '1' });
  t.after(() => client2.proc.kill());
  const after = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.ok(after.instances.custom, '已有配置不得被覆盖');
  const list = await waitJson(`http://127.0.0.1:${port}/api/instances?fresh=1`);
  assert.ok(list.instances.some((x) => x.name === 'custom'), '列表应包含手工实例');
});

test('client：/api/client-events 只推 changed 信号，不产生 Agent 消息', { timeout: 60000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-client-events-'));
  const home = path.join(root, 'home');
  const port = await freePort();
  const panelPort = await freePort();
  const client = await startClient(home, port, { PANEL_PORT: String(panelPort), AGENT_LINK_MCP_PORT: '1' });
  t.after(() => { client.proc.kill(); removeTempDir(root); });
  const events = [];
  const req = http.get({ host: '127.0.0.1', port, path: '/api/client-events', headers: { accept: 'text/event-stream' } }, (res) => {
    res.setEncoding('utf8');
    let buf = '';
    res.on('data', (c) => {
      buf += c;
      let at;
      while ((at = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, at);
        buf = buf.slice(at + 2);
        const event = (block.match(/^event: (.+)$/m) || [])[1];
        const data = (block.match(/^data: (.+)$/m) || [])[1];
        if (event) events.push({ event, data: data || null });
      }
    });
  });
  t.after(() => { try { req.destroy(); } catch { /* ignore */ } });
  const started = Date.now();
  while (!events.some((e) => e.event === 'ready') && Date.now() - started < 5000) await sleep(25);
  assert.ok(events.some((e) => e.event === 'ready'), 'SSE 应发 ready');
  const cfgPath = path.join(home, 'app-instances.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.note = (cfg.note || '') + ' event-test';
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  const changed = await (async () => {
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      const e = events.find((x) => x.event === 'changed');
      if (e) return e;
      await sleep(25);
    }
    return null;
  })();
  assert.ok(changed, '配置变化应推 changed');
  assert.match(changed.data, /"kind":"(config|changed)"/);
});
