#!/usr/bin/env node
// tree.mjs —— 把"唯一事实来源" registry.md 和 agent-link 本轮真实迭代，压成一棵真的 git 树。
//
// 人看：面板「项目」tab 的可折叠树（GET /api/tree）。
// Agent 看：TREE_HOME 这个专用 git 仓库里的 tree.json（结构化）+ README.md（缩进大纲），
//           每次 build 一次 commit，历史即版本树。**绝不提交 agent-link 代码仓库**。
//
// 三条硬规矩：
//   · 不编造 —— 字段只从 registry.md 原文 / 本仓库现读实况 / 真实 git 取；取不到就 null 或标 unknown。
//   · 可追溯 —— 每个节点都带 provenance（来源、行号、原文片段、时间）。
//   · 幂等 —— 重建整体覆盖 tree.json；节点 id 由"项目 + 轮次 + 行号"决定，不重复堆节点。
//
// 用法：
//   node tree.mjs build [--json] [--no-git] [--registry <registry.md>]
//   node tree.mjs show                      # 打印缩进大纲
//
// Agent 直接读树（只读，任何 worktree 都行）：
//   git -C <TREE_HOME> log --oneline
//   git -C <TREE_HOME> ls-tree -r HEAD
//   git -C <TREE_HOME> show HEAD:tree.json
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { runGit } from '#core/git-tool.mjs';
import { fileURLToPath } from 'node:url';
import { homeDir, slugify, gitStatus, TASK_STATUSES } from '#tree/projects.mjs';
import { withTreeWriteLock } from '#core/tree-lock.mjs';
import { gate } from '#protocol/action-tier.mjs';
import { inspectTreeSource, planTreePatch, applyTreePatch } from '#core/tree-incremental.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const TREE_VERSION = 1;

// ---------- 增量事件流（G-TREE-02 / T2b）常量 ----------
// 语义（docs/TREE-SPEC.md §5）：
//   · seq = 全局事件序号：每条追加进 tree-events.jsonl 的事件唯一，tree.seq = 最后一条事件的 seq；
//   · rev = 写批次修订号：一次「产生了 delta 的写入」只加一，同批次多条事件共享同一个 rev；
//   · op = add | update | remove | snapshot（snapshot 只是标记，不把全树写进日志）；
//   · 只有写者（writeTree / tree-store 的串行写事务）推进 seq/rev；面板等读者一律只读。
//   · 无节点变化：不追加事件、不推进 seq/rev；源指纹未变且产物齐全时零写盘，否则照常重写。
export const TREE_DELTA_LOG_FILE = 'tree-events.jsonl';
export const TREE_DELTA_VERSION = 'tree-delta-v0';
export const TREE_DELTA_OPS = Object.freeze(['add', 'update', 'remove', 'snapshot']);
// 单批变更超过这个数就只写一条 snapshot 标记（不写全树），客户端改用当前 tree.json 做快照。
export const TREE_DELTA_MAX_CHANGES = 500;
// 读日志的上限：只读尾部这么多字节，更早的事件按「太旧」处理（客户端拿快照）。
export const TREE_DELTA_LOG_MAX_BYTES = 2 * 1024 * 1024;

// 产物证据的哈希上限：超过这个大小的文件只报字节数，不读全量（避免把几 GB 的录像灌进内存）。
export const MAX_HASH_BYTES = 4 * 1024 * 1024;
// orphan 报告上限：只截报告，不动数据；truncated=true 时 items 只剩前 N 条。
export const ORPHAN_ITEM_CAP = 200;

// ---------- 路径（env + 默认，不写死主机）----------

