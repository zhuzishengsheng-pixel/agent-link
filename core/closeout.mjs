// closeout.mjs —— 工作收尾：每次工作结束的固定工序，不是定期扫描，也不是 agent 写总结。
//
// 设计定位：
//   · 分类、评级、进度全部由程序从数据派生，是确定性规则（纯函数，便于单测）。
//   · agent 只能在 note 里补一句话，不得影响分类与评级。
//   · 产出是 append-only 记录（TREE_HOME/closeout/<YYYY-MM>.jsonl），写一次不再改。
//
// 规则文件：~/.agent-link/closeout-rules.json（AGENT_LINK_HOME 下的 closeout-rules.json）。
// 首次运行时若不存在，写入默认值；文件缺失或损坏也能跑（内置同样的默认值）。
import fs from 'node:fs';
import path from 'node:path';
import { treeHome } from '#core/tree.mjs';
import { homeDir } from '#core/registry.mjs';

export const CLOSEOUT_VERSION = 1;

// 默认规则：与工单给的字面值一致。代码内置同样一份，文件缺失/损坏时直接用它。
export const DEFAULT_RULES = Object.freeze({
  version: 1,
  classify: {
    tempPathMarkers: ['_work/', '\\_work\\', '/tmp/', '\\tmp\\', 'al-cascade', 'Temp/'],
    scratchPolicies: ['scratch'],
    mediaExt: ['.mp4', '.mov', '.mkv', '.wav', '.mp3', '.m4a', '.png', '.jpg', '.jpeg', '.webp', '.psd', '.ai'],
    docExt: ['.md', '.txt', '.docx', '.pdf', '.xlsx', '.pptx'],
    codeExt: ['.mjs', '.js', '.ts', '.py', '.rs', '.json', '.css', '.html', '.sh', '.cmd'],
  },
  verdict: {
    archiveMinBytes: 52428800,
  },
});

export function defaultRules() {
  return JSON.parse(JSON.stringify(DEFAULT_RULES));
}

// 规则文件路径：AGENT_LINK_HOME/closeout-rules.json（默认 ~/.agent-link/closeout-rules.json）。
export function rulesPath(home = homeDir()) {
  return path.join(home, 'closeout-rules.json');
}

function mergeRules(raw) {
  const base = defaultRules();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const out = {
    version: Number.isInteger(raw.version) ? raw.version : base.version,
    classify: { ...base.classify },
    verdict: { ...base.verdict },
  };
  const c = raw.classify && typeof raw.classify === 'object' ? raw.classify : {};
  for (const k of Object.keys(base.classify)) {
    if (Array.isArray(c[k]) && c[k].every((x) => typeof x === 'string')) out.classify[k] = c[k].slice();
  }
  const v = raw.verdict && typeof raw.verdict === 'object' ? raw.verdict : {};
  if (Number.isFinite(v.archiveMinBytes) && v.archiveMinBytes >= 0) out.verdict.archiveMinBytes = v.archiveMinBytes;
  return out;
}

/**
 * 读规则文件；不存在就写入默认值。永不抛。
 * 返回 { ok, rules, path, created, warning }。
 */
export function loadRules({ home = homeDir(), write = true } = {}) {
  const p = rulesPath(home);
  let raw = null;
  let existed = false;
  try {
    raw = fs.readFileSync(p, 'utf8');
    existed = true;
  } catch (e) {
    if (e && e.code !== 'ENOENT') {
      return { ok: true, rules: defaultRules(), path: p, created: false, warning: `规则文件读不出来：${String((e && e.message) || e).slice(0, 160)}` };
    }
  }
  if (!existed) {
    const rules = defaultRules();
    let created = false;
    if (write) {
      try {
        fs.mkdirSync(home, { recursive: true });
        fs.writeFileSync(p, `${JSON.stringify(rules, null, 2)}\n`, 'utf8');
        created = true;
      } catch { /* 写不进去也照跑：用内置默认 */ }
    }
    return { ok: true, rules, path: p, created, warning: created ? null : '规则文件写不进去，本次用内置默认值' };
  }
  try {
    return { ok: true, rules: mergeRules(JSON.parse(raw)), path: p, created: false, warning: null };
  } catch (e) {
    return { ok: true, rules: defaultRules(), path: p, created: false, warning: `规则文件不是合法 JSON，按内置默认跑：${String((e && e.message) || e).slice(0, 120)}` };
  }
}

