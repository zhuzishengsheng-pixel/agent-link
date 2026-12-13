// WB CDP 冷投验收：全程注入 fetch/WebSocket/spawn/进程探测，不连真实 9223、不启动真实 WB。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sendViaCdp, probeCdp, isWorkbuddyPage, sanitizePageUrl } from '../adapters/wb-cdp.mjs';
import { sendWithFallback } from '#delivery/router.mjs';
import { planTransport, clearHarnessRouterCache } from '#protocol/harness-router.mjs';

const WB_PAGE = {
  type: 'page',
  title: 'WorkBuddy',
  url: 'file:///F:/Workbuddy/resources/app.asar/renderer/index.html',
  webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/ABC',
};
const WB_PAGE_2 = { ...WB_PAGE, title: 'WorkBuddy', webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/DEF' };
const OTHER_PAGE = { type: 'page', title: 'Something Else', url: 'https://example.test/', webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/OTH' };
const VERSION = { Browser: 'Chrome/136.0', 'Protocol-Version': '1.3', webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/browser/x' };

function res(status, body) {
  return { status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
}

function cdpFetch({ pages = [WB_PAGE], version = VERSION, downTimes = 0, occupied = false } = {}) {
  const calls = [];
  let versionCalls = 0;
  const fn = async (url) => {
    calls.push(url);
    if (String(url).endsWith('/json/version')) {
      versionCalls += 1;
      if (versionCalls <= downTimes) {
        const e = new Error('connect ECONNREFUSED 127.0.0.1:9223');
        e.code = 'ECONNREFUSED';
        throw e;
      }
      if (occupied) return res(200, '<html>not cdp</html>');
      return res(200, version);
    }
    if (String(url).endsWith('/json')) return res(200, pages);
    return res(404, '{}');
  };
  fn.calls = calls;
  return fn;
}

class FakeWs {
  constructor(url, plan) {
    this.url = url;
    this.plan = plan;
    this.listeners = new Map();
    this.sent = [];
    plan.sockets.push(this);
    setImmediate(() => this.emit('open', {}));
  }
  addEventListener(type, fn) {
    const arr = this.listeners.get(type) || [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  emit(type, ev) {
    for (const fn of this.listeners.get(type) || []) fn(ev);
  }
  send(raw) {
    const msg = JSON.parse(raw);
    this.sent.push(msg);
    setImmediate(() => {
      const p = this.plan;
      let result = {};
      if (msg.method === 'Runtime.evaluate') {
        const expr = String((msg.params && msg.params.expression) || '');
        p.expressions.push(expr);
        let value;
        if (expr.includes('.conversation-item')) {
          p.conversationEvals.push(expr);
          const seq = p.conversationResults;
          value = seq.length > 1 ? seq.shift() : seq[0];
        } else if (expr.includes('新建任务')) {
          p.newTaskEvals.push(expr);
          value = p.clicked !== false;
        } else if (expr.includes('contenteditable')) {
          p.focusEvals.push(expr);
          value = p.inputs == null ? 1 : p.inputs;
        } else if (expr.includes('已完成')) value = p.completed === true;
        result = { result: { type: typeof value, value } };
      } else if (msg.method === 'Input.insertText') {
        p.inserted.push(msg.params.text);
      } else if (msg.method === 'Input.dispatchKeyEvent') {
        p.keys.push(msg.params);
      }
      this.emit('message', { data: JSON.stringify({ id: msg.id, result }) });
    });
  }
  close() { this.emit('close', {}); }
}

function fakeWsPlan(over = {}) {
  const plan = {
    sockets: [], inserted: [], keys: [], expressions: [],
    conversationEvals: [], newTaskEvals: [], focusEvals: [],
    clicked: true, inputs: 1, completed: false,
    conversationResults: [{ kind: 'not_found' }],
    ...over,
  };
  plan.wsImpl = function Ws(url) { return new FakeWs(url, plan); };
  return plan;
}

function cdpOpts(plan, extra = {}) {
  return {
    fetchImpl: cdpFetch(),
    wsImpl: plan.wsImpl,
    isProcessRunning: () => false,
    autoStart: false,
    // 这些用例测的是「CDP 挂在 9223 专用口」时的行为，所以端口显式给出。
    // 不传 port 的新语义（按候选 9222→9223 探测）另有用例覆盖。
    port: 9223,
    sleep: async () => {},
    ...extra,
  };
}

test('CDP 成功：新建任务→insertText→Enter，文本只走 insertText', async () => {
  const plan = fakeWsPlan();
  const r = await sendViaCdp('你好 CDP', cdpOpts(plan));
  assert.equal(r.ok, true);
  assert.equal(r.via, 'wb-cdp');
  assert.equal(r.deliveryState, 'confirmed');
  assert.equal(r.delivered, false);
  assert.equal(r.submitted, true);
  assert.equal(r.completed, false);
  assert.equal(r.page.title, 'WorkBuddy');
  assert.deepEqual(plan.inserted, ['你好 CDP']);
  const inserts = plan.sockets[0].sent.filter((m) => m.method === 'Input.insertText');
  assert.equal(inserts.length, 1, '只发一次 insertText');
  const keys = plan.sockets[0].sent.filter((m) => m.method === 'Input.dispatchKeyEvent');
  assert.equal(keys.length, 2, 'Enter keyDown + keyUp');
  assert.equal(JSON.stringify(keys).includes('你好 CDP'), false, '文本不得经键盘事件注入');
  assert.ok(plan.sockets[0].sent.every((m) => m.method !== 'Input.insertText' || m.params.text === '你好 CDP'));
});

test('CDP 等待完成：DOM 出现“已完成”→ delivered=true', async () => {
  const plan = fakeWsPlan({ completed: true });
  const r = await sendViaCdp('hi', cdpOpts(plan, { waitForCompletion: true, completionTimeoutMs: 50, pollIntervalMs: 5 }));
  assert.equal(r.ok, true);
  assert.equal(r.deliveryState, 'confirmed');
  assert.equal(r.delivered, true);
  assert.equal(r.completed, true);
  assert.equal(r.waited, true);
});

test('CDP 等待超时：提交后 unknown，不自动重投', async () => {
  const plan = fakeWsPlan({ completed: false });
  const r = await sendViaCdp('hi', cdpOpts(plan, { waitForCompletion: true, completionTimeoutMs: 20, pollIntervalMs: 5 }));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'TIMEOUT');
  assert.equal(r.deliveryState, 'unknown');
  assert.equal(r.submitted, true);
  assert.match(r.next, /不要自动重投/);
  assert.deepEqual(plan.inserted, ['hi']);
  const keys = plan.sockets[0].sent.filter((m) => m.method === 'Input.dispatchKeyEvent');
  assert.equal(keys.length, 2, '超时不得重发 Enter');
});

test('端口候选：显式 port=null 时按 9222→9223 探测，不再只看专用口', async () => {
  const tried = [];
  const base = cdpFetch();
  const fetchImpl = (url, o) => { tried.push(String(url)); return base(url, o); };
  const plan = fakeWsPlan();
  const r = await sendViaCdp('hi', {
    fetchImpl, wsImpl: plan.wsImpl, isProcessRunning: () => false,
    autoStart: false, port: null, sleep: async () => {},
  });
  // mock 的 /json/version 对任何端口都返回同一份数据，无法区分 9222/9223，
  // 所以这里只钉「探测从 9222 开始」这一条；投递是否成功取决于 mock 的 ws url 端口，不在本用例范围。
  assert.ok(tried.some((u) => u.includes(':9222')), '应先探 9222 产品口，而不是直接看 9223');
});

test('CDP 不可达：未运行且不允许自启 → CDP_UNAVAILABLE，零请求重试', async () => {
  const fetchImpl = cdpFetch({ downTimes: 99 });
  const r = await sendViaCdp('hi', { fetchImpl, isProcessRunning: () => false, autoStart: false });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'CDP_UNAVAILABLE');
  assert.equal(r.reason, 'not_running');
  assert.equal(r.deliveryState, 'not_sent');
  assert.equal(fetchImpl.calls.length, 1, '只探一次，不重试');
});

test('CDP 已在跑但无 9223：fail-closed，不启动/不杀进程', async () => {
  let spawns = 0;
  const r = await sendViaCdp('hi', {
    fetchImpl: cdpFetch({ downTimes: 99 }),
    isProcessRunning: () => true,
    autoStart: true,
    spawnImpl: () => { spawns += 1; return { on() {}, unref() {} }; },
  });
  assert.equal(r.code, 'CDP_UNAVAILABLE');
  assert.equal(r.reason, 'running_without_debug_port');
  assert.equal(r.deliveryState, 'not_sent');
  assert.equal(spawns, 0, '绝不杀/重启已在跑的 WB');
  assert.match(r.next, /不杀|不重启/);
});

test('CDP 自动启动：按 V1 固化参数 spawn，就绪后继续', async () => {
  const plan = fakeWsPlan();
  const spawned = [];
  const r = await sendViaCdp('hi', {
    fetchImpl: cdpFetch({ downTimes: 1 }),
    wsImpl: plan.wsImpl,
    isProcessRunning: () => false,
    autoStart: true,
    spawnImpl: (exe, args, options) => { spawned.push({ exe, args, options }); return { on() {}, unref() {} }; },
    startupTimeoutMs: 200,
    pollIntervalMs: 5,
    sleep: async () => {},
  });
  assert.equal(r.ok, true);
  assert.equal(spawned.length, 1);
  assert.match(spawned[0].exe, /WorkBuddy\.exe$/);
  assert.deepEqual(spawned[0].args, ['--remote-debugging-port=9223']);
  assert.equal(spawned[0].options.detached, true);
});

test('CDP 端口被非 CDP 占用 → PORT_OCCUPIED', async () => {
  const r = await sendViaCdp('hi', { fetchImpl: cdpFetch({ occupied: true }), isProcessRunning: () => false, autoStart: false });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'PORT_OCCUPIED');
  assert.equal(r.deliveryState, 'not_sent');
});

test('CDP 无页面/多页面 → NO_PAGE / AMBIGUOUS_PAGE', async () => {
  const noPage = await sendViaCdp('hi', cdpOpts(fakeWsPlan(), { fetchImpl: cdpFetch({ pages: [OTHER_PAGE] }) }));
  assert.equal(noPage.code, 'NO_PAGE');
  assert.equal(noPage.deliveryState, 'not_sent');
  const two = await sendViaCdp('hi', cdpOpts(fakeWsPlan(), { fetchImpl: cdpFetch({ pages: [WB_PAGE, WB_PAGE_2] }) }));
  assert.equal(two.code, 'AMBIGUOUS_PAGE');
  assert.equal(two.deliveryState, 'not_sent');
});

test('CDP 找不到新建任务/输入框 → SEND_FAILED / NO_INPUT，且不注入文本', async () => {
  const p1 = fakeWsPlan({ clicked: false });
  const r1 = await sendViaCdp('hi', cdpOpts(p1));
  assert.equal(r1.code, 'SEND_FAILED');
  assert.equal(r1.reason, 'new_task_not_found');
  assert.deepEqual(p1.inserted, []);
  const p2 = fakeWsPlan({ inputs: 0 });
  const r2 = await sendViaCdp('hi', cdpOpts(p2));
  assert.equal(r2.code, 'NO_INPUT');
  assert.deepEqual(p2.inserted, []);
});

// ── 定向会话（L6）：侧栏 .conversation-item 按标题匹配 → 点击 → 注入；0/多命中一律 fail-closed ──
const CONV_TITLE = '验收 agent-link 冷投回复';
const CONV_OPTS = { conversationTimeoutMs: 30, pollIntervalMs: 2 };

test('定向会话：唯一精确命中 → 只点目标会话、注入一次，结果页元数据已净化', async () => {
  const plan = fakeWsPlan({ conversationResults: [{ kind: 'ok', match: 'exact' }] });
  const r = await sendViaCdp('定向正文', cdpOpts(plan, { fetchImpl: cdpFetch({ pages: [SECRET_PAGE] }), conversation: CONV_TITLE }));
  assert.equal(r.ok, true);
  assert.equal(r.via, 'wb-cdp');
  assert.equal(r.deliveryState, 'confirmed');
  assert.equal(r.submitted, true);
  assert.deepEqual(r.conversation, { requested: CONV_TITLE, match: 'exact' });
  assert.deepEqual(plan.inserted, ['定向正文'], '只注入一次');
  assert.equal(plan.newTaskEvals.length, 0, '定向投递不得点“新建任务”');
  assert.equal(plan.conversationEvals.length, 1, '精确命中后不再轮询');
  const expr = plan.conversationEvals[0];
  assert.ok(expr.includes(`const target = ${JSON.stringify(CONV_TITLE)};`), '目标标题经 JSON.stringify 嵌入');
  assert.ok(expr.includes('el.click()'), '脚本会点击命中项');
  assert.equal(expr.includes('.conversation-item'), true);
  assert.equal(plan.sockets[0].sent.filter((m) => m.method === 'Input.insertText').length, 1);
  assert.equal(plan.sockets[0].sent.filter((m) => m.method === 'Input.dispatchKeyEvent').length, 2);
  assertPageClean(r);
});

test('定向会话：无精确命中时唯一前缀命中可用；精确/前缀多命中都拒绝且不注入', async () => {
  const prefixPlan = fakeWsPlan({ conversationResults: [{ kind: 'ok', match: 'prefix' }] });
  const r = await sendViaCdp('前缀正文', cdpOpts(prefixPlan, { conversation: '验收 agent' }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.conversation, { requested: '验收 agent', match: 'prefix' });
  assert.deepEqual(prefixPlan.inserted, ['前缀正文']);

  for (const result of [{ kind: 'ambiguous', match: 'exact', count: 2 }, { kind: 'ambiguous', match: 'prefix', count: 3 }]) {
    const amb = fakeWsPlan({ conversationResults: [result] });
    const bad = await sendViaCdp('不该注入', cdpOpts(amb, { conversation: '验收' }));
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'CONVERSATION_AMBIGUOUS');
    assert.equal(bad.deliveryState, 'not_sent');
    assert.equal(bad.submitted, undefined);
    assert.deepEqual(amb.inserted, [], '多命中不得注入');
    assert.equal(amb.conversationEvals.length, 1, '多命中立即停，不轮询');
  }
});

test('定向会话：0 命中 → 等到期限后 CONVERSATION_NOT_FOUND；晚到的唯一命中可在期限内接住', async () => {
  const plan = fakeWsPlan();
  const r = await sendViaCdp('不该注入', cdpOpts(plan, { conversation: CONV_TITLE, ...CONV_OPTS }));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'CONVERSATION_NOT_FOUND');
  assert.equal(r.deliveryState, 'not_sent');
  assert.deepEqual(plan.inserted, []);
  assert.ok(plan.conversationEvals.length > 1, '有界轮询到期限，不是一次性判定');

  const late = fakeWsPlan({ conversationResults: [{ kind: 'not_found', visible: 0 }, { kind: 'ok', match: 'exact' }] });
  const r2 = await sendViaCdp('等到了', cdpOpts(late, { conversation: CONV_TITLE, conversationTimeoutMs: 200, pollIntervalMs: 2 }));
  assert.equal(r2.ok, true);
  assert.deepEqual(late.inserted, ['等到了']);
  assert.equal(late.conversationEvals.length, 2);
});

test('定向会话：命中目标但没有可见 contenteditable → NO_INPUT，不注入', async () => {
  const plan = fakeWsPlan({ conversationResults: [{ kind: 'ok', match: 'exact' }], inputs: 0 });
  const r = await sendViaCdp('不该注入', cdpOpts(plan, { conversation: CONV_TITLE, ...CONV_OPTS }));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'NO_INPUT');
  assert.equal(r.deliveryState, 'not_sent');
  assert.deepEqual(plan.inserted, []);
  assert.equal(plan.conversationEvals.length, 1, '会话脚本只点一次，不因等输入框重试点');
});

test('定向会话：点击失败 → CONVERSATION_NOT_CLICKABLE，不注入', async () => {
  const plan = fakeWsPlan({ conversationResults: [{ kind: 'not_clickable', match: 'exact', message: 'element blocked' }] });
  const r = await sendViaCdp('不该注入', cdpOpts(plan, { conversation: CONV_TITLE }));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'CONVERSATION_NOT_CLICKABLE');
  assert.equal(r.deliveryState, 'not_sent');
  assert.deepEqual(plan.inserted, []);
});

