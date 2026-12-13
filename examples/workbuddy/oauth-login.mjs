#!/usr/bin/env node
// WorkBuddy Open Platform OAuth 2.1（authorization code + PKCE）本地登录示例。
// 安全边界：token 只在进程内存持有；不写文件、不打印、不放进 URL；所有输出统一过 redact()。
// 回调服务器只绑 127.0.0.1；state 与 PKCE(S256) 双重校验；不自动打开浏览器。
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  localAssistantStatus, localAssistantSend, localAssistantHistory,
} from '../../adapters/wb-official.mjs';

export const DEFAULT_BASE_URL = 'https://www.workbuddy.cn';
export const AUTHORIZE_PATH = '/openapi/v2/authorize';
export const TOKEN_PATH = '/openapi/v2/token';
export const REQUIRED_SCOPES = ['user.localassistant.invokable', 'user.localassistant.readable'];
export const DEFAULT_SCOPE = REQUIRED_SCOPES.join(' ');
export const LOOPBACK_HOST = '127.0.0.1';
export const CALLBACK_TIMEOUT_MS = 300000;

const EXCHANGE_TIMEOUT_MS = 15000;

const PAGE_OK = '<!doctype html><meta charset="utf-8"><title>WorkBuddy 授权</title><p>授权码已收到，可以关闭此窗口，回到终端查看结果。</p>';
const PAGE_BAD = '<!doctype html><meta charset="utf-8"><title>WorkBuddy 授权</title><p>回调校验失败，请回到终端查看原因。</p>';
const PAGE_NOT_FOUND = '<!doctype html><meta charset="utf-8"><title>WorkBuddy 授权</title><p>不是回调路径。</p>';
const PAGE_METHOD = '<!doctype html><meta charset="utf-8"><title>WorkBuddy 授权</title><p>只接受 GET 回调。</p>';

export const USAGE = `用法：node examples/workbuddy/oauth-login.mjs [--send <文本>] [--history]

环境变量（必填）：WORKBUDDY_CLIENT_ID / WORKBUDDY_CLIENT_SECRET / WORKBUDDY_REDIRECT_URI
可选：WORKBUDDY_BASE_URL（默认 ${DEFAULT_BASE_URL}）
流程：打印授权 URL → 本地 127.0.0.1 回调 → PKCE 换 token（仅进程内存）→ localAssistantStatus
安全：不打印、不写盘 access_token / refresh_token / client_secret；不自动打开浏览器。`;