// ---------- 纯函数：分类 / 评级 / 进度 ----------

function normPath(p) {
  return String(p ?? '').replace(/\\/g, '/').toLowerCase();
}

function extOf(p) {
  const s = String(p ?? '').replace(/\\/g, '/');
  const base = s.slice(s.lastIndexOf('/') + 1);
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i).toLowerCase() : '';
}

/** 分类 + 分类理由（理由给记录与 human 用；class 是唯一权威）。 */
export function classifyWithReason({ path: p, bytes = 0, isDirectory = false, retention = null } = {}, rules = DEFAULT_RULES) {
  const c = (rules && rules.classify) || DEFAULT_RULES.classify;
  const normalized = normPath(p);
  const markers = Array.isArray(c.tempPathMarkers) ? c.tempPathMarkers : [];
  for (const marker of markers) {
    if (!marker) continue;
    if (normalized.includes(normPath(marker))) {
      return { class: 'temp', reason: `路径在 ${marker} 下` };
    }
  }
  const policy = retention && typeof retention === 'object' ? String(retention.policy ?? '') : '';
  const scratch = Array.isArray(c.scratchPolicies) ? c.scratchPolicies : [];
  if (policy && scratch.some((s) => String(s).toLowerCase() === policy.toLowerCase())) {
    return { class: 'temp', reason: `retention.policy=${policy} 属临时策略` };
  }
  const ext = extOf(p);
  if (ext && Array.isArray(c.mediaExt) && c.mediaExt.map((x) => String(x).toLowerCase()).includes(ext)) {
    return { class: 'media', reason: `扩展名 ${ext} 属媒体` };
  }
  if (ext && Array.isArray(c.docExt) && c.docExt.map((x) => String(x).toLowerCase()).includes(ext)) {
    return { class: 'doc', reason: `扩展名 ${ext} 属文档` };
  }
  if (ext && Array.isArray(c.codeExt) && c.codeExt.map((x) => String(x).toLowerCase()).includes(ext)) {
    return { class: 'code', reason: `扩展名 ${ext} 属代码` };
  }
  return { class: 'unknown', reason: ext ? `扩展名 ${ext} 未归类` : '无扩展名，无法归类' };
}

/**
 * 分类：优先级 temp（路径标记 > scratch 策略） > media > doc > code > unknown，命中即返回。
 * 大小写不敏感；路径统一正斜杠后与标记比对。
 */
export function classifyArtifact(input = {}, rules = DEFAULT_RULES) {
  return classifyWithReason(input, rules).class;
}

/**
 * 评级：temp → disposable；大媒体且未被引用 → archive；其余一律 keep（含 unknown，保守不误删）。
 */
export function verdictOf({ class: cls = 'unknown', bytes = 0, referenced = false } = {}, rules = DEFAULT_RULES) {
  const cfg = (rules && rules.verdict) || DEFAULT_RULES.verdict;
  const min = Number.isFinite(cfg.archiveMinBytes) ? cfg.archiveMinBytes : DEFAULT_RULES.verdict.archiveMinBytes;
  if (cls === 'temp') return 'disposable';
  if (cls === 'media' && Number(bytes) > min && !referenced) return 'archive';
  return 'keep';
}

function nodeMap(nodes) {
  const map = new Map();
  for (const n of Array.isArray(nodes) ? nodes : []) {
    if (n && n.id != null) map.set(n.id, n);
  }
  return map;
}

function belongsToProject(node, projectId, byId) {
  if (projectId == null || projectId === '') return true;
  let cur = node;
  const seen = new Set();
  while (cur) {
    if (cur.id === projectId) return true;
    if (cur.parentId == null || seen.has(cur.parentId)) break;
    seen.add(cur.parentId);
    cur = byId.get(cur.parentId) || null;
  }
  return false;
}

/**
 * 项目进度：done/running/pending/blocked 是该 project 下 type==='task' 的按 status 统计。
 * deltaDone：本次收尾的任务若本来 status 就是 done 则 0，否则 1（默认 1）。
 */
