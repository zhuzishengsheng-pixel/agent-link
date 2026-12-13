// UI 修复回归：① 用户未读角标（direct-only、用户游标与 Agent ack 游标分离）② 明暗主题变量配平。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const CLIENT = path.join(ROOT, 'interface', 'client.mjs');
const PANEL = path.join(ROOT, 'panel', 'server.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

const post = (base, p, obj) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj) }).then((x) => x.json());

function append(home, to, msg) {
  fs.mkdirSync(path.join(home, 'mailbox'), { recursive: true });
  fs.appendFileSync(path.join(home, 'mailbox', `${to}.jsonl`), JSON.stringify(msg) + '\n');
}

test('未读角标：用户游标 + direct-only，且绝不推进 Agent 的 ack 游标', { timeout: 120000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-unread-'));
  const clientHome = path.join(root, 'client-home');
  fs.mkdirSync(path.join(clientHome, 'mailbox'), { recursive: true });
  fs.mkdirSync(path.join(clientHome, 'run'), { recursive: true });
  fs.mkdirSync(path.join(clientHome, 'reg'), { recursive: true });

  // 客户端本机信箱（与真实部署同 home）：
  // alpha：1 条用户私聊(panel→alpha)、1 条用户直发(user→alpha)、2 条 Agent 协作(不计)、1 条群发(不计)
  append(clientHome, 'alpha', { from: 'panel', to: 'alpha', text: 'u1', at: '2026-01-01T00:00:01.000Z' });
  append(clientHome, 'alpha', { from: 'user', to: 'alpha', text: 'u2', at: '2026-01-01T00:00:02.000Z' });
  append(clientHome, 'alpha', { from: 'gamma', to: 'alpha', text: 'a1', at: '2026-01-01T00:00:03.000Z' });
  append(clientHome, 'alpha', { from: 'alpha', to: 'gamma', text: 'a2', at: '2026-01-01T00:00:04.000Z' });
  append(clientHome, 'alpha', { from: 'panel', to: 'alpha', text: 'g1', at: '2026-01-01T00:00:05.000Z', meta: { scope: 'group' } });
  // beta 信箱：1 条用户私聊
  append(clientHome, 'beta', { from: 'panel', to: 'beta', text: 'b1', at: '2026-01-01T00:00:06.000Z' });
  // Agent 已确认到第 5 条（送达凭据），与用户游标互不相干
  const agentCursorFile = path.join(clientHome, 'run', 'inbox-cursor-alpha.json');
  fs.writeFileSync(agentCursorFile, JSON.stringify({ name: 'alpha', cursor: 5, at: '2026-01-01T00:00:07.000Z' }) + '\n');
  const agentCursorBefore = fs.readFileSync(agentCursorFile, 'utf8');

  fs.writeFileSync(path.join(clientHome, 'app-instances.json'), JSON.stringify({
    schema: 'agent-link-app-instances-v1',
    registrySource: path.join(clientHome, 'reg'),
    default: 'inst',
    instances: { inst: { label: '实例', transport: 'local', panel: { port: 1 }, hub: { port: 1 } } },
  }, null, 2));

  const clientPort = await freePort();
  const client = startProc(CLIENT, { AGENT_LINK_HOME: clientHome, CLIENT_PORT: String(clientPort), AGENT_LINK_CLIENT_AUTOCONNECT: '0' });
  t.after(() => {
    try { client.kill(); } catch { /* 已退 */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 清理 */ }
  });
  await waitJson(`http://127.0.0.1:${clientPort}/api/health`);
  const base = `http://127.0.0.1:${clientPort}`;

  await t.test('未读只看 direct 且含用户侧：agent/群发不计入', async () => {
    const r = await waitJson(`${base}/api/inbound-unread`);
    assert.equal(r.ok, true);
    const alpha = r.peers.find((x) => x.peer === 'alpha');
    assert.equal(alpha.direct, 2, 'alpha：user→alpha + panel→alpha 两条 direct');
    assert.equal(alpha.unread, 2);
    assert.equal(r.peers.find((x) => x.peer === 'beta').unread, 1);
    assert.equal(r.unread, 3, 'agent↔agent 与群发都不算用户未读');
  });

  await t.test('推进用户游标后角标清零，Agent 的 ack 游标原封不动', async () => {
    const w = await post(base, '/api/inbound-read', { peer: 'alpha' });
    assert.equal(w.ok, true, JSON.stringify(w));
    assert.equal(w.tier, 1);
    const r = await waitJson(`${base}/api/inbound-unread`);
    assert.equal(r.peers.find((x) => x.peer === 'alpha').unread, 0);
    assert.equal(r.peers.find((x) => x.peer === 'beta').unread, 1, '只标 alpha，beta 不受影响');
    assert.equal(r.unread, 1);
    assert.equal(fs.readFileSync(agentCursorFile, 'utf8'), agentCursorBefore, 'Agent ack 游标不得被 UI 推进');
    assert.ok(fs.existsSync(path.join(clientHome, 'run', 'client-read-alpha.json')), '用户游标另存 client-read-<peer>.json');
  });

  await t.test('标记已读后：新 agent 消息不触发角标，新用户私聊才触发', async () => {
    append(clientHome, 'alpha', { from: 'gamma', to: 'alpha', text: 'agent-later', at: '2026-01-02T00:00:01.000Z' });
    let r = await waitJson(`${base}/api/inbound-unread`);
    assert.equal(r.peers.find((x) => x.peer === 'alpha').unread, 0, 'agent 协作流永远不进用户未读');
    append(clientHome, 'alpha', { from: 'user', to: 'alpha', text: 'user-later', at: '2026-01-02T00:00:02.000Z' });
    r = await waitJson(`${base}/api/inbound-unread`);
    assert.equal(r.peers.find((x) => x.peer === 'alpha').unread, 1);
  });

  await t.test('不带 peer = 全部标已读；非法 peer 400', async () => {
    const bad = await post(base, '/api/inbound-read', { peer: '../evil' });
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, 'BAD_INPUT');
    const w = await post(base, '/api/inbound-read', {});
    assert.equal(w.ok, true);
    const r = await waitJson(`${base}/api/inbound-unread`);
    assert.equal(r.unread, 0, '全部标已读后角标为 0（前端据此隐藏）');
  });
});

