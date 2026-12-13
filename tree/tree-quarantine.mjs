// G-TREE-03：orphan 材料文件的可回滚物理隔离。
// 只处理声明根内的普通材料文件；历史 entries/parentId 不改，首轮不删除、不剪枝。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { artifactEvidence, buildTree, defaultRegistryPath, repoPath, treeHome } from '#core/tree.mjs';
import { loadAgentRoots } from './file-events.mjs';
import { gate } from '#protocol/action-tier.mjs';
import { homeDir, resolveRegisteredActor } from '#core/registry.mjs';
import { withTreeWriteLock } from '#core/tree-lock.mjs';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONTROL_NAMES = new Set(['entries.jsonl', 'tree.json', 'tree-events.jsonl', 'audit.jsonl', 'approvals.json', 'registry.json', 'agent-roots.json']);
const CONTROL_DIRS = new Set(['.git', 'ledger', 'agent-file-events', 'quarantine']);
const HASH_CHUNK = 1024 * 1024;

function fail(code, message, next = null) {
  return { ok: false, error: { code, message, next } };
}

function identityFailure(result) {
  return result?.error?.error ? result.error : result;
}

function samePath(a, b) {
  return path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase();
}

function isWithin(file, root) {
  const rel = path.relative(path.resolve(root), path.resolve(file));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function hashFile(file) {
  const fd = fs.openSync(file, 'r');
  const hash = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(HASH_CHUNK);
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function statFile(file) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink()) throw new Error('不是普通文件或路径含符号链接');
  return { bytes: st.size, mtimeMs: st.mtimeMs, mtime: st.mtime.toISOString(), mode: st.mode & 0o777 };
}

function assertRealFile(file) {
  const abs = path.resolve(file);
  const st = statFile(abs);
  let real;
  try { real = fs.realpathSync(abs); } catch { real = null; }
  if (!real || !samePath(real, abs)) throw new Error('路径含符号链接或联接点');
  return { path: abs, ...st };
}

function validateOutputPath(file, ctx) {
  const abs = path.resolve(file);
  if (protectedPath(abs, ctx)) return fail('PROTECTED_PATH', `清单不能写到受保护路径：${abs}`, '代码仓、配置、账本与 TREE_HOME 始终排除');
  let probe = path.dirname(abs);
  try {
    while (!fs.existsSync(probe) && !samePath(probe, path.dirname(probe))) probe = path.dirname(probe);
    const real = fs.realpathSync(probe);
    if (!samePath(real, probe)) return fail('UNSAFE_PATH', `清单父目录含符号链接或联接点：${probe}`);
  } catch (e) {
    return fail('UNSAFE_PATH', `清单父目录不可用：${path.dirname(abs)}（${e.message}）`);
  }
  return { ok: true };
}

function writeJsonAtomic(file, value, { overwrite = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  if (overwrite) {
    // 原子替换；失败时保留 tmp，绝不先删唯一正本。
    fs.renameSync(tmp, file);
    return;
  }
  try {
    // 同目录 hard link 是原子“不存在才发布”，避免 check→rename 覆盖竞态。
    fs.linkSync(tmp, file);
  } catch (e) {
    if (e.code === 'EEXIST') throw Object.assign(new Error(`目标已存在，拒绝覆盖：${file}`), { code: 'REFUSE_OVERWRITE' });
    throw e;
  }
  try { fs.unlinkSync(tmp); } catch { /* 已发布；临时链清理失败不掩盖结果 */ }
}

function readJson(file, code = 'BAD_JSON') {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { throw Object.assign(new Error(`读不到 JSON：${file}（${e.message}）`), { code }); }
}

function appendLine(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(value) + '\n');
}

function loadRoots(rootsConfig, env) {
  const loaded = loadAgentRoots({ rootsConfig, env });
  if (!loaded.ok) throw Object.assign(new Error(loaded.error?.message || '声明根加载失败'), { code: loaded.error?.code || 'ROOTS_INVALID' });
  return loaded;
}