function envValue(env, key) {
  const v = env && env[key];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

export function baseOf(env = process.env) {
  return String(envValue(env, 'WORKBUDDY_BASE_URL') || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

export function readConfig(env = process.env) {
  const clientId = envValue(env, 'WORKBUDDY_CLIENT_ID');
  const clientSecret = envValue(env, 'WORKBUDDY_CLIENT_SECRET');
  const redirectUri = envValue(env, 'WORKBUDDY_REDIRECT_URI');
  const missing = [];
  if (!clientId) missing.push('WORKBUDDY_CLIENT_ID');
  if (!clientSecret) missing.push('WORKBUDDY_CLIENT_SECRET');
  if (!redirectUri) missing.push('WORKBUDDY_REDIRECT_URI');
  if (missing.length) return { ok: false, missing };
  return { ok: true, clientId, clientSecret, redirectUri, baseUrl: baseOf(env) };
}

export function credentialChecklist(missing) {
  return [
    `PENDING_CREDENTIALS：缺少 ${missing.join(', ')}（client_id / client_secret / redirect_uri 三项都必填）`,
    '申请清单（WorkBuddy 开放平台 → Hardware Access 应用）：',
    '  1. 登录 https://open.workbuddy.cn/ ，创建 Hardware Access 应用',
    '  2. 在应用里配置 OAuth callback URL，例如 http://127.0.0.1:8788/callback（必须与 WORKBUDDY_REDIRECT_URI 逐字节一致）',
    `  3. 授权列表勾选 scope：${DEFAULT_SCOPE}`,
    '  4. 取 client_id / client_secret，只在当前终端导出：',
    '       export WORKBUDDY_CLIENT_ID=...',
    '       export WORKBUDDY_CLIENT_SECRET=...',
    '       export WORKBUDDY_REDIRECT_URI=http://127.0.0.1:8788/callback',
    '本脚本不猜缺省值、不读取浏览器、不写任何文件。',
  ];
}

export function parseRedirectUri(raw) {
  let url;
  try { url = new URL(String(raw)); } catch { return { ok: false, message: 'redirect_uri 不是合法 URL' }; }
  if (url.protocol !== 'http:') return { ok: false, message: '只支持 http://127.0.0.1 的本地回调（https 需要另配证书）' };
  if (url.hostname !== LOOPBACK_HOST) return { ok: false, message: `回调地址主机必须是 ${LOOPBACK_HOST}（当前：${url.hostname}）；不允许监听外部地址` };
  if (url.username || url.password) return { ok: false, message: 'redirect_uri 不允许带用户名/密码' };
  if (!url.port) return { ok: false, message: 'redirect_uri 必须显式写端口，例如 http://127.0.0.1:8788/callback' };
  if (url.search || url.hash) return { ok: false, message: 'redirect_uri 不允许带查询串或锚点；回调参数由平台附加' };
  return { ok: true, port: Number(url.port), path: url.pathname || '/', href: String(raw) };
}

export function generatePkce(randomBytes = crypto.randomBytes) {
  const verifier = randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge, method: 'S256' };
}

export function safeEqual(a, b) {
  const ba = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function buildAuthUrl({ baseUrl = DEFAULT_BASE_URL, clientId, redirectUri, scope = DEFAULT_SCOPE, state, codeChallenge }) {
  const url = new URL(`${String(baseUrl).replace(/\/+$/, '')}${AUTHORIZE_PATH}`);
  const q = url.searchParams;
  q.set('response_type', 'code');
  q.set('client_id', clientId);
  q.set('redirect_uri', redirectUri);
  q.set('scope', scope);
  q.set('state', state);
  q.set('code_challenge_method', 'S256');
  q.set('code_challenge', codeChallenge);
  return url.toString();
}

export function redact(text, secrets = []) {
  let s = String(text ?? '');
  for (const secret of secrets) {
    if (!secret) continue;
    const v = String(secret);
    if (!v) continue;
    s = s.split(v).join('[REDACTED]');
    const enc = encodeURIComponent(v);
    if (enc !== v) s = s.split(enc).join('[REDACTED]');
  }
  return s;
}

// 纯函数：把一次 HTTP 回调请求映射成决策，便于测试；页面为静态 HTML，不回显任何参数。
export function handleCallback({ reqUrl, method = 'GET', expectedState, redirectPath = '/' }) {
  if (method !== 'GET') return { status: 405, done: false, page: PAGE_METHOD };
  let url;
  try { url = new URL(String(reqUrl || '/'), `http://${LOOPBACK_HOST}`); } catch {
    return { status: 400, done: false, page: PAGE_BAD };
  }
  if (url.pathname !== redirectPath) return { status: 404, done: false, page: PAGE_NOT_FOUND };
  const err = url.searchParams.get('error');
  if (err) {
    return {
      status: 400, done: true, ok: false, code: 'AUTH_DENIED',
      message: `平台返回错误：${err}`, page: PAGE_BAD,
    };
  }
  const state = url.searchParams.get('state');
  if (!safeEqual(state, expectedState)) {
    return { status: 400, done: true, ok: false, code: 'STATE_MISMATCH', message: 'state 校验失败，回调被拒绝', page: PAGE_BAD };
  }
  const code = url.searchParams.get('code');
  if (!code) {
    return { status: 400, done: true, ok: false, code: 'CALLBACK_NO_CODE', message: '回调缺少 code', page: PAGE_BAD };
  }
  return { status: 200, done: true, ok: true, code: 'OK', authCode: code, state, page: PAGE_OK };
}

export async function startCallbackServer({ redirectUri, expectedState, timeoutMs = CALLBACK_TIMEOUT_MS }) {
  const target = parseRedirectUri(redirectUri);
  if (!target.ok) {
    const e = new Error(target.message);
    e.code = 'BAD_REDIRECT_URI';
    throw e;
  }
  let resolveWait;
  let rejectWait;
  let settled = false;
  let timer = null;
  const wait = new Promise((resolve, reject) => { resolveWait = resolve; rejectWait = reject; });
  const settle = (fn, value) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    fn(value);
  };
  const server = http.createServer((req, res) => {
    const decision = handleCallback({ reqUrl: req.url, method: req.method, expectedState, redirectPath: target.path });
    res.writeHead(decision.status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(decision.page);
    if (!decision.done) return;
    if (decision.ok) settle(resolveWait, { authCode: decision.authCode, state: decision.state });
    else settle(rejectWait, Object.assign(new Error(decision.message), { code: decision.code }));
  });
  await new Promise((resolve, reject) => {
    const onError = (e) => {
      server.removeListener('listening', onListening);
      reject(Object.assign(e, { code: e.code || 'CALLBACK_BIND_FAILED' }));
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(target.port, LOOPBACK_HOST);
  });
  timer = setTimeout(() => {
    settle(rejectWait, Object.assign(new Error(`等待回调超过 ${Math.round(timeoutMs / 1000)} 秒`), { code: 'CALLBACK_TIMEOUT' }));
  }, Math.max(1, timeoutMs));
  return {
    wait,
    port: target.port,
    address: () => server.address(),
    close: () => new Promise((resolve) => {
      if (timer) clearTimeout(timer);
      try {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(() => resolve());
      } catch { resolve(); }
    }),
  };
}

async function postForm(fetchImpl, url, body, timeoutMs) {
  const ac = new AbortController();
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const e = new Error(`timeout after ${timeoutMs}ms`);
      e.code = 'TOKEN_TIMEOUT';
      try { ac.abort(); } catch { /* ignore */ }
      reject(e);
    }, Math.max(1, timeoutMs));
  });
  try {
    return await Promise.race([
      Promise.resolve().then(() => fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body,
        signal: ac.signal,
      })),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function tokenFail(code, fields = {}) {
  const { httpStatus = null, message = null, next = null, platformCode = null } = fields;
  return { ok: false, code, httpStatus, platformCode, message, next };
}

function snippetMessage(text, secrets) {
  const s = String(text || '').slice(0, 500);
  try {
    const j = JSON.parse(s);
    const parts = [j.error, j.code, j.msg, j.message, j.error_description]
      .filter((v) => v != null && String(v).trim())
      .map((v) => String(v));
    if (parts.length) return redact(parts.join(' / ').slice(0, 200), secrets);
  } catch { /* 非 JSON：回退到截断正文 */ }
  return redact(s.replace(/\s+/g, ' ').slice(0, 200), secrets);
}

export async function exchangeToken({
  baseUrl = DEFAULT_BASE_URL, clientId, clientSecret, code, redirectUri, codeVerifier,
  fetchImpl = fetch, timeoutMs = EXCHANGE_TIMEOUT_MS,
}) {
  const url = `${String(baseUrl).replace(/\/+$/, '')}${TOKEN_PATH}`;
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: String(code),
    redirect_uri: String(redirectUri),
    client_id: String(clientId),
    client_secret: String(clientSecret),
    code_verifier: String(codeVerifier),
  }).toString();
  const secrets = [clientSecret, codeVerifier];
  let res;
  try {
    res = await postForm(fetchImpl, url, body, timeoutMs);
  } catch (e) {
    const code2 = (e && e.code === 'TOKEN_TIMEOUT') ? 'TOKEN_TIMEOUT' : 'TOKEN_NETWORK';
    return tokenFail(code2, {
      message: redact(String((e && e.message) || e).slice(0, 200), secrets),
      next: '检查网络与 WORKBUDDY_BASE_URL 后重新运行授权',
    });
  }
  let text = '';
  try { text = await res.text(); } catch { /* ignore */ }
  if (res.status < 200 || res.status >= 300) {
    return tokenFail('TOKEN_REJECTED', {
      httpStatus: res.status,
      message: snippetMessage(text, secrets),
      next: res.status === 401
        ? 'client_id / client_secret 不被接受：回开放平台核对应用凭据与启用状态，然后重新授权'
        : res.status === 403
          ? '应用无权限取 token：核对应用状态与授权列表 scope，然后重新授权'
          : res.status === 400
            ? '授权码可能已用/过期（10 分钟单次）或 redirect_uri 与授权阶段不一致：重新走授权'
            : '按返回信息定位；不要用同一个授权码重试多次',
    });
  }
  let json = null;
  try { json = JSON.parse(text); } catch {
    return tokenFail('TOKEN_BAD_RESPONSE', { httpStatus: res.status, message: 'token 端点返回 2xx 但正文不是合法 JSON', next: '先核对平台状态，再重新授权' });
  }
  if (!json || typeof json !== 'object') {
    return tokenFail('TOKEN_BAD_RESPONSE', { httpStatus: res.status, message: 'token 响应不是对象', next: '重新授权' });
  }
  if (json.error) {
    return tokenFail('TOKEN_REJECTED', { httpStatus: res.status, message: snippetMessage(text, secrets), next: '重新走授权；不要复用旧授权码' });
  }
  const candidates = [json, json.data].filter((v) => v && typeof v === 'object');
  const payload = candidates.find((v) => typeof v.access_token === 'string' && v.access_token);
  if (!payload) {
    return tokenFail('TOKEN_BAD_RESPONSE', { httpStatus: res.status, message: 'token 响应缺少 access_token', next: '核对平台返回；不要假定授权成功' });
  }
  const expiresIn = Number(payload.expires_in);
  return {
    ok: true,
    code: 'OK',
    token: payload.access_token,
    tokenType: payload.token_type ? String(payload.token_type) : 'Bearer',
    expiresIn: Number.isFinite(expiresIn) ? expiresIn : null,
    refreshToken: typeof payload.refresh_token === 'string' && payload.refresh_token ? payload.refresh_token : null,
    scope: payload.scope ? String(payload.scope) : null,
    openId: payload.open_id ? String(payload.open_id) : null,
  };
}

