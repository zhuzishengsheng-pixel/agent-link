#!/usr/bin/env node
// agent-link WorkBuddy 信箱自动提醒：WorkBuddy 更新/重启后，用户不再需要手动跟它说「去读信箱」。
// 守护用 fs.watch 盯两件事——①信箱 workbuddy.jsonl 有新消息；②WorkBuddy 会话活动（sidebar-list-snapshot.json）。
// 一旦有「真正未读」的消息且 WorkBuddy 有活会话，就经本机网关往它的活会话注入一条 [COORD] 提醒，
// 让它自己调 link_inbox 读取。事件驱动，不轮询、不定时巡检。
//
// 硬约束（WorkBuddy 的设计，不是本工具能绕开的）：网关只能往「活会话」注入。重启后没打开任何会话时，
// 无处可注入——守护会在会话活动事件到来时补提醒，并把「无活会话」的尝试限制在一个短重试窗口内（约 30s），
// 窗口结束就停，等下一个真实事件再触发，绝不空转轮询。
//
// 「真正未读」的基线＝WorkBuddy 自己 link_inbox 的读取游标（mcp-core 落到 run/inbox-cursor-workbuddy.json）。
// 守护注入提醒不动这个游标，所以重启前没读的旧消息，重启后仍会被重新提醒。
//
//   node wb-notify.mjs            常驻：启动补一次 + 事件触发提醒
//   node wb-notify.mjs --once     只尝试一次就退出（不常驻，便于隔离测试）
//   node wb-notify.mjs --check    只读报告未读数/会话/网关可达性，一个字都不写
//
// env：AGENT_LINK_HOME（数据目录，审计与 pidfile 落这里）
//      AGENT_LINK_WB_HOME（覆盖 WorkBuddy 数据根，默认 ~/.workbuddy）
//      AGENT_LINK_WB_NOTIFY=0 关闭（service 据此决定起不起）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inbox, readCursor, isPendingFor, listSessionMailboxes } from './mailbox.mjs';
import { isPaused } from '#ops/control.mjs';
import { sendViaGateway, discoverGateway } from '../adapters/wb-gateway.mjs';
import { probeCdp, sendViaCdp } from '../adapters/wb-cdp.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PEER = 'workbuddy';
function intOr(v, d) { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : d; }
const DEBOUNCE_MS = intOr(process.env.AGENT_LINK_WB_NOTIFY_DEBOUNCE_MS, 600);          // 事件防抖：连写合并成一次判定
const RETRY_WINDOW_MS = intOr(process.env.AGENT_LINK_WB_NOTIFY_RETRY_WINDOW_MS, 30000); // 无活会话时的有限重试窗口（事件触发，非轮询）
const RETRY_STEP_MS = intOr(process.env.AGENT_LINK_WB_NOTIFY_RETRY_STEP_MS, 5000);      // 窗口内重试间隔
const INJECT_TIMEOUT_MS = intOr(process.env.AGENT_LINK_WB_NOTIFY_INJECT_TIMEOUT_MS, 20000);
// 干跑 seam：'1'/'success' 模拟注入成功，'fail' 模拟无活会话——供隔离测试与运维演练，绝不碰真 WorkBuddy。
const DRY_RUN = String(process.env.AGENT_LINK_WB_NOTIFY_DRY_RUN || '');

export function homeDir() {
  return path.resolve(process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link'));
}
export function wbHome() {
  return path.resolve(process.env.AGENT_LINK_WB_HOME || path.join(os.homedir(), '.workbuddy'));
}
function logDir() { return path.join(homeDir(), 'log'); }
function runDir() { return path.join(homeDir(), 'run'); }
export function pidPath() { return path.join(runDir(), 'wb-notify.pid'); }
export function auditPath() { return path.join(logDir(), 'wb-notify-audit.jsonl'); }

function readJSON(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }
function stamp() { return new Date().toISOString(); }
function say(line) { process.stdout.write(`[${stamp()}] ${line}\n`); }

// 只读探当前活会话 id：用于"同一活会话＋同一批未读只提醒一次"，避免反复打断正在跑的会话。
async function liveSid() {
  try {
    const g = await discoverGateway({ timeoutMs: 1500 });
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 2000);
    const r = await fetch(`http://${g.host}:${g.port}/api/v1/sessions/live`, { headers: { Authorization: `Bearer ${g.password}` }, signal: ac.signal });
    clearTimeout(t);
    if (!r.ok) return null;
    const j = await r.json();
    return (j && j.data && j.data.sessionId) || null;
  } catch { return null; }
}