test('定向会话：conversation 必须是非空字符串；坏输入 fail-closed 且不碰调试口', async () => {
  for (const bad of ['', '   ', 123, true, {}]) {
    const plan = fakeWsPlan();
    const fetchImpl = cdpFetch();
    const r = await sendViaCdp('x', { fetchImpl, wsImpl: plan.wsImpl, conversation: bad });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'BLOCKED');
    assert.equal(r.reason, 'bad_conversation');
    assert.equal(r.deliveryState, 'not_sent');
    assert.equal(fetchImpl.calls.length, 0, '坏输入不得触网');
    assert.equal(plan.sockets.length, 0, '坏输入不得开调试 WebSocket');
    assert.deepEqual(plan.inserted, []);
  }
});

test('定向会话：标题含引号/换行/标签时按 JSON 嵌入，原样拼接不出现', async () => {
  const title = 'a"b\nc</script>d\'e';
  const plan = fakeWsPlan({ conversationResults: [{ kind: 'ok', match: 'exact' }] });
  const r = await sendViaCdp('x', cdpOpts(plan, { conversation: `  ${title}  ` }));
  assert.equal(r.ok, true);
  assert.equal(r.conversation.requested, title, '标题会 trim 后使用');
  const expr = plan.conversationEvals[0];
  assert.ok(expr.includes(`const target = ${JSON.stringify(title)};`), '按 JSON 字面量嵌入');
  assert.equal(expr.includes(title), false, '原始标题（未转义）不得直接出现在脚本里');
});