function summarize(r) {
  if (!r || typeof r !== 'object') return { ok: false, code: 'EXCEPTION' };
  const out = {
    ok: !!r.ok,
    code: r.code ?? null,
    httpStatus: r.httpStatus ?? null,
    deliveryState: r.deliveryState ?? null,
  };
  if (r.via) out.via = String(r.via);
  if (r.reason) out.reason = String(r.reason);
  if (r.message) out.message = String(r.message).slice(0, 200);
  if (r.next) out.next = String(r.next).slice(0, 200);
  if (r.messageId) out.messageId = String(r.messageId);
  if (Array.isArray(r.messages)) out.messages = r.messages.length;
  if (r.nextMessageId) out.nextMessageId = String(r.nextMessageId);
  if (r.data && typeof r.data === 'object') {
    const inner = r.data.data && typeof r.data.data === 'object' ? r.data.data : r.data;
    if (typeof inner.online === 'boolean') out.online = inner.online;
  }
  return out;
}

async function safeCall(fn) {
  try { return await fn(); } catch (e) {
    return { ok: false, code: 'EXCEPTION', reason: 'threw', message: String((e && e.message) || e).slice(0, 200) };
  }
}

export function exitCodeFor(result) {
  if (result && result.ok) return 0;
  const code = result && result.code;
  if (code === 'PENDING_CREDENTIALS' || code === 'BAD_REDIRECT_URI' || code === 'USAGE') return 2;
  if (code === 'AUTH_DENIED' || code === 'STATE_MISMATCH' || code === 'CALLBACK_NO_CODE'
    || code === 'CALLBACK_TIMEOUT' || code === 'CALLBACK_BIND_FAILED' || code === 'BAD_CALLBACK') return 3;
  if (code === 'TOKEN_REJECTED' || code === 'TOKEN_BAD_RESPONSE' || code === 'TOKEN_NETWORK' || code === 'TOKEN_TIMEOUT') return 4;
  return 5;
}

