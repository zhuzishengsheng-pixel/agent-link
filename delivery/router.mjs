import { send as bridgeSend, loadConfig as loadBridgeConfig } from '../adapters/qoder-bridge.mjs';
import { postMessage, DEFAULT_ROOM } from '../adapters/room.mjs';
import { sendViaGateway } from '../adapters/wb-gateway.mjs';
import { sendViaCli } from '../adapters/wb-cli.mjs';
import { sendViaCdp } from '../adapters/wb-cdp.mjs';
import { localAssistantSend } from '../adapters/wb-official.mjs';
import { deliver as mailboxDeliver } from './mailbox.mjs';
import { planTransport, adapterOf } from '#protocol/harness-router.mjs';
import { spawn } from 'node:child_process';

function normalizeGw(r) {
  if (r.ok) return r;
  return { ...r, delivered: false, deliveryState: r.deliveryState || 'not_sent', error: { code: r.code || 'BLOCKED', message: r.message || 'wb-gateway failed', next: r.next || null } };
}

// 官方通道 2xx 只代表平台受理：三态里记 confirmed（对端已接受），但 delivered 恒为 false，
// note 必须写明“已受理≠送达”，否则调用方会把受理当成送达。
const OFFICIAL_ACCEPTED_NOTE = '已受理≠送达：history 回读该 messageId 或对方回执才算送达';

function normalizeOfficial(r) {
  if (!r || !r.ok) return r;
  if (r.deliveryState !== 'queued' && r.queued !== true) return r;
  return {
    ...r,
    deliveryState: 'confirmed',
    delivered: false,
    queued: true,
    note: OFFICIAL_ACCEPTED_NOTE,
  };
}

// 送达三态：confirmed=对端已接受；not_sent=请求确定没出去（可安全换通道）；unknown=已发出但结果未知（禁止再投）。
// 适配器按阶段判定并直接给 deliveryState 时以它为准；其余（如桥适配器）按错误码/报错文本保守归类。
const POST_SEND_HINT = /socket hang up|ECONNRESET|EPIPE|premature close|other side closed|aborted|timeout|timed out/i;

export function deliveryStateOf(r) {
  if (!r) return 'not_sent';
  if (r.deliveryState) return r.deliveryState;
  if (r.ok || r.delivered) return 'confirmed';
  const err = r.error || null;
  const code = r.code || (err && err.code) || '';
  const msg = `${(err && err.message) || r.message || ''} ${code}`;
  if (r.stage === 'reply_sent' || code === 'TIMEOUT' || POST_SEND_HINT.test(msg)) return 'unknown';
  return 'not_sent';
}

function safeBridgeConfig() {
  try { return loadBridgeConfig(); } catch { return null; }
}

export function clipUtf8(s, maxBytes) {
  const buf = Buffer.from(String(s ?? ''), 'utf8');
  if (buf.length <= maxBytes) return buf.toString('utf8');
  let end = maxBytes - 3;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return `${buf.subarray(0, end).toString('utf8')}…`;
}

// WorkBuddy 是单活跃会话、无多会话路由：协调消息统一带 [COORD] 前缀，让它在当前会话识别为协调事务、不并入任务主线。
// 幂等：已带 [COORD] 或 【协调】 的不重复加。物理隔离当前不可行（网关不按 sessionId 路由），故用前缀标记替代。
export function ensureCoord(text) {
  const s = String(text ?? '');
  return /^(\[COORD\]|【协调】)/.test(s) ? s : `[COORD] ${s}`;
}

/**
 * 投递失败时写房间并**亮红**：delivered 恒为 false，next 里带房间号。
 * 房间是账本，不是送达证明——这一点必须体现在返回结构里，而不是只写在文档里。
 */
const KNOWN_OPTS = new Set([
  'config', 'fallback', 'sender', 'room', 'roomUrl', 'fetchImpl', 'timeoutMs', 'resume', 'useCli', 'coord', 'exec', 'env', 'cdp',
  'instance', 'probe', 'probeTimeoutMs', 'probeTtlMs', 'forceProbe', 'cli', 'cliExec', 'msgId', 'scope', 'meta',
  'conversation', 'onlyTransport',
]);
const cliInFlight = new Set();

