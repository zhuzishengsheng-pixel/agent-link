// WorkBuddy CDP 冷投：经 Electron 远程调试口驱动渲染层。
// - 只连 127.0.0.1:9223（拒绝非回环目标）；不暴露端口、不写凭据。
// - WB 未运行：按 V1 固化参数启动 `WorkBuddy.exe --remote-debugging-port=9223`；
//   已在跑但 9223 不在：fail-closed，绝不杀进程/重启。
// - 页面识别严格匹配 WorkBuddy 标题/URL；多页/无页一律 fail-closed。
// - 文本只走 Input.insertText；Enter 只发按键事件；不自动重试。
import { spawn, execFileSync } from 'node:child_process';

export const VIA = 'wb-cdp';
export const CDP_HOST = '127.0.0.1';
export const CDP_PORT = 9223;
// 探测顺序：WB 产品自身默认开在 9222；9223 才是 Agent Link 固化启动口。
export const CDP_PORT_CANDIDATES = [9222, CDP_PORT];
export const WORKBUDDY_EXE = 'F:\\Workbuddy\\WorkBuddy.exe';
export const CDP_ARGS = ['--remote-debugging-port=9223'];
export const CDP_VERSION_PATH = '/json/version';
export const CDP_PAGES_PATH = '/json';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const PRE_CONNECT = /ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|EADDRNOTAVAIL|EAI_AGAIN/i;

// 页面识别：标题或 URL 命中 workbuddy，或 URL 指向 app.asar；排除 devtools 自身。
// 注意：这里读 page.url 只用于内部匹配，绝不外传；外传一律走 pageMeta()。
export function isWorkbuddyPage(page) {
  if (!page || page.type !== 'page') return false;
  const title = String(page.title || '');
  const url = String(page.url || '');
  if (/^devtools:\/\//i.test(url)) return false;
  return /workbuddy/i.test(title) || /workbuddy/i.test(url) || /app\.asar/i.test(url);
}

// 只保留 origin 与 pathname：query/fragment 可能带 wbSeedToken、accountSnapshot 等凭据类参数。
// file: URL 的 origin 在 URL 规范里是 "null"，这里换成可读标签 file://。
// 坏输入一律返回空值，不抛。
export function sanitizePageUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || ''));
  } catch {
    return { origin: null, path: null };
  }
  let origin = null;
  if (u.protocol === 'file:') origin = 'file://';
  else if (u.origin && u.origin !== 'null') origin = u.origin;
  else if (u.host) origin = `${u.protocol}//${u.host}`;
  return { origin, path: u.pathname || null };
}

// 对外可见的页面元数据：{ title, origin, path }，不含 url/query/fragment/原始 page 对象。
export function pageMeta(page) {
  const { origin, path } = sanitizePageUrl(page && page.url);
  const title = page && page.title != null ? String(page.title) : null;
  return { title, origin, path };
}

function isLoopback(host) {
  return LOOPBACK.has(String(host || '').toLowerCase());
}

function envValue(env, key) {
  const v = env && env[key];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function fail(code, {
  reason = null, message = null, next = null, deliveryState = 'not_sent',
  httpStatus = null, ms = null, submitted = false, extra = {},
} = {}) {
  return {
    ok: false,
    via: VIA,
    code,
    reason,
    message,
    next,
    httpStatus,
    deliveryState,
    ...(submitted ? { submitted: true } : {}),
    ...(ms != null ? { ms } : {}),
    ...extra,
  };
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(1, ms)));
}

