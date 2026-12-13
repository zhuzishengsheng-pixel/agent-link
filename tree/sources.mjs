// sources.mjs —— 现有 append-only 事件源登记与只读诊断。
// 不复制日志、不造新的中央总线；每源只规定事实文件、去重键、消费者和游标。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

function homeDir(home) { return path.resolve(home || process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link')); }
function treeHome(home, tree) { return path.resolve(tree || process.env.AGENT_LINK_TREE_HOME || path.join(homeDir(home), 'project-tree')); }
function runDir(home) { return path.join(home, 'run'); }
function logDir(home) { return path.join(home, 'log'); }
function readPid(p) {
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Number.isInteger(j.pid) && j.pid > 0 ? j.pid : null;
  } catch { return null; }
}
function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e && e.code === 'EPERM'); }
}
function pathInfo(p) {
  try {
    const s = fs.statSync(p);
    let readable = true;
    try { fs.accessSync(p, fs.constants.R_OK); } catch { readable = false; }
    return { exists: true, kind: s.isDirectory() ? 'directory' : 'file', bytes: s.isDirectory() ? null : s.size, mtime: s.mtime.toISOString(), readable };
  } catch { return { exists: false, kind: null, bytes: null, mtime: null, readable: false }; }
}
function fileMeta(p) {
  const st = pathInfo(p);
  if (!st.exists || st.kind !== 'file' || !st.readable) return { ...st, lines: null };
  try { return { ...st, lines: fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean).length }; } catch { return { ...st, lines: null, readable: false }; }
}
function mailboxMeta(home) {
  const dir = path.join(home, 'mailbox');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort(); } catch { /* none */ }
  let bytes = 0, lines = 0, latest = null;
  for (const f of files) {
    const p = path.join(dir, f);
    const m = fileMeta(p);
    if (m.bytes) bytes += m.bytes;
    if (m.lines) lines += m.lines;
    if (m.mtime && (!latest || m.mtime > latest)) latest = m.mtime;
  }
  return { exists: files.length > 0, kind: 'directory', files: files.length, bytes, lines, mtime: latest, readable: files.length > 0 };
}

// 一次枚举所有进程，避免每个源各起一次 PowerShell。
export function listProcesses() {
  if (process.platform !== 'win32') {
    const r = spawnSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8', timeout: 5000 });
    return String(r.stdout || '').split(/\r?\n/).slice(1).map((l) => {
      const m = l.trim().match(/^(\d+)\s+(.*)$/);
      return m ? { pid: Number(m[1]), cmd: m[2] } : null;
    }).filter(Boolean);
  }
  const ps = 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }';
  const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  return String(r.stdout || '').split(/\r?\n/).map((l) => {
    const i = l.indexOf('\t');
    if (i <= 0) return null;
    const pid = Number(l.slice(0, i));
    return Number.isInteger(pid) && pid > 0 ? { pid, cmd: l.slice(i + 1) } : null;
  }).filter(Boolean);
}
function consumersFor(script, processes) {
  const needle = String(script).replace(/\\/g, '/');
  return processes.filter((p) => String(p.cmd || '').replace(/\\/g, '/').includes(needle)).map((p) => p.pid);
}