function harnessMeta(plan) {
  if (!plan) return null;
  return {
    id: plan.manifest && plan.manifest.id || null,
    transport: plan.transport && plan.transport.id || null,
    type: plan.transport && plan.transport.type || null,
    probeStatus: plan.probeResult && plan.probeResult.status || null,
    probeSkipped: Boolean(plan.probeSkipped),
    cachedProbe: Boolean(plan.cachedProbe),
  };
}

async function dispatchTransport(plan, name, { text, sessionId, mode, requestId }, opts) {
  const adapter = adapterOf(plan.transport);
  if (!adapter) {
    return { ok: false, delivered: false, deliveryState: 'not_sent', via: null, mode: null, receipt: null, error: { code: 'NO_ADAPTER', message: `transport ${plan.transport.id} 没有绑定 adapter`, next: '在 manifest transport.metadata.adapter 里指定边缘适配器' } };
  }
  // 定向会话必须由「能按 sessionId 精确投递」的 adapter 支持：wb-cdp 与 qoder-bridge。
  // 落到网关/信箱/房间（无法保证目标会话）一律 fail-closed，否则消息会被吞掉。
  const DIRECTED_ADAPTERS = new Set(['wb-cdp', 'qoder-bridge']);
  if (opts.conversation != null && !DIRECTED_ADAPTERS.has(adapter)) {
    return {
      ok: false, delivered: false, deliveryState: 'not_sent', via: null, mode: null, receipt: null,
      error: {
        code: 'BLOCKED',
        reason: 'conversation_requires_directed_transport',
        message: `定向会话只支持能按 sessionId 投递的通道（${[...DIRECTED_ADAPTERS].join(' / ')}），当前 ${plan.transport.id}/${adapter} 不支持`,
        next: '去掉 conversation 改用普通投递，或给该实例配置支持定向的 transport',
      },
    };
  }
  if (adapter === 'qoder-bridge') {
    return bridgeSend(name, { text, sessionId, mode, requestId }, { config: opts.config, fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs });
  }
  if (adapter === 'wb-gateway') {
    const coordinate = plan.transport.metadata && plan.transport.metadata.coordinate === true;
    const body = coordinate && opts.coord !== false ? ensureCoord(text) : text;
    return normalizeGw(await sendViaGateway(body, {
      sessionId, requestId, timeoutMs: opts.timeoutMs || 120000, fetchImpl: opts.fetchImpl, exec: opts.exec,
    }));
  }
  if (adapter === 'wb-cli') {
    if (cliInFlight.has(name)) {
      return { ok: false, delivered: false, deliveryState: 'not_sent', via: null, mode: null, receipt: null, code: 'CLI_BUSY', reason: 'busy', retryable: true, message: `WorkBuddy CLI 已有一次在跑：${name}`, next: '等这一轮结束；不要并发消费额度' };
    }
    const meta = plan.transport.metadata || {};
    const resume = opts.resume || (sessionId && meta.resumeSession === true ? sessionId : undefined);
    const sid = meta.resumeSession === true ? undefined : sessionId;
    const continueRecent = meta.continueRecent === true && !resume && !sid;
    cliInFlight.add(name);
    try {
      return await sendViaCli(text, {
        resume, sessionId: sid, continueRecent, timeoutMs: opts.timeoutMs || 120000, cli: opts.cli,
      }, opts.cliExec ? { exec: opts.cliExec } : {});
    } finally {
      cliInFlight.delete(name);
    }
  }
  if (adapter === 'wb-cdp') {
    // CDP 依赖（fetch/ws/spawn/进程探测）全部经 opts.cdp 注入，便于 mock；超时沿用顶层 timeoutMs。
    return sendViaCdp(text, {
      // 不指定端口时按候选探测（9222 产品口优先）；opts.cdp.port 显式给出时仍然优先。
      port: null,
      ...(opts.cdp || {}),
      ...(opts.conversation != null ? { conversation: opts.conversation } : {}),
      ...(opts.timeoutMs && !(opts.cdp && opts.cdp.timeoutMs) ? { timeoutMs: opts.timeoutMs } : {}),
    });
  }
  if (adapter === 'wb-official') {
    // 只有 Local Assistant 参与投递；官方 CLI transport 保持 declared-only，不在此接活。
    const meta = plan.transport.metadata || {};
    if (meta.transport !== 'localassistant') {
      return { ok: false, delivered: false, deliveryState: 'not_sent', via: null, mode: null, receipt: null, error: { code: 'NOT_ROUTED', message: `wb-official/${meta.transport || 'unknown'} 未接入 sendWithFallback`, next: '只有 official-localassistant 参与路由；CLI 保持 declared-only' } };
    }
    return normalizeOfficial(await localAssistantSend(text, {
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    }));
  }
  if (adapter === 'mailbox') {
    return mailboxDeliver({
      from: opts.sender || 'win-sec', to: name, text,
      scope: opts.scope || 'agent', msgId: opts.msgId || requestId || null, meta: opts.meta || null,
    });
  }
  if (adapter === 'room') {
    return postMessage({
      text, sender: opts.sender || 'win-sec', room: opts.room || DEFAULT_ROOM,
      url: opts.roomUrl, fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs,
    });
  }
  return { ok: false, delivered: false, deliveryState: 'not_sent', via: null, mode: null, receipt: null, error: { code: 'UNKNOWN_ADAPTER', message: `未知 adapter：${adapter}`, next: '检查 transport.metadata.adapter' } };
}

