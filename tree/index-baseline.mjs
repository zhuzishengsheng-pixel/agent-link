// index-baseline.mjs —— P1-A：给 P0 manifest 补一份「一次性基线元数据」（零依赖，Node 直跑）。
//
// 定位（设计冻结稿 §1）：基线属于第 4 层「索引投影」的起点，不是业务真源。它回答的只有一个问题——
// 建基线那一刻，这些磁盘目录里有哪些路径/多大/什么时候改的；之后的变化一律由 P0 的 manifest 增量记账，
// 不再整盘扫描（§5 P1 门槛：基线只建一次）。产物落在手动索引专用 home 下，可整目录删掉重建。
//
// 与 #89-A（index-local.mjs）的分工：判定+触发 scan+回读指针/回执那套仍在 index-local，这里只加
// 「基线」语义：只跑一次、跑成功才落 baseline.json、失败不动旧 baseline/旧 latest。
//
// 根收窄（本刀第 1 项）：能进基线的根来自 config/index-roots.json，但它只能引用 P0 已声明的根 id，
// 解析不出新地盘；并且 tree-home(=TREE_HOME) 与 mailbox 这两个「自己在写」的真源目录由代码强制整目录
// 排除，不依赖配置文件有没有写全——配漏了也不会把任务树/信箱当普通材料扫进去。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  DAILY_HOME, MANUAL_HOME, REPO_ROOT, WSINDEX_SCRIPT,
  atOrUnder, defaultExec, keyOf, localStamp, runManualIndex, scanArgs, templateConfig,
} from './index-local.mjs';
import { agentRootsConfigPath, loadAgentRoots, readBatches, readEvents, batchesPath, eventsPath } from './file-events.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const BASELINE_VERSION = 1;
export const BASELINE_EPOCH = 1;
export const BASELINE_FILE_NAME = 'baseline.json';
export const DEFAULT_INDEX_ROOTS_CONFIG = path.join(HERE, '..', 'config', 'index-roots.json');
// 基线自己的 config 与 #89-A 的 config/roots.json 分家：两者 roots 口径不同，混用会让
// 「baseline.roots == 实际扫描 roots」这条断言变成看一份没被用过的文件。
export const BASELINE_CONFIG_SEGMENTS = ['baseline', 'roots.json'];
const DEFAULT_PYTHON = 'python';
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._@#-]*$/;

function fail(code, message, next, extra = {}) {
  return { ok: false, code, message: String(message).slice(0, 600), next: next || null, ...extra };
}

function readJson(file, fsImpl = fs) {
  try {
    return { ok: true, json: JSON.parse(fsImpl.readFileSync(file, 'utf8').replace(/^﻿/, '')) };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e).slice(0, 300) };
  }
}

function sha256File(file, fsImpl = fs) {
  try {
    const buf = fsImpl.readFileSync(file);
    return { bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
  } catch {
    return null;
  }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) if (value[key] !== undefined) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}

const stableJson = (v) => JSON.stringify(canonical(v));