export function treeHome(env = process.env) {
  const home = path.resolve(String(env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link')));
  return path.resolve(String(env.AGENT_LINK_TREE_HOME || path.join(home, 'project-tree')));
}

export function treeJsonPath() {
  return path.join(treeHome(), 'tree.json');
}

export function readmePath() {
  return path.join(treeHome(), 'README.md');
}

export function treeEventsPath(home = treeHome()) {
  return path.join(home, TREE_DELTA_LOG_FILE);
}

// 活实录：Agent 每干完一笔就往这里 append 一行（append-only、可审计、可回放）。
export function entriesPath(home = treeHome()) {
  return path.join(home, 'entries.jsonl');
}

export function defaultRegistryPath(env = process.env) {
  return env.AGENT_LINK_REGISTRY_MD || path.join(os.homedir(), 'Documents', 'Qoder', 'trust-mechanism-20261025', 'registry.md');
}

export function repoPath(env = process.env) {
  return path.resolve(env.AGENT_LINK_REPO || path.join(HERE, '..'));
}

// ---------- 小工具 ----------

const cell = (s) => String(s ?? '').trim();
const uncode = (s) => cell(s).replace(/`/g, '').trim();

function excerpt(text, n = 600) {
  const t = cell(text).replace(/\s+/g, ' ');
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function sha256File(abs) {
  const fd = fs.openSync(abs, 'r');
  try {
    const hash = crypto.createHash('sha256');
    const buf = Buffer.alloc(65536);
    let bytes = 0, n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) { hash.update(buf.subarray(0, n)); bytes += n; }
    return { bytes, sha256: hash.digest('hex') };
  } finally {
    try { fs.closeSync(fd); } catch { /* 已关 */ }
  }
}

/**
 * 产物证据：能定位到真实文件就给 bytes/sha256（≤4 MiB），否则如实标 missing + 原因。
 * 相对路径依次试两个基：registry.md 所在目录、代码仓库的上一级（CC_work 的父目录）——试不到就标 not-found。
 */
export function artifactEvidence(rawPath, { bases = [] } = {}) {
  const raw = cell(rawPath);
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) return { path: raw, missing: true, reason: 'url-not-file' };
  const candidates = [];
  if (path.isAbsolute(raw)) candidates.push(path.normalize(raw));
  else for (const b of bases) if (b) candidates.push(path.resolve(b, raw));
  let tried = 0;
  for (const abs of candidates) {
    tried += 1;
    let st;
    try {
      if (!fs.existsSync(abs)) continue;
      st = fs.statSync(abs);
    } catch { continue; }
    if (st.isDirectory()) return { path: abs, exists: true, missing: false, directory: true, bytes: null };
    if (!st.isFile()) continue;
    if (st.size > MAX_HASH_BYTES) {
      return { path: abs, exists: true, missing: false, bytes: st.size, sha256: null, skipped: 'too-large', limit: MAX_HASH_BYTES };
    }
    try {
      const h = sha256File(abs);
      return { path: abs, exists: true, missing: false, bytes: h.bytes, sha256: h.sha256, mtime: st.mtime.toISOString() };
    } catch (e) {
      return { path: abs, exists: false, missing: true, reason: 'unreadable', detail: String((e && e.message) || e).slice(0, 160) };
    }
  }
  return { path: raw, exists: false, missing: true, reason: candidates.length ? 'not-found' : 'unresolved-relative', tried };
}

// ---------- 阶段 → 状态 ----------

// 优先级固定：blocked > done > running > pending。
// 这样 `accepted → closed（…待…）` 判 done，`delivered → FIX1 in_progress` 判 running。
const STATUS_RULES = [
  [/reject|block|卡住/i, 'blocked'],
  [/accept|closed|\bpass\b|\bdone\b|完成/i, 'done'],
  [/delivered|verif|review|in[_-]progress|claimed|running|active|进行/i, 'running'],
  [/proposed|draft|pending|待|计划/i, 'pending'],
];

export function mapStatus(stage) {
  const s = cell(stage);
  if (!s) return 'pending';
  for (const [re, st] of STATUS_RULES) if (re.test(s)) return st;
  return 'pending';
}

export function byStatusOf(items) {
  const out = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0]));
  for (const it of items) if (out[it.status] !== undefined) out[it.status] += 1;
  return out;
}

// 时间：原文优先带时区（+08:00）；没时区按本机本地时区解析——不硬编码 UTC 偏移。
export function parseWhen(text) {
  const t = cell(text);
  const m = t.match(/(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2})?))?(Z|[+-]\d{2}:?\d{2})?/);
  if (!m) return null;
  const time = m[2] || '00:00:00';
  const tz = m[3] ? (m[3] === 'Z' ? 'Z' : m[3].replace(/^([+-]\d{2})(\d{2})$/, '$1:$2')) : '';
  const d = new Date(`${m[1]}T${time}${tz}`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// 从一段文字里挑第一个像文件路径的 token：反引号里的优先，其次盘符绝对路径，其次常见相对根。
export function firstPath(text) {
  const s = cell(text);
  const ticks = [...s.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
  for (const t of ticks) {
    if (/^[\d.,\s%]+$/.test(t)) continue;
    if (t.includes('|')) continue;
    if (/[\\/]/.test(t) || /\.(md|mjs|js|json|txt|zip|html|png|log|csv|ps1|ya?ml|py|exe|vbs|cmd|db)$/i.test(t)) return t;
  }
  const abs = s.match(/[A-Za-z]:[\\/][^\s，。；、）)`"']+/);
  if (abs) return abs[0];
  const rel = s.match(/\b(?:CC_work|contracts|artifacts|reviews|workflow|daily|ops|design|tmp|config)[\\/][^\s，。；、）)`"']+/);
  if (rel) return rel[0];
  return null;
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 实例名不内置：只认 registry 实例表里声明过的名字。
// 没声明就返回 null（调用方用 role 原文兜底），而不是回落到「我们这四个」。
function detectInstance(text, instanceMap) {
  const t = cell(text);
  if (!t) return null;
  if (!(instanceMap instanceof Map)) return null;
  for (const [sid, name] of instanceMap) if (sid && t.includes(sid)) return name;
  for (const name of new Set([...instanceMap.values()].filter(Boolean))) {
    const re = new RegExp(`(^|[^A-Za-z0-9._-])${escapeRe(name)}($|[^A-Za-z0-9._-])`, 'i');
    if (re.test(t)) return String(name).toLowerCase();
  }
  return null;
}

// ---------- markdown 表格 ----------

function splitRow(line) {
  const t = line.trim();
  if (!t.startsWith('|')) return null;
  const body = t.replace(/^\|/, '').replace(/\|$/, '');
  return body.split('|').map((x) => x.trim());
}

function isSepRow(cells) {
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c.replace(/\s/g, '')));
}

function colIndex(header, names) {
  for (let i = 0; i < header.length; i++) {
    const h = header[i].toLowerCase();
    if (names.some((n) => h.includes(n.toLowerCase()))) return i;
  }
  return -1;
}

function classifyTable(header) {
  if (colIndex(header, ['任务']) >= 0 && colIndex(header, ['阶段']) >= 0) {
    return {
      kind: 'tasks',
      col: {
        task: colIndex(header, ['任务']), stage: colIndex(header, ['阶段']), role: colIndex(header, ['角色']),
        sid: colIndex(header, ['sessionid']), root: colIndex(header, ['workspace', '根']),
        contract: colIndex(header, ['合同']), artifact: colIndex(header, ['产物']),
        verifier: colIndex(header, ['verifier']), updated: colIndex(header, ['更新']),
      },
    };
  }
  if (header.some((h) => /chatnut|实例/i.test(h)) && header.some((h) => /sessionid/i.test(h))) {
    // 实例名优先取 ChatNut 名称列（干净的名字），其次才取「实例」列（常是 Windows WIN-SEC 这类展示名）。
    // 两个都取不到就没名字，不猜。
    const nameCol = colIndex(header, ['chatnut']);
    return { kind: 'instances', col: { sid: colIndex(header, ['sessionid']), name: nameCol >= 0 ? nameCol : colIndex(header, ['实例']) } };
  }
  return { kind: 'other' };
}

function collectInstances(cells, col, map) {
  const sid = uncode(cells[col.sid] ?? '');
  // 实例表里常写成 `<name>`（带反引号），先 uncode 再判形状，否则合法名会被当成非法。
  const nameCell = uncode(cell(cells[col.name] ?? ''));
  // 实例表里写什么名就认什么名——只要形状合法（字母数字开头，允许 . _ -），不限于某几个名字。
  const name = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(nameCell) ? nameCell.toLowerCase() : null;
  const sidKey = (sid.match(/^[0-9a-f]{8}/i) || [null])[0];
  if (sidKey && name) map.set(sidKey.toLowerCase(), name);
  if (sid && name) map.set(sid.toLowerCase(), name);
}

// ---------- registry.md 解析（纯函数，不碰盘）----------

/**
 * 解析 registry.md。返回 { records, stats }。
 * records[].kind = 'row'（主任务表）| 'bullet'（日期分节/会话备注的记录）。
 * 坏行跳过并计数（stats.skipped），绝不抛。
 */
export function parseRegistry(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const stats = { lines: lines.length, tableRows: 0, bullets: 0, plainBullets: 0, nestedMerged: 0, skipped: [], undone: 0 };
  const instanceMap = new Map();
  const records = [];
  const sections = [];

  // 第一遍：先把「三实例拓扑」这类表的 sessionId → 实例名 映射收齐。
  // 主任务表在拓扑表之前出现，不能等到第二遍才认识 sessionId（否则负责人只能退回角色名）。
  {
    let table = null;
    let prevRow = false;
    for (const line of lines) {
      const cells = splitRow(line);
      if (!cells) { prevRow = false; continue; }
      if (!prevRow) { table = classifyTable(cells); prevRow = true; continue; }
      if (isSepRow(cells) || !table) continue;
      if (table.kind === 'instances') collectInstances(cells, table.col, instanceMap);
    }
  }

  let section = null;
  let sectionDate = null;
  let table = null;
  let prevRow = false;
  let lastRec = null;
  let currentHeading = null;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = lines[i];
    const trimmed = line.trim();

    if (/^#{2}\s/.test(line)) {
      section = line.replace(/^#{2}\s+/, '').trim();
      const dm = section.match(/\d{4}-\d{2}-\d{2}/);
      sectionDate = dm ? dm[0] : null;
      table = null; prevRow = false; lastRec = null;
      sections.push({ title: section, date: sectionDate, line: lineNo });
      continue;
    }
    if (/^#{3}\s/.test(line)) {
      // 三级标题（如「### 14:30–15:05 追加 · …」）是其所在二级分节的子轮次：只记层级，不切分节。
      currentHeading = line.replace(/^#{3}\s+/, '').trim();
      lastRec = null;
      continue;
    }
    if (/^#\s/.test(line)) {
      section = null; sectionDate = null; table = null; prevRow = false; lastRec = null;
      continue;
    }

    const cells = splitRow(line);
    if (cells) {
      if (!prevRow) { table = classifyTable(cells); prevRow = true; continue; }
      prevRow = true;
      if (isSepRow(cells) || !table) continue;
      try {
        if (table.kind === 'instances') { collectInstances(cells, table.col, instanceMap); continue; }
        if (table.kind !== 'tasks') continue;
        const rec = recordFromRow(cells, table.col, lineNo, instanceMap, section, sectionDate);
        if (rec) { records.push(rec); stats.tableRows += 1; } else stats.skipped.push({ line: lineNo, why: '主表行没有任务名' });
      } catch (e) {
        stats.skipped.push({ line: lineNo, why: `表格行解析失败：${String((e && e.message) || e).slice(0, 120)}` });
      }
      continue;
    }
    prevRow = false;

    if (!trimmed) { lastRec = null; continue; }
    if (section && NON_WORK_SECTION.test(section)) continue;

    const bullet = trimmed.match(/^([-*])\s+(.*)$/);
    if (!bullet) continue;
    const indented = /^\s{2,}/.test(line);

    try {
      if (indented && lastRec) {
        // 子条目不另立任务，作为附注并进上一条（保留行号，原文可回查）。
        lastRec.subNotes.push({ line: lineNo, text: excerpt(bullet[2], 500) });
        stats.nestedMerged += 1;
        continue;
      }
      const rec = recordFromBullet({ body: bullet[2], lineNo, section, sectionDate, instanceMap, subSection: currentHeading });
      if (!rec) { stats.skipped.push({ line: lineNo, why: 'bullet 标题为空' }); continue; }
      records.push(rec);
      lastRec = rec;
      stats.bullets += 1;
      if (rec.plainBullet) stats.plainBullets += 1;
      if (rec.undone) stats.undone += 1;
    } catch (e) {
      stats.skipped.push({ line: lineNo, why: `bullet 解析失败：${String((e && e.message) || e).slice(0, 120)}` });
    }
  }

  for (const r of records) { delete r.plainBullet; delete r.undone; }
  return { records, stats, sections };
}

// 这些分节写的是规则/拓扑，不是"做过的事"，不生成任务。
const NON_WORK_SECTION = /^(状态规则|三实例拓扑|当前层级)$/;

function recordFromRow(cells, col, lineNo, instanceMap, section, sectionDate) {
  const id = uncode(cells[col.task] ?? '');
  if (!id) return null;
  const stage = cell(cells[col.stage] ?? '');
  const role = cell(cells[col.role] ?? '');
  const sid = cell(cells[col.sid] ?? '');
  const contract = cell(cells[col.contract] ?? '');
  const product = cell(cells[col.artifact] ?? '');
  const verifier = cell(cells[col.verifier] ?? '');
  const root = cell(cells[col.root] ?? '');
  const updatedRaw = cell(cells[col.updated] ?? '');
  const when = parseWhen(updatedRaw) || parseWhen(`${id} ${updatedRaw}`);

  // 产物优先；没有路径就看合同；再没有就取 workspace 根（T0 的产物列写的是"本目录"）。
  let artifact = firstPath(product);
  let artifactFrom = artifact ? '产物列' : null;
  if (!artifact) { artifact = firstPath(contract); if (artifact) artifactFrom = '合同列'; }
  if (!artifact) {
    const abs = root.match(/[A-Za-z]:[\\/][^，。；）)`"']+/);
    if (abs) { artifact = abs[0].trim(); artifactFrom = 'workspace 根（产物列非路径）'; }
  }

  const assignee = detectInstance(sid, instanceMap) || detectInstance(role, instanceMap) || (role || null);
  const title = [id, stage, role].filter(Boolean).join(' · ')
    + (artifact ? ` → ${path.basename(artifact.replace(/\\/g, '/'))}` : '');

  return {
    kind: 'row', id, title: title.slice(0, 180), stage, role, sid: sid || null, contract: contract || null,
    root: root || null, verifier: verifier || null, artifact, artifactFrom, product: uncode(product) || null,
    status: mapStatus(stage), assignee, when,
    section, sectionDate, line: lineNo,
    text: excerpt(cells.join(' | ')),
    subNotes: [],
  };
}

function boldTitle(body) {
  const m = body.match(/^\*\*(.+?)\*\*/);
  if (!m) return null;
  return { title: cell(m[1]), rest: body.slice(m[0].length).trim() };
}

function plainTitle(body) {
  let t = cell(body).replace(/^[-–—\s]+/, '');
  const cut = t.search(/[：。；]/);
  if (cut > 0 && cut <= 60) t = t.slice(0, cut);
  if (t.length > 60) t = `${t.slice(0, 58)}…`;
  return t.trim();
}

function recordFromBullet({ body, lineNo, section, sectionDate, instanceMap, subSection }) {
  const bold = boldTitle(body);
  const title = bold ? bold.title : plainTitle(body);
  if (!title) return null;
  const plain = bold ? bold.rest : body;
  const text = `${title} ${plain}`;
  const when = parseWhen(text) || (sectionDate ? parseWhen(sectionDate) : null);
  // 分节 bullet 记录的都是已做过/做完的事；正文自带"仍待/未动"的条目照实标 pending。
  const undone = /^(仍待|未做|未动)|未动（|仍待用户决定/.test(title) || /未动/.test(text.slice(0, 40));
  return {
    kind: 'bullet', id: null, title: title.slice(0, 180), stage: null, role: null, sid: null, contract: null,
    root: null, verifier: null, artifact: firstPath(text), artifactFrom: null, product: null,
    status: undone ? 'pending' : 'done', assignee: detectInstance(text, instanceMap) || detectInstance(section, instanceMap),
    when, section, subSection: subSection || null, sectionDate, line: lineNo, text: excerpt(body), subNotes: [],
    plainBullet: !bold, undone,
  };
}

// ---------- 活实录 entries.jsonl（append-only，Agent 写 → 树自己长）----------

export const ENTRY_TYPES = ['project', 'iteration', 'task'];
export const ENTRY_ACTIONS = ['add', 'update'];

/**
 * 解析 entries.jsonl：一行一条 JSON。坏行跳过并记行号，绝不抛（一行写坏不许拖垮整棵树）。
 * 返回 { lines, records:[{line, entry}], bad:[{line, why}] }。
 */
export function parseEntries(text) {
  const out = { lines: 0, records: [], bad: [] };
  const rawLines = String(text ?? '').split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i++) {
    const s = rawLines[i].trim();
    if (!s) continue;
    out.lines += 1;
    let e;
    try { e = JSON.parse(s); } catch (err) {
      out.bad.push({ line: i + 1, why: `JSON 解析失败：${String((err && err.message) || err).slice(0, 100)}` });
      continue;
    }
    if (!e || typeof e !== 'object' || Array.isArray(e)) { out.bad.push({ line: i + 1, why: '不是 JSON 对象' }); continue; }
    if (typeof e.id !== 'string' || !e.id.trim()) { out.bad.push({ line: i + 1, why: '缺少 id' }); continue; }
    if (!ENTRY_TYPES.includes(e.type)) { out.bad.push({ line: i + 1, why: `未知 type：${String(e.type)}` }); continue; }
    if (e.action != null && !ENTRY_ACTIONS.includes(e.action)) { out.bad.push({ line: i + 1, why: `未知 action：${String(e.action)}` }); continue; }
    out.records.push({ line: i + 1, entry: e });
  }
  return out;
}

function entryEvent(entry, line) {
  return {
    action: entry.action || 'add',
    at: entry.at || null,
    who: (entry.provenance && entry.provenance.who) || null,
    status: entry.status ?? null,
    artifacts: Array.isArray(entry.artifacts) ? entry.artifacts.slice(0, 20) : [],
    text: (entry.provenance && entry.provenance.text) || '',
    line,
  };
}

/**
 * 按 id 折叠：同 id 的 add/update 序列取最后一条为当前状态，之前每条进 history（谁·何时·改了什么）。
 * 顺序 = 该 id 首次出现的顺序（回放稳定）。返回 [{id, entry, firstLine, lastLine, history}]。
 */
export function foldEntries(records) {
  const map = new Map();
  for (const { line, entry } of records) {
    if (!map.has(entry.id)) map.set(entry.id, { id: entry.id, entry, firstLine: line, lastLine: line, events: [] });
    const slot = map.get(entry.id);
    const prev = slot.entry;
    // update 事件只带本次变化的字段；交付/验收是任务事实，不能被后续
    // 只改标题/状态的 entry 冲掉。
    slot.entry = {
      ...prev,
      ...entry,
      delivery: entry.delivery ?? prev.delivery ?? null,
      acceptance: entry.acceptance ?? prev.acceptance ?? null,
    };
    slot.lastLine = line;
    slot.events.push(entryEvent(entry, line));
  }
  const out = [];
  for (const slot of map.values()) {
    out.push({ id: slot.id, entry: slot.entry, firstLine: slot.firstLine, lastLine: slot.lastLine, history: slot.events.slice(0, slot.events.length - 1), events: slot.events });
  }
  return out;
}

// ---------- initiative（registry 里的项目）分组 ----------

// 主表按任务 id 前缀归组；FIX1 / 交付 / 验收都落在同一项目下。
const BY_ID = [
  [/^P1$/i, '试点 P1'],
  [/^(T0|WF-)/i, '三实例工作流（WF）'],
  [/^READING-/i, '读书（READING）'],
  [/^DAILY-/i, '日报（DAILY）'],
  [/^PANEL-/i, '管理面板（PANEL）'],
  [/^ROUTER-/i, '路由器（ROUTER / FIX1）'],
  [/^HUMANISM-.*BILI/i, 'Humanism · B 站集成'],
  [/^HUMANISM-/i, 'Humanism 人文适配（+FIX1）'],
  [/^DONNER-B5/i, 'Donner-B5 声卡面板'],
  [/^COMM-/i, '三实例通信（COMM）'],
  [/^DIALOGUE-CRAFT/i, '对话技能（DIALOGUE-CRAFT / FIX1）'],
];

// 标题优先（bullet 的加粗小标题通常就是这条记录的主题，比正文关键词可靠）。
const BY_TITLE = [
  [/^DISK/i, '磁盘卫生（DISK / wsindex）'],
  [/^门五仪器|^W4-M|^R7|轴真相源|EVID-NARROW|WRITE-ENTRY|PASS 车道/i, '门五仪器 / W4-M'],
  [/^OPM|^EOPM|素材包|商店直拖/i, 'OPM-EOPM 视频'],
  [/^IMA\b|human-writing/i, 'IMA / human-writing'],
  [/^Router\b/i, '路由器（ROUTER / FIX1）'],
  [/^Panel\b/i, '管理面板（PANEL）'],
  [/^Humanism\b/i, 'Humanism 人文适配（+FIX1）'],
  [/^对话技能|DIALOGUE/i, '对话技能（DIALOGUE-CRAFT / FIX1）'],
  [/^COMM-/i, '三实例通信（COMM）'],
  [/^(WF-|T0\b)/i, '三实例工作流（WF）'],
  [/^READING/i, '读书（READING）'],
  [/^每日研究|^读书看报|^日报|^待办/, '日报 / 唤醒链'],
  [/^P1\b|^试点/i, '试点 P1'],
  [/^跨端桥|^跨端|^W4:/i, '跨端桥（W4）'],
  [/^录音|^声卡|K20|WDM/, 'Donner-B5 声卡面板'],
];

// 日期分节主题单一，就整节归组。
// 混合分节（2026-11-07 裁定日同时写了门五/W4-M/DISK）**不整节归组**，交给标题/正文规则拆。
const BY_SECTION = [
  [/跨端桥/, '跨端桥（W4）'],
  [/OPM-EOPM|视频素材包|商店直拖/, 'OPM-EOPM 视频'],
  [/IMA|human-writing/i, 'IMA / human-writing'],
];

// 混合分节（2026-11-07 裁定日、会话备注）按正文关键词拆；顺序即优先级（具体主题在前，泛词垫底）。
// 注意别用「清理 / 隔离 / 桥」这类泛词：它们会出现在完全无关的正文里，把任务吸走。
const BY_TEXT = [
  [/DISK|wsindex|roots\.json|候选表|quarantine|tmp 现读|录像|Cache 类|VSS|transcript|cc_work[\\/]tmp/i, '磁盘卫生（DISK / wsindex）'],
  [/门五仪器|W4-M|轴真相源|EVID-NARROW|WRITE-ENTRY|PASS 车道|三车道/i, '门五仪器 / W4-M'],
  [/OPM|EOPM|素材包|商店直拖|ZIP/i, 'OPM-EOPM 视频'],
  [/IMA|human-writing|双库/i, 'IMA / human-writing'],
  [/W4\b|跨端|bridge|outbox|\/notify|可达性/i, '跨端桥（W4）'],
  [/Humanism|人文|bili/i, 'Humanism 人文适配（+FIX1）'],
  [/\bRouter\b|路由器|claim\/ack/i, '路由器（ROUTER / FIX1）'],
  [/DIALOGUE|对话技能|dialogue-craft/i, '对话技能（DIALOGUE-CRAFT / FIX1）'],
  [/\bPanel\b(?!\.[a-z])|面板|溯源|SSE|\/api\/index/i, '管理面板（PANEL）'],
  [/COMM|通信|ChatNut|房间|房存根|敲门|bridge-cli|room\.mjs/i, '三实例通信（COMM）'],
  [/waker|唤醒器|cron|日报|读书看报|自动化|READING/i, '日报 / 唤醒链'],
  [/P1|试点|verifier/i, '试点 P1'],
  [/声卡|录音|K20|WDM/, 'Donner-B5 声卡面板'],
  [/WF-20261025|三实例工作流|identity|身份|epoch/i, '三实例工作流（WF）'],
];

const FALLBACK_PROJECT = '其他记录（registry 未归类）';

// 面板里的项目顺序（与任务书列的清单一致；registry 里实际没有的不会凭空出现）。
const PROJECT_ORDER = [
  'agent-link（Agent 的微信）',
  '试点 P1',
  '三实例工作流（WF）',
  '读书（READING）',
  '日报（DAILY）',
  '管理面板（PANEL）',
  '路由器（ROUTER / FIX1）',
  'Humanism 人文适配（+FIX1）',
  'Humanism · B 站集成',
  'Donner-B5 声卡面板',
  '三实例通信（COMM）',
  '对话技能（DIALOGUE-CRAFT / FIX1）',
  '跨端桥（W4）',
  'OPM-EOPM 视频',
  'IMA / human-writing',
  '磁盘卫生（DISK / wsindex）',
  '门五仪器 / W4-M',
  '日报 / 唤醒链',
  FALLBACK_PROJECT,
];

export function initiativeFor({ id, title, section, text }) {
  if (id) for (const [re, name] of BY_ID) if (re.test(id)) return name;
  const t = cell(title);
  if (t) for (const [re, name] of BY_TITLE) if (re.test(t)) return name;
  if (section) for (const [re, name] of BY_SECTION) if (re.test(section)) return name;
  for (const [re, name] of BY_TEXT) if (re.test(cell(text))) return name;
  return FALLBACK_PROJECT;
}

// 轮次：主表行按任务 id 拆（FIX1 / BILI / 第 01 轮），bullet 按所在二级分节。
function roundOf(rec) {
  if (rec.kind === 'row') {
    const id = rec.id;
    const date = (id.match(/(20\d{6})/) || [null])[0];
    const iso = date ? `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}` : null;
    let label = '主轮';
    if (/-FIX\d+(-|$)/i.test(id)) label = id.match(/FIX\d+/i)[0].toUpperCase();
    else if (/-BILI-/i.test(id)) label = 'BILI';
    else { const m = id.match(/-(\d{2})$/); if (m) label = `第 ${m[1]} 轮`; }
    return { key: `row:${id}`, title: iso ? `${label}（${iso}）` : label, when: rec.when };
  }
  const section = rec.section || '无分节记录';
  // 没带日期的长分节（如「会话备注」）按记录时间的年月再切一层，避免一个轮次里塞几十条。
  if (!/\d{4}-\d{2}-\d{2}/.test(section)) {
    const ym = rec.when ? rec.when.slice(0, 7) : '时间未知';
    return { key: `sec:${section}|${ym}`, title: `${section}（${ym}）`, when: rec.when };
  }
  return { key: `sec:${section}`, title: section, when: rec.when };
}

// ---------- 本轮 agent-link 自举迭代（回填，21 条）----------

// 自举回填数据外置：data/bootstrap.json（不入库）存在才回填；发布版 read 不到就是空树。
const BOOTSTRAP_STEP_MS = 2 * 60 * 60 * 1000; // 回填刻度（非实时记录）
function readBootstrap() {
  try {
    const file = process.env.AGENT_LINK_BOOTSTRAP || path.join(HERE, '..', 'data', 'bootstrap.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!j || typeof j.projectName !== 'string' || !j.projectName.trim() || !Array.isArray(j.items)) return null;
    const items = j.items.filter((it) => Array.isArray(it) && typeof it[0] === 'string');
    if (!items.length) return null;
    const base = j.base ? Date.parse(j.base) : NaN;
    return {
      projectName: j.projectName.trim(),
      base: Number.isNaN(base) ? null : base,
      owner: typeof j.owner === 'string' && j.owner.trim() ? j.owner.trim() : null,
      items,
    };
  } catch { return null; }
}
const BOOTSTRAP = readBootstrap();

// 兼容导出：数据外置后这三项随 data/bootstrap.json 变化；没有文件就是 null / 空数组。
// 测试按 ITEMS.length 断言（不写死 21），所以发布版（无 data）也能跑。
export const BOOTSTRAP_PROJECT_NAME = BOOTSTRAP ? BOOTSTRAP.projectName : null;
export const BOOTSTRAP_ITEMS = BOOTSTRAP ? BOOTSTRAP.items : [];
export const BOOTSTRAP_BASE = BOOTSTRAP ? BOOTSTRAP.base : null;

const SKILL_FILE_RE = /(^|[\\/])SKILL\.md$/i;

// ---------- git（只读探测）----------

async function gitRef(repo, exec) {
  const st = await gitStatus({ gitPath: repo }, exec ? { exec } : {});
  if (!st.available) return null;
  const run = (args) => exec
    ? exec(args, { cwd: repo })
    : runGit(args, { cwd: repo, timeoutMs: 3000 });
  const head = await run(['rev-parse', 'HEAD']);
  return {
    repo,
    branch: st.branch || null,
    detached: Boolean(st.detached),
    empty: Boolean(st.empty),
    head: head.code === 0 ? head.stdout.trim() : null,
    commit: st.commit ? { short: st.commit.short, subject: st.commit.subject, time: st.commit.time } : null,
  };
}

// ---------- 组装树 ----------

function makeNode(over) {
  return {
    id: over.id,
    parentId: over.parentId ?? null,
    type: over.type,
    title: over.title,
    status: over.status ?? null,
    assignee: over.assignee ?? null,
    // 一等字段（G-TREE-05）：与 assignee / delivery / acceptance / artifacts 各自独立，缺省 null。
    owner: over.owner ?? null,
    evidenceRef: over.evidenceRef ?? null,
    retention: over.retention ?? null,
    createdBy: over.createdBy ?? null,
    // 派单会话：任务回执按它定向（多会话实例不记就 AMBIGUOUS_RECIPIENT 发不出去）。
    creatorSessionId: over.creatorSessionId ?? null,
    createdAt: over.createdAt ?? null,
    updatedAt: over.updatedAt ?? null,
    git: over.git ?? null,
    artifacts: over.artifacts ?? [],
    links: over.links ?? [],
    provenance: over.provenance ?? { source: null, line: null, text: '', at: null },
    ...(over.extra || {}),
  };
}

function aggregateStatus(tasks) {
  if (!tasks.length) return null;
  if (tasks.every((t) => t.status === 'done')) return 'done';
  if (tasks.some((t) => t.status === 'running')) return 'running';
  if (tasks.some((t) => t.status === 'blocked')) return 'blocked';
  return 'pending';
}

/**
 * 建树（不写盘）。返回 { tree, stats }。
 * 三源合并：registry.md 基线（有则用）+ 活实录 entries.jsonl（Agent 现写）+ 内置 21 条自举迭代。
 * registry.md 缺失时仍出树（自举 + 活实录），并在 tree.registry.available=false 里如实说明。
 */
export async function buildTree({
  env = process.env,
  registryMd = defaultRegistryPath(env),
  repo = repoPath(env),
  treeHomeDir = treeHome(env),
  // 活实录跟着"正在建的那棵树"走（不是进程级 treeHome）：测试/换 home 时不会误读真实仓库的 entries.jsonl。
  entriesHome = treeHomeDir,
  withGit = true,
  exec = null,
  now = new Date(),
} = {}) {
  const nodes = [];
  const add = (n) => { nodes.push(n); return n; };

  const regAbs = path.resolve(String(registryMd));
  // 产物相对路径的候选基：代码仓库本身（自举产物）、registry.md 所在目录（合同/产物列）、仓库上一级（CC_work 根）。
  const bases = [path.resolve(repo), path.dirname(regAbs), path.dirname(path.resolve(repo))];
  let registryInfo = { path: regAbs, available: false, bytes: 0, reason: 'not-found', stats: null, sections: [] };
  let records = [];
  let parseStats = { lines: 0, tableRows: 0, bullets: 0, plainBullets: 0, nestedMerged: 0, skipped: [], undone: 0 };
  let sections = [];
  let raw = null;
  try { raw = fs.readFileSync(regAbs, 'utf8'); } catch (e) {
    registryInfo.reason = e && e.code === 'ENOENT' ? 'not-found' : 'unreadable';
    registryInfo.detail = String((e && e.message) || e).slice(0, 200);
  }
  if (raw != null) {
    const parsed = parseRegistry(raw);
    records = parsed.records;
    parseStats = parsed.stats;
    sections = parsed.sections;
    registryInfo = { path: regAbs, available: true, bytes: Buffer.byteLength(raw), reason: null, stats: parseStats, sections: sections.map((s) => ({ title: s.title, date: s.date, line: s.line })) };
  }

  const repoGit = withGit ? await gitRef(repo, exec) : null;

  // 根
  const root = add(makeNode({
    id: 'root', parentId: null, type: 'root',
    title: '全部工作（registry.md + agent-link 自举）',
    status: null,
    createdAt: null,
    provenance: {
      source: registryInfo.available ? 'registry.md' : '（registry.md 不可读）',
      line: 1, text: '唯一事实来源 registry.md；根节点把所有项目串成一棵树', at: now.toISOString(),
    },
    extra: { children: [] },
  }));

  const projectNodes = new Map();     // name -> node
  const projectTasks = new Map();     // name -> task nodes
  const iterations = new Map();       // `${project}||${key}` -> node
  const taskNodes = [];
  const slugSeen = new Map();         // 去重用：同项目下同名轮次不能撞 id

  function projectNode(name, { git = null, createdAt = null, provenance = null } = {}) {
    if (projectNodes.has(name)) {
      const n = projectNodes.get(name);
      if (git && !n.git) n.git = git;
      return n;
    }
    let pid = `p:${slugify(name) || 'misc'}`;
    let n = 2;
    while (nodes.some((x) => x.id === pid)) pid = `p:${slugify(name) || 'misc'}-${n++}`;
    const node = add(makeNode({
      id: pid, parentId: 'root', type: 'project', title: name, status: null,
      createdAt, git, provenance: provenance || { source: 'registry.md', line: null, text: '', at: now.toISOString() },
      extra: { children: [] },
    }));
    root.children.push(node.id);
    projectNodes.set(name, node);
    projectTasks.set(name, []);
    return node;
  }

  function iterationNode(project, { key, title, when, provenance, git = null }) {
    const mapKey = `${project}||${key}`;
    if (iterations.has(mapKey)) return iterations.get(mapKey);
    const pNode = projectNodes.get(project);
    let slug = slugify(`${title}`) || 'it';
    if (slugSeen.has(`${pNode.id}/${slug}`)) slug = `${slug}-${slugSeen.get(`${pNode.id}/${slug}`) + 1}`;
    slugSeen.set(`${pNode.id}/${slug}`, (slugSeen.get(`${pNode.id}/${slug}`) || 0) + 1);
    const node = add(makeNode({
      id: `${pNode.id}/i:${slug}`, parentId: pNode.id, type: 'iteration', title, status: null,
      createdAt: when || null, updatedAt: when || null, git,
      provenance: provenance || { source: 'registry.md', line: null, text: '', at: when || now.toISOString() },
      extra: { children: [] },
    }));
    pNode.children.push(node.id);
    iterations.set(mapKey, node);
    return node;
  }

  // 自举那支：数据来自 data/bootstrap.json（不入库）；读不到就不建，发布版 clone 下来是空树。
  let alNode = null;
  if (BOOTSTRAP && BOOTSTRAP.items.length) {
    const bp = BOOTSTRAP.projectName;
    const base = BOOTSTRAP.base ?? Date.parse('2026-01-01T00:00:00Z');
    alNode = projectNode(bp, {
      git: repoGit, createdAt: new Date(base).toISOString(),
      provenance: { source: '自举回填（data/bootstrap.json，数据外置）', line: null, text: `仓库 ${repo}；${BOOTSTRAP.items.length} 条回填，时间戳按刻度排（不是当时实时记录）`, at: now.toISOString() },
    });
    BOOTSTRAP.items.forEach(([title, artifact, note], i) => {
      const when = new Date(base + i * BOOTSTRAP_STEP_MS).toISOString();
      const cat = title.includes('｜') ? title.split('｜')[0] : '其他';
      const it = iterationNode(bp, {
        key: `cat:${cat}`, title: cat, when, git: repoGit,
        provenance: { source: '自举回填', line: null, text: `分类=${cat}（回填，时间戳非实时）`, at: when },
      });
      const taskId = `${it.id}/t:${i + 1}`;
      const evidence = artifact ? artifactEvidence(artifact, { bases }) : null;
      const task = add(makeNode({
        id: taskId, parentId: it.id, type: 'task', title: title.replace(/^[^｜]+｜/, ''),
        status: 'done', assignee: BOOTSTRAP.owner, createdBy: BOOTSTRAP.owner, createdAt: when, updatedAt: when,
        artifacts: evidence ? [evidence] : [],
        provenance: { source: '自举回填｜' + note, line: null, text: note, at: when },
        extra: { children: [], evidence },
      }));
      it.children.push(task.id);
      taskNodes.push(task);
      projectTasks.get(bp).push(task);
      if (evidence && evidence.exists) {
        addArtifactNode(add, task, evidence, { when, source: '本仓库现读' });
      }
    });
  }

  // registry 记录：按 initiative → 轮次 → 任务
  const order = new Map(PROJECT_ORDER.map((n, i) => [n, i]));
  const recordsSorted = records.slice().sort((a, b) => (a.line || 0) - (b.line || 0));
  for (const rec of recordsSorted) {
    const project = initiativeFor({ id: rec.id, title: rec.title, section: rec.section, text: `${rec.title} ${rec.text}` });
    projectNode(project, {
      createdAt: rec.when,
      provenance: { source: 'registry.md', line: rec.line, text: rec.text.slice(0, 200), at: rec.when || now.toISOString() },
    });
    const round = roundOf(rec);
    const it = iterationNode(project, {
      key: round.key, title: round.title, when: round.when,
      provenance: { source: 'registry.md', line: rec.line, text: rec.kind === 'row' ? `主任务表·${rec.id}` : `分节「${rec.section}」`, at: round.when || now.toISOString() },
    });
    const taskId = `${it.id}/t:L${rec.line}`;
    const evidence = rec.artifact ? artifactEvidence(rec.artifact, { bases }) : null;
    const task = add(makeNode({
      id: taskId, parentId: it.id, type: 'task', title: rec.title,
      status: rec.status, assignee: rec.assignee, createdBy: 'registry.md',
      createdAt: rec.when, updatedAt: rec.when,
      artifacts: evidence ? [evidence] : [],
      provenance: {
        source: 'registry.md', line: rec.line,
        text: (rec.subSection ? `〔${rec.subSection}〕` : '') + ((rec.subNotes || []).length
          ? `${rec.text}\n子条目：` + rec.subNotes.map((s) => `L${s.line} ${s.text}`).join('\n')
          : rec.text),
        at: rec.when,
      },
      extra: {
        children: [], stage: rec.stage, role: rec.role, sessionId: rec.sid, verifier: rec.verifier,
        contract: rec.contract, root: rec.root, product: rec.product, evidence, subNotes: rec.subNotes || [],
      },
    }));
    it.children.push(task.id);
    taskNodes.push(task);
    projectTasks.get(project).push(task);
    if (evidence && evidence.exists) addArtifactNode(add, task, evidence, { when: rec.when, source: '产物路径现读' });
  }

  // ---------- 活实录：entries.jsonl（Agent 写一笔 → 这里并进树）----------
  const entriesAbs = entriesPath(entriesHome);
  let entriesRaw = null;
  let entriesInfo = { path: entriesAbs, available: false, reason: 'not-found', bytes: 0, lines: 0, records: 0, folded: 0, bad: [] };
  try { entriesRaw = fs.readFileSync(entriesAbs, 'utf8'); } catch (e) {
    entriesInfo.reason = e && e.code === 'ENOENT' ? 'not-found' : 'unreadable';
    if (entriesInfo.reason !== 'not-found') entriesInfo.detail = String((e && e.message) || e).slice(0, 200);
  }
  let folded = [];
  if (entriesRaw != null) {
    const parsedEntries = parseEntries(entriesRaw);
    folded = foldEntries(parsedEntries.records);
    entriesInfo = {
      path: entriesAbs, available: true, reason: null, bytes: Buffer.byteLength(entriesRaw),
      lines: parsedEntries.lines, records: parsedEntries.records.length, folded: folded.length, bad: parsedEntries.bad.slice(0, 50), badCount: parsedEntries.bad.length,
    };
  }

  const alias = new Map();            // entry.id -> 实际节点 id（按标题去重时记别名，parentId 靠它对齐）
  const statusOfEntry = (s) => (TASK_STATUSES.includes(s) ? s : (s ? mapStatus(s) : 'pending'));
  const entryProv = (entry, line, fallbackAt) => ({
    source: (entry.provenance && entry.provenance.source) || 'agent',
    line: null,
    text: (entry.provenance && entry.provenance.text) || '',
    at: entry.at || fallbackAt,
    who: (entry.provenance && entry.provenance.who) || entry.createdBy || null,
    entryId: entry.id,
    entryLine: line,
  });

  // ---------- orphan 报告（G-TREE-03，只观测不改行为）----------
  // 自动建项目/兜底轮次/尾部追加这些既有行为一律保留；这里只把「父引用找不到」与
  // 「DFS 从 root 到不了」两类事实记进批次报告，供 tree.json / GET /api/tree 读取。
  const orphanItems = [];
  const orphanSeen = new Set();
  const reportOrphan = (item) => {
    const key = item.reason === 'unreachable'
      ? `unreachable|${item.id}`
      : `parent_missing|${item.entryId || item.id}`;
    if (orphanSeen.has(key)) return;
    orphanSeen.add(key);
    orphanItems.push({
      id: item.id ?? null,
      type: item.type ?? null,
      title: item.title ?? null,
      reason: item.reason,
      parentId: item.parentId ?? null,
      entryId: item.entryId ?? null,
      line: Number.isFinite(item.line) ? item.line : null,
    });
  };

  // 条目父引用解析：先看别名表（标题去重后的真实节点 id），再看节点表。
  function resolveEntryParent(entry) {
    const raw = entry && entry.parentId != null && entry.parentId !== '' ? cell(entry.parentId) : '';
    if (!raw) return { raw: null, node: null };
    const ref = alias.get(raw) || raw;
    return { raw, node: nodes.find((x) => x.id === ref) || null };
  }

  // 父引用找不到时照旧走兜底（自动建项目/轮次），但把这件事记进 orphan 报告。
  function reportMissingParent(entry, line, lookup) {
    if (!lookup.raw || lookup.node) return;
    reportOrphan({
      id: String(entry.id),
      type: entry.type || null,
      title: cell(entry.title) || null,
      reason: 'parent_missing',
      parentId: lookup.raw,
      entryId: String(entry.id),
      line,
    });
  }

  function uniqueNodeId(preferred, fallbackPrefix) {
    if (preferred && !nodes.some((x) => x.id === preferred)) return preferred;
    const base = fallbackPrefix || preferred || 'e:live';
    let nid = base;
    let k = 2;
    while (nodes.some((x) => x.id === nid)) nid = `${base}-${k++}`;
    return nid;
  }

  function projectByTitle(title) {
    const t = cell(title);
    if (!t) return null;
    for (const p of projectNodes.values()) if (p.title === t) return p;
    return null;
  }

  // 条目项目：标题已有同名项目就并进去（不造第二个同名项目），否则按条目 id 建。
  function ensureProjectForEntry(entry, line) {
    const title = cell(entry.title) || '未命名项目';
    const exist = projectByTitle(title);
    if (exist) { alias.set(entry.id, exist.id); return exist; }
    const when = entry.at || now.toISOString();
    const nid = uniqueNodeId(String(entry.id).startsWith('p:') ? entry.id : null, `p:${slugify(title) || 'misc'}`);
    const node = add(makeNode({
      id: nid, parentId: 'root', type: 'project', title, status: null,
      createdAt: when, updatedAt: when, git: null, artifacts: [], live: true, entryId: entry.id,
      owner: entry.owner ?? null, evidenceRef: entry.evidenceRef ?? null, retention: entry.retention ?? null,
      provenance: entryProv(entry, line, now.toISOString()),
      extra: { children: [], live: true, entryId: entry.id, ...(entry.gitPath ? { gitPath: entry.gitPath } : {}), ...(entry.git ? { git: entry.git } : {}) },
    }));
    root.children.push(node.id);
    if (!projectNodes.has(title)) { projectNodes.set(title, node); projectTasks.set(title, []); }
    alias.set(entry.id, node.id);
    return node;
  }

  // 条目轮次：父项目下已有同标题轮次就并入，否则建（id 用条目 id，保证子任务 parentId 能对上）。
  function ensureIterationForEntry(entry, line) {
    const parentLookup = resolveEntryParent(entry);
    reportMissingParent(entry, line, parentLookup);
    let pNode = parentLookup.node;
    if (!pNode && entry.project) pNode = projectByTitle(entry.project);
    if (pNode && pNode.type === 'iteration') pNode = nodes.find((x) => x.id === pNode.parentId) || null;
    if (!pNode || pNode.type !== 'project') {
      pNode = ensureProjectForEntry({ id: `p:live-${slugify(entry.project || 'misc') || 'misc'}`, type: 'project', title: cell(entry.project) || '活实录（未指定项目）', parentId: 'root', at: entry.at, provenance: entry.provenance }, line);
    }
    const title = cell(entry.title) || '活实录';
    const exist = nodes.find((n) => n.parentId === pNode.id && n.type === 'iteration' && n.title === title);
    if (exist) { alias.set(entry.id, exist.id); return exist; }
    const when = entry.at || now.toISOString();
    const nid = uniqueNodeId(entry.id, `${pNode.id}/i:${slugify(title) || 'it'}`);
    const node = add(makeNode({
      id: nid, parentId: pNode.id, type: 'iteration', title, status: null,
      createdAt: when, updatedAt: when, artifacts: [], live: true, entryId: entry.id,
      owner: entry.owner ?? null, evidenceRef: entry.evidenceRef ?? null, retention: entry.retention ?? null,
      provenance: entryProv(entry, line, now.toISOString()),
      extra: { children: [], live: true, entryId: entry.id },
    }));
    pNode.children.push(node.id);
    iterations.set(`${pNode.title}||entry:${entry.id}`, node);
    alias.set(entry.id, node.id);
    return node;
  }

  function liveEvidence(entry) {
    return (Array.isArray(entry.artifacts) ? entry.artifacts : [])
      .slice(0, 20)
      .map((raw) => artifactEvidence(raw, { bases }))
      .filter(Boolean);
  }

  function addLiveArtifactNode(task, evidence, when, idx) {
    const isSkill = SKILL_FILE_RE.test(evidence.path || '');
    const node = add(makeNode({
      id: `${task.id}/a:live${idx}`, parentId: task.id, type: isSkill ? 'skill' : 'artifact',
      title: isSkill ? `技能 · ${path.basename(path.dirname(evidence.path))}` : path.basename(evidence.path),
      status: null, createdAt: when, updatedAt: when,
      artifacts: [evidence],
      links: [{ type: isSkill ? 'skill-of' : 'artifact-of', to: task.id }],
      provenance: { source: '活实录产物现读', line: null, text: evidence.path, at: when },
      extra: { children: [] },
    }));
    task.children.push(node.id);
    return node;
  }

  let liveEntriesApplied = 0;
  for (const slot of folded) {
    const entry = slot.entry;
    const when = entry.at || now.toISOString();
    const resolvedId = alias.get(entry.id) || entry.id;
    const existing = nodes.find((x) => x.id === resolvedId);

    if (existing) {
      // 更新已有节点（registry 基线 / 自举 / 之前的活实录）：最后状态覆盖，历史留全量事件。
      if (entry.title) existing.title = cell(entry.title) || existing.title;
      if (entry.status != null) existing.status = statusOfEntry(entry.status);
      if (entry.assignee !== undefined) existing.assignee = entry.assignee ?? null;
      // 一等字段跟折叠语义一致：条目里带了才覆盖（含显式 null 清空），没带就保留旧值。
      if (entry.owner !== undefined) existing.owner = entry.owner ?? null;
      if (entry.evidenceRef !== undefined) existing.evidenceRef = entry.evidenceRef ?? null;
      if (entry.retention !== undefined) existing.retention = entry.retention ?? null;
      if (entry.createdBy && !existing.createdBy) existing.createdBy = entry.createdBy;
      if (entry.delivery !== undefined) existing.delivery = entry.delivery;
      if (entry.acceptance !== undefined) existing.acceptance = entry.acceptance;
      existing.updatedAt = when;
      existing.live = true;
      existing.entryId = entry.id;
      existing.history = slot.events;
      const ev = liveEvidence(entry);
      if (ev.length) existing.artifacts = ev;
      liveEntriesApplied += 1;
      continue;
    }

    if (entry.type === 'project') { ensureProjectForEntry(entry, slot.lastLine); liveEntriesApplied += 1; continue; }
    if (entry.type === 'iteration') { ensureIterationForEntry(entry, slot.lastLine); liveEntriesApplied += 1; continue; }

    // task：没有轮次就先补一个（entry.iteration 给标题；缺省「活实录」）
    const parentLookup = resolveEntryParent(entry);
    reportMissingParent(entry, slot.lastLine, parentLookup);
    let parent = parentLookup.node;
    if (!parent && entry.project) parent = projectByTitle(entry.project);
    if (!parent || parent.type === 'project') {
      parent = ensureIterationForEntry({
        id: `${entry.id}/it`, type: 'iteration', parentId: parent ? parent.id : null,
        project: entry.project || (parent ? parent.title : null), title: entry.iteration || '活实录',
        at: entry.at, provenance: entry.provenance,
      }, slot.lastLine);
    }
    const evidence = liveEvidence(entry);
    const task = add(makeNode({
      id: uniqueNodeId(entry.id, `${parent.id}/t:${slugify(entry.title) || 'task'}`),
      parentId: parent.id, type: 'task',
      title: cell(entry.title) || '(未命名任务)',
      status: statusOfEntry(entry.status), assignee: entry.assignee ?? null, createdBy: entry.createdBy ?? null,
      // 派单会话：回执按它定向（多会话实例否则 AMBIGUOUS_RECIPIENT 发不出去）。
      creatorSessionId: entry.creatorSessionId ?? null,
      owner: entry.owner ?? null, evidenceRef: entry.evidenceRef ?? null, retention: entry.retention ?? null,
      createdAt: slot.events[0] ? slot.events[0].at : when, updatedAt: when,
      artifacts: evidence,
      provenance: entryProv(entry, slot.lastLine, now.toISOString()),
      extra: {
        children: [], evidence: evidence[0] || null,
        live: true, entryId: entry.id, history: slot.events,
        ...(entry.project ? { project: cell(entry.project) } : {}),
        ...(entry.iteration ? { iteration: cell(entry.iteration) } : {}),
        ...(entry.delivery ? { delivery: entry.delivery } : {}),
        ...(entry.acceptance ? { acceptance: entry.acceptance } : {}),
      },
    }));
    parent.children.push(task.id);
    taskNodes.push(task);
    const taskProject = nodes.find((x) => x.id === parent.parentId);
    if (taskProject && projectTasks.has(taskProject.title)) projectTasks.get(taskProject.title).push(task);
    evidence.forEach((ev, i) => { if (ev.exists) addLiveArtifactNode(task, ev, when, i); });
    liveEntriesApplied += 1;
  }

  // 活实录是 append-only：父条目可能晚于子条目追加。前述兜底保持既有挂载行为不变，
  // 但全部条目处理完后必须按最终节点表复核 parent_missing；父已存在就不能继续报隔离。
  for (let i = orphanItems.length - 1; i >= 0; i -= 1) {
    const item = orphanItems[i];
    if (item.reason !== 'parent_missing') continue;
    const parentId = alias.get(item.parentId) || item.parentId;
    if (parentId && nodes.some((node) => node.id === parentId)) {
      orphanItems.splice(i, 1);
      orphanSeen.delete(`parent_missing|${item.entryId || item.id}`);
    }
  }

  // ---------- file-events → 树（G-TREE-01 / T2a）：只读投影 ----------
  // 一个「已完成且 manifest 可核验」的批次 = 一个 artifact 节点（id `fe:<batchId>`），不建逐文件节点。
  // 只读：这里绝不写 batches.jsonl / events.jsonl / entries.jsonl，也不建目录。
  // 放在活实录折叠之后：批次的 taskId 要能命中已建好的任务节点。
  // 用动态 import 避开 tree.mjs ⇄ file-events.mjs 的 ESM 静态循环（file-events 静态 import 了 treeHome）。
  // 断点续推材料：上一份 tree.json 的 fileEvents（watermark + 已消耗摘要）。读不到/字段不齐 → 全量（plan 兜底）。
  // 外来 tree.json（别的 TREE_HOME）会过不了前缀指纹，自然退全量，无需额外判断。
  const prevTreeJson = readTreeJsonQuiet(path.join(treeHomeDir, 'tree.json'));
  const feResume = prevTreeJson && prevTreeJson.fileEvents && prevTreeJson.fileEvents.watermark
    ? { watermark: prevTreeJson.fileEvents.watermark, report: prevTreeJson.fileEvents }
    : null;
  const fileEvents = await projectFileEvents({
    treeHomeDir, repo, nodes, add, makeNode, alias, now, resume: feResume,
  });

  function addArtifactNode(addFn, task, evidence, { when, source }) {
    const isSkill = SKILL_FILE_RE.test(evidence.path || '');
    const node = addFn(makeNode({
      id: `${task.id}/a:0`, parentId: task.id, type: isSkill ? 'skill' : 'artifact',
      title: isSkill ? `技能 · ${path.basename(path.dirname(evidence.path))}` : path.basename(evidence.path),
      status: null, createdAt: when, updatedAt: when,
      artifacts: [evidence],
      links: [{ type: isSkill ? 'skill-of' : 'artifact-of', to: task.id }],
      provenance: { source, line: null, text: evidence.path, at: when },
      extra: { children: [] },
    }));
    task.children.push(node.id);
    return node;
  }

  // agent-link-dev 技能节点：只在自举项目存在时建（发布版无自举数据 → 无此技能、无我们的名字）。
  if (alNode) {
    const skillAbs = path.join(repo, '.qoder', 'skills', 'agent-link-dev', 'SKILL.md');
    const skillEv = artifactEvidence(skillAbs);
    const skillNode = add(makeNode({
      id: `${alNode.id}/s:agent-link-dev`, parentId: alNode.id, type: 'skill',
      title: 'agent-link-dev（技能·绑定本仓库 git）', status: null,
      assignee: BOOTSTRAP.owner, createdBy: BOOTSTRAP.owner,
      createdAt: new Date(BOOTSTRAP.base ?? Date.now()).toISOString(),
      updatedAt: skillEv && skillEv.exists ? skillEv.mtime : null,
      git: repoGit, artifacts: skillEv ? [skillEv] : [],
      links: [{ type: 'skill-of', to: alNode.id }, { type: 'binds-repo', to: alNode.id }],
      provenance: { source: '本仓库现读 .qoder/skills/agent-link-dev/SKILL.md', line: null, text: skillAbs, at: now.toISOString() },
      extra: { children: [] },
    }));
    alNode.children.push(skillNode.id);
    alNode.links.push({ type: 'skill', to: skillNode.id });
  }

  // 跨项目产物引用：同一个真实文件被多处引用时互相连一条（只连真存在的路径，不猜）。
  const byPath = new Map();
  for (const t of taskNodes) {
    const ev = (t.artifacts || []).find((a) => a && a.exists && a.path);
    if (!ev) continue;
    const key = path.normalize(ev.path).toLowerCase();
    if (!byPath.has(key)) byPath.set(key, []);
    byPath.get(key).push(t);
  }
  let crossLinks = 0;
  for (const list of byPath.values()) {
    if (list.length < 2) continue;
    for (const a of list) for (const b of list) {
      if (a === b) continue;
      a.links.push({ type: 'shares-artifact', to: b.id });
      crossLinks += 1;
    }
  }

  // 项目/轮次的状态与计数（聚合值，标 derived，不当原始事实）
  const countsByProject = new Map();
  for (const [name, list] of projectTasks) {
    const bs = byStatusOf(list);
    const pNode = projectNodes.get(name);
    pNode.status = aggregateStatus(list);
    pNode.statusDerived = true;
    pNode.counts = { iterations: pNode.children.length, tasks: list.length, ...bs };
    countsByProject.set(name, bs);
    for (const itId of pNode.children) {
      const it = nodes.find((x) => x.id === itId);
      if (!it || it.type !== 'iteration') continue;
      const kids = it.children.map((cid) => nodes.find((x) => x.id === cid)).filter(Boolean);
      // 轮次的「任务数/状态」只认 type=task 的子节点：T2a 起 file-events 投影的 artifact
      // 也可能直接挂在轮次下（无 taskId 的兜底），不能把产物节点算成任务、也不能让它把
      // 轮次状态从 done 拉回 pending（artifact.status=null）。
      const taskKids = kids.filter((k) => k.type === 'task');
      it.status = aggregateStatus(taskKids);
      it.statusDerived = true;
      it.counts = { tasks: taskKids.length, ...byStatusOf(taskKids) };
    }
  }

  // 项目排序：任务书清单顺序优先，其余按名字排。
  const pList = [...projectNodes.values()];
  pList.sort((a, b) => {
    const ia = order.has(a.title) ? order.get(a.title) : 999;
    const ib = order.has(b.title) ? order.get(b.title) : 999;
    if (ia !== ib) return ia - ib;
    return a.title.localeCompare(b.title, 'zh');
  });

  // 顶层分组：先分主次，再谈数量。
  //   主线 = 正在推进/待办/卡住（状态由任务聚合而来）
  //   已收束 = 全部完成
  //   资料/杂项 = 未归类、备注类、没有任何任务的条目（它们不是项目，不该和项目平级）
  const GROUP_DEFS = [
    { kind: 'main', id: 'g:main', title: '主线（正在推进）' },
    { kind: 'done', id: 'g:done', title: '已收束' },
    { kind: 'archive', id: 'g:archive', title: '资料 / 杂项' },
  ];
  const groupKindOf = (p) => {
    const title = String(p.title || '');
    const tasks = (p.counts && p.counts.tasks) || 0;
    if (tasks === 0 || /其他记录|未归类|会活备注|备注|杂项/.test(title)) return 'archive';
    if (p.status === 'running' || p.status === 'pending' || p.status === 'blocked') return 'main';
    return 'done';
  };
  const buckets = new Map(GROUP_DEFS.map((g) => [g.kind, []]));
  for (const p of pList) buckets.get(groupKindOf(p)).push(p);
  const groupNodes = [];
  for (const def of GROUP_DEFS) {
    const list = buckets.get(def.kind);
    if (!list.length) continue;
    const tasks = list.reduce((sum, p) => sum + ((p.counts && p.counts.tasks) || 0), 0);
    const node = add(makeNode({
      id: def.id, parentId: 'root', type: 'group',
      title: `${def.title} · ${list.length} 个项目`, status: null, createdAt: null,
      provenance: { source: 'derived', line: null, text: '按项目状态与任务数分组（main / done / archive）', at: now.toISOString() },
      extra: { children: list.map((p) => p.id) },
    }));
    node.groupKind = def.kind;
    node.counts = { projects: list.length, tasks };
    for (const p of list) p.parentId = def.id;
    groupNodes.push(node);
  }
  root.children = groupNodes.map((g) => g.id);

  // 深度优先排序：父先子后，组先项目后；不依赖 id 路径。
  const orderById = new Map(nodes.map((n) => [n.id, n]));
  const ordered = [];
  const seenOrder = new Set();
  const visit = (id) => {
    if (seenOrder.has(id)) return;
    const n = orderById.get(id);
    if (!n) return;
    seenOrder.add(id);
    ordered.push(n);
    for (const cid of n.children || []) visit(cid);
  };
  visit('root');
  // 观测：DFS 从 root 到不了的节点（既有行为是原样追加到结果尾部，这里不改追加，只记报告）。
  const unreachableNodes = nodes.filter((n) => !seenOrder.has(n.id));
  for (const n of unreachableNodes) {
    const prov = n.provenance || {};
    reportOrphan({
      id: n.id, type: n.type, title: n.title || null, reason: 'unreachable',
      parentId: n.parentId ?? null, entryId: prov.entryId || null, line: prov.entryLine ?? prov.line ?? null,
    });
  }
  for (const n of nodes) if (!seenOrder.has(n.id)) ordered.push(n);
  nodes.length = 0;
  nodes.push(...ordered);

  const orphansByReason = orphanItems.reduce((acc, it) => {
    acc[it.reason] = (acc[it.reason] || 0) + 1;
    return acc;
  }, {});
  const orphans = {
    count: orphanItems.length,
    byReason: orphansByReason,
    items: orphanItems.slice(0, ORPHAN_ITEM_CAP),
    truncated: orphanItems.length > ORPHAN_ITEM_CAP,
    cap: ORPHAN_ITEM_CAP,
  };

  // Explicit derived-view quarantine: retain every node and its historical parentId.
  // Restoring the parent makes this report disappear on the next rebuild; no file is moved or deleted.
  const quarantineItems = orphanItems.map((item) => ({
    ...item,
    originalParentId: item.parentId ?? null,
    quarantineId: `quarantine:${item.reason}:${item.entryId || item.id}`,
  }));
  for (const item of quarantineItems) {
    const node = nodes.find((n) => n.id === item.id);
    if (node) node.quarantine = {
      reason: item.reason, originalParentId: item.originalParentId,
      entryId: item.entryId, quarantineId: item.quarantineId,
    };
  }
  const quarantine = {
    count: quarantineItems.length,
    items: quarantineItems.slice(0, ORPHAN_ITEM_CAP),
    truncated: quarantineItems.length > ORPHAN_ITEM_CAP,
    cap: ORPHAN_ITEM_CAP,
    note: '派生视图隔离；不移动/删除用户文件，不改写历史 entries 或 parentId；父恢复后解除。',
  };

  const byStatus = byStatusOf(taskNodes);
  // 无归属批次只放指针和计数，不放全量：它们按扫描频率增长，全量会让树文件跟着涨。
  const unmountedView = fileEvents.unmounted.slice(0, ORPHAN_ITEM_CAP);
  const fileEventsView = {
    ...fileEvents,
    unmounted: unmountedView,
    unmountedCount: fileEvents.unmounted.length,
    unmountedTruncated: fileEvents.unmounted.length > unmountedView.length,
  };
  const tree = {
    version: TREE_VERSION,
    generatedAt: now.toISOString(),
    treeHome: treeHomeDir,
    registry: registryInfo,
    entries: entriesInfo,
    orphans,
    quarantine,
    fileEvents: fileEventsView,
    repo: { path: repo, git: repoGit },
    counts: {
      total: nodes.length,
      groups: nodes.filter((n) => n.type === 'group').length,
      projects: pList.length,
      iterations: nodes.filter((n) => n.type === 'iteration').length,
      tasks: taskNodes.length,
      done: byStatus.done,
      artifacts: nodes.filter((n) => n.type === 'artifact').length,
      skills: nodes.filter((n) => n.type === 'skill').length,
      links: nodes.reduce((n, x) => n + (x.links ? x.links.length : 0), 0),
      crossArtifactLinks: crossLinks,
      liveEntries: entriesInfo.folded || 0,
      liveApplied: liveEntriesApplied,
      orphans: orphanItems.length,
      quarantine: quarantineItems.length,
      fileEventBatches: fileEvents.projected,
      fileEventBatchesRead: fileEvents.batchesRead,
      fileEventBatchesSkipped: fileEvents.skipped.length,
      fileEventBatchesUnmounted: fileEvents.unmounted.length,
      byStatus,
    },
    roots: ['root'],
    nodes,
  };
  return { tree, stats: parseStats };
}

// G-TREE-07：源未变直接复用；只有 entries 变化才补明确节点，其余变化全量重建。
// 调用方可在同一 TREE_HOME 锁内调用（文件锁可重入），也可直接调用，由本函数独占写事务。
export async function buildTreeCurrent(options = {}) {
  const home = path.resolve(options.treeHomeDir || treeHome(options.env));
  return withTreeWriteLock(home, async () => {
    const previousTree = readTreeJsonQuiet(path.join(home, 'tree.json'));
    let current = await inspectTreeSource({
      home,
      registryMd: options.registryMd || defaultRegistryPath(options.env),
      repo: options.repo || repoPath(options.env),
      previousTree,
      withGit: options.withGit !== false,
      artifactEvidence,
      gitRef,
    });
    const previousFingerprint = previousTree && previousTree.source
      ? crypto.createHash('sha256').update(JSON.stringify(previousTree.source)).digest('hex')
      : null;
    if (previousTree && previousTree.sourceFingerprint === current.fingerprint
      && previousFingerprint === current.fingerprint
      && previousTree.version === TREE_VERSION
      && Array.isArray(previousTree.nodes)
      && previousTree.counts && previousTree.counts.total === previousTree.nodes.length) {
      return { tree: previousTree, stats: null, mode: 'skipped', reason: 'source-unchanged', changes: 0 };
    }
    const built = await buildTree({ ...options, treeHomeDir: home, entriesHome: home });
    // 首建后补采重建发现的产物（如内置技能），避免下一次把“新发现路径”误判成源变化。
    current = await inspectTreeSource({
      home,
      registryMd: options.registryMd || defaultRegistryPath(options.env),
      repo: options.repo || repoPath(options.env),
      previousTree: built.tree,
      withGit: options.withGit !== false,
      artifactEvidence,
      gitRef,
    });
    built.tree.source = current.source;
    built.tree.sourceFingerprint = current.fingerprint;
    const plan = planTreePatch(previousTree, built.tree, previousTree && previousTree.source, current.source);
    if (plan.mode === 'patch') {
      return { tree: applyTreePatch(previousTree, built.tree, plan), stats: built.stats, mode: 'patch', reason: plan.reason, changes: plan.changes.length };
    }
    return { tree: built.tree, stats: built.stats, mode: 'full', reason: plan.reason, changes: (plan.changes || []).length };
  });
}

// ---------- file-events → 树投影（G-TREE-01 / T2a，只读）----------
//
// 边界（与 file-events.mjs 的写边界互补，谁都不越界）：
//   · 只读 `TREE_HOME/agent-file-events/batches.jsonl` + `events.jsonl`，从不 append/写入这两本账；
//   · 一个批次 = 一个 artifact 节点（id `fe:<batchId>`），不建逐文件节点；详情留在账本，树里只放指针；
//   · 只投影「已完成且 manifest 可核验」的批次；其余一律跳过并把原因写进 tree.fileEvents.skipped。

// 跳过原因（只读判定，不建节点；新增原因必须同时更新 docs/TREE-SPEC.md §4）。
export const FILE_EVENT_SKIP_REASONS = Object.freeze([
  'batches_ledger_corrupt', // batches.jsonl 有坏行：折叠结果不可信，整批不投影
  'not_completed',          // status !== 'completed' 或没有 close 行（open/partial/failed/interrupted）
  'event_count_mismatch',   // close.eventCount ≠ 现读该批 file_event 行数
  'events_corrupt',         // events.jsonl 坏行数比关闭时记录的 corruptEvents 多（关闭后又坏了，无法归因）
  'manifest_missing',       // evidenceRef 为空 / 解析不到 / 文件不存在
  'manifest_unreadable',    // evidenceRef 指向的不是普通文件或读失败
  'id_taken',               // `fe:<batchId>` 已被别的类型节点占用（防御性，正常不会发生）
]);

// ---------- 断点续推（watermark）：已消耗前缀指纹，证明得了才增量，证不了就全量 ----------
//
// 设计（docs/TREE-SPEC.md §4 增量投影）：
//   · tree.json 留 watermark = 两本账「完整行前缀」的指纹（以最后一个 '\n' 为界，截断残行不进指纹）；
//   · 下次重建先 planFileEventsResume 判 incremental/full，再逐字节核前缀哈希；
//   · 关批时刻其全部事件 seq ≤ 当时最大 seq（recordFileEvent 拒 BATCH_CLOSED + 同一 TREE_HOME 锁串行），
//     所以旧批事件不可能落在已消耗前缀之外——前缀指纹核得上 ⇒ 上一份 fe 摘要仍然为真；
//   · 任何证不了的状态（前缀缩了/哈希不符/账本没了/坏行/manifest 漂移）一律退回全量重投影：
//     bytes 证明不了的绝不覆盖，也绝不带着旧摘要续推。
export const FILE_EVENTS_WATERMARK_VERSION = 'fe-watermark-v1';

// 流式读一个文件：整文件 bytes/sha256 + 「完整行前缀」（最后一个 '\n' 为界）的 bytes/sha256。
// 末行截断（写一半崩溃的残行）不进前缀；空文件两个前缀都按空串哈希。
function ledgerPrefixFingerprint(abs) {
  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) return { exists: false, reason: 'not-a-file' };
    const hash = crypto.createHash('sha256');
    let bytes = 0, lastNl = -1;
    const fd = fs.openSync(abs, 'r');
    try {
      const buf = Buffer.alloc(256 * 1024);
      for (;;) {
        const n = fs.readSync(fd, buf, 0, buf.length, bytes);
        if (n <= 0) break;
        hash.update(buf.subarray(0, n));
        for (let i = n - 1; i >= 0; i -= 1) { if (buf[i] === 10) { lastNl = bytes + i; break; } }
        bytes += n;
      }
    } finally { try { fs.closeSync(fd); } catch { /* 已关 */ } }
    const completeBytes = lastNl + 1;
    // digest 只能取一次（第二次 digest 已终结的 hash 会抛 ERR_CRYPTO_HASH_FINALIZED）：
    // 文件以换行结尾时整文件哈希=前缀哈希，直接复用；有残行时整文件哈希在前缀二次读取后补取。
    let wholeSha256 = null;
    let completeSha256;
    if (completeBytes === bytes) {
      completeSha256 = hash.digest('hex');
      wholeSha256 = completeSha256;
    } else {
      const ph = crypto.createHash('sha256');
      const fd2 = fs.openSync(abs, 'r');
      try {
        const buf = Buffer.alloc(256 * 1024);
        let done = 0;
        while (done < completeBytes) {
          const want = Math.min(buf.length, completeBytes - done);
          const n = fs.readSync(fd2, buf, 0, want, done);
          if (n <= 0) break;
          ph.update(buf.subarray(0, n));
          done += n;
        }
      } finally { try { fs.closeSync(fd2); } catch { /* 已关 */ } }
      completeSha256 = ph.digest('hex');
      wholeSha256 = hash.digest('hex');
    }
    return { exists: true, bytes, sha256: wholeSha256, completeBytes, completeSha256 };
  } catch (e) {
    return { exists: false, reason: String((e && e.code) || (e && e.message) || e).slice(0, 120) };
  }
}

