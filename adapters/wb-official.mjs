// WorkBuddy 官方接入参考适配器：只用官方通道，不走反代、不抓包、不写凭据。
// A. Local Assistant（Open API）：env 只读 WORKBUDDY_ACCESS_TOKEN（可选 WORKBUDDY_BASE_URL，默认 https://www.workbuddy.cn）
//    GET  /openapi/v2/localassistant          status
//    POST /openapi/v2/localassistant/message  send，body {content, msg_type:'text'}
//    GET  /openapi/v2/localassistant/message  history，?message_id= 增量
// B. CodeBuddy CLI 无头模式：env 只读 CODEBUDDY_API_KEY（CODEBUDDY_INTERNET_ENVIRONMENT 由 CLI 从继承环境自行读取）
//    codebuddy -p <text> --output-format json -y [--resume <sessionId>]
// 凭据只从进程环境读取；返回值、错误、日志一律不回显 token。本适配器不调用 /login、不写凭据文件。
import { spawn } from 'node:child_process';

export const DEFAULT_BASE_URL = 'https://www.workbuddy.cn';
export const DEFAULT_CLI_BIN = 'codebuddy';
export const LOCAL_ASSISTANT_SCOPE = 'user.localassistant.invokable user.localassistant.readable';
export const STATUS_PATH = '/openapi/v2/localassistant';
export const MESSAGE_PATH = '/openapi/v2/localassistant/message';
export const VIA_LOCAL_ASSISTANT = 'wb-official-localassistant';
export const VIA_CLI = 'wb-official-cli';

// 连接层被拒 = 请求确定没出去（可重试）；其余网络中断对 POST 按结果未知处理。
const PRE_CONNECT = /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|EADDRNOTAVAIL|EAI_AGAIN/i;
const CLI_AUTH_PATTERN = /Authentication required|Please use \/login|not logged in|未登录/i;

