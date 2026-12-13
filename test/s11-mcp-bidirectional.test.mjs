import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..', 'mcp-server.mjs');

// 隔离根：测试写入只进临时目录，不碰真实 ~/.agent-link。
function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), `agent-link-selftest-${process.pid}-`));
}

// 极简 stdio MCP 客户端：按 id 匹配响应，支持乱序返回（wait 会阻塞）。
class Mcp {
  constructor(home) {
    this.seq = 0;
    this.pending = new Map();
    this.buf = '';
    this.child = spawn(process.execPath, [SERVER], { env: { ...process.env, AGENT_LINK_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d) => this._onData(d));
    this.stderr = '';
    this.child.stderr.on('data', (d) => { this.stderr += d.toString('utf8'); });
  }
  _onData(d) {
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
    const obj = JSON.parse(r.content[0].text);
    return { obj, isError: !!r.isError };
  }
  close() { try { this.child.kill(); } catch { /* 已退 */ } }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('MCP Agent 自对接双向（隔离根）', async (t) => {
  const home = tmpHome();
  const mcp = new Mcp(home);
  t.after(() => { mcp.close(); try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* 清理本轮临时根 */ } });

  await t.test('initialize 协商版本', async () => {
    const r = await mcp.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'selftest', version: '0' } });
    assert.equal(r.serverInfo.name, 'agent-link');
    assert.equal(r.serverInfo.version, '1.3');
  });

  await t.test('tools/list 含双向工具', async () => {
    const r = await mcp.rpc('tools/list', {});
    const names = r.tools.map((x) => x.name);
    for (const n of ['link_onboard', 'link_register', 'link_peers', 'link_send', 'link_inbox', 'link_wait']) assert.ok(names.includes(n), `缺工具 ${n}`);
  });

  await t.test('onboard 给出可移植配置与引导', async () => {
    const { obj } = await mcp.call('link_onboard');
    assert.equal(obj.ok, true);
    assert.equal(obj.dock.length, 7);
    assert.equal(obj.mcpConfig.agent_link.command, process.execPath);
    assert.ok(obj.mcpConfig.agent_link.args[0].endsWith('mcp-server.mjs'));
    assert.equal(obj.mcpConfig.agent_link.env.AGENT_LINK_HOME, home);
    assert.ok(obj.mcpEnvSnippet.AGENT_LINK_INSTANCE_NAME);
    assert.match(obj.mcpEnvSnippet.AGENT_LINK_SESSION_ID, /真实 sessionId/);
    assert.match(obj.onboarding.instanceLayer, /instances\.<name>/);
    assert.match(obj.onboarding.sessionLayer, /sessions\.<sessionId>/);
    assert.match(obj.onboarding.sessionIdRule, /不得猜/);
    assert.match(obj.onboarding.workbuddyTransport, /stdio MCP/);
  });

  await t.test('两个 Agent 自注册＋peers 发现', async () => {
    const a = await mcp.call('link_register', { name: 'alpha', kind: 'qoder', capabilities: ['coding'] });
    assert.equal(a.obj.ok, true);
    const b = await mcp.call('link_register', { name: 'beta', kind: 'cursor', capabilities: ['review'] });
    assert.equal(b.obj.ok, true);
    const p = await mcp.call('link_peers');
    assert.ok(p.obj.total >= 2);
    const names = p.obj.peers.map((x) => x.name);
    assert.ok(names.includes('alpha') && names.includes('beta'));
  });

  await t.test('双向：alpha→beta 与 beta→alpha 都进对方收件箱', async () => {
    const s1 = await mcp.call('link_send', { to: 'beta', text: 'hello from alpha', from: 'alpha' });
    assert.equal(s1.obj.ok, true);
    assert.equal(s1.obj.delivered, false);
    assert.equal(s1.obj.deliveryState, 'queued');
    assert.equal(s1.obj.via, 'mailbox');
    const i1 = await mcp.call('link_inbox', { name: 'beta' });
    assert.equal(i1.obj.messages.length, 1);
    assert.equal(i1.obj.messages[0].text, 'hello from alpha');
    assert.equal(i1.obj.messages[0].from, 'alpha');

    const s2 = await mcp.call('link_send', { to: 'alpha', text: 'reply from beta', from: 'beta' });
    assert.equal(s2.obj.delivered, false);
    assert.equal(s2.obj.deliveryState, 'queued');
    const i2 = await mcp.call('link_inbox', { name: 'alpha' });
    assert.equal(i2.obj.messages[0].text, 'reply from beta');
    assert.equal(i2.obj.messages[0].from, 'beta');
  });

  await t.test('link_wait 事件驱动收新消息（不轮询）', async () => {
    const before = await mcp.call('link_inbox', { name: 'beta' });
    const since = before.obj.nextSince;
    const waitP = mcp.call('link_wait', { name: 'beta', since, timeoutMs: 8000 });
    await sleep(150);
    assert.ok(mcp.pending.size >= 1, 'wait 应当仍在阻塞');
    await mcp.call('link_send', { to: 'beta', text: 'event push', from: 'alpha' });
    const w = await waitP;
    assert.equal(w.obj.timedOut, false);
    assert.ok(w.obj.messages.some((m) => m.text === 'event push'));
  });

  await t.test('任务溯源用注册身份，不写死 workbuddy', async () => {
    await mcp.call('link_register', { name: 'gamma', kind: 'cli' });
    const pc = await mcp.call('link_project_create', { name: '测试项目' });
    assert.equal(pc.obj.ok, true);
    const pid = pc.obj.project.id;
    const ta = await mcp.call('link_task_add', { project: pid, title: '一件事', assignee: 'beta' });
    assert.equal(ta.obj.ok, true);
    assert.equal(ta.obj.task.createdBy, 'gamma', 'createdBy 应是注册身份 gamma');
    assert.equal(ta.obj.task.assignee, 'beta');
    const tu = await mcp.call('link_task_update', { project: pid, taskId: ta.obj.task.id, status: 'done', artifact: '/tmp/x' });
    assert.equal(tu.obj.task.status, 'done');
  });

  await t.test('负例：非法收件人/空正文被挡', async () => {
    const bad = await mcp.call('link_send', { to: '../evil', text: 'x' });
    assert.equal(bad.obj.ok, false);
    const empty = await mcp.call('link_send', { to: 'beta', text: '  ' });
    assert.equal(empty.obj.ok, false);
    const noId = await mcp.call('link_inbox', {});
    // 此进程最后注册的是 gamma，所以有身份；改测显式非法 name
    const badName = await mcp.call('link_inbox', { name: 'a/b' });
    assert.equal(badName.obj.ok, false);
  });
});