// 现算两本账的水位。batches 不存在 → null（没有可续推的东西）；events 可缺。
export function computeFileEventsWatermark(treeHomeDir) {
  const dir = path.join(treeHomeDir, 'agent-file-events');
  const batches = ledgerPrefixFingerprint(path.join(dir, 'batches.jsonl'));
  if (!batches.exists) return null;
  const fp = (f) => ({ bytes: f.bytes, sha256: f.sha256, completeBytes: f.completeBytes, completeSha256: f.completeSha256 });
  const events = ledgerPrefixFingerprint(path.join(dir, 'events.jsonl'));
  return {
    v: FILE_EVENTS_WATERMARK_VERSION,
    batches: fp(batches),
    events: events.exists ? fp(events) : null,
    takenAt: new Date().toISOString(),
  };
}

// 纯规划器：只看 watermark / 当前尺寸 / 上一份报告，不碰盘。reason 确定性枚举，测试单点可断言。
export function planFileEventsResume({ watermark, sizes = {}, report = null } = {}) {
  if (!watermark || typeof watermark !== 'object') return { mode: 'full', reason: 'no-previous' };
  if (watermark.v !== FILE_EVENTS_WATERMARK_VERSION
    || !watermark.batches || typeof watermark.batches !== 'object'
    || !Number.isInteger(watermark.batches.completeBytes) || typeof watermark.batches.completeSha256 !== 'string') {
    return { mode: 'full', reason: 'watermark-invalid' };
  }
  if (!sizes || !Number.isInteger(sizes.batches)) return { mode: 'full', reason: 'ledger-missing' };
  if (sizes.batches < watermark.batches.completeBytes) return { mode: 'full', reason: 'prefix-shrunk' };
  if (watermark.events) {
    if (!Number.isInteger(sizes.events)) return { mode: 'full', reason: 'ledger-missing' };
    if (sizes.events < watermark.events.completeBytes) return { mode: 'full', reason: 'prefix-shrunk' };
  }
  // unmounted（新）与 unmountedTask（旧树）任一在即可续推：旧快照仍能增量，退全量也无害。
  if (!report || !Array.isArray(report.items) || !Array.isArray(report.skipped)
    || !(Array.isArray(report.unmounted) || Array.isArray(report.unmountedTask))) {
    return { mode: 'full', reason: 'report-invalid' };
  }
  return { mode: 'incremental', reason: null };
}

