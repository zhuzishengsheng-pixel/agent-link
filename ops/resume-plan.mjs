#!/usr/bin/env node
// resume-plan.mjs —— 重启续跑计划：可执行步骤图（DAG）+ 计划驱动推进 + 仅保底的保险丝。
//
// 语义（2026-11-14 用户定调）：
//   · 防死锁靠“把计划设好”：步骤有依赖、有 owner、有可验收的 doneWhen；可执行步逐个推进，
//     全部 done → plan done → watch 立即停止。
//   · 超时/无反馈只是保险丝：全局 deadline（默认 2h）或单步 no-progress 超时 → plan stalled，
//     停止所有唤醒并告警；不用超时来“催”进度。
//   · 每轮只唤醒“依赖已全部 done 的可执行步”的 owner；同一步未 done 只按指数退避重唤醒（≤ maxPerPeer）。
//
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { send as bridgeSend, health as bridgeHealth, loadConfig } from '../adapters/qoder-bridge.mjs';
import { readAckCursor } from '#delivery/mailbox.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_MAX_PER_STEP = 3;
export const DEFAULT_BACKOFF_MS = 60 * 1000;
export const DEFAULT_DEADLINE_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_STEP_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_MIN_INTERVAL_MS = 30 * 1000;
export const MAX_DEADLINE_MS = 24 * 60 * 60 * 1000;
export const MAX_STEPS = 64;
export const MAX_BACKOFF_CAP_MS = 30 * 60 * 1000;
const STEP_STATES = ['pending', 'running', 'done', 'blocked'];
const DONE_KINDS = ['ack', 'artifact', 'status', 'manual'];

export function homeDir() {
  return path.resolve(process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link'));
}
export function runDir(home = homeDir()) { return path.join(home, 'run'); }
export function planPath(home = homeDir()) { return path.join(runDir(home), 'resume-plan.json'); }
export function lockPath(home = homeDir()) { return path.join(runDir(home), 'resume-plan.lock'); }
export function eventsPath(home = homeDir()) { return path.join(runDir(home), 'resume-events.jsonl'); }
export function alertPath(home = homeDir()) { return path.join(runDir(home), 'resume-alert.json'); }
export function donePath(home = homeDir()) { return path.join(runDir(home), 'resume-done.json'); }
export function auditPath(home = homeDir()) { return path.join(home, 'log', 'resume-watch-audit.jsonl'); }

function nowIso(t = Date.now()) { return new Date(t).toISOString(); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function readJSON(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }
function operator() { return process.env.WSINDEX_OPERATOR || process.env.USERNAME || os.userInfo().username; }
function sha256File(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }
function num(v, dflt) { const n = Number(v); return Number.isFinite(n) ? n : dflt; }
function linesOf(p) { try { return fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean); } catch { return []; } }

export function audit(home, obj) {
  try {
    const p = auditPath(home);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.appendFileSync(p, JSON.stringify({ at: nowIso(), ...obj }) + '\n');
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------- 锁与原子写

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (e) { return Boolean(e && e.code === 'EPERM'); }
}

export async function withPlanLock(home, fn, { retries = 40, backoffMs = 50, staleMs = 120000 } = {}) {
  fs.mkdirSync(runDir(home), { recursive: true });
  const p = lockPath(home);
  for (let i = 0; i <= retries; i += 1) {
    let fd;
    try {
      fd = fs.openSync(p, 'wx');
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      const held = readJSON(p);
      let stale = false;
      try { stale = Date.now() - fs.statSync(p).mtimeMs > staleMs; } catch { stale = true; }
      if (held && held.pid && !pidAlive(held.pid)) stale = true;
      if (stale) { try { fs.unlinkSync(p); } catch { /* 别人先删 */ } continue; }
      if (i === retries) throw new Error('PLAN_LOCKED');
      await sleep(backoffMs * (i + 1));
      continue;
    }
    try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: nowIso() })); } finally { try { fs.closeSync(fd); } catch { /* 已关 */ } }
    const heartbeat = setInterval(() => {
      try {
        const cur = readJSON(p);
        if (!cur || cur.pid !== process.pid) return;
        const now = new Date();
        fs.utimesSync(p, now, now);
      } catch { /* 锁没了：tick 结束时仍会尝试清理 */ }
    }, 10000);
    if (typeof heartbeat.unref === 'function') heartbeat.unref();
    try { return await fn(); } finally {
      clearInterval(heartbeat);
      try { fs.unlinkSync(p); } catch { /* 已删 */ }
    }
  }
  throw new Error('PLAN_LOCKED');
}

export function readPlan(home = homeDir()) { return readJSON(planPath(home)); }

export function writePlanUnlocked(home, plan) {
  const p = planPath(home);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(plan, null, 2) + '\n');
  JSON.parse(fs.readFileSync(tmp, 'utf8'));
  fs.renameSync(tmp, p);
}

export async function mutatePlan(home, fn) {
  return withPlanLock(home, async () => {
    const plan = readPlan(home);
    if (!plan) return { ok: false, error: 'NO_PLAN' };
    const before = JSON.stringify(plan);
    const result = await fn(plan);
    if (result && result.changed === false) return result;
    if (JSON.stringify(plan) !== before) writePlanUnlocked(home, plan);
    return result || { ok: true };
  });
}

// ---------------------------------------------------------------- 计划模型

