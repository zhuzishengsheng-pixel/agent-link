// wb-notify 隔离实测：纯函数 + 读取游标 + 守护端到端（干跑 seam，绝不碰真 WorkBuddy）。
// 全程隔离 AGENT_LINK_HOME / AGENT_LINK_WB_HOME；无活会话路径用 DRY_RUN=fail 模拟，不依赖真网关。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { computePending, buildNudge, scanSessions } from '#delivery/wb-notify.mjs';
import { deliver, inbox, recordReadCursor, readCursor, inboxCursorPath } from '#delivery/mailbox.mjs';
import { registerAgent } from '#core/registry.mjs';

// 待办按会话算：本组固定一个会话 id，注册到 registry 后投「会话级信箱」。
const SID = 'sess-wb-test';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(REPO, 'delivery', 'wb-notify.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmpHome(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
async function seedMail(home, n, { fyi = false, instanceLevel = false, alreadyRegistered = false } = {}) {
  const prev = process.env.AGENT_LINK_HOME;
  process.env.AGENT_LINK_HOME = home;
  try {
    // instanceLevel=true：只铺实例级信箱（游标基线测试用，不注册会话，否则实例级口径会变）。
    if (!instanceLevel && !alreadyRegistered) registerAgent({ name: 'workbuddy', sessionId: SID });
    // 待办必须指定会话：注册后投会话级信箱（实例级没有对象，不知道该谁处理）。
    for (let i = 0; i < n; i++) {
      const base = { from: 'win-sec', to: 'workbuddy', text: `msg ${i + 1}` };
      if (instanceLevel) { await deliver(base); continue; }
      await deliver({
        ...base, toSession: SID,
        meta: fyi
          ? { tag: 'STATUS' }
          : { intent: 'action', expectedAction: '读并回复', doneWhen: '回过信' },
      });
    }
  } finally { if (prev === undefined) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prev; }
}
function readAudit(home) {
  try { return fs.readFileSync(path.join(home, 'log', 'wb-notify-audit.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)); }
  catch { return []; }
}
async function waitFor(fn, timeoutMs, label) {
  const t0 = Date.now();
  for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > timeoutMs) throw new Error(`等待超时：${label}`); await sleep(80); }
}
function spawnWatcher(home, wbHomeDir, extraEnv = {}) {
  const logFile = path.join(home, 'log', 'wb-notify.log');
  fs.mkdirSync(path.join(home, 'log'), { recursive: true });
  const fd = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [SCRIPT, '--watch'], {
    cwd: REPO, detached: true, windowsHide: true, stdio: ['ignore', fd, fd],
    env: {
      ...process.env, AGENT_LINK_HOME: home, AGENT_LINK_WB_HOME: wbHomeDir,
      AGENT_LINK_WB_NOTIFY_DEBOUNCE_MS: '120',
      AGENT_LINK_WB_NOTIFY_RETRY_WINDOW_MS: '1500',
      AGENT_LINK_WB_NOTIFY_RETRY_STEP_MS: '300',
      AGENT_LINK_WB_NOTIFY_DEDUP_MS: '60000',
      // 测试默认禁用冷却期：本组关心指纹防重，冷却期由单独用例覆盖。
      AGENT_LINK_WB_NOTIFY_COOLDOWN_MS: '0',
      ...extraEnv,
    },
  });
  child.unref();
  try { fs.closeSync(fd); } catch { /* 父进程侧关掉句柄，子进程已继承 */ }
  return { child, logFile };
}
function makeWbHome() {
  const wb = tmpHome('wb-home-');
  const sess = path.join(wb, 'sess-aaaa');
  fs.mkdirSync(sess, { recursive: true });
  fs.writeFileSync(path.join(sess, 'sidebar-list-snapshot.json'), JSON.stringify({ version: 3, items: [{ id: 'c1', state: 'idle' }] }));
  return { wb, sidebar: path.join(sess, 'sidebar-list-snapshot.json') };
}

test('纯函数：未读数 / 提醒正文 / 会话扫描', async (t) => {
  await t.test('computePending 取差且不为负', () => {
    assert.equal(computePending(10, 4), 6);
    assert.equal(computePending(4, 10), 0);
    assert.equal(computePending(0, 0), 0);
    assert.equal(computePending('7', '2'), 5);
  });
  await t.test('buildNudge 带 [COORD]、条数、link_inbox 指引', () => {
    const s = buildNudge(3, 'win-main');
    assert.ok(s.startsWith('[COORD]'));
    assert.ok(s.includes('3 条未读'));
    assert.ok(s.includes('win-main'));
    assert.ok(s.includes('link_inbox'));
  });
  await t.test('scanSessions 只收带 sidebar 快照的会话目录', () => {
    const { wb } = makeWbHome();
    fs.mkdirSync(path.join(wb, 'no-snapshot'), { recursive: true });
    const found = scanSessions(wb);
    assert.equal(found.length, 1);
    assert.ok(found[0].endsWith('sidebar-list-snapshot.json'));
    fs.rmSync(wb, { recursive: true, force: true });
  });
});

test('读取游标：只前进、坏名忽略、缺省 0', async (t) => {
  const home = tmpHome('wb-cursor-');
  const prev = process.env.AGENT_LINK_HOME;
  process.env.AGENT_LINK_HOME = home;
  try {
    // 游标以信箱真实 maxSeq 为顶，所以先铺 9 封再测推进（正文不入 wb-notify，只是基线）。
    await seedMail(home, 9, { instanceLevel: true });
    await t.test('缺省游标 0', () => assert.equal(readCursor('workbuddy'), 0));
    await t.test('记录后前进', async () => { await recordReadCursor('workbuddy', 5); assert.equal(readCursor('workbuddy'), 5); });
    await t.test(' smaller 不回退', async () => { await recordReadCursor('workbuddy', 3); assert.equal(readCursor('workbuddy'), 5); });
    await t.test('更大继续前进', async () => { await recordReadCursor('workbuddy', 9); assert.equal(readCursor('workbuddy'), 9); });
    await t.test('坏名不写不读', async () => { const r = await recordReadCursor('../evil', 1); assert.equal(r.persisted, false); assert.equal(readCursor('../evil'), 0); assert.equal(fs.existsSync(inboxCursorPath('../evil')), false); });
  } finally {
    if (prev === undefined) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('守护端到端·成功路径：新消息→提醒；读取后→idle；再来→只提醒新增', { timeout: 30000 }, async () => {
  const home = tmpHome('wb-e2e-ok-');
  const { wb, sidebar } = makeWbHome();
  await seedMail(home, 2);
  const { child } = spawnWatcher(home, wb, { AGENT_LINK_WB_NOTIFY_DRY_RUN: '1' });
  try {
    const first = await waitFor(() => readAudit(home).find((r) => r.action === 'nudged'), 15000, '首次提醒');
    assert.equal(first.pending, 2);

    // 模拟 WorkBuddy 自己读了信箱：**会话级**游标前进到 2 → 触发会话活动 → 应判 idle（无未读）
    const prev = process.env.AGENT_LINK_HOME; process.env.AGENT_LINK_HOME = home;
    try { await recordReadCursor('workbuddy', 2, { sessionId: SID }); } finally { if (prev === undefined) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prev; }
    fs.writeFileSync(sidebar, JSON.stringify({ version: 3, items: [{ id: 'c1', state: 'running' }] }));
    await waitFor(() => readAudit(home).some((r) => r.action === 'idle' && r.pending === 0), 15000, '读取后 idle');

    // 第三条消息进来 → 只提醒新增的 1 条（total 3 − cursor 2）
    await seedMail(home, 1, { alreadyRegistered: true });
    const second = await waitFor(() => readAudit(home).filter((r) => r.action === 'nudged').length >= 2, 15000, '第二次提醒');
    const nudges = readAudit(home).filter((r) => r.action === 'nudged');
    assert.equal(nudges[nudges.length - 1].pending, 1);
  } finally {
    try { process.kill(child.pid); } catch { /* 已退出 */ }
    await sleep(300);
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(wb, { recursive: true, force: true });
  }
});

test('守护端到端·无活会话：有限重试后 deferred，停止不轮询', { timeout: 30000 }, async () => {
  const home = tmpHome('wb-e2e-nosess-');
  const { wb } = makeWbHome();
  await seedMail(home, 1);
  const { child } = spawnWatcher(home, wb, { AGENT_LINK_WB_NOTIFY_DRY_RUN: 'fail' });
  try {
    await waitFor(() => readAudit(home).some((r) => r.action === 'deferred'), 15000, '无活会话直接 deferred');
    // 新契约：守护不碰 UI，无活会话连尝试注入都不做（不该有 no-session/cdp 记录）。
    assert.equal(readAudit(home).some((r) => r.action === 'no-session'), false, '不应尝试冷投');
    const countAtDeferred = readAudit(home).filter((r) => r.action === 'deferred').length;
    await sleep(1000); // > 重试间隔 300ms 的若干倍
    const countLater = readAudit(home).filter((r) => r.action === 'deferred').length;
    assert.equal(countLater, countAtDeferred, 'deferred 后不应继续重试');
    assert.ok(countAtDeferred >= 1 && countAtDeferred <= 2, `只应记一次 deferred，实际 ${countAtDeferred}`);
  } finally {
    try { process.kill(child.pid); } catch { /* 已退出 */ }
    await sleep(300);
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(wb, { recursive: true, force: true });
  }
});

test('防重闸：同一批未读只提醒一次；冷却期内新消息也不重复注入', { timeout: 30000 }, async () => {
  const home = tmpHome('wb-e2e-guard-');
  const { wb, sidebar } = makeWbHome();
  await seedMail(home, 2);
  // 冷却期 60s：验证同一指纹 SAME_BATCH + 新指纹 COOLDOWN 两条拦截路径。
  const { child } = spawnWatcher(home, wb, { AGENT_LINK_WB_NOTIFY_DRY_RUN: '1', AGENT_LINK_WB_NOTIFY_COOLDOWN_MS: '60000' });
  try {
    await waitFor(() => readAudit(home).find((r) => r.action === 'nudged'), 15000, '首次提醒');
    // 等防抖窗口过后，用会话活动反复触发：同一指纹必须被 SAME_BATCH 拦下，绝不再注入。
    for (let i = 0; i < 3; i++) {
      await sleep(300);
      fs.writeFileSync(sidebar, JSON.stringify({ version: 3, items: [{ id: 'c1', state: 'running', i }] }));
    }
    await waitFor(() => readAudit(home).some((r) => r.action === 'skip-guard' && r.code === 'SAME_BATCH'), 15000, '同一批被拦');
    assert.equal(readAudit(home).filter((r) => r.action === 'nudged').length, 1, '同一批只提醒一次');

    // 新消息进来：指纹变了，但冷却期内必须被 COOLDOWN 拦下。
    await seedMail(home, 1);
    await waitFor(() => readAudit(home).some((r) => r.action === 'skip-guard' && r.code === 'COOLDOWN'), 15000, '冷却期拦截');
    assert.equal(readAudit(home).filter((r) => r.action === 'nudged').length, 1, '冷却期内不重复注入');
  } finally {
    try { process.kill(child.pid); } catch { /* 已退出 */ }
    await sleep(300);
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(wb, { recursive: true, force: true });
  }
});

test('单实例闸：已有活守护时第二份立即退出', { timeout: 20000 }, async () => {
  const home = tmpHome('wb-guard-');
  const { wb } = makeWbHome();
  fs.mkdirSync(path.join(home, 'run'), { recursive: true });
  // 用一个活着的 pid（本测试进程）冒充已在跑的守护
  fs.writeFileSync(path.join(home, 'run', 'wb-notify.pid'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  const child = spawn(process.execPath, [SCRIPT, '--watch'], {
    cwd: REPO, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, AGENT_LINK_HOME: home, AGENT_LINK_WB_HOME: wb, AGENT_LINK_WB_NOTIFY_DRY_RUN: '1' },
  });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  try {
    const code = await new Promise((resolve) => { child.on('exit', (c) => resolve(c)); setTimeout(() => resolve('timeout'), 8000); });
    assert.equal(code, 0, `第二份应自行退出(0)，实际 ${code}；输出：${out}`);
    assert.ok(out.includes('已有守护在跑'), `应提示已有守护：${out}`);
    assert.equal(readAudit(home).filter((r) => r.action === 'start').length, 0, '第二份不应写 start 审计');
  } finally {
    try { process.kill(child.pid); } catch { /* 已退出 */ }
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(wb, { recursive: true, force: true });
  }
});

test('守护端到端·fyi（STATUS/ACK）不打断，但计入未读', { timeout: 30000 }, async () => {
  const home = tmpHome('wb-e2e-fyi-');
  const { wb } = makeWbHome();
  await seedMail(home, 2, { fyi: true });
  const { child } = spawnWatcher(home, wb, { AGENT_LINK_WB_NOTIFY_DRY_RUN: '1' });
  try {
    const rec = await waitFor(() => readAudit(home).find((r) => r.action === 'idle-unread'), 15000, 'fyi 未读判 idle-unread');
    assert.equal(readAudit(home).some((r) => r.action === 'nudged'), false, '回执/告知不该打断');
    assert.ok(Number(rec.fyiUnread) >= 2, `未读要计数，实际 ${rec.fyiUnread}`);
  } finally {
    try { process.kill(child.pid); } catch { /* 已退出 */ }
    await sleep(300);
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(wb, { recursive: true, force: true });
  }
});
