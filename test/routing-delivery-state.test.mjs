// #88 P1–P3 定向验收：投递三态 not_sent/confirmed/unknown、稳定 msgId 贯穿排队、CLI/MCP 共享路由视图。
// 全程临时 AGENT_LINK_HOME + 127.0.0.1 随机端口假服务 + 注入 exec/cliExec，绝不真发 WB/CLI、不读真实管道票据。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sendWithFallback, deliveryStateOf } from '#delivery/router.mjs';
import { sendViaGateway, _clearCache } from '../adapters/wb-gateway.mjs';
import { sendViaCli } from '../adapters/wb-cli.mjs';
import { clearHarnessRouterCache } from '#protocol/harness-router.mjs';
import { routeStatus, decorateInstances } from '#delivery/route-status.mjs';
import { createSession } from '#protocol/mcp-core.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CLI = path.join(REPO, 'link.mjs');

function tmpHome(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
// cached 是探测缓存命中标记，属时点信息，不参与"两个入口口径是否一致"的比较。
function strip(routes) { return JSON.stringify((routes || []).map(({ cached, ...r }) => r)); }

function mailboxFile(home, name) { return path.join(home, 'mailbox', `${name}.jsonl`); }
function mailboxLines(home, name) {
  try { return fs.readFileSync(mailboxFile(home, name), 'utf8').split(/\r?\n/).filter(Boolean); } catch { return []; }
}

// 假 WorkBuddy 网关：/health 过 probe，/live 给活会话，/reply 按场景行为。
function makeGateway(t, behavior = 'ok') {
  const hits = { health: 0, live: 0, reply: 0 };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.url === '/health') {
        hits.health += 1;
        if (behavior === 'health-401') { res.writeHead(401, { 'content-type': 'text/plain' }); return res.end('no creds'); }
        res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"ok":true}');
      }
      if (req.url.endsWith('/sessions/live')) { hits.live += 1; res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: { sessionId: 'sess-gw' } })); }
      if (req.url.endsWith('/reply')) {
        hits.reply += 1;
        if (behavior === 'accept-then-drop') { req.socket.destroy(); return; }
        if (behavior === 'gone-500') { res.writeHead(500, { 'content-type': 'text/plain' }); return res.end('boom'); }
        if (behavior === 'deny-401') { res.writeHead(401, { 'content-type': 'text/plain' }); return res.end('nope'); }
        // 场景 B：HTTP 200，但正文里网关明确说没送达。
        if (behavior === 'denied-200') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ delivered: false })); }
        // 场景 A：HTTP 200，但正文不是合法 JSON（解析必失败）。
        if (behavior === 'bad-json') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('<html>half-written body</html>'); }
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ delivered: true, echo: raw }));
      }
      res.writeHead(404); res.end('{}');
    });
  });
  const closing = new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)).then(() => {
    t.after(() => new Promise((resolve) => server.close(resolve)));
  });
  return { server, hits, closing, port: () => server.address().port, gw: () => ({ host: '127.0.0.1', port: server.address().port, password: 'pw' }) };
}

// 假房间：只记录写了几条，用来证明"未投达只写房间"与"unknown 不写房间"。
function makeRoom(t) {
  const posts = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      posts.push(raw);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id: posts.length }));
    });
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    server, posts, url: `http://127.0.0.1:${server.address().port}/api/messages`,
  })));
}

function cliExec(result) {
  const calls = [];
  const fn = (args, _o, done) => {
    calls.push(args);
    if (result === 'ok') return done({ code: 0, killed: false, stdout: JSON.stringify({ result: 'cli 已起轮', session_id: 'sess-cli' }), stderr: '' });
    if (result === 'killed') return done({ code: null, killed: true, stdout: '', stderr: '' });
    if (result === 'auth') return done({ code: 1, killed: false, stdout: '', stderr: 'Authentication required. Please use /login' });
    return done({ code: 3, killed: false, stdout: '', stderr: 'boom' });
  };
  return { fn, calls };
}

function noSidecar() {
  const calls = { n: 0 };
  const fn = async () => { calls.n += 1; const e = new Error('未找到 WorkBuddy sidecar 数据管道'); e.code = 'NO_CHANNEL'; e.reason = 'pipe_missing'; throw e; };
  return { fn, calls };
}

// 测试里 CDP 一律判不可达：不连 9223、不启动 WB。
function cdpDown() {
  return {
    fetchImpl: async () => { const e = new Error('connect ECONNREFUSED 127.0.0.1:9223'); e.code = 'ECONNREFUSED'; throw e; },
    isProcessRunning: () => false,
    autoStart: false,
  };
}

