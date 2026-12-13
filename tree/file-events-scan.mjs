#!/usr/bin/env node
// file-events-scan.mjs —— 项目目录扫描采集器（零 token）
//
// 职责：把「已注册项目目录里的文件变更」自动写进 file-events 账本，
// 不需要 Agent 手工 beginBatch/recordFileEvent。
//
// 设计取舍：
//   1. 只扫树里已注册项目的 gitPath（42 个项目，实测 1-2 秒），不扫整个 CC_work（19.6 万文件不可行）；
//   2. 首次扫描只建基线不记事件——否则一次记几万条垃圾，违背"不堆"原则；
//   3. 对比 = 路径 + size + mtime 三维，够判 add/modify/delete；
//   4. 事件按批记录：一次扫描一个批次，批次证据落 manifest；
//   5. 只读 stat，不读文件内容（hash 由 policy 决定，本器不主动读）；
//   6. 排除 node_modules/.git/__pycache__ 等，限深 6。
//
//   node file-events-scan.mjs --once     扫一次就退出
//   node file-events-scan.mjs --check    只报告会记什么，不写账本
//   node file-events-scan.mjs            常驻（默认 5 分钟一轮，事件驱动补充 scan）
//
// env：AGENT_LINK_SCAN_INTERVAL_MS（默认 300000）
//      AGENT_LINK_SCAN_MAX_DEPTH（默认 6）
//      AGENT_LINK_SCAN_DRY=1 等价 --check
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function homeDir() { return path.resolve(process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link')); }
function treeHome() { return process.env.AGENT_LINK_TREE_HOME || path.join(homeDir(), 'project-tree'); }
function runDir() { return path.join(homeDir(), 'run'); }
function snapshotPath() { return path.join(runDir(), 'file-events-scan.json'); }
function logDir() { return path.join(homeDir(), 'log'); }

function stamp() { return new Date().toISOString(); }
function say(line) { process.stdout.write(`[${stamp()}] ${line}\n`); }

function intOr(v, d) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : d;
}

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', '__pycache__', '.venv', 'venv',
  'dist', 'build', 'out', '.next', '.nuxt', 'target', 'obj',
  '.idea', '.vscode', '.vs', 'tmp', 'temp', 'cache',
]);

// 读取树里的项目 gitPath（去重，只保留存在的目录）
function collectRoots() {
  const p = path.join(treeHome(), 'tree.json');
  let tree;
  try { tree = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return []; }
  const roots = new Set();
  for (const n of tree.nodes || []) {
    if (n.type !== 'project') continue;
    const gp = (n.git && n.git.gitPath) || (n.extra && n.extra.gitPath) || null;
    if (!gp) continue;
    if (!fs.existsSync(gp)) continue;
    roots.add(path.resolve(gp));
  }
  return [...roots];
}

// 扫描一个目录，返回 Map<absPath, {size, mtime}>
function scanDir(root, maxDepth) {
  const out = new Map();
  function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue;
        walk(p, depth + 1);
      } else if (e.isFile()) {
        try {
          const st = fs.statSync(p);
          out.set(p, { size: st.size, mtime: Math.floor(st.mtimeMs) });
        } catch { /* 权限/竞态：跳过 */ }
      }
    }
  }
  walk(root, 0);
  return out;
}

function loadSnapshot() {
  try {
    const raw = fs.readFileSync(snapshotPath(), 'utf8');
    const j = JSON.parse(raw);
    return { files: new Map(Object.entries(j.files || {})), takenAt: j.takenAt || null };
  } catch {
    return { files: new Map(), takenAt: null };
  }
}

function saveSnapshot(files) {
  try {
    fs.mkdirSync(runDir(), { recursive: true });
    const obj = { takenAt: stamp(), count: files.size, files: Object.fromEntries(files) };
    fs.writeFileSync(snapshotPath(), JSON.stringify(obj) + '\n');
  } catch (e) {
    say(`快照写失败：${String((e && e.message) || e).slice(0, 120)}`);
  }
}