async function httpText(fetchImpl, url, timeoutMs) {
  const ac = new AbortController();
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const e = new Error(`timeout after ${timeoutMs}ms`);
      e.code = 'TIMEOUT';
      try { ac.abort(); } catch { /* ignore */ }
      reject(e);
    }, Math.max(1, Number(timeoutMs) || 3000));
  });
  try {
    const res = await Promise.race([
      Promise.resolve().then(() => fetchImpl(url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: ac.signal,
      })),
      timeout,
    ]);
    const text = await res.text();
    return { kind: 'http', status: res.status, text };
  } catch (e) {
    return {
      kind: 'error',
      code: e && e.code === 'TIMEOUT' ? 'TIMEOUT' : 'NETWORK',
      message: String((e && e.message) || e).slice(0, 200),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// 三种结果：ok（真 CDP）/ occupied（HTTP 在听但不是 CDP）/ down（连不上或超时）。
async function readVersion({ fetchImpl, host, port, timeoutMs, now = Date.now }) {
  const started = now();
  const r = await httpText(fetchImpl, `http://${host}:${port}${CDP_VERSION_PATH}`, timeoutMs);
  const ms = now() - started;
  if (r.kind === 'error') {
    return { kind: r.code === 'TIMEOUT' ? 'timeout' : 'down', ms, message: r.message };
  }
  if (r.status < 200 || r.status >= 300) {
    return { kind: 'occupied', ms, httpStatus: r.status, message: `HTTP ${r.status}` };
  }
  let data;
  try { data = JSON.parse(r.text || ''); } catch { data = null; }
  if (!data || typeof data !== 'object' || (!data.Browser && !data.webSocketDebuggerUrl)) {
    return { kind: 'occupied', ms, httpStatus: r.status, message: '响应不是 CDP version 结构' };
  }
  return { kind: 'ok', ms, httpStatus: r.status, data };
}

async function readPages({ fetchImpl, host, port, timeoutMs, now = Date.now }) {
  const started = now();
  const r = await httpText(fetchImpl, `http://${host}:${port}${CDP_PAGES_PATH}`, timeoutMs);
  const ms = now() - started;
  if (r.kind === 'error') return { kind: 'down', ms, message: r.message };
  if (r.status < 200 || r.status >= 300) return { kind: 'bad', ms, httpStatus: r.status, message: `HTTP ${r.status}` };
  let pages;
  try { pages = JSON.parse(r.text || ''); } catch { return { kind: 'bad', ms, httpStatus: r.status, message: '页面列表不是合法 JSON' }; }
  if (!Array.isArray(pages)) return { kind: 'bad', ms, httpStatus: r.status, message: '页面列表不是数组' };
  return { kind: 'ok', ms, httpStatus: r.status, pages };
}

function checkLoopback(host, port) {
  if (!isLoopback(host)) {
    return fail('BLOCKED', {
      reason: 'non_loopback_host',
      message: `CDP 只允许回环地址，拒绝 ${host}`,
      next: '把 host 改回 127.0.0.1；本适配器不向局域网暴露调试口',
    });
  }
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) {
    return fail('BLOCKED', { reason: 'bad_port', message: `端口不合法：${port}`, next: '使用 9223（V1 固化参数）' });
  }
  return null;
}

function matchPages(pages) {
  const matched = (pages || []).filter(isWorkbuddyPage);
  if (!matched.length) {
    return fail('NO_PAGE', {
      reason: 'no_workbuddy_page',
      message: `9223 上 ${pages ? pages.length : 0} 个页面里没有 WorkBuddy 页面`,
      next: '确认 WorkBuddy 窗口已打开；不猜、不接管其它页面',
    });
  }
  if (matched.length > 1) {
    return fail('AMBIGUOUS_PAGE', {
      reason: 'multiple_workbuddy_pages',
      message: `匹配到 ${matched.length} 个 WorkBuddy 页面`,
      next: '关掉多余 WorkBuddy 窗口后重试；不自动挑一个',
    });
  }
  const page = matched[0];
  if (!page.webSocketDebuggerUrl) {
    return fail('NO_PAGE', {
      reason: 'page_without_ws',
      message: 'WorkBuddy 页面缺少 webSocketDebuggerUrl',
      next: '重启 WB 的调试口（需用户批准）',
    });
  }
  return { ok: true, page };
}

function waitVersion({ fetchImpl, host, port, timeoutMs, startupTimeoutMs, pollIntervalMs, sleep, now }) {
  return (async () => {
    const deadline = now() + startupTimeoutMs;
    let last = null;
    for (;;) {
      last = await readVersion({ fetchImpl, host, port, timeoutMs, now });
      if (last.kind === 'ok' || last.kind === 'occupied') return last;
      const left = deadline - now();
      if (left <= 0) return last;
      await sleep(Math.min(Math.max(1, pollIntervalMs), left));
    }
  })();
}

function openSocket(wsImpl, url, { timeoutMs, now }) {
  return new Promise((resolve, reject) => {
    if (!wsImpl) {
      reject(Object.assign(new Error('当前运行时没有 WebSocket'), { code: 'NO_WEBSOCKET' }));
      return;
    }
    let ws;
    try { ws = new wsImpl(url); } catch (e) {
      reject(Object.assign(new Error(String((e && e.message) || e)), { code: 'WS_ERROR' }));
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch { /* ignore */ }
      reject(Object.assign(new Error(`WebSocket open timeout after ${timeoutMs}ms`), { code: 'TIMEOUT' }));
    }, Math.max(1, timeoutMs));
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(v);
    };
    ws.addEventListener('open', () => done(resolve, ws));
    ws.addEventListener('error', () => done(reject, Object.assign(new Error('WebSocket error'), { code: 'WS_ERROR' })));
    ws.addEventListener('close', () => done(reject, Object.assign(new Error('WebSocket closed before open'), { code: 'WS_ERROR' })));
    void now;
  });
}