// route-status 的 CDP 探测一律注入（cdpProbe），绝不连真实 9223。
function cdpProbeFail({ code = 'CDP_UNAVAILABLE', message = 'CDP 9223 不可达（ECONNREFUSED，测试注入）', extra = {} } = {}) {
  const calls = { n: 0 };
  const fn = async () => { calls.n += 1; return { ok: false, via: 'wb-cdp', code, message, ms: 3, ...extra }; };
  return { fn, calls };
}
function cdpProbeOk() {
  const calls = { n: 0 };
  const fn = async () => { calls.n += 1; return { ok: true, via: 'wb-cdp', code: 'OK', port: 9222, pageCount: 1, ms: 5, httpStatus: 200 }; };
  return { fn, calls };
}

function setup(t, prefix, gwPort = null) {
  const home = tmpHome(prefix);
  process.env.AGENT_LINK_HOME = home;
  process.env.AGENT_LINK_TREE_HOME = path.join(home, 'project-tree');
  if (gwPort) process.env.WORKBUDDY_GATEWAY_PORT = String(gwPort);
  clearHarnessRouterCache();
  _clearCache();
  t.after(() => {
    delete process.env.AGENT_LINK_HOME;
    delete process.env.AGENT_LINK_TREE_HOME;
    delete process.env.WORKBUDDY_GATEWAY_PORT;
    clearHarnessRouterCache();
  });
  return home;
}

test('P1 wb-gateway 阶段化：结果未知不重投、确定未发送才重投', async (t) => {
  await t.test('reply 已发出后丢响应 → unknown，且只 POST 一次', async (t) => {
    const gw = makeGateway(t, 'accept-then-drop');
    await gw.closing;
    const discover = { n: 0 };
    const r = await sendViaGateway('正文一条', {
      timeoutMs: 3000, _gw: gw.gw(), requestId: 'msg-drop',
      discover: async () => { discover.n += 1; return gw.gw(); },
    });
    assert.equal(r.ok, false);
    assert.equal(r.deliveryState, 'unknown');
    assert.equal(r.delivered, false);
    assert.equal(gw.hits.reply, 1, '结果未知不得二次 POST');
    assert.equal(discover.n, 0, 'unknown 不得触发 rediscovery 重发');
    assert.equal(r.requestId, 'msg-drop', '稳定 ID 要回显便于排查');
    assert.match(r.next, /不要自动重投/);
  });

  await t.test('5xx 按未知，4xx 按确定未发送', async (t) => {
    const g5 = makeGateway(t, 'gone-500');
    await g5.closing;
    const r5 = await sendViaGateway('正文', { timeoutMs: 3000, _gw: g5.gw(), discover: async () => g5.gw() });
    assert.equal(r5.deliveryState, 'unknown');
    assert.equal(r5.retryable, false);

    const g4 = makeGateway(t, 'deny-401');
    await g4.closing;
    const r4 = await sendViaGateway('正文', { timeoutMs: 3000, _gw: g4.gw(), discover: async () => g4.gw() });
    assert.equal(r4.deliveryState, 'not_sent');
    assert.equal(r4.code, 'AUTH_REQUIRED');
    assert.equal(g4.hits.reply, 2, '4xx 拒收属于确定没送达，允许换口令重探一次');
  });
});

test('P1 wb-cli（declared-only 适配器）：起跑后超时/非零退出为 unknown，未启动与未登录为 not_sent', async (t) => {
  await t.test('killed → unknown', async () => {
    const c = cliExec('killed');
    const r = await sendViaCli('正文', { timeoutMs: 1000 }, { exec: c.fn });
    assert.equal(r.deliveryState, 'unknown');
    assert.equal(r.reason, 'killed_after_spawn');
  });
  await t.test('非零退出 → unknown（保守）', async () => {
    const c = cliExec('fail');
    const r = await sendViaCli('正文', { timeoutMs: 1000 }, { exec: c.fn });
    assert.equal(r.deliveryState, 'unknown');
    assert.equal(r.code, 'BLOCKED');
  });
  await t.test('未登录 → not_sent', async () => {
    const c = cliExec('auth');
    const r = await sendViaCli('正文', { timeoutMs: 1000 }, { exec: c.fn });
    assert.equal(r.deliveryState, 'not_sent');
    assert.equal(r.code, 'AUTH_REQUIRED');
  });
  await t.test('进程起不来 → not_sent', async () => {
    const c = cliExec('fail');
    const r = await sendViaCli('正文', { timeoutMs: 1000, cli: 'F:/不存在/wb.mjs' }, { exec: (args, _o, done) => done({ code: -1, killed: false, spawnError: 'ENOENT', stdout: '', stderr: 'ENOENT' }) || c.calls.push(args) });
    assert.equal(r.deliveryState, 'not_sent');
    assert.equal(r.code, 'NO_CHANNEL');
  });
});