export function backoffFor(policy, attempts) {
  const base = Math.max(1000, num(policy && policy.backoffMs, DEFAULT_BACKOFF_MS));
  const n = Math.max(0, Number(attempts) || 0);
  return Math.min(base * 2 ** Math.max(0, n - 1), MAX_BACKOFF_CAP_MS);
}

function stepId(v) { return String(v || '').trim(); }
function ownerOf(o, fallbackInstance = null) {
  if (!o || typeof o !== 'object') o = {};
  const instance = String(o.instance || fallbackInstance || '').trim();
  if (!instance) throw new Error('owner.instance 不能为空');
  return { instance, sessionId: o.sessionId ? String(o.sessionId) : null };
}

function normalizeDoneWhen(dw) {
  if (!dw || typeof dw !== 'object') throw new Error('step.doneWhen 必须存在');
  const kind = String(dw.kind || '').trim();
  if (!DONE_KINDS.includes(kind)) throw new Error(`doneWhen.kind 只能是 ${DONE_KINDS.join('/')}`);
  const out = { kind };
  if (kind === 'artifact') {
    if (!dw.path || typeof dw.path !== 'string') throw new Error('artifact 验收需要 path');
    out.path = dw.path;
    if (dw.minBytes != null) {
      const n = Number(dw.minBytes);
      if (!Number.isFinite(n) || n < 0) throw new Error('artifact.minBytes 必须 >= 0');
      out.minBytes = Math.trunc(n);
    }
    if (dw.sha12 != null) {
      const s = String(dw.sha12).toLowerCase();
      if (!/^[0-9a-f]{12}$/.test(s)) throw new Error('artifact.sha12 必须是 12 位十六进制');
      out.sha12 = s;
    }
  } else if (kind === 'status') {
    if (!dw.token || typeof dw.token !== 'string') throw new Error('status 验收需要 token');
    out.token = dw.token;
    if (dw.mailbox) out.mailbox = String(dw.mailbox);
    if (dw.instance) out.instance = String(dw.instance);
  } else if (kind === 'ack') {
    if (dw.instance) out.instance = String(dw.instance);
  }
  return out;
}

function normalizeSteps(input, mainInstance) {
  const raw = Array.isArray(input) ? input : [];
  if (!raw.length) throw new Error('steps 不能为空（要可执行步骤图，不要只列 peers）');
  if (raw.length > MAX_STEPS) throw new Error(`steps 不能超过 ${MAX_STEPS}`);
  const ids = new Set();
  const steps = raw.map((s, i) => {
    if (!s || typeof s !== 'object') throw new Error(`steps[${i}] 必须是对象`);
    const id = stepId(s.id);
    if (!id) throw new Error(`steps[${i}].id 不能为空`);
    if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new Error(`step id 只允许字母数字._-：${id}`);
    if (ids.has(id)) throw new Error(`step id 重复：${id}`);
    ids.add(id);
    const title = String(s.title || '').trim();
    if (!title) throw new Error(`step ${id} 缺 title`);
    const owner = ownerOf(s.owner, mainInstance);
    const dependsOn = Array.isArray(s.dependsOn) ? [...new Set(s.dependsOn.map(stepId).filter(Boolean))] : [];
    if (dependsOn.includes(id)) throw new Error(`step ${id} 不能依赖自己`);
    const doneWhen = normalizeDoneWhen(s.doneWhen);
    return {
      id, title, owner, dependsOn,
      state: STEP_STATES.includes(s.state) ? s.state : 'pending',
      doneWhen,
      evidence: Array.isArray(s.evidence) ? s.evidence.map(String) : (s.evidence ? [String(s.evidence)] : []),
      attempts: 0,
      startedAt: null,
      lastWakeAt: null,
      nextAt: null,
      lastError: null,
      baseline: null,
      doneAt: null,
      doneBy: null,
    };
  });
  for (const s of steps) for (const dep of s.dependsOn) {
    if (dep === s.id) throw new Error(`step ${s.id} 不能依赖自己`);
    if (!ids.has(dep)) throw new Error(`step ${s.id} 依赖不存在的 ${dep}`);
  }
  // DAG 检测（Kahn）
  const indeg = new Map(steps.map((s) => [s.id, 0]));
  const out = new Map(steps.map((s) => [s.id, []]));
  for (const s of steps) for (const d of s.dependsOn) { indeg.set(s.id, indeg.get(s.id) + 1); out.get(d).push(s.id); }
  const q = steps.filter((s) => indeg.get(s.id) === 0).map((s) => s.id);
  let seen = 0;
  while (q.length) {
    const id = q.shift(); seen += 1;
    for (const n of out.get(id)) { indeg.set(n, indeg.get(n) - 1); if (indeg.get(n) === 0) q.push(n); }
  }
  if (seen !== steps.length) {
    const cyc = steps.filter((s) => indeg.get(s.id) > 0).map((s) => s.id);
    throw new Error(`步骤图有环：${cyc.join(',')}`);
  }
  return steps;
}

