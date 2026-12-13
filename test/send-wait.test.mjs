// link send --wait 验收：在同一个终端/后台任务里「先发 durable 信，再等自己的回信」。
// 覆盖：回复先于 wait 挂载到达、等待中到达、无关来信不提前结束、只有无关信＝超时、
//       对方会话与回信会话不同 ID 不串、身份缺失/回信会话不明时不发信、信箱写失败不进入等待、
//       CLI 的退出码（回信 0 / 超时 1）与 durable 落盘事实（from/fromSession/meta.mustWake）。
// 全部跑在临时 AGENT_LINK_HOME，不碰真实信箱、registry 与台账。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LINK = path.join(REPO, 'link.mjs');

const prevHome = process.env.AGENT_LINK_HOME;
const prevTree = process.env.AGENT_LINK_TREE_HOME;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-send-wait-'));
const treeHome = path.join(home, 'project-tree');
process.env.AGENT_LINK_HOME = home;
process.env.AGENT_LINK_TREE_HOME = treeHome;
fs.mkdirSync(path.join(home, 'mailbox'), { recursive: true });

const mb = await import('#delivery/mailbox.mjs');
const reg = await import('#core/registry.mjs');
const sw = await import('#delivery/send-wait.mjs');

test.after(() => {
  if (prevHome == null) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prevHome;
  if (prevTree == null) delete process.env.AGENT_LINK_TREE_HOME; else process.env.AGENT_LINK_TREE_HOME = prevTree;
  fs.rmSync(home, { recursive: true, force: true });
});

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const emptyEnv = {};

function cliEnv() {
  const env = { ...process.env, AGENT_LINK_HOME: home, AGENT_LINK_TREE_HOME: treeHome };
  delete env.AGENT_LINK_SESSION_ID;
  delete env.AGENT_LINK_INSTANCE_NAME;
  return env;
}

function cli(args) {
  const r = spawnSync(process.execPath, [LINK, ...args], { cwd: REPO, env: cliEnv(), encoding: 'utf8', timeout: 60000 });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* 断言里会看到 stdout */ }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

function cliAsync(args) {
  const child = spawn(process.execPath, [LINK, ...args], { cwd: REPO, env: cliEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const done = new Promise((resolve) => child.on('close', (code) => {
    let json = null;
    try { json = JSON.parse(stdout); } catch { /* 断言里会看到 stdout */ }
    resolve({ status: code, stdout, stderr, json });
  }));
  return { child, done };
}

async function waitFor(pred, ms = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (pred()) return true;
    await delay(50);
  }
  return false;
}

function acceptedSend(extra = {}) {
  return async () => ({ ok: true, delivered: false, queued: true, via: 'mailbox', deliveryState: 'queued', message: { seq: 1 }, path: 'stub', ...extra });
}

test('回复在 wait 挂载前就到：基线取发信前 maxSeq，旧信不当回复', async () => {
  const me = 'sw-early';
  const peer = 'sw-early-peer';
  await mb.deliver({ from: peer, to: me, toSession: 'm1', text: '发信前就有的旧信' });
  const calls = [];
  const deliver = async (msg) => {
    // 对方收到后立刻回，回复早于 wait 挂载
    await mb.deliver({ from: peer, to: me, toSession: 'm1', text: '回复先到' });
    calls.push(msg);
    return { ok: true, delivered: false, queued: true, via: 'mailbox', deliveryState: 'queued' };
  };
  const r = await sw.sendAndWait({
    to: peer, text: '问题', toSession: 'p1', replyName: me, replySession: 'm1', timeoutMs: 5000, deps: { deliver },
  });
  assert.equal(r.ok, true, JSON.stringify(r.error || {}));
  assert.equal(r.sent, true);
  assert.equal(r.reply.text, '回复先到');
  assert.equal(r.reply.count, 1, '只交付目标回信，旧信不混进 reply');
  assert.equal(r.wait.initialBaseline, 1, '基线是发信前自己信箱的最大 seq');
  assert.equal(r.wait.segments, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].to, peer);
  assert.equal(calls[0].toSession, 'p1', 'toSession 是对方收信会话');
  assert.equal(calls[0].from, me);
  assert.equal(calls[0].fromSession, 'm1', 'fromSession 让自己的回信有确切地址');
  assert.deepEqual(calls[0].meta, { mustWake: true });
});