export function summarizeProgress(nodes, { projectId = null, taskId = null, now = null } = {}) {
  const list = Array.isArray(nodes) ? nodes : [];
  const byId = nodeMap(list);
  const tasks = list.filter((n) => n && n.type === 'task' && belongsToProject(n, projectId, byId));
  const counts = { done: 0, running: 0, pending: 0, blocked: 0 };
  for (const t of tasks) {
    const s = t.status;
    if (s === 'done' || s === 'running' || s === 'pending' || s === 'blocked') counts[s] += 1;
  }
  const projectNode = projectId == null ? null : (byId.get(projectId) || null);
  const self = taskId == null ? null : (byId.get(taskId) || null);
  const deltaDone = self && self.status === 'done' ? 0 : 1;
  return {
    project: {
      id: projectId ?? null,
      title: projectNode ? (projectNode.title ?? null) : null,
    },
    total: tasks.length,
    done: counts.done,
    running: counts.running,
    pending: counts.pending,
    blocked: counts.blocked,
    deltaDone,
    at: now ? new Date(now).toISOString() : null,
  };
}

function reasonForArtifact(item, cls, verdict) {
  const base = item && item.reason ? String(item.reason) : '';
  if (verdict === 'archive') return `${base}；大媒体未被引用，可归档`;
  return base;
}

/**
 * 生成一条完整收尾记录（纯函数：不读文件、不写文件）。
 * task: { id, title, status, projectId, projectTitle, retention?, who?, note? }
 * artifacts: [{ path, bytes, isDirectory, exists?, referenced? }]（调用方已 fs.stat）
 */
export function collectCloseout({ task = {}, nodes = [], artifacts = [], rules = DEFAULT_RULES, now = null } = {}) {
  const at = now ? new Date(now) : new Date();
  const atIso = at.toISOString();
  const projectId = task.projectId ?? null;
  const progress = summarizeProgress(nodes, { projectId, taskId: task.id ?? null, now: atIso });
  const items = (Array.isArray(artifacts) ? artifacts : []).map((a) => {
    const bytes = Number.isFinite(a && a.bytes) ? a.bytes : 0;
    const referenced = Boolean(a && a.referenced);
    const detail = classifyWithReason({ path: a && a.path, bytes, isDirectory: Boolean(a && a.isDirectory), retention: (a && a.retention) ?? task.retention ?? null }, rules);
    const verdict = verdictOf({ class: detail.class, bytes, referenced }, rules);
    return {
      path: String((a && a.path) ?? ''),
      exists: a && a.exists === false ? false : true,
      class: detail.class,
      bytes,
      verdict,
      referenced,
      reason: reasonForArtifact({ ...a, reason: detail.reason }, detail.class, verdict),
    };
  });
  return {
    at: atIso,
    who: String(task.who ?? '').trim() || 'unknown',
    taskId: task.id ?? null,
    taskTitle: task.title ?? null,
    projectId,
    projectTitle: task.projectTitle ?? progress.project.title ?? null,
    status: task.status ?? null,
    progress,
    artifacts: items,
    note: String(task.note ?? ''),
    rulesVersion: Number.isInteger(rules && rules.version) ? rules.version : CLOSEOUT_VERSION,
  };
}

// ---------- 渲染 ----------

export function humanBytes(n) {
  const bytes = Number(n) || 0;
  if (Math.abs(bytes) < 1024) return `${bytes}B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(1)}${units[i]}`;
}

export function truncatePath(p, max = 60) {
  const s = String(p ?? '');
  const cp = Array.from(s);
  if (cp.length <= max) return s;
  const keep = Math.max(3, max - 3);
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return `${cp.slice(0, head).join('')}...${cp.slice(cp.length - tail).join('')}`;
}

/** 多行人读摘要：收尾 / 项目 / 进度 / 产物 四段。 */
export function renderHuman(record = {}) {
  const p = record.progress || {};
  const lines = [];
  lines.push(`收尾 · ${record.taskTitle ?? '(未命名任务)'}`);
  lines.push(`项目  ${record.projectTitle ?? (p.project && p.project.title) ?? '（未归属项目）'}`);
  lines.push(`进度  ${p.done ?? 0} 完成 / ${p.running ?? 0} 进行中 / ${p.pending ?? 0} 待办  （本次 +${p.deltaDone ?? 0}）`);
  const items = Array.isArray(record.artifacts) ? record.artifacts : [];
  lines.push(`产物  ${items.length} 项`);
  for (const a of items) {
    lines.push(`  ${truncatePath(a.path)}  ${a.class}  ${humanBytes(a.bytes)}  ${a.verdict}  ${a.reason ?? ''}`);
  }
  return lines.join('\n');
}