function planForCandidate(plan, candidate) {
  return {
    ...plan,
    transport: candidate.transport,
    probeResult: candidate.probeResult || null,
    candidates: undefined,
  };
}

function resultError(result) {
  if (!result || result.ok) return null;
  if (result.error) return result.error;
  if (result.code) return { code: result.code, message: result.message || null, next: result.next || null };
  return null;
}

function mailboxTransportOf(plan) {
  return (plan && plan.manifest && plan.manifest.transports || [])
    .find((t) => t.capabilities.includes('deliver') && t.metadata && t.metadata.adapter === 'mailbox' && t.metadata.autoQueue === true) || null;
}

async function tryCandidates(plan, name, payload, opts) {
  const list = Array.isArray(plan && plan.candidates) && plan.candidates.length
    ? plan.candidates
    : (plan && plan.transport
      ? [{ transport: plan.transport, probeResult: plan.probeResult || null, status: plan.probeResult ? plan.probeResult.status : 'unknown', blocked: plan.ok === false, ok: plan.ok !== false }]
      : []);
  const attempts = [];
  let last = null;
  for (const c of list) {
    if (c.blocked) {
      attempts.push({ transport: c.transport.id, adapter: adapterOf(c.transport), status: c.status || 'blocked', deliveryState: 'not_sent', ok: false, skipped: true, error: c.probeResult && c.probeResult.error || null });
      continue;
    }
    const cp = planForCandidate(plan, c);
    const r = await dispatchTransport(cp, name, payload, opts);
    const error = resultError(r);
    const ds = deliveryStateOf(r);
    attempts.push({ transport: c.transport.id, adapter: adapterOf(c.transport), status: c.status || null, deliveryState: ds, ok: Boolean(r.ok), delivered: Boolean(r.delivered), queued: Boolean(r.queued), code: error ? error.code : null, message: error ? error.message : null, error });
    last = { ...r, ...(error ? { error } : {}), deliveryState: ds, reason: r.reason || (error ? error.code : null), harness: harnessMeta(cp), attempts };
    if (r.ok) return last;
    // 结果未知：对端可能已收到，停候选，不做跨通道重投。
    if (ds === 'unknown') return { ...last, stopped: 'unknown_result' };
  }
  if (!last) {
    last = {
      ok: false, delivered: false, deliveryState: 'not_sent', via: null, mode: null, receipt: null,
      error: (plan && plan.error) || { code: 'NO_TRANSPORT', message: '没有可用的推送 transport' },
      harness: plan ? harnessMeta(plan) : null,
      attempts,
    };
  } else {
    last = { ...last, attempts };
  }
  return last;
}