function protectedPath(file, { treeHomeDir, repo, rootsConfig }) {
  const abs = path.resolve(file);
  if (samePath(abs, treeHomeDir) || isWithin(abs, treeHomeDir)) return true;
  if (samePath(abs, repo) || isWithin(abs, repo) || isWithin(abs, HERE)) return true;
  if (samePath(abs, rootsConfig)) return true;
  const parts = path.resolve(abs).split(path.sep).map((s) => s.toLowerCase());
  if (parts.some((p) => CONTROL_DIRS.has(p))) return true;
  return CONTROL_NAMES.has(path.basename(abs).toLowerCase());
}

function rootFor(file, roots) {
  // 先选最具体的包含根，避免 material 下的 scratch 子根被误搬。
  const root = roots.roots
    .filter((item) => isWithin(file, item.path))
    .sort((a, b) => b.path.length - a.path.length)[0];
  return root && root.policy === 'material' ? root : null;
}

function validateMaterialPath(file, roots, context) {
  const abs = path.resolve(file);
  if (protectedPath(abs, context)) return fail('PROTECTED_PATH', `受保护路径不能物理隔离：${abs}`, '代码仓、配置、账本与 TREE_HOME 始终排除');
  const root = rootFor(abs, roots);
  if (!root) return fail('ROOT_NOT_MATERIAL', `文件不在 material 声明根内：${abs}`, '只搬 config/agent-roots.json 中 policy=material 的文件');
  return { ok: true, root };
}

function validateMaterialFile(file, roots, context) {
  const checked = validateMaterialPath(file, roots, context);
  if (!checked.ok) return checked;
  let info;
  try { info = assertRealFile(path.resolve(file)); }
  catch (e) { return fail('UNSAFE_FILE', `${path.resolve(file)}：${e.message}`, '只接受普通文件，拒绝符号链接/联接点'); }
  return { ok: true, file: info, root: checked.root };
}

function validateRestoreTarget(file, roots, context) {
  const checked = validateMaterialPath(file, roots, context);
  if (!checked.ok) return checked;
  const abs = path.resolve(file);
  let probe = path.dirname(abs);
  try {
    while (!fs.existsSync(probe) && !samePath(probe, path.dirname(probe))) probe = path.dirname(probe);
    const real = fs.realpathSync(probe);
    if (!samePath(real, probe) || !isWithin(probe, checked.root.path)) return fail('UNSAFE_PATH', `原路径父目录含符号链接或联接点：${probe}`);
  } catch (e) {
    return fail('UNSAFE_PATH', `原路径父目录不可用：${path.dirname(abs)}（${e.message}）`);
  }
  return checked;
}

function contextDefaults({ treeHomeDir, registryMd, repo, rootsConfig, env }) {
  const activeEnv = env || process.env;
  return {
    treeHomeDir: path.resolve(treeHomeDir || treeHome(activeEnv)),
    registryMd: path.resolve(registryMd || defaultRegistryPath(activeEnv)),
    repo: path.resolve(repo || repoPath(activeEnv)),
    rootsConfig: path.resolve(rootsConfig || path.join(HERE, 'config', 'agent-roots.json')),
    env: activeEnv,
  };
}

async function currentTree(ctx) {
  const built = await buildTree({
    env: ctx.env,
    registryMd: ctx.registryMd,
    repo: ctx.repo,
    treeHomeDir: ctx.treeHomeDir,
    entriesHome: ctx.treeHomeDir,
  });
  return built.tree;
}

function candidateId(nodeId, rootId, sourcePath) {
  return sha256(`${nodeId}\0${rootId}\0${path.resolve(sourcePath)}`).slice(0, 24);
}

