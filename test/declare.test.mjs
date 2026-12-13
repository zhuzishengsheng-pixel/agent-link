import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { registerAgent, listPeers, registryPath } from '#core/registry.mjs';
import { declareKnown, discoverFromMcpConfig } from '#protocol/declare.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PANEL = path.join(__dirname, '..', 'panel', 'server.mjs');

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-declare-'));
  const prev = process.env.AGENT_LINK_HOME;
  process.env.AGENT_LINK_HOME = home;
  t.after(() => {
    if (prev === undefined) delete process.env.AGENT_LINK_HOME;
    else process.env.AGENT_LINK_HOME = prev;
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* 有句柄时下一次再删 */ }
  });
  return home;
}

function writeMcp(home, env) {
  const p = path.join(home, 'workbuddy-mcp.json');
  fs.writeFileSync(p, JSON.stringify({
    mcpServers: {
      agent_link: {
        type: 'stdio',
        command: 'node',
        args: ['mcp-server.mjs'],
        env,
      },
    },
  }, null, 2));
  return p;
}

const INSTANCES = {
  linux: { kind: 'local-app', productId: 'qoder', port: 47913 },
  workbuddy: { kind: 'room-only' },
  'win-main': { kind: 'local-app', productId: 'qoder', port: 47902, bridge: 'http://127.0.0.1:47902' },
  'win-sec': { kind: 'local-app', productId: 'qoder-cn', port: 47901 },
};

test('declare：mcp.json + instances.json 声明；已自注册不覆盖；不伪造 session/port；幂等', (t) => {
  const home = tempHome(t);
  const mcp = writeMcp(home, {
    AGENT_LINK_INSTANCE_NAME: 'workbuddy',
    AGENT_LINK_INSTANCE_KIND: 'workbuddy',
    AGENT_LINK_INSTANCE_LABEL: 'WorkBuddy',
  });
  registerAgent({ name: 'win-sec', kind: 'qoder', displayName: 'WIN-SEC', capabilities: ['coding'] });

  const r = declareKnown({ instances: INSTANCES, workbuddyMcp: mcp });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.deepEqual(r.declared.slice().sort(), ['win-main', 'workbuddy']);
  assert.deepEqual(r.skipped.map((x) => x.name), ['win-sec']);

  const peers = Object.fromEntries(listPeers().peers.map((p) => [p.name, p]));
  assert.equal(peers['win-sec'].source, 'mcp-register', '已自注册的绝不被声明覆盖');
  assert.equal(peers.workbuddy.source, 'declared');
  assert.equal(peers.workbuddy.kind, 'workbuddy', 'kind 用 mcp.json 里声明的类型');
  assert.equal(peers.workbuddy.displayName, 'WorkBuddy');
  assert.match(peers.workbuddy.note, /mcp\.json/);
  assert.equal(peers.workbuddy.session, null, '不伪造 session');
  assert.equal(peers.workbuddy.port, null, '不伪造 port');
  assert.equal(peers.workbuddy.reportedAt, null, '声明不等于自注册');
  assert.equal(peers['win-main'].source, 'declared');
  assert.equal(peers['win-main'].reach, 'http://127.0.0.1:47902');
  assert.ok(!peers.linux, 'linux 是另一个 hub 的 peer，不声明进本 hub');

  // 幂等：第二次不写盘、declaredAt 不变
  const before = fs.readFileSync(registryPath(), 'utf8');
  const r2 = declareKnown({ instances: INSTANCES, workbuddyMcp: mcp });
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.declared, []);
  assert.deepEqual(r2.unchanged.slice().sort(), ['win-main', 'workbuddy']);
  assert.equal(fs.readFileSync(registryPath(), 'utf8'), before, '内容没变就不写盘');

  // 自注册自然覆盖声明，并把「配置就绪」note 清掉
  registerAgent({ name: 'workbuddy', kind: 'workbuddy', displayName: 'WorkBuddy' });
  const after = listPeers().peers.find((p) => p.name === 'workbuddy');
  assert.equal(after.source, 'mcp-register');
  assert.ok(after.reportedAt);
  assert.equal(after.note, null);
});

test('discoverFromMcpConfig：文件缺失/解析失败都如实返回，不抛', (t) => {
  const home = tempHome(t);
  const missing = discoverFromMcpConfig(path.join(home, 'nope.json'));
  assert.equal(missing.found, false);
  assert.deepEqual(missing.candidates, []);
  const badPath = path.join(home, 'bad.json');
  fs.writeFileSync(badPath, '{oops');
  const bad = discoverFromMcpConfig(badPath);
  assert.equal(bad.found, true);
  assert.match(bad.error, /解析失败/);
  assert.deepEqual(bad.candidates, []);
});

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}

test('面板 /api/index：declared 与 mcp-register 来源可区分（一眼可判）', { timeout: 30000 }, async (t) => {
  const home = tempHome(t);
  const mcp = writeMcp(home, { AGENT_LINK_INSTANCE_NAME: 'workbuddy', AGENT_LINK_INSTANCE_KIND: 'workbuddy', AGENT_LINK_INSTANCE_LABEL: 'WorkBuddy' });
  registerAgent({ name: 'win-sec', kind: 'qoder', displayName: 'WIN-SEC' });
  declareKnown({ instances: INSTANCES, workbuddyMcp: mcp });

  const port = await freePort();
  const proc = spawn(process.execPath, [PANEL], {
    env: { ...process.env, AGENT_LINK_HOME: home, PANEL_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('panel start timeout')), 8000);
    proc.stdout.on('data', (d) => {
      out += d.toString();
      if (out.includes('[panel]')) { clearTimeout(timer); resolve(); }
    });
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('exit', (code) => { if (!out.includes('[panel]')) { clearTimeout(timer); reject(new Error(`panel exited ${code}`)); } });
  });
  t.after(() => { proc.kill(); });
  await ready;

  const idx = await fetch(`http://127.0.0.1:${port}/api/index`).then((x) => x.json());
  assert.equal(idx.ok, true);
  const peers = Object.fromEntries(idx.peers.map((p) => [p.name, p]));
  assert.equal(peers['win-sec'].source, 'mcp-register');
  assert.equal(peers['win-sec'].sourceLabel, '自注册');
  assert.equal(peers['win-sec'].online, true);
  assert.equal(peers.workbuddy.source, 'declared');
  assert.equal(peers.workbuddy.sourceLabel, '已声明·配置就绪');
  assert.equal(peers.workbuddy.online, false);
  assert.match(peers.workbuddy.note, /配置/);
  assert.equal(idx.registeredCount, 1);
  assert.equal(idx.declaredCount, 2);
  // panel 已降级为数据读层（d7551da）：根路径 302 到 client 主界面，自己不再返回 HTML。
  // 旧断言还在等「智能体联络站」，跟随重定向后拿到的是 client 页面，必红。
  const root = await fetch(`http://127.0.0.1:${port}/`, { redirect: 'manual' });
  assert.equal(root.status, 302, 'panel 根路径应重定向到主界面');
  assert.match(String(root.headers.get('location') || ''), /^http:\/\/127\.0\.0\.1:/, '重定向目标应是本机主界面');
});