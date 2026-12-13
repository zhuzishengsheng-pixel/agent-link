#!/usr/bin/env node
// migrate-ownership.mjs —— 默认 dry-run；只有显式 --apply 才追加 entries 并重建提交。
// 只读 tree/registry/content repo/manifest/Git；唯一额外写入是指定 handover 目录的 append-only 证据文件。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadTree } from '#core/tree.mjs';
import { migrateOwnership } from '#core/tree-store.mjs';
import { resolveOwnership } from '#core/ownership-resolver.mjs';
import { resolveRegisteredActor } from '#core/registry.mjs';
import { gitSpawnSpec, runGit } from '#core/git-tool.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EVIDENCE_FILE = 'ownership-migration-evidence.jsonl';
const DEFAULT_HANDOVER_DIR = path.resolve(ROOT, '..', 'handover', 'agent-link-ownership-migration-20261130');

export function usage() {
  return [
    '用法：node tools/migrate-ownership.mjs --tree-home <TREE_HOME> --content-repo <内容仓> [--registry <registry.json>]',
    '  [--manifest <imported.jsonl>]（可重复）  [--handover-dir <目录>]',
    '  [--node-id <节点id>]（可重复，限定迁移范围）  [--who <已登记实例名>] [--note <说明>] [--dry-run | --apply]',
    '  --apply 还必须 --confirm true --dry-run-id <plan 报告中的 id>',
    '',
    '默认 dry-run；--apply 必须显式给出。报告始终为 JSON，证据只追加到 handover 目录。',
  ].join('\n');
}