function cdpSession(ws, { commandTimeoutMs }) {
  let seq = 0;
  const pending = new Map();
  const onMessage = (ev) => {
    let msg = null;
    try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
    if (!msg || msg.id == null || !pending.has(msg.id)) return;
    const { resolve, reject, timer } = pending.get(msg.id);
    clearTimeout(timer);
    pending.delete(msg.id);
    if (msg.error) {
      reject(Object.assign(new Error(msg.error.message || 'CDP error'), { code: 'CDP_ERROR', cdp: msg.error }));
    } else {
      resolve(msg.result || {});
    }
  };
  ws.addEventListener('message', onMessage);
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      if (pending.delete(id)) {
        reject(Object.assign(new Error(`CDP command timeout: ${method}`), { code: 'TIMEOUT' }));
      }
    }, Math.max(1, commandTimeoutMs));
    pending.set(id, { resolve, reject, timer });
    try {
      ws.send(JSON.stringify({ id, method, params }));
    } catch (e) {
      clearTimeout(timer);
      pending.delete(id);
      reject(Object.assign(new Error(String((e && e.message) || e)), { code: 'WS_ERROR' }));
    }
  });
  const close = () => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(Object.assign(new Error('WebSocket closed'), { code: 'WS_ERROR' }));
    }
    pending.clear();
    try { ws.close(); } catch { /* ignore */ }
  };
  return { send, close };
}

async function evalJs(session, expression) {
  const r = await session.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  return r && r.result ? r.result.value : undefined;
}

const NEW_TASK_SCRIPT = `(() => {
  const labels = ['新建任务', '新任务', 'New task', 'New Task'];
  const nodes = Array.from(document.querySelectorAll('button,[role="button"],a,div,span'));
  const el = nodes.find((n) => {
    const t = (n.innerText || n.textContent || '').trim();
    if (!labels.includes(t)) return false;
    const r = n.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
  if (!el) return false;
  el.click();
  return true;
})()`;

const FOCUS_INPUT_SCRIPT = `(() => {
  const nodes = Array.from(document.querySelectorAll('[contenteditable="true"],[contenteditable=""]'));
  const vis = nodes.filter((n) => {
    const r = n.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
  if (!vis.length) return 0;
  const el = vis[vis.length - 1];
  el.focus();
  const sel = window.getSelection();
  if (sel) {
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }
  return vis.length;
})()`;

