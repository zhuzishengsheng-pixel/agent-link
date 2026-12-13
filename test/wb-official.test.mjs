// 官方 WorkBuddy 适配器验收：localassistant(status/send/history) 与官方 CLI。
// 两者均为 declared-only（不参与 sendWithFallback）：以下 mock 只验适配器契约。
// 全程注入 fetch/spawn，不发真实网络、不起真实进程、不读真实密钥。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  localAssistantStatus, localAssistantSend, localAssistantHistory, officialCliSend,
} from '../adapters/wb-official.mjs';
import { sendWithFallback } from '#delivery/router.mjs';
import { planTransport, clearHarnessRouterCache } from '#protocol/harness-router.mjs';
import { routeStatus } from '#delivery/route-status.mjs';

const TOKEN = 'tok-secret-value';
const ENV = { WORKBUDDY_ACCESS_TOKEN: TOKEN };
const CLI_ENV = { CODEBUDDY_API_KEY: 'key-secret', CODEBUDDY_INTERNET_ENVIRONMENT: 'internal' };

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

function fakeChild(script) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  if (script) setImmediate(() => script(child));
  return child;
}

function recSpawn(makeChild) {
  const calls = [];
  const fn = (bin, args, options) => {
    calls.push({ bin, args, options });
    return makeChild(calls.length);
  };
  fn.calls = calls;
  return fn;
}

function noLeak(r) {
  assert.equal(JSON.stringify(r).includes(TOKEN), false, '返回值不得回显 token');
}

