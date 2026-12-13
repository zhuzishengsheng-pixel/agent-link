// OAuth 登录脚本验收：authorize URL/state/PKCE、token exchange、缺 env、401/403、
// token 不回显、不写 token 文件。全程注入 fetch/回调服务器，不发外部网络、不读真实密钥。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SCOPE, LOOPBACK_HOST, REQUIRED_SCOPES,
  parseRedirectUri, generatePkce, safeEqual, buildAuthUrl, handleCallback,
  startCallbackServer, exchangeToken, redact, readConfig, runAuthorize,
  parseArgs, exitCodeFor, main,
} from '../examples/workbuddy/oauth-login.mjs';

const CID = 'client-abc-123';
const CSECRET = 'client-secret-shh-999';
const REDIRECT = 'http://127.0.0.1:8788/callback';
const ACCESS = 'access-token-secret-AAA';
const REFRESH = 'refresh-token-secret-BBB';
const AUTH_CODE = 'auth-code-777';
const ENV = {
  WORKBUDDY_CLIENT_ID: CID,
  WORKBUDDY_CLIENT_SECRET: CSECRET,
  WORKBUDDY_REDIRECT_URI: REDIRECT,
};

const detRandom = (n) => Buffer.alloc(n, n === 32 ? 0x11 : 0x22);
const VERIFIER = Buffer.alloc(48, 0x22).toString('base64url');
const CHALLENGE = crypto.createHash('sha256').update(VERIFIER).digest('base64url');

function res(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function recFetch(handler) {
  const calls = [];
  const fn = async (url, options = {}) => {
    calls.push({ url, options });
    return handler(url, options);
  };
  fn.calls = calls;
  return fn;
}

function collect() {
  const lines = [];
  const out = (s) => lines.push(String(s));
  out.text = () => lines.join('');
  out.lines = lines;
  return out;
}

function fakeListen(script) {
  const calls = [];
  const fn = async (opts) => {
    calls.push(opts);
    const outcome = script(opts);
    return {
      wait: outcome instanceof Promise ? outcome : Promise.resolve(outcome),
      port: 8788,
      address: () => ({ address: LOOPBACK_HOST }),
      close: () => { calls.push({ closed: true }); },
    };
  };
  fn.calls = calls;
  return fn;
}

const TOKEN_BODY = {
  access_token: ACCESS,
  token_type: 'Bearer',
  expires_in: 86400,
  refresh_token: REFRESH,
  scope: DEFAULT_SCOPE,
  open_id: 'op-1',
};

function happyFetch() {
  return recFetch((url, options) => {
    if (url.endsWith('/openapi/v2/token')) return res(200, TOKEN_BODY);
    if (url.endsWith('/openapi/v2/localassistant') && options.method === 'GET') {
      return res(200, { code: 0, msg: 'success', data: { online: true } });
    }
    if (url.endsWith('/openapi/v2/localassistant/message') && options.method === 'POST') {
      return res(200, { code: 0, msg: 'success', data: { message_id: 'm-1' } });
    }
    if (url.includes('/openapi/v2/localassistant/message')) {
      return res(200, { code: 0, msg: 'success', data: { messages: [{ message_id: 'm-1' }, { message_id: 'm-2' }] } });
    }
    return res(404, 'unexpected');
  });
}

function assertNoSecrets(text) {
  for (const secret of [CSECRET, ACCESS, REFRESH, VERIFIER, AUTH_CODE]) {
    assert.equal(String(text).includes(secret), false, `不得回显：${secret.slice(0, 12)}...`);
  }
}

test('runAuthorize：授权 URL 参数 / state / PKCE / token body / 调用链', async () => {
  const out = collect();
  const fetchImpl = happyFetch();
  const listen = fakeListen((opts) => ({ authCode: AUTH_CODE, state: opts.expectedState }));
  const result = await runAuthorize({
    env: ENV, fetchImpl, out, listen, randomBytes: detRandom, sendText: '你好', history: true,
  });

  assert.equal(result.ok, true);
  assert.equal(result.code, 'OK');
  assert.equal(result.status.online, true);
  assert.equal(result.send.deliveryState, 'queued');
  assert.equal(result.send.messageId, 'm-1');
  assert.equal(result.history.messages, 2);
  assert.equal(result.history.nextMessageId, 'm-2');
  assert.equal(result.expiresIn, 86400);
  assert.equal(result.scope, DEFAULT_SCOPE);

  const authLine = out.lines.find((l) => l.startsWith('https://www.workbuddy.cn/openapi/v2/authorize'));
  assert.ok(authLine, '必须打印授权 URL');
  const authUrl = new URL(authLine.trim());
  assert.equal(authUrl.searchParams.get('response_type'), 'code');
  assert.equal(authUrl.searchParams.get('client_id'), CID);
  assert.equal(authUrl.searchParams.get('redirect_uri'), REDIRECT);
  assert.equal(authUrl.searchParams.get('scope'), DEFAULT_SCOPE);
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authUrl.searchParams.get('code_challenge'), CHALLENGE);
  assert.equal(authUrl.searchParams.get('state'), listen.calls[0].expectedState);
  assert.equal(listen.calls[0].redirectUri, REDIRECT);

  const tokenCall = fetchImpl.calls.find((c) => c.url.endsWith('/openapi/v2/token'));
  assert.equal(tokenCall.url, 'https://www.workbuddy.cn/openapi/v2/token');
  assert.equal(tokenCall.options.method, 'POST');
  assert.equal(tokenCall.options.headers['content-type'], 'application/x-www-form-urlencoded');
  const body = new URLSearchParams(tokenCall.options.body);
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('code'), AUTH_CODE);
  assert.equal(body.get('redirect_uri'), REDIRECT);
  assert.equal(body.get('client_id'), CID);
  assert.equal(body.get('client_secret'), CSECRET);
  assert.equal(body.get('code_verifier'), VERIFIER);
  assert.equal(crypto.createHash('sha256').update(body.get('code_verifier')).digest('base64url'), CHALLENGE,
    'code_verifier 必须与授权 URL 里的 challenge 配对');

  const statusCall = fetchImpl.calls.find((c) => c.url.endsWith('/openapi/v2/localassistant'));
  assert.equal(statusCall.options.headers.authorization, `Bearer ${ACCESS}`);
  const sendCall = fetchImpl.calls.find((c) => c.url.endsWith('/openapi/v2/localassistant/message') && c.options.method === 'POST');
  assert.deepEqual(JSON.parse(sendCall.options.body), { content: '你好', msg_type: 'text' });
  assert.ok(listen.calls.some((c) => c && c.closed), '回调服务器必须关闭');

  assertNoSecrets(out.text());
  assertNoSecrets(JSON.stringify(result));
});