test('等待中收到目标回复：分段等待里被 watcher 唤醒', async () => {
  const me = 'sw-live';
  const peer = 'sw-live-peer';
  const deliver = async () => {
    setTimeout(() => { mb.deliver({ from: peer, to: me, toSession: 'm1', text: '等待中回来' }); }, 200);
    return { ok: true, queued: true, via: 'mailbox' };
  };
  const r = await sw.sendAndWait({
    to: peer, text: '问题', toSession: 'p1', replyName: me, replySession: 'm1', timeoutMs: 20000, deps: { deliver },
  });
  assert.equal(r.ok, true, JSON.stringify(r.error || {}));
  assert.equal(r.reply.text, '等待中回来');
  assert.equal(r.reply.count, 1);
  assert.equal(r.wait.timedOut, false);
  assert.ok(r.wait.elapsedMs >= 150, `应该真的等了，实际 ${r.wait.elapsedMs}ms`);
});

test('先有无关来信、目标稍后回复：无关信不提前结束等待', async () => {
  const me = 'sw-noise';
  const peer = 'sw-noise-peer';
  const noise = 'sw-noise-stranger';
  const deliver = async () => {
    setTimeout(() => { mb.deliver({ from: noise, to: me, toSession: 'm1', text: '无关来信' }); }, 150);
    setTimeout(() => { mb.deliver({ from: peer, to: me, toSession: 'm1', text: '目标回信' }); }, 450);
    return { ok: true, queued: true, via: 'mailbox' };
  };
  const r = await sw.sendAndWait({
    to: peer, text: '问题', toSession: 'p1', replyName: me, replySession: 'm1', timeoutMs: 20000, deps: { deliver },
  });
  assert.equal(r.ok, true, JSON.stringify(r.error || {}));
  assert.equal(r.reply.text, '目标回信', '只认 from=--to 的回信');
  assert.equal(r.reply.count, 1);
  assert.equal(r.other.count, 1, '无关来信只报条数');
  assert.deepEqual(r.other.from, [noise]);
  assert.ok(r.wait.elapsedMs >= 400, '无关信到达后继续等，没被当成回执');
  // 无关信仍在信箱里，没被吞
  const page = mb.inbox({ name: me, sessionId: 'm1', since: 0, limit: 50 });
  assert.deepEqual(page.messages.map((m) => m.text), ['无关来信', '目标回信']);
});