// ---------- 记录存储（append-only） ----------

export function closeoutDir(home = treeHome()) {
  return path.join(home, 'closeout');
}

export function closeoutFilePath(atIso, home = treeHome()) {
  const d = new Date(atIso);
  const ym = Number.isNaN(d.getTime()) ? new Date().toISOString().slice(0, 7) : d.toISOString().slice(0, 7);
  return path.join(closeoutDir(home), `${ym}.jsonl`);
}

function oneLine(s) {
  return String(s ?? '').replace(/[\r\n\u2028\u2029]+/g, ' ').trim();
}

/** append 一条记录（一行 JSON）。返回 { ok, path, line, error? }。 */
export function appendCloseoutRecord(record, { home = treeHome() } = {}) {
  const safe = { ...record, note: oneLine(record && record.note) };
  const line = JSON.stringify(safe);
  if (line.includes('\n') || line.includes('\r')) {
    return { ok: false, path: null, line: null, error: { code: 'BAD_INPUT', message: '收尾记录序列化后含换行，拒绝写入' } };
  }
  const p = closeoutFilePath(safe.at, home);
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    let before = 0;
    try { before = fs.readFileSync(p, 'utf8').split(/\r?\n/).filter((s) => s.trim()).length; } catch { before = 0; }
    fs.appendFileSync(p, `${line}\n`, 'utf8');
    return { ok: true, path: p, line: before + 1, record: safe };
  } catch (e) {
    const detail = String((e && e.message) || e).slice(0, 200);
    console.error(`[closeout] 记录写不进去：${detail}（${p}）`);
    return { ok: false, path: p, line: null, error: { code: 'CLOSEOUT_WRITE_FAILED', message: `收尾记录写不进去：${detail}`, next: `检查 TREE_HOME/closeout 是否可写：${p}` } };
  }
}

/** 读最近 N 条记录：跨月文件按文件名倒序读，返回最新在前。limit 默认 10，最大 100。 */
export function readCloseoutRecords({ home = treeHome(), limit = 10 } = {}) {
  const n = Math.min(100, Math.max(1, Number(limit) || 10));
  const dir = closeoutDir(home);
  let files = [];
  try {
    files = fs.readdirSync(dir)
      .filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f))
      .sort((a, b) => b.localeCompare(a));
  } catch {
    return { ok: true, path: dir, files: [], records: [], total: 0, bad: 0, available: false, reason: 'not-found' };
  }
  const records = [];
  let bad = 0;
  let total = 0;
  for (const f of files) {
    let raw = '';
    try { raw = fs.readFileSync(path.join(dir, f), 'utf8'); } catch { continue; }
    const rows = raw.split(/\r?\n/).filter((s) => s.trim());
    total += rows.length;
    for (const row of rows) {
      try { records.push(JSON.parse(row)); } catch { bad += 1; }
    }
    if (records.length >= n) break;
  }
  records.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  return { ok: true, path: dir, files, records: records.slice(0, n), total, bad, available: true, reason: null };
}

// ---------- 收集器（返回调用方用的 stat 结果） ----------

/** fs.stat 一个产物；不存在也返回一条（exists:false），不留空洞。 */
export function statArtifact(p) {
  try {
    const st = fs.statSync(p);
    return { path: String(p), exists: true, isDirectory: st.isDirectory(), bytes: st.isDirectory() ? 0 : Number(st.size) || 0 };
  } catch {
    return { path: String(p), exists: false, isDirectory: false, bytes: 0 };
  }
}

/**
 * 收尾一条：collect（纯）+ append（写）。调用方负责提供 nodes/artifacts。
 * 返回 { ok, record, human, path } 或结构化失败；不抛。
 */
export function runCloseout({ task = {}, nodes = [], artifacts = [], rules = null, note = null, who = null, home = treeHome(), now = null } = {}) {
  const loaded = rules || loadRules().rules;
  const t = { ...task, note: note == null ? (task.note ?? '') : note, who: who ?? task.who ?? 'unknown' };
  const record = collectCloseout({ task: t, nodes, artifacts, rules: loaded, now });
  const wrote = appendCloseoutRecord(record, { home });
  if (!wrote.ok) return { ok: false, ...wrote };
  return { ok: true, record: wrote.record, human: renderHuman(wrote.record), path: wrote.path };
}