function envValue(env, key) {
  const v = env && env[key];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function baseOf(env, baseUrl) {
  const raw = String(baseUrl || envValue(env, 'WORKBUDDY_BASE_URL') || DEFAULT_BASE_URL);
  return raw.replace(/\/+$/, '');
}

function fail(code, fields = {}) {
  const {
    reason = null, message = null, next = null, httpStatus = null,
    deliveryState = 'not_sent', ms = null, body = null, via = VIA_LOCAL_ASSISTANT,
  } = fields;
  return {
    ok: false,
    via,
    code,
    reason,
    message,
    next,
    httpStatus,
    deliveryState,
    ...(ms != null ? { ms } : {}),
    ...(body ? { bodySnippet: String(body).slice(0, 200) } : {}),
  };
}

async function readBody(res) {
  try { return await res.text(); } catch { return ''; }
}

// 用 race 兜底：即使注入的 fetch 不响应 abort，也必须在 timeoutMs 内返回 TIMEOUT。
function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const ac = new AbortController();
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const e = new Error(`timeout after ${timeoutMs}ms`);
      e.code = 'TIMEOUT';
      try { ac.abort(); } catch { /* ignore */ }
      reject(e);
    }, Math.max(1, Number(timeoutMs) || 15000));
  });
  return Promise.race([
    Promise.resolve().then(() => fetchImpl(url, { ...init, signal: ac.signal })),
    timeout,
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

function httpFail(status, bodyText, { method, ms }) {
  const body = bodyText ? String(bodyText).slice(0, 200) : null;
  const deliveryState = method === 'POST' ? (status >= 500 ? 'unknown' : 'not_sent') : 'not_sent';
  if (status === 401) {
    return fail('AUTH_REQUIRED', {
      reason: 'invalid_token',
      message: 'WORKBUDDY_ACCESS_TOKEN 不被接受（无效或已过期）',
      next: '重新走 OAuth 2.1 授权换新 token；token 只放环境变量，不进消息和日志',
      httpStatus: status, deliveryState, ms, body,
    });
  }
  if (status === 403) {
    return fail('FORBIDDEN', {
      reason: 'insufficient_scope',
      message: 'token 有效但 scope 不足',
      next: `确认授权包含 ${LOCAL_ASSISTANT_SCOPE}`,
      httpStatus: status, deliveryState, ms, body,
    });
  }
  if (status === 404) {
    return fail('NOT_FOUND', {
      reason: 'not_found',
      message: '接口或资源不存在',
      next: '检查 WORKBUDDY_BASE_URL 与接口路径；history 带 message_id 时确认该 id 存在',
      httpStatus: status, deliveryState, ms, body,
    });
  }
  return fail('HTTP_ERROR', {
    reason: 'http_status',
    message: `HTTP ${status}`,
    next: status >= 500
      ? '服务端错误：本条结果未知，先核对，不要自动重投'
      : '平台拒绝了这个请求：按返回体定位；本条确定没有送达',
    httpStatus: status, deliveryState, ms, body,
  });
}

async function callLocalAssistant({ method, path, body = null, opts = {} }) {
  const { fetchImpl = fetch, env = process.env, baseUrl, timeoutMs = 15000 } = opts;
  const token = envValue(env, 'WORKBUDDY_ACCESS_TOKEN');
  if (!token) {
    return fail('NO_TOKEN', {
      reason: 'token_missing',
      message: 'WORKBUDDY_ACCESS_TOKEN 未设置',
      next: '按 examples/workbuddy/local-assistant.md 申请授权并导出 token；适配器不代登录',
    });
  }
  const url = `${baseOf(env, baseUrl)}${path}`;
  const started = Date.now();
  const headers = { authorization: `Bearer ${token}`, accept: 'application/json' };
  const init = { method, headers };
  if (body != null) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetchWithTimeout(fetchImpl, url, init, timeoutMs);
  } catch (e) {
    const ms = Date.now() - started;
    if (e && e.code === 'TIMEOUT') {
      return fail('TIMEOUT', {
        reason: 'timeout',
        message: `超过 ${timeoutMs} ms 未返回`,
        deliveryState: method === 'POST' ? 'unknown' : 'not_sent',
        next: method === 'POST' ? '请求可能已到平台：先核对，不要自动重投' : '只读请求超时，可重试',
        ms,
      });
    }
    const msg = String((e && e.message) || e);
    const cause = String((e && e.cause && (e.cause.code || e.cause.message)) || '');
    const pre = PRE_CONNECT.test(`${msg} ${cause}`);
    return fail('NETWORK', {
      reason: 'fetch_failed',
      message: msg.slice(0, 200),
      deliveryState: method === 'POST' ? (pre ? 'not_sent' : 'unknown') : 'not_sent',
      next: method === 'POST' && !pre
        ? '连接中断：本条结果未知，先核对，不要自动重投'
        : '检查网络与 WORKBUDDY_BASE_URL 后重试',
      ms,
    });
  }
  const text = await readBody(res);
  const ms = Date.now() - started;
  if (res.status < 200 || res.status >= 300) return httpFail(res.status, text, { method, ms });
  let data = {};
  if (text && text.trim()) {
    try { data = JSON.parse(text); } catch {
      return fail('BAD_JSON', {
        reason: 'bad_json',
        message: '平台返回 2xx 但正文不是合法 JSON',
        httpStatus: res.status,
        deliveryState: method === 'POST' ? 'unknown' : 'not_sent',
        next: method === 'POST' ? '平台已回 2xx 但内容无法解析：先核对，不要自动重投' : '只读请求可重试',
        ms, body: text,
      });
    }
  }
  return { ok: true, via: VIA_LOCAL_ASSISTANT, code: 'OK', httpStatus: res.status, ms, data };
}

function pickMessageId(data) {
  if (!data || typeof data !== 'object') return null;
  if (data.message_id) return String(data.message_id);
  if (data.data && data.data.message_id) return String(data.data.message_id);
  if (data.id) return String(data.id);
  return null;
}

function extractMessages(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  for (const key of ['messages', 'items', 'list']) if (Array.isArray(data[key])) return data[key];
  if (data.data) {
    if (Array.isArray(data.data)) return data.data;
    for (const key of ['messages', 'items', 'list']) if (Array.isArray(data.data[key])) return data.data[key];
  }
  return [];
}

function extractNextCursor(data, messages) {
  if (data && typeof data === 'object') {
    const direct = data.next_message_id || data.last_message_id
      || (data.data && (data.data.next_message_id || data.data.last_message_id));
    if (direct) return String(direct);
  }
  const last = messages[messages.length - 1];
  if (last && typeof last === 'object') {
    const id = last.message_id || last.id;
    if (id) return String(id);
  }
  return null;
}

export async function localAssistantStatus(opts = {}) {
  return callLocalAssistant({ method: 'GET', path: STATUS_PATH, opts });
}

export async function localAssistantSend(text, opts = {}) {
  if (!text || !String(text).trim()) {
    return fail('BLOCKED', { reason: 'bad_input', message: 'text required', next: '传一段非空正文' });
  }
  const r = await callLocalAssistant({
    method: 'POST',
    path: MESSAGE_PATH,
    body: { content: String(text), msg_type: 'text' },
    opts,
  });
  if (!r.ok) return r;
  return {
    ...r,
    delivered: false,
    queued: true,
    deliveryState: 'queued',
    messageId: pickMessageId(r.data),
    next: '平台受理≠对方已处理：用 history 读回或等对方回执才算确认',
  };
}

export async function localAssistantHistory({ messageId = null, ...opts } = {}) {
  const query = messageId ? `?message_id=${encodeURIComponent(String(messageId))}` : '';
  const r = await callLocalAssistant({ method: 'GET', path: `${MESSAGE_PATH}${query}`, opts });
  if (!r.ok) return r;
  const messages = extractMessages(r.data);
  return { ...r, messages, nextMessageId: extractNextCursor(r.data, messages) };
}

function parseJsonOutput(stdout) {
  const s = String(stdout || '').trim();
  if (!s) return null;
  try {
    const v = JSON.parse(s);
    if (v && typeof v === 'object') return v;
  } catch { /* 继续按行找 */ }
  const lines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const v = JSON.parse(lines[i]);
      if (v && typeof v === 'object') return v;
    } catch { /* 继续 */ }
  }
  return null;
}