// 运行时核验：已消耗前缀逐字节还在不在。任何一条不过都不许续推。
// 注意：不能用现读指纹的 completeSha256 直接比——文件增长后它覆盖的是新整文件；
// 必须对「恰好 [0, want.completeBytes)」做位置哈希，和关账时刻记录的指纹比。
function prefixSha256(abs, upto) {
  const ph = crypto.createHash('sha256');
  const fd = fs.openSync(abs, 'r');
  try {
    const buf = Buffer.alloc(256 * 1024);
    let done = 0;
    while (done < upto) {
      const want = Math.min(buf.length, upto - done);
      const n = fs.readSync(fd, buf, 0, want, done);
      if (n <= 0) break;
      ph.update(buf.subarray(0, n));
      done += n;
    }
    if (done < upto) return null;
  } finally { try { fs.closeSync(fd); } catch { /* 已关 */ } }
  return ph.digest('hex');
}

function verifyFileEventsPrefix({ treeHomeDir, watermark }) {
  const dir = path.join(treeHomeDir, 'agent-file-events');
  const checks = [{ file: path.join(dir, 'batches.jsonl'), want: watermark.batches }];
  if (watermark.events) checks.push({ file: path.join(dir, 'events.jsonl'), want: watermark.events });
  for (const { file, want } of checks) {
    const fp = ledgerPrefixFingerprint(file);
    if (!fp.exists) return { ok: false, reason: 'ledger-missing', detail: file };
    if (fp.bytes < want.completeBytes) return { ok: false, reason: 'prefix-shrunk', detail: file };
    const got = prefixSha256(file, want.completeBytes);
    if (got !== want.completeSha256) return { ok: false, reason: 'prefix-hash-mismatch', detail: file };
  }
  return { ok: true, reason: null, detail: null };
}