export function normalizePlan(input, { now = Date.now(), who = operator() } = {}) {
  if (!input || typeof input !== 'object') throw new Error('plan 必须是对象');
  const planId = String(input.planId || `rp-${new Date(now).toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex')}`);
  const goal = String(input.goal || '').trim();
  if (!goal) throw new Error('goal 不能为空');
  const mainAxisIn = input.mainAxis;
  if (!mainAxisIn || typeof mainAxisIn !== 'object') throw new Error('mainAxis 必须存在（协调者）');
  const mainAxis = ownerOf(mainAxisIn);
  const steps = normalizeSteps(input.steps, mainAxis.instance);
  const wp = input.wakePolicy || {};
  const wakePolicy = {
    maxPerPeer: Math.trunc(num(wp.maxPerPeer, DEFAULT_MAX_PER_STEP)),
    backoffMs: Math.trunc(num(wp.backoffMs, DEFAULT_BACKOFF_MS)),
    deadlineMs: Math.trunc(num(wp.deadlineMs, DEFAULT_DEADLINE_MS)),
    stepTimeoutMs: Math.trunc(num(wp.stepTimeoutMs, DEFAULT_STEP_TIMEOUT_MS)),
    minIntervalMs: Math.trunc(num(wp.minIntervalMs, DEFAULT_MIN_INTERVAL_MS)),
  };
  if (wakePolicy.maxPerPeer < 1 || wakePolicy.maxPerPeer > 10) throw new Error('wakePolicy.maxPerPeer 必须在 1..10');
  if (wakePolicy.backoffMs < 1000) throw new Error('wakePolicy.backoffMs 不能小于 1000');
  if (wakePolicy.deadlineMs <= 0 || wakePolicy.deadlineMs > MAX_DEADLINE_MS) throw new Error(`wakePolicy.deadlineMs 必须在 1..${MAX_DEADLINE_MS}（24h）`);
  if (wakePolicy.stepTimeoutMs <= 0 || wakePolicy.stepTimeoutMs > wakePolicy.deadlineMs) throw new Error('wakePolicy.stepTimeoutMs 必须 >0 且 <= deadlineMs');
  if (wakePolicy.minIntervalMs < 0) throw new Error('wakePolicy.minIntervalMs 不能为负');
  const onDone = input.onDone && typeof input.onDone === 'object' ? {
    path: input.onDone.path ? String(input.onDone.path) : null,
    note: input.onDone.note ? String(input.onDone.note) : null,
  } : null;
  return {
    planId, goal, createdAt: nowIso(now), status: 'armed',
    mainAxis,
    steps,
    wakePolicy,
    armedBy: String(input.armedBy || who),
    evidence: Array.isArray(input.evidence) ? input.evidence.map(String) : [planPath(), auditPath()],
    onDone,
    startedAt: null, endedAt: null, endReason: null, stalledReason: null,
    deadlineAt: nowIso(now + wakePolicy.deadlineMs),
    completion: { kind: 'steps-done', total: steps.length },
    sentKeys: [],
    restarts: [],
    validation: { mode: 'deferred', checkedAt: nowIso(now), note: 'arm 时不联网校验会话；wake/验收时由桥 health 与盘上证据给出真实结果' },
    audit: auditPath(),
  };
}

export function validatePlan(plan, { config = null } = {}) {
  const errors = [];
  if (!plan) return ['plan 不存在'];
  if (plan.wakePolicy.deadlineMs > MAX_DEADLINE_MS) errors.push('deadline 超过 24h');
  if (!config) { errors.push('bridge config 不可读，无法校验实例'); return errors; }
  const checkOwner = (role, owner) => {
    const inst = config.instances && config.instances[owner.instance];
    if (!inst) { errors.push(`${role} 实例不存在：${owner.instance}`); return; }
    if (inst.kind === 'room-only' || inst.port == null) errors.push(`${role} 实例没有可用桥口：${owner.instance}`);
  };
  checkOwner('mainAxis', plan.mainAxis);
  for (const s of plan.steps) {
    checkOwner(`step ${s.id} owner`, s.owner);
    if (!s.doneWhen) errors.push(`step ${s.id} 缺 doneWhen`);
  }
  return errors;
}

// ---------------------------------------------------------------- 盘上证据（验收）

function readCursorAt(home, name) {
  try { const j = readJSON(path.join(runDir(home), `inbox-cursor-${name}.json`)); return Number.isInteger(j.cursor) ? j.cursor : 0; } catch { return 0; }
}
function readAckCursorAt(home, name) {
  const prev = process.env.AGENT_LINK_HOME;
  try {
    process.env.AGENT_LINK_HOME = home;
    return readAckCursor(name);
  } finally {
    if (prev == null) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prev;
  }
}
function mailboxLines(home, name) {
  return linesOf(path.join(home, 'mailbox', `${name}.jsonl`));
}
function resolveArtifact(home, p) { return path.isAbsolute(p) ? p : path.resolve(home, p); }

function baselineFor(home, plan, step) {
  const dw = step.doneWhen;
  const mailbox = dw.mailbox || plan.mainAxis.instance;
  const ackInstance = dw.instance || step.owner.instance;
  return {
    at: nowIso(),
    mailbox,
    mailboxLines: dw.kind === 'status' ? mailboxLines(home, mailbox).length : null,
    cursor: dw.kind === 'ack' ? readAckCursorAt(home, ackInstance) : null,
    ackInstance: dw.kind === 'ack' ? ackInstance : null,
  };
}

