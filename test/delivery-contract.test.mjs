// #83 收信确认与重试契约的隔离验收：CLI 与 MCP 同口径、游标跨进程只增不退、msgId 幂等。
// 全程临时 AGENT_LINK_HOME + 假桥（127.0.0.1 随机端口），绝不碰真实 peer、生产信箱或生产 ack。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectedUpTo } from '#core/delivery-ledger.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const MCP_SERVER = path.join(REPO, 'mcp-server.mjs');
const CLI = path.join(REPO, 'link.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmpHome(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

// ── 假桥：/health 让 probe 过关，/inject 抓 body 与 x-request-id ──
function makeStub() {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true, plugin: 'local.session-bridge' })); }
      if (req.url === '/inject') {
        const body = JSON.parse(raw || '{}');
        seen.push({ requestId: req.headers['x-request-id'], body });
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, steps: ['continued'] }));
      }
      res.writeHead(404); res.end('{}');
    });
  });
  return { server, seen };
}

// 临时 bridge-config：实例名用 qoder manifest 认识的 win-sec，端口指向假桥（只写临时目录）。
function writeBridgeConfig(home, port) {
  const peers = path.join(home, 'peers.json');
  fs.writeFileSync(peers, JSON.stringify([{ label: 'stub', keyHex: 'ab'.repeat(32) }]));
  const cfg = path.join(home, 'bridge-config.json');
  fs.writeFileSync(cfg, JSON.stringify({
    peersPath: peers,
    instances: { 'win-sec': { kind: 'qoder', port, managementSession: 'sess-1', keyLabel: 'stub', peerLabel: 'peer' } },
  }));
  return cfg;
}

// ── 极简 stdio MCP 客户端（自带 env，不动 s11 那份）──
class Mcp {
  constructor(home, extraEnv = {}) {
    this.seq = 0;
    this.pending = new Map();
    this.buf = '';
    this.child = spawn(process.execPath, [MCP_SERVER], { cwd: REPO, env: { ...process.env, AGENT_LINK_HOME: home, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d) => this._onData(d));
    this.child.stderr.resume();
  }
  _onData(d) {
    this.buf += d;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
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
    return { obj: JSON.parse(r.content[0].text), isError: !!r.isError };
  }
  close() { try { this.child.kill(); } catch { /* 已退 */ } }
}

function runCli(home, args, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: REPO, env: { ...process.env, AGENT_LINK_HOME: home, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => {
      let json = null;
      try { json = JSON.parse(out); } catch { /* 非 JSON 输出走 raw */ }
      resolve({ code, json, out, err });
    });
  });
}

function mailboxRows(home, name) {
  try { return fs.readFileSync(path.join(home, 'mailbox', `${name}.jsonl`), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)); }
  catch { return []; }
}

