#!/usr/bin/env node
// hygiene-policy.mjs —— 磁盘卫生 × Git 的可执行策略（只读盘点 / 台账 / 结构化 TREE_HOME 提交 / gc 闸）。
//
//   node tools/hygiene-policy.mjs dryrun [--out evidence/20261114-hygiene-git/dryrun.json]
//   node tools/hygiene-policy.mjs record --op quarantine --path <p> --reason <why> [--bytes N --sha12 H]
//   node tools/hygiene-policy.mjs commit --record <json> [--name hygiene-20261114] [--apply]
//   node tools/hygiene-policy.mjs gc [--apply] [--json]
//
// 纪律：
//   · dryrun 不写任何东西；只有 --out 时写一份报告。
//   · record 只追加 wsindex 台账（与 wsindex.py 同一个 JSONL 格式）。
//   · commit 只把指定记录文件加进 TREE_HOME git，绝不 add -A；身份走 env，不碰 git config。
//   · gc 默认只给建议；--apply 才执行 git gc，且先查 TREE_HOME/.lock 有没有活写者。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withTreeWriteLock, inspectTreeLock } from '#core/tree-lock.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE = path.resolve(REPO_ROOT, '..', '..');
export const WSINDEX_HOME = process.env.WSINDEX_HOME || path.join(REPO_ROOT, '..', 'handover', 'wsindex');
export const GC_LIMITS = {
  looseObjects: 1000,
  looseKiB: 20 * 1024,
  packCount: 4,
  repoMiB: 300,
};

export function treeHome() {
  return path.resolve(process.env.AGENT_LINK_TREE_HOME || path.join(os.homedir(), '.agent-link', 'project-tree'));
}
function operator() {
  return process.env.WSINDEX_OPERATOR || process.env.USERNAME || os.userInfo().username;
}
function nowS() { return new Date().toISOString(); }
function sha256File(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }
function sha12(h) { return h ? h.slice(0, 12) : null; }
function readJSON(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}
function dirSize(root) {
  let bytes = 0, files = 0;
  const walk = (p) => {
    let st;
    try { st = fs.lstatSync(p); } catch { return; }
    if (st.isDirectory()) {
      let names = [];
      try { names = fs.readdirSync(p); } catch { return; }
      for (const n of names) walk(path.join(p, n));
    } else if (st.isFile()) {
      bytes += st.size; files += 1;
    }
  };
  walk(root);
  return { bytes, files };
}
function normKey(p) { return String(p || '').replace(/\\/g, '/').toLowerCase(); }

// 只支持 wsindex 实际用到的 glob 语法：* 任意串、? 单字符；大小写不敏感；反斜杠统一成 /。
export function globMatch(glob, candidate) {
  const g = normKey(glob);
  const c = normKey(candidate);
  let re = '^';
  for (const ch of g) {
    if (ch === '*') re += '.*';
    else if (ch === '?') re += '.';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  re += '$';
  return new RegExp(re, 'i').test(c);
}
export function protectedBy(cfg, candidate) {
  for (const item of (cfg && cfg.protected) || []) {
    if (item && typeof item.glob === 'string' && globMatch(item.glob, candidate)) return item.reason || 'protected';
  }
  return null;
}

function git(args, cwd, timeout = 8000) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout, windowsHide: true });
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}
export function gitStats(tree) {
  const isRepo = fs.existsSync(path.join(tree, '.git'));
  if (!isRepo) return { isRepo: false };
  const co = git(['count-objects', '-v'], tree);
  const counts = {};
  for (const line of co.out.split(/\r?\n/)) {
    const m = /^([a-z-]+):\s*(\d+)$/.exec(line.trim());
    if (m) counts[m[1]] = Number(m[2]);
  }
  const head = git(['log', '-1', '--format=%H%x09%cI%x09%s'], tree);
  const status = git(['status', '--porcelain'], tree);
  const dirty = status.code === 0 ? status.out.split(/\r?\n/).filter(Boolean) : [];
  return {
    isRepo: true,
    countObjects: counts,
    looseObjects: counts.count ?? 0,
    looseKiB: counts.size ?? 0,
    packs: counts['in-pack'] ?? 0,
    sizePackKiB: counts['size-pack'] ?? 0,
    head: head.code === 0 && head.out ? head.out : null,
    dirtyCount: dirty.length,
    dirtySample: dirty.slice(0, 20),
  };
}
export function gcAdvice(stats, repoBytes) {
  const reasons = [];
  if (!stats.isRepo) return { action: 'none', reasons: ['not-a-git-repo'] };
  if ((stats.looseObjects || 0) > GC_LIMITS.looseObjects) reasons.push(`looseObjects ${stats.looseObjects} > ${GC_LIMITS.looseObjects}`);
  if ((stats.looseKiB || 0) > GC_LIMITS.looseKiB) reasons.push(`looseKiB ${stats.looseKiB} > ${GC_LIMITS.looseKiB}`);
  if ((stats.packs || 0) > GC_LIMITS.packCount) reasons.push(`packs ${stats.packs} > ${GC_LIMITS.packCount}`);
  if (repoBytes > GC_LIMITS.repoMiB * 1024 * 1024) reasons.push(`repo ${Math.round(repoBytes / 1048576)}MiB > ${GC_LIMITS.repoMiB}MiB`);
  return { action: reasons.length ? 'git gc --prune=now' : 'none', reasons };
}