/**
 * 「批次 manifest 已验证」的判定（口径写死在这里，文档同步 docs/TREE-SPEC.md §4）：
 *   ① status === 'completed' 且关闭行存在；
 *   ② close.eventCount 等于现读该批 file_event 行数（幂等去重后口径一致）；
 *   ③ 现读 events.jsonl 坏行数不超过关闭时记录的 corruptEvents（等于批次没有新增坏行）；
 *   ④ evidenceRef 是非空路径；绝对路径直用，相对路径依次按 treeHomeDir、repo 解析；
 *      必须是存在且可读的普通文件，sha256 即 manifestSha256。
 * 任一条不过 → 跳过（不建节点、不伪造 manifestSha256）。
 */
function verifyFileEventBatch(batch, { treeHomeDir, repo, batchesCorrupt, readEvents, limit }) {
  if (batchesCorrupt > 0) {
    return { ok: false, reason: 'batches_ledger_corrupt', detail: `batches.jsonl 坏行 ${batchesCorrupt} 条，批次折叠不可信` };
  }
  if (batch.status !== 'completed' || !batch.close) {
    return { ok: false, reason: 'not_completed', detail: `status=${batch.status || '未知'}${batch.close ? '' : '（无关闭行）'}` };
  }
  const events = readEvents({ home: treeHomeDir, batchId: batch.batchId, limit });
  const matched = events && events.stats && Number.isInteger(events.stats.matched) ? events.stats.matched : 0;
  if (!Number.isInteger(batch.eventCount) || batch.eventCount !== matched) {
    return { ok: false, reason: 'event_count_mismatch', detail: `close.eventCount=${JSON.stringify(batch.eventCount)}，现读 ${matched} 条` };
  }
  const corruptNow = (events.corrupt || []).length;
  const corruptAtClose = Number.isInteger(batch.close.corruptEvents) ? batch.close.corruptEvents : 0;
  if (corruptNow > corruptAtClose) {
    return { ok: false, reason: 'events_corrupt', detail: `events.jsonl 坏行 ${corruptNow} 条 > 关闭时 ${corruptAtClose} 条` };
  }
  const manifest = resolveFileEventManifest(batch, { treeHomeDir, repo });
  if (!manifest.ok) return manifest;
  return {
    ok: true,
    manifest,
    events: (events && events.events) || [],
    truncated: Boolean(events && events.truncated),
    matched,
  };
}

// evidenceRef 就是本工程里的 manifest 指针（file-events 没有单独的 manifest 哈希字段，不另造 schema）。
function resolveFileEventManifest(batch, { treeHomeDir, repo }) {
  const raw = typeof batch.evidenceRef === 'string' ? batch.evidenceRef.trim() : '';
  if (!raw) return { ok: false, reason: 'manifest_missing', detail: 'evidenceRef 为空（endBatch 时没给 manifest 指针）' };
  const candidates = [];
  if (path.isAbsolute(raw)) candidates.push(path.normalize(raw));
  else {
    if (treeHomeDir) candidates.push(path.resolve(String(treeHomeDir), raw));
    if (repo) candidates.push(path.resolve(String(repo), raw));
  }
  if (!candidates.length) return { ok: false, reason: 'manifest_missing', detail: `相对路径 ${raw} 且没有可解析的基` };
  for (const abs of candidates) {
    let st;
    try { st = fs.statSync(abs); } catch (e) {
      const code = e && e.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      return { ok: false, reason: 'manifest_unreadable', detail: `${abs}：${code || String((e && e.message) || e)}` };
    }
    if (!st.isFile()) return { ok: false, reason: 'manifest_unreadable', detail: `${abs} 不是普通文件` };
    try {
      const h = sha256File(abs);
      return { ok: true, path: abs, bytes: h.bytes, sha256: h.sha256, mtime: st.mtime.toISOString() };
    } catch (e) {
      return { ok: false, reason: 'manifest_unreadable', detail: `${abs}：${String((e && e.message) || e).slice(0, 120)}` };
    }
  }
  return { ok: false, reason: 'manifest_missing', detail: `${raw} 不存在（试了 ${candidates.length} 个基）` };
}

/**
 * 批次落点：只认能命中的 task 节点（taskId 或 alias 指向的 task）。
 *
 * 不命中就不投影——包括 taskId 为空、taskId 指向已不存在的任务。理由：
 * 文件事件是证据，只有挂到"事"上才构成结构；无归属批次（典型是 file-events-scan
 * 周期扫描，它天然没有任务上下文）留在账本里可查，树里只记计数。
 * 早先版本把它们兜底挂到合成轮次 `fe:fallback-iteration`，会让树随扫描次数线性膨胀。
 */
function resolveFileEventMount(batch, { nodes, alias }) {
  const taskId = typeof batch.taskId === 'string' ? batch.taskId.trim() : '';
  if (!taskId) return { parent: null, mount: null, unmountedTask: null, reason: 'no_task' };
  const ref = (alias && alias.get(taskId)) || taskId;
  const hit = nodes.find((n) => n.id === ref && n.type === 'task');
  if (!hit) return { parent: null, mount: null, unmountedTask: taskId, reason: 'task_missing' };
  return { parent: hit, mount: 'task', unmountedTask: null, reason: null };
}

function projectFileEventBatch(batch, verdict, { nodes, add, makeNode, alias, now }) {
  const mount = resolveFileEventMount(batch, { nodes, alias });
  if (!mount.parent) {
    return { node: null, unmounted: true, taskId: mount.unmountedTask, reason: mount.reason };
  }
  const parent = mount.parent;
  if (!Array.isArray(parent.children)) parent.children = [];
  const rows = verdict.events || [];
  // 增量路径（verdict.cached）：事件行不重扫，计数用上一份已被前缀指纹证明的摘要；全量路径照常从行里算。
  const cachedCounts = verdict.cached || null;
  const tombstoneCount = cachedCounts && Number.isInteger(cachedCounts.tombstoneCount)
    ? cachedCounts.tombstoneCount
    : rows.reduce((n, e) => n + (e && e.tombstone ? 1 : 0), 0);
  const totalBytes = cachedCounts && Number.isInteger(cachedCounts.totalBytes)
    ? cachedCounts.totalBytes
    : rows.reduce((n, e) => n + (Number.isInteger(e && e.bytes) ? e.bytes : 0), 0);
  const rootIds = (Array.isArray(batch.roots) ? batch.roots : []).map((r) => (r && r.id) || null).filter(Boolean);
  const manifest = verdict.manifest;
  // artifacts[] 与其它产物证据同语义：path/bytes/sha256/mtime 都描述 path 这个文件（这里是 manifest）。
  // 批次汇总字段（count/eventCount/tombstoneCount/totalBytes/roots）是加在上面的摘要，不改变老字段含义。
  const artifact = {
    path: manifest.path, kind: 'file-events-batch',
    exists: true, missing: false, bytes: manifest.bytes, sha256: manifest.sha256, mtime: manifest.mtime,
    count: verdict.matched, eventCount: verdict.matched, tombstoneCount, totalBytes, roots: rootIds,
    ...(verdict.truncated ? { truncated: true } : {}),
  };
  const over = {
    id: `fe:${batch.batchId}`, parentId: parent.id, type: 'artifact',
    title: `文件批次 ${batch.batchId}`, status: null,
    createdAt: batch.startedAt ?? null, updatedAt: batch.endedAt ?? null,
    artifacts: [artifact],
    links: [{ type: 'file-events-batch', to: parent.id }],
    provenance: { source: 'file-events', line: null, text: manifest.path, at: batch.endedAt ?? null },
    evidenceRef: manifest.path,
    owner: batch.agentKey || null,
    retention: null,
    extra: {
      children: [],
      fileEvents: {
        batchId: batch.batchId, manifestPath: manifest.path, manifestSha256: manifest.sha256,
        eventCount: verdict.matched, tombstoneCount,
      },
    },
  };
  // 幂等：同一个 batchId 只更新同一个节点，不再追加一个。
  const existing = nodes.find((n) => n.id === over.id && n.type === 'artifact');
  if (!existing && nodes.some((n) => n.id === over.id)) {
    return { node: null, mount: mount.mount, reason: 'id_taken' };
  }
  if (existing) {
    const kids = existing.children || [];
    const oldParentId = existing.parentId;
    Object.assign(existing, makeNode(over));
    existing.children = kids;
    if (oldParentId !== parent.id) {
      const oldParent = nodes.find((n) => n.id === oldParentId);
      if (oldParent && Array.isArray(oldParent.children)) oldParent.children = oldParent.children.filter((cid) => cid !== existing.id);
    }
    if (!parent.children.includes(existing.id)) parent.children.push(existing.id);
    return { node: existing, mount: mount.mount };
  }
  const node = add(makeNode(over));
  parent.children.push(node.id);
  return { node, mount: mount.mount };
}

/**
 * 只读投影入口：读批次账本 → 逐批核验 → 建/更新 `fe:<batchId>` 节点。
 * resume = { watermark, report }（上一份 tree.json 的 fileEvents）时先走 planFileEventsResume：
 * 前缀指纹核得上 → 已消耗批次复用上一份摘要（manifest 仍现读现哈希，漂移即整轮退全量）；
 * 核不上 / 账本有坏行 → 全量重投影。两条路输出逐项一致（同序、同字段），测试有确定性等价断言。
 * 返回的报告挂到 `tree.fileEvents`：
 *   { batchesRead, projected, skipped[], unmounted[], items[], missing, error,
 *     resume:{mode,reason,carriedItems}, watermark }。
 * unmounted 与 skipped 不同义：skipped 是核验没过（证据本身不可用）；unmounted 是证据可用但挂不到任务。
 */
export async function projectFileEvents({
  treeHomeDir, repo, nodes, add, makeNode, alias = null, now = new Date(), resume = null,
} = {}) {
  const state = {
    batchesRead: 0, projected: 0,
    skipped: [], unmounted: [], items: [],
    missing: false, error: null,
    resume: { mode: 'full', reason: null, carriedItems: 0 },
    watermark: null,
  };
  if (!treeHomeDir || !Array.isArray(nodes) || typeof add !== 'function' || typeof makeNode !== 'function') {
    state.error = { code: 'PROJECTION_INPUT_INVALID', message: 'projectFileEvents 需要 treeHomeDir/nodes/add/makeNode' };
    return state;
  }
  let ledgerMod;
  try {
    // 动态 import：file-events.mjs 静态 import 了 tree.mjs 的 treeHome，静态反向 import 会形成 ESM 初始化环。
    ledgerMod = await import('#tree/file-events.mjs');
  } catch (e) {
    state.error = { code: 'FILE_EVENTS_IMPORT_FAILED', message: String((e && e.message) || e).slice(0, 200) };
    return state;
  }
  const { readBatches, readEvents, MAX_QUERY_LIMIT: cap } = ledgerMod;
  const ledger = readBatches({ home: treeHomeDir });
  if (!ledger || ledger.ok === false) {
    state.error = (ledger && ledger.error) || { code: 'FILE_EVENTS_UNREADABLE', message: 'readBatches 返回失败' };
    return state;
  }
  state.missing = Boolean(ledger.missing);
  const batches = Array.isArray(ledger.batches) ? ledger.batches : [];
  state.batchesRead = batches.length;
  state.watermark = computeFileEventsWatermark(treeHomeDir);
  if (!batches.length) return state;
  const batchesCorrupt = (ledger.corrupt || []).length;
  const limit = Number.isInteger(cap) ? cap : 10000;

  // 断点续推规划：计划说可以 + 账本零坏行 + 前缀指纹核得上 + 上一份 items 形状合规，四条同时成立才增量。
  let carriedByBatch = null;
  let carriedManifests = null;
  {
    const ledgerDir = path.join(treeHomeDir, 'agent-file-events');
    const sizeOf = (f) => { try { const st = fs.statSync(path.join(ledgerDir, f)); return st.isFile() ? st.size : null; } catch { return null; } };
    const plan = planFileEventsResume({
      watermark: resume && resume.watermark,
      sizes: { batches: sizeOf('batches.jsonl'), events: sizeOf('events.jsonl') },
      report: resume ? resume.report : null,
    });
    if (plan.mode === 'incremental' && batchesCorrupt === 0) {
      const prefix = verifyFileEventsPrefix({ treeHomeDir, watermark: resume.watermark });
      const shapeOk = prefix.ok && resume.report.items.every((it) => it && typeof it.batchId === 'string'
        && Number.isInteger(it.eventCount) && Number.isInteger(it.tombstoneCount) && Number.isInteger(it.totalBytes)
        && typeof it.manifestPath === 'string' && typeof it.manifestSha256 === 'string');
      if (prefix.ok && shapeOk) {
        carriedByBatch = new Map(resume.report.items.map((it) => [it.batchId, it]));
        carriedManifests = new Map();
      } else {
        state.resume = { mode: 'full', reason: prefix.ok ? 'report-invalid' : prefix.reason, carriedItems: 0 };
      }
    } else {
      state.resume = { mode: 'full', reason: batchesCorrupt > 0 ? 'ledger-corrupt' : plan.reason, carriedItems: 0 };
    }
  }

  // 信任前缀 ≠ 信任证据：已消耗批次的 manifest 仍要现读现哈希；漂移一个就整轮退全量（确定性由重跑保证）。
  if (carriedByBatch) {
    const batchById = new Map(batches.map((b) => [b.batchId, b]));
    for (const [batchId, prevItem] of carriedByBatch) {
      const batch = batchById.get(batchId);
      const manifest = batch ? resolveFileEventManifest(batch, { treeHomeDir, repo }) : { ok: false, reason: 'manifest_missing' };
      if (!manifest.ok || manifest.path !== prevItem.manifestPath || manifest.sha256 !== prevItem.manifestSha256) {
        state.resume = { mode: 'full', reason: 'manifest-drift', carriedItems: 0 };
        carriedByBatch = null;
        carriedManifests = null;
        break;
      }
      carriedManifests.set(batchId, manifest);
    }
  }

  let carriedUsed = 0;
  for (const batch of batches) {
    const prevItem = carriedByBatch ? carriedByBatch.get(batch.batchId) || null : null;
    let verdict;
    if (prevItem) {
      const manifest = carriedManifests.get(batch.batchId);
      verdict = { ok: true, manifest, events: [], truncated: false, matched: prevItem.eventCount, cached: { tombstoneCount: prevItem.tombstoneCount, totalBytes: prevItem.totalBytes } };
      carriedUsed += 1;
    } else {
      verdict = verifyFileEventBatch(batch, { treeHomeDir, repo, batchesCorrupt, readEvents, limit });
    }
    if (!verdict.ok) {
      state.skipped.push({ batchId: batch.batchId, status: batch.status ?? null, reason: verdict.reason, detail: verdict.detail ?? null });
      continue;
    }
    const out = projectFileEventBatch(batch, verdict, { nodes, add, makeNode, alias, now });
    if (!out.node) {
      if (out.unmounted) {
        // 证据核验通过但挂不到任务：留在账本，树里只记数（不建兜底节点、不伪造父级）。
        state.unmounted.push({ batchId: batch.batchId, taskId: out.taskId || null, reason: out.reason || 'no_task' });
      } else {
        state.skipped.push({ batchId: batch.batchId, status: batch.status ?? null, reason: out.reason || 'id_taken', detail: null });
      }
      continue;
    }
    state.projected += 1;
    state.items.push({
      batchId: batch.batchId, nodeId: out.node.id, mount: out.mount, parentId: out.node.parentId,
      manifestPath: verdict.manifest.path, manifestSha256: verdict.manifest.sha256,
      eventCount: verdict.matched, tombstoneCount: out.node.artifacts[0].tombstoneCount,
      totalBytes: out.node.artifacts[0].totalBytes,
      owner: batch.agentKey || null, startedAt: batch.startedAt ?? null, endedAt: batch.endedAt ?? null,
    });
  }
  if (carriedByBatch) state.resume = { mode: 'incremental', reason: null, carriedItems: carriedUsed };
  return state;
}