export function listSources({ home, treeHome: tree } = {}) {
  const h = homeDir(home), t = treeHome(home, tree);
  return [
    { sourceId: 'mailbox', kind: 'append-jsonl', path: path.join(h, 'mailbox'), dedupeKey: 'msgId', consumer: { kind: 'daemon', name: 'mail-waker', script: 'mail-waker.mjs', pidfile: path.join(runDir(h), 'mail-waker.pid') }, cursor: 'run/inbox-cursor-*.json + inbox-ack-*.json', oneActiveConsumer: true },
    { sourceId: 'approval', kind: 'append-jsonl+state', path: path.join(t, 'audit.jsonl'), dedupeKey: 'approvalId', consumer: { kind: 'service', name: 'panel', pidfile: path.join(runDir(h), 'panel.pid') }, cursor: 'approval-notifications.jsonl', extra: path.join(t, 'approvals.json'), oneActiveConsumer: true },
    { sourceId: 'control', kind: 'append-jsonl', path: path.join(runDir(h), 'human-actions.jsonl'), dedupeKey: 'seq', consumer: { kind: 'library', name: 'mail-waker/wb-notify/resume-watch' }, cursor: 'control-state.json', oneActiveConsumer: false },
    { sourceId: 'task', kind: 'append-jsonl', path: path.join(t, 'entries.jsonl'), dedupeKey: 'id+action', consumer: { kind: 'library', name: 'tree-store/panel' }, cursor: 'TREE_HOME/tree.json + git HEAD', extra: path.join(t, 'tree.json'), oneActiveConsumer: false },
    { sourceId: 'timer', kind: 'plan', path: path.join(runDir(h), 'resume-plan.json'), dedupeKey: 'planId+step', consumer: { kind: 'daemon', name: 'resume-watch', script: 'resume-watch.mjs', pidfile: path.join(runDir(h), 'resume-watch.pid') }, cursor: 'resume-plan.lock', oneActiveConsumer: true },
    { sourceId: 'bridge', kind: 'append-jsonl', path: path.join(logDir(h), 'bridge-watch-audit.jsonl'), dedupeKey: 'at+action+port', consumer: { kind: 'daemon', name: 'bridge-watch', script: 'bridge-watch.mjs', pidfile: path.join(runDir(h), 'bridge-watch.pid') }, cursor: 'pidfile', oneActiveConsumer: true },
    { sourceId: 'delivery', kind: 'append-jsonl', path: path.join(logDir(h), 'delivery.jsonl'), dedupeKey: 'at+to+evt', consumer: { kind: 'library', name: 'mail-waker/panel' }, cursor: 'run/inbox-cursor-*.json + inbox-ack-*.json', oneActiveConsumer: false },
    { sourceId: 'coord', kind: 'append-jsonl', path: path.join(logDir(h), 'coord-events.jsonl'), dedupeKey: 'at+type+task+instance', consumer: { kind: 'library', name: 'coord/panel' }, cursor: 'log/coord-events.jsonl', extra: path.join(h, 'coord.json'), oneActiveConsumer: false },
    { sourceId: 'file-events', kind: 'append-jsonl', path: path.join(t, 'agent-file-events', 'events.jsonl'), dedupeKey: 'batchId+eventId', consumer: { kind: 'library', name: 'index-baseline' }, cursor: 'TREE_HOME/index/baseline.json', extra: path.join(t, 'agent-file-events', 'batches.jsonl'), oneActiveConsumer: false },
    // source-events.mjs 是新增能力的统一写入口，不是现有事实源；等第一批新事件出现再登记消费者。
  ].map((s) => ({ ...s, home: h, treeHome: t }));
}

export function sourceSummary({ home, treeHome: tree } = {}) {
  const rows = listSources({ home, treeHome: tree }).map((s) => {
    let file = null;
    try { file = s.sourceId === 'mailbox' ? mailboxMeta(homeDir(home)) : pathInfo(s.path); } catch { file = { exists: false }; }
    let consumerAlive = null;
    if (s.consumer.kind !== 'library') consumerAlive = alive(readPid(s.consumer.pidfile));
    return { sourceId: s.sourceId, exists: Boolean(file && file.exists), consumer: s.consumer.name, consumerAlive };
  });
  const stale = rows.filter((r) => r.consumerAlive === false).map((r) => r.sourceId);
  const missing = rows.filter((r) => !r.exists).map((r) => r.sourceId);
  return { ok: stale.length === 0, total: rows.length, stale, missing, rows };
}

export function sourceStatus({ home, treeHome: tree, processes = null } = {}) {
  const h = homeDir(home), t = treeHome(home, tree);
  const sources = listSources({ home: h, treeHome: t });
  const procs = Array.isArray(processes) ? processes : listProcesses();
  const rows = sources.map((s) => {
    const file = s.sourceId === 'mailbox' ? mailboxMeta(h) : fileMeta(s.path);
    const extra = s.extra ? fileMeta(s.extra) : null;
    let consumer = null;
    let consumerPids = [];
    if (s.consumer.kind === 'daemon' || s.consumer.kind === 'service') {
      const pid = readPid(s.consumer.pidfile);
      consumerPids = s.consumer.script ? consumersFor(s.consumer.script, procs) : (pid ? [pid] : []);
      consumer = { kind: s.consumer.kind, name: s.consumer.name, pid, alive: alive(pid), pids: consumerPids, count: consumerPids.length };
    } else {
      consumer = { kind: s.consumer.kind, name: s.consumer.name, note: '库内消费者，按服务健康判断' };
    }
    let status = 'ok';
    let reason = null;
    if (consumer.count > 1) { status = 'duplicate-consumer'; reason = `消费者出现 ${consumer.count} 份`; }
    else if (consumer.kind !== 'library' && !consumer.alive) { status = 'stale'; reason = 'consumer-not-running'; }
    else if (!file.exists) { status = 'missing'; reason = 'source-not-initialized'; }
    else if (file.readable === false || extra && extra.exists && extra.readable === false) { status = 'unreadable'; reason = 'source-not-readable'; }
    return { sourceId: s.sourceId, kind: s.kind, path: s.path, dedupeKey: s.dedupeKey, oneActiveConsumer: s.oneActiveConsumer, consumer, cursor: s.cursor, file, extra, status, reason };
  });
  return { ok: rows.every((r) => ['ok', 'missing'].includes(r.status)), generatedAt: new Date().toISOString(), sources: rows };
}

export default { listSources, sourceStatus, sourceSummary, listProcesses };