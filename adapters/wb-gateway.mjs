import fs from 'node:fs';
import net from 'node:net';

let cached = null;

function listPipes() {
  try { return fs.readdirSync('\\\\.\\pipe\\'); } catch { return []; }
}

function readPipeBanner(pipeName, timeoutMs) {
  return new Promise((resolve) => {
    const sock = net.connect('\\\\.\\pipe\\' + pipeName);
    let buf = '';
    const timer = setTimeout(() => { sock.destroy(); resolve(buf); }, timeoutMs);
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      if (/Password\s+\S+/.test(buf) && /Endpoint\s+http/.test(buf)) {
        clearTimeout(timer);
        sock.destroy();
        resolve(buf);
      }
    });
    sock.on('error', () => { clearTimeout(timer); resolve(buf); });
    sock.on('close', () => { clearTimeout(timer); resolve(buf); });
  });
}

function parseBanner(text) {
  const portMatch = text.match(/Endpoint\s+http:\/\/[\d.]+:(\d+)/);
  const pwMatch = text.match(/Password\s+(\S+)/);
  if (!portMatch || !pwMatch) return null;
  return { host: '127.0.0.1', port: Number(portMatch[1]), password: pwMatch[1] };
}

export async function discoverGateway({ force = false, timeoutMs = 5000, _listPipes = listPipes, _readPipe = readPipeBanner } = {}) {
  if (cached && !force) return cached;
  const pipes = _listPipes().filter((p) => /workbuddy-.*-sidecar-data-/.test(p));
  if (!pipes.length) {
    cached = null;
    const e = new Error('未找到 WorkBuddy sidecar 数据管道（管道只在 WB 有活动会话时存在；wbipc endpoint 不是投递通道）');
    e.code = 'NO_CHANNEL';
    e.reason = 'pipe_missing';
    e.retryable = true;
    e.next = '确认 WorkBuddy 已启动且有活动会话（数据管道随会话存在）；没有活会话时走 CLI/信箱 fallback，不代表通道已坏';
    throw e;
  }
  for (const pipe of pipes) {
    const banner = await _readPipe(pipe, timeoutMs);
    const parsed = parseBanner(banner);
    if (parsed) { cached = parsed; return cached; }
  }
  cached = null;
  const e = new Error('sidecar 管道未返回有效的服务地址');
  e.code = 'NO_CHANNEL';
  e.reason = 'pipe_unusable';
  e.retryable = true;
  e.next = 'WorkBuddy 会话可能已关闭，重新打开一个会话';
  throw e;
}

export function _clearCache() { cached = null; }

function isConnError(e) {
  return /ECONNREFUSED|ENOTFOUND|ECONNRESET|fetch failed|socket hang up|EHOSTUNREACH/i.test(String((e && e.message) || e));
}

// 连接层被拒（端口没监听/域名解析不了）＝请求根本没出去，可以换通道重投；ECONNRESET/超时/半程断流属于结果未知。
const PRE_CONNECT = /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|EADDRNOTAVAIL|EAI_AGAIN/i;

function preConnectError(e) {
  const cause = (e && e.cause && `${e.cause.code || ''} ${e.cause.message || ''}`) || '';
  return PRE_CONNECT.test(`${(e && e.message) || ''} ${cause}`);
}

// POST 一旦发出，结果就可能已落在对端；只有请求确定没出去（未连上/被明确拒收）才允许换通道重投。
function stateOfError(e) {
  return e && e.stage === 'reply_sent' ? 'unknown' : 'not_sent';
}

function httpError(res, body) {
  const e = new Error(body ? `HTTP ${res.status}: ${String(body).slice(0, 200)}` : `HTTP ${res.status}`);
  e.code = 'BLOCKED';
  // 4xx 是网关明确拒收；5xx 可能已在对端生效，按未知处理。
  e.stage = res.status >= 500 ? 'reply_sent' : 'reply_pre';
  return e;
}

