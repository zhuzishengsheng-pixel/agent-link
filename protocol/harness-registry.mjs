// harness-registry.mjs —— 从 config/harnesses/*.json 加载并校验 manifest。
// 只做声明层：不探测端口、不启动进程、不写盘。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeManifest, matchHarness, capabilityMatrix, selectTransport, MANIFEST_ROLES } from '#protocol/harness-contract.mjs';

// 仓库根：本模块在 protocol/ 下，往上一层才是根（config/ 等在根）
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HARNESS_MANIFESTS_DIR = path.join(REPO_ROOT, 'config', 'harnesses');

export function loadHarnessManifests({ dir = HARNESS_MANIFESTS_DIR } = {}) {
  const errors = [];
  const manifests = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort(); }
  catch (e) { return { ok: false, dir, manifests: [], errors: [{ path: dir, code: 'DIR_UNREADABLE', message: String((e && e.message) || e).slice(0, 200) }] }; }
  const seen = new Map();
  for (const file of files) {
    const p = path.join(dir, file);
    let raw;
    try { raw = JSON.parse(fs.readFileSync(p, 'utf8')); }
    catch (e) { errors.push({ path: p, code: 'JSON_PARSE', message: String((e && e.message) || e).slice(0, 200) }); continue; }
    const n = normalizeManifest(raw);
    if (!n.ok) { errors.push({ path: p, code: 'INVALID_MANIFEST', id: raw && raw.id || null, errors: n.errors }); continue; }
    if (seen.has(n.manifest.id)) { errors.push({ path: p, code: 'DUPLICATE_HARNESS_ID', message: `重复的 harness id：${n.manifest.id}（已在 ${seen.get(n.manifest.id)}）` }); continue; }
    seen.set(n.manifest.id, p);
    manifests.push({ ...n.manifest, file: p });
  }
  manifests.sort((a, b) => a.id.localeCompare(b.id));
  return { ok: errors.length === 0, dir, manifests, errors };
}

export function manifestForInstance({ manifests, instance, fallbackId = 'generic-pull' } = {}) {
  const r = matchHarness(manifests, instance);
  if (r.ok) return r;
  const generic = (manifests || []).find((m) => m.id === fallbackId) || null;
  if (generic) return { ok: true, manifest: generic, score: 0, matchedBy: ['fallback'], ambiguous: false, fallback: true, candidates: [] };
  return r;
}

/**
 * 某实例的 manifest 默认角色（只读声明层，不探测）。
 * 匹配不到 harness 时回落 generic-pull；它通常没有 role → null。
 */
export function manifestRoleForInstance(instance = {}, { manifests, fallbackId = 'generic-pull' } = {}) {
  const list = manifests || loadHarnessManifests().manifests;
  const r = manifestForInstance({ manifests: list, instance, fallbackId });
  const role = r.ok && r.manifest ? r.manifest.role : null;
  return MANIFEST_ROLES.includes(role) ? role : null;
}

/**
 * 观察路由（只读）：observe 能力由边缘适配器在 sessions/wb-db 完成，router 不做通用观察分发。
 * 这里只解析「谁负责观察」，供会话面标注来源；无 observe 声明时如实返回 none，不猜。
 */
export function observeRoute({ manifests, instance } = {}) {
  const r = manifestForInstance({ manifests, instance });
  if (!r.ok || !r.manifest) return { ok: false, mode: 'none', code: 'NO_MANIFEST' };
  const t = selectTransport(r.manifest, { require: ['observe'] });
  if (!t.ok) return { ok: false, mode: 'none', code: 'NO_OBSERVE_TRANSPORT', manifestId: r.manifest.id };
  return {
    ok: true,
    mode: 'adapter',
    surface: 'sessions/wb-db',
    manifestId: r.manifest.id,
    transportId: t.transport.id,
    type: t.transport.type,
    adapter: (t.transport.metadata && t.transport.metadata.adapter) || null,
  };
}

export function harnessMatrix({ manifests } = {}) {
  const list = manifests || loadHarnessManifests().manifests;
  return capabilityMatrix(list);
}

export function harnessStatus({ dir = HARNESS_MANIFESTS_DIR } = {}) {
  const loaded = loadHarnessManifests({ dir });
  const matrix = capabilityMatrix(loaded.manifests);
  return {
    ok: loaded.ok && matrix.ok,
    dir: loaded.dir,
    count: loaded.manifests.length,
    manifests: loaded.manifests,
    errors: [...loaded.errors, ...matrix.errors],
    matrix: matrix.rows,
  };
}

export default { REPO_ROOT, HARNESS_MANIFESTS_DIR, loadHarnessManifests, manifestForInstance, manifestRoleForInstance, observeRoute, harnessMatrix, harnessStatus };