export async function runAuthorize(opts = {}) {
  const {
    env = process.env,
    fetchImpl = fetch,
    out = () => {},
    listen = startCallbackServer,
    randomBytes = crypto.randomBytes,
    timeoutMs = CALLBACK_TIMEOUT_MS,
    sendText = null,
    history = false,
    statusFn = localAssistantStatus,
    sendFn = localAssistantSend,
    historyFn = localAssistantHistory,
  } = opts;
  const secrets = [];
  const say = (line) => out(`${redact(String(line), secrets)}\n`);

  const cfg = readConfig(env);
  if (!cfg.ok) {
    for (const line of credentialChecklist(cfg.missing)) say(line);
    return { ok: false, code: 'PENDING_CREDENTIALS', missing: cfg.missing };
  }
  const target = parseRedirectUri(cfg.redirectUri);
  if (!target.ok) {
    say(`BAD_REDIRECT_URI：${target.message}`);
    return { ok: false, code: 'BAD_REDIRECT_URI', message: target.message };
  }

  secrets.push(cfg.clientSecret);
  const state = randomBytes(32).toString('base64url');
  const pkce = generatePkce(randomBytes);
  secrets.push(pkce.verifier);
  const authUrl = buildAuthUrl({
    baseUrl: cfg.baseUrl,
    clientId: cfg.clientId,
    redirectUri: cfg.redirectUri,
    scope: DEFAULT_SCOPE,
    state,
    codeChallenge: pkce.challenge,
  });
  say('[1/4] 在浏览器中手动打开以下授权地址（脚本不会自动打开浏览器）：');
  say(authUrl);
  say(`等待回调：${cfg.redirectUri}（只监听 ${LOOPBACK_HOST}:${target.port}，${Math.round(timeoutMs / 1000)} 秒超时）`);

  let server = null;
  try {
    try {
      server = await listen({ redirectUri: cfg.redirectUri, expectedState: state, timeoutMs });
    } catch (e) {
      const code = (e && e.code) || 'CALLBACK_BIND_FAILED';
      say(`[x] 回调服务器启动失败：${code}`);
      return { ok: false, code: code === 'BAD_REDIRECT_URI' ? 'BAD_REDIRECT_URI' : 'CALLBACK_BIND_FAILED' };
    }
    let cb;
    try {
      cb = await server.wait;
    } catch (e) {
      const code = (e && e.code) || 'BAD_CALLBACK';
      say(`[x] 回调未完成：${code}（${redact(String((e && e.message) || e), secrets)}）`);
      return { ok: false, code };
    }
    say('[2/4] 已收到回调：state 校验通过；授权码只用于本次换 token，不回显。');

    const tok = await exchangeToken({
      baseUrl: cfg.baseUrl,
      clientId: cfg.clientId,
      clientSecret: cfg.clientSecret,
      code: cb.authCode,
      redirectUri: cfg.redirectUri,
      codeVerifier: pkce.verifier,
      fetchImpl,
    });
    if (!tok.ok) {
      say(`[x] 换 token 失败：${tok.code}${tok.httpStatus ? ` HTTP ${tok.httpStatus}` : ''}${tok.message ? `（${tok.message}）` : ''}`);
      return { ok: false, code: tok.code, phase: 'token', httpStatus: tok.httpStatus ?? null };
    }
    if (tok.token) secrets.push(tok.token);
    if (tok.refreshToken) secrets.push(tok.refreshToken);

    say(`[3/4] token 已获取：token_type=${tok.tokenType} expires_in=${tok.expiresIn ?? 'unknown'} scope=${tok.scope || '(未返回)'}；仅进程内存持有，不落盘、不回显。`);
    const granted = String(tok.scope || '').split(/\s+/).filter(Boolean);
    const missingScopes = tok.scope ? REQUIRED_SCOPES.filter((s) => !granted.includes(s)) : [];
    if (missingScopes.length) say(`[!] 平台授予的 scope 缺少：${missingScopes.join(' ')}；后续 403 时需回平台补授权`);

    const tokenEnv = { WORKBUDDY_ACCESS_TOKEN: tok.token };
    if (envValue(env, 'WORKBUDDY_BASE_URL')) tokenEnv.WORKBUDDY_BASE_URL = envValue(env, 'WORKBUDDY_BASE_URL');

    const result = {
      ok: true,
      code: 'OK',
      expiresIn: tok.expiresIn,
      scope: tok.scope,
      openId: tok.openId,
      status: null,
      send: null,
      history: null,
    };

    const st = await safeCall(() => statusFn({ env: tokenEnv, fetchImpl }));
    result.status = summarize(st);
    say(`[4/4] localAssistantStatus：${JSON.stringify(result.status)}`);
    if (!st || !st.ok) {
      result.ok = false;
      result.code = (st && st.code) || 'STATUS_FAILED';
      return result;
    }

    if (sendText != null) {
      const sr = await safeCall(() => sendFn(sendText, { env: tokenEnv, fetchImpl }));
      result.send = summarize(sr);
      say(`localAssistantSend：${JSON.stringify(result.send)}`);
      if (!sr || !sr.ok) {
        result.ok = false;
        result.code = (sr && sr.code) || 'SEND_FAILED';
        return result;
      }
    }
    if (history) {
      const hr = await safeCall(() => historyFn({ env: tokenEnv, fetchImpl }));
      result.history = summarize(hr);
      say(`localAssistantHistory：${JSON.stringify(result.history)}`);
      if (!hr || !hr.ok) {
        result.ok = false;
        result.code = (hr && hr.code) || 'HISTORY_FAILED';
      }
    }
    return result;
  } finally {
    if (server && typeof server.close === 'function') {
      try { server.close(); } catch { /* ignore */ }
    }
  }
}

export function parseArgs(argv = []) {
  const args = { sendText: null, history: false, help: false, error: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--send') {
      const v = argv[++i];
      if (v == null || !String(v).trim()) args.error = '--send 需要一段非空文本';
      else args.sendText = String(v);
    } else if (a === '--history') args.history = true;
    else args.error = `未知参数：${a}`;
  }
  return args;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const write = deps.out || ((s) => process.stdout.write(s));
  const args = parseArgs(argv);
  if (args.help) { write(`${USAGE}\n`); return 0; }
  if (args.error) { write(`${args.error}\n${USAGE}\n`); return 2; }
  const result = await runAuthorize({ ...deps, out: write, sendText: args.sendText, history: args.history });
  write(`RESULT ${JSON.stringify(result)}\n`);
  return exitCodeFor(result);
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch { return false; }
}

if (isMain()) {
  main().then((code) => { process.exitCode = code; }).catch((e) => {
    process.stderr.write(`UNEXPECTED ${redact(String((e && e.message) || e), [])}\n`);
    process.exitCode = 1;
  });
}