async function attempt(gw, text, { sessionId, timeoutMs, fetchImpl }) {
  const base = `http://${gw.host}:${gw.port}`;
  const headers = { Authorization: `Bearer ${gw.password}`, 'Content-Type': 'application/json' };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    let sid = sessionId;
    if (!sid) {
      const liveRes = await fetchImpl(`${base}/api/v1/sessions/live`, { headers, signal: ac.signal });
      if (liveRes.status === 401) { const e = new Error('口令不被接受'); e.code = 'AUTH_REQUIRED'; e.stage = 'live'; throw e; }
      const live = await liveRes.json();
      sid = live && live.data && live.data.sessionId;
      if (!sid) { const e = new Error('WorkBuddy 无活会话'); e.code = 'NO_CHANNEL'; e.stage = 'live'; e.next = '在 WorkBuddy 里打开一个会话'; throw e; }
    }
    // POST 起，任何没标阶段的失败都按"已发出、结果未知"处理；网关明确拒收（4xx）才标 reply_pre。
    try {
      const res = await fetchImpl(`${base}/api/v1/sessions/${sid}/reply`, {
        method: 'POST', headers, body: JSON.stringify({ text: String(text) }), signal: ac.signal,
      });
      if (res.status === 401) { const e = new Error('口令不被接受'); e.code = 'AUTH_REQUIRED'; e.stage = 'reply_pre'; throw e; }
      if (res.status === 409) { const e = new Error('目标会话不是当前活会话'); e.code = 'BLOCKED'; e.stage = 'reply_pre'; e.next = '去掉 sessionId 参数让适配器自动取活会话'; throw e; }
      if (res.status >= 400) throw httpError(res, await res.text().catch(() => ''));
      // 2xx 即网关已接受这条 reply；正文解析失败不改变送达判定。
      // 该口径是有意设计（交接包 §2.1 场景 A），等 WorkBuddy 服务端契约证据再裁；无契约前不得改成 unknown/not_sent。
      let body = null;
      try { body = await res.json(); } catch { body = null; }
      const reported = body && (body.delivered ?? (body.data && body.data.delivered));
      return { sessionId: sid, delivered: reported !== false, reportedNotDelivered: reported === false };
    } catch (e) {
      if (!e.stage) e.stage = preConnectError(e) ? 'reply_pre' : 'reply_sent';
      throw e;
    }
  } finally { clearTimeout(timer); ac.abort(); }
}

// 网关 HTTP 200 但正文明确 delivered:false（交接包 §2.1 场景 B）：本条没有送达证据。
// WorkBuddy 服务端幂等契约未证实，所以既不标 confirmed（明确未送达却算成功，自相矛盾），
// 也不标 not_sent（那等于断言网关没受理，无据）——保守按"已发出、结果未知"，禁止换通道重投。
function receiptOf(r, { requestId, started }) {
  const base = { via: 'wb-gateway', sessionId: r.sessionId, requestId: requestId || null, ms: Date.now() - started };
  if (!r.reportedNotDelivered) return { ...base, ok: true, delivered: true, deliveryState: 'confirmed' };
  return {
    ...base,
    ok: false,
    delivered: false,
    deliveryState: 'unknown',
    code: 'BLOCKED',
    reason: 'gateway_reported_not_delivered',
    stage: 'reply_sent',
    retryable: false,
    message: '网关返回 200 但 delivered:false：本条没有送达证据',
    next: '网关已回话但未确认送达：不要自动重投、不要换通道，请先核对 WorkBuddy 是否已收到；确认没收到后用新的 msgId 重发',
  };
}

export async function sendViaGateway(text, { sessionId, requestId, timeoutMs = 30000, fetchImpl = fetch, _gw, discover, exec } = {}) {
  if (!text || !String(text).trim()) return { ok: false, delivered: false, deliveryState: 'not_sent', code: 'BLOCKED', reason: 'bad_input', retryable: false, message: 'text required', next: '传一段正文' };
  const started = Date.now();
  const discoverFn = discover || (typeof exec === 'function' ? exec : null) || discoverGateway;
  const fail = (e, { retry = null } = {}) => ({
    ok: false,
    delivered: false,
    deliveryState: stateOfError(e),
    code: e.name === 'AbortError' ? 'TIMEOUT' : (e.code || (isConnError(e) ? 'NO_CHANNEL' : 'BLOCKED')),
    reason: e.reason || (e.name === 'AbortError' ? 'timeout' : isConnError(e) ? 'connection_lost' : 'blocked'),
    stage: e.stage || 'discover',
    retryable: stateOfError(e) === 'unknown' ? false : e.retryable !== false,
    requestId: requestId || null,
    message: e.name === 'AbortError' ? `超过 ${timeoutMs} ms 未返回` : String(e.message || e),
    next: stateOfError(e) === 'unknown'
      ? 'reply 已发出但结果未知：不要自动重投，请先核对 WorkBuddy 是否已收到（本条不会走其它通道）'
      : (e.next || null),
    ...(retry ? { retryAttempted: retry } : {}),
    ms: Date.now() - started,
  });
  let gw;
  try { gw = _gw || await discoverFn({}); }
  catch (e) { return fail(e); }

  try {
    const r = await attempt(gw, text, { sessionId, timeoutMs, fetchImpl });
    return receiptOf(r, { requestId, started });
  } catch (e) {
    // 只重投"确定没发出去"的连接/口令失败；reply 已发出后的失败绝不二次投递。
    if ((isConnError(e) || e.code === 'AUTH_REQUIRED') && stateOfError(e) === 'not_sent') {
      try {
        const fresh = await discoverFn({ force: true });
        const r = await attempt(fresh, text, { sessionId, timeoutMs, fetchImpl });
        return { ...receiptOf(r, { requestId, started }), rediscovered: true };
      } catch (e2) {
        return fail(e2, { retry: { firstCode: e.code || (isConnError(e) ? 'NO_CHANNEL' : 'BLOCKED') } });
      }
    }
    return fail(e);
  }
}