function collectCandidates(tree, roots, ctx, limit) {
  const candidates = [];
  const skipped = [];
  const seen = new Set();
  const bases = [ctx.repo, path.dirname(ctx.registryMd), path.dirname(ctx.repo)];
  const quarantined = new Map((tree.quarantine?.items || []).map((item) => [item.id, item]));
  const orphanNodes = (tree.nodes || []).filter((node) => quarantined.has(node.id));
  for (const node of orphanNodes) {
    const q = quarantined.get(node.id);
    for (const raw of node.artifacts || []) {
      const evidence = typeof raw === 'string' ? artifactEvidence(raw, { bases }) : raw;
      if (!evidence || evidence.missing || evidence.directory || !evidence.path) {
        skipped.push({ nodeId: node.id, artifact: raw, reason: evidence?.reason || (evidence?.directory ? 'directory' : 'not-file') });
        continue;
      }
      const checked = validateMaterialFile(evidence.path, roots, ctx);
      if (!checked.ok) {
        skipped.push({ nodeId: node.id, artifact: raw, path: evidence.path, reason: checked.error.code });
        continue;
      }
      const key = checked.file.path.toLowerCase();
      if (seen.has(key)) {
        skipped.push({ nodeId: node.id, artifact: raw, path: checked.file.path, reason: 'duplicate-path' });
        continue;
      }
      seen.add(key);
      const item = {
        candidateId: candidateId(node.id, checked.root.id, checked.file.path),
        nodeId: node.id,
        entryId: q.entryId || node.provenance?.entryId || null,
        quarantineId: q.quarantineId,
        reason: q.reason,
        sourcePath: checked.file.path,
        rootId: checked.root.id,
        rootPath: checked.root.path,
        relativePath: path.relative(checked.root.path, checked.file.path),
        ...checked.file,
        sha256: hashFile(checked.file.path),
      };
      if (candidates.length < limit) candidates.push(item);
      else skipped.push({ nodeId: node.id, artifact: raw, path: checked.file.path, reason: 'limit' });
    }
  }
  return { candidates, skipped };
}

export async function planQuarantine(options = {}) {
  const ctx = contextDefaults(options);
  const out = path.resolve(options.out || '');
  const limit = Number.isInteger(options.limit) ? options.limit : 200;
  if (!out) return fail('BAD_INPUT', 'plan 需要 --out', '指定一个新的清单文件路径');
  if (limit < 1 || limit > 1000) return fail('BAD_INPUT', 'limit 必须在 1..1000');
  const outputCheck = validateOutputPath(out, ctx);
  if (!outputCheck.ok) return outputCheck;
  if (fs.existsSync(out)) return fail('REFUSE_OVERWRITE', `清单已存在：${out}`, '证据只追加；请换一个新路径');
  try {
    const roots = loadRoots(ctx.rootsConfig, ctx.env);
    const tree = await currentTree(ctx);
    const { candidates, skipped } = collectCandidates(tree, roots, ctx, limit);
    const entriesPath = path.join(ctx.treeHomeDir, 'entries.jsonl');
    const plan = {
      schemaVersion: 1,
      kind: 'tree-quarantine-plan',
      createdAt: new Date().toISOString(),
      treeHome: ctx.treeHomeDir,
      registry: ctx.registryMd,
      repo: ctx.repo,
      rootsConfig: ctx.rootsConfig,
      entriesSha256: fs.existsSync(entriesPath) ? hashFile(entriesPath) : null,
      limit,
      candidateCount: candidates.length,
      candidates,
      skipped,
      note: '只读清单；未移动或删除任何文件。apply 必须逐项审批，restore 可按 manifest 回滚。',
    };
    writeJsonAtomic(out, plan);
    return { ok: true, planPath: out, planSha256: hashFile(out), candidateCount: candidates.length, skippedCount: skipped.length };
  } catch (e) {
    return fail(e.code || 'PLAN_FAILED', e.message, '检查树、声明根与输出路径');
  }
}

function loadPlan(planPath, ctx) {
  const abs = path.resolve(planPath);
  const plan = readJson(abs, 'PLAN_INVALID');
  if (plan.kind !== 'tree-quarantine-plan' || plan.schemaVersion !== 1) throw Object.assign(new Error('不是受支持的隔离清单'), { code: 'PLAN_INVALID' });
  if (!samePath(plan.treeHome, ctx.treeHomeDir)) throw Object.assign(new Error('清单属于另一个 TREE_HOME'), { code: 'PLAN_TREE_MISMATCH' });
  if (!samePath(plan.rootsConfig, ctx.rootsConfig)) throw Object.assign(new Error('清单属于另一份声明根配置'), { code: 'PLAN_ROOTS_MISMATCH' });
  return { plan, planPath: abs, planSha256: hashFile(abs) };
}

