// discover.mjs —— 项目自动发现：扫描工作目录，对比树中已有项目，找出未纳入的。
// L0 只读：只扫描和报告，不写树、不改文件。
// 注册动作通过 tree-store.mjs 的 addTaskEntry 完成（单独工具 link_discover_apply）。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

// 本模块已搬进子目录：HERE 仍表示仓库根（config/、wb-extension/ 都在根）
const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function homeDir() { return path.resolve(process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link')); }
function treeHome() { return path.resolve(process.env.AGENT_LINK_TREE_HOME || path.join(homeDir(), 'project-tree')); }

// 项目声明文件名
const MANIFEST_FILE = '.agent-link-project.json';

// 扫描时跳过的目录
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', '__pycache__', '.venv', 'venv',
  'dist', 'build', 'out', '.next', '.nuxt', 'target', 'bin', 'obj',
  '.idea', '.vscode', '.vs', '.workbuddy', '.qoder', '.qoder-cn',
  'tmp', 'temp', 'cache', 'log', 'logs', 'traces',
  // 运行时/系统目录
  'security', 'connectors', 'plugins', 'extensions', 'extension-registry',
  'native-runtimes', 'audit-log', 'file-tree-manifests', 'wbipc',
  'app', 'storage', 'cli-env', 'agent-cli-prompt-vars',
  'appearance-resources', 'connectors-marketplace-sources',
  'user-display', 'diagnostics', 'shell-snapshots', 'browser-runtime',
  'skills', 'mods-store', 'theme-tkbdx8', 'binaries',
  'Default', 'default',
]);

// 跳过匹配以下模式的目录名
const SKIP_PATTERNS = [
  /^theme-/,           // WB 主题缓存
  /^w4[a-z]-/,         // 临时测试目录
  /^quarantine-/,      // 隔离区
  /^Default$/i,        // 浏览器 profile
  /^\d{8}$/,           // 纯日期目录
  /^backup/,           // 备份目录
  /^_/,                // 下划线开头
];

// 判断一个目录是否"像项目"：有代码/文档/配置文件
function looksLikeProject(dirPath) {
  const signals = ['package.json', 'Cargo.toml', 'pyproject.toml', 'setup.py',
    'Makefile', 'CMakeLists.txt', 'go.mod', 'pom.xml', 'build.gradle',
    'README.md', 'README.txt', 'readme.md',
    '.agent-link-project.json',
    'index.html', 'index.mjs', 'index.js', 'main.py', 'main.go', 'main.rs',
    'tsconfig.json', 'jsconfig.json'];
  for (const s of signals) {
    if (fs.existsSync(path.join(dirPath, s))) return true;
  }
  // 有子目录且包含 .md/.mjs/.js/.html/.py 文件也算
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    const hasCode = entries.some(e => e.isFile() && /\.(mjs|js|ts|py|html|css|md|json)$/.test(e.name));
    const hasDir = entries.some(e => e.isDirectory() && !SKIP_DIRS.has(e.name));
    return hasCode && hasDir;
  } catch { return false; }
}

// 读取项目声明文件
function readManifest(dirPath) {
  const p = path.join(dirPath, MANIFEST_FILE);
  try {
    const raw = fs.readFileSync(p, 'utf8');
    const j = JSON.parse(raw);
    return { ok: true, manifest: j };
  } catch { return { ok: false, manifest: null }; }
}

// 从树中读取已有项目 ID 集合
function existingProjectIds() {
  try {
    const raw = fs.readFileSync(path.join(treeHome(), 'tree.json'), 'utf8');
    const tree = JSON.parse(raw);
    const ids = new Set();
    const titles = new Set();
    for (const n of Object.values(tree.nodes || {})) {
      if (n.type === 'project') {
        ids.add(n.id);
        if (n.title) titles.add(n.title.toLowerCase().replace(/[\s\-_（）()]/g, ''));
      }
    }
    return { ids, titles };
  } catch { return { ids: new Set(), titles: new Set() }; }
}

// 检查目录是否已在树中（按路径匹配或标题模糊匹配）
function isInTree(dirName, dirPath, existing) {
  const normalized = dirName.toLowerCase().replace(/[\s\-_（）()]/g, '');
  // 直接 ID 匹配
  if (existing.ids.has(`p:${dirName}`)) return true;
  // 标题模糊匹配
  if (existing.titles.has(normalized)) return true;
  // 部分匹配：目录名是某个项目 ID 的子串
  for (const id of existing.ids) {
    const idNorm = id.replace(/^p:/, '').toLowerCase().replace(/[\s\-_（）()]/g, '');
    if (idNorm.includes(normalized) || normalized.includes(idNorm)) return true;
  }
  return false;
}