test('P1 router：unknown 停候选、不排队、不写房间', async (t) => {
  const gw = makeGateway(t, 'accept-then-drop');
  await gw.closing;
  const home = setup(t, 'al-p1-unknown-', gw.server.address().port);
  const room = await makeRoom(t);
  const cli = cliExec('ok');
  const r = await sendWithFallback('workbuddy', { text: '只投一次', requestId: 'mst-1' }, {
    sender: 'tester', roomUrl: room.url, timeoutMs: 3000, env: {},
    exec: gw.gw, cliExec: cli.fn,
  });
  assert.equal(r.ok, false);
  assert.equal(r.delivered, false);
  assert.equal(r.queued, false);
  assert.equal(r.deliveryState, 'unknown');
  assert.equal(r.status, 'result_unknown');
  assert.equal(gw.hits.reply, 1);
  assert.equal(cli.calls.length, 0, 'unknown 之后不得再走 CLI');
  assert.equal(room.posts.length, 0, 'unknown 不得写房间造待执行消息');
  assert.equal(mailboxLines(home, 'workbuddy').length, 0, 'unknown 不得自动排队');
  assert.equal(r.attempts.length, 1);
  assert.equal(r.attempts[0].deliveryState, 'unknown');
  assert.match(r.error.next, /不自动重投/);
});

test('P1 router：确定未发送且无其它候选 → 入信箱一条，CLI 不路由', async (t) => {
  const gw = makeGateway(t, 'ok');
  await gw.closing;
  const home = setup(t, 'al-p1-notsent-', gw.server.address().port);
  const room = await makeRoom(t);
  const missing = noSidecar();
  const ok = cliExec('ok');
  const r = await sendWithFallback('workbuddy', { text: '入信箱', requestId: 'mst-2' }, {
    sender: 'tester', roomUrl: room.url, timeoutMs: 3000, env: {},
    exec: missing.fn, cliExec: ok.fn, cdp: cdpDown(),
  });
  assert.equal(r.ok, true);
  assert.equal(r.queued, true);
  assert.equal(r.delivered, false);
  assert.equal(r.msgId, 'mst-2');
  assert.equal(missing.calls.n, 1);
  assert.equal(ok.calls.length, 0, 'CLI declared-only：不得起进程');
  assert.equal(gw.hits.reply, 0);
  assert.equal(mailboxLines(home, 'workbuddy').length, 1);
  assert.deepEqual(r.attempts.map((a) => a.transport), ['gateway', 'cdp', 'mailbox']);
});

test('P1 router：CLI declared-only；确定未发送时只入队一条', async (t) => {
  const gwA = makeGateway(t, 'ok');
  await gwA.closing;
  const home = setup(t, 'al-p1-queue-', gwA.server.address().port);
  const room = await makeRoom(t);
  const missing = noSidecar();
  const noCli = cliExec('auth');
  const r = await sendWithFallback('workbuddy', { text: '未登录所以排队', requestId: 'mst-4' }, {
    sender: 'tester', roomUrl: room.url, timeoutMs: 1500, env: {}, exec: missing.fn, cliExec: noCli.fn, cdp: cdpDown(),
  });
  assert.equal(r.ok, true);
  assert.equal(r.delivered, false);
  assert.equal(r.queued, true);
  assert.equal(r.msgId, 'mst-4', '排队必须带上稳定 ID');
  assert.equal(noCli.calls.length, 0, 'CLI 不路由，不得起进程');
  assert.equal(room.posts.length, 0, '入队成功不写房间');
  const lines = mailboxLines(home, 'workbuddy');
  assert.equal(lines.length, 1);
  const rec = JSON.parse(lines[0]);
  assert.equal(rec.msgId, 'mst-4');
  assert.equal(rec.meta.queued, true);
  assert.equal(rec.meta.reason, undefined, '易变诊断不进消息身份 meta');
});