// 定向会话：只认侧栏 .conversation-item，且只算可见元素（getBoundingClientRect 宽高 > 0）。
// 标题按 title → aria-label → innerText/textContent 依次取，trim 后比较。
// 匹配：唯一精确命中优先；无精确命中才允许唯一前缀；0/多命中一律 fail-closed，不做模糊匹配、不自动挑。
// 目标标题经 JSON.stringify 嵌入，绝不做字符串拼接（防注入）。返回值不携带页面标题，避免把会话内容带出页面。
function conversationClickScript(target) {
  return `(() => {
  const target = ${JSON.stringify(String(target))};
  const all = Array.from(document.querySelectorAll('.conversation-item'));
  const items = all.filter((n) => {
    const r = n.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
  if (!items.length) return { kind: 'not_found', total: all.length, visible: 0 };
  // 首选按 data-conversation-id 精确命中：这个值就是 agent-link 的 sessionId。
  // 标题匹配不可靠——DOM 的 title 属性带着未读数（"标题\\n21"），重名也常发生。
  const byId = items.filter((n) => n.getAttribute('data-conversation-id') === target);
  if (byId.length > 1) return { kind: 'ambiguous', match: 'id', count: byId.length, visible: items.length };
  if (byId.length === 1) {
    const one = byId[0];
    const r = one.getBoundingClientRect();
    const base = { clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2),
      button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true, bubbles: true, cancelable: true, view: window };
    // 关键：WB 的会话项绑的是 onPointerDown。el.click() 和普通 MouseEvent 都不会触发切换
    // （实测三次：投到当前会话 / 文本落空 / 主区不动），只有派发 PointerEvent 才真的切过去。
    try {
      for (const el of [one, ...Array.from(one.querySelectorAll('div')).slice(0, 4)]) {
        el.dispatchEvent(new PointerEvent('pointerdown', base));
        el.dispatchEvent(new PointerEvent('pointerup', { ...base, buttons: 0 }));
      }
      one.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0 }));
    } catch (e) {
      return { kind: 'not_clickable', match: 'id', message: String((e && e.message) || e).slice(0, 120) };
    }
    return { kind: 'ok', match: 'id' };
  }
  const titleOf = (n) => {
    const raw = n.getAttribute('title') || n.getAttribute('aria-label') || n.innerText || n.textContent || '';
    return String(raw).trim();
  };
  const exact = [];
  const prefix = [];
  for (let i = 0; i < items.length; i += 1) {
    const t = titleOf(items[i]);
    if (!t) continue;
    if (t === target) exact.push(i);
    else if (t.startsWith(target)) prefix.push(i);
  }
  if (exact.length > 1) return { kind: 'ambiguous', match: 'exact', count: exact.length, visible: items.length };
  if (exact.length === 0 && prefix.length > 1) return { kind: 'ambiguous', match: 'prefix', count: prefix.length, visible: items.length };
  const index = exact.length === 1 ? exact[0] : (prefix.length === 1 ? prefix[0] : -1);
  if (index < 0) return { kind: 'not_found', total: all.length, visible: items.length };
  const match = exact.length === 1 ? 'exact' : 'prefix';
  const el = items[index];
  if (typeof el.click !== 'function') return { kind: 'not_clickable', match, message: 'conversation item has no click()' };
  try { el.click(); } catch (e) { return { kind: 'not_clickable', match, message: String((e && e.message) || e).slice(0, 120) }; }
  return { kind: 'ok', match };
})()`;
}

// 有界轮询点击目标会话：not_found 等到达期限；ambiguous / not_clickable 立即停（再等也不会变好）。
async function pickConversation(session, target, { conversationTimeoutMs, pollIntervalMs, sleep, now }) {
  const deadline = now() + Math.max(1, Number(conversationTimeoutMs) || 0);
  let last = null;
  for (;;) {
    let result;
    try {
      result = await evalJs(session, conversationClickScript(target));
    } catch (e) {
      return { ok: false, error: e };
    }
    if (result && typeof result === 'object') {
      if (result.kind === 'ok') return { ok: true, match: result.match || null };
      if (result.kind === 'ambiguous') return { ok: false, ambiguous: result };
      if (result.kind === 'not_clickable') return { ok: false, notClickable: result };
      last = result;
    }
    const left = deadline - now();
    if (left <= 0) return { ok: false, notFound: last || { kind: 'not_found' } };
    await sleep(Math.min(Math.max(1, pollIntervalMs), left));
  }
}

// 点击会话后按同一期限等待可见 contenteditable；返回焦点脚本看到的可见输入框数量（0 = 没有）。
async function waitVisibleInput(session, { conversationTimeoutMs, pollIntervalMs, sleep, now }) {
  const deadline = now() + Math.max(1, Number(conversationTimeoutMs) || 0);
  for (;;) {
    const count = await evalJs(session, FOCUS_INPUT_SCRIPT);
    if (Number(count)) return Number(count);
    const left = deadline - now();
    if (left <= 0) return 0;
    await sleep(Math.min(Math.max(1, pollIntervalMs), left));
  }
}

const DONE_SCRIPT = `Boolean(document.body && document.body.innerText.includes('已完成'))`;

async function waitCompletion(session, { completionTimeoutMs, pollIntervalMs, sleep, now }) {
  const deadline = now() + completionTimeoutMs;
  for (;;) {
    try {
      const done = Boolean(await evalJs(session, DONE_SCRIPT));
      if (done) return { kind: 'done' };
    } catch (e) {
      return { kind: 'lost', error: e };
    }
    const left = deadline - now();
    if (left <= 0) return { kind: 'timeout' };
    await sleep(Math.min(Math.max(1, pollIntervalMs), left));
  }
}

function defaultIsRunning(execFileImpl) {
  return () => {
    if (process.platform !== 'win32') return null;
    try {
      const out = String(execFileImpl('tasklist', ['/NH'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }) || '');
      return /WorkBuddy\.exe/i.test(out);
    } catch {
      return null;
    }
  };
}