function ledgerDir() { return path.join(WSINDEX_HOME, 'ledger'); }
export function ledgerStats() {
  const dir = ledgerDir();
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { files = []; }
  const rows = [];
  for (const f of files) {
    let lines = [];
    try { lines = fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/).filter(Boolean); } catch { continue; }
    for (const line of lines) { try { rows.push(JSON.parse(line)); } catch { /* 坏行跳过 */ } }
  }
  const byPhase = rows.reduce((m, r) => { m[r.phase || '?'] = (m[r.phase || '?'] || 0) + 1; return m; }, {});
  return {
    dir,
    files: files.length,
    rows: rows.length,
    byPhase,
    last: rows.length ? rows[rows.length - 1] : null,
  };
}

export function quarantineStats() {
  const dir = path.join(WSINDEX_HOME, 'quarantine');
  let runs = [];
  try { runs = fs.readdirSync(dir).filter((n) => { try { return fs.statSync(path.join(dir, n)).isDirectory(); } catch { return false; } }); } catch { runs = []; }
  let moved = 0, errors = 0, bytes = 0;
  for (const r of runs) {
    const m = readJSON(path.join(dir, r, 'manifest.json'));
    if (!m) continue;
    moved += (m.moved || []).length;
    errors += (m.errors || []).length;
    bytes += (m.moved || []).reduce((s, x) => s + (Number(x.bytes) || 0), 0);
  }
  return { dir, runs: runs.length, moved, errors, bytes };
}

export function wsindexCoverage() {
  const cfg = readJSON(path.join(WSINDEX_HOME, 'config', 'roots.json'));
  if (!cfg) return { ok: false, error: 'roots.json unreadable' };
  const tree = treeHome();
  const roots = cfg.roots || [];
  const protectedCfg = cfg.protected || [];
  const samples = [
    path.join(tree, 'tree.json'),
    path.join(tree, '.git', 'config'),
    path.join(tree, 'audit.jsonl'),
    path.join(WSINDEX_HOME, 'quarantine', 'x', 'manifest.json'),
    path.join(os.homedir(), '.agent-link', 'mailbox', 'win-sec.jsonl'),
  ].map((p) => ({ path: p, protectedBy: protectedBy(cfg, p) }));
  return {
    ok: true,
    treeInRoots: roots.some((r) => normKey(r.path) === normKey(tree)),
    rootLabels: roots.map((r) => r.label),
    gitExcludedByName: (cfg.exclude_dir_names || []).map((x) => String(x).toLowerCase()).includes('.git'),
    protectedCount: protectedCfg.length,
    samples,
  };
}

function readLedgerRowsHome(home) {
  const dir = path.join(home, 'ledger');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { return []; }
  const rows = [];
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/).filter(Boolean)) {
      try { rows.push(JSON.parse(line)); } catch { /* skip */ }
    }
  }
  return rows;
}

export function dryrun() {
  const tree = treeHome();
  const repoSize = dirSize(path.join(tree, '.git'));
  const total = dirSize(tree);
  const stats = gitStats(tree);
  const advice = gcAdvice(stats, repoSize.bytes);
  return {
    generatedAt: nowS(),
    operator: operator(),
    treeHome: tree,
    treeExists: fs.existsSync(tree),
    treeSize: total,
    gitDirSize: repoSize,
    git: stats,
    gc: { limits: GC_LIMITS, advice },
    wsindex: {
      home: WSINDEX_HOME,
      coverage: wsindexCoverage(),
      ledger: ledgerStats(),
      quarantine: quarantineStats(),
    },
    interface: {
      rootAdded: `wsindex roots 应包含 ${tree}（.git 由 exclude_dir_names 排除，按目录总量单独记账）`,
      protectedGlobs: ['*\\\\project-tree\\\\*', '*\\\\.git\\\\*', '*\\\\.git', '*\\\\cc_work\\\\handover\\\\wsindex\\\\*', '*\\\\.agent-link\\\\mailbox\\\\*'],
      writeAheadLedger: path.join(WSINDEX_HOME, 'ledger', 'ops-YYYYMM.jsonl'),
      rollback: 'quarantine manifest + decisions.sqlite + ledger 三处可对账；restore 前校验 sha256',
      treeCommit: 'hygiene-policy.mjs commit：只 add 指定记录文件，env 身份，不改 git config',
    },
  };
}

function appendLedger(entry) {
  const p = path.join(ledgerDir(), `ops-${new Date().toISOString().slice(0, 7).replace('-', '')}.jsonl`);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.appendFileSync(p, JSON.stringify({ at: nowS(), operator: operator(), ...entry }) + '\n');
  return p;
}