async function tryMailboxQueue(plan, name, payload, opts, attempts) {
  const transport = mailboxTransportOf(plan);
  if (!transport) return null;
  const candidate = { transport, probeResult: null, status: 'fallback', blocked: false, ok: true };
  const cp = planForCandidate(plan, candidate);
  // 易变诊断（本次失败码/attempts）只留在返回结果里，不进消息身份 meta——否则同一逻辑消息每次重试语义判等都会翻。
  const meta = {
    ...(opts.meta || {}),
    queued: true,
    sessionId: payload.sessionId || null,
    mode: payload.mode || null,
    requestId: payload.requestId || null,
  };
  const msgId = payload.requestId || opts.msgId || null;
  const r = await dispatchTransport(cp, name, { text: payload.text, requestId: msgId }, { ...opts, msgId, meta });
  const error = resultError(r);
  attempts.push({ transport: transport.id, adapter: 'mailbox', status: 'fallback', deliveryState: deliveryStateOf(r), ok: Boolean(r.ok), delivered: Boolean(r.delivered), queued: Boolean(r.ok), duplicate: Boolean(r.duplicate), code: error ? error.code : null, error });
  if (!r.ok) return { ok: false, error: error || { code: 'QUEUE_FAILED', message: '入队失败', next: null } };
  return {
    ...r,
    ok: true,
    delivered: false,
    queued: !r.duplicate,
    duplicate: Boolean(r.duplicate),
    status: r.duplicate ? 'already_queued' : 'queued',
    queueFailure: payload.reason || null,
    msgId,
    harness: harnessMeta(cp),
    attempts,
  };
}

export async function sendWithFallback(name, { text, sessionId, mode = 'queue', requestId } = {}, opts = {}) {
  const unknown = Object.keys(opts).filter((k) => !KNOWN_OPTS.has(k));
  if (unknown.length) {
    return { ok: false, delivered: false, via: null, mode: null, receipt: null, error: { code: 'BLOCKED', message: `unknown option: ${unknown.join(',')}`, next: `可用参数：${[...KNOWN_OPTS].join(' / ')}` } };
  }
  const { config, fallback = true, sender = 'win-sec', room = DEFAULT_ROOM, roomUrl, fetchImpl, timeoutMs } = opts;
  // 定向会话（conversation）：默认把候选钉在 cdp，热网关不能截走这条定向消息；
  // 定向失败一律 fail-closed——不排队进信箱、不写房间、不换别的通道。
  const onlyTransport = opts.onlyTransport == null || opts.onlyTransport === ''
    ? (opts.conversation != null ? ['cdp', 'bridge'] : null)
    : opts.onlyTransport;
  const effectiveFallback = opts.conversation != null ? false : fallback;
  // 一条逻辑消息只认一个稳定 ID：显式 msgId 与 requestId 同时给且不一致，直接拒，别让调用方以为在重试同一条。
  if (opts.msgId && requestId && String(opts.msgId) !== String(requestId)) {
    return {
      ok: false, delivered: false, deliveryState: 'not_sent', via: null, mode: null, receipt: null, queued: false,
      error: {
        code: 'MSGID_CONFLICT',
        message: `msgId(${opts.msgId}) 与 requestId(${requestId}) 不一致`,
        next: '同一条逻辑消息只用一个稳定 ID；换内容请换 ID，重试请复用原 ID',
      },
    };
  }

  let plan = null;
  let primary;
  try {
    plan = await planTransport({
      name,
      instance: opts.instance || null,
      config: config || safeBridgeConfig(),
      onlyTransport,
      forceProbe: opts.forceProbe === true,
      probe: opts.probe !== false,
      probeTtlMs: opts.probeTtlMs,
      probeTimeoutMs: opts.probeTimeoutMs,
      fetchImpl,
    });
    primary = await tryCandidates(plan, name, { text, sessionId, mode, requestId }, opts);
  } catch (e) {
    primary = {
      ok: false, delivered: false, deliveryState: 'not_sent', via: null, mode: null, receipt: null,
      error: { code: 'ROUTER_FAILED', message: String((e && e.message) || e).slice(0, 300), next: '看 router/probe 日志；动作未送达' },
      harness: plan ? harnessMeta(plan) : null,
    };
  }
  if (primary.ok || !effectiveFallback) return primary;

  const primaryError = primary.error || { code: 'UNKNOWN', message: 'delivery failed', next: null };
  // 结果未知：既不排队也不写房间（那等于造一条对端可能已收到的待执行消息），只回诊断。
  if ((primary.deliveryState || deliveryStateOf(primary)) === 'unknown') {
    return {
      ...primary,
      deliveryState: 'unknown',
      status: 'result_unknown',
      delivered: false,
      queued: false,
      error: {
        ...primaryError,
        next: '结果未知：本次不自动重投、不排队、不写房间。请核对目标端是否已收到；确认没收到后用新的 msgId 重发。',
      },
    };
  }
  const queued = await tryMailboxQueue(plan, name, { text, sessionId, mode, requestId, reason: primaryError.code }, opts, primary.attempts || []);
  if (queued && queued.ok) return queued;
  const queueError = queued ? queued.error : null;
  // 信箱按语义判等拒了同一个 ID：这是调用方复用了 ID，不是通道故障，别再往房间抄一遍正文造第二条待执行消息。
  if (queueError && queueError.code === 'MSGID_CONFLICT') {
    return {
      ...primary,
      delivered: false,
      queued: false,
      deliveryState: 'not_sent',
      status: 'rejected',
      error: queueError,
      queueError,
    };
  }

  const body = clipUtf8(
    `[BLOCK] task=link from=${sender} to=${name} | code=${primaryError.code} | ${clipUtf8(primaryError.message, 300)} | 原正文: ${clipUtf8(text, 400)} | ${new Date().toISOString()}`,
    1000,
  );
  const posted = await postMessage({ text: body, sender, room, url: roomUrl, fetchImpl, timeoutMs });
  return {
    ...primary,
    delivered: false,
    queued: false,
    deliveryState: primary.deliveryState || 'not_sent',
    status: 'room_only_fallback',
    queueError,
    fallback: {
      via: 'room',
      room,
      posted: posted.ok,
      messageId: posted.ok ? posted.id : null,
      error: posted.ok ? null : posted,
    },
    error: {
      ...primaryError,
      next: posted.ok
        ? `已写入房间 #${posted.id}；对端需自己读房（V1 语义），本次不算送达`
        : `房间也写不进去（${posted.code}）：${posted.next}`,
    },
  };
}