test('P2 稳定 ID：同 ID 重放一条、异 ID 同文两条、同 ID 换会话冲突、诊断变化仍可重试', async (t) => {
  const gwP = makeGateway(t, 'ok');
  await gwP.closing;
  const home = setup(t, 'al-p2-msgid-', gwP.server.address().port);
  const room = await makeRoom(t);
  const missing = noSidecar();
  const opts = (extra = {}) => ({ sender: 'tester', roomUrl: room.url, timeoutMs: 1500, env: {}, exec: missing.fn, cliExec: cliExec('auth').fn, cdp: cdpDown(), ...extra });

  const a = await sendWithFallback('workbuddy', { text: '同一逻辑消息', requestId: 'msg-A' }, opts());
  assert.equal(a.queued, true);
  const b = await sendWithFallback('workbuddy', { text: '同一逻辑消息', requestId: 'msg-A' }, opts());
  assert.equal(b.ok, true);
  assert.equal(b.duplicate, true);
  assert.equal(b.queued, false);
  assert.equal(b.status, 'already_queued');
  assert.equal(mailboxLines(home, 'workbuddy').length, 1);

  const c = await sendWithFallback('workbuddy', { text: '同一逻辑消息', requestId: 'msg-B' }, opts());
  assert.equal(c.queued, true);
  assert.equal(mailboxLines(home, 'workbuddy').length, 2, '换 ID 就是新动作');

  const conflict = await sendWithFallback('workbuddy', { text: '换个正文', requestId: 'msg-A' }, opts());
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, 'rejected');
  assert.equal(conflict.error.code, 'MSGID_CONFLICT', '同 ID 改正文必须冲突');
  assert.equal(room.posts.length, 0, '语义冲突不得再往房间抄送正文');
  assert.equal(mailboxLines(home, 'workbuddy').length, 2);

  // 底层失败码变化（诊断不同）不得改变逻辑身份：复用 msg-A 仍是去重。
  const r2 = await sendWithFallback('workbuddy', { text: '同一逻辑消息', requestId: 'msg-A' }, opts({ exec: async () => { const e = new Error('口令不被接受'); e.code = 'AUTH_REQUIRED'; throw e; } }));
  assert.equal(r2.duplicate, true);
  assert.equal(r2.ok, true);
  assert.equal(mailboxLines(home, 'workbuddy').length, 2);

  // 显式 msgId 与 requestId 打架：先拒，不碰任何通道。
  const bad = await sendWithFallback('workbuddy', { text: 'x', requestId: 'msg-C' }, opts({ msgId: 'msg-D' }));
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'MSGID_CONFLICT');
  assert.equal(bad.deliveryState, 'not_sent');
  assert.equal(mailboxLines(home, 'workbuddy').length, 2);

  // 无 ID：每次都是新动作。
  const n1 = await sendWithFallback('workbuddy', { text: '无 ID 正文' }, opts());
  const n2 = await sendWithFallback('workbuddy', { text: '无 ID 正文' }, opts());
  assert.equal(n1.queued, true);
  assert.equal(n2.queued, true);
  assert.equal(mailboxLines(home, 'workbuddy').length, 4);
});

test('P3 共享路由视图：候选/证据一致，CLI 在位不等于可送达', async (t) => {
  setup(t, 'al-p3-route-');
  const gw = makeGateway(t, 'ok');
  await gw.closing;
  const discover = async () => gw.gw();

  const inst = { instance: 'workbuddy', kind: 'workbuddy' };
  const cdp = cdpProbeFail();
  const st = await routeStatus('workbuddy', { instance: inst, probeTimeoutMs: 800, discoverGateway: discover, cdpProbe: cdp.fn });
  const rows = await decorateInstances([inst], { probeTimeoutMs: 800, discoverGateway: discover, cdpProbe: cdp.fn });
  const row = rows[0];
  assert.equal(strip(row.routes), strip(st.routes), '同一实例两个入口的候选与证据必须一致');
  assert.equal(row.kind, st.kind);
  assert.equal(row.pushable, st.pushable);
  assert.deepEqual(row.verifiedVia, st.verifiedVia, 'verifiedVia 也要同口径');

  assert.equal(st.routes.some((r) => r.adapter === 'wb-cli'), false, 'CLI declared-only：不路由');
  assert.equal(st.routes.some((r) => r.adapter === 'wb-official'), false, 'L1 默认不启用：不标可尝试');

  const cdpRoute = st.routes.find((r) => r.id === 'cdp');
  assert.ok(cdpRoute, 'cdp 是投递候选');
  assert.equal(cdpRoute.attemptable, true);
  assert.equal(cdpRoute.verified, false, 'CDP 探测失败不算已证实');
  assert.equal(cdpRoute.note, 'CDP 9223 不可达（ECONNREFUSED，测试注入）', '未证实要保留探测给出的真实原因');
  assert.equal(cdp.calls.n >= 2, true, '注入的 cdpProbe 必须被调用（不连真实 9223）');

  const gwRoute = st.routes.find((r) => r.id === 'gateway');
  assert.equal(gwRoute.verified, true, '活动管道 + health 200 才算证实可送达');
  assert.equal(st.pushable, true);
  assert.deepEqual(st.verifiedVia, { id: 'gateway', type: 'http-api', adapter: 'wb-gateway' }, 'verifiedVia 点名主通道 gateway');
});