// ---------- 真值复算（treeTruth，只读）----------
//
// 「能从节点表重算的数字都重算一遍，与上报值逐项比对；fe 证据现读重哈希比对」。绝不写盘、不改输入。
// problem codes：TRUTH_COUNTS_MISMATCH / TRUTH_ORPHANS_MISMATCH / FE_MANIFEST_DRIFT（任一非空 → ok:false）。
// stale（只提示不算失败）：FE_WATERMARK_STALE —— 两本账在上次投影后又前进了，跑一次 build 即消除。
// 孤儿两种 reason 都可从节点表重算：parent_missing（parentId 指向不存在的节点）/ unreachable（DFS 到不了）。
export function treeTruth(tree, { treeHomeDir = null, manifestDriftCap = 50 } = {}) {
  const problems = [];
  const stale = [];
  const checked = { counts: 0, orphans: 0, feManifests: 0 };
  if (!tree || !Array.isArray(tree.nodes)) {
    return { ok: false, checked, problems: [{ code: 'TRUTH_INPUT_INVALID', detail: 'tree.nodes 不是数组' }], stale };
  }
  const nodes = tree.nodes;
  const idSet = new Set(nodes.map((n) => n.id));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const reach = new Set();
  const visit = (id) => {
    if (reach.has(id)) return;
    reach.add(id);
    const n = byId.get(id);
    if (n) for (const cid of n.children || []) visit(cid);
  };
  visit('root');
  const truthParentMissing = [];
  const truthUnreachable = [];
  for (const n of nodes) {
    if (n.parentId && !idSet.has(n.parentId)) truthParentMissing.push(n.id);
    if (n.id !== 'root' && !reach.has(n.id)) truthUnreachable.push(n.id);
  }
  checked.orphans = truthParentMissing.length + truthUnreachable.length;
  const reportItems = Array.isArray(tree.orphans && tree.orphans.items) ? tree.orphans.items : [];
  const truncated = Boolean(tree.orphans && tree.orphans.truncated);
  const reportedTotal = Number.isInteger(tree.orphans && tree.orphans.count) ? tree.orphans.count : null;
  if (reportedTotal !== null && !truncated && reportedTotal !== checked.orphans) {
    problems.push({ code: 'TRUTH_ORPHANS_MISMATCH', detail: `orphans.count=${reportedTotal}，节点表复算=${checked.orphans}` });
  }
  const diffIds = (truth, reported, label) => {
    const t = new Set(truth), r = new Set(reported);
    const extra = [...r].filter((x) => !t.has(x)).slice(0, 20);
    const missing = [...t].filter((x) => !r.has(x)).slice(0, 20);
    if (extra.length || missing.length) {
      problems.push({ code: 'TRUTH_ORPHANS_MISMATCH', detail: `${label}：报表多 ${JSON.stringify(extra)} / 复算多 ${JSON.stringify(missing)}` });
    }
  };
  if (!truncated) {
    diffIds(truthParentMissing, reportItems.filter((it) => it && it.reason === 'parent_missing').map((it) => it.id), 'parent_missing');
    diffIds(truthUnreachable, reportItems.filter((it) => it && it.reason === 'unreachable').map((it) => it.id), 'unreachable');
  }

  // counts：全部能从节点表导出的字段逐个比；上报值缺失/非整数的字段跳过（老树兼容）。
  const taskNodes = nodes.filter((n) => n.type === 'task');
  const feNodes = nodes.filter((n) => n.type === 'artifact' && n.id.startsWith('fe:'));
  const recount = {
    total: nodes.length,
    groups: nodes.filter((n) => n.type === 'group').length,
    projects: nodes.filter((n) => n.type === 'project').length,
    iterations: nodes.filter((n) => n.type === 'iteration').length,
    tasks: taskNodes.length,
    done: taskNodes.filter((n) => n.status === 'done').length,
    artifacts: nodes.filter((n) => n.type === 'artifact').length,
    skills: nodes.filter((n) => n.type === 'skill').length,
    links: nodes.reduce((n, x) => n + (Array.isArray(x.links) ? x.links.length : 0), 0),
    orphans: checked.orphans,
    quarantine: checked.orphans,
    fileEventBatches: feNodes.length,
  };
  checked.counts = Object.keys(recount).length;
  const reported = tree.counts && typeof tree.counts === 'object' ? tree.counts : {};
  const drift = Object.keys(recount)
    .filter((k) => Number.isInteger(reported[k]) && reported[k] !== recount[k])
    .map((k) => `${k}=${reported[k]}≠${recount[k]}`);
  if (drift.length) problems.push({ code: 'TRUTH_COUNTS_MISMATCH', detail: drift.join('；') });

  // fe 证据：manifest 现读重哈希，bytes/sha256 任一不符即漂移（证据被改动必须现形）。
  let feChecked = 0;
  for (const n of feNodes) {
    const art = Array.isArray(n.artifacts) ? n.artifacts[0] : null;
    if (!art || typeof art.path !== 'string') continue;
    if (feChecked >= manifestDriftCap) break;
    feChecked += 1;
    const fp = ledgerPrefixFingerprint(art.path);
    if (!fp.exists) {
      problems.push({ code: 'FE_MANIFEST_DRIFT', detail: `${n.id}：manifest 读不到（${art.path}：${fp.reason}）` });
      continue;
    }
    if ((Number.isInteger(art.bytes) && art.bytes !== fp.bytes) || (art.sha256 && art.sha256 !== fp.sha256)) {
      problems.push({ code: 'FE_MANIFEST_DRIFT', detail: `${n.id}：manifest bytes/sha256 与现读不符（${art.path}）` });
    }
  }
  checked.feManifests = feChecked;

  if (treeHomeDir && tree.fileEvents && tree.fileEvents.watermark) {
    const prefix = verifyFileEventsPrefix({ treeHomeDir, watermark: tree.fileEvents.watermark });
    if (!prefix.ok) stale.push({ code: 'FE_WATERMARK_STALE', reason: prefix.reason, detail: prefix.detail });
  }
  return { ok: problems.length === 0, checked, problems, stale };
}

// 排序键：根=0；项目按清单序；其余按（项目序, 轮次/任务/产物）排列。同级靠插入顺序（V8 sort 稳定）。
function nodeSortKey(node, projOrder) {
  if (node.type === 'root') return [0];
  const parts = String(node.id).split('/');
  if (node.type === 'project') return [1, projOrder.has(node.id) ? projOrder.get(node.id) : 999];
  if (parts.length >= 2 && parts[0].startsWith('p:')) {
    const pOrder = projOrder.has(parts[0]) ? projOrder.get(parts[0]) : 999;
    return [1, pOrder, node.type === 'iteration' ? 0 : 1];
  }
  return [9];
}

export function findNode(tree, id) {
  return (tree.nodes || []).find((n) => n.id === id) || null;
}

// 子树：node 本身 + 全部后代（按 nodes 数组原顺序）。
export function subtreeOf(tree, id) {
  const nodes = tree.nodes || [];
  const map = new Map(nodes.map((n) => [n.id, n]));
  if (!map.has(id)) return null;
  const keep = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const n of nodes) {
      if (!n.parentId || keep.has(n.id)) continue;
      if (keep.has(n.parentId)) { keep.add(n.id); grew = true; }
    }
  }
  return nodes.filter((n) => keep.has(n.id));
}

// ---------- 缩进大纲（README.md，git 里直接看）----------

const STATUS_MARK = { done: '[x]', running: '[~]', blocked: '[!]', pending: '[ ]' };

export function renderOutline(tree) {
  const nodes = tree.nodes || [];
  const map = new Map(nodes.map((n) => [n.id, n]));
  const lines = [];
  lines.push('# 项目树（自动生成，勿手改）');
  lines.push('');
  lines.push('> 由 `node tree.mjs build` 生成：项目 → 迭代 → 任务/产物/技能。');
  lines.push(`> 生成时间：${tree.generatedAt}`);
  if (Number.isInteger(tree.seq) && tree.seq > 0) {
    lines.push(`> 增量事件流：seq ${tree.seq} · rev ${Number.isInteger(tree.rev) ? tree.rev : 0}（\`${TREE_DELTA_LOG_FILE}\` append-only，不入 git；订阅 GET /api/tree/events?since=<seq>）`);
  }
  lines.push(`> 来源：${tree.registry && tree.registry.available ? `\`${tree.registry.path}\`（${tree.registry.bytes} B）` : 'registry.md 不可读（只有 agent-link 自举那支）'}`);
  const g = tree.repo && tree.repo.git;
  lines.push(`> 代码仓库：\`${tree.repo ? tree.repo.path : '?'}\` · ${g ? `${g.branch || (g.detached ? 'detached' : '?')} · ${(g.head || '').slice(0, 7)} ${g.commit ? g.commit.subject : ''}` : 'git 不可用'}`);
  lines.push(`> 节点 ${tree.counts.total}：分组 ${tree.counts.groups || 0} / 项目 ${tree.counts.projects} / 轮次 ${tree.counts.iterations} / 任务 ${tree.counts.tasks}（完成 ${tree.counts.done}）/ 产物 ${tree.counts.artifacts} / 技能 ${tree.counts.skills}`);
  const ent = tree.entries || {};
  lines.push(`> 活实录：${ent.available ? `\`${ent.path}\` ${ent.lines} 行 / 折叠 ${ent.folded} 条（坏行 ${(ent.badCount || 0)}）` : '尚未写入（Agent 用 link_task_add/link_task_update 才会长）'}`);
  const fe = tree.fileEvents;
  if (fe && (fe.batchesRead || fe.projected || (fe.skipped || []).length)) {
    const reasons = (fe.skipped || []).slice(0, 3).map((s) => `${s.batchId}:${s.reason}`).join('，');
    lines.push(`> file-events 批次：读取 ${fe.batchesRead || 0} / 投影 ${fe.projected || 0} / 跳过 ${(fe.skipped || []).length}${fe.missing ? '（本 TREE_HOME 无账本）' : ''}${reasons ? `；${reasons}${(fe.skipped || []).length > 3 ? '…' : ''}` : ''}`);
  }
  if (tree.orphans && tree.orphans.count) {
    const br = tree.orphans.byReason || {};
    lines.push(`> orphan：${tree.orphans.count}（parent_missing ${br.parent_missing || 0} / unreachable ${br.unreachable || 0}）${tree.orphans.truncated ? `，items 已截断到 ${tree.orphans.cap} 条` : ''}；派生视图隔离，不删不改历史`);
  }
  lines.push('');
  for (const rootId of tree.roots || ['root']) {
    const root = map.get(rootId);
    if (!root) continue;
    lines.push(`- ${root.title}`);
    walk(root, 1);
  }

  function walk(node, depth) {
    const kids = (node.children || []).map((id) => map.get(id)).filter(Boolean);
    for (const k of kids) {
      const pad = '  '.repeat(depth);
      const mark = k.status && STATUS_MARK[k.status] ? `${STATUS_MARK[k.status]} ` : '';
      const who = k.assignee ? ` · ${k.assignee}` : '';
      const gitb = k.git && k.git.commit ? ` · git ${k.git.branch || ''}@${k.git.commit.short}` : '';
      const ev = (k.artifacts || [])[0];
      const evb = ev ? (ev.exists ? ` · ${ev.bytes != null ? `${ev.bytes} B` : '目录'}${ev.sha256 ? ` · sha256 ${ev.sha256.slice(0, 12)}` : ''}` : ` · 缺失(${ev.reason || 'missing'})`) : '';
      const cnt = k.counts && k.type !== 'task' ? ` · ${k.counts.tasks ?? 0} 任务` : '';
      lines.push(`${pad}- ${mark}${k.title}${who}${cnt}${evb}${gitb}`);
      walk(k, depth + 1);
    }
  }
  return lines.join('\n') + '\n';
}

// ---------- 增量事件流：diff / 读日志 / 续推计划（G-TREE-02 / T2b）----------
//
// 日志 `TREE_HOME/tree-events.jsonl` 是**派生事件流**（append-only、一行一条、不入 git），
// 由 writeTree 在 TREE_HOME 写锁里追加；读者（面板 /api/tree/events）只读，绝不推进 seq。

export function treeSeqOf(tree) {
  const s = tree && tree.seq;
  return Number.isInteger(s) && s >= 0 ? s : 0;
}

export function treeRevOf(tree) {
  const r = tree && tree.rev;
  return Number.isInteger(r) && r >= 0 ? r : 0;
}

// 稳定序列化：键排序后再比，避免同一份内容因键插入顺序不同被误判成"变了"。
function stableClone(v, seen = new Set()) {
  if (v === null || typeof v !== 'object') return v;
  if (seen.has(v)) return '[circular]';
  seen.add(v);
  const out = Array.isArray(v)
    ? v.map((x) => stableClone(x, seen))
    : Object.fromEntries(Object.keys(v).sort().map((k) => [k, stableClone(v[k], seen)]));
  seen.delete(v);
  return out;
}

// 比较单个顶层字段。`provenance.at` 是每次重建的构建时刻，不是节点内容，比较时剔除。
function nodeFieldRaw(node, name) {
  let raw = node[name] ?? null;
  if (name === 'provenance' && raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const { at, ...rest } = raw;
    raw = rest;
  }
  return raw;
}

function sigOf(v) {
  const s = JSON.stringify(stableClone(v));
  return s === undefined ? 'undefined' : s;
}

// 字段相等：先比原样 JSON（绝大多数情况一次命中）；键序不同才退回排序序列化。
function fieldEquals(oldNode, newNode, name) {
  const a = nodeFieldRaw(oldNode, name);
  const b = nodeFieldRaw(newNode, name);
  if (JSON.stringify(a) === JSON.stringify(b)) return true;
  return sigOf(a) === sigOf(b);
}

function changedFieldsOf(oldNode, newNode) {
  const keys = new Set([...Object.keys(oldNode || {}), ...Object.keys(newNode || {})]);
  const out = [];
  for (const k of [...keys].sort()) {
    if (!fieldEquals(oldNode, newNode, k)) out.push(k);
  }
  return out;
}

function indexNodes(tree) {
  const map = new Map();
  for (const n of (tree && Array.isArray(tree.nodes) ? tree.nodes : [])) {
    if (n && n.id != null) map.set(String(n.id), n);
  }
  return map;
}

/**
 * 按节点 id 比较两棵树，产出确定性顺序（nodeId 升序）的变更列表。
 *   add    = 新 id；changed: []
 *   remove = 旧 id 缺失；parentId 取旧节点（供按子树过滤 remove 用）；changed: []
 *   update = 公共 id 且有顶层字段变化；changed = 变化的顶层字段名（parentId 也算）
 * 返回 { changes, counts:{add,update,remove}, total, tooMany, maxChanges }。
 */
export function diffTrees(prevTree, nextTree, { maxChanges = TREE_DELTA_MAX_CHANGES } = {}) {
  const prev = indexNodes(prevTree);
  const next = indexNodes(nextTree);
  const changes = [];
  for (const [id, node] of next) {
    const old = prev.get(id);
    if (!old) {
      changes.push({ op: 'add', nodeId: id, type: node.type ?? null, parentId: node.parentId ?? null, changed: [] });
      continue;
    }
    // 快路径：整节点序列化相同（同一份内容）就不用逐字段比。
    if (old === node || JSON.stringify(old) === JSON.stringify(node)) continue;
    const changed = changedFieldsOf(old, node);
    if (changed.length) changes.push({ op: 'update', nodeId: id, type: node.type ?? null, parentId: node.parentId ?? null, changed });
  }
  for (const [id, node] of prev) {
    if (next.has(id)) continue;
    changes.push({ op: 'remove', nodeId: id, type: node.type ?? null, parentId: node.parentId ?? null, changed: [] });
  }
  changes.sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
  const counts = { add: 0, update: 0, remove: 0 };
  for (const c of changes) counts[c.op] += 1;
  return { changes, counts, total: changes.length, tooMany: changes.length > maxChanges, maxChanges };
}

/**
 * 读增量日志（只读）。`since` 之后的事件按 seq 升序返回；末尾没有换行的半截行不读
 * （另一个进程正在 append），留给下一次。
 * 返回 { ok, path, exists, reason, size, truncated, events, corrupt, firstSeq, lastSeq, lastRev, count, totalLines }。
 */
export function readTreeEvents(home = treeHome(), { since = 0, maxBytes = TREE_DELTA_LOG_MAX_BYTES } = {}) {
  const p = treeEventsPath(home);
  const floor = Number.isInteger(since) && since > 0 ? since : 0;
  let raw = '';
  let size = 0;
  let truncated = false;
  try {
    const st = fs.statSync(p);
    size = st.size;
    if (size > maxBytes) {
      truncated = true;
      const fd = fs.openSync(p, 'r');
      try {
        const buf = Buffer.alloc(maxBytes);
        const n = fs.readSync(fd, buf, 0, maxBytes, size - maxBytes);
        raw = buf.subarray(0, n).toString('utf8');
        const nl = raw.indexOf('\n');
        raw = nl >= 0 ? raw.slice(nl + 1) : '';
      } finally {
        try { fs.closeSync(fd); } catch { /* 已关 */ }
      }
    } else {
      raw = fs.readFileSync(p, 'utf8');
    }
  } catch (e) {
    const enoent = e && e.code === 'ENOENT';
    return { ok: true, path: p, exists: false, reason: enoent ? 'not-found' : 'unreadable', size, truncated, events: [], corrupt: [], firstSeq: null, lastSeq: null, lastRev: null, count: 0, totalLines: 0 };
  }
  const lines = raw.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] !== '') lines.pop();
  const events = [];
  const corrupt = [];
  let firstSeq = null;
  let lastSeq = null;
  let lastRev = null;
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].trim();
    if (!s) continue;
    let e;
    try { e = JSON.parse(s); } catch (err) {
      corrupt.push({ line: i + 1, why: `JSON 解析失败：${String((err && err.message) || err).slice(0, 100)}` });
      continue;
    }
    if (!e || typeof e !== 'object' || Array.isArray(e)) { corrupt.push({ line: i + 1, why: '不是 JSON 对象' }); continue; }
    if (!Number.isInteger(e.seq) || e.seq <= 0) { corrupt.push({ line: i + 1, why: `缺少正整数 seq：${String(e.seq)}` }); continue; }
    if (!TREE_DELTA_OPS.includes(e.op)) { corrupt.push({ line: i + 1, why: `未知 op：${String(e.op)}` }); continue; }
    if (firstSeq == null) firstSeq = e.seq;
    lastSeq = e.seq;
    lastRev = Number.isInteger(e.rev) ? e.rev : lastRev;
    if (e.seq > floor) events.push(e);
  }
  return { ok: true, path: p, exists: true, reason: null, size, truncated, events, corrupt, firstSeq, lastSeq, lastRev, count: events.length, totalLines: lines.length };
}

/**
 * 续推计划（纯函数）：给定当前 tree.seq、客户端游标 since、日志读取结果，决定
 * 「直接补事件」还是「先发快照」。快照原因：无 since / since 超前 / 日志缺 / 日志太旧（截断）/
 * 日志落后于树 / 日志里遇到 snapshot 标记 / 断号。
 * 返回 { mode:'deltas'|'snapshot'|'invalid', reason, events }。
 */
export function planTreeResume({ treeSeq, since, log }) {
  const seqN = Number.isInteger(treeSeq) && treeSeq > 0 ? treeSeq : 0;
  if (!Number.isInteger(since) || since < 0) return { mode: 'invalid', reason: 'since-invalid', events: [] };
  if (since > seqN) return { mode: 'snapshot', reason: 'since-ahead', events: [] };
  if (since === seqN) return { mode: 'deltas', reason: 'up-to-date', events: [] };
  if (!log || !log.exists) return { mode: 'snapshot', reason: 'log-missing', events: [] };
  const all = (Array.isArray(log.events) ? log.events : [])
    .filter((e) => e && Number.isInteger(e.seq) && e.seq > since && e.seq <= seqN)
    .sort((a, b) => a.seq - b.seq);
  const firstAvailable = log.truncated ? (all[0] ? all[0].seq : null) : log.firstSeq;
  if (firstAvailable == null) return { mode: 'snapshot', reason: log.truncated ? 'log-truncated' : 'log-empty', events: [] };
  if (firstAvailable > since + 1) return { mode: 'snapshot', reason: 'gap-too-old', events: [] };
  if (Number.isInteger(log.lastSeq) && log.lastSeq < seqN) return { mode: 'snapshot', reason: 'log-behind-tree', events: [] };
  let expect = since + 1;
  for (const e of all) {
    if (e.seq !== expect) return { mode: 'snapshot', reason: 'log-gap', events: [] };
    if (e.op === 'snapshot') return { mode: 'snapshot', reason: 'log-snapshot-marker', events: [] };
    expect += 1;
  }
  if (expect !== seqN + 1) return { mode: 'snapshot', reason: 'log-gap', events: [] };
  return { mode: 'deltas', reason: null, events: all };
}

// 读上一份 tree.json（只用于 diff/seq 基线）；读不到或坏了都按"没有旧树"处理，不抛。
function readTreeJsonQuiet(abs) {
  try {
    const t = JSON.parse(fs.readFileSync(abs, 'utf8'));
    return t && typeof t === 'object' && !Array.isArray(t) ? t : null;
  } catch { return null; }
}

// tmp+rename 写一个文件。Windows 上目标文件正被读者打开（面板 /api/tree、SSE 订阅、增量泵）时
// rename 可能瞬时 EPERM/EBUSY：在总时限内按退避重试（40ms 起步、每轮 +40ms、封顶 250ms，默认共 5s），
// 时限内仍失败才把最后一个错误抛给调用方（不静默假装写成）。读者释放句柄通常在毫秒级；旧版固定
// 5 次（≈840ms）在并发套件里实测不够（T2b 订阅者测试的基线失败就是这里抛的 EPERM）。
const WRITE_ATOMIC_RETRY_DEADLINE_MS = 5000;

async function writeFileAtomic(abs, content) {
  const tmp = `${abs}.tmp`;
  const deadline = Date.now() + WRITE_ATOMIC_RETRY_DEADLINE_MS;
  let delay = 40;
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.writeFileSync(tmp, content);
      fs.renameSync(tmp, abs);
      return;
    } catch (e) {
      const code = e && e.code;
      const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!retryable || Date.now() >= deadline) throw e;
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay + 40, 250);
    }
  }
}

// ---------- 写盘 + 提交（只写 TREE_HOME）----------

function execGit(args, cwd, timeoutMs = 15000) {
  return runGit(args, { cwd, timeoutMs });
}

export function fileEvidence(abs) {
  try {
    const st = fs.statSync(abs);
    const h = sha256File(abs);
    return { path: abs, exists: true, bytes: h.bytes, sha256: h.sha256, mtime: st.mtime.toISOString() };
  } catch (e) {
    return { path: abs, exists: false, reason: String((e && e.message) || e).slice(0, 160) };
  }
}

// TREE_HOME 的 Git 只冻结"结构快照"，不吞旁账。
// 结构 = 事件日志（entries.jsonl）+ 当前投影（tree.json）+ 人读投影（README.md）
//        + 人读技术节点（human-tree.json）+ 忽略规则本身。
// 旁账 = 审计哈希链、文件变更证据、协调/绑定台账、审批记录。它们 append-only、增长快、
//        各自有水位与哈希链校验，塞进结构提交只会让"结构从什么变成什么"读不出来。
export const TREE_SNAPSHOT_PATHS = Object.freeze([
  'entries.jsonl',
  'tree.json',
  'README.md',
  'human-tree.json',
  '.gitignore',
]);

// 旁账路径：既写进 .gitignore，也在每次写入前从索引里摘除（.gitignore 对已跟踪文件无效）。
const TREE_SIDECAR_PATHS = Object.freeze([
  'audit.jsonl',
  'agent-file-events',
  'ledger',
  'approvals.json',
  'approval-notifications.jsonl',
]);

// TREE_HOME 里的运行时文件不能进历史：跨进程锁 .lock、*.tmp、派生事件流 tree-events.jsonl。
// 缺什么补什么，已有内容一律保留（人写的 .gitignore 不动）。
const TREE_GITIGNORE_LINES = ['.lock', '*.tmp', TREE_DELTA_LOG_FILE, ...TREE_SIDECAR_PATHS];

function ensureTreeGitignore(home) {
  const p = path.join(home, '.gitignore');
  let cur = '';
  try { cur = fs.readFileSync(p, 'utf8'); } catch { cur = ''; }
  const have = new Set(cur.split(/\r?\n/).map((s) => s.trim()));
  const missing = TREE_GITIGNORE_LINES.filter((l) => !have.has(l));
  if (!missing.length) return { path: p, changed: false };
  const sep = cur && !cur.endsWith('\n') ? '\n' : '';
  fs.writeFileSync(p, `${cur}${sep}# agent-link 运行时文件（不入库）\n${missing.join('\n')}\n`, 'utf8');
  return { path: p, changed: true };
}