function tmpHome(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

// 临时 AGENT_LINK_HOME + 清掉动态网关端口：信箱兜底只落临时目录，网关探测不碰真实管道。
function withHome(t, prefix) {
  const home = tmpHome(prefix);
  const prev = {
    AGENT_LINK_HOME: process.env.AGENT_LINK_HOME,
    AGENT_LINK_TREE_HOME: process.env.AGENT_LINK_TREE_HOME,
    WORKBUDDY_GATEWAY_PORT: process.env.WORKBUDDY_GATEWAY_PORT,
  };
  process.env.AGENT_LINK_HOME = home;
  process.env.AGENT_LINK_TREE_HOME = path.join(home, 'project-tree');
  delete process.env.WORKBUDDY_GATEWAY_PORT;
  clearHarnessRouterCache();
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    clearHarnessRouterCache();
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return home;
}

function mailboxLines(home) {
  try {
    return fs.readFileSync(path.join(home, 'mailbox', 'workbuddy.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean);
  } catch { return []; }
}

function gatewayDown() {
  const calls = { n: 0 };
  return {
    calls,
    fn: async () => {
      calls.n += 1;
      const e = new Error('sidecar data pipe missing');
      e.code = 'NO_CHANNEL';
      e.reason = 'pipe_missing';
      throw e;
    },
  };
}

function cdpDown() {
  return {
    fetchImpl: async () => { const e = new Error('connect ECONNREFUSED 127.0.0.1:9223'); e.code = 'ECONNREFUSED'; throw e; },
    isProcessRunning: () => false,
    autoStart: false,
  };
}

function cliRecorder({ ok = true } = {}) {
  const calls = [];
  const fn = (args, _o, done) => {
    calls.push(args);
    if (ok) return done({ code: 0, killed: false, stdout: JSON.stringify({ result: 'cli 已起轮', session_id: 'sess-cli' }), stderr: '' });
    done({ code: 1, killed: false, stdout: '', stderr: 'Authentication required. Please use /login' });
  };
  return { calls, fn };
}

test('localassistant（declared-only）：status 成功/401/403/404/坏 JSON/超时/缺 token', async (t) => {
  await t.test('status 200：GET 官方路径，带 Bearer，不回显 token', async () => {
    const fetchImpl = recFetch(() => res(200, { ok: true, assistant: 'ready' }));
    const r = await localAssistantStatus({ fetchImpl, env: ENV });
    assert.equal(r.ok, true);
    assert.equal(r.via, 'wb-official-localassistant');
    assert.equal(r.httpStatus, 200);
    assert.equal(r.data.assistant, 'ready');
    const call = fetchImpl.calls[0];
    assert.equal(call.url, 'https://www.workbuddy.cn/openapi/v2/localassistant');
    assert.equal(call.options.method, 'GET');
    assert.equal(call.options.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(call.options.headers['content-type'], undefined);
    noLeak(r);
  });

  await t.test('WORKBUDDY_BASE_URL 覆盖默认域名并去掉尾斜杠', async () => {
    const fetchImpl = recFetch(() => res(200, {}));
    await localAssistantStatus({ fetchImpl, env: { ...ENV, WORKBUDDY_BASE_URL: 'https://example.test/' } });
    assert.equal(fetchImpl.calls[0].url, 'https://example.test/openapi/v2/localassistant');
  });

  await t.test('401 → AUTH_REQUIRED not_sent，不带 token', async () => {
    const r = await localAssistantStatus({ fetchImpl: recFetch(() => res(401, 'nope')), env: ENV });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'AUTH_REQUIRED');
    assert.equal(r.deliveryState, 'not_sent');
    noLeak(r);
  });

  await t.test('403 → FORBIDDEN；404 → NOT_FOUND', async () => {
    const r403 = await localAssistantStatus({ fetchImpl: recFetch(() => res(403, 'scope')), env: ENV });
    assert.equal(r403.code, 'FORBIDDEN');
    const r404 = await localAssistantHistory({ messageId: 'm-404', fetchImpl: recFetch(() => res(404, '{}')), env: ENV });
    assert.equal(r404.code, 'NOT_FOUND');
  });

  await t.test('2xx 但正文不是 JSON → BAD_JSON', async () => {
    const r = await localAssistantStatus({ fetchImpl: recFetch(() => res(200, '<html>oops</html>')), env: ENV });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'BAD_JSON');
  });

  await t.test('超时 → TIMEOUT；POST 超时按 unknown', async () => {
    const never = () => new Promise(() => {});
    const s = await localAssistantStatus({ fetchImpl: never, env: ENV, timeoutMs: 25 });
    assert.equal(s.code, 'TIMEOUT');
    assert.equal(s.deliveryState, 'not_sent');
    const r = await localAssistantSend('hi', { fetchImpl: never, env: ENV, timeoutMs: 25 });
    assert.equal(r.code, 'TIMEOUT');
    assert.equal(r.deliveryState, 'unknown');
  });

  await t.test('缺 token → NO_TOKEN，且不发请求', async () => {
    const fetchImpl = recFetch(() => res(200, {}));
    const r = await localAssistantStatus({ fetchImpl, env: {} });
    assert.equal(r.code, 'NO_TOKEN');
    assert.equal(fetchImpl.calls.length, 0);
  });
});

test('localassistant（declared-only）：send 只报平台受理（queued），不冒充 confirmed', async (t) => {
  await t.test('POST 形状 {content,msg_type} + 2xx → queued/messageId', async () => {
    const fetchImpl = recFetch(() => res(200, { message_id: 'msg-1', status: 'accepted' }));
    const r = await localAssistantSend('你好', { fetchImpl, env: ENV });
    assert.equal(r.ok, true);
    assert.equal(r.deliveryState, 'queued');
    assert.equal(r.queued, true);
    assert.equal(r.delivered, false);
    assert.equal(r.messageId, 'msg-1');
    const call = fetchImpl.calls[0];
    assert.equal(call.url, 'https://www.workbuddy.cn/openapi/v2/localassistant/message');
    assert.equal(call.options.method, 'POST');
    assert.equal(call.options.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(call.options.body), { content: '你好', msg_type: 'text' });
    noLeak(r);
  });

  await t.test('5xx → unknown；4xx → not_sent', async () => {
    const r500 = await localAssistantSend('hi', { fetchImpl: recFetch(() => res(500, 'boom')), env: ENV });
    assert.equal(r500.code, 'HTTP_ERROR');
    assert.equal(r500.deliveryState, 'unknown');
    const r400 = await localAssistantSend('hi', { fetchImpl: recFetch(() => res(400, 'bad')), env: ENV });
    assert.equal(r400.code, 'HTTP_ERROR');
    assert.equal(r400.deliveryState, 'not_sent');
  });

  await t.test('2xx 坏 JSON → BAD_JSON unknown；空正文 → BLOCKED 且不发请求', async () => {
    const rb = await localAssistantSend('hi', { fetchImpl: recFetch(() => res(200, 'not-json')), env: ENV });
    assert.equal(rb.code, 'BAD_JSON');
    assert.equal(rb.deliveryState, 'unknown');
    const fetchImpl = recFetch(() => res(200, {}));
    const re = await localAssistantSend('   ', { fetchImpl, env: ENV });
    assert.equal(re.code, 'BLOCKED');
    assert.equal(fetchImpl.calls.length, 0);
  });
});

test('localassistant（declared-only）：history 用 message_id 增量', async () => {
  const pages = [
    res(200, { messages: [{ message_id: 'm-1', content: 'a' }, { message_id: 'm-2', content: 'b' }], next_message_id: 'm-2' }),
    res(200, { messages: [{ message_id: 'm-3', content: 'c' }] }),
  ];
  let i = 0;
  const fetchImpl = recFetch(() => pages[i++]);
  const first = await localAssistantHistory({ fetchImpl, env: ENV });
  assert.equal(first.ok, true);
  assert.equal(first.messages.length, 2);
  assert.equal(first.nextMessageId, 'm-2');
  assert.equal(fetchImpl.calls[0].url, 'https://www.workbuddy.cn/openapi/v2/localassistant/message');
  const second = await localAssistantHistory({ messageId: first.nextMessageId, fetchImpl, env: ENV });
  assert.equal(second.messages.length, 1);
  assert.equal(second.nextMessageId, 'm-3', '无显式游标时回落最后一条的 id');
  assert.match(fetchImpl.calls[1].url, /\/openapi\/v2\/localassistant\/message\?message_id=m-2$/);
});

test('cli（declared-only）：官方无头 CLI 的调用形状、解析与失败码', async (t) => {
  const okJson = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'OK', session_id: 'sess-9' });

  await t.test('exit 0 + JSON → session_id/result，参数形状固定', async () => {
    const spawnImpl = recSpawn(() => fakeChild((child) => {
      child.stdout.emit('data', Buffer.from(okJson));
      child.emit('close', 0, null);
    }));
    const r = await officialCliSend('hi', { spawnImpl, env: CLI_ENV });
    assert.equal(r.ok, true);
    assert.equal(r.via, 'wb-official-cli');
    assert.equal(r.deliveryState, 'confirmed');
    assert.equal(r.sessionId, 'sess-9');
    assert.equal(r.reply, 'OK');
    const call = spawnImpl.calls[0];
    assert.equal(call.bin, 'codebuddy');
    assert.deepEqual(call.args, ['-p', 'hi', '--output-format', 'json', '-y']);
    assert.equal(call.options.env, CLI_ENV);
    assert.equal(JSON.stringify(r).includes('key-secret'), false, '返回值不得回显 key');
  });

  await t.test('数组输出：取 result 消息，session_id/reply 正确', async () => {
    const arrayOut = JSON.stringify([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] },
      { type: 'result', subtype: 'success', is_error: false, result: 'OK', session_id: 'sess-array' },
    ]);
    const spawnImpl = recSpawn(() => fakeChild((child) => {
      child.stdout.emit('data', Buffer.from(arrayOut));
      child.emit('close', 0, null);
    }));
    const r = await officialCliSend('hi', { spawnImpl, env: CLI_ENV });
    assert.equal(r.ok, true);
    assert.equal(r.reply, 'OK');
    assert.equal(r.sessionId, 'sess-array');
    assert.equal(Array.isArray(r.raw), false, 'raw 只保留 result 消息');
  });

  await t.test('--resume 透传会话 id', async () => {
    const spawnImpl = recSpawn(() => fakeChild((child) => {
      child.stdout.emit('data', Buffer.from(okJson));
      child.emit('close', 0, null);
    }));
    await officialCliSend('hi', { spawnImpl, env: CLI_ENV, resume: 'sess-old' });
    assert.deepEqual(spawnImpl.calls[0].args, ['-p', 'hi', '--output-format', 'json', '-y', '--resume', 'sess-old']);
  });

  await t.test('未登录输出 → AUTH_REQUIRED not_sent', async () => {
    const spawnImpl = recSpawn(() => fakeChild((child) => {
      child.stderr.emit('data', Buffer.from('Authentication required. Please use /login command to sign in.'));
      child.emit('close', 1, null);
    }));
    const r = await officialCliSend('hi', { spawnImpl, env: CLI_ENV });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'AUTH_REQUIRED');
    assert.equal(r.deliveryState, 'not_sent');
    assert.match(r.next, /\/login/, '应说明由用户自行登录');
  });

  await t.test('超时 → TIMEOUT unknown 且杀进程', async () => {
    let child = null;
    const spawnImpl = recSpawn(() => { child = fakeChild(); return child; });
    const r = await officialCliSend('hi', { spawnImpl, env: CLI_ENV, timeoutMs: 30 });
    assert.equal(r.code, 'TIMEOUT');
    assert.equal(r.deliveryState, 'unknown');
    assert.equal(child.killed, true);
  });

  await t.test('缺 CODEBUDDY_API_KEY → NO_TOKEN，且不起进程', async () => {
    const spawnImpl = recSpawn(() => fakeChild());
    const r = await officialCliSend('hi', { spawnImpl, env: {} });
    assert.equal(r.code, 'NO_TOKEN');
    assert.equal(spawnImpl.calls.length, 0);
  });

  await t.test('CLI 自登录模式：allowStoredAuth + cliEntry 不需要 API key', async () => {
    const spawnImpl = recSpawn(() => fakeChild((child) => {
      child.stdout.emit('data', Buffer.from(okJson));
      child.emit('close', 0, null);
    }));
    const entry = 'F:/tools/codebuddy-cli/node_modules/@tencent-ai/codebuddy-code/dist/codebuddy.js';
    const r = await officialCliSend('hi', {
      spawnImpl,
      env: { CODEBUDDY_INTERNET_ENVIRONMENT: 'internal' },
      cliEntry: entry,
      allowStoredAuth: true,
    });
    assert.equal(r.ok, true);
    assert.equal(r.sessionId, 'sess-9');
    const call = spawnImpl.calls[0];
    assert.equal(call.bin, process.execPath);
    assert.deepEqual(call.args, [entry, '-p', 'hi', '--output-format', 'json', '-y']);
  });

  await t.test('起不来（error/同步 throw）→ NO_CHANNEL not_sent', async () => {
    const spawnImpl = recSpawn(() => fakeChild((child) => {
      const e = new Error('spawn codebuddy ENOENT');
      e.code = 'ENOENT';
      child.emit('error', e);
    }));
    const r = await officialCliSend('hi', { spawnImpl, env: CLI_ENV });
    assert.equal(r.code, 'NO_CHANNEL');
    assert.equal(r.deliveryState, 'not_sent');

    const throwSpawn = () => { throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' }); };
    const r2 = await officialCliSend('hi', { spawnImpl: throwSpawn, env: CLI_ENV });
    assert.equal(r2.code, 'NO_CHANNEL');
  });

  await t.test('exit 0 非 JSON → 原样回复（confirmed + warning）', async () => {
    const spawnImpl = recSpawn(() => fakeChild((child) => {
      child.stdout.emit('data', Buffer.from('plain answer'));
      child.emit('close', 0, null);
    }));
    const r = await officialCliSend('hi', { spawnImpl, env: CLI_ENV });
    assert.equal(r.ok, true);
    assert.equal(r.deliveryState, 'confirmed');
    assert.equal(r.reply, 'plain answer');
    assert.equal(r.warning, 'non_json_output');
  });

  await t.test('JSON is_error → BLOCKED unknown；非零退出 → BLOCKED unknown', async () => {
    const errSpawn = recSpawn(() => fakeChild((child) => {
      child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', is_error: true, result: 'boom' })));
      child.emit('close', 0, null);
    }));
    const r1 = await officialCliSend('hi', { spawnImpl: errSpawn, env: CLI_ENV });
    assert.equal(r1.code, 'BLOCKED');
    assert.equal(r1.deliveryState, 'unknown');

    const failSpawn = recSpawn(() => fakeChild((child) => {
      child.stderr.emit('data', Buffer.from('boom'));
      child.emit('close', 3, null);
    }));
    const r2 = await officialCliSend('hi', { spawnImpl: failSpawn, env: CLI_ENV });
    assert.equal(r2.code, 'BLOCKED');
    assert.equal(r2.deliveryState, 'unknown');
  });
});

