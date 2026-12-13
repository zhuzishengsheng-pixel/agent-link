#!/usr/bin/env node
// material-inventory.mjs —— 素材/产物项目台账（降级项目的"有数"基础）
//
// 背景：CC_work 里有一批不是代码仓、但有实际资产价值的目录（视频素材、动效工程、
// 音频交付物、归档技能）。它们不适合要求 git HEAD，但必须能回答三个问题：
//   1. 素材在哪、有多大、有多少文件
//   2. 它被谁用过（引用追踪）
//   3. 哪些可能已经用不上（孤儿候选）
//
// 判定是**启发式**，不是绝对结论：引用检测靠文本匹配，未命中不等于一定没用
// （可能被二进制/外部引用）。所以输出 verdict 时明确标注依据，供人或 Agent 复核。
//
//   node material-inventory.mjs              生成并打印报告
//   node material-inventory.mjs --json       机器可读
//   node material-inventory.mjs --print-rules 打印当前生效的判据；规则文件不存在时顺手导出一份
//
// 产物：~/.agent-link/material-inventory.json（供面板/Agent 查询）
// 判据：~/.agent-link/material-rules.json 覆盖内置默认值的任意字段（没有该文件就用内置的）
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HOME = path.resolve(process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link'));
const TREE = path.join(HOME, 'project-tree', 'tree.json');
const OUT = path.join(HOME, 'material-inventory.json');
const RULES_PATH = path.join(HOME, 'material-rules.json');
// 工作区根（全部素材的公共父目录）。声明处不写本机路径：main 里从树里的素材路径推导，
// 或由 CCWORK_ROOT 显式指定。此前默认值写死了 'D:/…/CC_work'，换台机器就会扫错地方。
let CCWORK = process.env.CCWORK_ROOT || null;

const C = { reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m', green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', cyan: '\x1b[36m' };
const say = (s = '') => process.stdout.write(s + '\n');

const SKIP_DIR = new Set(['node_modules', '.git', 'dist', 'build', '__pycache__', '.venv', 'venv', 'tmp', 'cache', 'Coverage', 'tool-results']);
// 会话缓存/归档不算「真实引用」：
//   · tool-results/call_*.txt 是工具结果回显
//   · instances/<名>/home/ 是会话归档（project.json、会话记录），不是规划文档
// 实测：不排除时引用数虚高 10 倍以上，且扫描量翻倍。
const SKIP_PATH_RE = /[\\/](tool-results|home[\\/]projects)[\\/]|[\\/]instances[\\/][^\\/]+[\\/]home[\\/]/i;
// 引用素材的几乎都是文档/配置，不是代码。只扫文档类能把遍历量降到 1/3 且不丢关键引用。
const TEXT_EXT = new Set(['.md', '.json', '.txt', '.yml', '.yaml', '.toml', '.csv']);
// 目录深度上限：素材引用不会出现在很深的嵌套里
const MAX_DEPTH = 7;

// ---------- 判据默认值 ----------
// 判据会随实践调整，所以不写死在这里生效：~/.agent-link/material-rules.json 可覆盖任意字段，
// `node material-inventory.mjs --print-rules` 能导出一份现成的来改。
// 判定函数（tokenize / isRawLike / judgeDelivery）都是纯函数，把 cfg 当参数传，不读全局——这样能单测。
const DELIVERY_DEFAULTS = Object.freeze({
  version: 'd1-20261211',
  // 成品/导出目录（相对工作区根，支持 * 通配一段）
  outputDirs: ['export', 'exports', 'deliveries', 'output', 'renders', 'mg/*/final', 'mg/*/output'],
  // 中间/原始素材目录关键词：命中则"有成品时可清理"的权重更高
  rawDirHints: ['clips', 'frames', 'raw', 'source', 'original', 'capture', '录屏', '原始', '中间'],
  // 匹配用词的最小长度（太短的词会误命中，如 "v1"）
  minTokenLength: 3,
  // 每个素材最多列出多少个关联成品
  maxOutputs: 6,
  // 成品与素材的时间关系阈值（天）：成品晚于素材这么多天，才算"素材先于产物"
  deliveredAfterDays: 1,
});

// 读外部规则。文件不存在或不是对象 → 用内置默认，不报错（首次本来就没有）。
// 只认默认值里已有的键、且类型一致才覆盖：拼错的键、把数组写成字符串，都不悄悄生效。
// 数组字段整体替换而不是拼接——判据里的"列表"是有整体语义的。
export function loadDeliveryConfig(rulesPath = RULES_PATH) {
  try {
    const raw = JSON.parse(fs.readFileSync(rulesPath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('规则文件必须是一个 JSON 对象');
    const cfg = { ...DELIVERY_DEFAULTS };
    for (const [k, v] of Object.entries(raw)) {
      if (!Object.prototype.hasOwnProperty.call(DELIVERY_DEFAULTS, k)) continue;
      const d = DELIVERY_DEFAULTS[k];
      if (Array.isArray(d) ? Array.isArray(v) : typeof v === typeof d) cfg[k] = v;
    }
    return { ...cfg, source: rulesPath };
  } catch {
    return { ...DELIVERY_DEFAULTS, source: 'built-in' };
  }
}

// 从素材路径推导工作区根 = 公共父目录。根推错会把扫描范围放大到整块盘，所以带两道闸：
//   · 不能是盘符根（素材分散在不同顶层目录时公共父就是盘符根，此时不该扫）
//   · 根下顶层目录数不超过 maxTopDirs
// 过不了闸就拒绝，由调用方用 CCWORK_ROOT 显式指定——宁可不做，不猜。
export function deriveWorkspaceRoot(materialPaths, { minDepth = 1, maxTopDirs = 150, fsImpl = fs } = {}) {
  const paths = (materialPaths || []).filter(Boolean);
  if (!paths.length) return { ok: false, error: '没有素材路径', next: '用 CCWORK_ROOT=<工作区根> 显式指定' };
  const segsOf = (p) => {
    const root = path.parse(p).root;
    return [root, ...String(p).slice(root.length).split(path.sep).filter(Boolean)];
  };
  const first = segsOf(path.resolve(paths[0]));
  const all = paths.map((p) => segsOf(path.resolve(p)));
  let i = 1; // 第 0 段是盘符根，必然相同
  while (i < first.length && all.every((s) => s.length > i && s[i].toLowerCase() === first[i].toLowerCase())) i += 1;
  const root = path.join(...first.slice(0, i));
  const depth = i - 1;
  if (depth < minDepth) return { ok: false, error: `公共父目录是盘符根 ${root}（素材分散在不同顶层目录）`, next: '用 CCWORK_ROOT=<工作区根> 显式指定' };
  let topDirs = 0;
  try { topDirs = fsImpl.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).length; } catch { /* 读不到目录数也放行，后面扫描时会自然暴露 */ }
  if (topDirs > maxTopDirs) return { ok: false, error: `${root} 下有 ${topDirs} 个顶层目录，超过上限 ${maxTopDirs}`, next: '这个根可能推得太宽；用 CCWORK_ROOT=<更精确的根> 显式指定' };
  return { ok: true, root, depth, topDirs };
}
const BIG = 20 * 1024 * 1024; // 20MB 以上单独列
const MAX_READ = 400 * 1024;  // 引用扫描只读 400KB 以内文本

function human(n) {
  if (n == null) return '?';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(i ? 1 : 0)}${u[i]}`;
}

// 缓存/临时类识别：命中则"可安全清理"的置信度最高（不是创作资产）
const CACHE_PATH_RE = /[\\/](Cache|Cache_Data|Code Cache|GPUCache|ShaderCache|blob_storage|Service Worker|IndexedDB|Local Storage)[\\/]/i;
const CACHE_EXT = new Set(['.pma', '.old', '.binarypb', '.tmp', '.lock', '.log']);

// 扫描一个目录：文件数、总字节、最大文件、时间范围
function scanDir(root, budgetMs = 30000) {
  const t0 = Date.now();
  const out = { files: 0, bytes: 0, cacheFiles: 0, cacheBytes: 0, largest: [], newest: null, oldest: null, byExt: {} };
  const stack = [root];
  while (stack.length) {
    if (Date.now() - t0 > budgetMs) { out.truncated = true; break; }
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIR.has(e.name) || e.name.startsWith('.')) continue;
        stack.push(p);
      } else if (e.isFile()) {
        let st;
        try { st = fs.statSync(p); } catch { continue; }
        const ext = path.extname(e.name).toLowerCase() || '(无)';
        const isCache = CACHE_PATH_RE.test(p) || CACHE_EXT.has(ext);
        out.files += 1;
        out.bytes += st.size;
        if (isCache) { out.cacheFiles += 1; out.cacheBytes += st.size; }
        else {
          out.byExt[ext] = (out.byExt[ext] || 0) + 1;
          if (st.size >= BIG) out.largest.push({ path: path.relative(root, p), bytes: st.size });
        }
        const m = st.mtime.toISOString();
        if (!out.newest || m > out.newest) out.newest = m;
        if (!out.oldest || m < out.oldest) out.oldest = m;
      }
    }
  }
  out.largest.sort((a, b) => b.bytes - a.bytes);
  out.largest = out.largest.slice(0, 10);
  out.ms = Date.now() - t0;
  return out;
}

// ---------- 引用索引（增量，靠 mtime 保实时）----------
// 实时性口径：**每次运行都遍历目录做 stat，size/mtime 任一变化就重读该文件**。
// 所以缓存不会让结果过期——只要文件变了，下次跑就是新的。缓存只省"重读内容"。
// 索引存倒排结果（文件 → 命中的素材 id），不存正文，内存和磁盘都小。
const CACHE_PATH = path.join(HOME, 'material-index-cache.json');
const CACHE_VERSION = 5;

// 缓存有效性有两半：文件的 size/mtime（每个文件各自判）+ 匹配词指纹（整份判）。
// 后者不能省：命中结果不只取决于文件内容，还取决于"拿哪些词去匹配"。新增素材、素材改名、
// 调了匹配规则——文件一个没变，但旧命中全错了。指纹不符就整份作废重算。
function loadIndexCache(fingerprint) {
  try {
    const j = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8'));
    if (j && j.version === CACHE_VERSION && j.fingerprint === fingerprint && j.files && typeof j.files === 'object') return j;
  } catch { /* 无缓存、坏缓存、或匹配词变了：全量扫 */ }
  return { version: CACHE_VERSION, fingerprint, files: {} };
}

function saveIndexCache(files, fingerprint) {
  try {
    fs.writeFileSync(CACHE_PATH, JSON.stringify({ version: CACHE_VERSION, fingerprint, at: new Date().toISOString(), files }) + '\n');
  } catch { /* 写失败不影响本次结果 */ }
}

// needle = 素材的匹配词（目录名 + 相对路径），用于判定某文件是否引用了某素材
// 引用索引用的匹配词：素材目录名 + 相对工作区根的路径。词长阈值与交付判定共用 cfg.minTokenLength——
// 两处语义相同（"太短的词不拿来匹配"），共用一个值，调规则时才会同时改到、也才会改变缓存指纹。
function needlesOf(m, ccwork, minTokenLength) {
  const out = [path.basename(m.path)];
  if (ccwork) {
    const rel = path.relative(ccwork, m.path).replace(/\\/g, '/');
    if (rel && rel !== '.' && !rel.startsWith('..')) out.push(rel);
  }
  return out.filter((n) => n && n.length >= minTokenLength);
}

// 增量建索引：返回 { byMaterial: Map<materialId, string[]>, stats }
function buildTextIndex(materials, roots, { ccwork = null, cfg = DELIVERY_DEFAULTS, budgetMs = 180000 } = {}) {
  const t0 = Date.now();
  const needles = new Map(); // materialId -> needles
  for (const m of materials) needles.set(m.id, needlesOf(m, ccwork, cfg.minTokenLength));
  // 指纹 = 全部匹配词排序后拼接：只看"拿哪些词去匹配"，与素材 id、顺序无关。
  const fingerprint = [...new Set([...needles.values()].flat())].sort().join('\n');
  const cache = loadIndexCache(fingerprint);

  // 合并成一个正则做预筛：绝大多数文件与任何素材名都无关，一次正则就能跳过，
  // 避免「每文件 × 素材数 × needles」的字符串搜索（实测这一步占 180s 里的绝大部分）。
  const allNeedles = [...new Set([...needles.values()].flat())];
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const anyRe = allNeedles.length ? new RegExp(allNeedles.map(esc).join('|')) : null;

  const nextFiles = {};
  let reused = 0, scanned = 0, skipped = 0, gone = 0;

  const walk = (dir, depth = 0) => {
    if (depth > MAX_DEPTH) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (Date.now() - t0 > budgetMs) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIR.has(e.name) || e.name.startsWith('.')) continue;
        if (SKIP_PATH_RE.test(p)) continue;
        walk(p, depth + 1);
      } else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (!TEXT_EXT.has(ext)) continue;
        if (SKIP_PATH_RE.test(p)) { skipped += 1; continue; }
        let st;
        try { st = fs.statSync(p); } catch { continue; }
        if (st.size > MAX_READ) { skipped += 1; continue; }
        const mtime = st.mtime.toISOString();
        const prev = cache.files[p];
        // 命中缓存：size + mtime 都没变 → 直接复用上次算好的 hits（实时性由这次 stat 保证）
        if (prev && prev.size === st.size && prev.mtime === mtime && Array.isArray(prev.hits)) {
          nextFiles[p] = prev;
          reused += 1;
          continue;
        }
        // 变了或没缓存：读内容
        let text;
        try { text = fs.readFileSync(p, 'utf8'); } catch { skipped += 1; continue; }
        const hits = [];
        if (anyRe && anyRe.test(text)) {
          // 只有预筛命中才逐素材确认身份
          for (const [mid, ns] of needles) {
            for (const n of ns) { if (text.includes(n)) { hits.push(mid); break; } }
          }
        }
        nextFiles[p] = { size: st.size, mtime, hits };
        scanned += 1;
      }
    }
  };
  for (const r of roots) walk(r);

  // 统计被删掉的文件（缓存里有、本次没扫到）
  for (const p of Object.keys(cache.files)) if (!nextFiles[p]) gone += 1;

  // 反推：每个素材被哪些文件引用（排除素材自己目录里的文件——自己引用自己不算）
  const pathOf = new Map(materials.map((m) => [m.id, m.path]));
  const byMaterial = new Map();
  for (const m of materials) byMaterial.set(m.id, []);
  for (const [p, entry] of Object.entries(nextFiles)) {
    for (const mid of entry.hits) {
      if (p.startsWith(pathOf.get(mid) || '\u0000')) continue;
      const arr = byMaterial.get(mid);
      if (arr) arr.push(p);
    }
  }

  saveIndexCache(nextFiles, fingerprint);
  return {
    byMaterial,
    stats: {
      files: Object.keys(nextFiles).length,
      reused, rescanned: scanned, skipped, gone,
      ms: Date.now() - t0,
      mode: reused === 0 ? 'full' : (scanned === 0 ? 'cached' : 'incremental'),
    },
  };
}

// ---------- 交付判定：素材是否已有对应成品 ----------
// 原则：只给「关联证据」，不给「可删结论」。判据由 cfg 传入（见 loadDeliveryConfig），可随实践调整。

// 展开 outputDirs：支持"一段通配"（mg/*/final → 枚举 mg 的每个子目录拼上 final）。
function expandOutputDirs(ccwork, cfg) {
  const dirs = [];
  for (const pattern of cfg.outputDirs) {
    const parts = pattern.split('/');
    const star = parts.indexOf('*');
    if (star < 0) {
      const p = path.join(ccwork, pattern);
      if (fs.existsSync(p)) dirs.push(p);
      continue;
    }
    const prefix = path.join(ccwork, ...parts.slice(0, star));
    const suffix = parts.slice(star + 1);
    let subs = [];
    try { subs = fs.readdirSync(prefix, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch { continue; }
    for (const s of subs) {
      const p = path.join(prefix, s.name, ...suffix);
      if (fs.existsSync(p)) dirs.push(p);
    }
  }
  return [...new Set(dirs)];
}

// 扫成品目录，收集文件（名/大小/时间），用于与素材做名称匹配
function buildOutputIndex(ccwork, cfg, budgetMs = 20000) {
  const t0 = Date.now();
  const files = [];
  for (const dir of expandOutputDirs(ccwork, cfg)) {
    const stack = [dir];
    while (stack.length) {
      if (Date.now() - t0 > budgetMs) return { files, truncated: true, ms: Date.now() - t0 };
      const cur = stack.pop();
      let entries = [];
      try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        const p = path.join(cur, e.name);
        if (e.isDirectory()) { if (!SKIP_DIR.has(e.name) && !e.name.startsWith('.')) stack.push(p); }
        else if (e.isFile()) {
          let st;
          try { st = fs.statSync(p); } catch { continue; }
          files.push({ path: p, name: e.name.toLowerCase(), bytes: st.size, mtime: st.mtime.toISOString() });
        }
      }
    }
  }
  return { files, truncated: false, ms: Date.now() - t0 };
}

// 下面三个判定函数的 cfg 都可以只传关心的字段，未指定的用内置默认（与规则文件"只覆盖写到的键"同一语义）。
// 不靠 `cfg = DEFAULT` 这种默认参数——它只在完全不传时生效，传了一半反而会读到 undefined。

// 从素材目录名/标题提取匹配词（去掉括号英文、通用词、四位以上纯数字）
export function tokenize(material, cfg = {}) {
  const { minTokenLength } = { ...DELIVERY_DEFAULTS, ...cfg };
  const raw = `${path.basename(material.path)} ${material.title || ''}`.toLowerCase();
  const tokens = new Set();
  for (const t of raw.split(/[^a-z0-9\u4e00-\u9fa5]+/)) {
    if (t.length >= minTokenLength && !/^\d{4,}$/.test(t)) tokens.add(t);
  }
  return [...tokens];
}

// 该素材目录是否属于「中间/原始」类（命中 rawDirHints）
export function isRawLike(material, cfg = {}) {
  const { rawDirHints } = { ...DELIVERY_DEFAULTS, ...cfg };
  const p = material.path.toLowerCase();
  return rawDirHints.some((h) => p.includes(h.toLowerCase()));
}

// 综合判定：给出交付关联等级 + 依据。纯函数，outputs 是 [{path,name,bytes,mtime}]。
// base 给了就把成品路径转成相对它的路径；不给则保持绝对路径。两种情况都统一成正斜杠（JSON 里跨平台一致、可直接比较）。
export function judgeDelivery(material, outputs, { cfg = {}, base = null } = {}) {
  const full = { ...DELIVERY_DEFAULTS, ...cfg };
  const tokens = tokenize(material, full);
  const hits = [];
  for (const f of outputs) {
    for (const t of tokens) {
      if (f.name.includes(t)) { hits.push({ ...f, matched: t }); break; }
    }
  }
  const uniq = [];
  const seen = new Set();
  for (const h of hits) {
    if (seen.has(h.path)) continue;
    seen.add(h.path);
    uniq.push(h);
  }
  uniq.sort((a, b) => b.bytes - a.bytes);

  const raw = isRawLike(material, full);
  let level, reason;
  if (!uniq.length) {
    level = 'no-output-found';
    reason = `成品目录里没找到名称含 [${tokens.slice(0, 3).join('/') || '?'}] 的文件（不代表没产出，可能命名不同）`;
  } else {
    // 有成品；再比时间：成品是否晚于素材（素材先于产物 => 更可能"已用完"）
    const newestMat = material.newest || null;
    const newerOutputs = newestMat
      ? uniq.filter((f) => Date.parse(f.mtime) > Date.parse(newestMat) + full.deliveredAfterDays * 86400000)
      : [];
    if (raw && newerOutputs.length) {
      level = 'raw-with-output';
      reason = `中间/原始目录 + 有 ${newerOutputs.length} 个更晚的成品（如 ${newerOutputs[0].name}），清理候选优先级最高`;
    } else if (newerOutputs.length) {
      level = 'material-with-later-output';
      reason = `有 ${newerOutputs.length} 个更晚的成品（如 ${newerOutputs[0].name}），素材可能已产出`;
    } else {
      level = 'output-coexists';
      reason = `有 ${uniq.length} 个同名成品（如 ${uniq[0].name}），但时间上不比素材新`;
    }
  }
  const rel = (p) => (base ? path.relative(base, p) : p).replace(/\\/g, '/');
  return {
    level, reason, isRawLike: raw,
    tokens: tokens.slice(0, 5),
    outputs: uniq.slice(0, full.maxOutputs).map((f) => ({ name: f.name, path: rel(f.path), bytes: f.bytes, mtime: f.mtime, matched: f.matched })),
  };
}

function loadMaterials() {
  let tree;
  try { tree = JSON.parse(fs.readFileSync(TREE, 'utf8')); } catch { return []; }
  const projects = (tree.nodes || []).filter((n) => n.type === 'project');
  const out = [];
  for (const p of projects) {
    const gp = (p.git && p.git.gitPath) || (p.extra && p.extra.gitPath) || null;
    if (!gp) continue;
    // 素材型判定：有 retention.policy=material，或显式标记，或（无 HEAD 且非代码仓）
    const marked = p.retention && p.retention.policy === 'material';
    const isRepo = (() => { try { return fs.existsSync(path.join(gp, '.git')); } catch { return false; } })();
    if (marked || !isRepo) {
      out.push({ id: p.id, title: p.title, path: gp, marked, isRepo });
    }
  }
  return out;
}

function main() {
  const argv = process.argv.slice(2);
  const asJson = argv.includes('--json');
  const cfg = loadDeliveryConfig();

  // --print-rules：看当前生效的是哪套判据；规则文件还不存在时顺手导出一份，改起来最省事。
  if (argv.includes('--print-rules')) {
    if (cfg.source === 'built-in') {
      try { fs.writeFileSync(RULES_PATH, JSON.stringify(DELIVERY_DEFAULTS, null, 2) + '\n'); } catch { /* 写不了就只打印 */ }
    }
    process.stdout.write(JSON.stringify(cfg, null, 2) + '\n');
    return;
  }

  const materials = loadMaterials();
  if (!materials.length) {
    say('没有找到素材型项目（需要先注册带 gitPath 的项目）');
    return;
  }

  // 工作区根：显式指定优先；否则从素材路径的公共父目录推，推不出可信的根就停，不猜。
  const rootSource = CCWORK ? 'env' : 'derived';
  if (!CCWORK) {
    const d = deriveWorkspaceRoot(materials.map((m) => m.path));
    if (!d.ok) {
      say(`推不出工作区根：${d.error}`);
      say(d.next);
      process.exitCode = 2;
      return;
    }
    CCWORK = d.root;
  }

  // 引用索引：扫工作区根下的顶层各目录（增量：靠 mtime 判失效）
  // 顶层也要走跳过规则——tmp/quarantine/backup 这类目录实测占总遍历时间 60% 以上
  const roots = fs.existsSync(CCWORK)
    ? fs.readdirSync(CCWORK, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .filter((e) => !SKIP_DIR.has(e.name) && !e.name.startsWith('.') && !/^(tmp|quarantine|backup|_archive|archive|sync)$/i.test(e.name))
      .map((e) => path.join(CCWORK, e.name))
    : [];
  const index = buildTextIndex(materials, roots, { ccwork: CCWORK, cfg });

  const rows = [];
  // 成品索引（一次构建，供所有素材复用）
  const outputDirs = expandOutputDirs(CCWORK, cfg);
  const outputIndex = buildOutputIndex(CCWORK, cfg);
  for (const m of materials) {
    const exists = fs.existsSync(m.path);
    const stat = exists ? scanDir(m.path) : null;
    const refs = exists ? (index.byMaterial.get(m.id) || []) : [];
    // 判定（启发式，明确标注依据）
    let verdict, reason;
    if (!exists) { verdict = 'missing'; reason = '目录不存在'; }
    else if (refs.length >= 3) { verdict = 'in-use'; reason = `被 ${refs.length} 处引用`; }
    else if (refs.length >= 1) { verdict = 'referenced'; reason = `被 ${refs.length} 处引用（弱引用）`; }
    else if (stat && stat.newest) {
      const days = Math.round((Date.now() - Date.parse(stat.newest)) / 86400000);
      if (days > 180) { verdict = 'orphan-candidate'; reason = `无文本引用且最近改动在 ${days} 天前`; }
      else { verdict = 'unreferenced-recent'; reason = `无文本引用但 ${days} 天内有改动（可能在用）`; }
    } else { verdict = 'unknown'; reason = '无法判定'; }

    // 交付判定（第二维：产物关联）
    const delivery = exists
      ? judgeDelivery({ id: m.id, title: m.title, path: m.path, newest: stat ? stat.newest : null }, outputIndex.files, { cfg, base: CCWORK })
      : { level: 'missing', reason: '目录不存在，无法判定交付', outputs: [], tokens: [], isRawLike: false };

    rows.push({
      id: m.id, title: m.title, path: m.path, exists,
      files: stat ? stat.files : 0, bytes: stat ? stat.bytes : 0,
      cacheFiles: stat ? stat.cacheFiles : 0, cacheBytes: stat ? stat.cacheBytes : 0,
      assetBytes: stat ? stat.bytes - stat.cacheBytes : 0,
      truncated: stat ? Boolean(stat.truncated) : false,
      newest: stat ? stat.newest : null, oldest: stat ? stat.oldest : null,
      largest: stat ? stat.largest : [],
      byExt: stat ? Object.entries(stat.byExt).sort((a, b) => b[1] - a[1]).slice(0, 6) : [],
      references: refs.slice(0, 10), refCount: refs.length,
      verdict, reason, delivery, marked: m.marked,
    });
  }

  const totalBytes = rows.reduce((s, r) => s + r.bytes, 0);
  const totalCacheBytes = rows.reduce((s, r) => s + (r.cacheBytes || 0), 0);
  const summary = {
    total: rows.length,
    totalBytes,
    totalCacheBytes,
    totalAssetBytes: totalBytes - totalCacheBytes,
    byVerdict: rows.reduce((acc, r) => { acc[r.verdict] = (acc[r.verdict] || 0) + 1; return acc; }, {}),
    byDelivery: rows.reduce((acc, r) => { const k = r.delivery ? r.delivery.level : 'unknown'; acc[k] = (acc[k] || 0) + 1; return acc; }, {}),
    // 缓存占比高：可安全清理（不是创作资产）
    cacheHeavy: rows.filter((r) => r.cacheBytes > 0 && r.cacheBytes / Math.max(r.bytes, 1) > 0.3)
      .map((r) => ({ id: r.id, title: r.title, path: r.path, cacheBytes: r.cacheBytes, bytes: r.bytes })),
    // 清理候选：中间/原始目录 + 有更晚成品（优先级最高）
    cleanableCandidates: rows.filter((r) => r.delivery && r.delivery.level === 'raw-with-output')
      .map((r) => ({ id: r.id, title: r.title, path: r.path, bytes: r.bytes, evidence: r.delivery.outputs.slice(0, 3) })),
    orphanCandidates: rows.filter((r) => r.verdict === 'orphan-candidate').map((r) => ({ id: r.id, path: r.path, bytes: r.bytes })),
    index: { docs: index.stats.files, reused: index.stats.reused, rescanned: index.stats.rescanned, skipped: index.stats.skipped, gone: index.stats.gone, ms: index.stats.ms, mode: index.stats.mode },
    outputs: { count: outputIndex.files.length, truncated: outputIndex.truncated, dirs: outputDirs.map((d) => path.relative(CCWORK, d).replace(/\\/g, '/')) },
    // 判据原样留档（含来源文件）：回头查"这条结论是哪套判据出的"能对上
    deliveryConfig: cfg,
    workspaceRoot: { path: CCWORK, source: rootSource },
  };
  const payload = { at: new Date().toISOString(), ccwork: CCWORK, summary, materials: rows };
  try { fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n'); } catch { /* 写失败不影响输出 */ }

  if (asJson) { process.stdout.write(JSON.stringify(payload, null, 2) + '\n'); return; }

  say('');
  say(`${C.bold}素材台账${C.reset}  ${C.dim}${rows.length} 项 / 合计 ${human(totalBytes)}（其中缓存 ${human(totalCacheBytes)}，真实资产 ${human(totalBytes - totalCacheBytes)}）${C.reset}`);
  say(`${C.dim}引用索引：${index.stats.files} 个文件（复用 ${index.stats.reused} / 重读 ${index.stats.rescanned} / 跳过 ${index.stats.skipped} / 已删 ${index.stats.gone}）${index.stats.ms}ms · ${index.stats.mode}${C.reset}`);
  say(`${C.dim}产物：${OUT}${C.reset}`);
  say('');
  const order = ['orphan-candidate', 'unreferenced-recent', 'referenced', 'in-use', 'missing', 'unknown'];
  const label = {
    'orphan-candidate': `${C.yellow}孤儿候选${C.reset}`,
    'unreferenced-recent': `${C.cyan}近期无引用${C.reset}`,
    referenced: `${C.green}有引用${C.reset}`,
    'in-use': `${C.green}在用${C.reset}`,
    missing: `${C.red}缺失${C.reset}`,
    unknown: `${C.dim}未知${C.reset}`,
  };
  for (const v of order) {
    const group = rows.filter((r) => r.verdict === v);
    if (!group.length) continue;
    say(`${label[v]}  ${C.dim}${group.length} 项 / ${human(group.reduce((s, r) => s + r.bytes, 0))}${C.reset}`);
    for (const r of group) {
      say(`  ${r.title || r.id}`);
      say(`    ${C.dim}${r.path}${C.reset}`);
      say(`    ${C.dim}${r.files} 文件 / ${human(r.bytes)} / 最新 ${r.newest ? r.newest.slice(0, 10) : '?'} / 引用 ${r.refCount}${C.reset}`);
      if (r.largest.length) say(`    ${C.dim}大文件：${r.largest.slice(0, 3).map((f) => `${f.path}(${human(f.bytes)})`).join('、')}${C.reset}`);
      if (r.byExt.length) say(`    ${C.dim}构成：${r.byExt.map(([k, v]) => `${k}×${v}`).join(' ')}${C.reset}`);
      say(`    ${C.dim}判定依据：${r.reason}${C.reset}`);
      if (r.cacheBytes > 0) {
        const pct = Math.round((r.cacheBytes / Math.max(r.bytes, 1)) * 100);
        say(`    ${pct >= 50 ? C.yellow : C.dim}缓存成分：${human(r.cacheBytes)} / ${pct}%（${r.cacheFiles} 个文件，可安全清理）${C.reset}`);
      }
      // 交付维
      if (r.delivery) {
        const dc = {
          'raw-with-output': C.yellow + '强' + C.reset,
          'material-with-later-output': C.cyan + '中' + C.reset,
          'output-coexists': C.dim + '弱' + C.reset,
          'no-output-found': C.dim + '无' + C.reset,
          missing: C.red + '?' + C.reset,
        }[r.delivery.level] || C.dim + '?' + C.reset;
        say(`    ${C.dim}成品关联：${dc} ${r.delivery.reason}${C.reset}`);
        if (r.delivery.outputs && r.delivery.outputs.length) {
          say(`    ${C.dim}关联成品：${r.delivery.outputs.slice(0, 3).map((o) => `${o.name}(${human(o.bytes)})`).join('、')}${C.reset}`);
        }
      }
    }
    say('');
  }
  if (summary.cacheHeavy.length) {
    say(`${C.yellow}${C.bold}缓存占比高（可安全清理，非创作资产）${C.reset}`);
    for (const o of summary.cacheHeavy) {
      say(`  ${o.title || o.id}  缓存 ${human(o.cacheBytes)} / 总 ${human(o.bytes)}  ${C.dim}${o.path}${C.reset}`);
    }
    say(`${C.dim}依据：路径命中 Cache/Cache_Data/GPUCache 或扩展名 .pma/.old/.binarypb。${C.reset}`);
    say('');
  }
  if (summary.cleanableCandidates.length) {
    say(`${C.yellow}${C.bold}清理候选（中间/原始目录 + 有更晚成品）${C.reset}`);
    for (const o of summary.cleanableCandidates) {
      say(`  ${o.title || o.id}  ${human(o.bytes)}  ${C.dim}${o.path}${C.reset}`);
      if (o.evidence && o.evidence.length) say(`    ${C.dim}依据成品：${o.evidence.map((e) => e.name).join('、')}${C.reset}`);
    }
    say(`${C.dim}注意：这是「可能可清理」，删前需确认产物已交付且不再复用。${C.reset}`);
    say('');
  }
  if (summary.orphanCandidates.length) {
    say(`${C.yellow}${C.bold}孤儿候选（无引用，需复核）${C.reset}`);
    for (const o of summary.orphanCandidates) say(`  ${o.id}  ${human(o.bytes)}  ${C.dim}${o.path}${C.reset}`);
    say(`${C.dim}注意：无文本引用 ≠ 一定没用（可能被二进制/外部引用）。删前必须复核。${C.reset}`);
    say('');
  }
  say(`${C.dim}成品目录：${summary.outputs.dirs.length} 个，索引 ${summary.outputs.count} 个文件${summary.outputs.truncated ? '（已截断）' : ''}${C.reset}`);
  const dc = summary.deliveryConfig;
  say(`${C.dim}判据：${dc.version} · 来源 ${dc.source === 'built-in' ? '内置默认（node material-inventory.mjs --print-rules 可导出成文件再改）' : dc.source}${C.reset}`);
  say(`${C.dim}工作区根：${CCWORK}（${rootSource === 'env' ? '环境变量 CCWORK_ROOT' : '由素材路径推导'}）${C.reset}`);
  say('');
}

// 作为模块被 import 时不跑 main（单测要 import 判定函数）。
const isMain = (() => {
  try {
    if (!process.argv[1]) return false;
    const a = path.resolve(process.argv[1]);
    const b = fileURLToPath(import.meta.url);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch { return false; }
})();
if (isMain) main();