const INDEX_LOCK_RE = /index\.lock/i;

// 旁账一旦被历史提交跟踪过，.gitignore 就管不住它（只对未跟踪文件生效）。
// 所以每次写入前做一次幂等校正：仍在索引里的旁账 → git rm --cached（只摘索引，不删工作区文件）。
// 这一步是"机制"而不是"约定"：旧克隆、新机器、误提交都能自愈，不需要人记得清理。
async function untrackSidecars(home) {
  const listed = await execGit(['ls-files', '--', ...TREE_SIDECAR_PATHS], home);
  if (listed.code !== 0) {
    return { ok: false, removed: [], detail: (listed.stderr || listed.stdout || '').slice(0, 200) };
  }
  const tracked = listed.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!tracked.length) return { ok: true, removed: [] };
  // -f 只对"索引与工作区不一致"放行；与 --cached 同用时不删工作区文件。
  // 只传实际在索引里的路径：未跟踪的 pathspec 会让 git rm 整体报 "did not match any files"。
  const rm = await execGit(['rm', '-r', '-f', '--cached', '--quiet', '--', ...tracked], home);
  if (rm.code !== 0) {
    return { ok: false, removed: [], detail: (rm.stderr || rm.stdout || '').slice(0, 200) };
  }
  return { ok: true, removed: tracked };
}

// git add/commit 撞到 index.lock（另一个 git 进程正握着索引）时短退避重试一次；
// 仍失败就把 stderr 原样交回，由调用方标 gitError，不掩盖。
async function execGitRetryIndexLock(args, cwd, timeoutMs = 15000) {
  const first = await execGit(args, cwd, timeoutMs);
  const text = `${first.stderr || ''}${first.stdout || ''}`;
  if (first.code === 0 || !INDEX_LOCK_RE.test(text)) return first;
  await new Promise((r) => setTimeout(r, 250));
  const second = await execGit(args, cwd, timeoutMs);
  second.retried = true;
  second.firstError = (first.stderr || first.stdout || '').slice(0, 200);
  return second;
}

/**
 * 把树写进 TREE_HOME（必要时 git init），只把结构文件加入索引后 commit 一次。
 * 旁账（审计/证据/台账/审批）永不进入结构提交；已被跟踪的旧仓库会就地摘出索引。
 * 绝不碰代码仓库。
 * message 可覆盖提交信息（活实录写入口用 `work: <who> <action> <title>`，让 git log 直接读得懂）。
 * T2b 起同时维护增量事件流：与上一份 tree.json 按节点 id 做 diff，需要时追加 tree-events.jsonl，
 * 并把本批 seq/rev 写进 tree.json（tree.seq / tree.rev / tree.delta）。
 * 返回 { ok, treeHome, treeJson, readme, delta, git:{initialized, commit, head, log} }。
 */
export async function writeTree(tree, { home = treeHome(), commit = true, message = null } = {}) {
  // 跨进程写锁：和 tree-store 的写事务共用同一把 TREE_HOME/.lock（同进程重入不会自锁）。
  // 抢不到锁就不写盘，按原返回形态给 git.error + lockError（不假装成功）。
  const out = await withTreeWriteLock(home, () => writeTreeInner(tree, { home, commit, message }));
  if (out && out.ok === false && out.error && out.error.code) {
    console.error(`[tree] 写入未执行：${out.error.code} ${out.error.message}`);
    // lockError 只留给锁类失败（tree-store 据此走"没写盘"分支）；TREE_DELTA_LOG_FAILED 等
    // 也带结构化 error，别混成锁问题。
    const lockErr = out.error.code === 'TREE_LOCKED' || out.error.code === 'TREE_LOCK_FAILED' ? out.error : null;
    return {
      ok: false, treeHome: home, treeJson: null, readme: null, delta: out.delta || null,
      error: out.error,
      git: { error: `${out.error.code}：${out.error.message}`, lock: out.error.lock || null },
      lockError: lockErr,
    };
  }
  return out;
}

/**
 * 增量事件与 tree.json 的写入顺序（都在同一把 TREE_HOME 锁里）：
 *   ① 读上一份 tree.json（没有 = seq0/rev0），读日志尾巴校准 seq/rev（上次"日志写成、tree.json 没写成"也不复用 seq）；
 *   ② 按节点 id diff → 事件列表；无变化就不写日志、不加 seq/rev；
 *   ③ 先 append 日志，再 tmp+rename 写 tree.json / README；
 *   ④ 日志 append 失败 → 结构化 TREE_DELTA_LOG_FAILED 返回，**不写 tree.json、不宣称成功**。
 * 若 ③ 的 tree.json 写盘在日志已追加后失败：日志里会留下比 tree.json 新的事件；下一次写从日志尾巴
 * 续 seq（不复用），代价是日志里可能多出一段"未被 tree.json 采纳"的 delta（见 docs/TREE-SPEC.md §5 风险）。
 */
