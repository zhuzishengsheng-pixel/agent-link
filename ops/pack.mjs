#!/usr/bin/env node
// pack.mjs —— 生成可分发的整合包（zip），零外部依赖。
//
// 原则：
//   · 只打「代码 + 文档 + 配置 + 启动脚本」，不打运行态、不打 node_modules、不打 .git；
//   · 打包前检查工作树是否干净（脏树打的包不可追溯）；
//   · 包内附 MANIFEST.txt（版本、commit、文件数、生成时间）——对应"五件齐全"里的证据。
//
//   node pack.mjs              生成 dist/agent-link-<version>-<shortsha>.zip
//   node pack.mjs --list       只列出会打进去的文件
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

// 本模块在 ops/ 下：打包根是仓库根
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');

// 打进去的顶层条目：目录白名单 + 自动收所有顶层脚本（避免手工清单漏文件，实测漏过 bridge-health.mjs）
// test/ 也带上：README 写了 npm test，包里没有测试目录就对不上；且拿到包的人能自己验。
const INCLUDE_DIRS = ['adapters', 'tools', 'config', 'panel', 'docs', 'test', 'core', 'protocol', 'identity', 'tree', 'delivery', 'ops', 'interface'];
const INCLUDE_FILES = ['package.json', 'README.md', 'LICENSE'];
// 不打进包：打包器自身、测试、一次性脚本
const NOT_PACKED = new Set(['pack.mjs']);

// 任何层级都排除
const EXCLUDE_RE = /(^|[\\/])(node_modules|\.git|dist|__pycache__|\.venv|venv|tmp|temp|cache)([\\/]|$)/i;
const EXCLUDE_FILE_RE = /(^|[\\/])(STATE-MANIFEST\.json)$|\.log$|\.pid$|audit\.jsonl$|events\.jsonl$|batches\.jsonl$/i;

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    const rel = path.relative(ROOT, p).replace(/\\/g, '/');
    if (EXCLUDE_RE.test(rel)) continue;
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile()) {
      if (EXCLUDE_FILE_RE.test(rel)) continue;
      out.push(rel);
    }
  }
  return out;
}

function collect() {
  const files = [];
  // 1) 根目录所有 .mjs / .cjs / .js（自动全收，避免漏）
  for (const e of fs.readdirSync(ROOT, { withFileTypes: true })) {
    if (!e.isFile()) continue;
    if (!/\.(mjs|cjs|js)$/i.test(e.name)) continue;
    if (NOT_PACKED.has(e.name)) continue;
    if (EXCLUDE_FILE_RE.test(e.name)) continue;
    files.push(e.name);
  }
  // 2) 指定目录递归
  for (const dir of INCLUDE_DIRS) {
    const abs = path.join(ROOT, dir);
    if (fs.existsSync(abs)) walk(abs, files);
  }
  // 3) 指定单文件
  for (const f of INCLUDE_FILES) {
    if (fs.existsSync(path.join(ROOT, f))) files.push(f);
  }
  return [...new Set(files)].sort();
}

function sh(cmd, args, opts = {}) {
  try { return execFileSync(cmd, args, { encoding: 'utf8', cwd: ROOT, ...opts }).trim(); }
  catch { return null; }
}

const listOnly = process.argv.includes('--list');
const files = collect();
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const sha = sh('git', ['rev-parse', '--short', 'HEAD']) || 'no-git';
const dirty = (sh('git', ['status', '--porcelain']) || '') !== '';

if (listOnly) {
  console.log(`共 ${files.length} 个文件：`);
  for (const f of files) console.log('  ' + f);
  process.exit(0);
}

// 组装 MANIFEST
const manifest = [
  `Agent Link 整合包`,
  `version: ${pkg.version}`,
  `commit: ${sha}${dirty ? ' (工作树有未提交改动)' : ''}`,
  `files: ${files.length}`,
  `builtAt: ${new Date().toISOString()}`,
  `node: ${(pkg.engines && pkg.engines.node) || '>=20'}`,
  `deps: 无（全部使用 Node 内置模块）`,
  '',
  '部署：node install.mjs（或 npm run setup）—— 检查环境、起服务、健康检查、打开面板，逐步打勾',
  '体检：node ops/doctor.mjs —— 哪项没起来、日志在哪、怎么修',
  '接入：MCP 配置 node mcp-server.mjs，env AGENT_LINK_INSTANCE_NAME=<实例名>；node identity/clients.mjs 查本机客户端与接入状态',
  '测试：npm test（串行）。当前尚未全绿，未过项与原因见 README 的「状态」',
  '',
  '包内不含运行态数据（registry/mailbox/project-tree 在 ~/.agent-link，首次启动自动创建）。',
].join('\n');

// 复制到 dist/staging
fs.rmSync(DIST, { recursive: true, force: true });
const staging = path.join(DIST, `agent-link-${pkg.version}`);
fs.mkdirSync(staging, { recursive: true });
for (const rel of files) {
  const src = path.join(ROOT, rel);
  const dst = path.join(staging, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}
fs.writeFileSync(path.join(staging, 'MANIFEST.txt'), manifest + '\n');

// 压缩（Windows 用 Compress-Archive，其它平台用 zip）
const zipName = `agent-link-${pkg.version}-${sha}${dirty ? '-dirty' : ''}.zip`;
const zipPath = path.join(DIST, zipName);
let zipped = false;
if (process.platform === 'win32') {
  const r = sh('powershell', ['-NoProfile', '-Command',
    `Compress-Archive -Path '${staging}' -DestinationPath '${zipPath}' -Force`]);
  zipped = fs.existsSync(zipPath);
  if (!zipped) console.error('Compress-Archive 失败：', r);
} else {
  const r = sh('zip', ['-r', '-q', zipPath, path.basename(staging)], { cwd: DIST });
  zipped = fs.existsSync(zipPath);
  if (!zipped) console.error('zip 失败：', r);
}

console.log(`文件数: ${files.length}`);
console.log(`staging: ${staging}`);
if (zipped) {
  const size = fs.statSync(zipPath).size;
  console.log(`zip: ${zipPath} (${(size / 1024).toFixed(1)} KB)`);
} else {
  console.log('zip 未生成（可用 staging 目录直接分发）');
}
if (dirty) console.log('注意：工作树有未提交改动，包内 commit 不代表精确内容。');