// append-only 审计：每次判定/注入都记一行，绝不覆盖。
export function audit(obj) {
  try {
    fs.mkdirSync(logDir(), { recursive: true });
    fs.appendFileSync(auditPath(), JSON.stringify({ at: stamp(), ...obj }) + '\n');
  } catch { /* 审计写不动也不阻断守护 */ }
}

// ---------------------------------------------------------------- 纯函数（便于测试）

// 未读数＝信箱总行数 − WorkBuddy 自己的读取游标。游标只由它 link_inbox 推进。
export function computePending(total, cursor) {
  const t = Number(total) || 0;
  const c = Number(cursor) || 0;
  return Math.max(0, t - c);
}

// 提醒正文：短、可执行、带 [COORD] 前缀（让 WorkBuddy 识别为协调事务，不并入任务主线）。
export function buildNudge(pending, latestFrom) {
  const who = latestFrom ? `（最新来自 ${latestFrom}）` : '';
  return `[COORD] Agent Link 自动提醒：你的信箱有 ${pending} 条未读消息${who}。`
    + `请调用 link_inbox(name="workbuddy") 读取并按需回复。这是系统自动提醒，无需用户手动转达。`;
}

// CDP 注入只保留给「用户/Agent 显式发起」的发送路径复用，**守护不得调用**：
// 提醒是守护自己发起的——没有对象（会话）、没有请求、开机就可能触发；
// 用 CDP 往输入框写 = 直接改用户界面 + 触发一轮模型，这不该由守护决定。
async function tryCdp(text, pending, trigger) {
  // DRY_RUN 铁律：干跑模式下绝不真实探测/注入。
  // 'fail' = 模拟 CDP 也不可用；其他值 = 模拟注入成功。
  if (DRY_RUN === 'fail') return null;
  if (DRY_RUN) return { ok: true, submitted: true, via: 'cdp:dry-run', ms: 0 };
  try {
    // 先探 9222（WB 产品自身渲染进程端口），再探 9223（Agent Link 专用端口）
    for (const port of [9222, 9223]) {
      const probe = await probeCdp({ port, timeoutMs: 2000 });
      if (probe.ok) {
        audit({ action: 'cdp-probe-ok', port, trigger });
        const r = await sendViaCdp(text, { port, timeoutMs: INJECT_TIMEOUT_MS, autoStart: false });
        if (r.ok) return { ...r, via: `cdp:${port}` };
        audit({ action: 'cdp-inject-failed', port, code: r.code || null, trigger });
      }
    }
    return null; // 两个端口都不可达
  } catch (e) {
    audit({ action: 'cdp-error', error: String((e && e.message) || e).slice(0, 200), trigger });
    return null;
  }
}

// WorkBuddy 各会话的 sidebar 快照路径（会话状态变化时本体会改写它 ⇒ 可监视的「会话活动」信号）。
export function scanSessions(root) {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const p = path.join(root, d.name, 'sidebar-list-snapshot.json');
    if (fs.existsSync(p)) out.push(p);
  }
  return out;
}

function mailboxTotal() {
  const r = inbox({ name: PEER, since: 0, limit: 1 });
  return r.ok ? (r.maxSeq || 0) : 0;
}
function latestSender(total) {
  if (total <= 0) return null;
  const r = inbox({ name: PEER, since: total - 1, limit: 1 });
  const m = r.ok && r.messages[0];
  return m ? m.from : null;
}

// ---------------------------------------------------------------- 持久化防重状态
// 铁律：任何注入动作之前必须先过防重闸。防重不过就绝不注入。
// 状态落盘（run/wb-notify-state.json），进程重启不丢。
// 指纹 = `${total}:${cursor}`：信箱总量 + WB 读游标。同一指纹 = 同一批未读，只提醒一次。
// 冷却期：即使指纹变了（新消息），也在 NUDGE_COOLDOWN_MS 内不重复提醒。

// 冷却期允许 0（禁用）：不能用 intOr（它要求 >0）。
const NUDGE_COOLDOWN_MS = (() => {
  const v = Number(process.env.AGENT_LINK_WB_NOTIFY_COOLDOWN_MS);
  return Number.isInteger(v) && v >= 0 ? v : 10 * 60 * 1000;
})();
function statePath() { return path.join(runDir(), 'wb-notify-state.json'); }

function loadNudgeState() {
  const s = readJSON(statePath());
  return {
    lastFingerprint: (s && s.lastFingerprint) || null,
    lastNudgeAt: (s && s.lastNudgeAt) || 0,
    lastNudgeVia: (s && s.lastNudgeVia) || null,
  };
}
function saveNudgeState(st) {
  try {
    fs.mkdirSync(runDir(), { recursive: true });
    fs.writeFileSync(statePath(), JSON.stringify({ ...st, updatedAt: stamp() }, null, 2) + '\n');
  } catch { /* 状态写不动时降级为内存防重 */ }
}