test('不带 conversation：仍走新建任务老路径，不评估会话脚本', async () => {
  const plan = fakeWsPlan();
  const r = await sendViaCdp('老路径', cdpOpts(plan));
  assert.equal(r.ok, true);
  assert.equal(r.conversation, undefined, '老路径结果不带 conversation 字段');
  assert.equal(plan.conversationEvals.length, 0);
  assert.equal(plan.newTaskEvals.length, 1);
  assert.deepEqual(plan.inserted, ['老路径']);
});

// 凭据类泄漏回归：page.url 的 query/fragment 里可能带 wbSeedToken、accountSnapshot（含签名头像 URL）。
const SECRET_PAGE = {
  type: 'page',
  title: 'WorkBuddy',
  url: 'file:///F:/Workbuddy/resources/app.asar/renderer/index.html?wbSeedToken=TOPSECRET&accountSnapshot=AVATAR_SIG#/chat/thread-7',
  webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/SEC',
};
const SECRET_PAGE_PATH = '/F:/Workbuddy/resources/app.asar/renderer/index.html';

function assertPageClean(result) {
  const json = JSON.stringify(result);
  for (const needle of ['TOPSECRET', 'AVATAR_SIG', 'wbSeedToken', 'accountSnapshot']) {
    assert.equal(json.includes(needle), false, `结果不得包含 ${needle}`);
  }
  assert.equal(result.page.url, undefined, '结果不得有 page.url');
  assert.deepEqual(Object.keys(result.page).sort(), ['origin', 'path', 'title'], 'page 只留 title/origin/path');
  assert.equal(result.page.title, 'WorkBuddy');
  assert.equal(result.page.origin, 'file://', 'file: 用可读标签，不出现字面量 null');
  assert.equal(result.page.path, SECRET_PAGE_PATH);
}

