// effects.mjs —— 批准后要执行的动作队列：append-only 事实 + 可重建投影。
// 队列只记录“已被人批准的动作”；它不替代审批，也不替代审计链。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { withFileLock } from '#core/file-lock.mjs';

export const EFFECT_STATES = Object.freeze(['queued', 'awaiting_retry', 'notified', 'manual', 'running', 'done', 'failed', 'stalled']);
export const MAX_EFFECT_ATTEMPTS_DEFAULT = 5;

function homeDir(home) { return path.resolve(home || process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link')); }
export function effectsPath(home) { return path.join(homeDir(home), 'run', 'effects.jsonl'); }
export function effectsProjectionPath(home) { return path.join(homeDir(home), 'run', 'effects.json'); }
function effectsLockPath(home) { return path.join(homeDir(home), 'run', 'locks', 'effects.lock'); }
function nowIso() { return new Date().toISOString(); }
function sha256(text) { return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex'); }
function cell(v) { return String(v == null ? '' : v); }
function canonical(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object') {
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(String(value));
}
function parseEvents(text) {
  const events = [];
  let badFrames = 0;
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const j = JSON.parse(line);
      if (j && j.effectId) events.push(j);
      else badFrames += 1;
    } catch { badFrames += 1; }
  }
  return { events, badFrames };
}
function readEvents(home) {
  try { return { ...parseEvents(fs.readFileSync(effectsPath(home), 'utf8')), missing: false }; }
  catch (e) {
    if (e && e.code === 'ENOENT') return { events: [], badFrames: 0, missing: true };
    return { events: [], badFrames: 0, missing: true, error: String((e && e.message) || e).slice(0, 200) };
  }
}
function appendEventLocked(home, evt) {
  const p = effectsPath(home);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const fd = fs.openSync(p, 'a');
  try {
    fs.writeSync(fd, JSON.stringify(evt) + '\n');
    try { fs.fsyncSync(fd); } catch { /* ignore */ }
  } finally { fs.closeSync(fd); }
}
function projectionFrom(events) {
  const map = new Map();
  for (const e of events) {
    const id = e.effectId;
    if (!id) continue;
    let cur = map.get(id);
    if (!cur) {
      cur = {
        effectId: id, approvalId: e.approvalId || null, verb: e.verb || null,
        args: e.args || {}, target: e.target || null, replyTo: e.replyTo || null,
        requestedBy: e.requestedBy || null, mode: e.mode || null,
        idempotencyKey: e.idempotencyKey || null, state: 'queued',
        attempts: 0, leaseUntil: null, nextAt: null, result: null, error: null,
        createdAt: e.at || null, updatedAt: e.at || null,
      };
      map.set(id, cur);
    }
    if (e.at) cur.updatedAt = e.at;
    if (e.evt === 'queued') {
      cur.state = 'queued';
      cur.nextAt = e.nextAt || e.at || cur.createdAt;
      cur.error = null;
    } else if (e.evt === 'awaiting_retry' || e.evt === 'notified' || e.evt === 'manual') {
      cur.state = e.evt === 'awaiting_retry' ? 'awaiting_retry' : (e.evt === 'manual' ? 'manual' : 'notified');
    } else if (e.evt === 'running') {
      cur.state = 'running';
      cur.attempts = Number(e.attempts) || cur.attempts + 1;
      cur.leaseUntil = e.leaseUntil || null;
    } else if (e.evt === 'done') {
      cur.state = 'done';
      cur.result = e.result ?? null;
      cur.error = null;
      cur.leaseUntil = null;
    } else if (e.evt === 'failed') {
      cur.state = 'failed';
      cur.error = e.error ?? null;
      cur.leaseUntil = null;
    } else if (e.evt === 'retry') {
      cur.state = 'queued';
      cur.error = e.error ?? null;
      cur.nextAt = e.nextAt || e.at || null;
      cur.leaseUntil = null;
    } else if (e.evt === 'stalled') {
      cur.state = 'stalled';
      cur.error = e.error ?? null;
      cur.leaseUntil = null;
    }
    if (e.attempts != null) cur.attempts = Number(e.attempts) || cur.attempts;
  }
  const effects = [...map.values()].sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0));
  return { version: 1, generatedAt: nowIso(), effects };
}
function writeProjectionLocked(home, events) {
  const p = effectsProjectionPath(home);
  const doc = projectionFrom(events);
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n');
    fs.renameSync(tmp, p);
    return { ok: true, path: p, effects: doc.effects };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    return { ok: false, error: { code: 'PROJECTION_FAILED', message: String((e && e.message) || e).slice(0, 200) } };
  }
}
function readProjectionFromDisk(home) {
  try {
    const j = JSON.parse(fs.readFileSync(effectsProjectionPath(home), 'utf8'));
    return { ok: true, effects: Array.isArray(j.effects) ? j.effects : [] };
  } catch { return { ok: false, effects: [] }; }
}

