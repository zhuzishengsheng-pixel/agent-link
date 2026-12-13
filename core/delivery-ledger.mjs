// delivery-ledger.mjs —— 投递台账（append-only）：把"写进信箱"和"对方真收到"分开记。
// 事件：seeded / woke / deduped / stalled / reopened / observed / ack。
// 只追加、不改写；客户端据此显示每条/每 peer 的投递状态（排队中 / 已唤醒 / 已读 / 卡住）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function homeDir() { return path.resolve(process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link')); }
function logDir() { return path.join(homeDir(), 'log'); }
export function ledgerPath() { return path.join(logDir(), 'delivery.jsonl'); }
function stamp() { return new Date().toISOString(); }

export function append(evt) {
  try {
    fs.mkdirSync(logDir(), { recursive: true });
    fs.appendFileSync(ledgerPath(), JSON.stringify({ at: stamp(), ...evt }) + '\n');
    return { ok: true };
  } catch { return { ok: false }; }
}

export function readEvents({ to = null } = {}) {
  let raw;
  try { raw = fs.readFileSync(ledgerPath(), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    let e; try { e = JSON.parse(t); } catch { continue; }
    if (to != null && e.to !== to) continue;
    out.push(e);
  }
  return out;
}

// 某类投影已经报到第几条：用于判断游标落盘后台账是否补齐（不改写历史，只追加缺失那条）。
export function projectedUpTo(to, evt) {
  let max = 0;
  for (const e of readEvents({ to })) if (e.evt === evt) max = Math.max(max, Number(e.upTo) || 0);
  return max;
}

// 把某 peer 的事件 reduce 成最新状态。
export function peerState(to) {
  const st = {
    to,
    seededUpTo: null,
    observedUpTo: 0,
    ackUpTo: 0,
    attempts: 0,
    acceptedAttempts: 0,
    lastWakeAt: 0,
    lastOk: null,
    lastAttemptUpTo: 0,
    lastRequestId: null,
    lastAttemptNo: 0,
    stalled: false,
    stalledUpTo: 0,
    stalledSince: null,
    lastError: null,
    reopenedUpTo: 0,
  };
  for (const e of readEvents({ to })) {
    if (e.evt === 'seeded') {
      st.seededUpTo = Math.max(Number(st.seededUpTo) || 0, Number(e.upTo) || 0);
    } else if (e.evt === 'woke') {
      st.attempts += 1;
      st.lastWakeAt = Date.parse(e.at) || 0;
      st.lastOk = Boolean(e.accepted ?? e.ok);
      if (st.lastOk) st.acceptedAttempts += 1;
      st.lastAttemptUpTo = Number(e.throughSeq ?? e.upTo) || 0;
      st.lastRequestId = e.requestId || null;
      st.lastAttemptNo = Number(e.attemptNo) || st.attempts;
      st.lastError = e.error || null;
    } else if (e.evt === 'deduped') {
      // A deduped response means the bridge already accepted this exact attempt.
      // Count it so the next due retry uses a new attemptNo and can wake again.
      st.attempts += 1;
      st.acceptedAttempts += 1;
      st.lastWakeAt = Date.parse(e.at) || 0;
      st.lastOk = true;
      st.lastAttemptUpTo = Number(e.throughSeq ?? e.upTo) || 0;
      st.lastRequestId = e.requestId || null;
      st.lastAttemptNo = Number(e.attemptNo) || st.attempts;
    } else if (e.evt === 'stalled') {
      st.stalled = true;
      st.stalledUpTo = Number(e.stalledUpTo ?? e.upTo) || 0;
      st.stalledSince = e.at || null;
      st.lastError = e.error || st.lastError;
    } else if (e.evt === 'reopened') {
      const upTo = Number(e.upTo) || 0;
      if (upTo >= st.stalledUpTo) {
        st.stalled = false;
        st.stalledUpTo = 0;
        st.stalledSince = null;
        st.attempts = 0;
        st.acceptedAttempts = 0;
        st.lastWakeAt = 0;
        st.lastAttemptUpTo = Math.min(st.lastAttemptUpTo, upTo);
        st.reopenedUpTo = Math.max(st.reopenedUpTo, upTo);
      }
    } else if (e.evt === 'observed' || e.evt === 'acked') {
      // Legacy 'acked' was written from the read cursor, so it maps to observed only.
      st.observedUpTo = Math.max(st.observedUpTo, Number(e.upTo) || 0);
    } else if (e.evt === 'ack') {
      st.ackUpTo = Math.max(st.ackUpTo, Number(e.upTo) || 0);
      st.observedUpTo = Math.max(st.observedUpTo, Number(e.upTo) || 0);
    } else if (e.evt === 'reset') {
      /* 预留 */
    }
  }
  return st;
}

export const MAX_ATTEMPTS = 8;
export const MAX_ACCEPTED_ATTEMPTS = 2;
export const ACCEPTED_REMINDER_MS = 10 * 60 * 1000;
const BASE_BACKOFF_MS = 30 * 1000;
const MAX_BACKOFF_MS = 10 * 60 * 1000;
export function backoffMs(attempts) {
  const n = Math.max(1, Number(attempts) || 1);
  return Math.min(BASE_BACKOFF_MS * Math.pow(2, n - 1), MAX_BACKOFF_MS);
}

export function stateLabel(st, total, cursor) {
  const pending = Math.max(0, Number(total || 0) - Number(cursor || 0));
  if (pending <= 0) return 'observed';
  if (st && st.stalled && Number(total || 0) <= Number(st.stalledUpTo || 0)) return 'stalled';
  if (st && st.lastAttemptUpTo >= Number(total || 0)) return 'woken';
  if (st && st.attempts > 0) return 'woken';
  return 'queued';
}

export function messageState(st, seq, total) {
  const n = Number(seq) || 0;
  if (st && st.ackUpTo >= n) return 'acknowledged';
  if (st && st.observedUpTo >= n) return 'observed';
  if (st && st.stalled && n <= Number(st.stalledUpTo || 0)) return 'stalled';
  if (st && st.lastAttemptUpTo >= n) return 'woken';
  return 'queued';
}