async function writeTreeInner(tree, { home, commit, message }) {
  const jsonAbs = path.join(home, 'tree.json');
  const mdAbs = path.join(home, 'README.md');
  const prevTree = readTreeJsonQuiet(jsonAbs);
  // 直接调用 buildTreeCurrent 后，源可能在构建与写盘之间变化；在写锁内复核并拒绝迟到结果。
  if (tree.sourceFingerprint) {
    const current = await inspectTreeSource({
      home,
      registryMd: tree.source?.registry?.path,
      repo: tree.source?.repo?.path || repoPath(),
      previousTree: tree,
      withGit: tree.source?.gitDisabled !== true,
      artifactEvidence,
      gitRef,
    });
    if (!current.ok || current.fingerprint !== tree.sourceFingerprint) {
      return {
        ok: false, treeHome: home, treeJson: null, readme: null, delta: null,
        error: { code: 'TREE_SOURCE_STALE', message: '构建后源已变化，请重新构建' },
        git: { error: 'TREE_SOURCE_STALE：构建后源已变化，请重新构建' },
      };
    }
  }
  // 同一源指纹且节点无变化：树文件与大纲完整、Git（若要求提交）干净时才零写盘。
  if (prevTree && tree.sourceFingerprint && prevTree.sourceFingerprint === tree.sourceFingerprint
    && tree.version === TREE_VERSION && tree.counts && tree.counts.total === tree.nodes.length
    && diffTrees(prevTree, tree, { maxChanges: TREE_DELTA_MAX_CHANGES }).total === 0
    && fs.existsSync(jsonAbs) && fs.existsSync(mdAbs)
    && fs.readFileSync(mdAbs, 'utf8') === renderOutline(tree)) {
    let structuralClean = true;
    let sidecarClean = true;
    if (commit) {
      const head = await execGit(['rev-parse', '--verify', 'HEAD'], home);
      const status = await execGit(['status', '--porcelain', '--', ...TREE_SNAPSHOT_PATHS], home);
      const sidecars = await execGit(['ls-files', '--', ...TREE_SIDECAR_PATHS], home);
      structuralClean = head.code === 0 && status.code === 0 && !status.stdout.trim();
      sidecarClean = sidecars.code === 0 && !sidecars.stdout.trim();
    }
    if (structuralClean && sidecarClean) {
      return {
        ok: true, skipped: true, treeHome: home,
        treeJson: fileEvidence(jsonAbs), readme: fileEvidence(mdAbs),
        delta: prevTree.delta || null, git: { initialized: false, commit: null, head: null, log: [] },
      };
    }
    // 结构没变、只是旁账还挂在索引里：就地校正快照边界，不重写投影、不追加 delta。
    // 这是历史仓库（旧版本用过 add -A）自愈的唯一入口，幂等。
    if (structuralClean && !sidecarClean) {
      const boundary = await untrackSidecars(home);
      if (!boundary.ok) {
        return {
          ok: false, skipped: false, treeHome: home,
          treeJson: fileEvidence(jsonAbs), readme: fileEvidence(mdAbs), delta: prevTree.delta || null,
          git: { initialized: false, boundary, error: `旁账摘除索引失败：${boundary.detail}` },
        };
      }
      const msg = message || `tree: 旁账移出结构快照（${boundary.removed.length} 个）`;
      const c = await execGitRetryIndexLock(['-c', 'user.name=agent-link', '-c', 'user.email=agent-link@localhost', 'commit', '-m', msg], home);
      const head = await execGit(['rev-parse', '--short', 'HEAD'], home);
      return {
        ok: c.code === 0, skipped: false, treeHome: home,
        treeJson: fileEvidence(jsonAbs), readme: fileEvidence(mdAbs), delta: prevTree.delta || null,
        git: {
          initialized: false, boundary,
          commit: { ok: c.code === 0, message: msg, code: c.code, retried: Boolean(c.retried), detail: (c.stdout || c.stderr || '').slice(0, 300) },
          head: head.code === 0 ? head.stdout.trim() : null,
          error: c.code === 0 ? undefined : `边界校正提交失败：${(c.stdout || c.stderr || '').slice(0, 300)}`,
        },
      };
    }
  }
  fs.mkdirSync(home, { recursive: true });
  // 先把锁/临时文件/派生事件流/旁账排除在历史外，再把旁账从索引里摘掉（幂等）。
  const gitignore = ensureTreeGitignore(home);
  const logAbs = treeEventsPath(home);

  const logTail = readTreeEvents(home, { since: Number.MAX_SAFE_INTEGER });
  const baseSeq = Math.max(treeSeqOf(prevTree), Number.isInteger(logTail.lastSeq) ? logTail.lastSeq : 0);
  const baseRev = Math.max(treeRevOf(prevTree), Number.isInteger(logTail.lastRev) ? logTail.lastRev : 0);
  const nowIso = new Date().toISOString();
  const diff = diffTrees(prevTree, tree, { maxChanges: TREE_DELTA_MAX_CHANGES });

  let mode = 'none';
  let reason = null;
  if (!prevTree) { mode = 'snapshot'; reason = 'initial'; }
  else if (diff.total === 0) { mode = 'none'; }
  else if (diff.tooMany) { mode = 'snapshot'; reason = 'too_many_changes'; }
  else { mode = 'delta'; }

  let seq = baseSeq;
  let rev = baseRev;
  let events = [];
  if (mode !== 'none') {
    rev = baseRev + 1;
    if (mode === 'snapshot') {
      // 快照标记只有一行，不带全树（避免日志膨胀）；客户端改用当前 tree.json 做快照。
      seq = baseSeq + 1;
      events = [{ v: TREE_DELTA_VERSION, seq, rev, at: nowIso, op: 'snapshot', nodeId: null, type: null, parentId: null, changed: [], reason }];
    } else {
      seq = baseSeq + diff.total;
      events = diff.changes.map((c, i) => ({
        v: TREE_DELTA_VERSION, seq: baseSeq + 1 + i, rev, at: nowIso,
        op: c.op, nodeId: c.nodeId, type: c.type, parentId: c.parentId, changed: c.changed,
      }));
    }
  }

  if (events.length) {
    try {
      fs.appendFileSync(logAbs, `${events.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
    } catch (e) {
      const detail = String((e && e.message) || e).slice(0, 200);
      console.error(`[tree] 增量日志写不进去：${detail}（${logAbs}）`);
      return {
        ok: false, treeHome: home, treeJson: null, readme: null,
        delta: { log: TREE_DELTA_LOG_FILE, path: logAbs, mode: 'failed', reason: 'log-append-failed', appended: 0, seq: baseSeq, rev: baseRev, counts: diff.counts, error: detail },
        error: { code: 'TREE_DELTA_LOG_FAILED', message: `增量日志写不进去：${detail}`, next: `检查 TREE_HOME 是否可写：${home}` },
        git: { error: `TREE_DELTA_LOG_FAILED：${detail}` },
      };
    }
  }

  tree.seq = seq;
  tree.rev = rev;
  tree.delta = { log: TREE_DELTA_LOG_FILE, path: logAbs, mode, reason, appended: events.length, seq, rev, counts: diff.counts, at: nowIso };
  const outline = renderOutline(tree);
  await writeFileAtomic(jsonAbs, `${JSON.stringify(tree, null, 2)}\n`);
  await writeFileAtomic(mdAbs, outline);

  const deltaInfo = { ...tree.delta };
  let initialized = false;
  if (!fs.existsSync(path.join(home, '.git'))) {
    const r = await execGit(['init'], home);
    initialized = r.code === 0;
    if (!initialized) {
      return { ok: false, treeHome: home, treeJson: fileEvidence(jsonAbs), readme: fileEvidence(mdAbs), delta: deltaInfo, git: { initialized: false, error: (r.stderr || r.stdout || '').slice(0, 300) } };
    }
  }
  const result = { ok: true, treeHome: home, treeJson: fileEvidence(jsonAbs), readme: fileEvidence(mdAbs), delta: deltaInfo, git: { initialized } };
  result.git.gitignore = gitignore;
  if (!commit) return result;

  // 结构白名单：只把结构文件推进索引；旁账即使在磁盘上改了，也不进这一次快照。
  // 顺序不能反：先摘旁账索引，再按白名单 add，最后 commit。
  const boundary = await untrackSidecars(home);
  result.git.boundary = boundary;
  // 旁账摘不掉不是致命错误：投影已经写盘成功，git 侧只如实标注。
  // 继续走白名单 add，让真正的 git 故障按既有文案（git add 失败）暴露。
  if (!boundary.ok) result.git.boundaryError = `旁账摘除索引失败：${boundary.detail}`;
  const snapshotPaths = TREE_SNAPSHOT_PATHS.filter((p) => fs.existsSync(path.join(home, p)));
  const add = snapshotPaths.length
    ? await execGitRetryIndexLock(['add', '-A', '--', ...snapshotPaths], home)
    : { code: 0, stdout: '', stderr: '' };
  if (add.code !== 0) {
    result.ok = false;
    result.git.error = `git add 失败${add.retried ? '（index.lock 重试一次仍失败）' : ''}：${(add.stderr || add.stdout || '').slice(0, 300)}`;
    return result;
  }
  // -c 只给这一条命令身份，不改全局 git 配置。
  const msg = message || `tree: ${tree.counts.total} 节点 @ ${tree.generatedAt}`;
  const c = await execGitRetryIndexLock(['-c', 'user.name=agent-link', '-c', 'user.email=agent-link@localhost', 'commit', '-m', msg], home);
  const head = await execGit(['rev-parse', '--short', 'HEAD'], home);
  const log = await execGit(['log', '--oneline', '-5'], home);
  result.git.commit = { ok: c.code === 0, message: msg, code: c.code, retried: Boolean(c.retried), detail: (c.stdout || c.stderr || '').slice(0, 300) };
  result.git.head = head.code === 0 ? head.stdout.trim() : null;
  result.git.log = log.code === 0 ? log.stdout.trim().split(/\r?\n/).filter(Boolean) : [];
  if (c.code !== 0 && !/nothing to commit/i.test(c.stdout + c.stderr)) {
    result.ok = false;
    result.git.error = `git commit 失败${c.retried ? '（index.lock 重试一次仍失败）' : ''}：${(c.stdout || c.stderr || '').slice(0, 300)}`;
  }
  return result;
}

// 读已有的 tree.json；读不到就当场建一份（不写盘），并如实标注来源。
export async function loadTree({ env = process.env, registryMd, repo, treeHomeDir = treeHome(env), withGit = true } = {}) {
  const p = path.join(path.resolve(String(treeHomeDir)), 'tree.json');
  try {
    const raw = fs.readFileSync(p, 'utf8');
    const tree = JSON.parse(raw);
    tree.meta = { source: 'tree.json', path: p };
    return { ok: true, tree, warning: null };
  } catch (e) {
    const built = await buildTree({ env, registryMd, repo, treeHomeDir, withGit });
    built.tree.meta = { source: 'built-in-memory', path: p, note: 'tree.json 不存在或读不动：这是现算的一份，未写盘；跑 node tree.mjs build 落盘并提交' };
    return { ok: true, tree: built.tree, warning: `tree.json 不可用（${String((e && e.message) || e).slice(0, 120)}），已现算` };
  }
}

// ---------- git 只读查询（/api/tree/git）----------

export async function gitLogOf(repo, { limit = 20 } = {}) {
  const abs = path.resolve(String(repo));
  try {
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return { ok: false, reason: 'path-not-found', repo: abs };
    if (!fs.existsSync(path.join(abs, '.git'))) return { ok: false, reason: 'not-a-git-repo', repo: abs };
  } catch (e) {
    return { ok: false, reason: 'unreadable', repo: abs, detail: String((e && e.message) || e).slice(0, 160) };
  }
  const n = Math.min(Math.max(Number(limit) || 20, 1), 200);
  const [br, head, log] = await Promise.all([
    execGit(['rev-parse', '--abbrev-ref', 'HEAD'], abs),
    execGit(['rev-parse', 'HEAD'], abs),
    execGit(['log', `-${n}`, '--oneline', '--decorate=short'], abs),
  ]);
  if (log.code !== 0) {
    return { ok: false, reason: 'git-error', repo: abs, detail: (log.stderr || log.stdout || '').slice(0, 300) };
  }
  return {
    ok: true, repo: abs,
    branch: br.code === 0 ? br.stdout.trim() : null,
    head: head.code === 0 ? head.stdout.trim() : null,
    log: log.stdout.trim().split(/\r?\n/).filter(Boolean),
  };
}

// ---------- CLI ----------

function usage() {
  return [
    '用法：node tree.mjs <build|show> [--json] [--no-git] [--no-commit] [--registry <registry.md>] [--home <TREE_HOME>]',
    '      node tree.mjs show --truth [--json]                      # 真值复算（只读审计上一份 tree.json）',
    '      node tree.mjs show --audit [--json]                      # owner/retention 只读审计（不清理、不搬迁）',
    '      node tree.mjs build --handover <目录> [--who <实例>] [--note <说明>]   # 生成交接包（写只落在目录）',
    '      node tree.mjs show --verify-handover <目录> [--json]     # 校验交接包（只读）',
    '',
    '  build        重建树 → 写 tree.json + README.md → 只提交结构文件（旁账不入快照）',
    '  show         只打印缩进大纲，不写盘',
    '  --truth      show 变体：treeTruth 只读复算 counts/孤儿/fe manifest 与上报值逐项比对',
    '  --audit      show 变体：只读审计 owner 注册对齐与 retention 到期/格式；findings 非零时 exit 1',
    '  --handover   build 变体：不重建，改为从 TREE_HOME 真源生成交接包到指定目录（manifest 最后写）',
    '  --verify-handover  show 变体：重算交接包每件 bytes/sha256，缺/多/坏逐条报，全程零写入',
    '  --json       机器可读输出',
    '  --no-git     不探测代码仓库的 git（离线/无 git 环境）',
    '  --no-commit  写盘但不提交',
    '  --registry   registry.md 路径（默认 $AGENT_LINK_REGISTRY_MD，再默认 ~/Documents/Qoder/trust-mechanism-20261025/registry.md）',
    '  --home       TREE_HOME（默认 $AGENT_LINK_TREE_HOME，再默认 $AGENT_LINK_HOME/project-tree）',
    '',
    'Agent 直接读树：git -C <TREE_HOME> ls-tree -r HEAD / git log --oneline / cat tree.json',
  ].join('\n');
}

export function parseArgs(argv) {
  const out = {
    cmd: null, json: false, git: true, commit: true, registry: null, home: null, help: false, unknown: null,
    truth: false, audit: false, handover: null, verifyHandover: null, note: null, who: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === 'build' || a === 'show') out.cmd = a;
    else if (a === '--json') out.json = true;
    else if (a === '--no-git') out.git = false;
    else if (a === '--no-commit') out.commit = false;
    else if (a === '--truth') out.truth = true;
    else if (a === '--audit') out.audit = true;
    else if (a === '--handover') out.handover = argv[++i] ?? null;
    else if (a.startsWith('--handover=')) out.handover = a.slice('--handover='.length);
    else if (a === '--verify-handover') out.verifyHandover = argv[++i] ?? null;
    else if (a.startsWith('--verify-handover=')) out.verifyHandover = a.slice('--verify-handover='.length);
    else if (a === '--note') out.note = argv[++i] ?? null;
    else if (a.startsWith('--note=')) out.note = a.slice('--note='.length);
    else if (a === '--who') out.who = argv[++i] ?? null;
    else if (a.startsWith('--who=')) out.who = a.slice('--who='.length);
    else if (a === '--registry') out.registry = argv[++i] ?? null;
    else if (a.startsWith('--registry=')) out.registry = a.slice('--registry='.length);
    else if (a === '--home') out.home = argv[++i] ?? null;
    else if (a.startsWith('--home=')) out.home = a.slice('--home='.length);
    else if (a === '--help' || a === '-h') out.help = true;
    else if (!out.unknown) out.unknown = a;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.cmd) { process.stdout.write(`${usage()}\n`); process.exitCode = args.help ? 0 : 2; return; }
  if (args.unknown) { process.stderr.write(`[tree] 不认识的参数：${args.unknown}\n${usage()}\n`); process.exitCode = 2; return; }
  const home = args.home ? path.resolve(args.home) : treeHome();
  if (args.truth && args.cmd !== 'show') {
    process.stderr.write('[tree] --truth 只配 show 用（只读审计）\n');
    process.exitCode = 2;
    return;
  }
  if (args.audit && args.cmd !== 'show') {
    process.stderr.write('[tree] --audit 只配 show 用（只读审计）\n');
    process.exitCode = 2;
    return;
  }
  if (args.handover && args.cmd !== 'build') {
    process.stderr.write('[tree] --handover 只配 build 用（生成交接包）\n');
    process.exitCode = 2;
    return;
  }
  if (args.verifyHandover && args.cmd !== 'show') {
    process.stderr.write('[tree] --verify-handover 只配 show 用（只读校验）\n');
    process.exitCode = 2;
    return;
  }
  if (args.cmd === 'show') {
    // show --audit：owner/retention 只读审计（tree.show L0；仅追加既有审计链，不改树数据）。
    if (args.audit) {
      const g = await gate({
        verb: 'tree.show', args: { home, audit: 'owner-retention' }, who: 'tree-cli', home,
        exec: async () => {
          const store = await import('#core/tree-store.mjs');
          return { ok: true, audit: await store.auditTreeFields({ home, registryMd: args.registry || defaultRegistryPath() }) };
        },
      });
      const audit = g.result && g.result.audit;
      if (!g.ok || !audit) {
        process.stderr.write(`[tree] 字段审计未执行：${JSON.stringify((g.error) || (audit && audit.error) || '未知')}\n`);
        process.exitCode = 1;
        return;
      }
      if (!audit.ok) {
        if (args.json) process.stdout.write(`${JSON.stringify(audit, null, 2)}\n`);
        else process.stderr.write(`[tree] 字段审计失败：${JSON.stringify(audit.error)}\n`);
        process.exitCode = 1;
        return;
      }
      if (args.json) process.stdout.write(`${JSON.stringify(audit, null, 2)}\n`);
      else {
        process.stdout.write([
          `[audit] ${audit.treeHome}（${audit.registry.path}）`,
          `  owner：${audit.summary.owners.registered} 已注册（其中 stale ${audit.summary.owners.staleRegistered}）/ ${audit.summary.owners.unregistered} 未注册 / ${audit.summary.owners.invalid} 非法`,
          `  retention：${audit.summary.retention.active} 有效 / ${audit.summary.retention.expired} 已到期 / ${audit.summary.retention.noExpiry} 无到期时间 / ${audit.summary.retention.invalid} 非法`,
          `  结论：${audit.clean ? 'CLEAN' : `FINDINGS ${audit.findings}`}（只报告，不清理、不搬迁）`,
        ].join('\n') + '\n');
      }
      if (!audit.clean) process.exitCode = 1;
      return;
    }
    // show --verify-handover：重算交接包每件 bytes/sha256（只读，走 tree.show 的 L0 档）。
    if (args.verifyHandover) {
      const g = await gate({
        verb: 'tree.show', args: { home, verifyHandover: args.verifyHandover }, who: 'tree-cli',
        exec: async () => {
          const store = await import('#core/tree-store.mjs');
          return { ok: true, verified: store.verifyHandoverPackage({ packageDir: args.verifyHandover }) };
        },
      });
      const v = g.result && g.result.verified;
      if (!g.ok || !v) {
        process.stderr.write(`[tree] 校验未执行：${JSON.stringify((g.error) || (v && v.error) || '未知')}\n`);
        process.exitCode = 1;
        return;
      }
      if (args.json) process.stdout.write(`${JSON.stringify(v, null, 2)}\n`);
      else {
        process.stdout.write([
          `[handover] 包目录：${v.packageDir}`,
          `  校验：${v.ok ? 'PASS' : 'FAIL'}（filesChecked ${v.filesChecked}，problems ${v.problems.length}）`,
          ...v.problems.slice(0, 20).map((p) => `  ✖ ${p.code}：${p.detail}`),
        ].join('\n') + '\n');
      }
      if (!v.ok) process.exitCode = 1;
      return;
    }
    // show --truth：treeTruth 只读复算上一份 tree.json（loadTree 现读；tree.json 缺失时现算并在 meta.source 标明）。
    if (args.truth) {
      const g = await gate({
        verb: 'tree.show', args: { home, truth: true }, who: 'tree-cli',
        exec: async () => {
          const loaded = await loadTree({ registryMd: args.registry || defaultRegistryPath(), treeHomeDir: home, withGit: false });
          const truth = treeTruth(loaded.tree, { treeHomeDir: home });
          return { ok: true, loaded, truth };
        },
      });
      if (!g.ok || !g.result) {
        process.stderr.write(`[tree] truth 未执行：${(g.error && g.error.message) || '未知'}\n`);
        process.exitCode = 1;
        return;
      }
      const { loaded, truth } = g.result;
      if (args.json) process.stdout.write(`${JSON.stringify({ source: loaded.tree.meta || null, warning: loaded.warning || null, ...truth }, null, 2)}\n`);
      else {
        process.stdout.write([
          `[truth] ${loaded.tree.meta ? loaded.tree.meta.source : 'tree.json'}（${home}）`,
          `  复算：${truth.ok ? 'PASS' : 'FAIL'}（counts ${truth.checked.counts} 项 / 孤儿 ${truth.checked.orphans} / fe manifest ${truth.checked.feManifests}）`,
          ...truth.problems.slice(0, 20).map((p) => `  ✖ ${p.code}：${p.detail}`),
          ...truth.stale.slice(0, 5).map((p) => `  ⚠ ${p.code}：${p.reason}（跑一次 build 即消除）`),
        ].join('\n') + '\n');
      }
      if (!truth.ok) process.exitCode = 1;
      return;
    }
    const g = await gate({
      verb: 'tree.show', args: { home }, who: 'tree-cli',
      exec: async () => {
        const { tree } = await buildTree({ registryMd: args.registry || defaultRegistryPath(), withGit: args.git, treeHomeDir: home });
        return { ok: true, tree };
      },
    });
    if (!g.ok || !g.result) {
      process.stderr.write(`[tree] show 未执行：${(g.error && g.error.message) || '未知'}\n`);
      process.exitCode = 1;
      return;
    }
    const tree = g.result.tree;
    if (args.json) process.stdout.write(`${JSON.stringify(tree, null, 2)}\n`);
    else process.stdout.write(renderOutline(tree));
    return;
  }
  // build --handover <目录>：生成交接包（不重建树）。挂在 tree.build 的 L1 档下（动作分级表不归本文件管，
  // 新动词会落 L5 fail-closed）；写只落在调用方目录，TREE_HOME 只在锁内读。
  if (args.handover) {
    const g = await gate({
      verb: 'tree.build', args: { home, op: 'handover', out: args.handover, who: args.who || null, note: args.note || null }, who: 'tree-cli',
      exec: async () => {
        const store = await import('#core/tree-store.mjs');
        return await store.buildHandoverPackage({ who: args.who, home, outDir: args.handover, note: args.note });
      },
    });
    const r = g.result;
    if (!g.ok || !r || r.ok === false) {
      const err = (g.error) || (r && r.error) || { code: 'HANDOVER_FAILED', message: '未知' };
      process.stderr.write(`[tree] 交接包未生成：${err.code}：${err.message}${err.next ? `（${err.next}）` : ''}\n`);
      process.exitCode = 1;
      return;
    }
    if (args.json) process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
    else {
      process.stdout.write([
        `[handover] 包目录：${r.outDir}`,
        `  来源：${r.source.home}（seq ${r.source.treeSeq}/rev ${r.source.treeRev}，gitHead ${r.source.gitHead || '无'}）`,
        `  who：${r.manifest.who}`,
        ...r.files.map((f) => `  ${f.role}${f.absent ? '（真源里没有，未收）' : `：${f.bytes} B / sha256 ${(f.sha256 || '').slice(0, 12)}`}`),
        `  manifest.json 最后写：${r.manifestPath}`,
      ].join('\n') + '\n');
    }
    return;
  }
  // build：读 entries → 重建 → 写盘 → 提交，整段在 TREE_HOME 的跨进程锁里，
  // 免得与 hub 的写事务交错时读到半截快照（writeTree 内部同进程重入，不会再抢一次）。
  const g = await gate({
    verb: 'tree.build', args: { home, withGit: args.git, commit: args.commit }, who: 'tree-cli',
    exec: () => withTreeWriteLock(home, async () => {
      const built = await buildTreeCurrent({ registryMd: args.registry || defaultRegistryPath(), withGit: args.git, treeHomeDir: home });
      const w = await writeTree(built.tree, { home, commit: args.commit });
      return { built, w };
    }),
  });
  const out = g.result;
  const gateErr = g.error || (out && out.ok === false ? out.error : null) || (out && out.w && out.w.ok === false ? out.w.error : null);
  if (!out || gateErr) {
    process.stderr.write(`[tree] ${(gateErr && gateErr.code) || 'GATE_FAILED'}：${(gateErr && gateErr.message) || '构建未执行'}${gateErr && gateErr.next ? `（${gateErr.next}）` : ''}\n`);
    process.exitCode = 1;
    return;
  }
  const { tree, stats } = out.built;
  const w = out.w;
  if (args.json) { process.stdout.write(`${JSON.stringify({ ...w, mode: out.built.mode, reason: out.built.reason, changes: out.built.changes, stats, counts: tree.counts }, null, 2)}\n`); if (!w.ok) process.exitCode = 1; return; }
  const s = stats || {};
  process.stdout.write([
    `[tree] ${tree.registry.available ? tree.registry.path : '（registry.md 不可读）'}${tree.registry.available ? `（${tree.registry.bytes} B）` : `：${tree.registry.reason}`}`,
    `  解析：主表 ${s.tableRows ?? 0} 行 / 分节 bullet ${s.bullets ?? 0} 条（无加粗标题 ${s.plainBullets ?? 0}、原文标 pending ${s.undone ?? 0}）/ 子条目并入 ${s.nestedMerged ?? 0} / 跳过 ${(s.skipped || []).length}`,
    `  节点 ${tree.counts.total}：项目 ${tree.counts.projects} / 轮次 ${tree.counts.iterations} / 任务 ${tree.counts.tasks}（done ${tree.counts.done}）/ 产物 ${tree.counts.artifacts} / 技能 ${tree.counts.skills} / 跨项目产物链 ${tree.counts.crossArtifactLinks}`,
    `  代码仓库 git：${tree.repo.git ? `${tree.repo.git.branch || 'detached'} · ${(tree.repo.git.head || '').slice(0, 7)} ${tree.repo.git.commit ? tree.repo.git.commit.subject : ''}` : '不可用'}`,
    `  TREE_HOME：${w.treeHome}`,
    `  构建：${out.built.mode}（${out.built.reason || 'source-unchanged'}，节点补丁 ${out.built.changes}）${w.skipped ? '；零写盘、零提交' : ''}`,
    `  tree.json：${w.treeJson.bytes} B / sha256 ${(w.treeJson.sha256 || '').slice(0, 12)}；README.md：${w.readme.bytes} B / sha256 ${(w.readme.sha256 || '').slice(0, 12)}`,
    w.skipped ? '  git：源未变，未提交' : (w.git.initialized ? '  git：新初始化仓库' : '  git：已有仓库'),
    w.skipped ? '  commit：未执行' : (w.git.commit ? `  commit：${w.git.commit.ok ? 'ok' : '失败'} ${w.git.commit.message}` : '  commit：未提交（--no-commit）'),
    w.git.head ? `  HEAD：${w.git.head}` : '',
    w.git.log && w.git.log.length ? `  log：\n${w.git.log.map((l) => `    ${l}`).join('\n')}` : '',
    w.git.error ? `  ERROR：${w.git.error}` : '',
    (s.skipped || []).length ? `  跳过的行：${s.skipped.slice(0, 10).map((x) => `L${x.line} ${x.why}`).join('；')}` : '',
  ].filter(Boolean).join('\n') + '\n');
  if (!w.ok) process.exitCode = 1;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main().catch((e) => { process.stderr.write(`[tree] ${String((e && e.stack) || e).slice(0, 800)}\n`); process.exitCode = 1; });