test('runAuthorize：缺 env → PENDING_CREDENTIALS，打印申请清单，不启动回调/不发请求', async () => {
  const out = collect();
  const fetchImpl = recFetch(() => res(200, {}));
  const listen = fakeListen(() => ({ authCode: AUTH_CODE }));
  const result = await runAuthorize({ env: {}, fetchImpl, out, listen });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'PENDING_CREDENTIALS');
  assert.deepEqual(result.missing, ['WORKBUDDY_CLIENT_ID', 'WORKBUDDY_CLIENT_SECRET', 'WORKBUDDY_REDIRECT_URI']);
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(listen.calls.length, 0);
  const text = out.text();
  for (const key of ['WORKBUDDY_CLIENT_ID', 'WORKBUDDY_CLIENT_SECRET', 'WORKBUDDY_REDIRECT_URI', 'Hardware Access', '不写任何文件']) {
    assert.ok(text.includes(key), `清单必须提到 ${key}`);
  }
  assert.equal(exitCodeFor(result), 2);
});

test('redirect_uri 解析：只允许 127.0.0.1 + http + 显式端口 + 无查询串', () => {
  const good = parseRedirectUri(REDIRECT);
  assert.equal(good.ok, true);
  assert.equal(good.port, 8788);
  assert.equal(good.path, '/callback');
  assert.equal(good.href, REDIRECT);

  assert.equal(parseRedirectUri('http://0.0.0.0:8788/callback').ok, false);
  assert.equal(parseRedirectUri('http://localhost:8788/callback').ok, false);
  assert.equal(parseRedirectUri('https://127.0.0.1:8788/callback').ok, false);
  assert.equal(parseRedirectUri('http://127.0.0.1/callback').ok, false);
  assert.equal(parseRedirectUri('http://127.0.0.1:8788/callback?x=1').ok, false);
  assert.equal(parseRedirectUri('not a url').ok, false);
});

test('runAuthorize：非法 redirect_uri 直接拒绝，不启动回调/不发请求', async () => {
  const out = collect();
  const fetchImpl = recFetch(() => res(200, {}));
  const listen = fakeListen(() => ({ authCode: AUTH_CODE }));
  const result = await runAuthorize({
    env: { ...ENV, WORKBUDDY_REDIRECT_URI: 'http://0.0.0.0:8788/callback' }, fetchImpl, out, listen,
  });
  assert.equal(result.code, 'BAD_REDIRECT_URI');
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(listen.calls.length, 0);
  assert.ok(out.text().includes('127.0.0.1'));
});