// 2026-11-23 live 事故回归：gateway sidecar 缺失、9223 实际在听时，状态必须能证实 CDP，
// 而不是永远停在"有通道·待证实"。探测一律注入，绝不连真实 9223/8780。
test('P4 route-status CDP：9223 只读探测三态 + verifiedVia，selected 仍是 gateway', async (t) => {
  setup(t, 'al-p4-cdp-');
  const inst = { instance: 'workbuddy', kind: 'workbuddy' };
  const noPipe = async () => { const e = new Error('未找到 WorkBuddy sidecar 数据管道'); e.code = 'NO_CHANNEL'; throw e; };
  const st = (opts = {}) => routeStatus('workbuddy', { instance: inst, probeTimeoutMs: 500, discoverGateway: noPipe, ...opts });

  await t.test('页面唯一匹配 → cdp verified、pushable、verifiedVia=cdp、pushableNote=null', async () => {
    const cdp = cdpProbeOk();
    const r = await st({ cdpProbe: cdp.fn });
    const c = r.routes.find((x) => x.id === 'cdp');
    assert.equal(c.status, 'ok');
    assert.equal(c.verified, true);
    assert.equal(c.attemptable, true);
    assert.equal(c.blocked, false);
    assert.equal(c.note, 'CDP 已证实（127.0.0.1:9222）', 'note 要写探测到的真实端口');
    assert.deepEqual(c.probe, { status: 'ok', http: 200, code: 'OK', error: null, message: null }, '探测结果按实际值回传，不编造');
    assert.equal(r.pushable, true);
    assert.equal(r.pushableNote, null);
    assert.deepEqual(r.verifiedVia, { id: 'cdp', type: 'http-api', adapter: 'wb-cdp' });
    assert.equal(r.selected.id, 'gateway', '主通道仍是 gateway，不因 cdp 证实而改路由');
    assert.equal(r.selected.status, 'unresolved');
    assert.equal(r.selected.verified, false);
    assert.equal(cdp.calls.n, 1, '每个 routeStatus 只探一次 cdp');
  });

  await t.test('PORT_OCCUPIED → cdp blocked、不可尝试、原因如实、不 verified', async () => {
    const cdp = cdpProbeFail({
      code: 'PORT_OCCUPIED',
      message: '9223 被非 CDP 服务占用（HTTP 200 但响应不是 CDP version 结构）',
      extra: { reason: 'non_cdp_on_port', httpStatus: 200, next: '先排查 9223 占用进程；不自动杀进程' },
    });
    const r = await st({ cdpProbe: cdp.fn });
    const c = r.routes.find((x) => x.id === 'cdp');
    assert.equal(c.status, 'blocked');
    assert.equal(c.blocked, true);
    assert.equal(c.attemptable, false);
    assert.equal(c.verified, false);
    assert.equal(c.note, '9223 被非 CDP 服务占用（HTTP 200 但响应不是 CDP version 结构）');
    assert.equal(c.probe.code, 'PORT_OCCUPIED');
    assert.equal(r.pushable, false);
    assert.equal(r.verifiedVia, null);
  });

  await t.test('CDP_UNAVAILABLE / NO_PAGE / AMBIGUOUS_PAGE → unresolved、可尝试、保留原因、不 verified', async () => {
    const cases = [
      ['CDP_UNAVAILABLE', '9223 不可达：connect ECONNREFUSED 127.0.0.1:9223'],
      ['NO_PAGE', '9223 上 0 个页面里没有 WorkBuddy 页面'],
      ['AMBIGUOUS_PAGE', '匹配到 2 个 WorkBuddy 页面'],
    ];
    for (const [code, message] of cases) {
      const r = await st({ cdpProbe: cdpProbeFail({ code, message }).fn });
      const c = r.routes.find((x) => x.id === 'cdp');
      assert.equal(c.status, 'unresolved', code);
      assert.equal(c.blocked, false, code);
      assert.equal(c.attemptable, true, code);
      assert.equal(c.verified, false, code);
      assert.equal(c.note, message, `${code}：note 必须是探测给出的真实原因`);
      assert.equal(c.probe.code, code);
      assert.equal(r.pushable, false, code);
      assert.equal(r.verifiedVia, null, code);
      assert.ok(r.pushableNote, `${code}：未证实要给 pushableNote`);
    }
  });

  await t.test('探测抛异常 → unresolved 可尝试并带结构化说明；probe:false 不探 cdp', async () => {
    const r = await st({ cdpProbe: async () => { throw new Error('boom'); } });
    const c = r.routes.find((x) => x.id === 'cdp');
    assert.equal(c.status, 'unresolved');
    assert.equal(c.attemptable, true);
    assert.equal(c.verified, false);
    assert.match(c.note, /CDP 探测异常/);
    assert.equal(r.pushable, false);

    const spy = cdpProbeOk();
    const off = await st({ probe: false, cdpProbe: spy.fn });
    assert.equal(spy.calls.n, 0, 'probe:false 不得探 cdp');
    const cOff = off.routes.find((x) => x.id === 'cdp');
    assert.equal(cOff.verified, false);
    assert.equal(cOff.status, 'skipped');
  });
});