// ---------------------------------------------------------------- 通用 stream（G-ARCH-04）
// 只读订阅：transport 必须声明 stream 能力且可解析出 http(s) endpoint。
// 不猜产品、不启动进程、不写任何状态；超时/坏响应都给结构化错误。

function endpointUrlOf(transport, env = process.env) {
  const ep = transport && transport.endpoint;
  if (!ep || typeof ep !== 'object') return null;
  const httpOnly = (raw) => {
    try {
      const u = new URL(raw);
      return /^https?:$/.test(u.protocol) ? u.toString() : null;
    } catch { return null; }
  };
  if (typeof ep.url === 'string' && ep.url) return httpOnly(ep.url);
  const host = ep.host || '127.0.0.1';
  let port = ep.port;
  if ((port == null || port === '') && ep.portEnv) port = env[ep.portEnv];
  const p = Number(port);
  if (!Number.isInteger(p) || p <= 0 || p > 65535) return null;
  const pathPart = typeof ep.path === 'string' && ep.path
    ? (ep.path.startsWith('/') ? ep.path : `/${ep.path}`)
    : '/';
  return httpOnly(`http://${host}:${p}${pathPart}`);
}

/** 解析一个 transport 的 stream 入口；不探测、不连接。 */
export function streamEndpoint(transport, { env = process.env } = {}) {
  if (!transport || typeof transport !== 'object') {
    return { ok: false, error: { code: 'BAD_TRANSPORT', message: 'transport 必须是对象' } };
  }
  if (!Array.isArray(transport.capabilities) || !transport.capabilities.includes('stream')) {
    return { ok: false, error: { code: 'NO_STREAM_CAPABILITY', message: `transport ${transport.id || '?'} 未声明 stream 能力` } };
  }
  const url = endpointUrlOf(transport, env);
  if (!url) {
    return { ok: false, error: { code: 'NO_ENDPOINT', message: 'stream transport 缺少可解析的 http(s) endpoint', next: '在 manifest transport.endpoint 写 url 或 host+port(+path/portEnv)' } };
  }
  return { ok: true, url };
}