function operationsDir(ctx) {
  return path.join(ctx.treeHomeDir, 'quarantine', 'operations');
}

function activeOperationFor(ctx, id) {
  const dir = operationsDir(ctx);
  if (!fs.existsSync(dir)) return null;
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(`op-${id}-`)) continue;
    const file = path.join(dir, name, 'manifest.json');
    if (!fs.existsSync(file)) continue;
    const manifest = readJson(file);
    if (['prepared', 'moved'].includes(manifest.state)) return manifest;
  }
  return null;
}

async function validateCandidates(ctx, plan, ids) {
  const roots = loadRoots(ctx.rootsConfig, ctx.env);
  const tree = await currentTree(ctx);
  const { candidates } = collectCandidates(tree, roots, ctx, 1000);
  const byId = new Map(candidates.map((c) => [c.candidateId, c]));
  const out = [];
  for (const id of ids) {
    const planned = plan.candidates.find((c) => c.candidateId === id);
    const current = byId.get(id);
    if (!planned) throw Object.assign(new Error(`清单中没有候选：${id}`), { code: 'CANDIDATE_NOT_IN_PLAN' });
    if (!current) throw Object.assign(new Error(`候选已不再是 orphan 材料文件：${id}`), { code: 'CANDIDATE_NO_LONGER_ORPHAN' });
    for (const key of ['sourcePath', 'rootId', 'reason', 'sha256', 'bytes', 'mtimeMs']) {
      if (planned[key] !== current[key]) throw Object.assign(new Error(`候选已变化：${id}（${key}）`, ), { code: 'CANDIDATE_CHANGED' });
    }
    const checked = validateMaterialFile(current.sourcePath, roots, ctx);
    if (!checked.ok) throw Object.assign(new Error(checked.error.message), { code: checked.error.code });
    if (activeOperationFor(ctx, id)) throw Object.assign(new Error(`候选已有进行中的隔离操作：${id}`), { code: 'CANDIDATE_ALREADY_ACTIVE' });
    out.push(current);
  }
  return out;
}