// ── 硬约束修订：L1 适配器保留但默认不启用；两条 CLI 保持 declared-only ──
// 适配器契约（queued/401/5xx/超时/无 token）仍是 declared-only 覆盖；
// 路由侧只证明：official 不在候选、CLI 不路由、gateway/cdp 都失败后入信箱。
const routerOpts = (extra = {}) => ({
  sender: 'tester', timeoutMs: 3000,
  env: { WORKBUDDY_ACCESS_TOKEN: TOKEN },
  ...extra,
});

test('manifest：gateway/cdp 参与 sendWithFallback；L1 与两条 CLI 全部 declared-only', async (t) => {
  withHome(t, 'wb-off-plan-');
  const plan = await planTransport({
    name: 'workbuddy',
    instance: { name: 'workbuddy', kind: 'room-only' },
    probe: false,
  });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.candidates.map((c) => c.transport.id), ['gateway', 'cdp'], 'official/CLI 不进入候选');
  const byId = Object.fromEntries(plan.manifest.transports.map((x) => [x.id, x]));
  assert.equal(byId.gateway.priority, 100);
  assert.equal(byId.cdp.priority, 80);
  assert.ok(byId.cdp.capabilities.includes('deliver'));
  assert.equal(byId['official-localassistant'].priority, 20, 'L1 优先级让位给 L2/L3');
  assert.equal(byId['official-localassistant'].capabilities.includes('deliver'), false, 'L1 默认不启用');
  assert.equal(byId['official-localassistant'].metadata.adapter, 'wb-official');
  assert.equal(byId['official-localassistant'].metadata.transport, 'localassistant');
  assert.equal(byId['official-localassistant'].metadata.wiring, 'declared-only');
  for (const id of ['cli', 'official-cli']) {
    assert.equal(byId[id].capabilities.includes('deliver'), false, `${id} 保持 declared-only`);
    assert.equal(byId[id].metadata.wiring, 'declared-only');
  }
});