// 不等退出、边跑边往同一个临时 home 里投信的 CLI 起法（用于 wait 的回归）。
function spawnCli(home, args, extraEnv = {}) {
  const child = spawn(process.execPath, [CLI, ...args], { cwd: REPO, env: { ...process.env, AGENT_LINK_HOME: home, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const done = new Promise((resolve) => child.on('close', () => {
    let json = null;
    try { json = JSON.parse(out); } catch { /* 非 JSON 输出走 raw */ }
    resolve({ json, out, err });
  }));
  return { child, done };
}

function waitForReady(child, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      reject(new Error(`CLI exited before wait-ready (code ${child.exitCode}, signal ${child.signalCode})`));
      return;
    }
    let timer;
    const finish = (err) => {
      child.off('message', onMessage);
      child.off('error', onError);
      child.off('exit', onExit);
      clearTimeout(timer);
      if (err) reject(err); else resolve();
    };
    const onMessage = (msg) => { if (msg && msg.type === 'wait-ready') finish(); };
    const onError = (err) => finish(err);
    const onExit = (code, signal) => finish(new Error(`CLI exited before wait-ready (code ${code}, signal ${signal})`));
    timer = setTimeout(() => finish(new Error(`timed out waiting for CLI wait-ready after ${timeoutMs}ms`)), timeoutMs);
    child.on('message', onMessage);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

function useHome(home) {
  const prev = process.env.AGENT_LINK_HOME;
  process.env.AGENT_LINK_HOME = home;
  return () => { if (prev === undefined) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prev; };
}

test('MCP 读取口径：读到即 observed，空页与 since 超顶不写未来游标', async (t) => {
  const home = tmpHome('agent-link-83-mcp-read-');
  const mcp = new Mcp(home);
  t.after(() => { mcp.close(); fs.rmSync(home, { recursive: true, force: true }); });
  await mcp.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'selftest', version: '0' } });
  await mcp.call('link_register', { name: 'reader', kind: 'qoder', capabilities: ['coding'] });

  const s1 = await mcp.call('link_send', { from: 'writer', to: 'reader', text: '第一封' });
  assert.equal(s1.obj.ok, true);
  assert.equal(s1.obj.via, 'mailbox');
  const seq1 = s1.obj.message.seq;

  await t.test('新 peer 首读就把 since 报过头：空页不是已读事实，真读到才投影 observed', async () => {
    const r = await mcp.call('link_inbox', { name: 'reader', since: 9999 });
    assert.equal(r.obj.sinceClamped, true);
    assert.equal(r.obj.messages.length, 0);
    assert.equal(r.obj.observedRecorded, false, '没有正文交给调用方就不算 observed');
    assert.equal(r.obj.readCursor, 0, 'since 是请求值，不是游标');
    assert.equal(r.obj.readCursorLedgerState, 'skipped');
    const retry = await mcp.call('link_inbox', { name: 'reader' });
    assert.equal(retry.obj.messages.length, 1, '错报的 since 不许屏蔽真实未读');
    assert.equal(retry.obj.observedRecorded, true);
    assert.equal(retry.obj.readCursorPersisted, true);
    assert.equal(retry.obj.readCursor, seq1);
    assert.equal(retry.obj.readCursorLedgerState, 'written', 'observed 当场进台账');
    assert.equal(retry.obj.ack, undefined, '读不产生 ack 字段');
  });

  await t.test('空页不许把游标推到未来', async () => {
    const empty = await mcp.call('link_inbox', { name: 'reader', since: seq1 });
    assert.equal(empty.obj.messages.length, 0);
    assert.equal(empty.obj.nextSince, seq1);
    assert.equal(empty.obj.observedRecorded, false);
    assert.equal(empty.obj.readCursor, seq1);
  });

  await t.test('since 超 maxSeq：sinceClamped 且落回真实顶部', async () => {
    const r = await mcp.call('link_inbox', { name: 'reader', since: 9999 });
    assert.equal(r.obj.sinceClamped, true);
    assert.equal(r.obj.nextSince, seq1);
    assert.equal(r.obj.observedRecorded, false);
    assert.equal(r.obj.readCursor, seq1, '未来游标不许落盘——那会屏蔽后续消息');
    const s2 = await mcp.call('link_send', { from: 'writer', to: 'reader', text: '第二封' });
    const after = await mcp.call('link_inbox', { name: 'reader', since: seq1 });
    assert.deepEqual(after.obj.messages.map((m) => m.text), ['第二封']);
    assert.equal(after.obj.readCursor, s2.obj.message.seq);
  });

  await t.test('link_wait 与 link_inbox 同口径', async () => {
    await mcp.call('link_send', { from: 'writer', to: 'reader', text: '第三封' });
    const w = await mcp.call('link_wait', { name: 'reader', since: 2, timeoutMs: 5000 });
    assert.equal(w.obj.timedOut, false);
    assert.equal(w.obj.observedRecorded, true);
    assert.equal(w.obj.readCursorPersisted, true);
    assert.equal(w.obj.readCursor, 3);
  });

  await t.test('link_wait 超时不写游标', async () => {
    const w = await mcp.call('link_wait', { name: 'reader', since: 3, timeoutMs: 400 });
    assert.equal(w.obj.timedOut, true);
    assert.equal(w.obj.messages.length, 0);
    assert.equal(w.obj.observedRecorded, false, '空等不是已读事实');
    assert.equal(w.obj.readCursor, 3, '停在真正读到的位置');
  });

  await t.test('ack 是单独动作，且只确认真实 max', async () => {
    const a = await mcp.call('link_ack', { name: 'reader', upTo: 9999 });
    assert.equal(a.obj.ok, true);
    assert.equal(a.obj.acked, true);
    assert.equal(a.obj.clamped, true, '超顶必须显式标 clamped');
    assert.equal(a.obj.cursor, 3, '返回的是盘上真实持久化值');
    assert.equal(a.obj.ackCursorPersisted, true);
    assert.equal(a.obj.observedPersisted, true);
    const again = await mcp.call('link_ack', { name: 'reader', upTo: 1 });
    assert.equal(again.obj.cursor, 3, 'ack 只增不退');
    assert.equal(again.obj.unchanged, true);
  });
});