test('sanitizePageUrl：只留 origin/pathname，file:// 有标签，坏输入不抛', () => {
  assert.deepEqual(
    sanitizePageUrl('https://app.workbuddy.example/chat?wbSeedToken=TOPSECRET&accountSnapshot=AVATAR_SIG#/thread'),
    { origin: 'https://app.workbuddy.example', path: '/chat' },
  );
  assert.deepEqual(sanitizePageUrl(SECRET_PAGE.url), { origin: 'file://', path: SECRET_PAGE_PATH });
  assert.deepEqual(sanitizePageUrl('not a url'), { origin: null, path: null });
  assert.deepEqual(sanitizePageUrl(''), { origin: null, path: null });
  assert.deepEqual(sanitizePageUrl(null), { origin: null, path: null });
  assert.deepEqual(sanitizePageUrl(undefined), { origin: null, path: null });
});

test('CDP 探测结果：serialized JSON 不含凭据参数，page 只有 title/origin/path', async () => {
  const r = await probeCdp({ fetchImpl: cdpFetch({ pages: [SECRET_PAGE] }) });
  assert.equal(r.ok, true);
  assert.equal(r.code, 'OK');
  assertPageClean(r);
});

test('CDP 发送成功结果：page 元数据已净化，无 query/fragment', async () => {
  const plan = fakeWsPlan();
  const r = await sendViaCdp('hi', cdpOpts(plan, { fetchImpl: cdpFetch({ pages: [SECRET_PAGE] }) }));
  assert.equal(r.ok, true);
  assertPageClean(r);
  assert.deepEqual(plan.inserted, ['hi']);
});

