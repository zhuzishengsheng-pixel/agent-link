#!/usr/bin/env node
// 发布快照导出：从本仓的「已跟踪文件」生成一份干净副本，专门用于上传（GitHub）。
//
// 为什么用 git ls-files 而不是 cp -r：未跟踪的本机配置（agent-roots.json / adapters.json /
// harnesses/workbuddy.json / mesh-watches.json）、运行态（run/、*.log）、证据目录天然不在列表里。
//
// 每次都跑这个脚本，而不是手工清理一次——否则两周后本机值又会进仓。
//
// 用法：
//   node tools/export-public.mjs --to <空目录> [--force]
// 输出：JSON 摘要（复制/排除/敏感扫描），并对「必须为零」的项给 blockers。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function argOf(argv, name) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
}

const argv = process.argv.slice(2);
const to = argOf(argv, 'to');
const force = argv.includes('--force');

if (!to) {
  console.error(JSON.stringify({ ok: false, error: '用法：node tools/export-public.mjs --to <空目录> [--force]' }, null, 2));
  process.exit(2);
}
const dest = path.resolve(to);
if (dest === REPO_ROOT || dest.startsWith(`${REPO_ROOT}${path.sep}`)) {
  console.error(JSON.stringify({ ok: false, error: '目标不能是本仓或其子目录', dest }, null, 2));
  process.exit(2);
}
if (fs.existsSync(dest)) {
  const entries = fs.readdirSync(dest).filter((n) => n !== '.git');
  if (entries.length && !force) {
    console.error(JSON.stringify({ ok: false, error: '目标目录非空；确认后加 --force（只会覆盖同名文件，不删其它）', dest }, null, 2));
    process.exit(2);
  }
}

// 防御性排除：即使将来被误跟踪，也不进发布快照。
const EXCLUDE = [
  /(^|\/)node_modules\//, /^dist\//, /^evidence\//, /^\.snapshots\//,
  /^bin\/.*\.exe$/i, /\.exe$/i, /\.log$/i,
  /^run\//, /^config\/agent-roots\.json$/, /^config\/adapters\.json$/,
  /^config\/mesh-watches\.json$/, /^config\/harnesses\/workbuddy\.json$/,
];

function gitList() {
  const r = spawnSync('git', ['-C', REPO_ROOT, 'ls-files', '-z'], { encoding: 'utf8', timeout: 20000, windowsHide: true });
  if (r.status !== 0) throw new Error(String(r.stderr || 'git ls-files failed').slice(0, 200));
  return String(r.stdout || '').split('\u0000').filter(Boolean);
}

const files = gitList();
const copied = [];
const excluded = [];

for (const rel of files) {
  if (EXCLUDE.some((re) => re.test(rel))) { excluded.push(rel); continue; }
  const src = path.join(REPO_ROOT, rel);
  let stat;
  try { stat = fs.statSync(src); } catch { excluded.push(rel); continue; }
  if (!stat.isFile()) { excluded.push(rel); continue; }
  const dst = path.join(dest, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  copied.push({ path: rel, bytes: stat.size });
}

// 敏感扫描：blockers 必须为零（家目录/个人项目名），warnings 计数供判断。
const TEXT_EXT = /\.(mjs|cjs|js|json|md|cmd|vbs|ps1|yml|yaml|example|txt)$/i;
const BLOCKERS = [/C:[\\/]Users[\\/]18677/i, /自走棋项目文件/];
const WARNINGS = [
  { id: 'drive-path', re: /\b[A-Z]:[\\/][A-Za-z0-9_\-.\u4e00-\u9fa5]/ },
  { id: 'instance-name', re: /\b(win-sec|win-main|workbuddy|linux)\b/i },
];
const blockers = [];
const warnings = {};

for (const f of copied) {
  // 扫描器自身持有检测用的正则源码，不参与扫描（否则永远命中自己）。
  if (f.path === 'tools/export-public.mjs') continue;
  if (!TEXT_EXT.test(f.path)) continue;
  let text;
  try { text = fs.readFileSync(path.join(dest, f.path), 'utf8'); } catch { continue; }
  for (const re of BLOCKERS) {
    if (re.test(text)) blockers.push({ path: f.path, pattern: String(re) });
  }
  for (const w of WARNINGS) {
    const n = (text.match(new RegExp(w.re.source, 'gi')) || []).length;
    if (n) {
      if (!warnings[w.id]) warnings[w.id] = { count: 0, files: [] };
      warnings[w.id].count += n;
      warnings[w.id].files.push(f.path);
    }
  }
}

const bytes = copied.reduce((n, f) => n + f.bytes, 0);
console.log(JSON.stringify({
  ok: blockers.length === 0,
  dest,
  files: copied.length,
  bytes,
  excluded: excluded.length,
  excludedSample: excluded.slice(0, 10),
  blockers,
  warnings: Object.fromEntries(Object.entries(warnings).map(([k, v]) => [k, { count: v.count, files: v.files.length, sample: v.files.slice(0, 8) }])),
  next: blockers.length
    ? 'blockers 不为零：先清这些文件，再导出'
    : '可进入发布仓：初始化 Git（public/private 由你定）→ 补 LICENSE/README/CONTRIBUTING/SECURITY',
}, null, 2));

process.exit(blockers.length === 0 ? 0 : 1);