// 对比：返回 {added, modified, deleted}
function diff(prev, next) {
  const added = [], modified = [], deleted = [];
  for (const [p, meta] of next) {
    const old = prev.get(p);
    if (!old) added.push({ path: p, ...meta });
    else if (old.size !== meta.size || old.mtime !== meta.mtime) modified.push({ path: p, ...meta, oldSize: old.size });
  }
  for (const [p, meta] of prev) {
    if (!next.has(p)) deleted.push({ path: p, ...meta });
  }
  return { added, modified, deleted };
}

// 把变更写进 file-events 账本
async function recordChanges(changes, { dry = false } = {}) {
  const total = changes.added.length + changes.modified.length + changes.deleted.length;
  if (total === 0) return { ok: true, recorded: 0, note: 'no changes' };
  if (dry) {
    return { ok: true, dryRun: true, total, sample: {
      added: changes.added.slice(0, 5).map(x => x.path),
      modified: changes.modified.slice(0, 5).map(x => x.path),
      deleted: changes.deleted.slice(0, 5).map(x => x.path),
    } };
  }

  const fe = await import('./file-events.mjs');
  const batch = await fe.beginBatch({
    roots: ['ccwork'],
    agentRef: { agentId: 'workbuddy', instance: 'workbuddy', displayName: 'WorkBuddy 采集器' },
    sessionRef: { sessionId: 'file-events-scan' },
    idempotencyKey: `scan-${Date.now()}`,
  });
  if (!batch.ok) return { ok: false, error: batch.error, phase: 'beginBatch' };

  const batchId = batch.batchId;
  let recorded = 0;
  const failures = [];

  const push = async (item, action, extra = {}) => {
    const ev = await fe.recordFileEvent({
      batchId,
      eventId: `evt-${action}-${Buffer.from(item.path).toString('hex').slice(0, 24)}-${item.mtime || 0}`,
      action,
      path: item.path,
      bytes: item.size ?? null,
      mtime: item.mtime ?? null,
      ...extra,
    });
    if (ev.ok) recorded += 1;
    else failures.push({ path: item.path, action, code: (ev.error && ev.error.code) || null });
  };

  for (const it of changes.added) await push(it, 'add');
  for (const it of changes.modified) await push(it, 'modify');
  for (const it of changes.deleted) await push(it, 'delete', { tombstone: `scan-detect-deleted-${stamp()}` });

  // 写 manifest：树投影要求 evidenceRef 指向真实普通文件（否则 manifest_missing 被跳过）。
  // 相对路径基于 TREE_HOME 解析，落 agent-file-events/manifests/。
  const manifestRel = `agent-file-events/manifests/${batchId}.json`;
  const manifestAbs = path.join(treeHome(), manifestRel);
  const manifest = {
    batchId,
    at: stamp(),
    agent: 'workbuddy',
    session: 'file-events-scan',
    roots: ['ccwork'],
    counts: { added: changes.added.length, modified: changes.modified.length, deleted: changes.deleted.length, recorded },
    changes: [
      ...changes.added.slice(0, 100).map(x => ({ action: 'add', path: x.path, bytes: x.size, mtime: x.mtime })),
      ...changes.modified.slice(0, 100).map(x => ({ action: 'modify', path: x.path, bytes: x.size, mtime: x.mtime })),
      ...changes.deleted.slice(0, 100).map(x => ({ action: 'delete', path: x.path })),
    ],
    truncated: total > 300,
    failureCount: failures.length,
    note: '由 file-events-scan 自动生成；changes 最多列 300 条，全量在 events.jsonl',
  };
  let manifestError = null;
  try {
    fs.mkdirSync(path.dirname(manifestAbs), { recursive: true });
    fs.writeFileSync(manifestAbs, JSON.stringify(manifest, null, 2) + '\n');
  } catch (e) {
    manifestError = String((e && e.message) || e).slice(0, 160);
  }

  const ended = await fe.endBatch({
    batchId,
    status: 'completed',
    evidenceRef: manifestError ? null : manifestRel,
    reason: `scan: +${changes.added.length} ~${changes.modified.length} -${changes.deleted.length}`,
  });
  return {
    ok: ended.ok !== false,
    batchId,
    recorded,
    added: changes.added.length,
    modified: changes.modified.length,
    deleted: changes.deleted.length,
    manifest: manifestError ? null : manifestRel,
    manifestError,
    failures: failures.slice(0, 20),
    failureCount: failures.length,
    end: ended.ok === false ? ended.error : null,
  };
}