/** 防重闸：返回 null 表示放行；否则返回 { code, message } 表示拦截原因。 */
function nudgeGate(state, fingerprint, now) {
  if (state.lastFingerprint === fingerprint && state.lastNudgeAt > 0) {
    return { code: 'SAME_BATCH', message: '同一批未读已提醒过，不再注入' };
  }
  if (now - state.lastNudgeAt < NUDGE_COOLDOWN_MS) {
    return { code: 'COOLDOWN', message: `冷却期内（${Math.round((now - state.lastNudgeAt) / 1000)}s < ${Math.round(NUDGE_COOLDOWN_MS / 1000)}s）` };
  }
  return null;
}

/**
 * 待办只算「别人发给我、且没有指定别的会话」的信。排除两类噪声：
 *  1. 自发自收（from === 我）：自测/回显，不是待办；
 *  2. 指定了 toSession：属于具体会话，由该会话自己读，实例级口径重复算会误报。
 * 2026-12-13 实证：实例级 37 条 − 游标 33 = 4，那 4 条全是前一天的「可删」自测信，
 * 于是开机就弹「你有 4 条未读，最新来自 win-sec」——实际没有待办。
 */
export function filterActionable(messages, peer) {
  const me = String(peer || '');
  return (Array.isArray(messages) ? messages : []).filter((m) => m
    && String(m.from || '') !== me
    && !m.toSession
    && (!m.to || String(m.to) === me));
}

function pendingActionable() {
  // 待办按「会话信箱」算，实例级只进 total：没有 sessionId 就不知道谁该处理。
  // 只有「别人发我 + intent=action|ask」的才算待办（会打断）；
  // STATUS / ACK / 告知只进 fyiUnread（计入未读，不打断，但不能消失）。
  let total = 0;
  let pending = 0;
  let fyiUnread = 0;
  const cursor = readCursor(PEER);
  const perSession = [];

  const inst = inbox({ name: PEER, sessionId: null, since: cursor, limit: 0 });
  if (inst && inst.ok) total += inst.total || 0;

  const listing = listSessionMailboxes(PEER);
  for (const box of (listing && listing.ok ? listing.sessions : [])) {
    const sid = box && box.sessionId;
    if (!sid) continue;
    const c = readCursor(PEER, sid);
    const r = inbox({ name: PEER, sessionId: sid, since: c, limit: 0 });
    if (!r || r.ok === false) continue;
    total += r.total || 0;
    const msgs = r.messages || [];
    const act = msgs.filter((m) => isPendingFor(m, PEER, sid));
    const fyi = Math.max(0, msgs.length - act.length);
    if (act.length || fyi) perSession.push({ sessionId: sid, pending: act.length, unread: fyi });
    pending += act.length;
    fyiUnread += fyi;
  }
  perSession.sort((a, b) => b.pending - a.pending || b.unread - a.unread);
  return { total, cursor, pending, fyiUnread, perSession };
}

// ---------------------------------------------------------------- 守护主体