test('token exchange：401/403/400 → TOKEN_REJECTED，且不回显 secret', async (t) => {
  const base = { baseUrl: 'https://www.workbuddy.cn', clientId: CID, clientSecret: CSECRET, code: AUTH_CODE, redirectUri: REDIRECT, codeVerifier: VERIFIER };
  for (const [status, body] of [[401, { code: 'invalid_client', msg: 'bad client' }], [403, { code: 'access_denied', msg: 'no' }], [400, { code: 'invalid_grant', msg: 'code used' }]]) {
    await t.test(`HTTP ${status}`, async () => {
      const r = await exchangeToken({ ...base, fetchImpl: recFetch(() => res(status, body)) });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'TOKEN_REJECTED');
      assert.equal(r.httpStatus, status);
      assert.equal(JSON.stringify(r).includes(CSECRET), false);
      assert.equal(JSON.stringify(r).includes(VERIFIER), false);
    });
  }
});

test('token exchange：网络错误/超时/坏 JSON/缺 access_token 都不冒充成功', async () => {
  const base = { clientId: CID, clientSecret: CSECRET, code: AUTH_CODE, redirectUri: REDIRECT, codeVerifier: VERIFIER };
  const netErr = async () => { throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1'), { code: 'ECONNREFUSED' }); };
  const r1 = await exchangeToken({ ...base, fetchImpl: netErr });
  assert.equal(r1.code, 'TOKEN_NETWORK');
  const r2 = await exchangeToken({ ...base, fetchImpl: () => new Promise(() => {}), timeoutMs: 20 });
  assert.equal(r2.code, 'TOKEN_TIMEOUT');
  const r3 = await exchangeToken({ ...base, fetchImpl: recFetch(() => res(200, '<html>nope</html>')) });
  assert.equal(r3.code, 'TOKEN_BAD_RESPONSE');
  const r4 = await exchangeToken({ ...base, fetchImpl: recFetch(() => res(200, { token_type: 'Bearer' })) });
  assert.equal(r4.code, 'TOKEN_BAD_RESPONSE');
});

test('runAuthorize：status 401 → AUTH_REQUIRED，token 不回显', async () => {
  const out = collect();
  const fetchImpl = recFetch((url) => {
    if (url.endsWith('/openapi/v2/token')) return res(200, TOKEN_BODY);
    return res(401, 'nope');
  });
  const listen = fakeListen((opts) => ({ authCode: AUTH_CODE, state: opts.expectedState }));
  const result = await runAuthorize({ env: ENV, fetchImpl, out, listen, randomBytes: detRandom });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'AUTH_REQUIRED');
  assert.equal(result.status.httpStatus, 401);
  assertNoSecrets(out.text());
  assertNoSecrets(JSON.stringify(result));
  assert.equal(exitCodeFor(result), 5);
});

test('runAuthorize：state 不匹配 / 超时 → 不换 token', async (t) => {
  for (const code of ['STATE_MISMATCH', 'CALLBACK_TIMEOUT']) {
    await t.test(code, async () => {
      const out = collect();
      const fetchImpl = happyFetch();
      const listen = fakeListen((opts) => Promise.reject(Object.assign(new Error('cb failed'), { code, expectedState: opts.expectedState })));
      const result = await runAuthorize({ env: ENV, fetchImpl, out, listen, randomBytes: detRandom });
      assert.equal(result.ok, false);
      assert.equal(result.code, code);
      assert.equal(fetchImpl.calls.length, 0, '回调失败不得发起 token 请求');
      assertNoSecrets(out.text());
      assert.equal(exitCodeFor(result), 3);
    });
  }
});

test('handleCallback：state 校验、错误参数、路径、方法', () => {
  const path = '/callback';
  const ok = handleCallback({ reqUrl: `/callback?code=${AUTH_CODE}&state=st-1`, expectedState: 'st-1', redirectPath: path });
  assert.equal(ok.status, 200);
  assert.equal(ok.done, true);
  assert.equal(ok.ok, true);
  assert.equal(ok.authCode, AUTH_CODE);

  const badState = handleCallback({ reqUrl: `/callback?code=${AUTH_CODE}&state=st-2`, expectedState: 'st-1', redirectPath: path });
  assert.equal(badState.status, 400);
  assert.equal(badState.code, 'STATE_MISMATCH');
  assert.equal(JSON.stringify(badState).includes(AUTH_CODE), false, '拒绝页不回显 code');

  const denied = handleCallback({ reqUrl: '/callback?error=access_denied&state=st-1', expectedState: 'st-1', redirectPath: path });
  assert.equal(denied.code, 'AUTH_DENIED');

  const noCode = handleCallback({ reqUrl: '/callback?state=st-1', expectedState: 'st-1', redirectPath: path });
  assert.equal(noCode.code, 'CALLBACK_NO_CODE');

  const wrongPath = handleCallback({ reqUrl: '/favicon.ico', expectedState: 'st-1', redirectPath: path });
  assert.equal(wrongPath.status, 404);
  assert.equal(wrongPath.done, false);

  const post = handleCallback({ reqUrl: `/callback?code=${AUTH_CODE}&state=st-1`, method: 'POST', expectedState: 'st-1', redirectPath: path });
  assert.equal(post.status, 405);
  assert.equal(post.done, false);
});