test('MCP 重试幂等：同 msgId 一条、不同 msgId 同正文两条、同 ID 换语义 payload 冲突', async (t) => {
  const home = tmpHome('agent-link-83-mcp-msgid-');
  const mcp = new Mcp(home);
  t.after(() => { mcp.close(); fs.rmSync(home, { recursive: true, force: true }); });
  await mcp.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'selftest', version: '0' } });

  const first = await mcp.call('link_send', { from: 'a', to: 'b', text: '同一句', msgId: 'msg_retry_1' });
  assert.equal(first.obj.ok, true);
  assert.equal(first.obj.message.msgId, 'msg_retry_1');
  const retry = await mcp.call('link_send', { from: 'a', to: 'b', text: '同一句', msgId: 'msg_retry_1' });
  assert.equal(retry.obj.duplicate, true, '丢响应后按同一 msgId 重试必须去重');
  const repeat = await mcp.call('link_send', { from: 'a', to: 'b', text: '同一句', msgId: 'msg_retry_2' });
  assert.equal(repeat.obj.duplicate, undefined, '换 ID 就是另一次发送，不许按正文吞掉');
  const conflict = await mcp.call('link_send', { from: 'a', to: 'b', text: '改了内容', msgId: 'msg_retry_1' });
  assert.equal(conflict.obj.ok, false);
  assert.equal(conflict.obj.error.code, 'MSGID_CONFLICT');
  assert.equal(mailboxRows(home, 'b').length, 2);
  assert.deepEqual(mailboxRows(home, 'b').map((r) => r.text), ['同一句', '同一句']);

  await t.test('正文相同但目的会话变了＝冲突，不是重试', async () => {
    const sessA = await mcp.call('link_send', { from: 'a', to: 'b', text: '带会话', msgId: 'msg_sess_1', session: 'sess-A' });
    assert.equal(sessA.obj.ok, true);
    const again = await mcp.call('link_send', { from: 'a', to: 'b', text: '带会话', msgId: 'msg_sess_1', session: 'sess-A' });
    assert.equal(again.obj.duplicate, true, '同 ID 同会话仍是同一次发送');
    const sessB = await mcp.call('link_send', { from: 'a', to: 'b', text: '带会话', msgId: 'msg_sess_1', session: 'sess-B' });
    assert.equal(sessB.obj.ok, false);
    assert.equal(sessB.obj.error.code, 'MSGID_CONFLICT');
    assert.equal(mailboxRows(home, 'b').length, 3, '冲突不许入箱');
    assert.deepEqual(mailboxRows(home, 'b')[2].meta, { session: 'sess-A' }, '也不许覆盖原记录');
  });
});

