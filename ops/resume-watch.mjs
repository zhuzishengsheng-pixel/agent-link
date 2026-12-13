#!/usr/bin/env node
// resume-watch.mjs —— 重启续跑计划的事件驱动守护。
//
// 触发源只有三个（没有定时巡检）：
//   1) 启动一次；
//   2) run/ 下 resume-plan.json / resume-acks / resume-events 变化（arm、ack、重启事件）；
//   3) log/bridge-watch-audit.jsonl 出现新行（桥口 loaded 时立即试唤醒）。
// 需要延后重试时只设“下一个有界时间点”的单次定时器（指数退避，封顶 5 分钟），
// 计划 done/expired/stalled 后不再设任何定时器。
//
//   node resume-watch.mjs           常驻
//   node resume-watch.mjs --once    跑一轮就退出（测试/排障）
//   node resume-watch.mjs --check   只读显示计划摘要
//
// env：AGENT_LINK_HOME、AGENT_LINK_RESUME_WATCH=0 关闭、AGENT_LINK_CONFIG 指定桥配置。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { homeDir, readPlan, planSummary, tickPlan, alertPath, auditPath } from './resume-plan.mjs';
import { isPaused } from './control.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEBOUNCE_MS = 600;
const MAX_TIMER_MS = 5 * 60 * 1000;
function runDir(home = homeDir()) { return path.join(home, 'run'); }
function logDir(home = homeDir()) { return path.join(home, 'log'); }
function pidPath(home = homeDir()) { return path.join(runDir(home), 'resume-watch.pid'); }
function bridgeAudit(home = homeDir()) { return path.join(logDir(home), 'bridge-watch-audit.jsonl'); }

