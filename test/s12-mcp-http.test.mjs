import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HTTP_SERVER = path.resolve(HERE, '..', 'protocol', 'mcp-http.mjs');

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), `agent-link-http-selftest-${process.pid}-`));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 起隔离 HTTP server（端口 0 让系统分配），从 stdout 解析真实 endpoint。
async function startServer(home) {
  const child = spawn(process.execPath, [HTTP_SERVER], {
    env: { ...process.env, AGENT_LINK_HOME: home, AGENT_LINK_MCP_PORT: '0', AGENT_LINK_MCP_HOST: '127.0.0.1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  const endpoint = await new Promise((resolve, reject) => {
    let buf = '';
    const to = setTimeout(() => reject(new Error('server start timeout: ' + stderr)), 10000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      const m = buf.match(/http:\/\/127\.0\.0\.1:\d+\/mcp\//);
      if (m) { clearTimeout(to); resolve(m[0]); }
    });
    child.on('exit', (code) => { clearTimeout(to); reject(new Error(`server exited ${code}: ${stderr}`)); });
  });
  const u = new URL(endpoint);
  return { child, endpoint, origin: `${u.protocol}//${u.host}`, home };
}

// 极简 Streamable HTTP MCP 客户端：initialize 拿 mcp-session-id，之后每请求带回；SSE/JSON 两种响应都读。
class HttpMcp {
  constructor(endpoint) { this.endpoint = endpoint; this.seq = 0; this.sid = null; }
  async rpc(method, params, notify = false) {
    const id = notify ? undefined : ++this.seq;
    const payload = { jsonrpc: '2.0', ...(notify ? {} : { id }), method, ...(params !== undefined ? { params } : {}) };
    const r = await fetch(this.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(this.sid ? { 'mcp-session-id': this.sid } : {}) },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    const sid = r.headers.get('mcp-session-id');
    if (sid) this.sid = sid;
    if (r.status === 202) return null;
    const text = await r.text();
    if (r.status >= 400) { const e = new Error(`HTTP ${r.status}: ${text.slice(0, 160)}`); e.status = r.status; throw e; }
    const dataLine = text.split('\n').find((l) => l.startsWith('data:'));
    const j = JSON.parse(dataLine ? dataLine.slice(5).trim() : text);
    if (j.error) throw new Error(JSON.stringify(j.error));
    return j.result ?? null;
  }
  async call(name, args = {}) {
    const r = await this.rpc('tools/call', { name, arguments: args });
    return { obj: JSON.parse(r.content[0].text), isError: !!r.isError };
  }
}

test('MCP Streamable HTTP 跨机传输口（隔离根）', async (t) => {
  const home = tmpHome();
  const { child, endpoint, origin } = await startServer(home);
  t.after(() => { try { child.kill(); } catch { /* 已退 */ } try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* 清理本轮临时根 */ } });

  await t.test('health 报传输口与 endpoint', async () => {
    const r = await fetch(`${origin}/health`);
    const j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.transport, 'streamable-http');
    assert.equal(j.server.name, 'agent-link');
    assert.equal(j.endpoint, '/mcp/');
  });

  await t.test('initialize 分配 mcp-session-id', async () => {
    const a = new HttpMcp(endpoint);
    const r = await a.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'linux-selftest', version: '0' } });
    assert.equal(r.serverInfo.name, 'agent-link');
    assert.ok(a.sid, '应拿到会话 id');
  });

  await t.test('tools/list 含双向工具', async () => {
    const a = new HttpMcp(endpoint);
    await a.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'x', version: '0' } });
    await a.rpc('notifications/initialized', undefined, true);
    const r = await a.rpc('tools/list', {});
    const names = r.tools.map((x) => x.name);
    for (const n of ['link_onboard', 'link_register', 'link_peers', 'link_send', 'link_inbox', 'link_wait']) assert.ok(names.includes(n), `缺工具 ${n}`);
  });

  await t.test('onboard 给出 streamable-http URL 配置', async () => {
    const a = new HttpMcp(endpoint);
    await a.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'x', version: '0' } });
    const { obj } = await a.call('link_onboard');
    assert.equal(obj.ok, true);
    assert.equal(obj.mcpConfig.agent_link.type, 'streamable-http');
    assert.ok(obj.mcpConfig.agent_link.url.endsWith('/mcp/'));
    assert.equal(obj.dock.length, 7);
  });

  await t.test('身份按会话隔离：两客户端各自注册，inbox 默认各回各家', async () => {
    const a = new HttpMcp(endpoint);
    const b = new HttpMcp(endpoint);
    await a.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'linux', version: '0' } });
    await b.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'win-sec', version: '0' } });
    assert.notEqual(a.sid, b.sid, '两会话 id 必须不同');
    assert.equal((await a.call('link_register', { name: 'linux', kind: 'qoder' })).obj.ok, true);
    assert.equal((await b.call('link_register', { name: 'win-sec', kind: 'qoder' })).obj.ok, true);
    // 不传 name：各自默认用自己的注册身份。若身份是进程级共享，两者都会回到最后注册的 win-sec。
    const ia = await a.call('link_inbox', {});
    const ib = await b.call('link_inbox', {});
    assert.equal(ia.obj.name, 'linux');
    assert.equal(ib.obj.name, 'win-sec');
  });

  await t.test('双向：linux→win-sec 与 win-sec→linux 都进对方收件箱', async () => {
    const a = new HttpMcp(endpoint);
    const b = new HttpMcp(endpoint);
    await a.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'linux', version: '0' } });
    await b.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'win-sec', version: '0' } });
    await a.call('link_register', { name: 'linux' });
    await b.call('link_register', { name: 'win-sec' });
    // 省略 from：用各自会话身份作发件人。
    const s1 = await a.call('link_send', { to: 'win-sec', text: 'hello from linux' });
    assert.equal(s1.obj.delivered, false);
    assert.equal(s1.obj.deliveryState, 'queued');
    assert.equal(s1.obj.via, 'mailbox');
    const i1 = await b.call('link_inbox', {});
    assert.equal(i1.obj.messages[0].text, 'hello from linux');
    assert.equal(i1.obj.messages[0].from, 'linux');
    const s2 = await b.call('link_send', { to: 'linux', text: 'reply from win-sec' });
    assert.equal(s2.obj.delivered, false);
    assert.equal(s2.obj.deliveryState, 'queued');
    const i2 = await a.call('link_inbox', {});
    assert.equal(i2.obj.messages[0].text, 'reply from win-sec');
    assert.equal(i2.obj.messages[0].from, 'win-sec');
  });

  await t.test('link_wait 经 HTTP 事件驱动收新消息（不轮询）', async () => {
    const a = new HttpMcp(endpoint);
    const b = new HttpMcp(endpoint);
    await a.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'linux', version: '0' } });
    await b.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'win-sec', version: '0' } });
    await a.call('link_register', { name: 'linux' });
    await b.call('link_register', { name: 'win-sec' });
    const before = await b.call('link_inbox', {});
    const since = before.obj.nextSince;
    const waitP = b.call('link_wait', { since, timeoutMs: 8000 });
    await sleep(200);
    await a.call('link_send', { to: 'win-sec', text: 'event over http' });
    const w = await waitP;
    assert.equal(w.obj.timedOut, false);
    assert.ok(w.obj.messages.some((m) => m.text === 'event over http'));
  });

  await t.test('负例：无会话/未知会话被挡，非法 name 被挡', async () => {
    const noInit = new HttpMcp(endpoint);
    await assert.rejects(() => noInit.call('link_peers'), (e) => e.status === 400);
    const a = new HttpMcp(endpoint);
    await a.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'x', version: '0' } });
    const bad = await a.call('link_send', { to: '../evil', text: 'x' });
    assert.equal(bad.obj.ok, false);
    const badName = await a.call('link_inbox', { name: 'a/b' });
    assert.equal(badName.obj.ok, false);
  });
});