test('P3 WB gateway 动态探测：无管道/health 失败一律 unresolved，口令不回显', async (t) => {
  setup(t, 'al-p3-wb-dyn-');
  const SECRET = 'unit-test-secret-9c1f';
  const inst = { instance: 'workbuddy', kind: 'workbuddy' };
  const cdp = cdpProbeFail();
  const st = (opts = {}) => routeStatus('workbuddy', { instance: inst, probeTimeoutMs: 500, cdpProbe: cdp.fn, ...opts });

  // 有活管道且 health 200 → verified；口令只进请求头，不出现在任何输出里
  const seenAuth = [];
  const okServer = http.createServer((req, res) => {
    if (req.url === '/health') {
      seenAuth.push(req.headers.authorization);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"status":"ok"}');
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise((r) => okServer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => okServer.close(r)));
  const rOk = await st({ discoverGateway: async () => ({ host: '127.0.0.1', port: okServer.address().port, password: SECRET }) });
  const gwOk = rOk.routes.find((r) => r.id === 'gateway');
  assert.equal(gwOk.verified, true);
  assert.equal(gwOk.status, 'ok');
  assert.equal(rOk.pushable, true);
  assert.equal(seenAuth[0], `Bearer ${SECRET}`, '探测要带内存里的口令');
  assert.equal(JSON.stringify(rOk).includes(SECRET), false, '输出不得回显口令');

  // 没有数据管道 → unresolved，并保留"需活动会话"口径
  const missing = async () => { const e = new Error('未找到 WorkBuddy sidecar 数据管道'); e.code = 'NO_CHANNEL'; e.reason = 'pipe_missing'; throw e; };
  const rNo = await st({ discoverGateway: missing });
  const gwNo = rNo.routes.find((r) => r.id === 'gateway');
  assert.equal(gwNo.verified, false);
  assert.equal(gwNo.status, 'unresolved');
  assert.equal(rNo.pushable, false);
  assert.match(rNo.pushableNote, /需 WorkBuddy 有活动会话/);

  // 发现成功但 health 非 200 → unresolved
  const badServer = http.createServer((req, res) => { res.writeHead(500, { 'content-type': 'text/plain' }); res.end('boom'); });
  await new Promise((r) => badServer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => badServer.close(r)));
  const r500 = await st({ discoverGateway: async () => ({ host: '127.0.0.1', port: badServer.address().port, password: SECRET }) });
  const gw500 = r500.routes.find((r) => r.id === 'gateway');
  assert.equal(gw500.verified, false);
  assert.equal(gw500.status, 'unresolved');
  assert.equal(JSON.stringify(r500).includes(SECRET), false, '失败信息不得回显口令');

  // health 连不上 → unresolved
  const rDown = await st({
    discoverGateway: async () => ({ host: '127.0.0.1', port: 1, password: SECRET }),
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:1'); },
  });
  const gwDown = rDown.routes.find((r) => r.id === 'gateway');
  assert.equal(gwDown.verified, false);
  assert.equal(gwDown.status, 'unresolved');
  assert.equal(rDown.pushable, false);
  assert.equal(JSON.stringify(rDown).includes(SECRET), false);
});