function copyVerified(source, destination, expected) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const tmp = `${destination}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.copyFileSync(source, tmp);
    const st = statFile(tmp);
    const digest = hashFile(tmp);
    if (st.bytes !== expected.bytes || digest !== expected.sha256) throw new Error('副本 size/SHA-256 校验失败');
    fs.chmodSync(tmp, expected.mode || 0o600);
    const at = new Date(expected.mtimeMs);
    fs.utimesSync(tmp, at, at);
    try {
      // 同目录 hard link 是原子“不存在才发布”；rename 在部分平台会覆盖既有文件。
      fs.linkSync(tmp, destination);
    } catch (e) {
      if (e.code === 'EEXIST') throw Object.assign(new Error(`目标已存在，拒绝覆盖：${destination}`), { code: 'RESTORE_CONFLICT' });
      throw e;
    }
    return { bytes: st.bytes, sha256: digest, mtimeMs: st.mtimeMs, mode: st.mode };
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* 已改名或不存在 */ }
  }
}

async function moveOne(ctx, candidate, who, approvalId) {
  const id = candidate.candidateId;
  const opDir = path.join(operationsDir(ctx), `op-${id}-${Date.now().toString(36)}`);
  const manifestPath = path.join(opDir, 'manifest.json');
  const destination = path.join(opDir, 'files', path.basename(candidate.sourcePath));
  const manifest = {
    schemaVersion: 1,
    kind: 'tree-quarantine-operation',
    candidateId: id,
    state: 'prepared',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    who,
    approvalId,
    nodeId: candidate.nodeId,
    entryId: candidate.entryId,
    quarantineId: candidate.quarantineId,
    reason: candidate.reason,
    rootId: candidate.rootId,
    originalPath: candidate.sourcePath,
    quarantinePath: destination,
    bytes: candidate.bytes,
    sha256: candidate.sha256,
    mtimeMs: candidate.mtimeMs,
    mode: candidate.mode,
  };
  writeJsonAtomic(manifestPath, manifest);
  appendLine(path.join(ctx.treeHomeDir, 'quarantine', 'operations.jsonl'), { at: manifest.createdAt, event: 'prepared', candidateId: id, who, approvalId });
  let sourceExists = fs.existsSync(candidate.sourcePath);
  try {
    if (!sourceExists && fs.existsSync(destination)) {
      const st = statFile(destination);
      if (st.bytes !== candidate.bytes || hashFile(destination) !== candidate.sha256) throw new Error('崩溃残留副本校验失败');
    } else {
      copyVerified(candidate.sourcePath, destination, candidate);
      const st = statFile(candidate.sourcePath);
      if (st.bytes !== candidate.bytes || st.mtimeMs !== candidate.mtimeMs || hashFile(candidate.sourcePath) !== candidate.sha256) throw new Error('源文件在复制期间变化');
      fs.unlinkSync(candidate.sourcePath);
    }
    sourceExists = fs.existsSync(candidate.sourcePath);
    if (sourceExists) throw new Error('源文件移除失败');
    const st = statFile(destination);
    if (st.bytes !== candidate.bytes || hashFile(destination) !== candidate.sha256) throw new Error('隔离副本最终校验失败');
    manifest.state = 'moved';
    manifest.movedAt = new Date().toISOString();
    manifest.updatedAt = manifest.movedAt;
    writeJsonAtomic(manifestPath, manifest, { overwrite: true });
    appendLine(path.join(ctx.treeHomeDir, 'quarantine', 'operations.jsonl'), { at: manifest.movedAt, event: 'moved', candidateId: id, who, approvalId, opDir });
    return { ok: true, candidateId: id, state: manifest.state, opDir, originalPath: candidate.sourcePath, quarantinePath: destination };
  } catch (e) {
    sourceExists = fs.existsSync(candidate.sourcePath);
    const destExists = fs.existsSync(destination);
    if (!sourceExists && destExists) {
      try {
        const st = statFile(destination);
        if (st.bytes === candidate.bytes && hashFile(destination) === candidate.sha256) {
          manifest.state = 'moved';
          manifest.movedAt = new Date().toISOString();
          manifest.updatedAt = manifest.movedAt;
          manifest.recovered = true;
          writeJsonAtomic(manifestPath, manifest, { overwrite: true });
          appendLine(path.join(ctx.treeHomeDir, 'quarantine', 'operations.jsonl'), { at: manifest.movedAt, event: 'recovered-moved', candidateId: id, who, approvalId, opDir });
          return { ok: true, candidateId: id, state: manifest.state, recovered: true, opDir, originalPath: candidate.sourcePath, quarantinePath: destination };
        }
      } catch { /* 进入失败分支 */ }
    }
    // 源与已验证副本同时存在时，副本可能是唯一旧内容；首轮一律保留。
    manifest.state = 'aborted';
    manifest.error = { code: e.code || 'MOVE_FAILED', message: e.message };
    manifest.quarantineRetained = destExists;
    manifest.updatedAt = new Date().toISOString();
    writeJsonAtomic(manifestPath, manifest, { overwrite: true });
    appendLine(path.join(ctx.treeHomeDir, 'quarantine', 'operations.jsonl'), { at: manifest.updatedAt, event: 'aborted', candidateId: id, who, approvalId, opDir, error: manifest.error });
    return fail(e.code || 'MOVE_FAILED', e.message, destExists ? '源文件未被删除；已验证隔离副本已保留，请核对 manifest 后人工处理' : '源文件未被删除；查看 manifest 后可重试或 restore');
  }
}

export async function applyQuarantine(options = {}) {
  const ctx = contextDefaults(options);
  const ids = [...new Set((options.candidateIds || []).map(String))].sort();
  if (ids.length !== 1) return fail('ONE_CANDIDATE_REQUIRED', 'apply 必须且只能指定一个 --candidate', '逐项审批；不默认全搬、不批量批准');
  if (options.confirm !== true) return fail('CONFIRM_REQUIRED', 'apply 需要 --confirm true', '明确确认本次候选清单');
  const actor = resolveRegisteredActor({ name: options.who, home: ctx.env.AGENT_LINK_HOME || homeDir() });
  if (!actor.ok) return identityFailure(actor);
  let loaded;
  let validated;
  try {
    loaded = loadPlan(options.planPath, ctx);
    validated = await validateCandidates(ctx, loaded.plan, ids);
  } catch (e) {
    return fail(e.code || 'PRECHECK_FAILED', e.message, '重新生成清单并获取新审批');
  }
  const args = { planPath: loaded.planPath, planSha256: loaded.planSha256, candidateIds: ids, confirm: true };
  return gate({
    verb: 'tree.quarantine_apply',
    args,
    who: actor.name,
    approvalId: options.approvalId || null,
    note: options.note || null,
    home: ctx.treeHomeDir,
    effectHome: ctx.env.AGENT_LINK_HOME || homeDir(),
    exec: async () => {
      const locked = await withTreeWriteLock(ctx.treeHomeDir, async () => {
        const roots = loadRoots(ctx.rootsConfig, ctx.env);
        const fresh = await validateCandidates(ctx, loaded.plan, ids);
        const results = [];
        for (const candidate of fresh) results.push(await moveOne(ctx, candidate, actor.name, options.approvalId));
        return { ok: results.every((r) => r.ok), results };
      });
      if (locked && locked.ok === false && locked.error) return locked;
      return locked;
    },
  });
}

function loadOperation(opPath, ctx) {
  const abs = path.resolve(opPath);
  const dir = operationsDir(ctx);
  if (!isWithin(abs, dir) || samePath(abs, dir)) throw Object.assign(new Error('--op 必须指向 quarantine/operations 下的操作目录'), { code: 'BAD_OPERATION' });
  const manifestPath = path.join(abs, 'manifest.json');
  const manifest = readJson(manifestPath, 'MANIFEST_INVALID');
  if (manifest.kind !== 'tree-quarantine-operation' || manifest.schemaVersion !== 1) throw Object.assign(new Error('操作 manifest 不受支持'), { code: 'MANIFEST_INVALID' });
  return { opDir: abs, manifestPath, manifest, manifestSha256: hashFile(manifestPath) };
}

function validateRestoreSource(ctx, manifest) {
  const roots = loadRoots(ctx.rootsConfig, ctx.env);
  return validateRestoreTarget(manifest.originalPath, roots, ctx);
}

async function restoreOne(ctx, op, who, approvalId) {
  const { opDir, manifestPath, manifest } = op;
  const destination = path.resolve(manifest.quarantinePath);
  if (!isWithin(destination, opDir)) return fail('MANIFEST_INVALID', 'quarantinePath 不在操作目录内');
  const source = path.resolve(manifest.originalPath);
  const sourceExists = fs.existsSync(source);
  const destExists = fs.existsSync(destination);
  if (sourceExists) {
    let st;
    try { st = assertRealFile(source); } catch (e) { return fail('UNSAFE_SOURCE', e.message); }
    if (st.bytes !== manifest.bytes || hashFile(source) !== manifest.sha256) return fail('RESTORE_CONFLICT', '原路径已有不同内容，拒绝覆盖');
    if (!destExists) {
      manifest.state = 'restored';
      manifest.restoredAt = new Date().toISOString();
      manifest.updatedAt = manifest.restoredAt;
      manifest.restoredBy = who;
      manifest.quarantineRetained = false;
      writeJsonAtomic(manifestPath, manifest, { overwrite: true });
      return { ok: true, candidateId: manifest.candidateId, state: 'restored', alreadyPresent: true, opDir };
    }
  } else if (!destExists) {
    return fail('RESTORE_MISSING', '原文件与隔离副本都不存在');
  }
  const checked = validateRestoreSource(ctx, manifest);
  if (!checked.ok) return checked;
  try {
    let st;
    try { st = assertRealFile(destination); } catch (e) { return fail('UNSAFE_QUARANTINE', e.message); }
    if (st.bytes !== manifest.bytes || hashFile(destination) !== manifest.sha256) return fail('QUARANTINE_CHANGED', '隔离副本 size/SHA-256 不匹配');
    if (!sourceExists) {
      copyVerified(destination, source, manifest);
      const restored = assertRealFile(source);
      if (restored.bytes !== manifest.bytes || hashFile(source) !== manifest.sha256) throw new Error('恢复文件最终校验失败');
    }
    const beforeCleanup = assertRealFile(source);
    if (beforeCleanup.bytes !== manifest.bytes || hashFile(source) !== manifest.sha256) return fail('RESTORE_CONFLICT', '原路径在恢复期间变化，隔离副本继续保留');
    // 首轮不删除隔离副本；即使后续清理失败，原路径与备份都已存在。
    manifest.state = 'restored';
    manifest.restoredAt = new Date().toISOString();
    manifest.updatedAt = manifest.restoredAt;
    manifest.restoredBy = who;
    manifest.restoreApprovalId = approvalId;
    manifest.quarantineRetained = true;
    writeJsonAtomic(manifestPath, manifest, { overwrite: true });
    appendLine(path.join(ctx.treeHomeDir, 'quarantine', 'operations.jsonl'), { at: manifest.restoredAt, event: 'restored', candidateId: manifest.candidateId, who, approvalId, opDir });
    return { ok: true, candidateId: manifest.candidateId, state: 'restored', opDir, originalPath: source };
  } catch (e) {
    if (fs.existsSync(source) && fs.existsSync(destination)) {
      try {
        const st = assertRealFile(source);
        if (st.bytes === manifest.bytes && hashFile(source) === manifest.sha256) {
          manifest.state = 'restored';
          manifest.restoredAt = new Date().toISOString();
          manifest.updatedAt = manifest.restoredAt;
          manifest.restoredBy = who;
          manifest.recovered = true;
          manifest.quarantineRetained = true;
          writeJsonAtomic(manifestPath, manifest, { overwrite: true });
          return { ok: true, candidateId: manifest.candidateId, state: 'restored', recovered: true, opDir, originalPath: source };
        }
      } catch { /* 进入失败分支 */ }
    }
    return fail(e.code || 'RESTORE_FAILED', e.message, '未覆盖原路径；核对 manifest 与副本后可重试');
  }
}

export async function restoreQuarantine(options = {}) {
  const ctx = contextDefaults(options);
  if (options.confirm !== true) return fail('CONFIRM_REQUIRED', 'restore 需要 --confirm true');
  const actor = resolveRegisteredActor({ name: options.who, home: ctx.env.AGENT_LINK_HOME || homeDir() });
  if (!actor.ok) return identityFailure(actor);
  let op;
  try { op = loadOperation(options.opPath, ctx); }
  catch (e) { return fail(e.code || 'OPERATION_INVALID', e.message); }
  if (op.manifest.state === 'restored') return { ok: true, alreadyRestored: true, candidateId: op.manifest.candidateId, state: 'restored', opDir: op.opDir };
  if (op.manifest.state === 'aborted') return fail('OPERATION_ABORTED', '该操作已标记 aborted，不能 restore', '源文件应仍在；核对 manifest 后重新 plan/apply');
  const args = { opPath: op.opDir, manifestSha256: op.manifestSha256, candidateId: op.manifest.candidateId, confirm: true };
  return gate({
    verb: 'tree.quarantine_restore',
    args,
    who: actor.name,
    approvalId: options.approvalId || null,
    note: options.note || null,
    home: ctx.treeHomeDir,
    effectHome: ctx.env.AGENT_LINK_HOME || homeDir(),
    exec: async () => {
      const locked = await withTreeWriteLock(ctx.treeHomeDir, async () => {
        const fresh = loadOperation(op.opDir, ctx);
        if (fresh.manifest.state === 'restored') return { ok: true, alreadyRestored: true, candidateId: fresh.manifest.candidateId, state: 'restored', opDir: fresh.opDir };
        return restoreOne(ctx, fresh, actor.name, options.approvalId);
      });
      if (locked && locked.ok === false && locked.error) return locked;
      return locked;
    },
  });
}