/** 自动验收：artifact / status / ack 可验；manual 永远 false。返回 {done, evidence, reason}。 */
export function verifyStep(step, plan, { home = homeDir() } = {}) {
  if (!step || step.state === 'done') return { done: true, evidence: step && step.evidence, reason: 'already-done' };
  const dw = step.doneWhen || {};
  if (dw.kind === 'manual') return { done: false, reason: 'manual' };
  if (dw.kind === 'artifact') {
    const p = resolveArtifact(home, dw.path);
    let st;
    try { st = fs.statSync(p); } catch { return { done: false, reason: `artifact missing: ${p}` }; }
    if (!st.isFile()) return { done: false, reason: `artifact not a file: ${p}` };
    const min = dw.minBytes == null ? 1 : dw.minBytes;
    if (st.size < min) return { done: false, reason: `artifact too small: ${st.size} < ${min}` };
    let digest = null;
    if (dw.sha12) {
      try { digest = sha256File(p).slice(0, 12); } catch (e) { return { done: false, reason: `artifact unreadable: ${e && e.message}` }; }
      if (digest !== dw.sha12) return { done: false, reason: `artifact sha12 ${digest} != ${dw.sha12}` };
    }
    return { done: true, evidence: { kind: 'artifact', path: p, bytes: st.size, sha12: digest || sha256File(p).slice(0, 12) }, reason: 'artifact-ok' };
  }
  if (dw.kind === 'status') {
    const mailbox = dw.mailbox || plan.mainAxis.instance;
    const lines = mailboxLines(home, mailbox);
    const baseline = (step.baseline && step.baseline.mailboxLines) || 0;
    for (let i = baseline; i < lines.length; i += 1) {
      let msg; try { msg = JSON.parse(lines[i]); } catch { continue; }
      const text = String((msg && msg.text) || '');
      if (text.includes(dw.token)) return { done: true, evidence: { kind: 'status', mailbox, id: i + 1, token: dw.token, from: msg.from || null, at: msg.at || null }, reason: 'status-token' };
    }
    return { done: false, reason: `no token ${dw.token} after line ${baseline} in ${mailbox}` };
  }
  if (dw.kind === 'ack') {
    const inst = dw.instance || step.owner.instance;
    const cursor = readAckCursorAt(home, inst);
    const baseline = (step.baseline && step.baseline.cursor) || 0;
    if (cursor > baseline) return { done: true, evidence: { kind: 'ack', instance: inst, cursor, baseline }, reason: 'ack-cursor-advanced' };
    return { done: false, reason: `ack cursor ${cursor} <= baseline ${baseline} (${inst})` };
  }
  return { done: false, reason: `unknown doneWhen ${dw.kind}` };
}

// ---------------------------------------------------------------- 指针

export function pointerText(plan, step, home = homeDir()) {
  const p = planPath(home);
  const evidenceHint = step.doneWhen.kind === 'artifact' ? step.doneWhen.path
    : step.doneWhen.kind === 'status' ? `信箱回执含 token ${step.doneWhen.token}`
    : step.doneWhen.kind === 'ack' ? `让 ${step.doneWhen.instance || step.owner.instance} 显式调用 link_ack --up-to <seq>（读信不算 ack）`
    : '人工验收';
  return [
    `[RESUME] plan=${p} step=${step.id}`,
    `planId=${plan.planId} goal=${plan.goal}`,
    `step: ${step.title}`,
    `依赖：${step.dependsOn.length ? step.dependsOn.join(',') : '(无)'}；验收：${step.doneWhen.kind}（${evidenceHint}）`,
    `重启后请先读盘上的 plan 和你的任务状态，再继续；不要假设上下文还在。`,
    `完成后运行：node "${path.join(REPO_ROOT, 'resume-plan.mjs')}" done --step ${step.id} --evidence "<证据路径或说明>"`,
    `等待其它会话必须用 link_wait 并设超时（例如 120s），不要无限等；若超时，回报协调者或改计划，不要空转。`,
    `死线=${plan.deadlineAt}；单步超时=${plan.wakePolicy.stepTimeoutMs}ms；超时计划会 stalled 并停止唤醒。`,
  ].join('\n');
}

// ---------------------------------------------------------------- 推进

function depsDone(plan, step) {
  return step.dependsOn.every((id) => {
    const d = plan.steps.find((s) => s.id === id);
    return d && d.state === 'done';
  });
}
function allDone(plan) { return plan.steps.every((s) => s.state === 'done'); }
function stepById(plan, id) { return plan.steps.find((s) => s.id === id); }

function markPlanDone(home, plan, now, reason, auditFn) {
  plan.status = 'done'; plan.endedAt = nowIso(now); plan.endReason = reason;
  const receipt = { at: nowIso(now), planId: plan.planId, goal: plan.goal, reason, steps: plan.steps.map((s) => ({ id: s.id, title: s.title, state: s.state, evidence: s.evidence, doneAt: s.doneAt })) };
  try {
    fs.mkdirSync(runDir(home), { recursive: true });
    fs.writeFileSync(donePath(home), JSON.stringify(receipt, null, 2) + '\n');
    if (plan.onDone && plan.onDone.path) {
      const p = resolveArtifact(home, plan.onDone.path);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, JSON.stringify(receipt, null, 2) + '\n');
    }
  } catch { /* 回执写不动不阻断收口 */ }
  try { auditFn(home, { planId: plan.planId, action: 'done', reason, steps: plan.steps.length }); } catch { /* ignore */ }
}