/**
 * 扫描指定根目录，返回发现的项目列表。
 * @param {Object} opts
 * @param {string} opts.root - 要扫描的根目录
 * @param {number} opts.maxDepth - 最大递归深度（默认 2）
 * @param {boolean} opts.includePending - 是否包含已在树中的项目（默认 false）
 */
export function discoverProjects({ root, maxDepth = 2, includePending = false } = {}) {
  if (!root || !fs.existsSync(root)) {
    return { ok: false, error: { code: 'ROOT_NOT_FOUND', message: `目录不存在：${root}` } };
  }

  const existing = existingProjectIds();
  const discovered = [];
  const skipped = [];

  function scan(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }

    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (SKIP_DIRS.has(e.name)) continue;
      if (e.name.startsWith('.')) continue;
      if (SKIP_PATTERNS.some(p => p.test(e.name))) continue;

      const fullPath = path.join(dir, e.name);
      if (!looksLikeProject(fullPath)) {
        // 不像项目但可能是容器目录，继续递归
        scan(fullPath, depth + 1);
        continue;
      }

      const { ok, manifest } = readManifest(fullPath);
      const inTree = isInTree(e.name, fullPath, existing);

      if (inTree && !includePending) {
        skipped.push({ name: e.name, path: fullPath, reason: 'already_in_tree' });
        continue;
      }

      discovered.push({
        name: e.name,
        path: fullPath,
        hasManifest: ok,
        manifest: ok ? manifest : null,
        inTree,
        suggestedId: `p:${e.name.toLowerCase().replace(/[\s]+/g, '-')}`,
        suggestedTitle: (ok && manifest && manifest.title) || e.name,
        suggestedType: (ok && manifest && manifest.type) || 'project',
      });

      // 项目目录不再递归（项目内部结构由 file-events 管）
    }
  }

  scan(root, 0);

  return {
    ok: true,
    root,
    discovered,
    skipped: skipped.length,
    total: discovered.length,
    withManifest: discovered.filter(d => d.hasManifest).length,
    withoutManifest: discovered.filter(d => !d.hasManifest).length,
    alreadyInTree: discovered.filter(d => d.inTree).length,
    newProjects: discovered.filter(d => !d.inTree).length,
  };
}

/**
 * 对所有声明了 contentRoots 的 harness 执行自动发现。
 * 同时扫描 CC_work 共享目录。
 */
export function discoverAll() {
  const results = [];

  // 1. 扫描 harness manifest 声明的 contentRoots
  const harnessDirs = path.join(HERE, 'config', 'harnesses');
  let manifestFiles = [];
  try { manifestFiles = fs.readdirSync(harnessDirs).filter(f => f.endsWith('.json')); } catch { /* */ }

  const scannedPaths = new Set();

  for (const f of manifestFiles) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(harnessDirs, f), 'utf8'));
      const roots = (raw.metadata && raw.metadata.contentRoots) || [];
      for (const r of roots) {
        if (r.path && !scannedPaths.has(r.path)) {
          scannedPaths.add(r.path);
          const result = discoverProjects({ root: r.path });
          if (result.ok) results.push({ source: `harness:${raw.id}`, rootId: r.id, ...result });
        }
      }
    } catch { /* skip bad manifest */ }
  }

  // 2. 扫描 CC_work 共享工作目录
  const ccWork = path.resolve(HERE, '..');
  if (fs.existsSync(ccWork) && !scannedPaths.has(ccWork)) {
    scannedPaths.add(ccWork);
    const result = discoverProjects({ root: ccWork });
    if (result.ok) results.push({ source: 'cc_work', rootId: 'shared', ...result });
  }

  const totalNew = results.reduce((s, r) => s + r.newProjects, 0);
  const totalDiscovered = results.reduce((s, r) => s + r.total, 0);

  return {
    ok: true,
    sources: results.length,
    totalDiscovered,
    totalNew,
    results,
    hint: totalNew > 0
      ? `发现 ${totalNew} 个未纳入树的项目。用 link_discover_apply 注册。`
      : '所有已发现项目均已在树中。',
  };
}
