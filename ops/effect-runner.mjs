#!/usr/bin/env node
// effect-runner.mjs —— 领取并执行已批准的效果；单实例、文件锁、append-only 状态。
// 只执行白名单动词；deploy/未知动词永不自动执行，留在 manual/notify。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ack } from '#delivery/mailbox.mjs';
import { deliver } from '#delivery/mailbox.mjs';
import { addTaskEntry, updateTaskEntry, deliverTaskEntry, acceptTaskEntry } from '#core/tree-store.mjs';
import { deliverTask, acceptTask } from '#core/coord.mjs';
import { interrupt } from '../adapters/qoder-bridge.mjs';
import { claimDueEffect, appendEffectCompletion, recoverExpiredEffects, MAX_EFFECT_ATTEMPTS_DEFAULT } from './effects.mjs';

const SELF = 'effect-runner';
const MAX_ATTEMPTS = Number(process.env.AGENT_LINK_EFFECT_MAX_ATTEMPTS) > 0
  ? Number(process.env.AGENT_LINK_EFFECT_MAX_ATTEMPTS) : MAX_EFFECT_ATTEMPTS_DEFAULT;
const PERMANENT = new Set(['BAD_INPUT', 'NO_IDENTITY', 'NO_TASK', 'NO_PROJECT', 'UNSUPPORTED_VERB']);