export function parseArgs(argv) {
  const out = {
    treeHome: null,
    contentRepo: null,
    registry: null,
    handoverDir: DEFAULT_HANDOVER_DIR,
    manifests: [],
    nodeIds: [],
    who: null,
    note: null,
    dryRun: false,
    apply: false,
    confirm: false,
    dryRunId: null,
    help: false,
    error: null,
  };
  const valueFlags = new Map([
    ['--tree-home', 'treeHome'],
    ['--content-repo', 'contentRepo'],
    ['--registry', 'registry'],
    ['--handover-dir', 'handoverDir'],
    ['--who', 'who'],
    ['--note', 'note'],
    ['--dry-run-id', 'dryRunId'],
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--apply') out.apply = true;
    else if (arg === '--confirm') {
      const value = argv[i + 1];
      if (value !== 'true' && value !== 'false') { out.error = '--confirm 只接受 true|false'; break; }
      out.confirm = value === 'true';
      i += 1;
    } else if (arg === '--manifest') {
      const value = argv[i + 1];
      if (!value) { out.error = '--manifest 缺路径'; break; }
      out.manifests.push(value);
      i += 1;
    } else if (arg === '--node-id') {
      const value = argv[i + 1];
      if (!value) { out.error = '--node-id 缺值'; break; }
      out.nodeIds.push(value);
      i += 1;
    } else if (valueFlags.has(arg)) {
      const value = argv[i + 1];
      if (!value) { out.error = `${arg} 缺值`; break; }
      out[valueFlags.get(arg)] = value;
      i += 1;
    } else {
      out.error = `未知参数：${arg}`;
      break;
    }
  }
  if (out.dryRun && out.apply) out.error = '--dry-run 与 --apply 不能同时给出';
  return out;
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sha256File(file) {
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(1024 * 1024);
  const hash = crypto.createHash('sha256');
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}

function stableHash(value) {
  return sha256Buffer(JSON.stringify(canonical(value)));
}

function normalizedUpdates(updates) {
  return (Array.isArray(updates) ? updates : [])
    .map((row) => ({
      id: String(row && row.id || ''),
      from: row && row.from != null ? String(row.from) : null,
      to: String(row && row.to || ''),
      evidenceRef: String(row && row.evidenceRef || ''),
      reason: row && row.reason != null ? String(row.reason) : null,
      confidence: row && row.confidence != null ? String(row.confidence) : null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function candidateHash(updates) {
  return stableHash(normalizedUpdates(updates));
}

function expandPath(value) {
  return path.resolve(String(value || '').replace(/^~(?=$|[\\/])/, os.homedir()));
}

function resolvePaths(options, env = process.env) {
  const treeHome = expandPath(options.treeHome);
  const contentRepo = expandPath(options.contentRepo);
  const fallbackHome = env.AGENT_LINK_HOME || path.dirname(treeHome);
  const registryPath = expandPath(options.registryPath || options.registry || path.join(fallbackHome, 'registry.json'));
  const handoverDir = expandPath(options.handoverDir || env.AGENT_LINK_OWNERSHIP_HANDOVER_DIR || path.join(fallbackHome, 'handover', 'ownership-migration'));
  return { treeHome, contentRepo, registryPath, handoverDir, evidencePath: path.join(handoverDir, EVIDENCE_FILE) };
}

function pathKey(value) {
  const raw = String(value || '').replace(/\\/g, '/').replace(/^\.\//, '');
  return path.posix.normalize(raw).toLowerCase();
}

function safeRepoRelative(repo, raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  const absolute = path.isAbsolute(value) ? path.resolve(value) : path.resolve(repo, value);
  const relative = path.relative(path.resolve(repo), absolute);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  return relative.split(path.sep).join('/');
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
}

function manifestFiles(contentRepo, explicit) {
  if (Array.isArray(explicit) && explicit.length) return explicit.map((file) => expandPath(file));
  const dir = path.join(contentRepo, 'manifest');
  try {
    return fs.readdirSync(dir)
      .filter((name) => /^imported-.*\.jsonl$/i.test(name))
      .sort()
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

function loadManifestRecords(files, contentRepo) {
  const rows = [];
  const bad = [];
  const latestByTarget = new Map();
  for (const file of files) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch (error) {
      bad.push({ file, line: null, reason: String(error.message || error) });
      continue;
    }
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i].trim()) continue;
      let record;
      try { record = JSON.parse(lines[i]); } catch (error) {
        bad.push({ file, line: i + 1, reason: String(error.message || error) });
        continue;
      }
      if (!record || typeof record !== 'object' || Array.isArray(record)) {
        bad.push({ file, line: i + 1, reason: 'not-object' });
        continue;
      }
      const annotated = { ...record, __manifestPath: file, __line: i + 1 };
      rows.push(annotated);
      const target = String(record.target_path || '').replace(/\\/g, '/');
      if (target) latestByTarget.set(pathKey(target), annotated);
    }
  }

  const tombstoneFile = path.join(contentRepo, 'manifest', 'incremental-tombstones.jsonl');
  const tombstoned = new Set();
  const tombstoneBad = [];
  try {
    const raw = fs.readFileSync(tombstoneFile, 'utf8');
    for (const [i, line] of raw.split(/\r?\n/).entries()) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (row && row.target_path) tombstoned.add(pathKey(row.target_path));
        else tombstoneBad.push({ file: tombstoneFile, line: i + 1, reason: 'missing-target_path' });
      } catch (error) {
        tombstoneBad.push({ file: tombstoneFile, line: i + 1, reason: String(error.message || error) });
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') tombstoneBad.push({ file: tombstoneFile, line: null, reason: String(error.message || error) });
  }

  const active = [];
  let tombstonedCount = 0;
  for (const record of latestByTarget.values()) {
    if (tombstoned.has(pathKey(record.target_path))) tombstonedCount += 1;
    else active.push(record);
  }
  return {
    records: active,
    stats: {
      files: files.length,
      rows: rows.length,
      latestTargets: latestByTarget.size,
      active: active.length,
      tombstoned: tombstonedCount,
      bad: bad.length + tombstoneBad.length,
      badItems: [...bad, ...tombstoneBad].slice(0, 50),
    },
  };
}

function parseGitLog(raw) {
  return String(raw || '').split(/\r?\n/).filter(Boolean).map((line) => {
    const [commit, author, email, subject] = line.split('\u0000');
    return { commit: commit || null, author: author || null, email: email || null, subject: subject || null };
  });
}

function gitShow(repo, relative, head) {
  const spec = gitSpawnSpec(['show', `${head}:${relative}`], { cwd: repo, timeoutMs: 15000 });
  if (!spec.ok) return { ok: false, reason: spec.error.message };
  const result = spawnSync(spec.command, spec.args, { ...spec.options, encoding: null });
  if (result.error || result.status !== 0) {
    return { ok: false, reason: String(result.error && result.error.message || result.stderr && result.stderr.toString() || 'git-show-failed').slice(0, 200) };
  }
  const buffer = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout || '');
  return { ok: true, bytes: buffer.length, sha256: sha256Buffer(buffer) };
}

async function collectGitEvidence({ contentRepo, tree, manifestRecords }) {
  const manifestPaths = new Set();
  for (const record of manifestRecords) {
    if (record.source_path) manifestPaths.add(pathKey(record.source_path));
    if (record.target_path) manifestPaths.add(pathKey(record.target_path));
  }
  const headResult = await runGit(['rev-parse', 'HEAD'], { cwd: contentRepo, timeoutMs: 10000 });
  const head = headResult.code === 0 ? headResult.stdout.trim() : null;
  if (!head) return { available: false, head: null, reason: headResult.stderr || 'git-head-unavailable', nodes: {} };

  const nodes = {};
  for (const node of Array.isArray(tree.nodes) ? tree.nodes : []) {
    if (!node || !['project', 'iteration', 'task'].includes(node.type)) continue;
    const relatives = [];
    for (const artifact of Array.isArray(node.artifacts) ? node.artifacts : []) {
      const raw = typeof artifact === 'string' ? artifact : artifact && artifact.path;
      if (!raw || manifestPaths.has(pathKey(raw))) continue;
      const relative = safeRepoRelative(contentRepo, raw);
      if (relative && !relatives.includes(relative)) relatives.push(relative);
    }
    const items = [];
    for (const relative of relatives) {
      const [logResult, show] = await Promise.all([
        runGit(['log', '-n', '20', '--format=%H%x00%an%x00%ae%x00%s', '--', relative], { cwd: contentRepo, timeoutMs: 10000 }),
        Promise.resolve(gitShow(contentRepo, relative, head)),
      ]);
      if (!show.ok) continue;
      items.push({
        repo: contentRepo,
        path: relative,
        head,
        log: parseGitLog(logResult.stdout),
        show,
        evidenceRef: `git://${contentRepo}@${head}/${relative}`,
      });
    }
    if (items.length) nodes[node.id] = { items };
  }
  return { available: true, head, reason: null, nodes };
}

function appendEvidence(file, report) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const line = JSON.stringify({
    schemaVersion: 1,
    recordedAt: new Date().toISOString(),
    pid: process.pid,
    report,
  }) + '\n';
  fs.appendFileSync(file, line, 'utf8');
  const stat = fs.statSync(file);
  return { path: file, appendOnly: true, bytes: stat.size, sha12: sha256File(file).slice(0, 12) };
}

function evidenceError(code, message, next = '重新运行 ownership plan 取得有效 dryRunId') {
  return { ok: false, error: { code, message, next } };
}

function readEvidence(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') return evidenceError('DRY_RUN_EVIDENCE_NOT_FOUND', `找不到 dry-run 证据文件：${file}`);
    return evidenceError('DRY_RUN_EVIDENCE_UNREADABLE', `读不了 dry-run 证据文件：${String(error.message || error)}`);
  }
  const records = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    try { records.push(JSON.parse(lines[i])); }
    catch (error) {
      return evidenceError('DRY_RUN_EVIDENCE_INVALID', `dry-run 证据第 ${i + 1} 行不是合法 JSON：${String(error.message || error)}`);
    }
  }
  return { ok: true, records };
}

function findDryRun(records, dryRunId) {
  const matches = records.filter((row) => row && row.report && row.report.mode === 'dry-run' && row.report.dryRunId === dryRunId);
  return matches.length ? matches[matches.length - 1] : null;
}

function validateDryRun({ evidencePath, dryRunId, treeHome, contentRepo, tree, updates }) {
  const evidence = readEvidence(evidencePath);
  if (!evidence.ok) return evidence;
  const record = findDryRun(evidence.records, dryRunId);
  if (!record) {
    const failed = evidence.records.some((row) => row && row.report && row.report.mode === 'dry-run' && row.report.dryRunId === dryRunId && row.report.ok === false);
    return evidenceError(failed ? 'DRY_RUN_EVIDENCE_FAILED' : 'DRY_RUN_EVIDENCE_NOT_FOUND', `没有 id=${dryRunId} 的成功 dry-run 记录`);
  }
  const report = record.report;
  if (report.ok !== true) return evidenceError('DRY_RUN_EVIDENCE_FAILED', `dry-run 记录未成功：${dryRunId}`);
  if (path.resolve(String(report.treeHome || '')) !== treeHome || path.resolve(String(report.contentRepo || '')) !== contentRepo) {
    return evidenceError('DRY_RUN_EVIDENCE_MISMATCH', 'dry-run 证据绑定的 treeHome/contentRepo 与当前不一致');
  }
  const expectedTree = report.tree || {};
  if (Number(expectedTree.seq) !== Number(tree.seq || 0) || Number(expectedTree.rev) !== Number(tree.rev || 0)) {
    return evidenceError('DRY_RUN_EVIDENCE_STALE', '树在 dry-run 后已变化（seq/rev 不一致）');
  }
  const expectedHash = report.candidateHash;
  const actualHash = candidateHash(updates);
  if (!expectedHash || expectedHash !== actualHash) {
    return evidenceError('DRY_RUN_CANDIDATE_CHANGED', '当前候选与 dry-run 证据不一致');
  }
  return { ok: true, record };
}

function baseReport({ ok, mode, apply, generatedAt, paths, request, tree, registry, manifest, git, resolution, applyResult, error, dryRunId = null }) {
  const report = {
    ok,
    schemaVersion: 2,
    action: 'ownership-migration',
    mode,
    apply,
    generatedAt,
    treeHome: paths.treeHome,
    contentRepo: paths.contentRepo,
    registryPath: paths.registryPath,
    tree: {
      source: tree && tree.meta && tree.meta.source ? tree.meta.source : null,
      seq: tree ? tree.seq ?? 0 : null,
      rev: tree ? tree.rev ?? 0 : null,
      warning: tree && tree.warning ? tree.warning : null,
    },
    registry: {
      instances: Object.keys(registry && registry.instances && typeof registry.instances === 'object' ? registry.instances : []),
    },
    manifests: manifest,
    git,
    resolution,
    candidateHash: candidateHash(resolution && resolution.updates),
    request,
    applyResult,
    error,
    evidence: { path: paths.evidencePath, appendOnly: true },
  };
  if (mode === 'dry-run') {
    report.dryRunId = `dry_${stableHash({
      treeHome: paths.treeHome,
      contentRepo: paths.contentRepo,
      registryPath: paths.registryPath,
      tree: report.tree,
      request,
      resolution,
    }).slice(0, 24)}`;
    report.reportId = report.dryRunId;
  } else {
    report.dryRunId = dryRunId;
    report.reportId = `apply_${stableHash({ dryRunId, treeHome: paths.treeHome, tree: report.tree, candidateHash: report.candidateHash }).slice(0, 24)}`;
  }
  return report;
}

/**
 * 可复用的所有权迁移入口。plan 只追加证据；apply 必须绑定同一证据文件中的成功 dry-run。
 * 不在本模块修改 process.env；tree-store 的显式 home 参数保证 MCP 多会话互不串树。
 */
export async function runOwnershipMigration(options = {}) {
  const apply = options.apply === true;
  const paths = resolvePaths(options);
  const generatedAt = new Date().toISOString();
  const fail = (code, message, extra = {}) => {
    const report = baseReport({
      ok: false, mode: apply ? 'apply' : 'dry-run', apply, generatedAt, paths,
      request: extra.request || null, tree: extra.tree || null, registry: extra.registry || null,
      manifest: extra.manifest || null, git: extra.git || null, resolution: extra.resolution || null,
      applyResult: null, error: { code, message }, dryRunId: options.dryRunId || null,
    });
    report.evidence = appendEvidence(paths.evidencePath, report);
    return report;
  };

  if (!options.treeHome || !options.contentRepo) return { ok: false, error: { code: 'BAD_INPUT', message: '--tree-home 与 --content-repo 必填' } };
  if (apply && options.confirm !== true) return fail('CONFIRM_REQUIRED', '--apply 必须显式给出 --confirm true');
  if (apply && !options.dryRunId) return fail('DRY_RUN_ID_REQUIRED', '--apply 必须给出 --dry-run-id');
  if (apply && !options.who) return fail('IDENTITY_REQUIRED', '--apply 必须提供已注册身份');
  if (apply) {
    const actor = resolveRegisteredActor({ name: options.who, home: path.dirname(paths.registryPath) });
    if (!actor.ok) return fail(actor.error.code || 'IDENTITY_NOT_REGISTERED', actor.error.message || 'apply 身份未注册');
  }

  let evidenceRecord = null;
  if (apply) {
    const evidence = readEvidence(paths.evidencePath);
    if (!evidence.ok) return fail(evidence.error.code, evidence.error.message);
    evidenceRecord = findDryRun(evidence.records, options.dryRunId);
    if (!evidenceRecord) return fail('DRY_RUN_EVIDENCE_NOT_FOUND', `没有 id=${options.dryRunId} 的 dry-run 记录`);
    if (evidenceRecord.report.ok !== true) return fail('DRY_RUN_EVIDENCE_FAILED', `dry-run 记录未成功：${options.dryRunId}`);
  }

  const request = apply && evidenceRecord ? evidenceRecord.report.request : {
    treeHome: paths.treeHome,
    contentRepo: paths.contentRepo,
    registryPath: paths.registryPath,
    manifestPaths: Array.isArray(options.manifestPaths) ? options.manifestPaths.map(expandPath) : [],
    nodeIds: Array.isArray(options.nodeIds) ? options.nodeIds.map(String) : [],
    note: options.note == null ? null : String(options.note),
  };
  if (apply && evidenceRecord) {
    if (path.resolve(String(request.treeHome || '')) !== paths.treeHome || path.resolve(String(request.contentRepo || '')) !== paths.contentRepo) {
      return fail('DRY_RUN_EVIDENCE_MISMATCH', 'dry-run 证据绑定的 treeHome/contentRepo 与当前不一致', { request });
    }
    paths.registryPath = expandPath(request.registryPath || paths.registryPath);
  }

  const registry = readJson(paths.registryPath, { instances: {} });
  const loaded = await loadTree({ treeHomeDir: paths.treeHome, withGit: false });
  if (!loaded.ok) {
    return fail(loaded.error && loaded.error.code || 'TREE_UNAVAILABLE', loaded.error && loaded.error.message || '树不可用', { request, registry });
  }

  const files = manifestFiles(paths.contentRepo, request.manifestPaths);
  const manifest = loadManifestRecords(files, paths.contentRepo);
  const git = await collectGitEvidence({ contentRepo: paths.contentRepo, tree: loaded.tree, manifestRecords: manifest.records });
  const resolution = resolveOwnership({
    tree: loaded.tree,
    registry,
    manifestRecords: manifest.records,
    gitEvidence: git.nodes,
    contentRepo: paths.contentRepo,
    nodeIds: Array.isArray(request.nodeIds) && request.nodeIds.length ? request.nodeIds : null,
  });

  let applyResult = null;
  let error = null;
  if (apply) {
    const valid = validateDryRun({
      evidencePath: paths.evidencePath,
      dryRunId: options.dryRunId,
      treeHome: paths.treeHome,
      contentRepo: paths.contentRepo,
      tree: loaded.tree,
      updates: resolution.updates,
    });
    if (!valid.ok) error = valid.error;
    else {
      applyResult = await migrateOwnership({ updates: resolution.updates, who: options.who, note: request.note || null, home: paths.treeHome });
      if (!applyResult.ok) error = applyResult.error || { code: 'MIGRATION_FAILED', message: '所有权迁移失败' };
    }
  }

  const report = baseReport({
    ok: !error,
    mode: apply ? 'apply' : 'dry-run',
    apply,
    generatedAt,
    paths,
    request: { ...request, manifestPaths: files },
    tree: loaded.tree,
    registry,
    manifest: manifest.stats,
    git: { available: git.available, head: git.head, reason: git.reason },
    resolution,
    applyResult,
    error,
    dryRunId: options.dryRunId || null,
  });
  report.tree.warning = loaded.warning || null;
  report.evidence = appendEvidence(paths.evidencePath, report);
  return report;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(usage() + '\n');
    return;
  }
  if (args.error || !args.treeHome || !args.contentRepo) {
    process.stdout.write(JSON.stringify({ ok: false, error: { code: 'BAD_INPUT', message: args.error || '--tree-home 与 --content-repo 必填' }, usage: usage() }, null, 2) + '\n');
    process.exitCode = 2;
    return;
  }
  const report = await runOwnershipMigration({
    treeHome: args.treeHome,
    contentRepo: args.contentRepo,
    registryPath: args.registry,
    handoverDir: args.handoverDir,
    manifestPaths: args.manifests,
    nodeIds: args.nodeIds,
    who: args.who || process.env.AGENT_LINK_INSTANCE_NAME || null,
    note: args.note,
    apply: args.apply,
    confirm: args.confirm,
    dryRunId: args.dryRunId,
  });
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (!report.ok) process.exitCode = 1;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stdout.write(JSON.stringify({ ok: false, error: { code: 'MIGRATION_FAILED', message: String(error && error.message || error) } }, null, 2) + '\n');
    process.exitCode = 1;
  });
}