export async function scanOnce({ dry = false, maxDepth = intOr(process.env.AGENT_LINK_SCAN_MAX_DEPTH, 6) } = {}) {
  const t0 = Date.now();
  const roots = collectRoots();
  const prev = loadSnapshot();
  const isFirst = !prev.takenAt;

  const next = new Map();
  for (const r of roots) {
    const files = scanDir(r, maxDepth);
    for (const [p, meta] of files) next.set(p, meta);
  }

  const changes = isFirst ? { added: [], modified: [], deleted: [] } : diff(prev.files, next);

  let result;
  if (isFirst) {
    result = { ok: true, baseline: true, roots: roots.length, files: next.size, note: '首次扫描只建基线，不记事件' };
  } else {
    result = await recordChanges(changes, { dry });
    result.roots = roots.length;
    result.files = next.size;
  }

  if (!dry) saveSnapshot(next);
  result.ms = Date.now() - t0;
  return result;
}

function pidPath() { return path.join(runDir(), 'file-events-scan.pid'); }

async function main() {
  const mode = process.argv[2] || '--watch';
  const dry = mode === '--check' || String(process.env.AGENT_LINK_SCAN_DRY || '') === '1';

  if (mode === '--check' || mode === '--once') {
    const r = await scanOnce({ dry });
    process.stdout.write(JSON.stringify(r, null, 2) + '\n');
    return;
  }

  // 常驻模式：先做单实例闸（已有活着的采集器就退出），再写 pidfile 供 service/doctor 管。
  fs.mkdirSync(runDir(), { recursive: true });
  try {
    const existing = JSON.parse(fs.readFileSync(pidPath(), 'utf8'));
    const pid = Number(existing.pid);
    if (pid > 0 && pid !== process.pid) {
      try { process.kill(pid, 0); say(`已有采集器在跑 pid=${pid}，本进程退出`); return; } catch { /* 残留 pidfile */ }
    }
  } catch { /* 无 pidfile */ }
  fs.writeFileSync(pidPath(), JSON.stringify({ pid: process.pid, startedAt: stamp() }, null, 2) + '\n');

  const cleanup = () => { try { fs.unlinkSync(pidPath()); } catch { /* 已删 */ } };
  process.on('SIGTERM', () => { cleanup(); process.exit(0); });
  process.on('SIGINT', () => { cleanup(); process.exit(0); });

  const interval = intOr(process.env.AGENT_LINK_SCAN_INTERVAL_MS, 300000);
  say(`采集器启动：间隔 ${interval}ms，根来自树内项目 gitPath。零 token，只读 stat。`);
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await scanOnce();
      if (r.recorded > 0 || r.baseline) {
        say(`扫描完成：roots=${r.roots} files=${r.files} ${r.baseline ? '建基线' : `记录 +${r.added || 0} ~${r.modified || 0} -${r.deleted || 0}`} (${r.ms}ms)`);
      }
    } catch (e) {
      say(`扫描异常：${String((e && e.message) || e).slice(0, 160)}`);
    } finally {
      running = false;
    }
  };
  await tick();
  setInterval(tick, interval);
  // 让进程常驻
  await new Promise(() => {});
}

const isMain = (() => {
  try {
    if (!process.argv[1]) return false;
    const a = path.resolve(process.argv[1]);
    const b = fileURLToPath(import.meta.url);
    return a === path.resolve(b) || (process.platform === 'win32' && a.toLowerCase() === b.toLowerCase());
  } catch { return false; }
})();

if (isMain) {
  main().catch((e) => { process.stderr.write(`file-events-scan 异常：${(e && e.stack) || e}\n`); process.exitCode = 1; });
}