test('PKCE / state / redact / 参数解析的边界', () => {
  const pkce = generatePkce(detRandom);
  assert.equal(pkce.verifier, VERIFIER);
  assert.equal(pkce.challenge, CHALLENGE);
  assert.equal(pkce.method, 'S256');
  assert.match(pkce.verifier, /^[A-Za-z0-9._~-]{43,128}$/);

  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'ab'), false);
  assert.equal(safeEqual('', ''), false);

  const red = redact(`x ${CSECRET} y ${encodeURIComponent(CSECRET)}`, [CSECRET]);
  assert.equal(red.includes(CSECRET), false);
  assert.equal(red.includes(encodeURIComponent(CSECRET)), false);

  assert.deepEqual(parseArgs([]), { sendText: null, history: false, help: false, error: null });
  assert.equal(parseArgs(['--send', 'hi']).sendText, 'hi');
  assert.equal(parseArgs(['--send']).error !== null, true);
  assert.equal(parseArgs(['--bogus']).error !== null, true);
  assert.equal(parseArgs(['--history']).history, true);

  const cfg = readConfig(ENV);
  assert.equal(cfg.ok, true);
  assert.equal(cfg.baseUrl, 'https://www.workbuddy.cn');
  assert.equal(JSON.stringify(cfg).includes(CSECRET), true, 'readConfig 的返回值供进程内使用；不得打印');
});

test('main：--help 退出 0；缺 env 退出 2 并打印 PENDING_CREDENTIALS', async () => {
  const out1 = collect();
  assert.equal(await main(['--help'], { out: out1 }), 0);
  assert.ok(out1.text().includes('用法'));

  const out2 = collect();
  const code = await main([], {
    out: out2,
    env: {},
    fetchImpl: recFetch(() => res(200, {})),
    listen: fakeListen(() => ({ authCode: AUTH_CODE })),
  });
  assert.equal(code, 2);
  assert.ok(out2.text().includes('PENDING_CREDENTIALS'));
  assert.ok(out2.text().includes('RESULT'));
});

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

test('回调服务器只绑 127.0.0.1，且 state/code 校验生效（回环实测）', async () => {
  const port = await freePort();
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const handle = await startCallbackServer({ redirectUri, expectedState: 'st-live', timeoutMs: 5000 });
  const caught = handle.wait.then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
  try {
    const addr = handle.address();
    assert.equal(addr.address, '127.0.0.1', '必须只监听回环地址');

    const wrongPath = await fetch(`http://127.0.0.1:${port}/other`);
    assert.equal(wrongPath.status, 404);

    const wrongState = await fetch(`http://127.0.0.1:${port}/callback?code=${AUTH_CODE}&state=bad`);
    assert.equal(wrongState.status, 400);
    const rejected = await caught;
    assert.equal(rejected.ok, false);
    assert.equal(rejected.e.code, 'STATE_MISMATCH');
  } finally {
    await handle.close();
  }

  const port2 = await freePort();
  const redirectUri2 = `http://127.0.0.1:${port2}/callback`;
  const handle2 = await startCallbackServer({ redirectUri: redirectUri2, expectedState: 'st-live', timeoutMs: 5000 });
  const caught2 = handle2.wait.then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
  try {
    const okRes = await fetch(`http://127.0.0.1:${port2}/callback?code=${AUTH_CODE}&state=st-live`);
    assert.equal(okRes.status, 200);
    const ok2 = await caught2;
    assert.equal(ok2.ok, true);
    assert.equal(ok2.v.authCode, AUTH_CODE);
    assert.equal(ok2.v.state, 'st-live');
  } finally {
    await handle2.close();
  }
});

test('脚本本身不写任何文件（结构性断言）', async () => {
  const src = await readFile(fileURLToPath(new URL('../examples/workbuddy/oauth-login.mjs', import.meta.url)), 'utf8');
  assert.equal(/node:fs|require\(['"]fs['"]\)/.test(src), false, '不得引入文件系统写入能力');
  assert.equal(/writeFile|appendFile|createWriteStream|writeFileSync/.test(src), false);
  assert.ok(src.includes('server.listen(target.port, LOOPBACK_HOST)'), '回调监听必须显式绑定回环地址');
  assert.ok(src.includes("const LOOPBACK_HOST = '127.0.0.1'"));
  assert.ok(src.includes('REQUIRED_SCOPES'));
});