function cmdRecord(argv) {
  const get = (flag) => { const i = argv.indexOf(flag); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null; };
  const op = get('--op');
  const p = get('--path');
  if (!op || !p) { console.error('usage: record --op <quarantine|move|delete|gc> --path <p> --reason <why> [--bytes N] [--sha12 H]'); process.exit(2); }
  let bytes = get('--bytes') ? Number(get('--bytes')) : null;
  if (bytes == null && fs.existsSync(p) && fs.statSync(p).isFile()) bytes = fs.statSync(p).size;
  const entry = { op, phase: get('--phase') || 'intent', path: p, bytes, sha12: get('--sha12') || null, reason: get('--reason') || '', run_id: get('--run-id') || null };
  const file = appendLedger(entry);
  console.log(JSON.stringify({ ok: true, ledger: file, entry }, null, 2));
}

function envIdentity() {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: 'agent-link-hygiene',
    GIT_AUTHOR_EMAIL: 'agent-link-hygiene@localhost',
    GIT_COMMITTER_NAME: 'agent-link-hygiene',
    GIT_COMMITTER_EMAIL: 'agent-link-hygiene@localhost',
  };
}

async function cmdCommit(argv) {
  const get = (flag) => { const i = argv.indexOf(flag); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null; };
  const record = get('--record');
  const apply = argv.includes('--apply');
  if (!record) { console.error('usage: commit --record <json> [--name <slug>] [--apply]'); process.exit(2); }
  const tree = treeHome();
  if (!fs.existsSync(path.join(tree, '.git'))) { console.error(`[ERR] TREE_HOME 不是 git 仓库：${tree}`); process.exit(2); }
  const abs = path.resolve(record);
  if (!fs.existsSync(abs)) { console.error(`[ERR] record not found: ${abs}`); process.exit(2); }
  const digest = sha256File(abs);
  const slug = (get('--name') || `hygiene-${new Date().toISOString().slice(0, 10)}`).replace(/[^A-Za-z0-9._-]+/g, '-');
  const rel = path.posix.join('ledger', 'hygiene', `${slug}.json`);
  if (!apply) {
    console.log(JSON.stringify({ mode: 'dry-run', tree, record: abs, sha256: digest, sha12: sha12(digest), target: rel }, null, 2));
    return;
  }
  const result = await withTreeWriteLock(tree, async () => {
    const dest = path.join(tree, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(abs, dest);
    const add = spawnSync('git', ['-C', tree, 'add', '--', rel], { encoding: 'utf8', env: envIdentity(), windowsHide: true });
    if (add.status !== 0) return { ok: false, step: 'add', err: add.stderr };
    const msg = [
      `hygiene: record ${path.basename(abs)}`,
      '',
      `Hygiene-Op: ${get('--op') || 'record'}`,
      `Hygiene-Record: ${rel}`,
      `Hygiene-Sha12: ${sha12(digest)}`,
      `Hygiene-Operator: ${operator()}`,
      `Hygiene-At: ${nowS()}`,
    ].join('\n');
    const commit = spawnSync('git', ['-C', tree, 'commit', '-m', msg, '--', rel], { encoding: 'utf8', env: envIdentity(), windowsHide: true });
    return { ok: commit.status === 0, step: 'commit', out: (commit.stdout || '').trim(), err: (commit.stderr || '').trim() };
  });
  if (result && result.ok === false && result.error) { console.error(JSON.stringify(result, null, 2)); process.exit(1); }
  console.log(JSON.stringify({ record: abs, sha256: digest, sha12: sha12(digest), result }, null, 2));
  if (!result || !result.ok) process.exit(1);
}

function cmdGc(argv) {
  const apply = argv.includes('--apply');
  const tree = treeHome();
  const repoSize = dirSize(path.join(tree, '.git'));
  const stats = gitStats(tree);
  const advice = gcAdvice(stats, repoSize.bytes);
  const lock = inspectTreeLock(tree);
  const out = { tree, git: stats, repoBytes: repoSize.bytes, advice, lock, apply: false };
  if (!apply || advice.action === 'none') {
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  if (lock.exists && !lock.stale) {
    out.error = `TREE_HOME 有活写者（pid ${lock.pid}@${lock.host}），拒绝 gc`;
    console.log(JSON.stringify(out, null, 2));
    process.exit(3);
  }
  const r = spawnSync('git', ['-C', tree, 'gc', '--prune=now'], { encoding: 'utf8', windowsHide: true });
  out.apply = true;
  out.result = { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
  appendLedger({ op: 'gc', phase: r.status === 0 ? 'done' : 'failed', path: path.join(tree, '.git'), reason: advice.reasons.join('; '), bytes: repoSize.bytes });
  console.log(JSON.stringify(out, null, 2));
  if (r.status !== 0) process.exit(1);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'dryrun') {
    const out = dryrun();
    const i = rest.indexOf('--out');
    if (i >= 0 && rest[i + 1]) {
      const p = path.resolve(rest[i + 1]);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, JSON.stringify(out, null, 2) + '\n');
      out.written = p;
    }
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  if (cmd === 'record') return cmdRecord(rest);
  if (cmd === 'commit') return await cmdCommit(rest);
  if (cmd === 'gc') return cmdGc(rest);
  console.error('usage: hygiene-policy.mjs <dryrun|record|commit|gc> ...');
  process.exit(2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(String((e && e.stack) || e)); process.exit(1); });
}