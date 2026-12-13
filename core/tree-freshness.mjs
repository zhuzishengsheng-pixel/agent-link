// 读侧新鲜度：只读探测项目仓库的当前 HEAD，与树里记录的采集值对比。
//
// 原则（与 B4 一致）：允许落后，禁止装作最新；取不到就是 unknown，绝不按时间或文件名猜。
// 这个模块不写盘、不加缓存文件，只在进程内做 2 秒短缓存，避免一次项目列表给每个仓库都起 git 进程。
import { spawnSync } from 'node:child_process';

const GIT_TIMEOUT_MS = 1500;
const CACHE_TTL_MS = 2000;
const headCache = new Map();

/** 测试用：清掉进程内缓存，避免上一条用例的 HEAD 串到下一条。 */
export function resetFreshnessCache() {
  headCache.clear();
}

function readHead(repoPath, now) {
  const key = String(repoPath || '');
  if (!key) return { state: 'unknown', head: null, reason: 'no-repo-path' };
  const hit = headCache.get(key);
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.value;
  let value;
  try {
    const r = spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: key, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, windowsHide: true,
    });
    if (r.status === 0 && String(r.stdout || '').trim()) {
      value = { state: 'known', head: String(r.stdout).trim(), reason: null };
    } else {
      value = { state: 'unknown', head: null, reason: String(r.stderr || r.error || 'git rev-parse failed').trim().slice(0, 120) };
    }
  } catch (e) {
    value = { state: 'unknown', head: null, reason: String((e && e.message) || e).slice(0, 120) };
  }
  headCache.set(key, { at: now, value });
  return value;
}

/** 单个项目：recordedHead 是采集时写进树的，currentHead 是此刻现读的。 */
export function projectFreshness(project, { now = Date.now(), resolveHead = readHead } = {}) {
  const recordedHead = project && project.git && project.git.head ? String(project.git.head) : null;
  const repo = (project && (project.gitPath || (project.git && (project.git.repo || project.git.path)))) || null;
  if (!recordedHead) return { recordedHead: null, currentHead: null, state: 'unknown', reason: 'no-recorded-head', repo };
  if (!repo) return { recordedHead, currentHead: null, state: 'unknown', reason: 'no-repo-path', repo: null };
  const got = resolveHead(repo, now);
  if (!got || got.state !== 'known') {
    return { recordedHead, currentHead: null, state: 'unknown', reason: (got && got.reason) || 'head-unreadable', repo };
  }
  return {
    recordedHead, currentHead: got.head,
    state: got.head === recordedHead ? 'fresh' : 'stale',
    reason: null, repo,
  };
}

/**
 * 整棵树的新鲜度视图。stale 三态：
 *   true  = 至少一个项目「记录的 HEAD ≠ 当前 HEAD」
 *   false = 所有可判定的项目都一致
 *   null  = 一个都判定不出来（全 unknown），不猜
 */
export function treeFreshness(tree, { now = Date.now(), resolveHead = readHead } = {}) {
  const snapshotAt = tree && tree.generatedAt ? tree.generatedAt : null;
  const parsed = snapshotAt ? Date.parse(snapshotAt) : NaN;
  const snapshotAgeMs = Number.isNaN(parsed) ? null : Math.max(0, now - parsed);
  const nodes = (tree && Array.isArray(tree.nodes)) ? tree.nodes : [];
  const projects = nodes
    .filter((n) => n.type === 'project')
    .map((p) => ({ id: p.id, name: p.title, ...projectFreshness(p, { now, resolveHead }) }));
  const staleProjects = projects.filter((p) => p.state === 'stale').map((p) => p.id);
  const unknownProjects = projects.filter((p) => p.state === 'unknown').map((p) => p.id);
  const stale = staleProjects.length
    ? true
    : (projects.length > 0 && projects.length === unknownProjects.length ? null : false);
  return { snapshotAt, snapshotAgeMs, projects, staleProjects, unknownProjects, stale };
}