function normalizeCliResult(parsed) {
  if (!Array.isArray(parsed)) return parsed;
  for (let i = parsed.length - 1; i >= 0; i--) {
    const v = parsed[i];
    if (v && typeof v === 'object' && (v.type === 'result' || v.session_id || v.sessionId)) return v;
  }
  return parsed[parsed.length - 1] || null;
}

function pickReply(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  for (const key of ['result', 'text', 'response', 'content', 'reply']) {
    if (parsed[key] != null) return parsed[key];
  }
  return null;
}

export function officialCliSend(text, opts = {}) {
  return new Promise((resolve) => {
    const {
      spawnImpl = spawn, env = process.env, bin = DEFAULT_CLI_BIN,
      cliEntry = null, allowStoredAuth = false,
      resume = null, timeoutMs = 180000,
    } = opts;
    const started = Date.now();
    const finish = (payload) => resolve({ via: VIA_CLI, ms: Date.now() - started, sessionId: null, ...payload });

    if (!text || !String(text).trim()) {
      return finish({ ok: false, delivered: false, deliveryState: 'not_sent', code: 'BLOCKED', reason: 'bad_input', message: 'text required', next: '传一段非空正文' });
    }
    if (!envValue(env, 'CODEBUDDY_API_KEY') && !allowStoredAuth) {
      return finish({
        ok: false, delivered: false, deliveryState: 'not_sent', code: 'NO_TOKEN', reason: 'api_key_missing',
        message: 'CODEBUDDY_API_KEY 未设置',
        next: '在终端运行官方 CLI 登录一次，或设置 CODEBUDDY_API_KEY；适配器不代跑 /login，也不写凭据',
      });
    }
    const args = ['-p', String(text), '--output-format', 'json', '-y'];
    if (resume) args.push('--resume', String(resume));
    const spawnBin = cliEntry ? process.execPath : bin;
    const spawnArgs = cliEntry ? [cliEntry, ...args] : args;
    let child;
    try {
      child = spawnImpl(spawnBin, spawnArgs, { windowsHide: true, env });
    } catch (e) {
      return finish({
        ok: false, delivered: false, deliveryState: 'not_sent', code: 'NO_CHANNEL', reason: 'spawn_failed',
        message: `CLI 无法启动：${(e && (e.code || e.message)) || e}`,
        next: '确认官方 CLI 已安装且在 PATH（默认 codebuddy）',
      });
    }
    let out = '';
    let err = '';
    let settled = false;
    let timer = null;
    const done = (payload) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      finish(payload);
    };
    timer = setTimeout(() => {
      // 先判定再杀：杀进程可能同步触发 close，不能被误判成普通退出。
      done({
        ok: false, delivered: false, deliveryState: 'unknown', code: 'TIMEOUT', reason: 'killed_after_spawn',
        message: `CLI 超过 ${timeoutMs} ms 未返回`,
        next: 'CLI 可能已起轮：先核对 WorkBuddy 结果，不要自动重投',
      });
      try { child.kill(); } catch { /* ignore */ }
    }, Math.max(1, Number(timeoutMs) || 180000));
    if (child.stdout) child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    if (child.stderr) child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => {
      done({
        ok: false, delivered: false, deliveryState: 'not_sent', code: 'NO_CHANNEL', reason: 'spawn_failed',
        message: `CLI 无法启动：${(e && (e.code || e.message)) || e}`,
        next: '确认官方 CLI 已安装且在 PATH（默认 codebuddy）；Windows 的 .cmd shim 不能无 shell 直接执行',
      });
    });
    child.on('close', (code, signal) => {
      const combined = `${out}\n${err}`;
      const parsed = normalizeCliResult(parseJsonOutput(out));
      if (CLI_AUTH_PATTERN.test(combined) && (code !== 0 || !parsed)) {
        return done({
          ok: false, delivered: false, deliveryState: 'not_sent', code: 'AUTH_REQUIRED', reason: 'not_logged_in',
          message: 'CLI 未登录或凭据无效',
          next: '由用户自行在终端完成登录（适配器不代跑 /login），或设置有效 CODEBUDDY_API_KEY 后重试',
        });
      }
      if (code === 0) {
        if (!parsed) {
          return done({
            ok: true, delivered: true, deliveryState: 'confirmed', code: 'OK',
            reply: out.trim() || null, raw: null, sessionId: null, warning: 'non_json_output',
          });
        }
        if (parsed.is_error === true || parsed.subtype === 'error') {
          return done({
            ok: false, delivered: false, deliveryState: 'unknown', code: 'BLOCKED', reason: 'cli_reported_error',
            message: String(parsed.result ?? parsed.error ?? 'CLI 报告本轮失败').slice(0, 300),
            next: '提示词已进入 CLI 但本轮失败：结果未知，先核对，不要自动重投',
          });
        }
        return done({
          ok: true, delivered: true, deliveryState: 'confirmed', code: 'OK',
          reply: pickReply(parsed),
          sessionId: parsed.session_id || parsed.sessionId || null,
          raw: parsed,
        });
      }
      return done({
        ok: false, delivered: false, deliveryState: 'unknown', code: 'BLOCKED', reason: 'exit_nonzero',
        message: combined.trim().slice(0, 300) || `exit ${code}${signal ? ` (${signal})` : ''}`,
        next: '看 CLI 输出定位；本条结果未知，不会自动重投',
      });
    });
  });
}

export default {
  DEFAULT_BASE_URL,
  DEFAULT_CLI_BIN,
  LOCAL_ASSISTANT_SCOPE,
  localAssistantStatus,
  localAssistantSend,
  localAssistantHistory,
  officialCliSend,
};