test('只收到无关来信：仍报 WAIT_TIMEOUT，不推进读游标、不当回执', async () => {
  const me = 'sw-onlynoise';
  const peer = 'sw-onlynoise-peer';
  const deliver = async () => {
    setTimeout(() => { mb.deliver({ from: 'sw-someone-else', to: me, toSession: 'm1', text: '不是找你的' }); }, 100);
    return { ok: true, queued: true, via: 'mailbox' };
  };
  const r = await sw.sendAndWait({
    to: peer, text: '问题', toSession: 'p1', replyName: me, replySession: 'm1', timeoutMs: 700, deps: { deliver },
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'WAIT_TIMEOUT');
  assert.equal(r.wait.timedOut, true);
  assert.equal(r.sent, true, '信确实发出去了，只是没等到回信');
  assert.equal(r.reply, null);
  assert.equal(r.other.count, 1);
  assert.equal(mb.readCursor(me, 'm1'), 0, '无关信没交给调用方，不许推进读游标');
  assert.equal(fs.existsSync(mb.inboxCursorPath(me, 'm1')), false);
  assert.equal(r.observedRecorded, undefined, '超时路径不谈 observed');
});

test('纯超时：WAIT_TIMEOUT + 基线/段数如实报', async () => {
  const r = await sw.sendAndWait({
    to: 'sw-nobody', text: '问题', toSession: 'p1', replyName: 'sw-timeout-me', replySession: 'm1', timeoutMs: 300, deps: { deliver: acceptedSend() },
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'WAIT_TIMEOUT');
  assert.equal(r.wait.timedOut, true);
  assert.equal(r.wait.initialBaseline, 0);
  assert.ok(r.wait.segments >= 1);
  assert.ok(r.wait.elapsedMs >= 250);
});

test('对方会话与回信会话不同 ID 不串：同实例 m2 的来信不算 m1 的回信', async () => {
  const me = 'sw-room';
  const peer = 'sw-room-peer';
  reg.registerAgent({ name: me, sessionId: 'm1' });
  reg.registerAgent({ name: me, sessionId: 'm2' });
  const deliver = async () => {
    setTimeout(() => { mb.deliver({ from: peer, to: me, toSession: 'm2', text: '发给 m2 的信' }); }, 100);
    setTimeout(() => { mb.deliver({ from: peer, to: me, toSession: 'm1', text: '发给 m1 的回信' }); }, 400);
    return { ok: true, queued: true, via: 'mailbox' };
  };
  const r = await sw.sendAndWait({
    to: peer, text: '问题', toSession: 'p1', replyName: me, replySession: 'm1', timeoutMs: 20000, deps: { deliver },
  });
  assert.equal(r.ok, true, JSON.stringify(r.error || {}));
  assert.equal(r.reply.text, '发给 m1 的回信');
  assert.ok(r.wait.elapsedMs >= 350, 'm2 的来信没有提前结束等待');
  assert.equal(r.other, undefined, '另一个 endpoint 的信不进这次等待的视图');
  assert.deepEqual(mb.inbox({ name: me, sessionId: 'm2', since: 0 }).messages.map((m) => m.text), ['发给 m2 的信']);
});

test('身份缺失：发信前 BAD_INPUT，一个字节都不写信箱', async () => {
  let delivered = 0;
  const deliver = async () => { delivered += 1; return { ok: true, queued: true }; };
  const r = await sw.sendAndWait({
    to: 'sw-anon-peer', text: '问题', toSession: 'p1', replySession: 'm1', timeoutMs: 500, env: emptyEnv, deps: { deliver },
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'BAD_INPUT');
  assert.match(r.error.message, /回信身份/);
  assert.equal(r.sent, false);
  assert.equal(delivered, 0, '身份不足时不许先发出去');
  assert.equal(fs.existsSync(mb.sessionFileFor('sw-anon-peer', 'p1')), false);
});

test('多会话实例不给 --reply-session：发信前 BAD_INPUT，不猜实例级信箱', async () => {
  const me = 'sw-multi';
  reg.registerAgent({ name: me, sessionId: 'a1' });
  reg.registerAgent({ name: me, sessionId: 'a2' });
  let delivered = 0;
  const deliver = async () => { delivered += 1; return { ok: true, queued: true }; };
  const r = await sw.sendAndWait({
    to: 'sw-multi-peer', text: '问题', toSession: 'p1', replyName: me, timeoutMs: 500, env: emptyEnv, deps: { deliver },
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'BAD_INPUT');
  assert.equal(r.wait.skipped, true);
  assert.match(r.error.message, /2 个会话/);
  assert.equal(delivered, 0);
});

test('信箱写入失败：不进入等待，直接返回失败', async () => {
  let waited = 0;
  const deliver = async () => ({ ok: false, error: { code: 'AMBIGUOUS_RECIPIENT', message: '对方有多个会话', next: '带 --to-session' } });
  const wait = async () => { waited += 1; return { ok: true, messages: [], timedOut: true }; };
  const r = await sw.sendAndWait({
    to: 'sw-amb-peer', text: '问题', replyName: 'sw-amb-me', replySession: 'm1', timeoutMs: 5000, deps: { deliver, wait },
  });
  assert.equal(r.ok, false);
  assert.equal(r.sent, false);
  assert.equal(r.error.code, 'AMBIGUOUS_RECIPIENT');
  assert.equal(r.wait.skipped, true);
  assert.equal(r.wait.reason, 'deliver-failed');
  assert.equal(waited, 0, '没落盘就不许等');
});

test('超过 600 秒显式拒绝，不静默截断', async () => {
  let delivered = 0;
  const deliver = async () => { delivered += 1; return { ok: true, queued: true }; };
  const r = await sw.sendAndWait({
    to: 'sw-long-peer', text: '问题', replyName: 'sw-long-me', replySession: 'm1', timeoutMs: 600001, deps: { deliver },
  });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'BAD_INPUT');
  assert.match(r.error.message, /超过上限/);
  assert.equal(delivered, 0);
});

test('CLI：缺 --reply 身份 → exit 1 + BAD_INPUT，且没写信箱', () => {
  const peer = 'cli-fail-peer';
  const r = cli(['send', '--to', peer, '--to-session', 'p1', '--text', '问题', '--wait', '1']);
  assert.equal(r.status, 1, r.stderr || r.stdout);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.error.code, 'BAD_INPUT');
  assert.equal(fs.existsSync(mb.sessionFileFor(peer, 'p1')), false, '身份不足时不许先发出去');
});

test('CLI：--wait 超过上限 → BAD_INPUT，不发起投递', () => {
  const peer = 'cli-long-peer';
  const r = cli(['send', '--to', peer, '--to-session', 'p1', '--text', '问题', '--wait', '601', '--reply-name', 'cli-long-me', '--reply-session', 'm1']);
  assert.equal(r.status, 1, r.stderr || r.stdout);
  assert.equal(r.json.error.code, 'BAD_INPUT');
  assert.match(r.json.error.message, /600/);
  assert.equal(fs.existsSync(mb.sessionFileFor(peer, 'p1')), false);
});

test('CLI：--wait 等到目标回信 → exit 0，输出回复正文，对方信箱里有 durable 信封', async () => {
  const peer = 'cli-ok-peer';
  const me = 'cli-ok-me';
  const peerFile = mb.sessionFileFor(peer, 'p1');
  const { done } = cliAsync([
    'send', '--to', peer, '--to-session', 'p1', '--text', '请回答',
    '--wait', '20', '--reply-name', me, '--reply-session', 'm1', '--json',
  ]);
  const wrote = await waitFor(() => fs.existsSync(peerFile));
  assert.equal(wrote, true, '对方信箱里要出现 durable 请求');
  await delay(120);
  await mb.deliver({ from: peer, to: me, toSession: 'm1', text: 'CLI 收到的回复' });
  const r = await done;
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.sent, true);
  assert.equal(r.json.reply.text, 'CLI 收到的回复');
  assert.equal(r.json.observedRecorded, false, '默认不推进 observed、不自动 ack');

  const rows = fs.readFileSync(peerFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const row = rows.find((x) => x.text === '请回答');
  assert.ok(row, '请求必须真的落在对方信箱');
  assert.equal(row.from, me);
  assert.equal(row.fromSession, 'm1', 'fromSession 让对方的回信有确切地址');
  assert.equal(row.toSession, 'p1');
  assert.deepEqual(row.meta, { mustWake: true }, '默认 meta.mustWake=true；--no-wake 才关');
  assert.equal(typeof r.json.wake.attempted, 'boolean', '默认会尝试一次定向提醒');
  assert.equal(r.json.wake.attempted, true);
  assert.equal(r.json.wake.ok, false, '这里没有真桥：提醒失败但信照样在信箱');
  const rows2 = rowsOf(peerFile);
  assert.equal(rows2.length, 1, '提醒不许在对方信箱留第二条（fallback:false）');
  assert.ok(!rows2.some((x) => String(x.text).includes('未读')), '提醒正文不进 durable 信箱');
});

test('CLI：--wait 超时 → exit 非零 + WAIT_TIMEOUT，信仍在对方信箱', async () => {
  const peer = 'cli-timeout-peer';
  const peerFile = mb.sessionFileFor(peer, 'p1');
  const r = cli(['send', '--to', peer, '--to-session', 'p1', '--text', '没人回', '--wait', '1', '--reply-name', 'cli-timeout-me', '--reply-session', 'm1']);
  assert.equal(r.status, 1, r.stderr || r.stdout);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.error.code, 'WAIT_TIMEOUT');
  assert.equal(r.json.wait.timedOut, true);
  assert.equal(r.json.sent, true);
  assert.ok(fs.existsSync(peerFile), '超时不代表没发出去：事实是已落对方信箱');
});

// ---- 定向提醒（wake）：目标无常驻 mail-waker 时也让它知道自己有信 ----

function rowsOf(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('notify 注入后发一次定向提醒：正文不含原请求、wake.ok 如实落诊断', async () => {
  const me = 'sw-wake-me';
  const peer = 'sw-wake-peer';
  const secret = '这段请求正文绝不能通过桥再发一遍';
  const calls = [];
  let sentMeta = null;
  const deliver = async (msg) => {
    sentMeta = msg.meta;
    return { ok: true, delivered: false, queued: true, via: 'mailbox', message: { seq: 1, msgId: 'msg_wake_fixed_1' } };
  };
  const notify = async (req) => {
    calls.push(req);
    return { ok: true, via: 'wb-gateway', mode: 'queue', receipt: { id: 'r-1' } };
  };
  const r = await sw.sendAndWait({
    to: peer, text: secret, toSession: 'p1', replyName: me, replySession: 'm1', timeoutMs: 400, deps: { deliver, notify },
  });
  assert.equal(calls.length, 1, '一次调用只提醒一次');
  const req = calls[0];
  assert.equal(req.to, peer);
  assert.equal(req.toSession, 'p1');
  assert.equal(req.from, me);
  assert.equal(req.fromSession, 'm1');
  assert.ok(!req.text.includes(secret), '提醒正文不许复述原请求');
  assert.ok(!req.text.includes('这段请求'), '正文零重复：连片段都不带');
  assert.match(req.text, /1 封未读/);
  assert.match(req.text, new RegExp(`${me}/${'m1'}`), '提醒里给出回信地址');
  assert.match(req.text, /正文未注入/);
  assert.ok(req.requestId.startsWith('wake-'), `requestId 由 msgId 派生：${req.requestId}`);
  assert.ok(!/[^A-Za-z0-9._:\-@]/.test(req.requestId.slice(5)), 'requestId 只含安全字符');
  assert.deepEqual(sentMeta, { mustWake: true }, 'mustWake 仍保留：常驻 waker 在跑时是兜底');
  assert.equal(r.sent, true);
  assert.equal(r.wake.attempted, true);
  assert.equal(r.wake.ok, true);
  assert.equal(r.wake.via, 'wb-gateway');
  assert.equal(r.wake.mode, 'queue');
  assert.deepEqual(r.wake.receipt, { id: 'r-1' });
  assert.equal(r.error.code, 'WAIT_TIMEOUT', '叫醒了但没人回，仍按超时收尾');
});

test('提醒失败不改写 durable 事实：sent 仍为 true，继续等并按截止超时', async () => {
  const notify = async () => ({ ok: false, error: { code: 'BRIDGE_DOWN', message: '网关 127.0.0.1:8790 连不上' } });
  const r = await sw.sendAndWait({
    to: 'sw-wakefail-peer', text: '还是没人回', toSession: 'p1', replyName: 'sw-wakefail-me', replySession: 'm1',
    timeoutMs: 300, deps: { deliver: acceptedSend(), notify },
  });
  assert.equal(r.sent, true, '提醒失败不代表没发信');
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'WAIT_TIMEOUT');
  assert.equal(r.wake.attempted, true);
  assert.equal(r.wake.ok, false);
  assert.equal(r.wake.code, 'BRIDGE_DOWN');
  assert.match(r.wake.message, /连不上/);
  assert.ok(r.wait.timedOut);
  assert.ok(r.wait.elapsedMs >= 250, '提醒失败后仍在等，不是立刻返回');
  assert.match(r.error.message, /没叫醒/, '超时错误要能看出「信已落盘，但没叫醒」');
  assert.match(r.error.message, /信已落对方信箱/);
});

test('notify 抛异常：当成提醒失败，不冒泡、不中断等待', async () => {
  const notify = async () => { throw new Error('bridge exploded'); };
  const r = await sw.sendAndWait({
    to: 'sw-wakethrow-peer', text: '问题', replyName: 'sw-wakethrow-me', replySession: 'm1',
    timeoutMs: 200, deps: { deliver: acceptedSend(), notify },
  });
  assert.equal(r.sent, true);
  assert.equal(r.error.code, 'WAIT_TIMEOUT');
  assert.equal(r.wake.attempted, true);
  assert.equal(r.wake.ok, false);
  assert.equal(r.wake.code, 'WAKE_FAILED');
  assert.match(r.wake.message, /bridge exploded/);
});

test('提醒成功也不改变等待：只提醒一次，回信仍靠自己的信箱', async () => {
  const me = 'sw-wakeonce-me';
  const peer = 'sw-wakeonce-peer';
  let notifyCalls = 0;
  const deliver = async () => {
    setTimeout(() => { mb.deliver({ from: peer, to: me, toSession: 'm1', text: '叫醒后回来的' }); }, 250);
    return { ok: true, queued: true, via: 'mailbox' };
  };
  const notify = async () => { notifyCalls += 1; return { ok: true, via: 'wb-gateway' }; };
  const r = await sw.sendAndWait({
    to: peer, text: '问题', toSession: 'p1', replyName: me, replySession: 'm1', timeoutMs: 20000, deps: { deliver, notify },
  });
  assert.equal(r.ok, true, JSON.stringify(r.error || {}));
  assert.equal(r.reply.text, '叫醒后回来的');
  assert.equal(notifyCalls, 1, '分段等待不重发提醒');
  assert.equal(r.wake.ok, true);
  assert.equal(r.wake.attempted, true);
});

test('--no-wake（mustWake=false）：不写 meta.mustWake，也不调 notify', async () => {
  let notifyCalls = 0;
  let sentMeta = 'unset';
  const deliver = async (msg) => {
    sentMeta = msg.meta;
    return { ok: true, queued: true, via: 'mailbox' };
  };
  const r = await sw.sendAndWait({
    to: 'sw-nowake-peer', text: '问题', replyName: 'sw-nowake-me', replySession: 'm1', timeoutMs: 150,
    mustWake: false,
    deps: { deliver, notify: async () => { notifyCalls += 1; return { ok: true }; } },
  });
  assert.equal(notifyCalls, 0, '--no-wake 不许叫醒');
  assert.equal(sentMeta, null, '--no-wake 不写 meta.mustWake');
  assert.equal(r.sent, true, '信照旧 durable 落盘');
  assert.equal(r.error.code, 'WAIT_TIMEOUT');
  assert.equal(r.wake.attempted, false);
  assert.equal(r.wake.code, 'WAKE_DISABLED');
});

test('没注入 notify：wake 报 NOTIFY_NOT_INJECTED，等待行为不变', async () => {
  const r = await sw.sendAndWait({
    to: 'sw-nonotify-peer', text: '问题', replyName: 'sw-nonotify-me', replySession: 'm1', timeoutMs: 150, deps: { deliver: acceptedSend() },
  });
  assert.equal(r.sent, true);
  assert.equal(r.wake.attempted, false);
  assert.equal(r.wake.ok, false);
  assert.equal(r.wake.code, 'NOTIFY_NOT_INJECTED');
  assert.equal(r.error.code, 'WAIT_TIMEOUT');
});

test('提醒的 requestId 由 durable msgId 派生：同一封信重试得到同一个 id', async () => {
  const ids = [];
  const deliver = async () => ({ ok: true, queued: true, via: 'mailbox', message: { seq: 3, msgId: 'msg_retry:abc/1' } });
  for (let i = 0; i < 2; i += 1) {
    await sw.sendAndWait({
      to: 'sw-retry-peer', text: '问题', toSession: 'p1', msgId: 'msg_retry:abc/1', replyName: 'sw-retry-me', replySession: 'm1',
      timeoutMs: 100,
      deps: { deliver, notify: async (req) => { ids.push(req.requestId); return { ok: true, via: 'wb-gateway' }; } },
    });
  }
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1], '重试同一个 msgId 必须复用同一个 requestId 才能去重');
  assert.equal(ids[0], 'wake-msg_retry:abc-1', '派生 id 只留安全字符');
  assert.equal(sw.wakeRequestIdOf({ msgId: 'a b', from: 'x', to: 'y' }), 'wake-a-b');
  assert.equal(sw.buildWakeNotice({ from: 'x' }), '[Agent Link] 你有 1 封未读，请读取自己的信箱后回复 x；正文未注入。');
});

test('CLI：--no-wake → wake.attempted=false，对方信箱无 meta.mustWake 也没有第二条通知', async () => {
  const peer = 'cli-nowake-peer';
  const peerFile = mb.sessionFileFor(peer, 'p1');
  const r = cli(['send', '--to', peer, '--to-session', 'p1', '--text', '别叫醒', '--wait', '1',
    '--reply-name', 'cli-nowake-me', '--reply-session', 'm1', '--no-wake']);
  assert.equal(r.status, 1, r.stderr || r.stdout);
  assert.equal(r.json.sent, true);
  assert.equal(r.json.wake.attempted, false);
  assert.equal(r.json.wake.code, 'WAKE_DISABLED');
  const rows = rowsOf(peerFile);
  assert.equal(rows.length, 1, '只有那封 durable 请求，没有提醒副本');
  assert.equal(rows[0].meta, null);
  assert.equal(rows[0].text, '别叫醒');
});