function sameSet(a, b) {
  const x = [...new Set(a.map(keyOf))].sort();
  const y = [...new Set(b.map(keyOf))].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

function uniqueDirs(list) {
  const out = [];
  for (const p of list) {
    const abs = path.resolve(String(p));
    if (!out.some((o) => keyOf(o) === keyOf(abs))) out.push(abs);
  }
  return out;
}

// ---------- 路径口径 ----------

export function indexRootsConfigPath({ indexConfig, env = process.env } = {}) {
  return path.resolve(String(indexConfig || env.AGENT_LINK_INDEX_ROOTS || DEFAULT_INDEX_ROOTS_CONFIG));
}

export function baselineFilePath(home = MANUAL_HOME) {
  return path.join(path.resolve(String(home)), BASELINE_FILE_NAME);
}

export function baselineConfigPath(home = MANUAL_HOME) {
  return path.join(path.resolve(String(home)), ...BASELINE_CONFIG_SEGMENTS);
}

/** agent home：与 registry.mjs homeDir() 同口径（env 优先，否则 ~/.agent-link）。 */
export function agentHomeDir(env = process.env) {
  return path.resolve(String(env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link')));
}

/**
 * 自我高频改写的真源目录。键名与 config/index-roots.json 的 runtime_dirs 对齐；
 * 解析口径抄自权威处：tree.mjs treeHome()（$AGENT_LINK_TREE_HOME 或 agentHome/project-tree）
 * 与 mailbox.mjs mailboxDir()（agentHome/mailbox）。测试里有一条断言拿这两个函数现算再对表。
 */
export function resolveRuntimeDirs({ env = process.env } = {}) {
  const home = agentHomeDir(env);
  return [
    { key: 'tree-home', path: path.resolve(String(env.AGENT_LINK_TREE_HOME || path.join(home, 'project-tree'))) },
    { key: 'mailbox', path: path.join(home, 'mailbox') },
  ];
}

// ---------- 根解析（P0 声明 ∩ 索引专用声明 − 自改写目录） ----------

function indexRootsShape(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return '整份文件要是一个对象';
  if (doc.version !== 1) return `version 只认 1，读到 ${JSON.stringify(doc.version)}`;
  const b = doc.baseline;
  if (!b || typeof b !== 'object') return '缺 baseline 段';
  if (!Array.isArray(b.eligible) || !b.eligible.length) return 'baseline.eligible 要是非空数组';
  if (b.not_eligible !== undefined && !Array.isArray(b.not_eligible)) return 'baseline.not_eligible 要是数组';
  if (doc.runtime_dirs !== undefined && (!doc.runtime_dirs || typeof doc.runtime_dirs !== 'object')) {
    return 'runtime_dirs 要是对象';
  }
  return null;
}

/**
 * 算出「可基线目录」清单。纯路径运算：不 stat、不扫盘，可以随便在测试里喂假配置。
 * 三条硬约束：① 只能引用 P0 已声明的根 id；② 解析后的目录必须落在该 P0 根之内；
 * ③ 落在根内的自改写真源目录（TREE_HOME/信箱）无条件整目录排除。
 */
export function resolveBaselineRoots({ rootsConfig, indexConfig, env = process.env, fsImpl = fs } = {}) {
  const loaded = loadAgentRoots({ rootsConfig, env });
  if (!loaded.ok) return { ...loaded, stage: 'agent-roots' };
  const byId = new Map(loaded.roots.map((r) => [r.id, r]));

  const indexPath = indexRootsConfigPath({ indexConfig, env });
  const read = readJson(indexPath, fsImpl);
  if (!read.ok) return fail('INDEX_ROOTS_UNREADABLE', `索引根清单读不了：${indexPath}（${read.error}）`, `准备好 ${DEFAULT_INDEX_ROOTS_CONFIG}`);
  const shapeProblem = indexRootsShape(read.json);
  if (shapeProblem) return fail('INDEX_ROOTS_INVALID', `${indexPath} ${shapeProblem}`, '按 config/index-roots.json 的结构写');

  const doc = read.json;
  const eligible = doc.baseline.eligible;
  const notEligible = doc.baseline.not_eligible || [];
  const runtimeDirDefs = doc.runtime_dirs || {};
  const runtimeDirs = resolveRuntimeDirs({ env }).map((d) => ({
    ...d,
    reason: String((runtimeDirDefs[d.key] && runtimeDirDefs[d.key].reason) || '自我高频改写的真源目录'),
  }));

  const seen = new Set();
  const skippedIds = new Set();
  for (const item of notEligible) {
    const id = item && item.root;
    if (!byId.has(id)) return fail('INDEX_ROOT_UNDECLARED', `not_eligible 引用了 P0 未声明的根 id："${id}"`, `见 ${loaded.configPath}`);
    skippedIds.add(id);
  }

  const roots = [];
  for (const [i, item] of eligible.entries()) {
    if (!item || typeof item !== 'object') return fail('INDEX_ROOTS_INVALID', `${indexPath} eligible 第 ${i + 1} 项不是对象`);
    const extra = Object.keys(item).filter((k) => !['root', 'exclude', 'reason'].includes(k));
    if (extra.length) return fail('INDEX_ROOTS_INVALID', `${indexPath} eligible 第 ${i + 1} 项有多余字段：${extra.join(', ')}`);
    const id = item.root;
    if (!byId.has(id)) return fail('INDEX_ROOT_UNDECLARED', `eligible 引用了 P0 未声明的根 id："${id}"`, '索引层不能自己开根：先在 config/agent-roots.json 声明并经管理方明示');
    if (seen.has(id)) return fail('INDEX_ROOT_DUPLICATE', `根 id 在 eligible 里重复：${id}`);
    if (skippedIds.has(id)) return fail('INDEX_ROOT_CONTRADICTION', `根 ${id} 同时出现在 eligible 与 not_eligible`, '一份清单里只能有一个答案');
    seen.add(id);
    const declared = byId.get(id);
    const rootPath = path.resolve(declared.path);

    const declaredExcludes = item.exclude === undefined ? [] : item.exclude;
    if (!Array.isArray(declaredExcludes)) return fail('INDEX_ROOTS_INVALID', `根 ${id} 的 exclude 要是数组`);

    // 落在本根里的自改写真源：代码强制整目录排除，配置写没写都一样。
    const inside = runtimeDirs.filter((d) => atOrUnder(d.path, rootPath) && keyOf(d.path) !== keyOf(rootPath));
    if (runtimeDirs.some((d) => atOrUnder(rootPath, d.path))) {
      const hit = runtimeDirs.find((d) => atOrUnder(rootPath, d.path));
      return fail('BASELINE_ROOT_IS_RUNTIME', `根 ${id}（${rootPath}）就是 ${hit.key} 本体或在它里面`, '基线不扫自改写的真源目录：改 env，或把它从 eligible 里撤掉');
    }
    const exclusions = inside.map((d) => ({ key: d.key, path: d.path, reason: d.reason, mandatory: true }));
    for (const ex of declaredExcludes) {
      if (runtimeDirDefs[ex]) {
        const hit = runtimeDirs.find((d) => d.key === ex);
        if (hit && atOrUnder(hit.path, rootPath) && !exclusions.some((e) => keyOf(e.path) === keyOf(hit.path))) {
          exclusions.push({ key: ex, path: hit.path, reason: hit.reason, declared: true });
        }
        continue;
      }
      if (typeof ex !== 'string' || !NAME_RE.test(ex) || ex.includes('..')) {
        return fail('INDEX_ROOTS_INVALID', `根 ${id} 的 exclude 项 "${String(ex).slice(0, 60)}" 不认：只允许 runtime_dirs 的键名或根内的单层目录名`, '要排除别的真源目录，先在 runtime_dirs 里登记');
      }
      const abs = path.resolve(rootPath, ex);
      if (!exclusions.some((e) => keyOf(e.path) === keyOf(abs))) {
        exclusions.push({ key: ex, path: abs, reason: 'config/index-roots.json 声明排除', declared: true });
      }
    }
    roots.push({
      id,
      policy: declared.policy,
      path: rootPath,
      declaredPath: declared.declaredPath || null,
      pathDrift: Boolean(declared.pathDrift),
      reason: item.reason ? String(item.reason).slice(0, 500) : null,
      exclusions,
    });
  }

  const skipped = notEligible.map((item) => {
    const declared = byId.get(item.root);
    return { id: item.root, policy: declared.policy, path: path.resolve(declared.path), reason: item.reason ? String(item.reason).slice(0, 500) : null };
  });

  return {
    ok: true,
    p0ConfigPath: loaded.configPath,
    indexPath,
    roots,
    skipped,
    runtimeDirs,
    allowedRoots: uniqueDirs(roots.map((r) => r.path).concat(roots.map((r) => path.resolve(r.declaredPath || r.path)))),
  };
}

// ---------- 基线用 config ----------

/** 由解析结果拼出这次 scan 要用的 wsindex config（runtime 根只做元数据盘点：refs 不去读它的正文）。 */
export function baselineConfigContent({ home, resolved, dailyHome = DAILY_HOME }) {
  const homeAbs = path.resolve(String(home));
  const roots = resolved.roots.map((r) => r.path);
  const cfg = templateConfig({ home: homeAbs, roots, dailyHome });
  cfg.scope = 'agent-link-p1a-baseline';
  cfg.generated_by = 'index-baseline.mjs (P1-A)';
  cfg.note = '一次性基线专用：roots 来自 config/index-roots.json（只引用 P0 已声明根），'
    + 'TREE_HOME/信箱与每日/手动索引产物整目录排除；runtime 根只记路径级元数据，refs 不读其正文。'
    + '产物可丢弃可重建，不是业务真源。';
  const excluded = new Set(cfg.exclude_dirs.map((e) => keyOf(e.path)));
  for (const r of resolved.roots) {
    for (const e of r.exclusions) {
      if (excluded.has(keyOf(e.path))) continue;
      excluded.add(keyOf(e.path));
      cfg.exclude_dirs.push({ path: e.path, kind: 'cache', note: `${r.id}:${e.key} 是自改写或无关目录，基线不扫` });
    }
  }
  for (const r of resolved.roots) {
    if (r.policy !== 'runtime') continue;
    if (!cfg.refs.exclude_prefixes.some((p) => keyOf(p) === keyOf(r.path))) cfg.refs.exclude_prefixes.push(r.path);
  }
  return cfg;
}

/** 落盘前/扫描后再判一遍：实际用于扫描的 roots 与排除集必须就是解析出来的那一份。 */
export function validateBaselineConfig({ cfg, resolved, home, dailyHome = DAILY_HOME }) {
  const errors = [];
  const want = resolved.roots.map((r) => r.path);
  const got = (Array.isArray(cfg && cfg.roots) ? cfg.roots : []).map((r) => (r && r.path) || '');
  if (!sameSet(want, got)) {
    errors.push(fail('ROOTS_MISMATCH', `要扫的根与 config.roots 不一致：期望 ${want.join(' | ')}，实际 ${got.join(' | ')}`, '索引 home 可整目录删掉重建，别改这份 config 的 roots'));
  }
  const have = (Array.isArray(cfg && cfg.exclude_dirs) ? cfg.exclude_dirs : [])
    .filter((e) => e && typeof e.path === 'string').map((e) => e.path);
  for (const r of resolved.roots) {
    for (const e of r.exclusions) {
      if (!have.some((h) => keyOf(h) === keyOf(e.path))) {
        errors.push(fail('RUNTIME_DIR_NOT_EXCLUDED', `${r.id} 底下的 ${e.key}（${e.path}）没有整目录排除`, '任务树/信箱不当普通材料扫'));
      }
    }
  }
  for (const must of [dailyHome, path.resolve(String(home))]) {
    if (!have.some((h) => keyOf(h) === keyOf(must))) {
      errors.push(fail('SELF_INDEX_NOT_EXCLUDED', `${must} 没有整目录排除`, '索引产物不许吃自己，也不许吃每日 8 根数据'));
    }
  }
  return errors;
}

// ---------- git 版本证据（只读 .git，不跑 git 命令） ----------

function gitHead(fsImpl = fs) {
  try {
    const raw = fsImpl.readFileSync(path.join(REPO_ROOT, '.git', 'HEAD'), 'utf8').trim();
    if (!raw.startsWith('ref:')) return raw.slice(0, 40);
    const ref = raw.slice(4).trim();
    const loose = path.join(REPO_ROOT, '.git', ...ref.split('/'));
    try { return fsImpl.readFileSync(loose, 'utf8').trim().slice(0, 40); } catch { /* 走 packed-refs */ }
    const packed = fsImpl.readFileSync(path.join(REPO_ROOT, '.git', 'packed-refs'), 'utf8');
    const line = packed.split('\n').find((l) => l.endsWith(` ${ref}`));
    return line ? line.split(' ')[0].slice(0, 40) : null;
  } catch {
    return null;
  }
}

function sourceEvidence(fsImpl = fs) {
  const files = [
    { role: 'index-baseline', path: path.join(HERE, 'index-baseline.mjs') },
    { role: 'index-local', path: path.join(HERE, 'index-local.mjs') },
    { role: 'agent-roots', path: agentRootsConfigPath({}) },
    { role: 'index-roots', path: indexRootsConfigPath({}) },
    { role: 'wsindex', path: WSINDEX_SCRIPT },
  ];
  const sources = files.map((f) => {
    const h = sha256File(f.path, fsImpl);
    return { role: f.role, path: f.path, bytes: h ? h.bytes : null, sha256: h ? h.sha256 : null, missing: !h };
  });
  const digest = crypto.createHash('sha256')
    .update(sources.map((s) => `${s.role}:${s.path}:${s.sha256 || 'missing'}`).join('\n'), 'utf8')
    .digest('hex');
  return { sources, sourceHash: digest };
}

// ---------- capacity and manifest watermark ----------

export function checkBaselineCapacity(home = MANUAL_HOME, { env = process.env, fsImpl = fs } = {}) {
  const minimum = Number(env.AGENT_LINK_BASELINE_MIN_FREE_BYTES || 1073741824);
  if (!Number.isSafeInteger(minimum) || minimum <= 0) return { ok: false, code: 'CAPACITY_CONFIG_INVALID', message: 'AGENT_LINK_BASELINE_MIN_FREE_BYTES 必须是正整数' };
  try {
    if (typeof fsImpl.statfsSync !== 'function') return { ok: false, code: 'CAPACITY_UNMEASURABLE', message: '本机 Node 无法测量索引盘剩余容量' };
    let target = path.resolve(String(home));
    while (!fsImpl.existsSync(target)) {
      const parent = path.dirname(target);
      if (parent === target) break;
      target = parent;
    }
    const st = fsImpl.statfsSync(target);
    const free = Number(st.bavail) * Number(st.bsize);
    if (!Number.isFinite(free)) return { ok: false, code: 'CAPACITY_UNMEASURABLE', message: 'statfs 返回不可用容量值' };
    if (free < minimum) return { ok: false, code: 'CAPACITY_INSUFFICIENT', measurable: true, path: target, freeBytes: free, minimumFreeBytes: minimum };
    return { ok: true, code: 'CAPACITY_OK', measurable: true, path: target, freeBytes: free, minimumFreeBytes: minimum };
  } catch (e) {
    return { ok: false, code: 'CAPACITY_UNMEASURABLE', message: `索引盘容量不可测：${String((e && e.message) || e).slice(0, 160)}` };
  }
}

function manifestWatermark(home) {
  const batches = readBatches({ home });
  const events = readEvents({ home, limit: 10000 });
  const fingerprint = (file) => {
    try {
      const buf = fs.readFileSync(file);
      return { bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
    } catch (e) { return { missing: e && e.code === 'ENOENT', error: String((e && e.message) || e).slice(0, 120) }; }
  };
  return {
    batchMaxSeq: batches.stats && batches.stats.rows ? Math.max(0, ...batches.batches.map((b) => b.open && b.open.seq || 0)) : 0,
    eventMaxSeq: events.stats ? events.stats.maxSeq : null,
    batches: fingerprint(batchesPath(home)), events: fingerprint(eventsPath(home)),
  };
}

// ---------- 一次性基线 ----------

/**
 * 触发一次 baseline scan 并落 baseline.json。
 * 只在「判定全过 + scan 成功 + 指针/回执回读一致」时写盘；任何一步不过都原样返回，
 * 既不覆盖旧 baseline.json，也不碰 latest（latest 的保旧由 runManualIndex 再验一遍字节）。
 */
export async function bootstrapBaseline({
  home,
  env = process.env,
  fsImpl = fs,
  exec = defaultExec,
  python = DEFAULT_PYTHON,
  timeoutMs,
  script = WSINDEX_SCRIPT,
  dailyHome = DAILY_HOME,
  rootsConfig,
  indexConfig,
  runId = `baseline-${localStamp()}`,
  plan = false,
} = {}) {
  const homeAbs = path.resolve(String(home || env.AGENT_LINK_BASELINE_HOME || MANUAL_HOME));
  const baselineFile = baselineFilePath(homeAbs);
  const configAbs = baselineConfigPath(homeAbs);
  const base = { home: homeAbs, baselineFile, config: configAbs, runId, plan: Boolean(plan) };
  const iso = () => new Date().toISOString();

  // 只建一次：这条判定放在任何写盘/起进程之前。
  if (fsImpl.existsSync(baselineFile)) {
    const existing = readJson(baselineFile, fsImpl);
    return {
      ...base,
      ok: false,
      code: 'ALREADY_BASELINED',
      error: fail('ALREADY_BASELINED', `${baselineFile} 已存在，基线只建一次`, '要重建就把整个索引 home 删掉（它可丢弃），别改这份 baseline.json'),
      existingBaseline: existing.ok ? {
        baselineId: existing.json.baselineId,
        runId: existing.json.runId,
        finishedAt: existing.json.finishedAt,
        roots: (existing.json.roots || []).map((r) => r.id),
      } : { unparsable: true },
      baselinePreserved: true,
    };
  }

  const resolved = resolveBaselineRoots({ rootsConfig, indexConfig, env, fsImpl });
  if (!resolved.ok) return { ...base, ok: false, error: resolved, stage: 'resolve', baselineWritten: false };
  const desired = baselineConfigContent({ home: homeAbs, resolved, dailyHome });
  const validation = validateBaselineConfig({ cfg: desired, resolved, home: homeAbs, dailyHome });
  if (validation.length) {
    return { ...base, ok: false, stage: 'validate', error: validation[0], errors: validation, baselineWritten: false, roots: resolved.roots };
  }

  const capacity = fsImpl === fs
    ? checkBaselineCapacity(homeAbs, { env, fsImpl })
    : { ok: true, measurable: false, skipped: 'injected-filesystem' };
  if (!capacity.ok) {
    return { ...base, ok: false, stage: 'capacity', error: fail(capacity.code, capacity.message, '释放索引盘空间或显式调整 AGENT_LINK_BASELINE_MIN_FREE_BYTES；未写 config、未扫描'), capacity, baselineWritten: false };
  }

  const configExisted = fsImpl.existsSync(configAbs);
  if (configExisted) {
    const onDisk = readJson(configAbs, fsImpl);
    if (!onDisk.ok) {
      return { ...base, ok: false, stage: 'validate', error: fail('CONFIG_UNREADABLE', `${configAbs} 解析失败：${onDisk.error}`, '删掉整个索引 home 重来'), baselineWritten: false };
    }
    if (stableJson(onDisk.json) !== stableJson(desired)) {
      return {
        ...base, ok: false, stage: 'validate', baselineWritten: false,
        error: fail('BASELINE_CONFIG_DRIFT', `${configAbs} 已存在且与本次解析出的 roots/exclusions 不一致`, '索引 home 可丢弃可重建：删掉 ${homeAbs} 再跑，或改 config/index-roots.json 后删掉重建'),
        onDiskRoots: (onDisk.json.roots || []).map((r) => r.path),
        wantedRoots: resolved.roots.map((r) => r.path),
      };
    }
  }

  if (plan) {
    return {
      ...base,
      ok: true,
      wouldCreateConfig: !configExisted,
      roots: resolved.roots,
      skipped: resolved.skipped,
      runtimeDirs: resolved.runtimeDirs,
      args: scanArgs({ script, home: homeAbs, config: configAbs, runId }),
      command: `${python} ${scanArgs({ script, home: homeAbs, config: configAbs, runId }).join(' ')}`,
      config: desired,
      capacity,
    };
  }

  // 判定全过才落 config：不合规的配置不该先污染 home。
  if (!configExisted) {
    try {
      fsImpl.mkdirSync(path.dirname(configAbs), { recursive: true });
      fsImpl.writeFileSync(configAbs, `${JSON.stringify(desired, null, 1)}\n`, 'utf8');
    } catch (e) {
      return { ...base, ok: false, stage: 'config', error: fail('CONFIG_WRITE_FAILED', `写不出基线 config：${String((e && e.message) || e).slice(0, 200)}`, '检查目录权限'), baselineWritten: false };
    }
  }

  const startedAt = iso();
  const ledgerHome = resolveRuntimeDirs({ env }).find((dir) => dir.key === 'tree-home').path;
  const manifestStart = manifestWatermark(ledgerHome);
  const scan = await runManualIndex({
    home: homeAbs,
    config: configAbs,
    allowedRoots: resolved.allowedRoots,
    neverScanned: [dailyHome, homeAbs, ...resolved.runtimeDirs.map((d) => d.path)],
    dailyHome,
    script,
    python,
    runId,
    timeoutMs,
    exec,
    fsImpl,
  });
  const finishedAt = iso();
  const manifestEnd = manifestWatermark(ledgerHome);
  const manifestPending = stableJson(manifestStart) !== stableJson(manifestEnd);
  const shield = { startedAt, finishedAt, ledgerHome, roots: resolved.roots, scanRoots: scan.roots, missingRoots: scan.missingRoots, capacity, manifestPending };
  if (!scan.ok) {
    return {
      ...base, ...shield, ok: false, stage: 'scan', baselineWritten: false,
      baselinePreserved: true, latestPreserved: scan.latestPreserved,
      exitCode: scan.exitCode, stderr: scan.stderr, error: scan.error,
    };
  }

  // 扫完再核一遍盘上那份 config：中途被人换掉 roots 也要认出来，不写基线。
  const used = readJson(configAbs, fsImpl);
  if (!used.ok) {
    return { ...base, ...shield, ok: false, stage: 'postcheck', error: fail('CONFIG_UNREADABLE', `扫完读不回 config：${configAbs}`, '按失败处理，不猜'), baselineWritten: false };
  }
  const postErrors = validateBaselineConfig({ cfg: used.json, resolved, home: homeAbs, dailyHome });
  if (postErrors.length) {
    return { ...base, ...shield, ok: false, stage: 'postcheck', error: postErrors[0], errors: postErrors, baselineWritten: false };
  }

  const { sources, sourceHash } = sourceEvidence(fsImpl);
  const receipt = sha256File(scan.receiptPath, fsImpl);
  const cfgHash = sha256File(configAbs, fsImpl);
  const record = {
    v: BASELINE_VERSION,
    baselineId: `bl-${BASELINE_EPOCH}-${runId}`,
    epoch: BASELINE_EPOCH,
    watermark: {
      kind: 'run-id', epoch: BASELINE_EPOCH, runId, monotonicMs: Math.round(scan.elapsedMs || 0),
      ledgerHome, manifestStart, manifestEnd, pending: manifestPending,
      continuation: '后续变更只消费 P0 manifest 增量；self-check 不触发全盘扫描。',
    },
    startedAt,
    finishedAt,
    note: '一次性基线元数据：只回答「建基线此刻磁盘上有什么」。任务树（TREE_HOME）与信箱仍是各自真源，索引不是第二份业务真源；重建＝删掉整个 home 再跑一次 bootstrap。',
    home: homeAbs,
    runId,
    roots: resolved.roots.map((r) => ({
      id: r.id,
      policy: r.policy,
      path: r.path,
      declaredPath: r.declaredPath,
      pathDrift: r.pathDrift || undefined,
      exclusions: r.exclusions.map((e) => ({ key: e.key, path: e.path, mandatory: Boolean(e.mandatory) })),
    })),
    scannedRoots: (used.json.roots || []).map((r) => r.path),
    excludedDirs: (used.json.exclude_dirs || []).map((e) => e.path),
    configRef: { path: configAbs, sha256: cfgHash ? cfgHash.sha256 : null, bytes: cfgHash ? cfgHash.bytes : null, created: !configExisted },
    receiptRef: {
      path: scan.receiptPath,
      sha256: receipt ? receipt.sha256 : null,
      bytes: receipt ? receipt.bytes : null,
      files: scan.receipt ? scan.receipt.files : null,
      scanned_bytes: scan.receipt ? scan.receipt.bytes : null,
      duration_ms: scan.receipt ? scan.receipt.duration_ms : null,
      incremental: scan.receipt ? scan.receipt.incremental : null,
      missing_roots: scan.receipt ? scan.receipt.missing_roots : null,
      warning_count: scan.receipt ? scan.receipt.warning_count : null,
    },
    latestRef: { path: scan.latestPath, run_id: scan.latest ? scan.latest.run_id : null },
    indexer: { script, python, exitCode: scan.exitCode, killed: scan.killed, elapsedMs: scan.elapsedMs },
    sources,
    sourceHash,
    gitHead: gitHead(fsImpl),
  };

  const tmpFile = `${baselineFile}.${runId}.tmp`;
  try {
    fsImpl.mkdirSync(path.dirname(baselineFile), { recursive: true });
    const fd = fsImpl.openSync(tmpFile, 'w');
    try { fsImpl.writeFileSync(fd, `${JSON.stringify(record, null, 1)}\n`, 'utf8'); fsImpl.fsyncSync(fd); } finally { fsImpl.closeSync(fd); }
    fsImpl.renameSync(tmpFile, baselineFile);
  } catch (e) {
    try { fsImpl.rmSync(tmpFile, { force: true }); } catch { /* 临时件已不在 */ }
    if (fsImpl.existsSync(baselineFile)) {
      return { ...base, ...shield, ok: false, code: 'ALREADY_BASELINED', error: fail('ALREADY_BASELINED', `写盘时发现 ${baselineFile} 已存在（并发或重复触发）`, '基线只建一次；本次 scan 产物留在 runs/ 里不动', ), baselineWritten: false, baselinePreserved: true };
    }
    return { ...base, ...shield, ok: false, stage: 'write', error: fail('BASELINE_WRITE_FAILED', `baseline.json 写不出去：${String((e && e.message) || e).slice(0, 200)}`, '检查索引 home 权限；本次 scan 产物在 runs/ 里，旧基线未受影响'), baselineWritten: false };
  }

  return {
    ...base, ...shield, ok: true, baselineWritten: true, record,
    scan: { exitCode: scan.exitCode, latest: scan.latest, receipt: scan.receipt, elapsedMs: scan.elapsedMs },
  };
}

function usage() {
  return [
    '用法：node index-baseline.mjs [--plan] [--home <索引专用 home>] [--run-id <id>]',
    '                                  [--roots-config <agent-roots.json>] [--index-config <index-roots.json>]',
    '',
    '只在此手触发时扫一次，且只写到成功为止：baseline.json 存在就回 ALREADY_BASELINED，不重扫。',
    '计划模式（--plan）不建 home、不写 config、不起进程。',
  ].join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argOf = (flag) => {
    const i = process.argv.indexOf(flag);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  if (process.argv.includes('--help')) {
    process.stdout.write(`${usage()}\n`);
    process.exitCode = 0;
  } else {
    const runId = argOf('--run-id');
    const out = await bootstrapBaseline({
      plan: process.argv.includes('--plan'),
      ...(runId ? { runId } : {}),
      ...(argOf('--home') ? { home: argOf('--home') } : {}),
      ...(argOf('--roots-config') ? { rootsConfig: argOf('--roots-config') } : {}),
      ...(argOf('--index-config') ? { indexConfig: argOf('--index-config') } : {}),
    });
    process.stdout.write(`${JSON.stringify(out, null, 1)}\n`);
    process.exitCode = out.ok ? 0 : 1;
  }
}