test('主题：dark 默认、light 变量配平、切换按钮存在', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'client', 'public', 'index.html'), 'utf8');
  assert.match(html, /<html lang="zh-CN" data-theme="dark">/, '默认暗色');
  assert.match(html, /id="theme-toggle"/, '顶栏主题切换按钮');

  const css = fs.readFileSync(path.join(ROOT, 'client', 'public', 'style.css'), 'utf8');
  assert.match(css, /:root, html\[data-theme="dark"\]\s*\{/, '暗色变量骨架');
  assert.match(css, /html\[data-theme="light"\]\s*\{/, '亮色变量骨架');
  const vars = (block) => { const out = new Set(); for (const m of block.matchAll(/--([a-z-]+)\s*:/g)) out.add(m[1]); return out; };
  const lightStart = css.indexOf('html[data-theme="light"] {');
  const darkBlock = css.slice(css.indexOf(':root, html[data-theme="dark"]'), lightStart);
  const lightBlock = css.slice(lightStart, css.indexOf('\n}', lightStart) + 2);
  const darkVars = vars(darkBlock);
  const lightVars = vars(lightBlock);
  const THEME_NEUTRAL = new Set(['radius', 'radius-sm']); // 与主题无关的尺寸令牌
  const missing = [...darkVars].filter((x) => !lightVars.has(x) && !THEME_NEUTRAL.has(x));
  assert.deepEqual(missing, [], '亮色必须覆盖全部主题色变量（否则会漏出白底白字/深底深字）');

  // 组件规则里不许再写死「暗色专用」的文本色对（#d9f5e9 之类亮字只允许出现在变量定义里）
  const bodyCss = css.slice(css.indexOf('* { box-sizing'));
  assert.ok(!bodyCss.includes('#d9f5e9'), '亮字颜色不得写死在规则里');
});