export function readEffects({ home, state = null, approvalId = null } = {}) {
  const r = readProjectionFromDisk(home);
  let effects = r.effects;
  if (state) effects = effects.filter((e) => e.state === state);
  if (approvalId) effects = effects.filter((e) => e.approvalId === approvalId);
  return { ok: true, path: effectsProjectionPath(home), effects, total: effects.length };
}

export function effectByApproval({ home, approvalId } = {}) {
  if (!approvalId) return null;
  return readEffects({ home, approvalId }).effects[0] || null;
}

export function effectSummary({ home } = {}) {
  const effects = readProjectionFromDisk(home).effects;
  const counts = {};
  for (const s of EFFECT_STATES) counts[s] = 0;
  for (const e of effects) if (counts[e.state] != null) counts[e.state] += 1;
  return { ok: true, total: effects.length, counts, stalled: counts.stalled, running: counts.running, queued: counts.queued, awaitingRetry: counts.awaiting_retry };
}

export async function enqueueEffect({
  home, approvalId = null, verb, args = {}, target = null, replyTo = null, requestedBy = null,
  mode = 'auto', idempotencyKey = null, state = null, leaseMs = 60000,
} = {}) {
  if (!verb) return { ok: false, error: { code: 'BAD_INPUT', message: 'verb 必填' } };
  if (args != null && typeof args !== 'object') return { ok: false, error: { code: 'BAD_INPUT', message: 'args 必须是对象' } };
  const h = homeDir(home);
  const key = idempotencyKey || (approvalId ? `approval:${approvalId}` : `verb:${sha256(canonical(args))}`);
  const initial = state || (mode === 'resume' ? 'awaiting_retry' : mode === 'notify' ? 'notified' : mode === 'manual' ? 'manual' : 'queued');
  return withFileLock(effectsLockPath(h), async () => {
    const cur = readEvents(h);
    const existing = projectionFrom(cur.events).effects.find((e) => e.idempotencyKey === key);
    if (existing) return { ok: true, duplicate: true, effect: existing, path: effectsProjectionPath(h) };
    const effectId = `eff_${crypto.randomUUID()}`;
    const at = nowIso();
    const evt = {
      v: 1, evt: initial === 'queued' ? 'queued' : initial, effectId, approvalId, verb,
      args, target, replyTo, requestedBy, mode, idempotencyKey: key, at,
      ...(initial === 'queued' ? { nextAt: at } : {}),
      ...(initial === 'manual' ? { note: 'manual-only; runner never executes this verb' } : {}),
      ...(initial === 'notified' ? { note: 'notify-only; requester must retry manually with approvalId' } : {}),
      leaseMs,
    };
    appendEventLocked(h, evt);
    const w = writeProjectionLocked(h, [...cur.events, evt]);
    if (!w.ok) return { ok: false, event: evt, error: w.error, path: effectsPath(h) };
    return { ok: true, duplicate: false, effect: projectionFrom([...cur.events, evt]).effects.find((e) => e.effectId === effectId), path: effectsProjectionPath(h) };
  });
}

export async function enqueueApprovedEffect(approval, { home } = {}) {
  if (!approval || approval.status !== 'approved') return { ok: true, skipped: 'not-approved' };
  if (!approval.verb) return { ok: false, skipped: 'no-verb', approvalId: approval.approvalId };
  const mode = approval.mode || approval.effectMode || (/^deploy\./.test(approval.verb) ? 'manual' : 'notify');
  return enqueueEffect({
    home, approvalId: approval.approvalId, verb: approval.verb, args: approval.args || {},
    target: approval.target || null, replyTo: approval.replyTo || null, requestedBy: approval.requester || approval.who || null,
    mode,
  });
}