test('CDP 出错路径（NO_INPUT）的 page 元数据同样净化', async () => {
  const plan = fakeWsPlan({ inputs: 0 });
  const r = await sendViaCdp('hi', cdpOpts(plan, { fetchImpl: cdpFetch({ pages: [SECRET_PAGE] }) }));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'NO_INPUT');
  assert.equal(r.deliveryState, 'not_sent');
  assertPageClean(r);
});

test('CDP 拒绝非回环目标：不暴露局域网', async () => {
  const r = await sendViaCdp('hi', { host: '0.0.0.0', isProcessRunning: () => false, autoStart: false });
  assert.equal(r.code, 'BLOCKED');
  assert.equal(r.reason, 'non_loopback_host');
  const st = await probeCdp({ host: '192.168.1.2' });
  assert.equal(st.code, 'BLOCKED');
});

test('页面识别严格：只认 WorkBuddy 标题/URL 的 page', () => {
  assert.equal(isWorkbuddyPage(WB_PAGE), true);
  assert.equal(isWorkbuddyPage(OTHER_PAGE), false);
  assert.equal(isWorkbuddyPage({ ...WB_PAGE, type: 'background_page' }), false);
  assert.equal(isWorkbuddyPage({ ...WB_PAGE, url: 'devtools://devtools/bundled/inspector.html' }), false);
});