function parseSseBlock(block) {
  const out = { event: null, id: null, data: [] };
  for (const rawLine of String(block).split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue;
    const idx = rawLine.indexOf(':');
    const field = idx === -1 ? rawLine : rawLine.slice(0, idx);
    let value = idx === -1 ? '' : rawLine.slice(idx + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') out.event = value;
    else if (field === 'id') out.id = value;
    else if (field === 'data') out.data.push(value);
  }
  if (!out.data.length && !out.event) return null;
  return { event: out.event, id: out.id, data: out.data.join('\n') };
}

/**
 * 打开一个通用 SSE 订阅（有界）。
 * - 成功且收到事件：ok=true，events 数组，ended=end|max-events|timeout，truncated；
 * - 超时且零事件：ok=false，TIMEOUT；
 * - 非 200 / 非 SSE：ok=false，HTTP_STATUS / BAD_CONTENT_TYPE。
 * 调用方持有游标；本函数不持久化、不重投。
 */
export async function openTransportStream(transport, {
  fetchImpl = fetch, timeoutMs = 15000, maxEvents = 50, env = process.env, signal = null,
} = {}) {
  const ep = streamEndpoint(transport, { env });
  if (!ep.ok) return { ok: false, events: [], error: ep.error };
  const limit = Math.max(1, Number(maxEvents) || 50);
  const events = [];
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort('timeout'), Math.max(50, Number(timeoutMs) || 15000));
  let ended = null; let status = 0; let contentType = ''; let bytes = 0; let truncated = false;
  try {
    const res = await fetchImpl(ep.url, { method: 'GET', headers: { accept: 'text/event-stream' }, signal: controller.signal });
    status = res.status;
    contentType = (res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') : '') || '';
    if (status !== 200) {
      return { ok: false, url: ep.url, status, contentType, events, error: { code: 'HTTP_STATUS', status, message: `HTTP ${status}` } };
    }
    if (!/text\/event-stream/i.test(contentType)) {
      return { ok: false, url: ep.url, status, contentType, events, error: { code: 'BAD_CONTENT_TYPE', contentType, message: '不是 text/event-stream' } };
    }
    const reader = res.body && typeof res.body.getReader === 'function' ? res.body.getReader() : null;
    if (!reader) {
      return { ok: false, url: ep.url, status, contentType, events, error: { code: 'NO_BODY', message: '响应没有可读 body' } };
    }
    const decoder = new TextDecoder();
    let buf = '';
    try {
      while (events.length < limit) {
        const { value, done } = await reader.read();
        if (done) { ended = 'end'; break; }
        bytes += value && value.byteLength ? value.byteLength : 0;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const ev = parseSseBlock(block);
          if (!ev) continue;
          events.push(ev);
          if (events.length >= limit) { truncated = true; ended = 'max-events'; break; }
        }
        if (ended) break;
      }
      if (!ended) { truncated = true; ended = 'max-events'; }
    } finally {
      try { await reader.cancel(); } catch { /* 已结束 */ }
    }
    return { ok: true, url: ep.url, status, contentType, events, truncated, ended, bytes };
  } catch (e) {
    const aborted = controller.signal.aborted;
    const code = aborted ? 'TIMEOUT' : 'STREAM_FAILED';
    const message = String((e && e.message) || e).slice(0, 300);
    if (events.length) {
      return { ok: true, url: ep.url, status, contentType, events, truncated: true, ended: aborted ? 'timeout' : 'error', bytes, warning: { code, message } };
    }
    return { ok: false, url: ep.url, status, contentType, events, error: { code, message } };
  } finally {
    clearTimeout(timer);
    if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
  }
}