export async function appendEffectCompletion({ home, effectId, state, result = null, error = null, retryMs = null, attempts = null } = {}) {
  if (!effectId) return { ok: false, error: { code: 'BAD_INPUT', message: 'effectId 必填' } };
  if (!['done', 'failed', 'retry', 'stalled'].includes(state)) return { ok: false, error: { code: 'BAD_INPUT', message: 'state 只能是 done|failed|retry|stalled' } };
  const h = homeDir(home);
  return withFileLock(effectsLockPath(h), async () => {
    const cur = readEvents(h);
    const proj = projectionFrom(cur.events);
    const eff = proj.effects.find((e) => e.effectId === effectId);
    if (!eff) return { ok: false, error: { code: 'NO_EFFECT', message: `没有这个 effectId：${effectId}` } };
    if (eff.state === 'done') return { ok: true, unchanged: true, effect: eff };
    const at = nowIso();
    const evt = {
      v: 1, evt: state, effectId, approvalId: eff.approvalId, verb: eff.verb,
      attempts: attempts == null ? eff.attempts : Number(attempts), at,
      ...(state === 'done' ? { result } : {}),
      ...(state !== 'done' ? { error } : {}),
      ...(state === 'retry' ? { nextAt: new Date(Date.now() + Math.max(1000, Number(retryMs) || 1000)).toISOString() } : {}),
    };
    appendEventLocked(h, evt);
    const w = writeProjectionLocked(h, [...cur.events, evt]);
    if (!w.ok) return { ok: false, error: w.error, event: evt };
    return { ok: true, effect: projectionFrom([...cur.events, evt]).effects.find((e) => e.effectId === effectId) };
  });
}

export async function claimDueEffect({ home, now = Date.now(), effectId = null } = {}) {
  const h = homeDir(home);
  return withFileLock(effectsLockPath(h), async () => {
    const cur = readEvents(h);
    const proj = projectionFrom(cur.events);
    const due = proj.effects.find((e) => (!effectId || e.effectId === effectId)
      && e.state === 'queued' && (!e.nextAt || Date.parse(e.nextAt) <= now));
    if (!due) return { ok: true, effect: null, nextDue: nextQueuedAt(proj.effects) };
    const at = nowIso();
    const leaseUntil = new Date(now + 60 * 1000).toISOString();
    const evt = { v: 1, evt: 'running', effectId: due.effectId, approvalId: due.approvalId, verb: due.verb, attempts: due.attempts + 1, at, leaseUntil };
    appendEventLocked(h, evt);
    const w = writeProjectionLocked(h, [...cur.events, evt]);
    if (!w.ok) return { ok: false, error: w.error };
    const effect = projectionFrom([...cur.events, evt]).effects.find((e) => e.effectId === due.effectId);
    return { ok: true, effect, nextDue: nextQueuedAt(projectionFrom([...cur.events, evt]).effects) };
  });
}

function nextQueuedAt(effects) {
  let next = null;
  for (const e of effects) {
    if (e.state !== 'queued' || !e.nextAt) continue;
    const ms = Date.parse(e.nextAt);
    if (!Number.isFinite(ms)) continue;
    if (next == null || ms < next) next = ms;
  }
  return next;
}

export async function recoverExpiredEffects({ home, now = Date.now(), maxAttempts = MAX_EFFECT_ATTEMPTS_DEFAULT } = {}) {
  const h = homeDir(home);
  return withFileLock(effectsLockPath(h), async () => {
    const cur = readEvents(h);
    const proj = projectionFrom(cur.events);
    const extra = [];
    let recovered = 0, stalled = 0;
    for (const e of proj.effects) {
      if (e.state !== 'running' || !e.leaseUntil || Date.parse(e.leaseUntil) > now) continue;
      if (e.attempts >= maxAttempts) {
        extra.push({ v: 1, evt: 'stalled', effectId: e.effectId, approvalId: e.approvalId, verb: e.verb, attempts: e.attempts, at: nowIso(), error: { code: 'LEASE_EXPIRED_MAX_ATTEMPTS', message: '执行租约过期且达到重试上限' } });
        stalled += 1;
      } else {
        extra.push({ v: 1, evt: 'retry', effectId: e.effectId, approvalId: e.approvalId, verb: e.verb, attempts: e.attempts, at: nowIso(), nextAt: new Date(now + 1000).toISOString(), error: { code: 'LEASE_EXPIRED', message: '执行租约过期，重新排队' } });
        recovered += 1;
      }
    }
    if (extra.length) {
      for (const x of extra) appendEventLocked(h, x);
      const w = writeProjectionLocked(h, [...cur.events, ...extra]);
      if (!w.ok) return { ok: false, error: w.error };
    }
    return { ok: true, recovered, stalled, effects: projectionFrom([...cur.events, ...extra]).effects };
  });
}

export default {
  effectsPath, effectsProjectionPath, readEffects, effectByApproval, effectSummary,
  enqueueEffect, enqueueApprovedEffect, appendEffectCompletion, claimDueEffect, recoverExpiredEffects,
};