// 只读探测：不启动、不驱动页面；用于状态展示或排障。
// 显式传 port 时只探该口；不传则按 CDP_PORT_CANDIDATES 依次探测（9222 产品口 → 9223 专用口）。
export async function probeCdp(opts = {}) {
  const ports = opts.port ? [opts.port] : CDP_PORT_CANDIDATES;
  let last = null;
  for (const port of ports) {
    last = await probeCdpOn({ ...opts, port });
    if (last.ok === true) return last;
    // 端口被非 CDP 服务占用属确定性结论，不再往下一个口掩盖
    if (last.code === 'PORT_OCCUPIED') return last;
  }
  return last;
}

async function probeCdpOn(opts = {}) {
  const {
    fetchImpl = fetch, host = CDP_HOST, port = CDP_PORT,
    timeoutMs = 1500, now = Date.now,
  } = opts;
  const bad = checkLoopback(host, port);
  if (bad) return bad;
  const started = now();
  const v = await readVersion({ fetchImpl, host, port, timeoutMs, now });
  if (v.kind === 'occupied') {
    return fail('PORT_OCCUPIED', { reason: 'non_cdp_on_port', message: `${port} 被非 CDP 服务占用（${v.message}）`, httpStatus: v.httpStatus, ms: now() - started, next: `先排查 ${port} 占用进程；不自动杀进程` });
  }
  if (v.kind !== 'ok') {
    return fail('CDP_UNAVAILABLE', { reason: v.kind === 'timeout' ? 'version_timeout' : 'port_closed', message: v.message || `${port} 不可达`, ms: now() - started, next: '确认 WorkBuddy 以 --remote-debugging-port=9222 或 9223 运行' });
  }
  const pp = await readPages({ fetchImpl, host, port, timeoutMs, now });
  if (pp.kind !== 'ok') {
    return fail('CDP_UNAVAILABLE', { reason: 'pages_unreadable', message: pp.message || '页面列表不可读', ms: now() - started });
  }
  const m = matchPages(pp.pages);
  if (m.ok !== true) return m;
  return { ok: true, via: VIA, code: 'OK', port, pageCount: 1, page: pageMeta(m.page), ms: now() - started, httpStatus: v.httpStatus };
}