test('P3 CLI 与 MCP 同口径，且 --help 零投递', async (t) => {
  const home = tmpHome('al-p3-entry-');
  const gw = makeGateway(t, 'ok');
  await gw.closing;
  const env = { ...process.env, AGENT_LINK_HOME: home, AGENT_LINK_TREE_HOME: path.join(home, 'project-tree'), WORKBUDDY_GATEWAY_PORT: String(gw.server.address().port) };
  t.after(() => { delete process.env.AGENT_LINK_HOME; delete process.env.AGENT_LINK_TREE_HOME; delete process.env.WORKBUDDY_GATEWAY_PORT; });

  const help = spawnSync(process.execPath, [CLI, '--help'], { env, encoding: 'utf8', timeout: 20000 });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /link list/);
  assert.equal(fs.existsSync(path.join(home, 'mailbox')), false, '--help 不得建信箱/投递');
  assert.equal(gw.hits.reply, 0);

  const st = await routeStatus('workbuddy', { probeTimeoutMs: 800, discoverGateway: async () => gw.gw(), cdpProbe: cdpProbeFail().fn });
  assert.deepEqual(st.routes.map((r) => r.id), ['gateway', 'cdp'], 'workbuddy 投递候选是 gateway/cdp');
});

// hub 的桥配置在 import 期就固定，所以 MCP 这段必须起子进程（与 delivery-contract 同一手法），
// 否则 in-process 的 createSession 会读真实 ~/.agent-link/bridge-config.json。
function spawnHub(home, extraEnv = {}) {
  const child = spawn(process.execPath, [path.join(REPO, 'mcp-server.mjs')], {
    cwd: REPO,
    env: { ...process.env, AGENT_LINK_HOME: home, AGENT_LINK_TREE_HOME: path.join(home, 'project-tree'), ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr.resume();
  const pending = new Map();
  let buf = '';
  let seq = 0;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.id !== undefined && pending.has(m.id)) {
        const { resolve, reject } = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) reject(new Error(JSON.stringify(m.error))); else resolve(m.result);
      }
    }
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => { if (pending.delete(id)) reject(new Error(`RPC_TIMEOUT ${method}`)); }, 20000);
  });
  return { child, rpc, call: async (name, args) => JSON.parse((await rpc('tools/call', { name, arguments: args })).content[0].text) };
}

test('P2/P3 MCP 子进程：入箱 + push 只产生一条消息；list/health 与共享视图同口径', async (t) => {
  const gw = makeGateway(t, 'ok');
  await gw.closing;
  const home = tmpHome('al-p3-mcp-');
  const peers = path.join(home, 'peers.json');
  fs.writeFileSync(peers, JSON.stringify([{ label: 'stub', keyHex: 'ab'.repeat(32) }]));
  const inj = [];
  const bridge = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"ok":true}'); }
      inj.push({ requestId: req.headers['x-request-id'], body: JSON.parse(raw || '{}') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, steps: ['continued'] }));
    });
  });
  await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => bridge.close(resolve)));
  const cfg = { peersPath: peers, instances: { 'win-sec': { kind: 'qoder', port: bridge.address().port, managementSession: 'sess-1', keyLabel: 'stub', peerLabel: 'peer' } } };
  fs.writeFileSync(path.join(home, 'bridge-config.json'), JSON.stringify(cfg));

  const hub = spawnHub(home, { WORKBUDDY_GATEWAY_PORT: String(gw.server.address().port) });
  t.after(() => hub.child.kill());
  await hub.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'selftest', version: '0' } });

  const sent = await hub.call('link_send', { from: 'tester', to: 'win-sec', text: '入箱并唤醒', push: true });
  assert.equal(sent.ok, true);
  const msgId = sent.message && sent.message.msgId;
  assert.ok(msgId, '入箱返回稳定 msgId');
  assert.equal(sent.push.ok, true, `push 应走 qoder bridge：${JSON.stringify(sent.push.error || sent.push)}`);
  assert.equal(sent.push.deliveryState, 'confirmed');
  assert.equal(inj.length, 1);
  assert.equal(inj[0].requestId, msgId, '唤醒的 x-request-id 复用入箱 msgId');
  assert.equal(mailboxLines(home, 'win-sec').length, 1, '入箱 + push 不得产生第二条');

  clearHarnessRouterCache();
  clearHarnessRouterCache();
  const st = await routeStatus('win-sec', { config: cfg, forceProbe: true });
  const list = await hub.call('link_list', {});
  const health = await hub.call('link_health', { instance: 'win-sec' });
  const row = list.instances.find((r) => r.instance === 'win-sec');
  assert.equal(strip(row.routes), strip(st.routes), 'MCP link_list 与 routeStatus 同口径');
  assert.equal(strip(health.routes), strip(st.routes), 'MCP link_health 与 routeStatus 同口径');
  assert.equal(row.pushable, st.pushable);
  assert.equal(st.pushable, true, '假桥 /health 探通 → 已证实可送达');
  assert.equal(row.attemptable, true);
  assert.ok(row.routes.every((r) => typeof r.verified === 'boolean' && typeof r.attemptable === 'boolean'));
});

