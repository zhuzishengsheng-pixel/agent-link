// control.mjs —— 人工介入事实：pause / resume / stop_task / note。
// 事实文件 append-only；control-state.json 是投影，可重建。效果层（mail-waker/wb-notify/resume-watch）
// 只读 isPaused；人叫停的任务必须人工 resume，不会自动恢复。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withFileLock } from '#core/file-lock.mjs';

function homeDir() { return path.resolve(process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link')); }
function runDir() { return path.join(homeDir(), 'run'); }
export function actionsPath() { return path.join(runDir(), 'human-actions.jsonl'); }
export function statePath() { return path.join(runDir(), 'control-state.json'); }
function lockPath() { return path.join(runDir(), 'locks', 'control.lock'); }
function now() { return new Date().toISOString(); }

const ACTIONS = new Set(['pause', 'resume', 'stop_task', 'note']);
const SCOPES = /^(global|instance:[^\s]+|project:[^\s]+|task:[^\s]+)$/;

function validScope(scope) {
  const s = String(scope || '').trim();
  return SCOPES.test(s) ? s : null;
}

function readActions() {
  let raw = '';
  try { raw = fs.readFileSync(actionsPath(), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { const a = JSON.parse(line); if (a && ACTIONS.has(a.action)) out.push(a); } catch { /* skip bad */ }
  }
  return out;
}

function buildState(actions) {
  const paused = new Map();
  const stopped = new Map();
  let lastSeq = 0;
  for (const a of actions) {
    lastSeq = Math.max(lastSeq, Number(a.seq) || 0);
    if (a.action === 'pause') paused.set(a.scope, a);
    else if (a.action === 'resume') {
      if (a.scope.startsWith('task:')) stopped.delete(a.scope);
      else paused.delete(a.scope);
    } else if (a.action === 'stop_task') stopped.set(a.scope, a);
  }
  return {
    version: 1,
    updatedAt: now(),
    lastSeq,
    paused: [...paused.values()],
    stopped: [...stopped.values()],
  };
}

export function readControlState() {
  try {
    const j = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
    if (j && Array.isArray(j.paused) && Array.isArray(j.stopped)) return j;
  } catch { /* build from actions */ }
  return buildState(readActions());
}

function writeState(state) {
  const p = statePath();
  const tmp = `${p}.tmp-${process.pid}`;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, p);
}

export async function appendHumanAction({ action, scope = 'global', task = null, reason = null, by = 'human' } = {}) {
  const act = String(action || '').trim();
  if (!ACTIONS.has(act)) return { ok: false, error: { code: 'BAD_INPUT', message: `action 只能是 ${[...ACTIONS].join('|')}` } };
  let s = validScope(scope);
  if (act === 'stop_task' || (act === 'resume' && task)) {
    if (!task) return { ok: false, error: { code: 'BAD_INPUT', message: 'stop_task 需要 task' } };
    s = `task:${String(task)}`;
    if (!validScope(s)) return { ok: false, error: { code: 'BAD_INPUT', message: `非法 task id：${String(task)}` } };
  }
  if (!s) return { ok: false, error: { code: 'BAD_INPUT', message: `非法 scope：${String(scope)}`, next: 'global | instance:<name> | project:<id> | task:<id>' } };
  return withFileLock(lockPath(), async () => {
    const actions = readActions();
    const seq = actions.reduce((m, x) => Math.max(m, Number(x.seq) || 0), 0) + 1;
    const row = {
      seq,
      action: act,
      scope: s,
      task: task ? String(task) : null,
      reason: reason == null ? null : String(reason),
      by: String(by || 'human'),
      at: now(),
    };
    fs.mkdirSync(path.dirname(actionsPath()), { recursive: true });
    fs.appendFileSync(actionsPath(), JSON.stringify(row) + '\n');
    const state = buildState([...actions, row]);
    writeState(state);
    return { ok: true, action: row, state };
  }, { retries: 20, backoffMs: 25, staleMs: 30000, reentrant: false });
}

export function isPaused({ instance = null, project = null, task = null } = {}) {
  const st = readControlState();
  const scopes = new Set(['global']);
  if (instance) scopes.add(`instance:${instance}`);
  if (project) scopes.add(`project:${project}`);
  if (task) scopes.add(`task:${task}`);
  return (st.paused || []).some((p) => scopes.has(p.scope));
}

export function isStopped(task) {
  if (!task) return false;
  const st = readControlState();
  return (st.stopped || []).some((s) => s.scope === `task:${String(task)}`);
}

export function controlStatus() {
  const st = readControlState();
  return { ok: true, ...st };
}