#!/usr/bin/env node
// archive-move —— 归档唯一入口：先把这次移动登记进总账，再移动。
//
// 为什么要这条命令：手工 mv 之后没人知道东西去哪了（Agent 不长记性）。
// 这里把顺序钉死：
//   1) 扫描来源，生成哈希清单 manifest.json
//   2) 先往 archive/index.jsonl 追加一条 status=pending（含 from/to/原因/清单哈希/文件数/字节）
//   3) rename 移动（同盘原子）
//   4) 成功再追加 status=moved；失败追加 status=failed 并退出非零
// 任何中断都会在总账里留下 pending/failed 记录，不会出现「移了不知道去哪」。
//
// 用法：
//   node tools/archive-move.mjs --from <目录> --to <目录> --reason "<为什么归档>" [--by <名字>] [--dry-run]
// 约定：
//   --to 必须不存在（避免把两堆东西混在一起）；跨盘无法 rename 时直接失败，不复制不删除。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const HOME = process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link');
const INDEX_PATH = process.env.AGENT_LINK_ARCHIVE_INDEX || path.join(HOME, 'archive', 'index.jsonl');

function argOf(argv, name) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[i + 1] : null;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// 逐文件算哈希；不跟随目录符号链接之外的任何特殊文件（遇到就报错，不静默跳过）。
function scanTree(root) {
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) { walk(abs); continue; }
      if (!e.isFile()) throw new Error(`不支持的条目类型：${abs}`);
      const buf = fs.readFileSync(abs);
      files.push({ path: path.relative(root, abs).replace(/\\/g, '/'), bytes: buf.length, sha256: sha256(buf) });
    }
  };
  walk(root);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, counts: { files: files.length, bytes: files.reduce((n, f) => n + f.bytes, 0) } };
}

function appendIndex(rec) {
  fs.mkdirSync(path.dirname(INDEX_PATH), { recursive: true });
  fs.appendFileSync(INDEX_PATH, `${JSON.stringify(rec)}\n`, 'utf8');
}

function fail(message, detail = null) {
  console.error(JSON.stringify({ ok: false, error: message, detail }, null, 2));
  process.exit(1);
}

const argv = process.argv.slice(2);
const from = argOf(argv, 'from');
const to = argOf(argv, 'to');
const reason = argOf(argv, 'reason');
const by = argOf(argv, 'by') || process.env.AGENT_LINK_INSTANCE_NAME || 'unknown';
const dryRun = argv.includes('--dry-run');

if (!from || !to || !reason) fail('用法：node tools/archive-move.mjs --from <目录> --to <目录> --reason "<原因>" [--by <名字>] [--dry-run]');

const fromAbs = path.resolve(from);
const toAbs = path.resolve(to);

if (!fs.existsSync(fromAbs)) fail('来源不存在', { from: fromAbs });
if (!fs.statSync(fromAbs).isDirectory()) fail('来源不是目录', { from: fromAbs });
if (fs.existsSync(toAbs)) fail('目标已存在，拒绝合并（先人工确认那堆是什么）', { to: toAbs });
if (toAbs.startsWith(`${fromAbs}${path.sep}`) || fromAbs.startsWith(`${toAbs}${path.sep}`)) {
  fail('来源与目标互相嵌套', { from: fromAbs, to: toAbs });
}

let scan;
try { scan = scanTree(fromAbs); }
catch (e) { fail('扫描来源失败', String((e && e.message) || e)); }

const manifest = {
  kind: 'evidence-archive-manifest',
  createdAt: new Date().toISOString(),
  reason,
  counts: scan.counts,
  files: scan.files,
};
const manifestBuf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
const manifestSha = sha256(manifestBuf);
const manifestAbs = path.join(toAbs, 'manifest.json');
const id = `am-${new Date().toISOString().replace(/[:.]/g, '')}-${crypto.randomBytes(3).toString('hex')}`;

if (dryRun) {
  console.log(JSON.stringify({
    ok: true, dryRun: true, id, from: fromAbs, to: toAbs, reason,
    counts: scan.counts, manifestSha256: manifestSha, index: INDEX_PATH,
    would: ['写 manifest.json', '追加 index pending', 'rename 目录', '追加 index moved'],
  }, null, 2));
  process.exit(0);
}

// 1) 清单先写到来源里，随目录一起搬走
fs.writeFileSync(path.join(fromAbs, 'manifest.json'), manifestBuf);

// 2) 先登记，再移动：中断也能查到「本来要移到哪」
const pending = {
  v: 1, id, at: new Date().toISOString(), by, op: 'archive-move',
  from: fromAbs, to: toAbs, reason,
  manifest: { path: manifestAbs, sha256: manifestSha },
  files: scan.counts.files, bytes: scan.counts.bytes, status: 'pending',
};
appendIndex(pending);

// 3) 移动（同盘 rename，原子；跨盘会抛 EXDEV）
try {
  fs.renameSync(fromAbs, toAbs);
} catch (e) {
  appendIndex({ v: 1, id, at: new Date().toISOString(), by, op: 'archive-move', status: 'failed', to: toAbs, error: String((e && e.message) || e).slice(0, 200) });
  fail(`移动失败（总账已记 failed，来源未动）：${String((e && e.message) || e)}`, { from: fromAbs, to: toAbs, index: INDEX_PATH });
}

// 4) 成功留痕
appendIndex({ v: 1, id, at: new Date().toISOString(), by, op: 'archive-move', status: 'moved', to: toAbs, manifestSha256: manifestSha });

console.log(JSON.stringify({
  ok: true, id, from: fromAbs, to: toAbs, files: scan.counts.files, bytes: scan.counts.bytes,
  manifest: manifestAbs, manifestSha256: manifestSha, index: INDEX_PATH,
}, null, 2));