function markStalled(home, plan, now, reason, auditFn) {
  plan.status = 'stalled'; plan.stalledReason = reason; plan.endedAt = nowIso(now);
  try { auditFn(home, { planId: plan.planId, action: 'stalled', reason }); } catch { /* ignore */ }
}

async function callHealth(healthFn, instance, opts) {
  try {
    const h = await healthFn(instance, opts);
    return { ok: Boolean(h && h.ok), error: h && h.error ? h.error.code || h.error.message : null };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

/**
 * 跑一轮：自动验收 → 只唤醒依赖已 done 的 pending 步 / 未 done 的 running 步（按退避）。
 * sendFn/healthFn/now 可注入（测试假桥/假时间）；返回 { action, status, wakes, nextAt, steps }
 */
export async function tickPlan({
  home = homeDir(), now = Date.now(), sendFn = bridgeSend, healthFn = bridgeHealth,
  config = null, configPath = null, trigger = 'manual', auditFn = audit, requireRestart = false,
} = {}) {
  return withPlanLock(home, async () => {
    const plan = readPlan(home);
    if (!plan) return { action: 'no-plan', status: 'none', wakes: [] };
    if (!Array.isArray(plan.steps) || plan.steps.length === 0) {
      plan.status = 'stalled'; plan.stalledReason = 'invalid_plan:no_steps'; plan.endedAt = nowIso(now);
      writePlanUnlocked(home, plan);
      return { action: 'stalled', status: plan.status, wakes: [], reason: plan.stalledReason, planId: plan.planId };
    }
    const notify = (obj) => { try { auditFn(home, obj); } catch { /* ignore */ } };
    let changed = false;
    if (requireRestart && plan.status === 'armed') {
      if (Date.parse(plan.deadlineAt) <= now) {
        markStalled(home, plan, now, 'deadline', notify);
        writePlanUnlocked(home, plan);
        return { action: 'stalled', status: plan.status, wakes: [], reason: 'deadline', planId: plan.planId, steps: stepsView(plan) };
      }
      const ev = restartEvidence(plan, { home, now });
      if (!ev.seen) {
        return { action: 'awaiting-restart', status: plan.status, wakes: [], reason: ev.reason, planId: plan.planId, steps: stepsView(plan) };
      }
      plan.restartEvidence = ev;
      changed = true;
      notify({ planId: plan.planId, action: 'restart-observed', source: ev.source, at: ev.at || null });
    }
    if (plan.status === 'armed') {
      plan.status = 'running';
      plan.startedAt = nowIso(now);
      for (const s of plan.steps) if (!s.baseline && (s.doneWhen.kind === 'status' || s.doneWhen.kind === 'ack')) s.baseline = baselineFor(home, plan, s);
      changed = true;
      notify({ planId: plan.planId, action: 'start', trigger, steps: plan.steps.length });
    }
    if (plan.status !== 'running') {
      if (changed) writePlanUnlocked(home, plan);
      return { action: 'inactive', status: plan.status, wakes: [], steps: stepsView(plan) };
    }

    // 保险丝：全局 deadline / 单步 no-progress / 单步唤醒上限。触发即停止，不再重试。
    if (Date.parse(plan.deadlineAt) <= now) {
      markStalled(home, plan, now, 'deadline', notify);
      writePlanUnlocked(home, plan);
      return { action: 'stalled', status: plan.status, wakes: [], reason: 'deadline', steps: stepsView(plan) };
    }
    // 自动验收（可连锁解锁；只验依赖已 done 的步，保持 DAG 语义）。
    const verified = [];
    for (let pass = 0; pass < plan.steps.length + 1; pass += 1) {
      let again = false;
      for (const s of plan.steps) {
        if (s.state === 'done' || !depsDone(plan, s)) continue;
        const v = verifyStep(s, plan, { home });
        if (v.done) {
          s.state = 'done'; s.doneAt = nowIso(now); s.doneBy = 'auto';
          s.evidence = [...(s.evidence || []), v.evidence];
          verified.push({ id: s.id, reason: v.reason });
          notify({ planId: plan.planId, action: 'step-done', step: s.id, by: 'auto', reason: v.reason, evidence: v.evidence });
          changed = true; again = true;
        }
      }
      if (!again) break;
    }
    if (allDone(plan)) {
      markPlanDone(home, plan, now, 'steps-complete', notify);
      writePlanUnlocked(home, plan);
      return { action: 'done', status: plan.status, wakes: [], verified, steps: stepsView(plan) };
    }

    for (const s of plan.steps) {
      if (s.state === 'running' && s.startedAt) {
        const started = Date.parse(s.startedAt);
        if (Number.isFinite(started) && now - started > plan.wakePolicy.stepTimeoutMs) {
          markStalled(home, plan, now, `step_timeout:${s.id}`, notify);
          writePlanUnlocked(home, plan);
          return { action: 'stalled', status: plan.status, wakes: [], reason: plan.stalledReason, steps: stepsView(plan) };
        }
      }
      if (s.state !== 'done' && s.attempts >= plan.wakePolicy.maxPerPeer) {
        markStalled(home, plan, now, `step_max_wakes:${s.id}`, notify);
        writePlanUnlocked(home, plan);
        return { action: 'stalled', status: plan.status, wakes: [], reason: plan.stalledReason, steps: stepsView(plan) };
      }
    }

    // 只挑“依赖全 done”的可执行步；running 的未完成步按退避重唤醒。
    const targets = [];
    for (const s of plan.steps) {
      if (s.state === 'done' || s.state === 'blocked' || !depsDone(plan, s)) continue;
      const due = !s.nextAt || now >= Date.parse(s.nextAt);
      if (s.state === 'pending' || (s.state === 'running' && due)) targets.push(s);
    }

    const wakes = [];
    const waitingBridge = [];
    for (const s of targets) {
      const h = await callHealth(healthFn, s.owner.instance, { config: config || undefined, configPath: configPath || undefined });
      if (!h.ok) {
        s.lastError = `NO_CHANNEL:${h.error || 'health failed'}`;
        s.nextAt = nowIso(now + Math.min(backoffFor(plan.wakePolicy, s.attempts + 1), 60 * 1000));
        waitingBridge.push({ step: s.id, instance: s.owner.instance, error: h.error });
        changed = true;
        continue;
      }
      if (s.state === 'pending') {
        s.state = 'running';
        s.startedAt = nowIso(now);
        if (!s.baseline) s.baseline = baselineFor(home, plan, s);
      }
      const wakeNo = s.attempts + 1;
      const sentKey = `${plan.planId}|${s.id}|${wakeNo}`;
      if (plan.sentKeys.includes(sentKey)) continue;
      plan.sentKeys.push(sentKey);
      s.attempts = wakeNo;
      s.lastWakeAt = nowIso(now);
      s.nextAt = nowIso(now + Math.max(plan.wakePolicy.minIntervalMs, backoffFor(plan.wakePolicy, wakeNo)));
      writePlanUnlocked(home, plan); // 先落 intent 再发：崩溃只丢这一次，不重放
      const requestId = `resume-${plan.planId}-${s.id}-${wakeNo}`;
      let r;
      try {
        r = await sendFn(s.owner.instance, { sessionId: s.owner.sessionId || undefined, text: pointerText(plan, s, home), mode: 'queue', requestId }, { config: config || undefined, configPath: configPath || undefined });
      } catch (e) {
        r = { ok: false, error: { code: 'SEND_THROW', message: String((e && e.message) || e) } };
      }
      const ok = Boolean(r && r.ok);
      if (ok) s.lastError = null;
      else s.lastError = r && r.error ? `${r.error.code || 'ERROR'}:${r.error.message || ''}`.slice(0, 240) : 'send failed';
      wakes.push({ step: s.id, owner: s.owner.instance, wakeNo, ok, via: r && r.via, error: s.lastError });
      notify({ planId: plan.planId, action: ok ? 'wake' : 'wake-failed', step: s.id, owner: s.owner.instance, wakeNo, requestId, trigger, error: s.lastError });
      changed = true;
      if (!ok && s.attempts >= plan.wakePolicy.maxPerPeer) {
        markStalled(home, plan, now, `step_send_failed:${s.id}`, notify);
        break;
      }
    }

    // 发送后再自动验收一次（owner 可能已经写好 artifact/回执）。
    for (const s of plan.steps) {
      if (s.state === 'done' || !depsDone(plan, s)) continue;
      const v = verifyStep(s, plan, { home });
      if (v.done) {
        s.state = 'done'; s.doneAt = nowIso(now); s.doneBy = 'auto';
        s.evidence = [...(s.evidence || []), v.evidence];
        verified.push({ id: s.id, reason: v.reason });
        notify({ planId: plan.planId, action: 'step-done', step: s.id, by: 'auto', reason: v.reason, evidence: v.evidence });
        changed = true;
      }
    }
    if (plan.status === 'running' && allDone(plan)) markPlanDone(home, plan, now, 'steps-complete', notify);
    if (plan.status === 'stalled') notify({ planId: plan.planId, action: 'stalled', reason: plan.stalledReason, trigger });

    let nextAt = null;
    if (plan.status === 'running') {
      const candidates = [Date.parse(plan.deadlineAt)];
      for (const s of plan.steps) {
        if (s.state === 'done' || s.state === 'blocked' || !depsDone(plan, s)) continue;
        if (s.nextAt) { const t = Date.parse(s.nextAt); if (t > now) candidates.push(t); }
        if (s.state === 'running' && s.startedAt) candidates.push(Date.parse(s.startedAt) + plan.wakePolicy.stepTimeoutMs);
      }
      nextAt = Math.min(...candidates.filter((x) => Number.isFinite(x) && x > now));
      if (!Number.isFinite(nextAt)) nextAt = Date.parse(plan.deadlineAt);
    }
    if (changed) writePlanUnlocked(home, plan);
    const action = plan.status === 'stalled' ? 'stalled'
      : plan.status === 'done' ? 'done'
      : verified.length ? 'verified'
      : wakes.length ? 'woke'
      : waitingBridge.length ? 'waiting-bridge' : 'idle';
    return { action, status: plan.status, wakes, verified, waitingBridge, nextAt, reason: plan.stalledReason || plan.endReason || null, steps: stepsView(plan) };
  });
}

function stepsView(plan) {
  return (Array.isArray(plan.steps) ? plan.steps : []).map((s) => ({ id: s.id, title: s.title, state: s.state, owner: s.owner, dependsOn: s.dependsOn, attempts: s.attempts, nextAt: s.nextAt, lastError: s.lastError, doneAt: s.doneAt, evidence: s.evidence }));
}

/** arm 之后是否真的重启过：post-restart 事件，或 bridge-watch 审计里 arm 之后的 bridge_loaded。 */
export function restartEvidence(plan, { home = homeDir(), now = Date.now() } = {}) {
  if (!plan) return { seen: false, reason: 'no-plan' };
  const created = Date.parse(plan.createdAt || '');
  if (!Number.isFinite(created)) return { seen: false, reason: 'bad-createdAt' };
  const post = (plan.restarts || []).find((r) => r.postAt && Date.parse(r.postAt) >= created);
  if (post) return { seen: true, source: 'post-restart-event', at: post.postAt };
  const auditFile = path.join(home, 'log', 'bridge-watch-audit.jsonl');
  for (const line of linesOf(auditFile)) {
    let row; try { row = JSON.parse(line); } catch { continue; }
    if (row.action !== 'bridge_loaded') continue;
    const t = Date.parse(row.at || '');
    if (Number.isFinite(t) && t >= created) return { seen: true, source: 'bridge-loaded', at: row.at, base: row.base || null, port: row.port || null };
  }
  return { seen: false, reason: 'no-restart-since-arm' };
}

export function planSummary(plan, now = Date.now(), home = homeDir()) {
  if (!plan) return { exists: false, status: 'none', steps: [] };
  const deadline = Date.parse(plan.deadlineAt || '');
  const active = ['armed', 'running'].includes(plan.status) && (!deadline || deadline > now);
  const sourceSteps = Array.isArray(plan.steps) ? plan.steps : [];
  const steps = stepsView(plan).map((s) => ({ ...s, depsDone: (s.dependsOn || []).every((id) => { const d = sourceSteps.find((x) => x.id === id); return d && d.state === 'done'; }) }));
  const runnable = steps.filter((s) => (s.state === 'pending' || s.state === 'running') && s.depsDone).map((s) => s.id);
  return {
    exists: true, planId: plan.planId, goal: plan.goal, status: plan.status, active,
    createdAt: plan.createdAt, startedAt: plan.startedAt, deadlineAt: plan.deadlineAt,
    remainingMs: deadline ? Math.max(0, deadline - now) : null,
    mainAxis: plan.mainAxis,
    steps, runnable,
    doneCount: steps.filter((s) => s.state === 'done').length,
    total: steps.length,
    stalledReason: plan.stalledReason, endReason: plan.endReason,
    restarts: plan.restarts || [], planPath: planPath(home),
  };
}

// ---------------------------------------------------------------- 操作

export async function armPlan({ home = homeDir(), input, file, force = false, armedBy = null, config = null, now = Date.now() } = {}) {
  if (!input && file) input = JSON.parse(fs.readFileSync(file, 'utf8'));
  const plan = normalizePlan(input, { now, who: armedBy || operator() });
  if (armedBy) plan.armedBy = String(armedBy);
  if (!input.evidence) plan.evidence = [planPath(home), auditPath(home)];
  let cfg = config;
  let cfgError = null;
  if (!cfg) {
    try { cfg = loadConfig(process.env.AGENT_LINK_CONFIG || undefined); } catch (e) { cfgError = String((e && e.message) || e); }
  }
  if (!cfg) throw new Error(`bridge config 不可读，无法校验实例：${cfgError || 'unknown'}`);
  const errors = validatePlan(plan, { config: cfg });
  if (errors.length) throw new Error(`arm 校验失败：${errors.join('；')}`);
  for (const s of plan.steps) if (s.doneWhen.kind === 'status' || s.doneWhen.kind === 'ack') s.baseline = baselineFor(home, plan, s);
  return withPlanLock(home, async () => {
    const existing = readPlan(home);
    if (existing && ['armed', 'running'].includes(existing.status)) {
      const dl = Date.parse(existing.deadlineAt || '');
      if (!dl || dl > now) {
        if (!force) {
          const e = new Error(`已有未结束计划 ${existing.planId}（${existing.status}），如要替换加 --force`);
          e.code = 'PLAN_EXISTS';
          throw e;
        }
      }
    }
    writePlanUnlocked(home, plan);
    audit(home, { planId: plan.planId, action: 'arm', by: plan.armedBy, goal: plan.goal, steps: plan.steps.map((s) => ({ id: s.id, owner: s.owner.instance, deps: s.dependsOn, doneWhen: s.doneWhen.kind })), deadlineAt: plan.deadlineAt });
    return { ok: true, plan };
  });
}

export async function doneStep({ home = homeDir(), step, evidence = null, note = '', by = operator(), now = Date.now() } = {}) {
  return mutatePlan(home, async (plan) => {
    const s = stepById(plan, String(step || ''));
    if (!s) throw new Error(`未知 step：${step}`);
    s.state = 'done'; s.doneAt = nowIso(now); s.doneBy = by;
    if (evidence) s.evidence = [...(s.evidence || []), String(evidence)];
    if (note) s.note = String(note);
    if (allDone(plan)) markPlanDone(home, plan, now, 'steps-complete', audit);
    audit(home, { planId: plan.planId, action: 'step-done', step: s.id, by, evidence: s.evidence });
    return { ok: true, changed: true, plan, step: s, allDone: allDone(plan) };
  });
}

export async function donePlan({ home = homeDir(), note = '', by = operator(), now = Date.now() } = {}) {
  return mutatePlan(home, async (plan) => {
    plan.status = 'done'; plan.endedAt = nowIso(now); plan.endReason = 'manual-done'; plan.doneNote = String(note || '');
    try { audit(home, { planId: plan.planId, action: 'done', by, note: plan.doneNote }); } catch { /* ignore */ }
    return { ok: true, changed: true, plan };
  });
}

export async function disarmPlan({ home = homeDir(), by = operator(), now = Date.now() } = {}) {
  return mutatePlan(home, async (plan) => {
    plan.status = 'done'; plan.endedAt = nowIso(now); plan.endReason = 'disarmed'; plan.disarmedBy = by;
    audit(home, { planId: plan.planId, action: 'disarm', by });
    return { ok: true, changed: true, plan };
  });
}

/** bridge-safe-restart 用：记一次重启前后事件，resume-watch 会收到 run/resume-events.jsonl 变化。 */
export async function recordRestart(home, plan, phase, { by = operator(), now = Date.now() } = {}) {
  if (!plan) return { ok: false, error: 'NO_PLAN' };
  const event = { type: `${phase}-restart`, planId: plan.planId, at: nowIso(now), by };
  try { fs.appendFileSync(eventsPath(home), JSON.stringify(event) + '\n'); } catch { /* ignore */ }
  return mutatePlan(home, async (p) => {
    p.restarts = p.restarts || [];
    if (phase === 'pre-restart') p.restarts.push({ preAt: event.at, by });
    else {
      const last = p.restarts[p.restarts.length - 1];
      if (last && !last.postAt) last.postAt = event.at; else p.restarts.push({ postAt: event.at, by });
    }
    return { ok: true, changed: true, event };
  });
}

// ---------------------------------------------------------------- CLI

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      out[k] = v;
    } else out._.push(a);
  }
  return out;
}