test('MCP push 的 requestId 恒等对应入箱 msgId', async (t) => {
  const home = tmpHome('agent-link-83-push-');
  const { server, seen } = makeStub();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const cfg = writeBridgeConfig(home, port);
  const mcp = new Mcp(home, { AGENT_LINK_CONFIG: cfg });
  t.after(async () => { mcp.close(); await new Promise((r) => server.close(r)); fs.rmSync(home, { recursive: true, force: true }); });
  await mcp.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'selftest', version: '0' } });

  const sent = await mcp.call('link_send', { from: 'a', to: 'win-sec', text: '醒一下', push: true, msgId: 'msg_push_1' });
  assert.equal(sent.obj.ok, true);
  assert.equal(sent.obj.message.msgId, 'msg_push_1', '入箱用调用方给的 msgId');
  assert.equal(sent.obj.pushRequestId, 'msg_push_1', '唤醒 requestId 就是那条 msgId');
  assert.equal(sent.obj.push && sent.obj.push.ok, true, `假桥应收到唤醒：${JSON.stringify(sent.obj.push && sent.obj.push.error)}`);
  await t.test('桥侧看到的 requestId 与 header 都是这个 msgId', async () => {
    for (let i = 0; i < 40 && !seen.length; i++) await sleep(50);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].body.requestId, 'msg_push_1');
    assert.equal(seen[0].requestId, 'msg_push_1');
    // 唤醒注入 = 自述 + 分隔线 + 原文；入信箱的正文仍是原文（见 mcp-core 注释）
    assert.match(seen[0].body.prompt, /^【唤醒自述】[\s\S]*\n---\n醒一下$/);
  });
  await t.test('同 msgId 重试：信箱仍一条', async () => {
    const again = await mcp.call('link_send', { from: 'a', to: 'win-sec', text: '醒一下', msgId: 'msg_push_1' });
    assert.equal(again.obj.duplicate, true);
    assert.equal(mailboxRows(home, 'win-sec').length, 1);
  });
  await t.test('不同 msgId 相同正文：两次独立唤醒', async () => {
    const second = await mcp.call('link_send', { from: 'a', to: 'win-sec', text: '醒一下', push: true, msgId: 'msg_push_2' });
    assert.equal(second.obj.pushRequestId, 'msg_push_2');
    for (let i = 0; i < 40 && seen.length < 2; i++) await sleep(50);
    assert.equal(seen.length, 2);
    assert.deepEqual(seen.map((s) => s.body.requestId), ['msg_push_1', 'msg_push_2']);
    assert.equal(mailboxRows(home, 'win-sec').length, 2);
  });
  await t.test('同 ID 换 session：冲突且不发起第二次唤醒', async () => {
    const before = seen.length;
    const conflict = await mcp.call('link_send', { from: 'a', to: 'win-sec', text: '醒一下', push: true, msgId: 'msg_push_2', session: 'sess-2' });
    assert.equal(conflict.obj.ok, false);
    assert.equal(conflict.obj.error.code, 'MSGID_CONFLICT');
    assert.equal(conflict.obj.push, undefined, '冲突不 push：目的会话变了就不是同一次发送');
    assert.equal(conflict.obj.pushRequestId, undefined);
    assert.equal(mailboxRows(home, 'win-sec').length, 2, '冲突不入箱');
    await sleep(250);
    assert.equal(seen.length, before, `不许对第二个会话再敲门：${JSON.stringify(seen.map((s) => s.body))}`);
  });
});

test('MCP toSession 同时决定信箱与 push 目标，冲突时拒绝写入', async (t) => {
  const home = tmpHome('agent-link-83-push-session-');
  const { server, seen } = makeStub();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const cfg = writeBridgeConfig(home, port);
  const mcp = new Mcp(home, { AGENT_LINK_CONFIG: cfg });
  t.after(async () => { mcp.close(); await new Promise((r) => server.close(r)); fs.rmSync(home, { recursive: true, force: true }); });
  await mcp.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'selftest', version: '0' } });

  const sent = await mcp.call('link_send', { from: 'a', to: 'win-sec', toSession: 'sess-target', text: '按会话醒一下', push: true, msgId: 'msg_push_session_1' });
  assert.equal(sent.obj.ok, true, JSON.stringify(sent.obj));
  assert.equal(sent.obj.push && sent.obj.push.ok, true, `假桥应收到唤醒：${JSON.stringify(sent.obj.push && sent.obj.push.error)}`);
  for (let i = 0; i < 40 && !seen.length; i++) await sleep(50);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].body.sessionId, 'sess-target', 'push 必须落到 toSession，不能回退到实例管理会话');
  const inbox = await mcp.call('link_inbox', { name: 'win-sec', sessionId: 'sess-target' });
  assert.deepEqual(inbox.obj.messages.map((m) => m.text), ['按会话醒一下']);

  const conflict = await mcp.call('link_send', { from: 'a', to: 'win-sec', toSession: 'sess-target', session: 'sess-other', text: '不要分裂投递', push: true, msgId: 'msg_push_session_2' });
  assert.equal(conflict.obj.ok, false);
  assert.equal(conflict.obj.error.code, 'SESSION_MISMATCH');
  assert.equal(conflict.obj.push, undefined);
  await sleep(250);
  assert.equal(seen.length, 1, '会话冲突不得发起第二次唤醒');
  const after = await mcp.call('link_inbox', { name: 'win-sec', sessionId: 'sess-target', since: inbox.obj.nextSince });
  assert.equal(after.obj.messages.length, 0, '会话冲突不得写入信箱');
});