test('route-status：L1 与 CLI 不出现在候选，不因有适配器标 attemptable/reachable', async (t) => {
  withHome(t, 'wb-off-route-');
  const st = await routeStatus('workbuddy', {
    instance: { name: 'workbuddy', kind: 'room-only' },
    probeTimeoutMs: 500,
    discoverGateway: async () => { const e = new Error('no pipe'); e.code = 'NO_CHANNEL'; throw e; },
    // 测试不连真实 9223：CDP 探测注入确定性失败。
    cdpProbe: async () => ({ ok: false, via: 'wb-cdp', code: 'CDP_UNAVAILABLE', message: 'CDP 9223 不可达（测试注入）' }),
  });
  assert.deepEqual(st.routes.map((r) => r.id), ['gateway', 'cdp'], '投递候选是 gateway/cdp');
  assert.equal(st.routes.some((r) => r.adapter === 'wb-official'), false, 'L1 不得因有适配器被标成可尝试');
  assert.equal(st.routes.some((r) => r.adapter === 'wb-cli'), false, 'CLI 不路由');
  assert.equal(st.pushable, false, '没有活动会话时无可证实通道');
});

test('router：gateway/cdp 都未出去 → 入信箱；L1 不发请求、CLI 不起进程', async (t) => {
  const home = withHome(t, 'wb-off-declared-');
  const gw = gatewayDown();
  const cli = cliRecorder();
  const fetchImpl = recFetch(() => res(200, { message_id: 'la-1' }));
  const r = await sendWithFallback('workbuddy', { text: 'hi', requestId: 'wb-off-1' }, routerOpts({
    fetchImpl, exec: gw.fn, cliExec: cli.fn, cdp: cdpDown(),
  }));
  assert.equal(r.ok, true);
  assert.equal(r.queued, true);
  assert.equal(r.delivered, false);
  assert.deepEqual(r.attempts.map((a) => a.transport), ['gateway', 'cdp', 'mailbox']);
  assert.equal(fetchImpl.calls.length, 0, 'L1 不启用，不得发请求');
  assert.equal(cli.calls.length, 0, 'CLI declared-only，不得起进程');
  const lines = mailboxLines(home);
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).msgId, 'wb-off-1');
});

test('适配器（declared-only）：无 token → NO_TOKEN 且不发请求', async () => {
  const fetchImpl = recFetch(() => res(200, {}));
  const r = await localAssistantSend('hi', { fetchImpl, env: {} });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'NO_TOKEN');
  assert.equal(r.deliveryState, 'not_sent');
  assert.equal(fetchImpl.calls.length, 0);
});