// ---------------------------------------------------------------- 通用 launch（G-ARCH-03）
// 只按 manifest 的 command 启动进程：shell:false、无正文搬运、无产品分支。
// 默认 detached（冷启动应用后立即返回）；detached:false 时等待退出码。

/** 解析 launch 规格；不启动任何进程。 */
export function launchSpec(transport, { env = process.env } = {}) {
  if (!transport || typeof transport !== 'object') {
    return { ok: false, error: { code: 'BAD_TRANSPORT', message: 'transport 必须是对象' } };
  }
  if (!Array.isArray(transport.capabilities) || !transport.capabilities.includes('launch')) {
    return { ok: false, error: { code: 'NO_LAUNCH_CAPABILITY', message: `transport ${transport.id || '?'} 未声明 launch 能力` } };
  }
  const cmd = transport.command;
  if (!cmd || typeof cmd !== 'object' || typeof cmd.bin !== 'string' || !cmd.bin) {
    return { ok: false, error: { code: 'NO_COMMAND', message: 'launch transport 缺少 command.bin', next: '在 manifest transport.command 写 bin/args/cwd/env/timeoutMs' } };
  }
  const args = cmd.args == null ? [] : cmd.args;
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) {
    return { ok: false, error: { code: 'BAD_ARGS', message: 'command.args 必须是字符串数组' } };
  }
  const extra = cmd.env && typeof cmd.env === 'object' ? cmd.env : {};
  return {
    ok: true,
    spec: {
      bin: cmd.bin,
      args,
      cwd: typeof cmd.cwd === 'string' && cmd.cwd ? cmd.cwd : undefined,
      env: { ...env, ...extra },
      timeoutMs: Number(cmd.timeoutMs) > 0 ? Number(cmd.timeoutMs) : 10000,
    },
  };
}

/**
 * 启动 manifest 声明的命令。
 * - detached=true（默认）：spawn 成功即 ok=true（pid），进程继续在后台；
 * - detached=false：等待退出，exit 0 → ok=true，非 0 → LAUNCH_EXIT_NONZERO；
 * - 启动失败/超时：LAUNCH_FAILED / LAUNCH_TIMEOUT。
 * 不读 stdout/stderr（stdio ignore）；调用方需要证据时自行另取。
 */
export async function launchTransport(transport, {
  env = process.env, detached = true, spawnImpl = spawn, timeoutMs = null,
} = {}) {
  const parsed = launchSpec(transport, { env });
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const spec = parsed.spec;
  const limit = Math.max(100, Number(timeoutMs ?? spec.timeoutMs) || 10000);
  return new Promise((resolve) => {
    let settled = false;
    let child = null;
    const done = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try { if (child) child.kill(); } catch { /* 已退出 */ }
      done({ ok: false, pid: child ? child.pid : null, error: { code: 'LAUNCH_TIMEOUT', message: `启动超时（${limit}ms）` } });
    }, limit);
    try {
      child = spawnImpl(spec.bin, spec.args, {
        cwd: spec.cwd, env: spec.env, detached, stdio: 'ignore', windowsHide: true, shell: false,
      });
    } catch (e) {
      done({ ok: false, error: { code: 'LAUNCH_FAILED', message: String((e && e.message) || e).slice(0, 300) } });
      return;
    }
    child.once('error', (e) => {
      done({ ok: false, pid: child.pid ?? null, error: { code: 'LAUNCH_FAILED', reason: (e && e.code) || null, message: String((e && e.message) || e).slice(0, 300) } });
    });
    child.once('spawn', () => {
      if (detached) {
        try { child.unref(); } catch { /* 已退出 */ }
        done({ ok: true, pid: child.pid, detached: true });
      }
    });
    child.once('exit', (code, signal) => {
      if (detached) return; // detached 已在 spawn 时结算
      if (code === 0) done({ ok: true, pid: child.pid, code, signal, detached: false });
      else done({ ok: false, pid: child.pid, code, signal, error: { code: 'LAUNCH_EXIT_NONZERO', message: `启动进程退出码 ${code}${signal ? ` (${signal})` : ''}` } });
    });
  });
}