function homeDir() { return path.resolve(process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link')); }
function runDir() { return path.join(homeDir(), 'run'); }
function pidPath() { return path.join(runDir(), 'effect-runner.pid'); }
function stamp() { return new Date().toISOString(); }
function say(line) { process.stdout.write(`[${stamp()}] ${line}\n`); }

function failure(code, message, next = null, permanent = false) {
  return { ok: false, error: { code, message, next }, permanent };
}
function requireString(v, name) {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

export async function executeEffect(effect) {
  const verb = effect && effect.verb;
  const args = effect && effect.args && typeof effect.args === 'object' ? effect.args : {};
  if (!verb) return failure('BAD_INPUT', 'effect 没有 verb');
  if (/^deploy\./.test(verb)) return failure('MANUAL_REQUIRED', `${verb} 必须人工执行`, '按 runbook 手工部署；runner 不会自动动手', true);
  try {
    if (verb === 'link_ack') {
      const name = requireString(args.name, 'name') || requireString(effect.target, 'target');
      const upTo = Number(args.upTo);
      if (!name || !Number.isInteger(upTo) || upTo <= 0) return failure('BAD_INPUT', 'link_ack 需要 name 和正整数 upTo', null, true);
      return await ack({ name, upTo });
    }
    if (verb === 'link_task_add') {
      if (!args.project || !args.title) return failure('BAD_INPUT', 'link_task_add 需要 project/title', null, true);
      return await addTaskEntry({
        project: args.project, title: args.title, iteration: args.iteration ?? null,
        assignee: args.assignee ?? null, createdBy: args.createdBy || effect.requestedBy || SELF,
        artifact: args.artifact ?? null, note: args.note ?? null, who: args.who || effect.requestedBy || SELF,
      });
    }
    if (verb === 'link_task_update') {
      if (!args.task && !args.taskId) return failure('BAD_INPUT', 'link_task_update 需要 task/taskId', null, true);
      return await updateTaskEntry({
        project: args.project ?? null, task: args.task ?? null, taskId: args.taskId ?? null,
        status: args.status, artifact: args.artifact, updatedBy: args.updatedBy || effect.requestedBy || SELF,
        who: args.who || effect.requestedBy || SELF, note: args.note ?? null,
      });
    }
    if (verb === 'link_task_ack') {
      if (!args.task) return failure('BAD_INPUT', 'link_task_ack 需要 task', null, true);
      const by = args.instance || effect.requestedBy || SELF;
      // 先确认 claim 可交付，再写树；重试时 coord 的 delivered 状态是幂等的。
      const c = await deliverTask(args.task, { instance: args.instance || null, epoch: args.epoch ?? null, artifact: args.artifact ?? null });
      if (!c.ok) return c;
      const stored = await deliverTaskEntry({
        project: args.project ?? null, task: args.task, artifact: args.artifact ?? null,
        note: args.note ?? null, by,
      });
      return { ...stored, coord: c };
    }
    if (verb === 'link_task_accept') {
      if (!args.task) return failure('BAD_INPUT', 'link_task_accept 需要 task', null, true);
      const actor = args.by || args.instance || effect.requestedBy || SELF;
      const c = await acceptTask(args.task, {
        instance: args.instance || effect.requestedBy || null, epoch: args.epoch ?? null,
        by: actor, decision: args.decision || 'accept',
      });
      if (!c.ok) return c;
      const stored = await acceptTaskEntry({
        project: args.project ?? null, task: args.task, decision: args.decision || 'accept',
        evidence: args.evidence ?? null, note: args.note ?? null, by: actor,
      });
      if (!stored.ok) return { ...stored, coord: c, partial: 'claim 已验收但活树写入失败' };
      return { ...stored, coord: c };
    }
    if (verb === 'link_send') {
      if (!args.to || typeof args.text !== 'string' || !args.text.trim()) return failure('BAD_INPUT', 'link_send 需要 to/text', null, true);
      return await deliver({
        from: args.from || effect.requestedBy || SELF, to: args.to, text: args.text,
        meta: args.meta ?? null, scope: args.scope || 'agent',
        msgId: args.msgId || `effect-${effect.effectId}`,
      });
    }
    if (verb === 'link_interrupt') {
      if (!args.instance) return failure('BAD_INPUT', 'link_interrupt 需要 instance', null, true);
      return await interrupt(args.instance, { sessionId: args.session || null, requestId: args.requestId || `effect-${effect.effectId}` }, {});
    }
    return failure('UNSUPPORTED_VERB', `runner 不认识这个动词：${verb}`, '留在人工处理；不要把它加进自动执行白名单', true);
  } catch (e) {
    return failure('EXEC_FAILED', String((e && e.message) || e).slice(0, 300), '看 effect-runner 日志');
  }
}

function backoffMs(attempts) {
  return Math.min(5 * 60 * 1000, 1000 * (2 ** Math.max(0, Number(attempts || 1) - 1)));
}

let flushing = false;
let dirty = false;
let stopping = false;
let timer = null;
let watcher = null;

function clearTimer() { if (timer) { clearTimeout(timer); timer = null; } }
function scheduleAt(ms) {
  if (stopping) return;
  const wait = Math.max(200, Math.min(Number(ms) || 0, 10 * 60 * 1000));
  clearTimer();
  timer = setTimeout(() => { timer = null; flush('timer'); }, wait);
  if (typeof timer.unref === 'function') timer.unref();
}

export async function flush(trigger = 'manual') {
  if (stopping) return { ok: true, stopped: true };
  if (flushing) { dirty = true; return { ok: true, busy: true }; }
  flushing = true;
  clearTimer();
  const results = [];
  let nextDue = null;
  try {
    const rec = await recoverExpiredEffects({ maxAttempts: MAX_ATTEMPTS });
    if (rec.ok && (rec.recovered || rec.stalled)) say(`recovered expired leases: retry=${rec.recovered} stalled=${rec.stalled}`);
    for (;;) {
      const claimed = await claimDueEffect();
      if (!claimed.ok) { results.push({ ok: false, error: claimed.error }); break; }
      if (!claimed.effect) { nextDue = claimed.nextDue; break; }
      const effect = claimed.effect;
      say(`run ${effect.effectId} ${effect.verb} attempt=${effect.attempts}`);
      const out = await executeEffect(effect);
      if (out && out.ok) {
        await appendEffectCompletion({ effectId: effect.effectId, state: 'done', result: out, attempts: effect.attempts });
        results.push({ ok: true, effectId: effect.effectId, verb: effect.verb });
        continue;
      }
      const error = (out && out.error) || { code: 'EXEC_FAILED', message: '执行失败' };
      const attempts = effect.attempts;
      if (out && out.permanent || attempts >= MAX_ATTEMPTS) {
        await appendEffectCompletion({ effectId: effect.effectId, state: 'stalled', error, attempts });
        results.push({ ok: false, effectId: effect.effectId, verb: effect.verb, state: 'stalled', error });
        say(`stalled ${effect.effectId} ${effect.verb}: ${error.code || '?'}`);
      } else {
        const delay = backoffMs(attempts);
        await appendEffectCompletion({ effectId: effect.effectId, state: 'retry', error, retryMs: delay, attempts });
        results.push({ ok: false, effectId: effect.effectId, verb: effect.verb, state: 'queued', error, retryMs: delay });
        const due = Date.now() + delay;
        if (nextDue == null || due < nextDue) nextDue = due;
        say(`retry in ${delay}ms ${effect.effectId} ${effect.verb}: ${error.code || '?'}`);
      }
    }
  } catch (e) {
    results.push({ ok: false, error: { code: 'FLUSH_FAILED', message: String((e && e.message) || e).slice(0, 300) } });
    say(`flush error: ${String((e && e.message) || e).slice(0, 200)}`);
  } finally {
    flushing = false;
    if (dirty && !stopping) {
      dirty = false;
      setImmediate(() => flush('dirty'));
    } else if (!stopping && nextDue != null) {
      scheduleAt(nextDue - Date.now());
    }
  }
  return { ok: true, results, trigger };
}

function schedule(trigger) {
  if (stopping) return;
  clearTimer();
  timer = setTimeout(() => { timer = null; flush(trigger); }, 400);
  if (typeof timer.unref === 'function') timer.unref();
}

function watchEffects() {
  try {
    fs.mkdirSync(runDir(), { recursive: true });
    watcher = fs.watch(runDir(), (_evt, fn) => {
      if (!fn || /^effects\.(jsonl|json)$/i.test(String(fn))) schedule('effects');
    });
    watcher.on('error', () => { /* keep alive */ });
  } catch (e) {
    say(`watch error: ${String((e && e.message) || e).slice(0, 200)}`);
  }
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (e) { return Boolean(e && e.code === 'EPERM'); }
}
function existingPid() {
  try {
    const j = JSON.parse(fs.readFileSync(pidPath(), 'utf8'));
    return Number.isInteger(j.pid) && j.pid > 0 ? j.pid : null;
  } catch { return null; }
}
function removeOwnPid() {
  try {
    const j = JSON.parse(fs.readFileSync(pidPath(), 'utf8'));
    if (j && j.pid === process.pid) fs.unlinkSync(pidPath());
  } catch { /* ignore */ }
}

export function main() {
  if (process.argv.includes('--once')) {
    flush('once').then((r) => {
      process.stdout.write(JSON.stringify(r, null, 2) + '\n');
      const bad = r.results && r.results.some((x) => x.state === 'stalled');
      process.exit(bad ? 1 : 0);
    });
    return;
  }
  fs.mkdirSync(runDir(), { recursive: true });
  const existing = existingPid();
  if (existing && existing !== process.pid && pidAlive(existing)) {
    say(`已有 effect-runner 在跑 pid=${existing}，本进程退出`);
    return;
  }
  if (existing) try { fs.unlinkSync(pidPath()); } catch { /* ignore */ }
  fs.writeFileSync(pidPath(), JSON.stringify({ pid: process.pid, startedAt: stamp() }) + '\n');
  const quit = () => {
    stopping = true;
    clearTimer();
    try { if (watcher) watcher.close(); } catch { /* ignore */ }
    removeOwnPid();
    process.exit(0);
  };
  process.on('SIGTERM', quit);
  process.on('SIGINT', quit);
  say(`start pid=${process.pid} home=${homeDir()} maxAttempts=${MAX_ATTEMPTS}`);
  watchEffects();
  flush('startup');
  process.stdin.resume();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

export default { executeEffect, flush, main };