function enabled() { return String(process.env.AGENT_LINK_RESUME_WATCH || '') !== '0'; }
function stamp() { return new Date().toISOString(); }
function say(line) { process.stdout.write(`[${stamp()}] ${line}\n`); }
function readJSON(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }
function audit(home, obj) {
  try {
    fs.mkdirSync(logDir(home), { recursive: true });
    fs.appendFileSync(auditPath(home), JSON.stringify({ at: stamp(), ...obj }) + '\n');
  } catch { /* 审计失败不阻断 */ }
}
function writeAlert(home, r) {
  try {
    fs.mkdirSync(runDir(home), { recursive: true });
    const p = alertPath(home);
    const tmp = `${p}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({
      alert: true, at: stamp(), planId: r.planId || null, status: r.status,
      reason: r.reason || r.stalledReason || null, next: '检查 resume-plan.mjs status；修正后用 arm 重新武装或 done/disarm 收口',
    }, null, 2) + '\n');
    fs.renameSync(tmp, p);
  } catch { /* 告警写不动不阻断 */ }
}

export async function runOnce({ home = homeDir(), trigger = 'manual' } = {}) {
  const r = await tickPlan({ home, trigger, requireRestart: trigger !== 'manual' });
  const plan = readPlan(home);
  const enriched = { ...r, planId: plan ? plan.planId : null };
  if (r.action === 'stalled' || r.action === 'expired') {
    writeAlert(home, enriched);
    audit(home, { action: 'alert', planId: enriched.planId, status: r.status, reason: r.reason, trigger });
  }
  const quiet = (r.action === 'inactive' || r.action === 'no-plan')
    && (!Array.isArray(r.wakes) || r.wakes.length === 0)
    && trigger !== 'startup' && trigger !== 'once';
  if (!quiet) audit(home, { action: 'tick', planId: enriched.planId, trigger, result: { action: r.action, status: r.status, wakes: r.wakes || [], waitingBridge: r.waitingBridge || [], nextAt: r.nextAt || null } });
  return enriched;
}

async function main() {
  const mode = process.argv[2] || '--watch';
  const home = homeDir();
  if (!enabled()) { process.stdout.write('resume-watch 已关闭（AGENT_LINK_RESUME_WATCH=0）\n'); return; }
  if (mode === '--check') {
    const p = readPlan(home);
    const s = planSummary(p, Date.now(), home);
    process.stdout.write(JSON.stringify(s, null, 2) + '\n');
    return;
  }
  if (mode === '--once') {
    const r = await runOnce({ home, trigger: 'once' });
    process.stdout.write(JSON.stringify(r, null, 2) + '\n');
    return;
  }

  fs.mkdirSync(runDir(home), { recursive: true });
  const existing = readJSON(pidPath(home));
  if (existing && Number.isInteger(existing.pid) && existing.pid > 0 && existing.pid !== process.pid) {
    try { process.kill(existing.pid, 0); say(`已有 resume-watch 在跑 pid=${existing.pid}，退出`); return; }
    catch { /* 残留 pidfile */ }
  }
  fs.writeFileSync(pidPath(home), JSON.stringify({ pid: process.pid, startedAt: stamp(), repo: REPO_ROOT }) + '\n');

  let timer = null;
  let ticking = false;
  let pending = false;
  const debounce = new Map();
  const watchers = [];

  function clearTimer() { if (timer) { clearTimeout(timer); timer = null; } }

  function scheduleNext(r) {
    clearTimer();
    if (!r || !['armed', 'running'].includes(r.status)) return;
    if (r.nextAt) {
      const ms = Math.max(1000, Math.min(MAX_TIMER_MS, Number(r.nextAt) - Date.now()));
      timer = setTimeout(() => tick('timer'), ms);
      if (typeof timer.unref === 'function') timer.unref();
      return;
    }
    const p = readPlan(home);
    const dl = p ? Date.parse(p.deadlineAt || '') : NaN;
    if (Number.isFinite(dl) && dl > Date.now()) {
      timer = setTimeout(() => tick('deadline'), Math.max(1000, Math.min(MAX_TIMER_MS, dl - Date.now())));
      if (typeof timer.unref === 'function') timer.unref();
    }
  }

  async function tick(trigger) {
    if (ticking) { pending = true; return; }
    ticking = true;
    try {
      const plan = readPlan(home);
      const inst = plan && plan.mainAxis && plan.mainAxis.instance;
      if (plan && inst && isPaused({ instance: inst })) {
        clearTimer();
        audit(home, { action: 'paused', planId: plan.planId, instance: inst, trigger });
        return;
      }
      const r = await runOnce({ home, trigger });
      scheduleNext(r);
    } catch (e) {
      audit(home, { action: 'error', trigger, error: String((e && e.message) || e).slice(0, 240) });
      // 锁冲突/临时错误：有界短重试，不无限循环。
      clearTimer();
      timer = setTimeout(() => tick('retry'), 5000);
    } finally {
      ticking = false;
      if (pending) { pending = false; timer = setTimeout(() => tick('coalesced'), 50); }
    }
  }

  function schedule(trigger, filename) {
    const key = trigger;
    const prev = debounce.get(key);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      debounce.delete(key);
      tick(filename || trigger);
    }, DEBOUNCE_MS);
    debounce.set(key, t);
  }

  function watchDir(p, filter) {
    try {
      const w = fs.watch(p, { persistent: true }, (evt, name) => {
        // Windows 上 fs.watch 会给出 filename=null 的元数据事件；如果拿它当触发源，
        // 本进程自己写审计就会形成 0.6s 一次的空转。只认具名且命中 filter 的事件。
        if (!name) return;
        if (filter(String(name))) schedule('watch');
      });
      w.on('error', () => { /* 目录被替换时忽略；下次事件会重建 */ });
      watchers.push(w);
    } catch { /* 不存在就跳过 */ }
  }

  watchDir(runDir(home), (n) => {
    // 锁文件/临时文件是本进程每次 tick 都会创建删除的，必须排除，否则自己触发自己。
    if (/^resume-plan\.lock$/i.test(n) || /^resume-watch\.pid$/i.test(n) || /\.tmp-/i.test(n)) return false;
    return /^resume-(plan\.json|events\.jsonl|alert\.json|done\.json)$/i.test(n) || /^control-state\.json$/i.test(n);
  });
  watchDir(logDir(home), (n) => /^bridge-watch-audit\.jsonl$/i.test(n));

  const quit = () => {
    say('退出');
    clearTimer();
    for (const t of debounce.values()) clearTimeout(t);
    for (const w of watchers) { try { w.close(); } catch { /* 已关 */ } }
    try { fs.unlinkSync(pidPath(home)); } catch { /* 已删 */ }
    process.exit(0);
  };
  process.on('SIGTERM', quit);
  process.on('SIGINT', quit);

  audit(home, { action: 'start', pid: process.pid, planPath: path.join(runDir(home), 'resume-plan.json') });
  say(`resume-watch 启动 pid=${process.pid} home=${home}（事件驱动；只有 armed/running plan 才动作）`);
  await tick('startup');
  // fs.watch 句柄让进程常驻；没有计划时不会设任何定时器。
}

const isMain = (() => {
  try {
    if (!process.argv[1]) return false;
    const a = path.resolve(process.argv[1]);
    const b = fileURLToPath(import.meta.url);
    return a === path.resolve(b) || (process.platform === 'win32' && a.toLowerCase() === path.resolve(b).toLowerCase());
  } catch { return false; }
})();

if (isMain) main().catch((e) => { process.stderr.write(`resume-watch 异常：${(e && e.stack) || e}\n`); process.exitCode = 1; });