function printPlan(plan, json, home = homeDir()) {
  const s = planSummary(plan, Date.now(), home);
  if (json) return process.stdout.write(JSON.stringify(s, null, 2) + '\n');
  if (!s.exists) return process.stdout.write('resume-plan: 无计划\n');
  const L = [
    `resume-plan ${s.status}${s.active ? ' (active)' : ''}  planId=${s.planId}  ${s.doneCount}/${s.total} steps done`,
    `  goal=${s.goal}`,
    `  mainAxis(协调者)=${s.mainAxis.instance} session=${s.mainAxis.sessionId || '(managementSession)'}`,
    `  deadline=${s.deadlineAt} remaining=${s.remainingMs == null ? '-' : Math.round(s.remainingMs / 1000) + 's'}`,
    `  runnable=[${s.runnable.join(',')}]`,
  ];
  for (const st of s.steps) L.push(`  step ${st.id} [${st.state}] owner=${st.owner.instance} deps=[${st.dependsOn.join(',')}] attempts=${st.attempts}${st.lastError ? ` err=${st.lastError}` : ''}`);
  if (s.stalledReason) L.push(`  STALLED reason=${s.stalledReason}`);
  if (s.endReason) L.push(`  end=${s.endReason}`);
  process.stdout.write(L.join('\n') + '\n');
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const args = parseArgs(argv.slice(1));
  const home = args.home ? path.resolve(String(args.home)) : homeDir();
  const json = Boolean(args.json);
  if (cmd === 'arm') {
    if (!args.file) { console.error('usage: resume-plan.mjs arm --file <json> [--force]'); process.exit(2); }
    const r = await armPlan({ home, file: path.resolve(String(args.file)), force: Boolean(args.force), armedBy: args['armed-by'] ? String(args['armed-by']) : null });
    process.stdout.write(JSON.stringify({ ok: true, planPath: planPath(home), plan: r.plan }, null, 2) + '\n');
    return;
  }
  if (cmd === 'status') { printPlan(readPlan(home), json, home); return; }
  if (cmd === 'done') {
    if (args.step) {
      const r = await doneStep({ home, step: args.step, evidence: args.evidence ? String(args.evidence) : null, note: args.note ? String(args.note) : '' });
      if (!r.ok) { console.error(r.error || 'done failed'); process.exit(1); }
      process.stdout.write(JSON.stringify({ ok: true, step: r.step.id, allDone: r.allDone, status: r.plan.status }, null, 2) + '\n');
      return;
    }
    const r = await donePlan({ home, note: args.note ? String(args.note) : '' });
    if (!r.ok) { console.error(r.error || 'done failed'); process.exit(1); }
    process.stdout.write(JSON.stringify({ ok: true, status: r.plan.status, endReason: r.plan.endReason }, null, 2) + '\n');
    return;
  }
  if (cmd === 'disarm') {
    const r = await disarmPlan({ home });
    if (!r.ok) { console.error(r.error || 'disarm failed'); process.exit(1); }
    process.stdout.write(JSON.stringify({ ok: true, status: r.plan.status, endReason: r.plan.endReason }, null, 2) + '\n');
    return;
  }
  if (cmd === 'tick') {
    const r = await tickPlan({ home, trigger: 'cli' });
    process.stdout.write(JSON.stringify(r, null, 2) + '\n');
    return;
  }
  console.error('usage: resume-plan.mjs <arm --file <json>|status|done [--step <id> --evidence <e>]|disarm|tick> [--json]');
  process.exit(2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(String((e && e.stack) || e)); process.exit(1); });
}