test('CLI 与 MCP 同口径：--msg-id、inbox 记录 observed、ack 只认真实 max', async (t) => {
  const home = tmpHome('agent-link-83-cli-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const m1 = await runCli(home, ['mail', '--from', 'cli-a', '--to', 'cli-b', '--text', '正文A', '--msg-id', 'cli_msg_1']);
  assert.equal(m1.json && m1.json.ok, true, m1.out + m1.err);
  assert.equal(m1.json.message.msgId, 'cli_msg_1');
  const m1r = await runCli(home, ['mail', '--from', 'cli-a', '--to', 'cli-b', '--text', '正文A', '--msg-id', 'cli_msg_1']);
  assert.equal(m1r.json.duplicate, true, 'CLI 同 ID 重试去重');
  const m2 = await runCli(home, ['mail', '--from', 'cli-a', '--to', 'cli-b', '--text', '正文A', '--msg-id', 'cli_msg_2']);
  assert.equal(m2.json.ok, true);
  assert.equal(mailboxRows(home, 'cli-b').length, 2, '不同 ID 同正文＝两次发送');
  const bad = await runCli(home, ['mail', '--from', 'cli-a', '--to', 'cli-b', '--text', '改内容', '--msg-id', 'cli_msg_1']);
  assert.equal(bad.json.ok, false);
  assert.equal(bad.json.error.code, 'MSGID_CONFLICT');

  await t.test('CLI inbox 读到即 observed，与 MCP 一致', async () => {
    const ghost = await runCli(home, ['inbox', '--name', 'cli-b', '--since', '9999']);
    assert.equal(ghost.json.messages.length, 0);
    assert.equal(ghost.json.observedRecorded, false, '新 peer 的空页不是已读事实');
    assert.equal(ghost.json.readCursor, 0, 'since 只是请求值');
    const r = await runCli(home, ['inbox', '--name', 'cli-b']);
    assert.equal(r.json.messages.length, 2);
    assert.equal(r.json.observedRecorded, true);
    assert.equal(r.json.readCursorPersisted, true);
    assert.equal(r.json.readCursor, 2);
    assert.equal(r.json.readCursorLedgerState, 'written');
    const empty = await runCli(home, ['inbox', '--name', 'cli-b', '--since', '2']);
    assert.equal(empty.json.messages.length, 0);
    assert.equal(empty.json.nextSince, 2, '空页不推未来游标');
    assert.equal(empty.json.observedRecorded, false);
    assert.equal(empty.json.readCursor, 2);
    const future = await runCli(home, ['inbox', '--name', 'cli-b', '--since', '9999']);
    assert.equal(future.json.sinceClamped, true);
    assert.equal(future.json.nextSince, 2);
    assert.equal(future.json.observedRecorded, false);
    assert.equal(future.json.readCursor, 2, 'since 超顶也不把未来值写进游标');
  });

  await t.test('CLI ack 只确认真实 max 并如实返回持久值', async () => {
    const a = await runCli(home, ['ack', '--name', 'cli-b', '--up-to', '9999']);
    assert.equal(a.json.ok, true, a.out + a.err);
    assert.equal(a.json.clamped, true);
    assert.equal(a.json.cursor, 2);
    assert.equal(a.json.ackCursorPersisted, true);
  });

  await t.test('CLI --wait 事件驱动路径同样记录 observed', async () => {
    const target = 'cli-wait';
    const waitP = runCli(home, ['inbox', '--name', target, '--wait', '6']);
    await sleep(300);
    await runCli(home, ['mail', '--from', 'cli-a', '--to', target, '--text', '迟到信']);
    const w = await waitP;
    assert.equal(w.json.timedOut, false, w.out + w.err);
    assert.equal(w.json.observedRecorded, true);
    assert.equal(w.json.readCursorPersisted, true);
    assert.equal(w.json.readCursor, 1);
    const miss = await runCli(home, ['inbox', '--name', target, '--since', '9999', '--wait', '1']);
    assert.equal(miss.json.timedOut, true, miss.out + miss.err);
    assert.equal(miss.json.observedRecorded, false, '等到空不写游标');
    assert.equal(miss.json.readCursor, 1);
  });
});

test('游标跨进程串行：两个子进程高低交错写，只增不退', async (t) => {
  const home = tmpHome('agent-link-83-xproc-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const peer = 'xproc';
  // 60 封真消息，把 maxSeq 顶到 60，避免 clamp 掩盖竞争结果
  const prev = process.env.AGENT_LINK_HOME;
  process.env.AGENT_LINK_HOME = home;
  const mb = await import('#delivery/mailbox.mjs');
  try { for (let i = 1; i <= 60; i++) await mb.deliver({ from: 'a', to: peer, text: `m${i}` }); }
  finally { if (prev === undefined) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prev; }

  const child = path.join(home, 'cursor-child.mjs');
  fs.writeFileSync(child, [
    "import { pathToFileURL } from 'node:url';",
    "process.env.AGENT_LINK_HOME = process.argv[2];",
    "const mb = await import(pathToFileURL(process.argv[3]).href);",
    "const peer = process.argv[4];",
    "const nums = process.argv.slice(5).map(Number);",
    "const seen = [];",
    "for (const n of nums) {",
    "  const r = await mb.recordReadCursor(peer, n);",
    "  seen.push(r.cursor);",
    "  await new Promise((res) => setTimeout(res, 5));",
    "}",
    "process.stdout.write(JSON.stringify(seen));",
    "",
  ].join('\n'));

  const run = (nums) => new Promise((resolve) => {
    const c = spawn(process.execPath, [child, home, path.join(REPO, 'delivery', 'mailbox.mjs'), peer, ...nums], { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('close', () => resolve({ out, err }));
  });

  const [hi, lo] = await Promise.all([
    run([5, 15, 25, 35, 45, 55, 60]),
    run([60, 50, 40, 30, 20, 10, 1]),
  ]);
  assert.equal(hi.err, '', hi.err);
  assert.equal(lo.err, '', lo.err);
  const seqOf = (s) => JSON.parse(s.out);
  for (const raw of [hi, lo]) {
    const got = seqOf(raw);
    for (let i = 1; i < got.length; i++) assert.ok(got[i] >= got[i - 1], `子进程视角游标回退了：${JSON.stringify(got)}`);
  }
  process.env.AGENT_LINK_HOME = home;
  try {
    assert.equal(mb.readCursor(peer), 60, '小值不许覆盖大值');
    assert.equal(fs.existsSync(path.join(home, 'run', 'locks', 'cursor-read-xproc.lock')), false, '锁不许残留');
  } finally {
    if (prev === undefined) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prev;
  }
});

// 固定 60 封测不出 P0：顶一直是 60，旧快照压不动它。这里让信箱在两个写者跑的同时从 20 涨到 60，
// 每个写者手里的顶必然过期；末尾还各写一次小值，验证不会被带回旧快照。
test('游标跨进程交错且信箱持续增长：只增不退，末值等于真实顶', async (t) => {
  const home = tmpHome('agent-link-83-grow-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const peer = 'growing';
  const child = path.join(home, 'cursor-child-trace.mjs');
  fs.writeFileSync(child, [
    "import { pathToFileURL } from 'node:url';",
    "process.env.AGENT_LINK_HOME = process.argv[2];",
    "const mb = await import(pathToFileURL(process.argv[3]).href);",
    "const peer = process.argv[4];",
    "const nums = process.argv.slice(5).map(Number);",
    "const trace = [];",
    "for (const n of nums) {",
    "  const r = await mb.recordReadCursor(peer, n);",
    "  trace.push({ want: n, cursor: r.cursor, clamped: r.clamped === true });",
    "  await new Promise((res) => setTimeout(res, 130));",
    "}",
    "process.stdout.write(JSON.stringify(trace));",
    "",
  ].join('\n'));
  const run = (nums) => new Promise((resolve) => {
    const c = spawn(process.execPath, [child, home, path.join(REPO, 'delivery', 'mailbox.mjs'), peer, ...nums], { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('close', () => resolve({ out, err }));
  });

  const prev = process.env.AGENT_LINK_HOME;
  process.env.AGENT_LINK_HOME = home;
  const mb = await import('#delivery/mailbox.mjs');
  try {
    for (let i = 1; i <= 20; i++) await mb.deliver({ from: 'a', to: peer, text: `m${i}` });
    const hi = run([60, 18, 60, 25, 60, 33, 60, 40, 60, 48, 60, 55, 60, 5]);
    const lo = run([55, 12, 50, 20, 45, 28, 40, 35, 60, 22, 60, 15, 60, 7]);
    const grow = (async () => {
      for (let i = 21; i <= 60; i++) { await mb.deliver({ from: 'a', to: peer, text: `m${i}` }); await sleep(22); }
    })();
    const [h, l] = await Promise.all([hi, lo]);
    await grow;
    assert.equal(h.err, '', h.err);
    assert.equal(l.err, '', l.err);
    const traces = [JSON.parse(h.out), JSON.parse(l.out)];
    for (const tr of traces) {
      for (let i = 1; i < tr.length; i++) assert.ok(tr[i].cursor >= tr[i - 1].cursor, `子进程视角游标回退了：${JSON.stringify(tr)}`);
    }
    const flat = traces.flat();
    assert.ok(flat.some((e) => e.clamped), '写者请求过当时还没长到的 seq：顶必须夹在锁内现读值');
    assert.ok(flat.some((e) => e.cursor === 60), '信箱涨到 60 后高值必须落得进去');
    assert.equal(mb.readMailbox(peer).maxSeq, 60, '信箱真值不受游标写入影响');
    assert.equal(mb.readCursor(peer), 60, '两个写者交错后游标停在真实顶');
    assert.equal((await mb.recordReadCursor(peer, 3)).cursor, 60, '事后的旧快照仍压不动');
    assert.equal(fs.existsSync(path.join(home, 'run', 'locks', `cursor-read-${peer}.lock`)), false, '锁不许残留');
  } finally {
    if (prev === undefined) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prev;
  }
});

// since 报得比信箱还新时，等待基线必须固定在开头夹好的那个值：
// 若每次 check 都拿当时的 maxSeq 重新夹顶，之后每封新到的消息都会被继续跳过。
test('wait 的 since 报得过大：MCP link_wait 与 CLI --wait 都收到之后到的新消息', async (t) => {
  const home = tmpHome('agent-link-83-waitbase-');
  const restore = useHome(home);
  const mb = await import('#delivery/mailbox.mjs');
  const mcp = new Mcp(home);
  t.after(() => { mcp.close(); restore(); fs.rmSync(home, { recursive: true, force: true }); });
  await mcp.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'selftest', version: '0' } });

  await t.test('link_wait：过大 since 之后到达的第二封照常返回', async () => {
    await mcp.call('link_register', { name: 'waitmcp', kind: 'qoder', capabilities: ['coding'] });
    const one = await mb.deliver({ from: 'a', to: 'waitmcp', text: 'one' });
    assert.equal(one.message.seq, 1);
    const pending = mcp.call('link_wait', { name: 'waitmcp', since: 9999, timeoutMs: 8000 });
    await sleep(150);
    const two = await mb.deliver({ from: 'a', to: 'waitmcp', text: 'two' });
    const w = await pending;
    assert.equal(w.obj.timedOut, false, '新到的消息不能被继续跳过的 since 吞掉');
    assert.deepEqual(w.obj.messages.map((m) => m.seq), [two.message.seq]);
    assert.equal(w.obj.sinceClamped, true, '仍提示调用方：请求里的 since 超过当时的真实上界');
    assert.equal(w.obj.observedRecorded, true);
    assert.equal(w.obj.readCursorAnomaly, undefined, '没有异常就不该冒出这个字段');
    assert.equal(w.obj.readCursor, 2);
    assert.equal(mb.readCursor('waitmcp'), 2, '真拿到正文才落游标');
  });

  await t.test('CLI --wait：同样口径，返回体带夹顶提示', async () => {
    await mcp.call('link_register', { name: 'waitcli', kind: 'qoder', capabilities: ['coding'] });
    const one = await mb.deliver({ from: 'a', to: 'waitcli', text: 'one' });
    assert.equal(one.message.seq, 1);
    const cli = spawnCli(home, ['inbox', '--name', 'waitcli', '--since', '9999', '--wait', '8'], { AGENT_LINK_TEST_WAIT_READY_IPC: '1' });
    try {
      await waitForReady(cli.child, 5000);
      const two = await mb.deliver({ from: 'a', to: 'waitcli', text: 'two' });
      const r = await cli.done;
      assert.equal(r.err, '', r.err);
      assert.equal(r.json.timedOut, false);
      assert.deepEqual(r.json.messages.map((m) => m.seq), [two.message.seq]);
      assert.equal(r.json.sinceClamped, true);
      assert.equal(r.json.observedRecorded, true);
      assert.equal(r.json.readCursor, 2);
      assert.equal(r.json.readCursorLedgerState, 'written');
    } finally {
      if (cli.child.exitCode === null && cli.child.signalCode === null) cli.child.kill();
      await cli.done;
    }
  });
});

// 盘上那个比信箱上界还新的游标是既有异常状态：值保留、不回滚，但绝不能据它生成已读/已确认事实。
test('超前游标在 CLI 与 MCP 出口都可见：不记 observed/ack，也不写假投影', async (t) => {
  const home = tmpHome('agent-link-83-dirty-');
  const restore = useHome(home);
  const mb = await import('#delivery/mailbox.mjs');
  const mcp = new Mcp(home);
  t.after(() => { mcp.close(); restore(); fs.rmSync(home, { recursive: true, force: true }); });
  await mcp.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'selftest', version: '0' } });
  await mcp.call('link_register', { name: 'dirtyr', kind: 'qoder', capabilities: ['coding'] });
  const one = await mb.deliver({ from: 'a', to: 'dirtyr', text: 'one' });
  const seq = one.message.seq;
  fs.mkdirSync(path.join(home, 'run'), { recursive: true });
  const forge = (p, cursor, kind) => fs.writeFileSync(p, JSON.stringify({ name: 'dirtyr', kind, cursor, at: '2026-01-01T00:00:00Z' }) + '\n');
  forge(mb.inboxCursorPath('dirtyr'), 99);
  forge(mb.ackCursorPath('dirtyr'), 99, 'ack');

  await t.test('MCP link_inbox：observedRecorded=false 且异常透出，没有 observed 事件', async () => {
    const r = await mcp.call('link_inbox', { name: 'dirtyr', since: 0 });
    assert.equal(r.obj.messages.length, 1, '正文照常交给调用方');
    assert.equal(r.obj.observedRecorded, false);
    assert.equal(r.obj.readCursorLedgerState, 'skipped');
    assert.equal(r.obj.readCursorPersisted, true, '盘上那个异常值确实还在，不假装回滚');
    assert.equal(r.obj.readCursorAnomaly.code, 'CURSOR_AHEAD_OF_MAILBOX');
    assert.equal(r.obj.readCursorError.code, 'CURSOR_AHEAD_OF_MAILBOX');
    assert.equal(projectedUpTo('dirtyr', 'observed'), 0, '不能按 since 写一条 observed');
  });

  await t.test('MCP link_ack：acked=false、原值不动、没有 ack 事件', async () => {
    const a = await mcp.call('link_ack', { name: 'dirtyr', upTo: seq });
    assert.equal(a.isError, true);
    assert.equal(a.obj.ok, false);
    assert.equal(a.obj.acked, false);
    assert.equal(a.obj.ackCursorPersisted, true);
    assert.equal(a.obj.cursor, 99);
    assert.equal(a.obj.anomaly.code, 'CURSOR_AHEAD_OF_MAILBOX');
    assert.equal(a.obj.error.code, 'CURSOR_AHEAD_OF_MAILBOX');
    assert.equal(projectedUpTo('dirtyr', 'ack'), 0);
    assert.equal(projectedUpTo('dirtyr', 'observed'), 0);
  });

  await t.test('CLI inbox/ack 同样透出异常，不改信箱真值', async () => {
    const r = await runCli(home, ['inbox', '--name', 'dirtyr', '--since', '0']);
    assert.equal(r.json.observedRecorded, false);
    assert.equal(r.json.readCursorAnomaly.code, 'CURSOR_AHEAD_OF_MAILBOX');
    assert.equal(r.json.readCursorError.code, 'CURSOR_AHEAD_OF_MAILBOX');
    const a = await runCli(home, ['ack', '--name', 'dirtyr', '--up-to', String(seq)]);
    assert.equal(a.json.ok, false);
    assert.equal(a.json.acked, false);
    assert.equal(a.json.error.code, 'CURSOR_AHEAD_OF_MAILBOX');
    assert.equal(mb.readMailbox('dirtyr').maxSeq, seq, '信箱真值没动');
    assert.equal(projectedUpTo('dirtyr', 'observed'), 0);
    assert.equal(projectedUpTo('dirtyr', 'ack'), 0);
  });

  await t.test('人工把游标改回真实位置后，同一次读恢复投影', async () => {
    forge(mb.inboxCursorPath('dirtyr'), 0);
    forge(mb.ackCursorPath('dirtyr'), 0, 'ack');
    const r = await mcp.call('link_inbox', { name: 'dirtyr', since: 0 });
    assert.equal(r.obj.observedRecorded, true);
    assert.equal(r.obj.readCursorAnomaly, undefined);
    assert.equal(r.obj.readCursorLedgerState, 'written');
    assert.equal(projectedUpTo('dirtyr', 'observed'), seq);
    const a = await mcp.call('link_ack', { name: 'dirtyr', upTo: seq });
    assert.equal(a.obj.acked, true);
    assert.equal(projectedUpTo('dirtyr', 'ack'), seq);
  });
});