async function main() {
  const mode = process.argv[2] || '--watch';

  if (mode === '--check') {
    const { total, cursor, pending, fyiUnread, perSession } = pendingActionable();
    const sessions = scanSessions(wbHome());
    let gw = null;
    try { const g = await discoverGateway({ timeoutMs: 3000 }); gw = { host: g.host, port: g.port }; }
    catch (e) { gw = { error: e.code || 'NO_CHANNEL', message: e.message }; }
    process.stdout.write(JSON.stringify({
      peer: PEER, mailboxTotal: total, readCursor: cursor, pending, fyiUnread, perSession,
      wbHome: wbHome(), sessionSnapshots: sessions.length, gateway: gw,
    }, null, 2) + '\n');
    return;
  }

  // 单实例闸（仅常驻模式）：已有活着的守护就退出，避免两份互相注入。
  if (mode === '--watch') {
    fs.mkdirSync(runDir(), { recursive: true });
    const existing = readJSON(pidPath());
    if (existing && Number.isInteger(existing.pid) && existing.pid > 0 && existing.pid !== process.pid) {
      try { process.kill(existing.pid, 0); say(`已有守护在跑 pid=${existing.pid}，本进程退出`); return; }
      catch { /* 残留 pidfile，继续 */ }
    }
    fs.writeFileSync(pidPath(), JSON.stringify({ pid: process.pid, startedAt: stamp(), repo: REPO_ROOT, wbHome: wbHome() }, null, 2) + '\n');
  }

  let stopping = false;
  let flushing = false;
  let dirty = false;
  let debounceTimer = null;
  let pendingTrigger = 'startup';
  let retryTimer = null;
  let retryDeadline = 0;
  const watchers = [];
  const watchedFiles = new Set();

  function stopRetry() { clearTimeout(retryTimer); retryTimer = null; retryDeadline = 0; }

  async function doFlush(trigger) {
    if (stopping) return;
    if (flushing) { dirty = true; return; }
    flushing = true;
    try {
      const { total, cursor, pending, fyiUnread } = pendingActionable();
      if (pending > 0 && isPaused({ instance: PEER })) {
        audit({ action: 'paused', pending, total, cursor, trigger });
        return;
      }
      if (pending <= 0) {
        stopRetry();
        // fyi（STATUS/ACK/告知）不打断，但必须留数：未读不为零时别写「一切正常」。
        if (trigger !== 'retry') audit({ action: fyiUnread > 0 ? 'idle-unread' : 'idle', pending: 0, fyiUnread, total, cursor, trigger });
        return;
      }

      // ============ 防重闸：任何注入之前必须先过这里 ============
      const fingerprint = `${total}:${cursor}`;
      const state = loadNudgeState();
      const blocked = nudgeGate(state, fingerprint, Date.now());
      if (blocked) {
        stopRetry(); // 被防重拦下时不再重试——重试解决不了"已提醒过"
        audit({ action: 'skip-guard', pending, fingerprint, trigger, code: blocked.code, message: blocked.message });
        return;
      }

      const sid = DRY_RUN === 'fail' ? null : (DRY_RUN ? 'dry-run' : await liveSid());
      const text = buildNudge(pending, latestSender(total));
      let r;
      if (DRY_RUN && DRY_RUN !== 'fail') {
        r = { ok: true, delivered: true, via: 'dry-run', sessionId: sid, ms: 0 };
        audit({ action: 'dry-run-inject', pending, text });
      } else if (sid) {
        // 有活会话：先走 gateway
        r = await sendViaGateway(text, { sessionId: sid, timeoutMs: INJECT_TIMEOUT_MS });
        // gateway 失败：到此为止。降级 CDP 等于替用户改界面，守护没有这个权限。
        if (!r.ok || r.delivered === false) {
          audit({ action: 'gateway-failed', pending, trigger, code: r.code || null, fallback: null, reason: 'guard-no-ui-control' });
        }
      } else {
        // 无活会话：不冷投。
        // 冷投 = 直接往界面写 + 替用户开一个新任务，而且没有对象（会话）可指。
        // 无活会话不是瞬态故障，重试变不出会话来：记 deferred 即停，等新消息/会话活动事件再判。
        audit({ action: 'deferred', pending, trigger, reason: 'no-live-session' });
        stopRetry();
        return;
      }
      // CDP 注入的成功标准是 submitted（已提交到输入框并回车），不是 delivered（那是 gateway 语义）。
      const injected = r && r.ok && (r.delivered !== false || r.submitted === true);
      if (injected) {
        // 注入成功：立刻落盘防重状态，再审计。顺序不能反。
        saveNudgeState({ lastFingerprint: fingerprint, lastNudgeAt: Date.now(), lastNudgeVia: r.via });
        stopRetry();
        audit({ action: 'nudged', pending, total, cursor, fingerprint, trigger, sessionId: r.sessionId || null, via: r.via, ms: r.ms, rediscovered: r.rediscovered || false });
        say(`已提醒 WorkBuddy 未读=${pending} via=${r.via} trigger=${trigger}`);
      } else {
        // 注入失败：通道问题才重试，且重试前还会再过一次防重闸（指纹未变则跳过）。
        audit({ action: 'no-session', pending, trigger, code: r.code || null, message: (r.message || '').slice(0, 160) });
        scheduleRetry(trigger);
      }
    } catch (e) {
      audit({ action: 'error', trigger, error: String((e && e.message) || e).slice(0, 200) });
    } finally {
      flushing = false;
      if (dirty && !stopping) { dirty = false; requestFlush('dirty'); }
    }
  }

  // 有限重试：无活会话时，在一个短窗口内按固定间隔再试；窗口结束就停，等下一个真实事件。
  function scheduleRetry(trigger) {
    if (stopping) return;
    const now = Date.now();
    if (trigger === 'session' || trigger === 'startup' || !retryDeadline) retryDeadline = now + RETRY_WINDOW_MS;
    if (now >= retryDeadline) {
      audit({ action: 'deferred', note: '无活会话，重试窗口结束；下次会话活动或新消息再触发', trigger });
      say('无活会话，重试窗口结束，等待下一个事件（不轮询）');
      stopRetry();
      return;
    }
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => doFlush('retry'), RETRY_STEP_MS);
  }

  function requestFlush(trigger) {
    if (stopping) return;
    // 会话活动是更强的信号（重启后补提醒），优先于普通新消息事件。
    if (trigger === 'session' || pendingTrigger !== 'session') pendingTrigger = trigger;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => { const t = pendingTrigger; pendingTrigger = 'mail'; doFlush(t); }, DEBOUNCE_MS);
  }

  function watchFile(p, trigger) {
    if (watchedFiles.has(p)) return;
    try {
      const w = fs.watch(p, { persistent: true }, () => requestFlush(trigger));
      w.on('error', () => { watchedFiles.delete(p); /* 文件被替换/删除：下次 re-scan 重建 */ });
      watchers.push(w);
      watchedFiles.add(p);
    } catch { /* 路径不存在就跳过 */ }
  }

  function refreshSessionWatches() {
    for (const p of scanSessions(wbHome())) watchFile(p, 'session');
  }

  function shutdown(sig) {
    if (stopping) return;
    stopping = true;
    say(`收到 ${sig}，退出`);
    clearTimeout(debounceTimer);
    stopRetry();
    for (const w of watchers) { try { w.close(); } catch { /* 已关 */ } }
    if (mode === '--watch') { try { fs.unlinkSync(pidPath()); } catch { /* 已删 */ } }
    process.exit(0);
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  say(`WorkBuddy 信箱提醒守护启动 pid=${process.pid} wbHome=${wbHome()} mode=${mode}`);
  audit({ action: 'start', pid: process.pid, mode, wbHome: wbHome() });

  if (mode === '--once') {
    await doFlush('startup');
    say('--once 完成，退出');
    return;
  }

  // 事件源①：信箱目录（新消息）。认本实例的两个层级：
  //   实例级 workbuddy.jsonl；会话级 workbuddy~<sessionTag>.jsonl
  // 只认实例级会漏掉带 toSession 的信（2026-12-13 的 GitHub 回执就躺在会话级文件里，21 小时无人提醒）。
  const mbDir = path.join(homeDir(), 'mailbox');
  fs.mkdirSync(mbDir, { recursive: true });
  try {
    const w = fs.watch(mbDir, { persistent: true }, (ev, filename) => {
      if (filename) {
        const base = String(filename);
        if (base !== `${PEER}.jsonl` && !base.startsWith(`${PEER}~`)) return;
      }
      requestFlush('mail');
    });
    w.on('error', () => { /* 目录不可监视：靠会话事件与启动补一次兜底 */ });
    watchers.push(w);
  } catch { /* 忽略 */ }

  // 事件源②：人工 control-state（pause/resume）。恢复后立刻重判，不轮询。
  try {
    fs.mkdirSync(runDir(), { recursive: true });
    const w = fs.watch(runDir(), (ev, filename) => {
      if (filename && String(filename) === 'control-state.json') requestFlush('control');
    });
    w.on('error', () => { /* 忽略，下一次真实事件兜底 */ });
    watchers.push(w);
  } catch { /* 忽略 */ }

  // 事件源③：WorkBuddy 会话活动。watch 各 sidebar 快照；watch 数据根以便发现新会话目录后补挂。
  refreshSessionWatches();
  try {
    const w = fs.watch(wbHome(), { persistent: true }, () => { refreshSessionWatches(); });
    w.on('error', () => { /* 数据根不可监视：已挂的快照仍有效 */ });
    watchers.push(w);
  } catch { /* 忽略 */ }

  say(`进入事件监听（fs.watch，无轮询）：信箱新消息或会话活动一变就判定，有未读且会话可达即注入提醒`);
  // 启动补一次：守护没在跑时积压的未读，这里一次性尝试提醒。
  requestFlush('startup');
  // fs.watch 句柄让进程常驻；无需 setInterval。
}

const isMain = (() => {
  try {
    if (!process.argv[1]) return false;
    const a = path.resolve(process.argv[1]);
    const b = fileURLToPath(import.meta.url);
    return a === path.resolve(b) || (process.platform === 'win32' && a.toLowerCase() === path.resolve(b).toLowerCase());
  } catch { return false; }
})();

if (isMain) {
  main().catch((e) => { process.stderr.write(`wb-notify 异常：${(e && e.stack) || e}\n`); process.exitCode = 1; });
}