export async function sendViaCdp(text, opts = {}) {
  const {
    fetchImpl = fetch,
    wsImpl = globalThis.WebSocket,
    spawnImpl = spawn,
    execFileImpl = execFileSync,
    isProcessRunning = null,
    autoStart = true,
    host = CDP_HOST,
    // 默认仍是 9223（既有契约，测试钉住了「不传 port = 9223」）。
    // 显式传 null 才按候选探测（9222 产品口优先）——唤醒路径应该这么用。
    // 历史 bug：router 直接把该默认值交给这里，于是「探测说 9222 有页面、发送只看 9223」必败。
    port: rawPort = CDP_PORT,
    exe = envValue(process.env, 'WORKBUDDY_EXE') || WORKBUDDY_EXE,
    args = CDP_ARGS,
    timeoutMs = 3000,
    startupTimeoutMs = 20000,
    commandTimeoutMs = 5000,
    postClickDelayMs = 300,
    conversation = null,
    conversationTimeoutMs = 3000,
    waitForCompletion = false,
    completionTimeoutMs = 60000,
    pollIntervalMs = 1000,
    sleep = defaultSleep,
    now = Date.now,
  } = opts;

  const started = now();
  if (!text || !String(text).trim()) {
    return fail('BLOCKED', { reason: 'bad_input', message: 'text required', next: '传一段非空正文' });
  }
  // conversation 只在显式给出时启用定向投递；缺省/ null 完全保持“新建任务”老路径。
  // 给了但不是非空字符串 → fail-closed，连调试口都不碰。
  let targetConversation = null;
  if (conversation != null) {
    if (typeof conversation !== 'string' || !conversation.trim()) {
      return fail('BLOCKED', {
        reason: 'bad_conversation',
        message: 'conversation 必须是非空字符串（目标会话标题）',
        next: '给 --conversation "<会话标题>"，或省略该参数走新建任务；本条未发送',
      });
    }
    targetConversation = conversation.trim();
  }

  // 端口解析放在所有输入校验之后：坏输入必须 fail-closed，一个调试口都不该碰。
  // 不传 port 就按候选探测（9222 产品口优先），与 probeCdp 同一套逻辑；
  // 命中 9222 后不会再走「未启动→拉起 WB」分支，避免干等 20s 才报 CDP_UNAVAILABLE。
  let port = rawPort;
  if (port == null) {
    for (const candidate of CDP_PORT_CANDIDATES) {
      const probe = await readVersion({ fetchImpl, host, port: candidate, timeoutMs, now });
      if (probe.kind === 'ok') { port = candidate; break; }
    }
    if (!port) port = CDP_PORT;
  }
  const bad = checkLoopback(host, port);
  if (bad) return bad;

  let v = await readVersion({ fetchImpl, host, port, timeoutMs, now });
  if (v.kind === 'occupied') {
    return fail('PORT_OCCUPIED', {
      reason: 'non_cdp_on_port',
      message: `${port} 被非 CDP 服务占用（${v.message}）`,
      httpStatus: v.httpStatus,
      ms: now() - started,
      next: `先排查 ${port} 占用进程；不自动杀进程、不重试`,
    });
  }
  if (v.kind !== 'ok') {
    const running = isProcessRunning ? await isProcessRunning() : defaultIsRunning(execFileImpl)();
    if (running === true) {
      return fail('CDP_UNAVAILABLE', {
        reason: 'running_without_debug_port',
        message: `WorkBuddy 已在运行，但没有 ${port} 调试口`,
        ms: now() - started,
        next: '按 V1 固化参数重启 WB（需用户批准）；适配器不杀进程、不重启',
      });
    }
    if (running === null) {
      return fail('CDP_UNAVAILABLE', {
        reason: 'process_check_failed',
        message: '无法确认 WorkBuddy 是否在运行',
        ms: now() - started,
        next: '先人工确认 WB 进程状态；适配器不盲启动、不重试',
      });
    }
    if (!autoStart) {
      return fail('CDP_UNAVAILABLE', {
        reason: 'not_running',
        message: 'WorkBuddy 未运行，且本次未允许自动启动',
        ms: now() - started,
        next: '按 V1 固化参数启动 WB，或用其它通道',
      });
    }
    try {
      const child = spawnImpl(exe, args, { detached: true, stdio: 'ignore', windowsHide: false });
      // 启动失败是异步 error 事件；必须接住，不能让它冒成未捕获异常。
      if (child && typeof child.on === 'function') child.on('error', () => {});
      if (child && typeof child.unref === 'function') child.unref();
    } catch (e) {
      return fail('CDP_UNAVAILABLE', {
        reason: 'start_failed',
        message: `启动 WorkBuddy 失败：${String((e && e.message) || e).slice(0, 160)}`,
        ms: now() - started,
        next: '检查 exe 路径与 9223 是否被占用；不重试',
      });
    }
    v = await waitVersion({ fetchImpl, host, port, timeoutMs, startupTimeoutMs, pollIntervalMs, sleep, now });
    if (v.kind === 'occupied') {
      return fail('PORT_OCCUPIED', {
        reason: 'non_cdp_on_port',
        message: `启动后 9223 被非 CDP 服务占用（${v.message}）`,
        httpStatus: v.httpStatus,
        ms: now() - started,
        next: '先排查 9223 占用进程；不自动杀进程、不重试',
      });
    }
    if (v.kind !== 'ok') {
      return fail('CDP_UNAVAILABLE', {
        reason: 'start_timeout',
        message: `已启动 WB，但 ${startupTimeoutMs} ms 内 9223 未就绪`,
        ms: now() - started,
        next: '确认 WB 是否带 --remote-debugging-port=9223 启动；不重试',
      });
    }
  }

  const pp = await readPages({ fetchImpl, host, port, timeoutMs, now });
  if (pp.kind !== 'ok') {
    return fail('CDP_UNAVAILABLE', {
      reason: 'pages_unreadable',
      message: pp.message || '页面列表不可读',
      ms: now() - started,
      next: '检查 CDP 调试口；不重试',
    });
  }
  const match = matchPages(pp.pages);
  if (match.ok !== true) return { ...match, ms: now() - started };

  const page = match.page;
  let wsUrl;
  try { wsUrl = new URL(String(page.webSocketDebuggerUrl)); } catch {
    return fail('CDP_UNAVAILABLE', { reason: 'bad_ws_url', message: '页面的 webSocketDebuggerUrl 不合法', ms: now() - started, next: '重启 WB 调试口（需用户批准）' });
  }
  if (wsUrl.protocol !== 'ws:' || !isLoopback(wsUrl.hostname) || Number(wsUrl.port) !== Number(port)) {
    return fail('BLOCKED', {
      reason: 'ws_not_loopback',
      message: `拒绝连接非本机调试 WebSocket：${wsUrl.host}`,
      ms: now() - started,
      next: '只允许 127.0.0.1:9223；不向局域网转发',
    });
  }

  let ws;
  try {
    ws = await openSocket(wsImpl, wsUrl.toString(), { timeoutMs: commandTimeoutMs, now });
  } catch (e) {
    return fail(e && e.code === 'TIMEOUT' ? 'TIMEOUT' : 'CDP_UNAVAILABLE', {
      reason: e && e.code === 'TIMEOUT' ? 'ws_open_timeout' : 'ws_open_failed',
      message: String((e && e.message) || e).slice(0, 200),
      ms: now() - started,
      next: '确认调试口稳定；不自动重试',
    });
  }

  const session = cdpSession(ws, { commandTimeoutMs });
  const pageInfo = pageMeta(page);
  let conversationInfo = null;
  try {
    if (targetConversation) {
      // 定向会话：点击唯一命中项 → 等可见 contenteditable → 之后的 insertText/Enter 与老路径一致。
      const pick = await pickConversation(session, targetConversation, { conversationTimeoutMs, pollIntervalMs, sleep, now });
      if (pick.error) {
        return fail(pick.error && pick.error.code === 'TIMEOUT' ? 'TIMEOUT' : 'SEND_FAILED', {
          reason: 'conversation_select_failed', message: String((pick.error && pick.error.message) || pick.error).slice(0, 200),
          ms: now() - started, next: '看 WB 界面是否可操作；本条未提交，不自动重试', extra: { page: pageInfo },
        });
      }
      if (pick.ambiguous) {
        return fail('CONVERSATION_AMBIGUOUS', {
          reason: `${pick.ambiguous.match || 'title'}_matches_${pick.ambiguous.count || 'multiple'}`,
          message: pick.ambiguous.match === 'exact'
            ? `标题精确命中 ${pick.ambiguous.count} 个会话，拒绝自动挑选`
            : `没有精确命中，前缀命中 ${pick.ambiguous.count} 个会话，拒绝自动挑选`,
          ms: now() - started,
          next: '把标题写得更精确（或换唯一前缀）后重试；本条未提交，不自动重试',
          extra: { page: pageInfo },
        });
      }
      if (pick.notClickable) {
        return fail('CONVERSATION_NOT_CLICKABLE', {
          reason: 'conversation_click_failed',
          message: `命中目标会话但点击失败：${(pick.notClickable && pick.notClickable.message) || '未知原因'}`,
          ms: now() - started, next: '确认侧栏会话可操作；本条未提交，不自动重试', extra: { page: pageInfo },
        });
      }
      if (!pick.ok) {
        return fail('CONVERSATION_NOT_FOUND', {
          reason: 'conversation_not_found',
          message: `侧栏没有标题匹配的会话（等待 ${conversationTimeoutMs} ms）`,
          ms: now() - started,
          next: '确认该会话在 WB 侧栏存在、标题按精确或前缀匹配；不猜、不新建、不自动重试',
          extra: { page: pageInfo },
        });
      }
      conversationInfo = { requested: targetConversation, match: pick.match };
      await sleep(postClickDelayMs);

      let count;
      try { count = await waitVisibleInput(session, { conversationTimeoutMs, pollIntervalMs, sleep, now }); } catch (e) {
        return fail(e && e.code === 'TIMEOUT' ? 'TIMEOUT' : 'SEND_FAILED', {
          reason: 'focus_input_failed', message: String((e && e.message) || e).slice(0, 200),
          ms: now() - started, next: '看 WB 界面是否可操作；本条未提交，不自动重试',
          extra: { page: pageInfo, conversation: conversationInfo },
        });
      }
      if (!Number(count)) {
        return fail('NO_INPUT', {
          reason: 'no_contenteditable', message: '切换到目标会话后没有可见的 contenteditable 输入框',
          ms: now() - started, next: '确认 WB 版本/界面；本条未提交，不自动重试',
          extra: { page: pageInfo, conversation: conversationInfo },
        });
      }
    } else {
      let clicked;
      try { clicked = await evalJs(session, NEW_TASK_SCRIPT); } catch (e) {
        return fail(e && e.code === 'TIMEOUT' ? 'TIMEOUT' : 'SEND_FAILED', {
          reason: 'new_task_failed', message: String((e && e.message) || e).slice(0, 200),
          ms: now() - started, next: '看 WB 界面是否可操作；本条未提交，不自动重试', extra: { page: pageInfo },
        });
      }
      if (clicked !== true) {
        return fail('SEND_FAILED', {
          reason: 'new_task_not_found', message: '找不到“新建任务”入口',
          ms: now() - started, next: '确认 WB 版本/界面；本条未提交，不自动重试', extra: { page: pageInfo },
        });
      }
      await sleep(postClickDelayMs);

      let count;
      try { count = await evalJs(session, FOCUS_INPUT_SCRIPT); } catch (e) {
        return fail(e && e.code === 'TIMEOUT' ? 'TIMEOUT' : 'SEND_FAILED', {
          reason: 'focus_input_failed', message: String((e && e.message) || e).slice(0, 200),
          ms: now() - started, next: '看 WB 界面是否可操作；本条未提交，不自动重试', extra: { page: pageInfo },
        });
      }
      if (!Number(count)) {
        return fail('NO_INPUT', {
          reason: 'no_contenteditable', message: '新建任务后没有可见的 contenteditable 输入框',
          ms: now() - started, next: '确认 WB 版本/界面；本条未提交，不自动重试', extra: { page: pageInfo },
        });
      }
    }

    try {
      await session.send('Input.insertText', { text: String(text) });
    } catch (e) {
      return fail(e && e.code === 'TIMEOUT' ? 'TIMEOUT' : 'SEND_FAILED', {
        reason: 'insert_text_failed', message: String((e && e.message) || e).slice(0, 200),
        ms: now() - started, next: '文本未注入；不自动重试',
        extra: { page: pageInfo, ...(conversationInfo ? { conversation: conversationInfo } : {}) },
      });
    }

    try {
      await session.send('Input.dispatchKeyEvent', {
        type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
      });
      await session.send('Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
      });
    } catch (e) {
      return fail(e && e.code === 'TIMEOUT' ? 'TIMEOUT' : 'SEND_FAILED', {
        reason: 'enter_failed', message: String((e && e.message) || e).slice(0, 200),
        ms: now() - started, next: '文本可能已在输入框但未发送：先核对，不自动重试',
        extra: { page: pageInfo, submitted: false, ...(conversationInfo ? { conversation: conversationInfo } : {}) },
      });
    }

    // Enter 之后：文本已提交。默认不等完成；等超时按 unknown，禁止再投。
    if (!waitForCompletion) {
      return {
        ok: true, via: VIA, code: 'OK', deliveryState: 'confirmed',
        delivered: false, submitted: true, completed: false, waited: false,
        page: pageInfo, ms: now() - started,
        ...(conversationInfo ? { conversation: conversationInfo } : {}),
        note: targetConversation
          ? '已切换到目标会话并提交正文；未等待完成，delivered=false'
          : '已提交到 WB 任务输入框并回车；未等待完成，delivered=false',
      };
    }

    const w = await waitCompletion(session, { completionTimeoutMs, pollIntervalMs, sleep, now });
    if (w.kind === 'done') {
      return {
        ok: true, via: VIA, code: 'OK', deliveryState: 'confirmed',
        delivered: true, submitted: true, completed: true, waited: true,
        page: pageInfo, ms: now() - started,
        ...(conversationInfo ? { conversation: conversationInfo } : {}),
        note: 'DOM 出现“已完成”',
      };
    }
    if (w.kind === 'lost') {
      return fail('PAGE_LOST', {
        reason: 'page_lost_after_submit',
        message: `提交后页面/CDP 失联：${String((w.error && w.error.message) || w.error).slice(0, 160)}`,
        deliveryState: 'unknown', submitted: true, ms: now() - started,
        next: '任务已提交但结果未知：先核对 WB 会话，不要自动重投',
        extra: { page: pageInfo, completed: false, ...(conversationInfo ? { conversation: conversationInfo } : {}) },
      });
    }
    return fail('TIMEOUT', {
      reason: 'completion_timeout',
      message: `提交后 ${completionTimeoutMs} ms 未见“已完成”`,
      deliveryState: 'unknown', submitted: true, ms: now() - started,
      next: '任务已提交但未看到完成标记：先核对，不要自动重投',
      extra: { page: pageInfo, completed: false, ...(conversationInfo ? { conversation: conversationInfo } : {}) },
    });
  } finally {
    session.close();
  }
}

export default {
  VIA,
  CDP_HOST,
  CDP_PORT,
  WORKBUDDY_EXE,
  CDP_ARGS,
  isWorkbuddyPage,
  sanitizePageUrl,
  pageMeta,
  probeCdp,
  sendViaCdp,
};