function tmpHome(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function withHome(t, prefix) {
  const home = tmpHome(prefix);
  const prev = { AGENT_LINK_HOME: process.env.AGENT_LINK_HOME, AGENT_LINK_TREE_HOME: process.env.AGENT_LINK_TREE_HOME, WORKBUDDY_GATEWAY_PORT: process.env.WORKBUDDY_GATEWAY_PORT };
  process.env.AGENT_LINK_HOME = home;
  process.env.AGENT_LINK_TREE_HOME = path.join(home, 'project-tree');
  delete process.env.WORKBUDDY_GATEWAY_PORT;
  clearHarnessRouterCache();
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    clearHarnessRouterCache();
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return home;
}
function mailboxLines(home) {
  try { return fs.readFileSync(path.join(home, 'mailbox', 'workbuddy.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean); } catch { return []; }
}
function gatewayDown() {
  const calls = { n: 0 };
  return {
    calls,
    fn: async () => { calls.n += 1; const e = new Error('sidecar data pipe missing'); e.code = 'NO_CHANNEL'; e.reason = 'pipe_missing'; throw e; },
  };
}
function cdpDownOpts() {
  return { fetchImpl: async () => { const e = new Error('connect ECONNREFUSED 127.0.0.1:9223'); e.code = 'ECONNREFUSED'; throw e; }, isProcessRunning: () => false, autoStart: false };
}

test('manifest：gateway(100) → cdp(80) → mailbox(10)，CLI 仍 declared-only', async (t) => {
  withHome(t, 'wb-cdp-plan-');
  const plan = await planTransport({ name: 'workbuddy', instance: { name: 'workbuddy', kind: 'room-only' }, probe: false });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.candidates.map((c) => c.transport.id), ['gateway', 'cdp']);
  const byId = Object.fromEntries(plan.manifest.transports.map((x) => [x.id, x]));
  assert.equal(byId.gateway.priority, 100);
  assert.equal(byId.cdp.priority, 80);
  assert.equal(byId.mailbox.priority, 10);
  assert.ok(byId.cdp.capabilities.includes('deliver'));
  assert.equal(byId.cdp.metadata.adapter, 'wb-cdp');
  assert.equal(byId.cli.capabilities.includes('deliver'), false, 'CLI 仍 declared-only');
});

test('router：gateway 失败 → cdp 成功，CLI/信箱不参与', async (t) => {
  withHome(t, 'wb-cdp-router-ok-');
  const gw = gatewayDown();
  const plan = fakeWsPlan();
  const cliCalls = [];
  const r = await sendWithFallback('workbuddy', { text: '走 CDP', requestId: 'cdp-1' }, {
    sender: 'tester', fallback: false, env: {},
    exec: gw.fn,
    cdp: { fetchImpl: cdpFetch(), wsImpl: plan.wsImpl, isProcessRunning: () => false, autoStart: false, port: 9223, sleep: async () => {} },
    cliExec: (args, _o, done) => { cliCalls.push(args); done({ code: 1, killed: false, stdout: '', stderr: 'auth' }); },
  });
  assert.equal(r.ok, true);
  assert.equal(r.via, 'wb-cdp');
  assert.equal(r.deliveryState, 'confirmed');
  assert.equal(r.delivered, false);
  assert.deepEqual(r.attempts.map((a) => a.transport), ['gateway', 'cdp']);
  assert.equal(cliCalls.length, 0, 'CLI 不路由');
  assert.equal(gw.calls.n, 1);
  assert.deepEqual(plan.inserted, ['走 CDP']);
});

test('router：cdp 确定未送达 → 入信箱；unknown 不排队', async (t) => {
  const home = withHome(t, 'wb-cdp-router-queue-');
  const gw = gatewayDown();
  const r = await sendWithFallback('workbuddy', { text: '入信箱', requestId: 'cdp-2' }, {
    sender: 'tester', fallback: true, env: {},
    exec: gw.fn, cdp: cdpDownOpts(),
  });
  assert.equal(r.ok, true);
  assert.equal(r.queued, true);
  assert.equal(r.delivered, false);
  assert.deepEqual(r.attempts.map((a) => a.transport), ['gateway', 'cdp', 'mailbox']);
  const lines = mailboxLines(home);
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).msgId, 'cdp-2');

  // 提交后等待完成超时 = unknown：不写信箱，停在 cdp。
  const home2 = withHome(t, 'wb-cdp-router-unknown-');
  const plan = fakeWsPlan({ completed: false });
  const r2 = await sendWithFallback('workbuddy', { text: '已提交但超时', requestId: 'cdp-3' }, {
    sender: 'tester', fallback: true, env: {},
    exec: gatewayDown().fn,
    cdp: { fetchImpl: cdpFetch(), wsImpl: plan.wsImpl, isProcessRunning: () => false, autoStart: false, port: 9223, sleep: async () => {}, waitForCompletion: true, completionTimeoutMs: 15, pollIntervalMs: 5 },
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.deliveryState, 'unknown');
  assert.deepEqual(r2.attempts.map((a) => a.transport), ['gateway', 'cdp']);
  assert.equal(mailboxLines(home2).length, 0, 'unknown 不排队');
});

// ── L6 wire：定向会话必须钉死在 CDP；网关在可用也不得截走，失败不得入信箱/换通道 ──
test('wire：conversation + onlyTransport=cdp 只走 CDP，热网关不被调用，目标标题传到适配器', async (t) => {
  withHome(t, 'wb-cdp-wire-target-');
  const gw = gatewayDown();
  const plan = fakeWsPlan({ conversationResults: [{ kind: 'ok', match: 'exact' }] });
  const r = await sendWithFallback('workbuddy', { text: '定向投递', requestId: 'conv-1' }, {
    sender: 'tester', fallback: true, env: {},
    exec: gw.fn,
    cdp: { fetchImpl: cdpFetch(), wsImpl: plan.wsImpl, isProcessRunning: () => false, autoStart: false, port: 9223, sleep: async () => {}, ...CONV_OPTS },
    conversation: CONV_TITLE,
    onlyTransport: 'cdp',
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.via, 'wb-cdp');
  assert.deepEqual(r.conversation, { requested: CONV_TITLE, match: 'exact' });
  assert.deepEqual(r.attempts.map((a) => a.transport), ['cdp'], '候选只剩 cdp');
  assert.equal(r.harness.transport, 'cdp');
  assert.equal(gw.calls.n, 0, '热网关路径不得被调用');
  assert.deepEqual(plan.inserted, ['定向投递']);
  assert.equal(plan.newTaskEvals.length, 0);
});

test('planTransport：onlyTransport 只保留指定 transport；未知/不可推送 id 返回 TRANSPORT_NOT_FOUND', async (t) => {
  withHome(t, 'wb-cdp-only-');
  const inst = { name: 'workbuddy', kind: 'room-only' };
  const only = await planTransport({ name: 'workbuddy', instance: inst, probe: false, onlyTransport: 'cdp' });
  assert.equal(only.ok, true);
  assert.deepEqual(only.candidates.map((c) => c.transport.id), ['cdp']);
  assert.equal(only.transport.id, 'cdp');
  assert.equal(only.transport.metadata.adapter, 'wb-cdp');

  const unknown = await planTransport({ name: 'workbuddy', instance: inst, probe: false, onlyTransport: 'nope' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'TRANSPORT_NOT_FOUND');
  assert.deepEqual(unknown.error.availablePushIds, ['gateway', 'cdp'], '列出可用 push id，不静默换通道');
  assert.deepEqual(unknown.candidates, []);

  // 声明了但不可推送（CLI declared-only）同样报 TRANSPORT_NOT_FOUND，而不是偷偷回退。
  const cli = await planTransport({ name: 'workbuddy', instance: inst, probe: false, onlyTransport: 'cli' });
  assert.equal(cli.ok, false);
  assert.equal(cli.error.code, 'TRANSPORT_NOT_FOUND');
  assert.deepEqual(cli.error.availablePushIds, ['gateway', 'cdp']);
});

test('wire：定向失败 fail-closed——不入信箱、不写房间、不换通道', async (t) => {
  const home = withHome(t, 'wb-cdp-wire-fail-');
  const plan = fakeWsPlan(); // 默认 0 命中
  const args = (fallback) => ['workbuddy', { text: '定向失败', requestId: 'conv-2' }, {
    sender: 'tester', fallback, env: {},
    exec: gatewayDown().fn,
    cdp: { fetchImpl: cdpFetch(), wsImpl: plan.wsImpl, isProcessRunning: () => false, autoStart: false, port: 9223, sleep: async () => {}, ...CONV_OPTS },
    conversation: '不存在的会话',
    onlyTransport: 'cdp',
  }];

  const r = await sendWithFallback(...args(false));
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'CONVERSATION_NOT_FOUND');
  assert.equal(r.deliveryState, 'not_sent');
  assert.deepEqual(r.attempts.map((a) => a.transport), ['cdp']);
  assert.equal(mailboxLines(home).length, 0, '定向失败不得入信箱');

  // 调用方即使写了 fallback:true，定向投递也不得排队/写房间（不造可能被别处执行的副本）。
  const r2 = await sendWithFallback(...args(true));
  assert.equal(r2.ok, false);
  assert.equal(r2.error.code, 'CONVERSATION_NOT_FOUND');
  assert.equal(r2.queued, undefined);
  assert.deepEqual(r2.attempts.map((a) => a.transport), ['cdp']);
  assert.equal(mailboxLines(home).length, 0, 'fallback:true 也不得为定向投递入信箱');
  assert.deepEqual(plan.inserted, [], '失败路径一次正文都不注入');
});