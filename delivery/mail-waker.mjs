#!/usr/bin/env node
// mail-waker：邮箱有新信 → 用桥把目标实例的会话叫醒（正文留信箱，不搬正文）。事件驱动，无轮询。
// 只敲「有桥口(port>0)且不是自己」的实例；room-only（如 workbuddy）交给 wb-notify / wb-cli。
// 会话级（协议 v0）：registry 会话按 endpoint=(实例,sessionId) 各读各的 pending，桥调用带 wakeTarget（缺省=sessionId）。
// 单会话/无会话实例仍走实例级旧信箱；多会话时旧实例信箱里没有 toSession 的消息记 AMBIGUOUS_RECIPIENT，不默认叫某个会话。
// 一条消息只有一个消费面：逐会话模式下不再按实例信箱唤醒，避免同一封信被叫两次。
// 投递状态由 delivery-ledger 记录：seeded/woke/deduped/stalled/reopened/observed/ack。
// 只有对端读游标前进才算 observed；未读的一直退避重试，超限标 stalled（客户端可见），绝不丢弃、绝不假报"已送达"。
// 本进程不写 ack、不写 readCursor：读回执只由 consumer / autoAck 写。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { send as bridgeSend, loadConfig as loadBridgeConfig } from '../adapters/qoder-bridge.mjs';
import { readMailboxFile, readCursor, readAckCursor, listSessionMailboxes } from './mailbox.mjs';
import { append as ledgerAppend, peerState, backoffMs, MAX_ATTEMPTS, MAX_ACCEPTED_ATTEMPTS, ACCEPTED_REMINDER_MS } from '#core/delivery-ledger.mjs';
import { isPaused } from '#ops/control.mjs';
import { decideWake, noteWake, resetPark, gateMode } from '#ops/jev-gate.mjs';
import { listPeers } from '#core/registry.mjs';
import { loadHarnessManifests, manifestForInstance } from '#protocol/harness-registry.mjs';
import { selectTransport } from '#protocol/harness-contract.mjs';
import { launchTransport } from './router.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 唤醒器不是对端；中性 self 才能唤醒本机 win-sec，不能跳过自己。
const SELF = process.env.AGENT_LINK_SELF || 'waker';
function homeDir() { return path.resolve(process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link')); }
function mailboxDir() { return path.join(homeDir(), 'mailbox'); }
function instanceFileFor(peer) { return path.join(mailboxDir(), `${peer}.jsonl`); }
function runDir() { return path.join(homeDir(), 'run'); }
function logDir() { return path.join(homeDir(), 'log'); }
function pidPath() { return path.join(runDir(), 'mail-waker.pid'); }
function auditPath() { return path.join(logDir(), 'mail-waker-audit.jsonl'); }
const DRY = String(process.env.AGENT_LINK_MAIL_WAKER_DRY_RUN || '');
const DEBOUNCE_MS = Number(process.env.AGENT_LINK_MAIL_WAKER_DEBOUNCE_MS) > 0 ? Number(process.env.AGENT_LINK_MAIL_WAKER_DEBOUNCE_MS) : 700;
const WAKE_BACKLOG = String(process.env.AGENT_LINK_MAIL_WAKER_WAKE_BACKLOG || '') === '1';
// 元数据计时器：fs.watch 的兜底。只读 size/mtime，不读正文、不调模型；默认随二进制存在而启用。
const TIMER_DISABLED = String(process.env.AGENT_LINK_TIMER || '') === '0';
const TIMER_BIN = process.env.AGENT_LINK_TIMER_BIN || path.join(REPO_ROOT, 'bin', 'agent-link-timer.exe');
const TIMER_INTERVAL_MS = Number(process.env.AGENT_LINK_TIMER_INTERVAL_MS) > 0 ? Number(process.env.AGENT_LINK_TIMER_INTERVAL_MS) : 2000;

function stamp() { return new Date().toISOString(); }
function say(l) { process.stdout.write(`[${stamp()}] ${l}\n`); }
function audit(o) { try { fs.mkdirSync(logDir(), { recursive: true }); fs.appendFileSync(auditPath(), JSON.stringify({ at: stamp(), ...o }) + '\n'); } catch { /* ignore */ } }

function approvalNotificationIds() {
  const ids = new Set();
  const p = path.join(process.env.AGENT_LINK_TREE_HOME || path.join(homeDir(), 'project-tree'), 'approval-notifications.jsonl');
  try {
    for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { const j = JSON.parse(line); if (j.msgId) ids.add(j.msgId); } catch { /* skip */ }
    }
  } catch { /* no approval notifications */ }
  return ids;
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (e) { return Boolean(e && e.code === 'EPERM'); }
}

function pushablePeers(cfg = null) {
  if (!cfg) { try { cfg = loadBridgeConfig(); } catch { return []; } }
  const out = [];
  for (const [name, inst] of Object.entries((cfg && cfg.instances) || {})) {
    if (name === SELF) continue;
    if (inst && inst.kind !== 'room-only' && Number(inst.port) > 0) out.push(name);
  }
  return out;
}

// G-ARCH-01：唤醒候选不再只看 bridge-config。registry 实例若 manifest 声明 wake 也纳入，
// 但「自动拉起应用」是显式白名单：只有 wake+launch 且 metadata.autoLaunch===true 才启动；
// 其余如实审计 wake_unsupported，消息留在信箱，不丢、不假装叫醒。
export function manifestWakeDecision({ manifest } = {}) {
  if (!manifest) return { candidate: false, mode: 'none', reason: 'no_manifest' };
  const wake = selectTransport(manifest, { require: ['wake'] });
  if (!wake.ok) return { candidate: false, mode: 'none', reason: 'no_wake_capability' };
  const launch = selectTransport(manifest, { require: ['wake', 'launch'] });
  if (!launch.ok) return { candidate: true, mode: 'unsupported', reason: 'no_launch_transport', wakeTransport: wake.transport.id };
  const auto = launch.transport.metadata && launch.transport.metadata.autoLaunch === true;
  if (!auto) return { candidate: true, mode: 'unsupported', reason: 'auto_launch_not_enabled', wakeTransport: wake.transport.id, launchTransport: launch.transport.id };
  return { candidate: true, mode: 'launch', wakeTransport: wake.transport.id, launchTransport: launch.transport.id, transport: launch.transport };
}

/** 纯选择：给定 manifests 与 registry peers，列出 manifest 层唤醒候选（不读信箱、不启动）。 */
export function manifestWakePeers({ manifests, peers } = {}) {
  const out = [];
  for (const peer of peers || []) {
    if (!peer || !peer.name || peer.name === SELF) continue;
    const r = manifestForInstance({ manifests, instance: { name: peer.name, kind: peer.kind || null } });
    if (!r.ok || !r.manifest) continue;
    const decision = manifestWakeDecision({ manifest: r.manifest });
    if (decision.mode === 'none') continue;
    out.push({ peer: peer.name, manifestId: r.manifest.id, decision });
  }
  return out;
}

// 同一 peer 的 manifest 唤醒/未支持审计限流，避免每个事件刷一行。
const MANIFEST_WAKE_MIN_MS = 5 * 60 * 1000;
const manifestWakeAt = new Map();

export function peerHasPending(peer) {
  const inst = readMailboxFile(instanceFileFor(peer));
  if (inst.ok && inst.records.some((m) => m.seq > Math.max(readCursor(peer, null), readAckCursor(peer, null)))) return true;
  let en;
  try { en = listSessionMailboxes(peer); } catch { en = null; }
  if (en && en.ok) {
    for (const s of en.sessions) {
      const f = readMailboxFile(s.file);
      if (f.ok && f.records.some((m) => m.seq > Math.max(readCursor(peer, s.sessionId), readAckCursor(peer, s.sessionId)))) return true;
    }
  }
  return false;
}

async function flushManifestWake(bridgePeers, trigger, now) {
  let loaded;
  try { loaded = loadHarnessManifests(); } catch { return; }
  let lp;
  try { lp = listPeers(); } catch { return; }
  const candidates = manifestWakePeers({ manifests: loaded.manifests, peers: lp.peers });
  for (const c of candidates) {
    if (bridgePeers.has(c.peer)) continue; // 桥通道已覆盖，不重复叫
    let pending = false;
    try { pending = peerHasPending(c.peer); } catch { pending = false; }
    if (!pending) continue;
    const last = manifestWakeAt.get(c.peer) || 0;
    if (now - last < MANIFEST_WAKE_MIN_MS) continue;
    manifestWakeAt.set(c.peer, now);
    if (c.decision.mode === 'launch') {
      const r = await launchTransport(c.decision.transport, { env: process.env, detached: true });
      audit({
        action: r.ok ? 'manifest-launch' : 'manifest-launch-failed', peer: c.peer, manifest: c.manifestId,
        transport: c.decision.transport.id, pid: r.pid ?? null,
        code: r.ok ? null : ((r.error && r.error.code) || null), trigger,
      });
    } else {
      audit({
        action: 'wake_unsupported', peer: c.peer, manifest: c.manifestId, reason: c.decision.reason,
        wakeTransport: c.decision.wakeTransport || null, launchTransport: c.decision.launchTransport || null, trigger,
      });
    }
  }
}

// System approval notices are not "mail". They are delivered once and must not
// inflate the wake count or keep the peer awake.
function isApprovalNotice(m, approvalIds) {
  return Boolean(m.meta && m.meta.kind === 'approval') || Boolean(m.msgId && approvalIds.has(m.msgId));
}

/**
 * 决定一个 peer 的唤醒消费面（每个 peer 只选一种，避免同一封信被叫两遍）：
 *  - 无会话、或单会话且会话信箱还没建立 → 实例级旧信箱（legacy，行为不变）；
 *  - registry 认识其 sessionId 且已有会话信箱（或不止一个会话）→ 逐会话面；
 *  - 磁盘上有会话信箱但 registry 不认识 → 拿不到 sessionId，只能审计 unmapped，不猜。
 * 逐会话模式下旧实例信箱不再是唤醒面：多会话记 AMBIGUOUS_RECIPIENT，单会话记 LEGACY_UNROUTED。
 */
function planPeer(peer) {
  const legacy = { peer, base: peer, sessionId: null, wakeTarget: null, file: instanceFileFor(peer) };
  let en;
  try { en = listSessionMailboxes(peer); } catch { en = null; }
  if (!en || en.ok !== true) {
    audit({ action: 'session-enum-failed', peer, code: (en && en.error && en.error.code) || 'UNKNOWN' });
    return { surfaces: [legacy], instanceFile: legacy.file, ambiguousCode: null, unmapped: [] };
  }
  const known = en.sessions;
  const hasSessionFile = known.some((s) => s.exists);
  if (en.sessionBases === 0) return { surfaces: [legacy], instanceFile: legacy.file, ambiguousCode: null, unmapped: [] };
  if (en.sessionBases === 1 && known.length === 0) {
    return { surfaces: [legacy], instanceFile: legacy.file, ambiguousCode: null, unmapped: en.unmapped };
  }
  if (en.sessionBases === 1 && known.length === 1 && !hasSessionFile) {
    // 单会话兼容期：该会话的读视图仍回退到实例级信箱，唤醒面也照旧走实例级。
    return { surfaces: [legacy], instanceFile: legacy.file, ambiguousCode: null, unmapped: [] };
  }
  const surfaces = known.map((s) => ({
    peer, base: s.base, sessionId: s.sessionId, wakeTarget: s.wakeTarget || s.sessionId, file: s.file,
  }));
  const ambiguousCode = en.sessionBases > 1 ? 'AMBIGUOUS_RECIPIENT' : 'LEGACY_UNROUTED';
  return { surfaces, instanceFile: legacy.file, ambiguousCode, unmapped: en.unmapped };
}

// 逐会话模式下旧实例信箱里的信：没有 toSession，归属不明/已不对会话可见。只审计，不叫醒。
function auditUnroutedLegacy(peer, file, code, trigger, approvalIds) {
  const lg = readMailboxFile(file);
  if (!lg.ok || !lg.records.length) return;
  const floor = readCursor(peer);
  const pendingRecords = lg.records.filter((m) => m.seq > floor && !isApprovalNotice(m, approvalIds));
  if (!pendingRecords.length) return;
  audit({
    action: code === 'AMBIGUOUS_RECIPIENT' ? 'ambiguous-recipient' : 'legacy-unrouted',
    code,
    peer,
    pending: pendingRecords.length,
    throughSeq: Math.max(...pendingRecords.map((m) => m.seq)),
    trigger,
    note: code === 'AMBIGUOUS_RECIPIENT'
      ? '实例有多个会话：旧实例级消息没有 toSession，归属不明，不默认叫任何会话'
      : '已有会话信箱：旧实例级消息不再作为唤醒面，留给实例级读端处理',
  });
}

function rememberDue(due, nextDue) {
  if (due == null) return nextDue;
  return nextDue == null || due < nextDue ? due : nextDue;
}

/**
 * 一个消费面（实例级旧信箱，或某个会话信箱）的完整判定与唤醒。
 * 返回下一次重试时间戳；null=不用重试。
 */
export async function processSurface(surface, { now, trigger, approvalIds, instance = null, deps = {} }) {
  const { peer, base, sessionId, wakeTarget, file } = surface;
  const tag = sessionId ? { sessionId, wakeTarget } : {};
  const readMailbox = deps.readMailboxFile || readMailboxFile;
  const getCursor = deps.readCursor || readCursor;
  const getAck = deps.readAckCursor || readAckCursor;
  const stateOf = deps.peerState || peerState;
  const ledger = deps.ledgerAppend || ledgerAppend;
  const bridge = deps.bridgeSend || bridgeSend;
  const mb = readMailbox(file);
  if (!mb.ok) {
    audit({ action: 'mailbox-unreadable', peer, ...tag, base, code: mb.error.code, trigger });
    return null;
  }
  const total = mb.maxSeq;
  const cursor = getCursor(peer, sessionId);
  const st = stateOf(base);
  // 首见：只记基线（不补敲历史）；存量未读在台账里是 seeded，客户端可见为"未确认"，不静默丢。
  if (st.seededUpTo == null) {
    ledger({ evt: 'seeded', to: base, ...(sessionId ? { sessionId } : {}), upTo: total });
    audit({ action: 'seeded', peer, ...tag, base, total, trigger, wakeBacklog: WAKE_BACKLOG });
    if (!WAKE_BACKLOG) return null;
  }
  // 对端读游标前进 → 记为 observed（读到不等于任务完成）。
  if (cursor > (st.observedUpTo || 0)) {
    ledger({ evt: 'observed', to: base, ...(sessionId ? { sessionId } : {}), upTo: cursor });
    audit({ action: 'observed', peer, ...tag, base, upTo: cursor, trigger });
  }
  const floor = Math.max(cursor, st.seededUpTo || 0);
  const pendingRecords = mb.records.filter((m) => m.seq > floor && !isApprovalNotice(m, approvalIds));
  const pending = pendingRecords.length;
  if (pending <= 0) return null;
  const throughSeq = Math.max(...pendingRecords.map((m) => m.seq));
  const onlyNotifyOnce = pendingRecords.every((m) => m.meta && m.meta.notifyOnce === true);
  if (onlyNotifyOnce && st.lastAttemptUpTo >= throughSeq) {
    audit({ action: 'notify-once-satisfied', peer, ...tag, base, pending, throughSeq, trigger });
    return null;
  }
  if (isPaused({ instance: peer })) {
    audit({ action: 'paused', peer, ...tag, base, pending, trigger });
    return null;
  }

  // stalled 只压住旧批次；新信（throughSeq > stalledUpTo）自动重开新一轮。
  if (st.stalled && throughSeq <= (st.stalledUpTo || 0)) return null;
  if (st.stalled && throughSeq > (st.stalledUpTo || 0)) {
    ledger({ evt: 'reopened', to: base, ...(sessionId ? { sessionId } : {}), upTo: throughSeq, previousStalledUpTo: st.stalledUpTo, reason: 'new-batch' });
    audit({ action: 'reopened', peer, ...tag, base, throughSeq, previousStalledUpTo: st.stalledUpTo, trigger, reason: 'new-batch' });
    st.stalled = false;
    st.attempts = 0;
    st.acceptedAttempts = 0;
    st.lastWakeAt = 0;
  } else if (st.attempts > 0 && throughSeq > (st.lastAttemptUpTo || 0)) {
    // 新邮件不能被旧批次的指数退避拖住；把它当作一个新批次，立即给一次唤醒机会。
    ledger({ evt: 'reopened', to: base, ...(sessionId ? { sessionId } : {}), upTo: throughSeq, previousAttemptUpTo: st.lastAttemptUpTo, reason: 'new-batch' });
    audit({ action: 'reopened', peer, ...tag, base, throughSeq, previousAttemptUpTo: st.lastAttemptUpTo, trigger, reason: 'new-batch' });
    st.attempts = 0;
    st.acceptedAttempts = 0;
    st.lastWakeAt = 0;
  }
  if (st.acceptedAttempts >= MAX_ACCEPTED_ATTEMPTS && st.lastOk && cursor < throughSeq) {
    ledger({ evt: 'stalled', to: base, ...(sessionId ? { sessionId } : {}), upTo: throughSeq, stalledUpTo: throughSeq, error: 'accepted-no-read' });
    audit({ action: 'stalled', peer, ...tag, base, pending, attempts: st.attempts, acceptedAttempts: st.acceptedAttempts, trigger, reason: 'accepted-no-read' });
    return null;
  }
  if (st.attempts >= MAX_ATTEMPTS) {
    ledger({ evt: 'stalled', to: base, ...(sessionId ? { sessionId } : {}), upTo: throughSeq, stalledUpTo: throughSeq, error: st.lastError || null });
    audit({ action: 'stalled', peer, ...tag, base, pending, attempts: st.attempts, trigger });
    return null;
  }
  const waitMs = st.lastWakeAt
    ? (st.lastOk ? ACCEPTED_REMINDER_MS : backoffMs(st.attempts || 1)) - (now - st.lastWakeAt)
    : 0;
  if (waitMs > 0) return now + waitMs;

  // Jev 规则闸：零 token 判定这一批值不值得现在敲桥。shadow=只记不改；on=真正 park/ignore；
  // 闸内异常一律 fail-open（宁可多敲一轮，绝不截断投递）。
  const jevMode = gateMode();
  let jevDecision = null;
  if (jevMode !== '0') {
    let g = null;
    try {
      g = decideWake({
        mode: jevMode, now, peer, base, sessionId, wakeTarget,
        pendingRecords, pending, throughSeq, trigger, instance,
      });
    } catch {
      g = { decision: 'wake', applied: false, failOpen: true, reasons: ['fail_open'], nextDue: null };
    }
    jevDecision = g;
    if (g.applied && g.decision !== 'wake') {
      audit({
        action: g.decision === 'ignore' ? 'jev-ignore' : 'jev-park',
        peer, ...tag, base, pending, throughSeq, trigger, mode: jevMode,
        reasons: g.reasons, nextDue: g.nextDue || null,
      });
      return g.nextDue == null ? null : g.nextDue;
    }
  }

  const attemptNo = (st.attempts || 0) + 1;
  // base 形如 `win-main~<sessionTag>`，其中的 `~` 会让 Qoder 桥把它误判成非法插件标识
  // （报 APP_PLUGIN_ID_INVALID）。requestId 只保留安全字符。
  const safeBase = base.replace(/[^A-Za-z0-9_-]/g, '-');
  const requestId = `mailwake-${safeBase}-${throughSeq}-${attemptNo}`;
  const text = sessionId
    ? `[Agent Link] ${base}: ${pending} unacked; link_inbox --session ${sessionId} since=${floor}`
    : `[Agent Link] ${peer}: ${pending} unacked; link_inbox since=${floor}`;

  // 发送前最终复核：从上面算 pending 到真正敲桥之间，消费方可能已读/已 ack。
  // 只有“当前已无未读”才抑制；仍有未读（含新到的 seq）按现有逻辑照常唤醒。
  // 复核读失败时 fail-open：证不了已读，就维持原投递，不截断。
  const fresh = readMailbox(file);
  if (fresh.ok) {
    const freshCursor = getCursor(peer, sessionId);
    const freshAck = getAck(peer, sessionId);
    const freshFloor = Math.max(freshCursor, freshAck, st.seededUpTo || 0);
    const freshPendingRecords = fresh.records.filter((m) => m.seq > freshFloor && !isApprovalNotice(m, approvalIds));
    if (freshPendingRecords.length === 0) {
      audit({
        action: 'already-read',
        peer, ...tag, base, throughSeq,
        cursor: freshCursor, ackCursor: freshAck, trigger,
      });
      return null;
    }
  }

  let r;
  if (DRY === 'fail') r = { ok: false, code: 'NO_CHANNEL', message: 'dry-run forced fail' };
  else if (DRY) r = { ok: true, delivered: true, via: 'dry-run', receipt: { steps: ['dry-run'] } };
  else r = await bridge(peer, sessionId
    ? { sessionId: wakeTarget || sessionId, text, mode: 'queue', requestId }
    : { text, mode: 'queue', requestId });
  const accepted = Boolean(r && r.ok && r.delivered !== false);
  const deduped = Boolean(r && (r.deduped || (r.receipt && Array.isArray(r.receipt.steps) && r.receipt.steps.includes('deduped'))));
  const code = (r && r.code) || (r && r.error && r.error.code) || null;
  const steps = r && r.receipt && Array.isArray(r.receipt.steps) ? r.receipt.steps : null;
  if (accepted && deduped) {
    ledger({ evt: 'deduped', to: base, ...(sessionId ? { sessionId } : {}), throughSeq, upTo: throughSeq, attemptNo, requestId, via: r.via || 'bridge', steps });
    audit({ action: 'deduped', peer, ...tag, base, pending, trigger, requestId, attemptNo });
  } else {
    ledger({
      evt: 'woke', to: base, ...(sessionId ? { sessionId } : {}), throughSeq, upTo: throughSeq, attemptNo, requestId,
      ok: Boolean(r && r.ok), accepted, via: accepted ? (r.via || 'bridge') : null,
      steps, error: accepted ? null : code,
    });
    if (accepted) { audit({ action: 'woken', peer, ...tag, base, pending, trigger, via: r.via, mode: 'queue', requestId, attemptNo }); say(sessionId ? `woken ${base} pending=${pending} attempt=${attemptNo}` : `woken ${peer} pending=${pending} attempt=${attemptNo}`); }
    else { audit({ action: 'no-channel', peer, ...tag, base, pending, trigger, code, requestId, attemptNo }); }
  }
  if (accepted && jevMode !== '0') {
    // 只有桥真的接受了才记账；shadow 记到影子预算（shadowSurfaces），不碰 on 的执行态。
    try { noteWake({ mode: jevMode, now: Date.now(), peer, base, sessionId, pendingRecords, throughSeq }); }
    catch { /* 记账失败不影响本次投递 */ }
  } else if (!accepted && jevMode !== '0' && jevDecision && jevDecision.escalated) {
    // 升级唤醒没落地（桥拒收/通道不通）：清掉 park 记账，下一次判定按新批次重新计龄并重试，
    // 不让一次失败的升级变成永久 park。
    try { resetPark({ mode: jevMode, peer, base, throughSeq }); }
    catch { /* 清账失败不影响退避重试 */ }
  }
  return now + (accepted ? ACCEPTED_REMINDER_MS : backoffMs(attemptNo));
}

let flushing = false;
let dirty = false;
let stopping = false;
let timer = null;
let watcher = null;
let timerChild = null;
let timerBuffer = '';

function clearTimer() {
  if (timer) { clearTimeout(timer); timer = null; }
}

function scheduleRetry(ms) {
  if (stopping) return;
  const wait = Math.max(1000, Math.min(Number(ms) || 1000, 10 * 60 * 1000));
  clearTimer();
  timer = setTimeout(() => { timer = null; flush('retry'); }, wait);
  if (typeof timer.unref === 'function') timer.unref();
}

async function flush(trigger) {
  if (stopping) return;
  if (flushing) { dirty = true; return; }
  flushing = true;
  clearTimer();
  let nextDue = null;
  try {
    const now = Date.now();
    const approvalIds = approvalNotificationIds();
    let bridgeCfg = null;
    try { bridgeCfg = loadBridgeConfig(); } catch { bridgeCfg = null; }
    const bridgePeers = pushablePeers(bridgeCfg);
    for (const peer of bridgePeers) {
      const plan = planPeer(peer);
      if (plan.unmapped.length) {
        audit({ action: 'unmapped-session-mailbox', peer, count: plan.unmapped.length, bases: plan.unmapped.map((u) => u.base).slice(0, 20), trigger, note: '磁盘上有会话信箱但 registry 不认识其 sessionId：不猜唤醒目标' });
      }
      if (plan.ambiguousCode) auditUnroutedLegacy(peer, plan.instanceFile, plan.ambiguousCode, trigger, approvalIds);
      for (const surface of plan.surfaces) {
        const instance = bridgeCfg && bridgeCfg.instances ? bridgeCfg.instances[peer] : null;
        nextDue = rememberDue(await processSurface(surface, { now, trigger, approvalIds, instance }), nextDue);
      }
    }
    // G-ARCH-01：bridge 之外的 registry 实例按 manifest 判定；只启动显式 autoLaunch 的候选。
    await flushManifestWake(new Set(bridgePeers), trigger, now);
  } catch (e) {
    audit({ action: 'error', trigger, error: String((e && e.message) || e).slice(0, 200) });
    if (nextDue == null) nextDue = Date.now() + backoffMs(1);
  } finally {
    flushing = false;
    if (dirty && !stopping) {
      dirty = false;
      setImmediate(() => flush('dirty'));
    } else if (!stopping && nextDue != null) {
      scheduleRetry(nextDue - Date.now());
    }
  }
}

function schedule(trigger) {
  if (stopping) return;
  clearTimer();
  timer = setTimeout(() => { timer = null; flush(trigger); }, DEBOUNCE_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

function startMetadataTimer() {
  if (TIMER_DISABLED) { audit({ action: 'timer-disabled', reason: 'AGENT_LINK_TIMER=0' }); return; }
  if (!fs.existsSync(TIMER_BIN)) { audit({ action: 'timer-missing', bin: TIMER_BIN }); return; }
  try {
    timerChild = spawn(TIMER_BIN, ['--watch-dir', mailboxDir(), '--interval-ms', String(TIMER_INTERVAL_MS)], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (e) {
    audit({ action: 'timer-spawn-error', bin: TIMER_BIN, error: String((e && e.message) || e).slice(0, 200) });
    return;
  }
  timerChild.stdout.setEncoding('utf8');
  timerChild.stdout.on('data', (chunk) => {
    timerBuffer += chunk;
    for (;;) {
      const index = timerBuffer.indexOf('\n');
      if (index < 0) break;
      const line = timerBuffer.slice(0, index);
      timerBuffer = timerBuffer.slice(index + 1);
      if (!line.trim()) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (!event) continue;
      if (event.type === 'state') {
        audit({ action: 'timer-baseline', seq: event.seq, files: event.files, bytes: event.bytes });
        continue;
      }
      if (event.type !== 'change') continue;
      audit({ action: 'timer-change', seq: event.seq, files: event.files, bytes: event.bytes });
      schedule('timer');
    }
  });
  timerChild.on('error', (e) => {
    audit({ action: 'timer-error', error: String((e && e.message) || e).slice(0, 200) });
  });
  timerChild.on('exit', (code, signal) => {
    audit({ action: 'timer-exit', code, signal });
    timerChild = null;
  });
  audit({ action: 'timer-start', pid: timerChild.pid, bin: TIMER_BIN, intervalMs: TIMER_INTERVAL_MS, mode: 'metadata-watch' });
}

function watchMailbox() {
  try { fs.mkdirSync(mailboxDir(), { recursive: true }); } catch { /* ignore */ }
  try {
    watcher = fs.watch(mailboxDir(), (evt, fn) => { if (!fn || /\.jsonl$/i.test(String(fn))) schedule('mail'); });
    watcher.on('error', () => { /* keep alive */ });
  } catch (e) {
    audit({ action: 'watch-error', error: String((e && e.message) || e) });
  }
  try {
    fs.mkdirSync(runDir(), { recursive: true });
    const w = fs.watch(runDir(), (evt, fn) => { if (fn && String(fn) === 'control-state.json') schedule('control'); });
    w.on('error', () => { /* keep alive */ });
  } catch { /* control 不可监视不阻断投递 */ }
}

function main() {
  if (process.argv.includes('--once')) { flush('once').then(() => process.exit(0)); return; }
  fs.mkdirSync(runDir(), { recursive: true });
  const existing = (() => { try { return JSON.parse(fs.readFileSync(pidPath(), 'utf8')); } catch { return null; } })();
  if (existing && existing.pid && existing.pid !== process.pid && pidAlive(existing.pid)) {
    say(`已有 mail-waker 在跑 pid=${existing.pid}，本进程退出`);
    return;
  }
  fs.writeFileSync(pidPath(), JSON.stringify({ pid: process.pid, startedAt: stamp(), repo: REPO_ROOT }) + '\n');
  const quit = () => {
    stopping = true;
    clearTimer();
    try { if (watcher) watcher.close(); } catch { /* ignore */ }
    try { if (timerChild) timerChild.kill(); } catch { /* ignore */ }
    try {
      const cur = JSON.parse(fs.readFileSync(pidPath(), 'utf8'));
      if (cur && cur.pid === process.pid) fs.unlinkSync(pidPath());
    } catch { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGTERM', quit);
  process.on('SIGINT', quit);
  audit({ action: 'start', pid: process.pid, self: SELF });
  watchMailbox();
  startMetadataTimer();
  flush('startup');
  process.stdin.resume();
}

// CLI 入口才跑 main；被测试 import 时只提供 processSurface，不启动 watch/定时器。
const IS_MAIN = (() => {
  try { return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
})();
if (IS_MAIN) main();