test('P1 兼容层：旧 ok/delivered 口径不变，unknown 不写成确定未送达', () => {
  assert.equal(deliveryStateOf({ ok: true, delivered: true }), 'confirmed');
  assert.equal(deliveryStateOf({ ok: false, delivered: false, code: 'NO_CHANNEL' }), 'not_sent');
  assert.equal(deliveryStateOf({ ok: false, deliveryState: 'unknown', code: 'TIMEOUT' }), 'unknown');
  assert.equal(deliveryStateOf({ ok: false, error: { code: 'NO_CHANNEL', message: 'socket hang up' } }), 'unknown');
  assert.equal(deliveryStateOf(null), 'not_sent');
});

// ── 交接包 AGENT-LINK-HANDOVER-TO-SEC-20261120 §2.1：网关 200 回执的两个边界 ──
test('§2.1 场景 B：200 + delivered:false 不标 confirmed，按结果未知且不再投递', async (t) => {
  await t.test('适配器：ok:false / deliveryState:unknown / retryable:false，只 POST 一次、不重探', async (t) => {
    const gw = makeGateway(t, 'denied-200');
    await gw.closing;
    const discover = { n: 0 };
    const r = await sendViaGateway('正文一条', {
      timeoutMs: 3000, requestId: 'msg-denied',
      discover: async () => { discover.n += 1; return gw.gw(); },
    });
    assert.equal(r.ok, false, '明确未送达不得当成功');
    assert.equal(r.delivered, false);
    assert.equal(r.deliveryState, 'unknown', '无服务端幂等契约证据：既不 confirmed 也不 not_sent');
    assert.equal(r.retryable, false, '未知态不得标记可重试');
    assert.equal(r.requestId, 'msg-denied', 'requestId 要保留便于排查');
    assert.equal(r.via, 'wb-gateway');
    assert.equal(r.sessionId, 'sess-gw');
    assert.match(r.next, /不要自动重投/);
    assert.equal(gw.hits.reply, 1, '结果未知不得二次 POST');
    assert.equal(discover.n, 1, 'unknown 不得触发 rediscovery 重发（只允许初次发现那一次）');
  });

  await t.test('router：unknown 后停候选，不走 CLI、不排队、不写房间', async (t) => {
    const gw = makeGateway(t, 'denied-200');
    await gw.closing;
    const home = setup(t, 'al-gw-denied-', gw.server.address().port);
    const room = await makeRoom(t);
    const cli = cliExec('ok');
    const r = await sendWithFallback('workbuddy', { text: '只投一次', requestId: 'gw-denied-1' }, {
      sender: 'tester', roomUrl: room.url, timeoutMs: 3000, env: {},
      exec: gw.gw, cliExec: cli.fn,
    });
    assert.equal(r.ok, false);
    assert.equal(r.delivered, false);
    assert.equal(r.deliveryState, 'unknown');
    assert.equal(r.status, 'result_unknown');
    assert.equal(r.queued, false);
    assert.equal(gw.hits.reply, 1);
    assert.equal(cli.calls.length, 0, '明确未送达属结果未知，不得改走 CLI 重投');
    assert.equal(room.posts.length, 0, 'unknown 不得写房间造待执行消息');
    assert.equal(mailboxLines(home, 'workbuddy').length, 0, 'unknown 不得自动排队');
    assert.equal(r.attempts.length, 1, '候选链必须在网关处停下');
    assert.equal(r.attempts[0].adapter, 'wb-gateway');
    assert.equal(r.attempts[0].deliveryState, 'unknown');
    assert.equal(r.error.code, 'BLOCKED');
    assert.match(r.error.next, /不自动重投/);
  });
});

test('§2.1 场景 A：200 + 正文解析失败仍按网关已接受（现状，待 WB 契约证据再裁）', async (t) => {
  const gw = makeGateway(t, 'bad-json');
  await gw.closing;
  const r = await sendViaGateway('正文一条', {
    timeoutMs: 3000, requestId: 'msg-badjson',
    discover: async () => gw.gw(),
  });
  // 有意保留的口径：2xx 说明网关已接受这条 reply，正文坏了不改变送达判定（见 wb-gateway.mjs 注释）。
  // 拿到 WorkBuddy 服务端契约证明「接受≠送达」后，再改成 unknown/not_sent 并同步本断言。
  assert.equal(r.ok, true);
  assert.equal(r.delivered, true);
  assert.equal(r.deliveryState, 'confirmed');
  assert.equal(gw.hits.reply, 1);
});
