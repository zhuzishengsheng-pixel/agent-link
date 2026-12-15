// tree-store.mjs —— 活树的写入口：Agent 干完一笔 → append 进 TREE_HOME/entries.jsonl → 重建树 → git 提交一次。
//
// 三条规矩：
//   · append-only：entries.jsonl 只追加，从不改写；同 id 的 add/update 由 tree.mjs 折叠成"最后状态 + 全量事件"。
//   · 单写者：本进程内用一条 Promise 串行链排队（hub 单进程天然不并发）；跨进程各写各自 TREE_HOME。
//   · 写不被 git 拖垮：条目写成功就算成功；重建/git 失败如实标在返回里（rebuilt:false / git.error），绝不抛。
//
// 落点只有 TREE_HOME（tree.json / README.md / entries.jsonl 三个文件）。代码仓库一律不提交。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  buildTree, buildTreeCurrent, writeTree, loadTree, treeHome, treeJsonPath, entriesPath,
  parseEntries, foldEntries, artifactEvidence, findNode, subtreeOf,
  fileEvidence, defaultRegistryPath, treeTruth,
  // T2b：增量事件流（读侧工具与常量）
  treeEventsPath, readTreeEvents, diffTrees, planTreeResume,
  TREE_DELTA_LOG_FILE, TREE_DELTA_VERSION, TREE_DELTA_MAX_CHANGES,
} from '#core/tree.mjs';
import { treeFreshness, projectFreshness } from '#core/tree-freshness.mjs';
import { slugify, TASK_STATUSES, gitStatus } from '#tree/projects.mjs';
import { isStableIdentity, actorError, homeDir, registryPath, badName, resolveRegisteredActor, PEER_STALE_MS } from '#core/registry.mjs';
import { gitSpawnSpec, runGit } from '#core/git-tool.mjs';
import { loadRules, runCloseout, statArtifact } from '#core/closeout.mjs';

export const TREE_STORE_VERSION = 1;

// T2b：把增量事件流的读侧工具一并从写入口导出（面板/CLI 可只 import 这一处）。
export {
  treeEventsPath, readTreeEvents, diffTrees, planTreeResume,
  TREE_DELTA_LOG_FILE, TREE_DELTA_VERSION, TREE_DELTA_MAX_CHANGES,
};

// ---------- 小工具 ----------

const cell = (s) => String(s ?? '').trim();

function actorOf(...values) {
  const actor = values.map(cell).find(Boolean) || '';
  return isStableIdentity(actor) ? { ok: true, actor } : actorError(actor || null);
}

function requireActor(...values) {
  const r = actorOf(...values);
  return r.ok ? r.actor : r;
}

function fail(code, message, next) {
  return { ok: false, error: { code, message, next: next || null } };
}

function expand(p) {
  const s = cell(p);
  if (!s) return null;
  return path.resolve(s.replace(/^~(?=$|[\\/])/, os.homedir()));
}

function randHex(n = 4) {
  return crypto.randomBytes(Math.ceil(n / 2)).toString('hex').slice(0, n);
}

// 可排序、可读、唯一：e:20261111T1032-ab12
export function newEntryId(prefix = 'e') {
  const d = new Date();
  const p2 = (x) => String(x).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}T${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
  return `${prefix}:${stamp}-${randHex(4)}`;
}

// ---------- 跨进程写锁：TREE_HOME/.lock ----------
//
// 进程内用一条 Promise 链串行还不够：Windows 计划任务、手工 CLI、Linux systemd、另一台机器的
// 同一个 TREE_HOME，都可能同时写 entries.jsonl → 行号错乱 / 重建互相覆盖。所以写事务外层再加一把
// 文件锁（实现与 tree.mjs build 共用一个模块 tree-lock.mjs）：TREE_HOME/.lock 独占创建，内容
// {pid,host,at}；被占时读 pid 判活，本机 pid 已死或超 30s 无心跳才删掉重抢；重试仍拿不到就返回
// 结构化 TREE_LOCKED（绝不抛）。持锁期间有 10s 心跳，长重建不会被误判成残锁。

export {
  TREE_LOCK_FILE, TREE_LOCK_RETRIES_DEFAULT, TREE_LOCK_BACKOFF_MS_DEFAULT, TREE_LOCK_STALE_MS_DEFAULT,
  treeLockPath, inspectTreeLock, acquireTreeLock, releaseTreeLock, withTreeWriteLock,
} from '#core/tree-lock.mjs';
import { withTreeWriteLock } from '#core/tree-lock.mjs';

// 单写者：本进程内串行（Promise 链）+ 跨进程文件锁。前一个失败不影响后一个；抢不到锁时把
// 结构化 TREE_LOCKED 当返回值交给调用方。
let queue = Promise.resolve();

function serial(fn, home = treeHome()) {
  const run = queue.then(() => withTreeWriteLock(home, fn), () => withTreeWriteLock(home, fn));
  queue = run.then(() => undefined, () => undefined);
  return run;
}

// ---------- entries.jsonl 读写 ----------

export function readEntries(home = treeHome()) {
  const p = entriesPath(home);
  let raw;
  try { raw = fs.readFileSync(p, 'utf8'); } catch (e) {
    const enoent = e && e.code === 'ENOENT';
    return { ok: true, path: p, available: false, reason: enoent ? 'not-found' : 'unreadable', lines: 0, records: [], folded: [], bad: [], bytes: 0 };
  }
  const parsed = parseEntries(raw);
  const folded = foldEntries(parsed.records);
  return { ok: true, path: p, available: true, reason: null, lines: parsed.lines, records: parsed.records, folded, bad: parsed.bad, bytes: Buffer.byteLength(raw) };
}

/**
 * append 一行。先读一遍数行号（entries.jsonl 很小；要的是可回查的行号，不是性能）。
 * 返回 { ok, line, path, bytes } 或结构化失败。
 */
export function appendEntry(home, entry, { now = new Date() } = {}) {
  const p = entriesPath(home);
  const line = JSON.stringify(entry);
  if (line.includes('\n') || line.includes('\r')) return fail('BAD_INPUT', 'entry 序列化后含换行', '一条事件必须是一行 JSON');
  try {
    fs.mkdirSync(home, { recursive: true });
    let before = 0;
    try { before = fs.readFileSync(p, 'utf8').split(/\r?\n/).filter((s) => s.trim()).length; } catch { before = 0; }
    fs.appendFileSync(p, `${line}\n`, 'utf8');
    const st = fs.statSync(p);
    return { ok: true, path: p, line: before + 1, bytes: st.size, at: now.toISOString() };
  } catch (e) {
    const detail = String((e && e.message) || e).slice(0, 200);
    console.error(`[tree] entries.jsonl 写不进去：${detail}（${home}）`);
    return fail('TREE_WRITE_FAILED', `entries.jsonl 写不进去：${detail}`, `检查 TREE_HOME 是否可写：${home}`);
  }
}

// ---------- 树状态 / 节点解析 ----------

async function loadState({ withGit = false, home = treeHome() } = {}) {
  const r = await loadTree({ treeHomeDir: home, withGit });
  return r;
}

function descendantNodes(tree, nodeId) {
  return subtreeOf(tree, nodeId) || [];
}

function findProject(tree, ref) {
  const s = cell(ref);
  if (!s) return null;
  const nodes = tree.nodes || [];
  const projects = nodes.filter((n) => n.type === 'project');
  const byId = projects.find((n) => n.id === s);
  if (byId) return byId;
  const byTitle = projects.find((n) => n.title === s);
  if (byTitle) return byTitle;
  const slugId = `p:${slugify(s)}`;
  const bySlug = projects.find((n) => n.id === slugId);
  if (bySlug) return bySlug;
  // 唯一子串匹配（"agent-link" → "agent-link（Agent 的微信）"），多个命中就交回调用方报歧义。
  const hits = projects.filter((n) => n.title.includes(s) || n.id.includes(slugify(s)));
  return hits.length === 1 ? hits[0] : null;
}

function projectCandidates(tree, ref) {
  const s = cell(ref);
  const projects = (tree.nodes || []).filter((n) => n.type === 'project');
  return projects.filter((n) => n.title.includes(s) || n.id.includes(slugify(s))).map((n) => ({ id: n.id, title: n.title }));
}

function findIteration(tree, projectNode, ref) {
  const s = cell(ref);
  if (!s) return null;
  const its = descendantNodes(tree, projectNode.id).filter((n) => n.type === 'iteration' && n.parentId === projectNode.id);
  const byId = its.find((n) => n.id === s);
  if (byId) return byId;
  const byTitle = its.find((n) => n.title === s);
  if (byTitle) return byTitle;
  const hits = its.filter((n) => n.title.includes(s) || n.id.includes(slugify(s)));
  return hits.length === 1 ? hits[0] : null;
}

function uniqueProjectId(tree, name) {
  const base = `p:${slugify(name) || 'misc'}`;
  const ids = new Set((tree.nodes || []).map((n) => n.id));
  if (!ids.has(base)) return base;
  let k = 2;
  while (ids.has(`${base}-${k}`)) k += 1;
  return `${base}-${k}`;
}

function uniqueIterationId(tree, projectId, title) {
  const base = `${projectId}/i:${slugify(title) || 'it'}`;
  const ids = new Set((tree.nodes || []).map((n) => n.id));
  if (!ids.has(base)) return base;
  let k = 2;
  while (ids.has(`${base}-${k}`)) k += 1;
  return `${base}-${k}`;
}

function artifactPathsOf(node) {
  return (Array.isArray(node.artifacts) ? node.artifacts : [])
    .map((a) => (a && a.path ? a.path : null))
    .filter(Boolean);
}

function dedupePaths(list) {
  const seen = new Set();
  const out = [];
  for (const p of list) {
    const k = path.normalize(String(p)).toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(String(p));
  }
  return out;
}

function evidenceOf(paths) {
  return paths.map((p) => artifactEvidence(p)).filter(Boolean);
}

function taskView(node) {
  const paths = artifactPathsOf(node);
  const delivery = node.delivery || null;
  const acceptance = node.acceptance || null;
  return {
    id: node.id,
    parentId: node.parentId,
    type: node.type,
    title: node.title,
    status: node.status ?? null,
    failure: node.failure ?? null,
    assignee: node.assignee ?? null,
    owner: node.owner ?? null,
    evidenceRef: node.evidenceRef ?? null,
    retention: node.retention ?? null,
    createdBy: node.createdBy ?? null,
    creatorSessionId: node.creatorSessionId ?? null,
    createdAt: node.createdAt ?? null,
    updatedAt: node.updatedAt ?? null,
    updatedBy: node.updatedBy ?? (node.provenance && node.provenance.who) ?? null,
    artifact: paths[0] || null,
    artifacts: node.artifacts || [],
    artifactEvidence: paths[0] ? artifactEvidence(paths[0]) : { path: null, exists: false, missing: true, reason: 'no-artifact' },
    delivery,
    acceptance,
    completed: acceptance ? acceptance.status === 'accepted' : false,
    legacyDone: node.status === 'done' && !delivery && !acceptance,
    legacyArchived: Boolean(acceptance && acceptance.status === 'archived'),
    legacyReviewed: Boolean(acceptance && acceptance.status === 'reviewed'),
    live: Boolean(node.live),
    history: Array.isArray(node.history) ? node.history.map((h) => ({
      ...h,
      when: h.when ?? h.at ?? null,
      what: h.what ?? h.text ?? null,
    })) : [],
  };
}

// ---------- 写 + 重建 + 提交 ----------

function commitSummary(w, home) {
  const g = (w && w.git) || {};
  return {
    treeHome: home,
    treeJson: w && w.treeJson ? { path: w.treeJson.path, bytes: w.treeJson.bytes, sha256: w.treeJson.sha256 } : null,
    readme: w && w.readme ? { path: w.readme.path, bytes: w.readme.bytes, sha256: w.readme.sha256 } : null,
    // T2b：本批增量事件（seq/rev/mode/appended）与写日志失败原因，原样外露给调用方。
    delta: w && w.delta ? w.delta : null,
    deltaError: w && w.error ? { code: w.error.code, message: w.error.message, next: w.error.next || null } : null,
    commit: g.commit ? { ok: Boolean(g.commit.ok), message: g.commit.message, detail: g.commit.detail || null } : null,
    head: g.head || null,
    log: g.log || null,
    error: g.error || null,
  };
}

async function rebuildAndCommit({ home, who, action, title }) {
  if (!isStableIdentity(who)) return { rebuilt: false, treeError: actorError(who).error, counts: null, generatedAt: null, write: null, ok: false };
  let tree;
  try {
    const built = await buildTreeCurrent({ entriesHome: home, treeHomeDir: home });
    tree = built.tree;
  } catch (e) {
    const detail = String((e && e.message) || e).slice(0, 300);
    console.error(`[tree] 重建失败（条目已写，树没更新）：${detail}`);
    return {
      rebuilt: false,
      treeError: { code: 'REBUILD_FAILED', message: detail },
      counts: null, generatedAt: null, write: null,
    };
  }
  const msg = `work: ${who} ${action} ${String(title || '').replace(/\s+/g, ' ').slice(0, 80)}`.trim();
  let w;
  try {
    w = await writeTree(tree, { home, commit: true, message: msg });
  } catch (e) {
    const detail = String((e && e.message) || e).slice(0, 300);
    console.error(`[tree] 写盘失败（条目已写）：${detail}`);
    return {
      rebuilt: false,
      treeError: { code: 'TREE_WRITE_FAILED', message: detail },
      counts: tree.counts, generatedAt: tree.generatedAt, write: null,
    };
  }
  const head = w && w.git ? w.git.head : null;
  if (w && w.skipped) {
    return {
      rebuilt: false, skipped: true, treeError: null,
      counts: tree.counts, generatedAt: tree.generatedAt,
      seq: Number.isInteger(tree.seq) ? tree.seq : 0,
      rev: Number.isInteger(tree.rev) ? tree.rev : 0,
      delta: w.delta || null, write: commitSummary(w, home), ok: true,
    };
  }
  if (w && w.ok === false && w.lockError) {
    // 锁在这笔重建时被抢走（理论上不会：外层已持锁）：树文件没写，条目已写，如实标。
    console.error(`[tree] 重建未执行（${w.lockError.code}）：${w.lockError.message}`);
    return {
      rebuilt: false,
      treeError: { code: w.lockError.code, message: w.lockError.message, next: w.lockError.next || null },
      counts: tree.counts, generatedAt: tree.generatedAt, write: null, ok: false,
    };
  }
  if (w && w.ok === false && w.error && w.error.code) {
    // T2b：增量日志写不进去 → 本批没有落盘（tree.json 也没改），如实交回结构化错误。
    console.error(`[tree] 增量日志未写（${w.error.code}）：${w.error.message}`);
    return {
      rebuilt: false,
      treeError: { code: w.error.code, message: w.error.message, next: w.error.next || null },
      counts: tree.counts, generatedAt: tree.generatedAt, write: commitSummary(w, home), delta: w.delta || null, ok: false,
    };
  }
  const gitErr = (w && w.git && w.git.error) ? w.git.error : null;
  if (gitErr) console.error(`[tree] git 失败（树文件已写）：${gitErr}`);
  else console.error(`[tree] ${msg} → ${head || '(无 commit)'} · ${home}`);
  return {
    rebuilt: true,
    treeError: null,
    counts: tree.counts,
    generatedAt: tree.generatedAt,
    // T2b：本批在增量事件流里的位置（无变化时 seq/rev 不前移）。
    seq: Number.isInteger(tree.seq) ? tree.seq : 0,
    rev: Number.isInteger(tree.rev) ? tree.rev : 0,
    delta: w && w.delta ? w.delta : null,
    entries: tree.entries ? { path: tree.entries.path, lines: tree.entries.lines, folded: tree.entries.folded, badCount: tree.entries.badCount || 0 } : null,
    write: commitSummary(w, home),
    // 文件写成了但 git 失败：如实标，不把整笔判失败。
    gitError: (w && w.git && w.git.error) ? w.git.error : null,
    ok: Boolean(w && w.ok),
  };
}

function baseEntry({ id, parentId, type, title, status, assignee, createdBy, owner, evidenceRef, retention, at, artifacts, action, who, text, project, iteration, extra }) {
  return {
    id,
    parentId: parentId ?? null,
    type,
    title,
    status: status ?? null,
    assignee: assignee ?? null,
    createdBy: createdBy ?? null,
    // 一等字段（G-TREE-05）：只在本次显式提供时落进条目；省略=不写，折叠时自动保留旧值。
    ...(owner !== undefined ? { owner } : {}),
    ...(evidenceRef !== undefined ? { evidenceRef } : {}),
    ...(retention !== undefined ? { retention } : {}),
    at,
    artifacts: Array.isArray(artifacts) ? artifacts : [],
    action,
    provenance: { source: 'agent', who: who ?? null, text: text || '' },
    ...(project ? { project } : {}),
    ...(iteration ? { iteration } : {}),
    ...(extra || {}),
  };
}

// 一等字段边界校验：owner/evidenceRef 收字符串，retention 收普通对象并校验 policy/expiresAt；
// 字符串 trim 后为空按 null（= 清空）处理。类型不对返回结构化 BAD_INPUT，不静默丢。
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

function validExpiresAt(value) {
  if (typeof value !== 'string') return false;
  const match = ISO_DATE.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function normalizeFieldArgs({ owner, evidenceRef, retention }) {
  const str = (name, v) => {
    if (v === undefined) return { ok: true, value: undefined };
    if (v === null) return { ok: true, value: null };
    if (typeof v !== 'string') return { ok: false, what: `${name} 必须是字符串或 null：${String(v).slice(0, 80)}` };
    return { ok: true, value: v.trim() || null };
  };
  const o = str('owner', owner);
  if (!o.ok) return { error: fail('BAD_INPUT', o.what, 'owner/evidenceRef 传字符串或 null；不想改就整个省略') };
  const e = str('evidenceRef', evidenceRef);
  if (!e.ok) return { error: fail('BAD_INPUT', e.what, 'owner/evidenceRef 传字符串或 null；不想改就整个省略') };
  let r = { ok: true, value: undefined };
  if (retention === null) r = { ok: true, value: null };
  else if (retention !== undefined) {
    if (typeof retention !== 'object' || Array.isArray(retention)) {
      r = { ok: false, what: `retention 必须是对象或 null：${String(retention).slice(0, 80)}` };
    } else if (retention.policy != null && typeof retention.policy !== 'string') {
      r = { ok: false, what: `retention.policy 必须是字符串或 null：${String(retention.policy).slice(0, 80)}` };
    } else if (retention.expiresAt != null && !validExpiresAt(retention.expiresAt)) {
      r = { ok: false, what: `retention.expiresAt 必须是 ISO 8601 日期或时间：${String(retention.expiresAt).slice(0, 80)}` };
    } else {
      r = { ok: true, value: { ...retention } };
    }
  }
  if (!r.ok) return { error: fail('BAD_INPUT', r.what, 'retention 传对象 {policy?, expiresAt?} 或 null；expiresAt 用 ISO 8601；不想改就整个省略') };
  return { ok: true, owner: o.value, evidenceRef: e.value, retention: r.value };
}

function registryHomeFor(treeHomeDir = treeHome()) {
  return process.env.AGENT_LINK_HOME ? homeDir() : path.dirname(path.resolve(treeHomeDir));
}

function ownerStatus(owner, registryHome, now) {
  if (owner == null) return { status: 'unset', canonical: null, stale: null, reportedAt: null };
  if (typeof owner !== 'string' || !owner.trim() || badName(owner.trim())) {
    return { status: 'invalid', canonical: null, stale: null, reportedAt: null, message: 'owner 不是合法实例名' };
  }
  const actor = resolveRegisteredActor({ name: owner, home: registryHome });
  if (!actor.ok) return { status: 'unregistered', canonical: null, stale: null, reportedAt: null, message: actor.error.message };
  const reportedAt = actor.entry.reportedAt || null;
  const seen = reportedAt ? Date.parse(reportedAt) : NaN;
  const ageMs = Number.isFinite(seen) ? Math.max(0, now - seen) : null;
  return {
    status: 'registered', canonical: actor.name, reportedAt,
    ageMs, stale: ageMs == null ? null : ageMs > PEER_STALE_MS,
  };
}

function retentionStatus(retention, now) {
  if (retention == null) return { status: 'unset', expiresAt: null };
  if (typeof retention !== 'object' || Array.isArray(retention)) {
    return { status: 'invalid', expiresAt: null, message: 'retention 不是对象' };
  }
  if (retention.policy != null && typeof retention.policy !== 'string') {
    return { status: 'invalid', expiresAt: retention.expiresAt ?? null, message: 'policy 不是字符串' };
  }
  const expiresAt = retention.expiresAt ?? null;
  if (expiresAt == null) return { status: 'no-expiry', expiresAt: null };
  if (!validExpiresAt(expiresAt)) return { status: 'invalid', expiresAt, message: 'expiresAt 不是 ISO 8601 日期或时间' };
  return { status: Date.parse(expiresAt) <= now ? 'expired' : 'active', expiresAt };
}

function validateOwnerWrite(owner, home) {
  if (owner == null) return null;
  const status = ownerStatus(owner, registryHomeFor(home), Date.now());
  if (status.status === 'registered') return null;
  return fail('OWNER_NOT_REGISTERED', status.message || `owner 不是已注册实例名：${owner}`, '先 link_register；stale 仍是已注册，不因离线拒绝');
}

function writeResult({ action, project, iteration, task, appended, rebuiltInfo, who, title }) {
  return {
    ok: true,
    action,
    who: who || null,
    project: project ? { id: project.id, title: project.title } : null,
    iteration: iteration ? { id: iteration.id, title: iteration.title } : null,
    task: task || null,
    entry: appended.length ? { id: appended[appended.length - 1].id, line: appended[appended.length - 1].line, path: appended[0].path, appended } : null,
    rebuilt: Boolean(rebuiltInfo && rebuiltInfo.rebuilt),
    treeError: (rebuiltInfo && rebuiltInfo.treeError) || null,
    gitError: (rebuiltInfo && rebuiltInfo.gitError) || null,
    tree: rebuiltInfo && rebuiltInfo.counts
      ? {
        treeHome: rebuiltInfo.write ? rebuiltInfo.write.treeHome : null,
        generatedAt: rebuiltInfo.generatedAt,
        counts: rebuiltInfo.counts,
        seq: rebuiltInfo.seq ?? null,
        rev: rebuiltInfo.rev ?? null,
        delta: rebuiltInfo.delta ?? (rebuiltInfo.write ? rebuiltInfo.write.delta : null) ?? null,
        entries: rebuiltInfo.entries || null,
        treeJson: rebuiltInfo.write ? rebuiltInfo.write.treeJson : null,
        commit: rebuiltInfo.write ? rebuiltInfo.write.commit : null,
        head: rebuiltInfo.write ? rebuiltInfo.write.head : null,
        log: rebuiltInfo.write ? rebuiltInfo.write.log : null,
        error: rebuiltInfo.write ? rebuiltInfo.write.error : null,
      }
      : null,
    next: 'Agent 侧可直接读 TREE_HOME：git -C <TREE_HOME> log --oneline / cat tree.json',
    title,
  };
}

/**
 * 在项目/轮次下加一条任务（项目/轮次不存在可按参数自动建）。产物路径算 bytes/sha256（≤4MiB）。
 * 返回 { ok, project, iteration, task, entry, tree:{...,commit} }；任何失败都是结构化 error，不抛。
 */
export async function addTaskEntry({
  project, title, iteration = null, assignee = null, createdBy = null, creatorSessionId = null, artifact = null, who = null, note = null,
  owner = null, evidenceRef = null, retention = null,
} = {}) {
  return serial(() => addTaskEntryInner({ project, title, iteration, assignee, createdBy, creatorSessionId, artifact, who, note, owner, evidenceRef, retention }));
}

async function addTaskEntryInner({ project, title, iteration, assignee, createdBy, creatorSessionId, artifact, who, note, owner, evidenceRef, retention }) {
  if (typeof title !== 'string' || !title.trim()) {
    return fail('BAD_INPUT', 'missing title', 'link_task_add 需要 title（这一笔干了什么）');
  }
  if (typeof project !== 'string' || !project.trim()) {
    return fail('BAD_INPUT', 'missing project', '传项目 id 或项目名；项目不存在会按名字建');
  }
  for (const [k, v] of [['assignee', assignee], ['createdBy', createdBy], ['who', who]]) {
    if (v != null && typeof v !== 'string') return fail('BAD_INPUT', `${k} 必须是字符串`, '改成字符串或整个省略');
  }
  const fields = normalizeFieldArgs({ owner, evidenceRef, retention });
  if (fields.error) return fields.error;
  const ownerError = validateOwnerWrite(fields.owner, treeHome());
  if (ownerError) return ownerError;
  const by = requireActor(who, createdBy);
  if (typeof by !== 'string') return by;
  const home = treeHome();
  const st = await loadState();
  const tree = st.tree;
  const nowIso = new Date().toISOString();

  let projectNode = findProject(tree, project);
  const appended = [];
  const toAppend = [];

  if (!projectNode) {
    if (/^p:/.test(cell(project)) || /[\\/]/.test(project)) {
      const cands = projectCandidates(tree, project);
      return fail('NO_PROJECT', `树里没有这个项目：${project}`, cands.length ? `也许你要的是：${cands.map((c) => `${c.id}（${c.title}）`).join('；')}` : '先 link_project_create 建项目，或传项目名（不是 id）');
    }
    const pid = uniqueProjectId(tree, project);
    const pe = baseEntry({
      id: pid, parentId: 'root', type: 'project', title: project.trim(), status: null,
      assignee: null, createdBy: by, at: nowIso, artifacts: [], action: 'add', who: by,
      text: `link_task_add 自动建项目：${project.trim()}`,
    });
    toAppend.push(pe);
    projectNode = { id: pid, title: project.trim(), parentId: 'root', type: 'project' };
  }

  let iterationNode = null;
  if (iteration) {
    iterationNode = findIteration(tree, projectNode, iteration) || null;
    if (!iterationNode) {
      const iid = uniqueIterationId(tree, projectNode.id, iteration);
      const ie = baseEntry({
        id: iid, parentId: projectNode.id, type: 'iteration', title: cell(iteration), status: null,
        assignee: null, createdBy: by, at: nowIso, artifacts: [], action: 'add', who: by,
        text: `link_task_add 自动建轮次：${cell(iteration)}`,
        extra: { project: projectNode.title },
      });
      toAppend.push(ie);
      iterationNode = { id: iid, title: cell(iteration), parentId: projectNode.id, type: 'iteration' };
    }
  } else {
    iterationNode = findIteration(tree, projectNode, '活实录');
    if (!iterationNode) {
      const iid = uniqueIterationId(tree, projectNode.id, '活实录');
      const ie = baseEntry({
        id: iid, parentId: projectNode.id, type: 'iteration', title: '活实录', status: null,
        assignee: null, createdBy: by, at: nowIso, artifacts: [], action: 'add', who: by,
        text: 'link_task_add 自动建轮次：活实录（未指定轮次时的默认落点）',
        extra: { project: projectNode.title },
      });
      toAppend.push(ie);
      iterationNode = { id: iid, title: '活实录', parentId: projectNode.id, type: 'iteration' };
    }
  }

  const absArtifact = artifact == null ? null : expand(artifact);
  const artifacts = absArtifact ? [absArtifact] : [];
  const taskId = `${iterationNode.id}/e:${newEntryId('t').slice(2)}`;
  const entry = baseEntry({
    id: taskId, parentId: iterationNode.id, type: 'task', title: title.trim(), status: 'pending',
    assignee: assignee || null, createdBy: by, at: nowIso, artifacts, action: 'add', who: by,
    text: note || `link_task_add：${title.trim()}`,
    // 派单会话：回执按它定向。不记，多会话实例上就会 AMBIGUOUS_RECIPIENT 发不出去。
    extra: { creatorSessionId: creatorSessionId || null },
    project: projectNode.title, iteration: iterationNode.title,
    // add 时 null 视为「未设置」，条目不写这三个键（保持 entries.jsonl 旧读法兼容）。
    owner: fields.owner ?? undefined, evidenceRef: fields.evidenceRef ?? undefined, retention: fields.retention ?? undefined,
  });
  toAppend.push(entry);

  for (const e of toAppend) {
    const r = appendEntry(home, e);
    if (!r.ok) return { ...r, appended, partial: appended.length > 0 };
    appended.push({ id: e.id, line: r.line, path: r.path, type: e.type });
  }

  const rebuilt = await rebuildAndCommit({ home, who: by, action: 'add', title: title.trim() });
  const task = {
    id: entry.id, parentId: entry.parentId, type: 'task', title: entry.title, status: 'pending',
    assignee: assignee || null, createdBy: by, createdAt: nowIso, updatedAt: nowIso, updatedBy: by,
    owner: fields.owner ?? null, evidenceRef: fields.evidenceRef ?? null, retention: fields.retention ?? null,
    artifact: absArtifact, artifacts: evidenceOf(artifacts), live: true,
    history: [{ action: 'add', at: nowIso, who: by, status: 'pending', artifacts, text: entry.provenance.text, line: appended[appended.length - 1].line }],
  };
  return writeResult({ action: 'add', project: projectNode, iteration: iterationNode, task, appended, rebuiltInfo: rebuilt, who: by, title: title.trim() });
}

/**
 * 改任务状态 / 追加产物，记一条 update 事件（不改写旧行）。
 * task 可传节点 id（link_task_add 返回的 task.id）；taskId 传 1-based 整数时按项目内任务顺序兼容老客户端。
 */
export async function updateTaskEntry({
  project = null, task = null, taskId = null, status = undefined, artifact = undefined, updatedBy = null, who = null, note = null,
  owner = undefined, evidenceRef = undefined, retention = undefined,
} = {}) {
  return serial(() => updateTaskEntryInner({ project, task, taskId, status, artifact, updatedBy, who, note, owner, evidenceRef, retention }));
}

async function updateTaskEntryInner({ project, task, taskId, status, artifact, updatedBy, who, note, owner, evidenceRef, retention }) {
  if (status !== undefined && !TASK_STATUSES.includes(status)) {
    return fail('BLOCKED', `非法状态：${String(status)}`, `状态只能是 ${TASK_STATUSES.join(' / ')}`);
  }
  // 沉默失败是真实的坑：main 那边执行失败时什么都没写，上级只能靠人盯。
  // 所以 failed 必须带原因，不写就不许标。
  if (status === 'failed' && !String(note ?? '').trim()) {
    return fail('FAILED_REASON_REQUIRED',
      '标 failed 必须带 note 说明失败原因',
      'link_task_update status=failed 时写清：卡在哪一步 / 报什么错 / 下一步等谁');
  }
  if (artifact !== undefined && artifact !== null && typeof artifact !== 'string') {
    return fail('BAD_INPUT', `artifact 必须是路径字符串：${String(artifact)}`, '--artifact <路径>；不想改就整个省略');
  }
  const fields = normalizeFieldArgs({ owner, evidenceRef, retention });
  if (fields.error) return fields.error;
  const ownerError = validateOwnerWrite(fields.owner, treeHome());
  if (ownerError) return ownerError;
  const fieldsProvided = owner !== undefined || evidenceRef !== undefined || retention !== undefined;
  if (status === undefined && (artifact === undefined || artifact === null) && !fieldsProvided) {
    return fail('BAD_INPUT', '没有要改的字段', '传 status / artifact / owner / evidenceRef / retention 至少一个');
  }
  const ref = task != null ? task : taskId;
  if (ref == null || ref === '') return fail('BAD_INPUT', 'missing task', '传 task=<link_task_add 返回的 task.id>');

  const home = treeHome();
  const st = await loadState();
  const tree = st.tree;

  let node = typeof ref === 'string' ? findNode(tree, ref) : null;
  let resolvedBy = node ? 'node-id' : null;

  // 兼容老客户端：taskId 是整数时，按项目内任务（按树顺序）第 n 个解析。
  if (!node && (typeof ref === 'number' || /^\d+$/.test(String(ref)))) {
    const pNode = findProject(tree, project || '');
    if (!pNode) return fail('NO_PROJECT', `没有这个项目：${String(project)}`, 'link_project_list 看项目');
    const tasks = descendantNodes(tree, pNode.id).filter((n) => n.type === 'task');
    const n = Number(ref);
    node = tasks[n - 1] || null;
    resolvedBy = node ? 'legacy-index' : null;
    if (!node) return fail('NO_TASK', `项目 ${pNode.title} 里没有第 ${n} 个任务`, `link_task_list 看任务（共 ${tasks.length} 个）`);
  }
  if (!node) {
    return fail('NO_TASK', `树里没有这个任务节点：${String(ref)}`, 'link_task_add 返回的 task.id 就是节点 id；link_task_list 可查');
  }

  const by = requireActor(who, updatedBy);
  if (typeof by !== 'string') return by;
  const nowIso = new Date().toISOString();
  const before = { status: node.status ?? null, artifacts: artifactPathsOf(node) };
  const absArtifact = artifact === undefined || artifact === null ? null : expand(artifact);
  const norm = (p) => path.normalize(String(p)).toLowerCase();
  const artifactIsNew = Boolean(absArtifact) && !before.artifacts.some((p) => norm(p) === norm(absArtifact));
  const statusChanged = status !== undefined && status !== before.status;
  // 一等字段变化：只比较本次显式提供的键；没提供=保留旧值（不擦除）。
  const sameVal = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const fieldChanged = {
    owner: owner !== undefined && !sameVal(node.owner, fields.owner),
    evidenceRef: evidenceRef !== undefined && !sameVal(node.evidenceRef, fields.evidenceRef),
    retention: retention !== undefined && !sameVal(node.retention, fields.retention),
  };
  const anyFieldChanged = fieldChanged.owner || fieldChanged.evidenceRef || fieldChanged.retention;
  if (!artifactIsNew && !statusChanged && !anyFieldChanged) {
    return fail('BAD_INPUT', '这次调用没有实际变化', '状态没变、产物也没新增、字段也没变；换一个 status/artifact/owner 等');
  }
  const newPaths = artifactIsNew ? dedupePaths([...before.artifacts, absArtifact]) : before.artifacts;
  const newStatus = status === undefined ? (node.status ?? null) : status;

  const parent = node.parentId ? findNode(tree, node.parentId) : null;
  const projectNode = parent ? (parent.type === 'project' ? parent : findNode(tree, parent.parentId)) : null;
  const what = [];
  if (statusChanged) what.push(`状态 ${before.status ?? '无'}→${status}`);
  if (artifactIsNew) what.push(`产物 +${absArtifact}`);
  if (fieldChanged.owner) what.push(`owner ${node.owner ?? '无'}→${fields.owner ?? '无'}`);
  if (fieldChanged.evidenceRef) what.push(`evidenceRef ${node.evidenceRef ?? '无'}→${fields.evidenceRef ?? '无'}`);
  if (fieldChanged.retention) what.push(`retention ${node.retention ? JSON.stringify(node.retention) : '无'}→${fields.retention ? JSON.stringify(fields.retention) : '无'}`);
  const prevDelivery = node.delivery || null;
  let newDelivery = prevDelivery;
  if (newStatus === 'done' && (!newDelivery || artifactIsNew)) {
    newDelivery = { at: nowIso, by, artifact: newPaths[0] || null, note: note || (prevDelivery && prevDelivery.note) || null };
  }

  const entry = baseEntry({
    id: node.id, parentId: node.parentId ?? null, type: node.type === 'project' || node.type === 'iteration' ? node.type : 'task',
    title: node.title, status: newStatus, assignee: node.assignee ?? null, createdBy: node.createdBy ?? null,
    // 只把本次显式提供的键写进 update 条目：省略的键由折叠保留旧值（不擦除）。
    owner: fields.owner, evidenceRef: fields.evidenceRef, retention: fields.retention,
    at: nowIso, artifacts: newPaths, action: 'update', who: by,
    text: note || `link_task_update：${what.join('；') || '更新'}`,
    project: projectNode ? projectNode.title : undefined,
    iteration: parent && parent.type === 'iteration' ? parent.title : undefined,
    extra: {
      delivery: newDelivery,
      acceptance: node.acceptance || null,
      // 失败原因结构化保留在节点上：面板与回执都读这一处，不靠正文猜。
      failure: newStatus === 'failed'
        ? { note: String(note || (node.failure && node.failure.note) || '').trim() || null, at: nowIso, by }
        : (node.failure || null),
    },
  });
  const r = appendEntry(home, entry);
  if (!r.ok) return r;
  const appended = [{ id: entry.id, line: r.line, path: r.path, type: entry.type }];

  const rebuilt = await rebuildAndCommit({ home, who: by, action: 'update', title: node.title });
  const taskOut = {
    ...taskView(node),
    // 本次写的原因要能随返回体传给回执（taskView 读的是折叠后的旧节点，拿不到这次新写的 note）。
    note: (note != null && String(note).trim()) ? String(note).trim() : (node.note ?? null),
    status: newStatus,
    updatedAt: nowIso,
    updatedBy: by,
    owner: owner === undefined ? (node.owner ?? null) : fields.owner,
    evidenceRef: evidenceRef === undefined ? (node.evidenceRef ?? null) : fields.evidenceRef,
    retention: retention === undefined ? (node.retention ?? null) : fields.retention,
    artifacts: evidenceOf(newPaths),
    artifact: newPaths[0] || null,
    delivery: newDelivery,
    acceptance: node.acceptance || null,
    completed: Boolean(node.acceptance && node.acceptance.status === 'accepted'),
    legacyDone: false,
    live: true,
    history: [...(Array.isArray(node.history) ? node.history : []), { action: 'update', at: nowIso, who: by, status: newStatus, artifacts: newPaths, text: entry.provenance.text, line: r.line }],
    resolvedBy,
  };
  const proj = projectNode ? { id: projectNode.id, title: projectNode.title } : null;
  const it = parent && parent.type === 'iteration' ? { id: parent.id, title: parent.title } : null;
  return writeResult({ action: 'update', project: proj, iteration: it, task: taskOut, appended, rebuiltInfo: rebuilt, who: by, title: node.title });
}

function cloneJson(value, fallback = null) {
  if (value == null) return fallback;
  try { return JSON.parse(JSON.stringify(value)); } catch { return fallback; }
}

function migrationError(code, message, results = [], extra = {}) {
  return {
    ok: false,
    action: 'migrate-ownership',
    error: { code, message, next: extra.next || null, ...(extra.details ? { details: extra.details } : {}) },
    results,
    appended: [],
    rebuilt: false,
    ...extra,
  };
}

/**
 * Append-only 归属迁移：同一 id 只追加 update，历史 entries 一行不改。
 * 只显式改 owner/evidenceRef；结构、任务事实与产物原样保留。整批只重建并提交一次。
 */
export async function migrateOwnership({ updates = [], who = null, note = null, home = treeHome() } = {}) {
  if (!Array.isArray(updates)) return migrationError('BAD_INPUT', 'updates 必须是数组');
  if (note != null && typeof note !== 'string') return migrationError('BAD_INPUT', 'note 必须是字符串或 null');
  const targetHome = path.resolve(String(home || treeHome()));
  const actor = requireActor(who);
  if (typeof actor !== 'string') return { ...actor, action: 'migrate-ownership', results: [], appended: [], rebuilt: false };

  const normalized = [];
  const results = [];
  const seen = new Map();
  for (const raw of updates) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return migrationError('BAD_INPUT', '每条 update 必须是对象', results);
    }
    const id = cell(raw.id);
    const owner = cell(raw.owner !== undefined ? raw.owner : raw.to);
    const evidenceRef = cell(raw.evidenceRef);
    const from = raw.from == null ? null : cell(raw.from);
    if (!id) return migrationError('BAD_INPUT', 'update.id 不能为空', results);
    if (!owner) return migrationError('BAD_INPUT', `update.owner/to 不能为空：${id}`, results);
    if (!evidenceRef) return migrationError('BAD_INPUT', `update.evidenceRef 不能为空：${id}`, results);
    const item = { id, owner, evidenceRef, from, reason: cell(raw.reason) || null, confidence: cell(raw.confidence) || null };
    const prev = seen.get(id);
    if (prev) {
      if (prev.owner !== owner || prev.evidenceRef !== evidenceRef || prev.from !== from) {
        return migrationError('CONFLICTING_UPDATE', `同一 id 的重复 update 载荷冲突：${id}`, results, {
          details: [{ id, first: prev, duplicate: item }],
        });
      }
      results.push({ id, status: 'duplicate', duplicateOf: id });
      continue;
    }
    seen.set(id, item);
    normalized.push(item);
  }

  return serial(async () => {
    const home = targetHome;
    const st = await loadState({ home });
    const tree = st.tree;
    const nodes = new Map((tree.nodes || []).map((node) => [node.id, node]));
    const registryHome = registryHomeFor(home);
    const ambiguousOwners = new Set(['unknown', 'shared', 'local-win']);
    const invalid = [];
    for (const item of normalized) {
      const node = nodes.get(item.id);
      if (!node) {
        invalid.push({ id: item.id, code: 'NO_NODE', message: `树里没有这个节点：${item.id}` });
        continue;
      }
      if (!['project', 'iteration', 'task'].includes(node.type)) {
        invalid.push({ id: item.id, code: 'UNSUPPORTED_NODE_TYPE', message: `节点类型不能写 entries update：${node.type}` });
        continue;
      }
      if (ownerStatus(item.owner, registryHome, Date.now()).status !== 'registered' || ambiguousOwners.has(item.owner.toLowerCase())) {
        invalid.push({ id: item.id, code: 'OWNER_NOT_REGISTERED', message: `owner 不是已注册实例名：${item.owner}` });
        continue;
      }
      const current = cell(node.owner) || null;
      if (item.from && item.from !== current) {
        invalid.push({ id: item.id, code: 'STALE_OWNER', message: `owner 已变化：${item.from} → ${current || '无'}` });
      }
    }
    if (invalid.length) {
      return migrationError('BAD_INPUT', '归属迁移校验失败，未追加任何条目', results, {
        details: invalid,
        treeHome: home,
        tree: { seq: tree.seq ?? 0, rev: tree.rev ?? 0, commit: null, head: null },
      });
    }

    if (!normalized.length) {
      return {
        ok: true,
        action: 'migrate-ownership',
        who: actor,
        note: note || null,
        results,
        appended: [],
        rebuilt: false,
        treeHome: home,
        tree: { seq: tree.seq ?? 0, rev: tree.rev ?? 0, commit: null, head: null },
      };
    }

    const at = new Date().toISOString();
    const appended = [];
    for (const item of normalized) {
      const node = nodes.get(item.id);
      const provenance = cloneJson(node.provenance);
      const entry = {
        id: node.id,
        parentId: node.parentId ?? null,
        type: node.type,
        title: node.title,
        status: node.status ?? null,
        assignee: node.assignee ?? null,
        createdBy: node.createdBy ?? null,
    creatorSessionId: node.creatorSessionId ?? null,
        owner: item.owner,
        evidenceRef: item.evidenceRef,
        at,
        artifacts: artifactPathsOf(node),
        action: 'update',
        provenance,
      };
      const r = appendEntry(home, entry);
      if (!r.ok) {
        return {
          ...r,
          action: 'migrate-ownership',
          who: actor,
          results,
          appended,
          partial: appended.length > 0,
          rebuilt: false,
          treeHome: home,
        };
      }
      appended.push({ id: item.id, line: r.line, path: r.path, type: entry.type });
      results.push({
        id: item.id,
        status: 'appended',
        from: cell(node.owner) || null,
        to: item.owner,
        evidenceRef: item.evidenceRef,
        reason: item.reason,
        confidence: item.confidence,
        line: r.line,
      });
    }

    const rebuilt = await rebuildAndCommit({ home, who: actor, action: 'migrate-ownership', title: `ownership:${normalized.length}` });
    const treeOut = {
      treeHome: home,
      seq: rebuilt.seq ?? tree.seq ?? 0,
      rev: rebuilt.rev ?? tree.rev ?? 0,
      commit: rebuilt.write && rebuilt.write.commit ? rebuilt.write.commit : null,
      head: rebuilt.write && rebuilt.write.head ? rebuilt.write.head : null,
      treeJson: rebuilt.write && rebuilt.write.treeJson ? rebuilt.write.treeJson : null,
      entries: rebuilt.entries || null,
      delta: rebuilt.delta || null,
    };
    return {
      ok: Boolean(rebuilt.rebuilt),
      action: 'migrate-ownership',
      who: actor,
      note: note || null,
      results,
      appended,
      rebuilt: Boolean(rebuilt.rebuilt),
      treeError: rebuilt.treeError || null,
      gitError: rebuilt.gitError || null,
      treeHome: home,
      tree: treeOut,
      commit: treeOut.commit,
      seq: treeOut.seq,
      rev: treeOut.rev,
    };
  });
}

function resolveTaskNode(tree, { project = null, task = null, taskId = null } = {}) {
  const ref = task != null ? task : taskId;
  if (ref == null || ref === '') return { error: fail('BAD_INPUT', 'missing task', '传 task=<link_task_add 返回的 task.id>') };
  let node = typeof ref === 'string' ? findNode(tree, ref) : null;
  let resolvedBy = node ? 'node-id' : null;
  if (!node && (typeof ref === 'number' || /^\d+$/.test(String(ref)))) {
    const pNode = findProject(tree, project || '');
    if (!pNode) return { error: fail('NO_PROJECT', `没有这个项目：${String(project)}`, 'link_project_list 看项目') };
    const tasks = descendantNodes(tree, pNode.id).filter((n) => n.type === 'task');
    node = tasks[Number(ref) - 1] || null;
    resolvedBy = node ? 'legacy-index' : null;
  }
  if (!node || node.type !== 'task') return { error: fail('NO_TASK', `树里没有这个任务：${String(ref)}`, 'link_task_list 看任务节点 id') };
  return { node, resolvedBy };
}

/**
 * 任务交付：owner 报告“我做完了/产物在这里”。只写 delivery，不写 accepted。
 * 验收必须由 acceptTaskEntry 单独完成，避免 ack 冒充完成。
 */
export async function deliverTaskEntry({
  project = null, task = null, taskId = null, artifact = null, note = null, by = null, who = null,
} = {}) {
  return serial(() => deliverTaskEntryInner({ project, task, taskId, artifact, note, by, who }));
}

async function deliverTaskEntryInner({ project, task, taskId, artifact, note, by, who }) {
  if (artifact != null && typeof artifact !== 'string') return fail('BAD_INPUT', 'artifact 必须是路径字符串', '--artifact <路径>');
  const home = treeHome();
  const st = await loadState();
  const tree = st.tree;
  const found = resolveTaskNode(tree, { project, task, taskId });
  if (found.error) return found.error;
  const { node, resolvedBy } = found;
  const nowIso = new Date().toISOString();
  const actor = requireActor(by, who);
  if (typeof actor !== 'string') return actor;
  const absArtifact = artifact == null ? null : expand(artifact);
  const beforePaths = artifactPathsOf(node);
  const newPaths = absArtifact ? dedupePaths([...beforePaths, absArtifact]) : beforePaths;
  const delivery = {
    at: nowIso,
    by: actor,
    artifact: absArtifact || beforePaths[0] || null,
    note: note == null ? null : String(note),
  };
  const parent = node.parentId ? findNode(tree, node.parentId) : null;
  const projectNode = parent ? (parent.type === 'project' ? parent : findNode(tree, parent.parentId)) : null;
  const entry = baseEntry({
    id: node.id, parentId: node.parentId ?? null, type: 'task',
    title: node.title, status: 'done', assignee: node.assignee ?? null, createdBy: node.createdBy ?? null,
    at: nowIso, artifacts: newPaths, action: 'update', who: actor,
    text: note || 'link_task_ack：交付（待验收）',
    project: projectNode ? projectNode.title : undefined,
    iteration: parent && parent.type === 'iteration' ? parent.title : undefined,
    extra: { delivery, acceptance: node.acceptance || null },
  });
  const r = appendEntry(home, entry);
  if (!r.ok) return r;
  const rebuilt = await rebuildAndCommit({ home, who: actor, action: 'update', title: node.title });
  const taskOut = {
    ...taskView(node),
    status: 'done',
    updatedAt: nowIso,
    updatedBy: actor,
    artifact: newPaths[0] || null,
    artifacts: evidenceOf(newPaths),
    delivery,
    acceptance: node.acceptance || null,
    completed: Boolean(node.acceptance && node.acceptance.status === 'accepted'),
    legacyDone: false,
    resolvedBy,
  };
  const proj = projectNode ? { id: projectNode.id, title: projectNode.title } : null;
  return writeResult({ action: 'deliver', project: proj, iteration: null, task: taskOut, appended: [{ id: entry.id, line: r.line, path: r.path, type: entry.type }], rebuiltInfo: rebuilt, who: actor, title: node.title });
}

// ---------- 工作收尾（closeout） ----------
//
// 每次工作结束的固定工序：程序从树数据派生分类/评级/进度，append 一条 closeout 记录。
// 规则：agent 只能在 note 里补一句话；记录写一次不再改。写失败绝不影响验收结果。

function referencedPathsOf(node, acceptance) {
  const set = new Set();
  const add = (p) => { if (p) set.add(path.normalize(String(p)).toLowerCase()); };
  if (node.delivery) add(node.delivery.artifact);
  if (acceptance && acceptance.evidence && acceptance.evidence.kind === 'artifact') add(acceptance.evidence.ref);
  return set;
}

async function writeCloseoutForNode({ home, tree, node, acceptance = null, note = null, who = null, now = null, projectNode = null }) {
  const rules = loadRules().rules;
  const acceptanceNow = acceptance ?? node.acceptance ?? null;
  const refs = referencedPathsOf(node, acceptanceNow);
  const artifacts = artifactPathsOf(node).map((p) => ({
    ...statArtifact(p),
    referenced: refs.has(path.normalize(String(p)).toLowerCase()),
  }));
  let proj = projectNode;
  if (!proj) {
    const parent = node.parentId ? findNode(tree, node.parentId) : null;
    proj = parent ? (parent.type === 'project' ? parent : findNode(tree, parent.parentId)) : null;
  }
  // 进度按“本次收尾后”的树算：把这一笔的 acceptance 贴回节点（不改盘上数据，只用于计算）。
  const nodes = (tree.nodes || []).map((n) => (n && n.id === node.id ? { ...n, acceptance: acceptanceNow } : n));
  const task = {
    id: node.id,
    title: node.title,
    status: node.status ?? 'done',
    projectId: proj ? proj.id : null,
    projectTitle: proj ? proj.title : null,
    retention: node.retention ?? null,
    who: who || 'unknown',
    note: note ?? '',
  };
  return runCloseout({ task, nodes, artifacts, rules, note, who, home, now });
}

/**
 * 手动收尾（MCP link_closeout）：任务必须已 done（已交付/已验收）。
 * 身份由调用方从当前注册会话取，不接受自报。
 */
export async function closeoutTaskEntry({ project = null, task = null, taskId = null, note = null, by = null, who = null } = {}) {
  return serial(() => closeoutTaskEntryInner({ project, task, taskId, note, by, who }));
}

async function closeoutTaskEntryInner({ project, task, taskId, note, by, who }) {
  const home = treeHome();
  const st = await loadState();
  const tree = st.tree;
  const found = resolveTaskNode(tree, { project, task, taskId });
  if (found.error) return found.error;
  const { node } = found;
  if ((node.status ?? null) !== 'done') {
    return fail('NOT_CLOSED', `任务还没到 done（当前 ${node.status ?? 'null'}），不能收尾`, '先交付并验收，或在工作确实结束时再收尾');
  }
  const actor = requireActor(by, who);
  if (typeof actor !== 'string') return actor;
  const nowIso = new Date().toISOString();
  let out;
  try {
    out = await writeCloseoutForNode({ home, tree, node, acceptance: node.acceptance ?? null, note, who: actor, now: nowIso });
  } catch (e) {
    return fail('CLOSEOUT_FAILED', `收尾计算失败：${String((e && e.message) || e).slice(0, 200)}`, '检查 TREE_HOME/closeout 是否可写');
  }
  if (!out || !out.ok) {
    return out && out.error ? out : fail('CLOSEOUT_WRITE_FAILED', '收尾记录写不进去', `检查 TREE_HOME/closeout 是否可写：${home}`);
  }
  return { ok: true, action: 'closeout', taskId: node.id, record: out.record, human: out.human, path: out.path };
}

function normalizeAcceptanceEvidence(raw) {
  if (raw == null) return null;
  if (typeof raw === 'string') return { kind: 'human', ref: null, note: raw };
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = ['artifact', 'human', 'message', 'external'].includes(raw.kind) ? raw.kind : 'human';
  return { kind, ref: raw.ref ? String(raw.ref) : null, note: raw.note ? String(raw.note) : null };
}

/**
 * 任务验收：accepted/rejected。accepted 会检查交付存在；artifact 证据会现读文件。
 */
export async function acceptTaskEntry({
  project = null, task = null, taskId = null, decision = 'accept', evidence = null, note = null, by = null, who = null,
} = {}) {
  return serial(() => acceptTaskEntryInner({ project, task, taskId, decision, evidence, note, by, who }));
}

async function acceptTaskEntryInner({ project, task, taskId, decision, evidence, note, by, who }) {
  const act = String(decision || 'accept').toLowerCase();
  if (act !== 'accept' && act !== 'reject') return fail('BAD_INPUT', 'decision 只能是 accept|reject', '传 decision=accept 或 reject');
  const home = treeHome();
  const st = await loadState();
  const tree = st.tree;
  const found = resolveTaskNode(tree, { project, task, taskId });
  if (found.error) return found.error;
  const { node, resolvedBy } = found;
  if (!node.delivery && !(node.acceptance && ['archived', 'reviewed'].includes(node.acceptance.status))) {
    return fail('NOT_DELIVERED', '任务还没有交付记录，不能验收', '先由 owner 调用 link_task_ack 写交付');
  }
  const nowIso = new Date().toISOString();
  const actor = requireActor(by, who);
  if (typeof actor !== 'string') return actor;
  const ev = normalizeAcceptanceEvidence(evidence);
  if (act === 'accept' && ev && ev.kind === 'artifact') {
    if (!ev.ref) return fail('BAD_INPUT', 'artifact 验收需要 evidence.ref 路径', 'evidence={kind:"artifact",ref:"<绝对路径>"}');
    const ae = artifactEvidence(ev.ref);
    if (!ae.exists) return fail('EVIDENCE_MISSING', `验收证据文件不存在：${ae.path || ev.ref}`, '换一个存在的产物或改 kind=human');
    ev.evidence = ae;
  }
  const acceptance = {
    status: act === 'accept' ? 'accepted' : 'rejected',
    at: nowIso,
    by: actor,
    evidence: ev,
    note: note == null ? null : String(note),
  };
  const parent = node.parentId ? findNode(tree, node.parentId) : null;
  const projectNode = parent ? (parent.type === 'project' ? parent : findNode(tree, parent.parentId)) : null;
  const entry = baseEntry({
    id: node.id, parentId: node.parentId ?? null, type: 'task',
    title: node.title, status: node.status ?? 'done', assignee: node.assignee ?? null, createdBy: node.createdBy ?? null,
    at: nowIso, artifacts: artifactPathsOf(node), action: 'update', who: actor,
    text: note || (act === 'accept' ? 'link_task_accept：通过验收' : 'link_task_accept：退回'),
    project: projectNode ? projectNode.title : undefined,
    iteration: parent && parent.type === 'iteration' ? parent.title : undefined,
    extra: { delivery: node.delivery || null, acceptance },
  });
  const r = appendEntry(home, entry);
  if (!r.ok) return r;
  const rebuilt = await rebuildAndCommit({ home, who: actor, action: 'update', title: node.title });
  const taskOut = {
    ...taskView(node),
    status: node.status ?? 'done',
    updatedAt: nowIso,
    updatedBy: actor,
    delivery: node.delivery || null,
    acceptance,
    completed: acceptance.status === 'accepted',
    legacyDone: false,
    resolvedBy,
  };
  const proj = projectNode ? { id: projectNode.id, title: projectNode.title } : null;
  const out = writeResult({ action: act, project: proj, iteration: null, task: taskOut, appended: [{ id: entry.id, line: r.line, path: r.path, type: entry.type }], rebuiltInfo: rebuilt, who: actor, title: node.title });
  // 工作收尾：验收通过后自动记一条（不是定期扫描，也不接受 agent 改分类/评级）。
  // 失败只写一行日志，绝不影响验收结果；closeout 内部不再调 accept，不会递归。
  if (act === 'accept') {
    try {
      const co = await writeCloseoutForNode({ home, tree, node, acceptance, note: null, who: actor, now: nowIso, projectNode });
      if (co && co.ok) out.closeout = { ok: true, recorded: true, path: co.path };
      else out.closeout = { ok: false, recorded: false, error: (co && co.error) || null };
    } catch (e) {
      console.error(`[closeout] 验收后收尾记录失败（不影响验收）：${String((e && e.message) || e).slice(0, 200)}`);
      out.closeout = { ok: false, recorded: false, error: { code: 'CLOSEOUT_FAILED', message: String((e && e.message) || e).slice(0, 200) } };
    }
  }
  return out;
}

function gitStatusFromNode(node) {
  const g = node && node.git;
  if (!g) return { available: false, reason: 'no-git-path' };
  if (g.available === false) return { ...g };
  if (g.error) return { available: false, reason: 'git-error', detail: String(g.error), gitPath: g.repo || g.path || null };
  if (g.initialized === false) return { available: false, reason: g.reason || 'git-error', gitPath: g.path || g.repo || null };
  return {
    available: true,
    gitPath: g.repo || g.path || null,
    branch: g.branch || null,
    detached: Boolean(g.detached),
    empty: Boolean(g.empty),
    commit: g.commit || null,
  };
}

/**
 * 任务溯源（tree 真源）：项目 git + 任务交付/验收 + 产物现读证据。
 */
export async function taskProvenanceFromTree({ project = null, task = null, taskId = null } = {}) {
  try {
    const st = await loadState();
    const tree = st.tree;
    const found = resolveTaskNode(tree, { project, task, taskId });
    if (found.error) return found.error;
    const { node } = found;
    const parent = node.parentId ? findNode(tree, node.parentId) : null;
    const projectNode = parent ? (parent.type === 'project' ? parent : findNode(tree, parent.parentId)) : null;
    const paths = artifactPathsOf(node);
    let gitState = gitStatusFromNode(projectNode);
    if (!gitState.available && projectNode && projectNode.gitPath) {
      try { gitState = await gitStatus(projectNode.gitPath); } catch { /* 保留 no-git-path */ }
    }
    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      project: projectNode ? {
        id: projectNode.id, name: projectNode.title, createdAt: projectNode.createdAt ?? null,
        gitPath: projectNode.git && (projectNode.git.repo || projectNode.git.path) ? (projectNode.git.repo || projectNode.git.path) : (projectNode.gitPath || null),
        git: projectNode.git || null, gitStatus: gitState, path: treeHome(),
      } : null,
      task: taskView(node),
      artifactEvidence: paths[0] ? artifactEvidence(paths[0]) : { path: null, exists: false, missing: true, reason: 'no-artifact' },
      pointers: {
        self: `/api/provenance?project=${encodeURIComponent(projectNode ? projectNode.id : '')}&task=${encodeURIComponent(node.id)}`,
        tree: treeJsonPath(), entries: entriesPath(), treeHome: treeHome(),
      },
    };
  } catch (e) {
    return fail('TREE_UNAVAILABLE', `任务溯源读不出来：${String((e && e.message) || e).slice(0, 200)}`, '检查 TREE_HOME');
  }
}

/**
 * 历史账归档：把旧版 status=done 但没有 delivery/acceptance 的任务统一标成 archived。
 * 这不是“验收通过”：completed 仍为 false；只是不再占待处理，原始记录全部保留。
 */
export async function archiveLegacyTasks({ by = null, note = '旧账统一归档；保留原记录，不宣称已验证' } = {}) {
  return serial(async () => {
    const actor = requireActor(by);
    if (typeof actor !== 'string') return actor;
    const home = treeHome();
    const st = await loadState();
    const tree = st.tree;
    const nodes = tree.nodes || [];
    const legacy = nodes.filter((n) => n.type === 'task' && n.status === 'done' && !n.delivery && !n.acceptance);
    if (!legacy.length) return { ok: true, action: 'archive-legacy', archived: 0, ids: [], rebuilt: false };
    const at = new Date().toISOString();
    const ids = [];
    for (const node of legacy) {
      const parent = node.parentId ? findNode(tree, node.parentId) : null;
      const projectNode = parent ? (parent.type === 'project' ? parent : findNode(tree, parent.parentId)) : null;
      const entry = baseEntry({
        id: node.id, parentId: node.parentId ?? null, type: 'task',
        title: node.title, status: node.status ?? 'done', assignee: node.assignee ?? null, createdBy: node.createdBy ?? null,
        at, artifacts: artifactPathsOf(node), action: 'update', who: actor,
        text: `历史账归档：${note}`,
        project: projectNode ? projectNode.title : undefined,
        iteration: parent && parent.type === 'iteration' ? parent.title : undefined,
        extra: {
          delivery: null,
          acceptance: {
            status: 'archived', at, by: actor,
            evidence: { kind: 'historical-policy', ref: null, note },
            note,
          },
        },
      });
      const r = appendEntry(home, entry);
      if (!r.ok) return { ...r, archived: ids.length, ids, partial: true };
      ids.push(node.id);
    }
    const rebuilt = await rebuildAndCommit({ home, who: actor, action: 'update', title: `archive-legacy:${ids.length}` });
    return {
      ok: Boolean(rebuilt && rebuilt.rebuilt !== false),
      action: 'archive-legacy',
      archived: ids.length,
      ids,
      treeHome: home,
      rebuilt: Boolean(rebuilt && rebuilt.rebuilt),
      tree: rebuilt,
    };
  });
}

/**
 * 历史账复核：只把 archived 标成 reviewed（证据已看，但不是验收）。
 * accepted 仍走 acceptTaskEntry；reviewed 不会让 completed 变 true。
 */
export async function reviewLegacyTask({ task, evidence = null, note = null, by = null } = {}) {
  return serial(async () => {
    const actor = requireActor(by);
    if (typeof actor !== 'string') return actor;
    const home = treeHome();
    const st = await loadState();
    const tree = st.tree;
    const found = resolveTaskNode(tree, { task });
    if (found.error) return found.error;
    const node = found.node;
    if (!node.acceptance || node.acceptance.status !== 'archived') {
      return fail('NOT_ARCHIVED', '只有历史账 archived 任务可以标已核', '先由归档流程处理，或直接验收');
    }
    const at = new Date().toISOString();
    const ev = normalizeAcceptanceEvidence(evidence);
    const acceptance = { status: 'reviewed', at, by: actor, evidence: ev, note: note == null ? null : String(note) };
    const parent = node.parentId ? findNode(tree, node.parentId) : null;
    const projectNode = parent ? (parent.type === 'project' ? parent : findNode(tree, parent.parentId)) : null;
    const entry = baseEntry({
      id: node.id, parentId: node.parentId ?? null, type: 'task',
      title: node.title, status: node.status ?? 'done', assignee: node.assignee ?? null, createdBy: node.createdBy ?? null,
      at, artifacts: artifactPathsOf(node), action: 'update', who: actor,
      text: note || '历史账复核：证据已看，未验收',
      project: projectNode ? projectNode.title : undefined,
      iteration: parent && parent.type === 'iteration' ? parent.title : undefined,
      extra: { delivery: node.delivery || null, acceptance },
    });
    const r = appendEntry(home, entry);
    if (!r.ok) return r;
    const rebuilt = await rebuildAndCommit({ home, who: actor, action: 'update', title: node.title });
    return {
      ok: true, action: 'review-legacy', task: { ...taskView(node), acceptance, legacyReviewed: true, completed: false },
      appended: [{ id: entry.id, line: r.line, path: r.path, type: entry.type }], rebuilt,
    };
  });
}

/**
 * 建项目（entries 里的 project 事件）。同标题已存在 → BLOCKED（沿用老语义，不造第二个同名项目）。
 * gitPath：目录存在才 git init，失败只给 warning 不阻断。
 */
export async function createProjectEntry({ name, gitPath = null, createdBy = null, who = null } = {}) {
  return serial(() => createProjectEntryInner({ name, gitPath, createdBy, who }));
}

async function createProjectEntryInner({ name, gitPath, createdBy, who }) {
  if (typeof name !== 'string' || !name.trim()) {
    return fail('BAD_INPUT', 'missing name', 'link_project_create 需要 name');
  }
  if (gitPath != null && typeof gitPath !== 'string') {
    return fail('BAD_INPUT', `git 路径必须是字符串：${String(gitPath)}`, '省略 gitPath 或传一个已存在的目录');
  }
  const home = treeHome();
  const st = await loadState();
  const tree = st.tree;
  const existing = findProject(tree, name.trim());
  if (existing && existing.title === name.trim()) {
    return fail('BLOCKED', `项目已存在：${existing.id}（${existing.title}）`, `直接 link_task_add project=${existing.id} 往上挂任务`);
  }
  const by = requireActor(who, createdBy);
  if (typeof by !== 'string') return by;
  const nowIso = new Date().toISOString();
  const pid = uniqueProjectId(tree, name.trim());

  const warnings = [];
  let git = null;
  if (gitPath != null && cell(gitPath)) {
    const abs = expand(gitPath);
    try {
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
        git = { initialized: false, reason: 'path-not-found', path: abs };
        warnings.push(`git 路径不存在或不是目录，已跳过 git init：${abs}`);
      } else if (fs.existsSync(path.join(abs, '.git'))) {
        git = { initialized: false, reason: 'already-a-repo', path: abs };
      } else {
        const spec = gitSpawnSpec(['init'], { cwd: abs, timeoutMs: 15000 });
        if (spec.error) throw new Error(spec.error.message);
        const { spawnSync } = await import('node:child_process');
        const rr = spawnSync(spec.command, spec.args, {
          cwd: abs,
          windowsHide: true,
          encoding: 'utf8',
          timeout: 15000,
          env: spec.env,
        });
        git = rr.status === 0 ? { initialized: true, path: abs } : { initialized: false, reason: 'init-failed', path: abs, detail: String(rr.stderr || rr.stdout || '').slice(0, 200) };
        if (rr.status !== 0) warnings.push(`git init 失败（不影响建项目）：${String(rr.stderr || rr.stdout || '').slice(0, 160)}`);
      }
    } catch (e) {
      git = { initialized: false, reason: 'init-failed', path: abs, detail: String((e && e.message) || e).slice(0, 200) };
      warnings.push(`git init 异常（不影响建项目）：${String((e && e.message) || e).slice(0, 160)}`);
    }
  }

  let gitState = null;
  if (gitPath) {
    try { gitState = await gitStatus(expand(gitPath)); } catch { /* 保留 warning */ }
  }
  const entry = baseEntry({
    id: pid, parentId: 'root', type: 'project', title: name.trim(), status: null,
    assignee: null, createdBy: by, at: nowIso, artifacts: [], action: 'add', who: by,
    text: `link_project_create：${name.trim()}${gitPath ? `（gitPath=${expand(gitPath)}）` : ''}`,
    extra: gitPath ? { gitPath: expand(gitPath), ...(gitState ? { git: gitState } : {}) } : undefined,
  });
  const r = appendEntry(home, entry);
  if (!r.ok) return r;
  const appended = [{ id: entry.id, line: r.line, path: r.path, type: 'project' }];
  const rebuilt = await rebuildAndCommit({ home, who: by, action: 'add', title: `project ${name.trim()}` });
  const out = writeResult({
    action: 'add', project: { id: pid, title: name.trim() }, iteration: null,
    task: null, appended, rebuiltInfo: rebuilt, who: by, title: name.trim(),
  });
  return { ...out, project: { id: pid, name: name.trim(), title: name.trim(), createdAt: nowIso, gitPath: gitPath ? expand(gitPath) : null }, git, warnings };
}

/** 在项目下建一个轮次（entries 里的 iteration 事件）。 */
export async function addIterationEntry({ project, title, createdBy = null, who = null } = {}) {
  return serial(async () => {
    if (typeof title !== 'string' || !title.trim()) return fail('BAD_INPUT', 'missing title', 'link_iteration_add 需要 title');
    if (typeof project !== 'string' || !project.trim()) return fail('BAD_INPUT', 'missing project', '传项目 id 或名字');
    const home = treeHome();
    const st = await loadState();
    const tree = st.tree;
    const pNode = findProject(tree, project);
    if (!pNode) return fail('NO_PROJECT', `树里没有这个项目：${project}`, 'link_project_create 或 link_project_list');
    const exist = findIteration(tree, pNode, title.trim());
    if (exist && exist.title === title.trim()) return fail('BLOCKED', `轮次已存在：${exist.id}（${exist.title}）`, `直接 link_task_add project=${pNode.id} iteration=${exist.id}`);
    const by = requireActor(who, createdBy);
    if (typeof by !== 'string') return by;
    const nowIso = new Date().toISOString();
    const iid = uniqueIterationId(tree, pNode.id, title.trim());
    const entry = baseEntry({
      id: iid, parentId: pNode.id, type: 'iteration', title: title.trim(), status: null,
      assignee: null, createdBy: by, at: nowIso, artifacts: [], action: 'add', who: by,
      text: `link_iteration_add：${title.trim()}`, extra: { project: pNode.title },
    });
    const r = appendEntry(home, entry);
    if (!r.ok) return r;
    const appended = [{ id: entry.id, line: r.line, path: r.path, type: 'iteration' }];
    const rebuilt = await rebuildAndCommit({ home, who: by, action: 'add', title: `iteration ${title.trim()}` });
    return writeResult({
      action: 'add', project: { id: pNode.id, title: pNode.title }, iteration: { id: iid, title: title.trim() },
      task: null, appended, rebuiltInfo: rebuilt, who: by, title: title.trim(),
    });
  });
}

// ---------- 读（面板/Agent 共用的树视图）---------

/**
 * G-TREE-05：owner/retention 只读审计。重新计算当前树但不写 tree.json/entries/git；
 * 不移动、不删除、不清理任何文件。stale 的已注册 owner 仍算 registered，只作提示。
 */
export async function auditTreeFields({
  home = treeHome(), registryMd, repo, now = Date.now(), limit = 200,
} = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  if (!Number.isFinite(nowMs)) return fail('BAD_INPUT', 'now 必须是有效时间戳');
  const cap = Number.isInteger(limit) && limit >= 0 ? Math.min(limit, 1000) : 200;
  const inputStamp = () => [entriesPath(home), registryPath(registryHomeFor(home)), path.resolve(registryMd || defaultRegistryPath()),
    path.join(home, 'agent-file-events', 'batches.jsonl'), path.join(home, 'agent-file-events', 'events.jsonl')]
    .map((file) => { try { const st = fs.statSync(file); return `${file}:${st.size}:${st.mtimeMs}`; } catch (e) { return `${file}:${e.code || 'missing'}`; } }).join('|');
  try {
    const before = inputStamp();
    const built = await buildTree({ registryMd, repo, treeHomeDir: home, entriesHome: home, withGit: false });
    const tree = built.tree;
    const registryHome = registryHomeFor(home);
    const registryFile = registryPath(registryHome);
    let registryAvailable = false;
    let registeredCount = 0;
    let declaredCount = 0;
    let invalidCount = 0;
    const ownerCache = new Map();
    const statusFor = (owner) => {
      if (!ownerCache.has(owner)) ownerCache.set(owner, ownerStatus(owner, registryHome, nowMs));
      return ownerCache.get(owner);
    };
    try {
      const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
      registryAvailable = Boolean(registry && registry.instances && typeof registry.instances === 'object' && !Array.isArray(registry.instances));
      for (const name of Object.keys(registry.instances || {})) {
        const status = statusFor(name).status;
        if (status === 'registered') registeredCount += 1;
        else if (registry.instances[name] && registry.instances[name].source === 'declared') declaredCount += 1;
        else invalidCount += 1;
      }
    } catch { /* 缺失/坏 registry 如实标不可用；owner 会逐项报 unregistered */ }

    const owners = [];
    const retention = [];
    const summary = {
      nodes: (tree.nodes || []).length,
      owners: { set: 0, registered: 0, staleRegistered: 0, unregistered: 0, invalid: 0 },
      retention: { set: 0, active: 0, expired: 0, noExpiry: 0, invalid: 0 },
    };
    for (const node of tree.nodes || []) {
      if (node.owner != null) {
        const status = statusFor(node.owner);
        summary.owners.set += 1;
        summary.owners[status.status] += 1;
        if (status.status === 'registered' && status.stale) summary.owners.staleRegistered += 1;
        if (owners.length < cap) owners.push({ nodeId: node.id, type: node.type, title: node.title, owner: node.owner, ...status });
      }
      if (node.retention != null) {
        const status = retentionStatus(node.retention, nowMs);
        summary.retention.set += 1;
        summary.retention[status.status === 'no-expiry' ? 'noExpiry' : status.status] += 1;
        if (retention.length < cap) retention.push({ nodeId: node.id, type: node.type, title: node.title, retention: node.retention, ...status });
      }
    }
    if (inputStamp() !== before) {
      return fail('AUDIT_SOURCE_CHANGED', '审计期间源文件发生变化，本次结论作废', '等写入结束后重跑审计');
    }
    const inputFindings = [];
    if ((tree.entries.bad || []).length) inputFindings.push({ code: 'ENTRIES_CORRUPT', count: tree.entries.bad.length });
    if (!registryAvailable) inputFindings.push({ code: 'REGISTRY_UNAVAILABLE', path: registryFile });
    const findings = summary.owners.unregistered + summary.owners.invalid + summary.retention.expired + summary.retention.invalid + inputFindings.length;
    return {
      ok: true,
      kind: 'tree-owner-retention-audit',
      at: new Date(nowMs).toISOString(),
      treeHome: path.resolve(home),
      tree: { generatedAt: tree.generatedAt || null, source: tree.meta || null, counts: tree.counts || null },
      registry: { path: registryFile, available: registryAvailable, registeredCount, declaredCount, invalidCount },
      inputs: { entries: { available: tree.entries.available, badCount: (tree.entries.bad || []).length }, findings: inputFindings },
      summary,
      owners,
      retention,
      truncated: { owners: summary.owners.set > owners.length, retention: summary.retention.set > retention.length },
      findings,
      clean: findings === 0,
      next: '本审计不改写历史、不执行清理；到期项若需物理处理，走 G-TREE-03 逐项审批隔离/恢复',
    };
  } catch (e) {
    return fail('TREE_UNAVAILABLE', `字段审计失败：${String((e && e.message) || e).slice(0, 200)}`, '检查 TREE_HOME 与 registry.md');
  }
}

/** 项目列表从树读。返回 { ok, source:'tree', treeHome, projects:[{id,name,createdAt,taskCount,byStatus,git}], total }。 */
export async function listProjectsFromTree() {
  try {
    const st = await loadState();
    const tree = st.tree;
    const nodes = tree.nodes || [];
    // 读侧必须自曝"这是哪一次快照、有没有过期"：允许落后，不允许看起来最新。
    const fresh = treeFreshness(tree);
    const freshById = new Map(fresh.projects.map((f) => [f.id, f]));
    const projects = nodes.filter((n) => n.type === 'project').map((p) => {
      const tasks = descendantNodes(tree, p.id).filter((n) => n.type === 'task');
      const byStatus = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0]));
      for (const t of tasks) if (byStatus[t.status] !== undefined) byStatus[t.status] += 1;
      return {
        id: p.id, name: p.title, title: p.title, createdAt: p.createdAt ?? null,
        taskCount: tasks.length, byStatus, git: p.git || null,
        gitPath: p.gitPath || (p.git && (p.git.repo || p.git.path)) || null,
        live: Boolean(p.live),
        freshness: freshById.get(p.id) || null,
      };
    });
    return {
      ok: true, source: 'tree', treeHome: treeHome(), generatedAt: tree.generatedAt,
      snapshotAt: fresh.snapshotAt, snapshotAgeMs: fresh.snapshotAgeMs,
      stale: fresh.stale, staleProjects: fresh.staleProjects, unknownProjects: fresh.unknownProjects,
      projects, total: projects.length, warning: st.warning || null,
    };
  } catch (e) {
    return fail('TREE_UNAVAILABLE', `树读不出来：${String((e && e.message) || e).slice(0, 200)}`, '检查 TREE_HOME 与 registry.md；hub 不受影响');
  }
}

/** 项目任务从树读。返回 { ok, project, tasks, total, byStatus, treeHome }。 */
export async function listTasksFromTree({ project, status = undefined } = {}) {
  if (status !== undefined && !TASK_STATUSES.includes(status)) {
    return fail('BLOCKED', `非法状态：${String(status)}`, `状态只能是 ${TASK_STATUSES.join(' / ')}`);
  }
  if (typeof project !== 'string' || !project.trim()) return fail('BAD_INPUT', 'missing project', 'link_task_list 需要 project（id 或名字）');
  try {
    const st = await loadState();
    const tree = st.tree;
    const pNode = findProject(tree, project);
    if (!pNode) {
      const cands = projectCandidates(tree, project);
      return fail('NO_PROJECT', `树里没有这个项目：${project}`, cands.length ? `也许你要的是：${cands.map((c) => c.id).join('；')}` : 'link_project_list 看全部项目');
    }
    const all = descendantNodes(tree, pNode.id).filter((n) => n.type === 'task');
    const tasks = (status === undefined ? all : all.filter((t) => t.status === status)).map(taskView);
    const byStatus = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0]));
    for (const t of all) if (byStatus[t.status] !== undefined) byStatus[t.status] += 1;
    // 单项目查询只探测这一个仓库，不做整树扫描（列表才逐个探）。
    const snapshotAt = tree.generatedAt || null;
    const parsedAt = snapshotAt ? Date.parse(snapshotAt) : NaN;
    const snapshotAgeMs = Number.isNaN(parsedAt) ? null : Math.max(0, Date.now() - parsedAt);
    return {
      ok: true, source: 'tree', treeHome: treeHome(), project: { id: pNode.id, name: pNode.title },
      snapshotAt, snapshotAgeMs,
      freshness: projectFreshness(pNode),
      tasks, total: all.length, byStatus, warning: st.warning || null,
    };
  } catch (e) {
    return fail('TREE_UNAVAILABLE', `树读不出来：${String((e && e.message) || e).slice(0, 200)}`, '检查 TREE_HOME；hub 不受影响');
  }
}

/** 一笔写入前的现状快照（给调用方/诊断用，不写盘）。 */
export async function treeSnapshot() {
  try {
    const st = await loadState();
    const tree = st.tree;
    return {
      ok: true, treeHome: treeHome(), treeJson: treeJsonPath(), entries: entriesPath(),
      generatedAt: tree.generatedAt, counts: tree.counts,
      // T2b：读侧只读 seq/rev，绝不推进。
      seq: Number.isInteger(tree.seq) ? tree.seq : 0,
      rev: Number.isInteger(tree.rev) ? tree.rev : 0,
      delta: tree.delta || null,
      entriesMeta: tree.entries || null, warning: st.warning || null,
    };
  } catch (e) {
    return fail('TREE_UNAVAILABLE', `树读不出来：${String((e && e.message) || e).slice(0, 200)}`, '检查 TREE_HOME');
  }
}

// ---------- 交接包（handover package）：真源快照 + manifest，写只落调用方目录 ----------
//
// aoci 语义：manifest.json 是 Baseline，最后落盘——包内任何缺件/坏件在校验时必现；生成过程 TREE_HOME
// 零写入（真源只在 TREE_HOME 写锁内读，避免读到半成品）。registry.md / registry.json 是外部真源，
// 只记哈希引用不复制内容。接收方拿到包先跑 verifyHandoverPackage，再按 manifest.source 决定并树方式
// （本工具不做合并，不越界）。outDir 禁止落在 TREE_HOME 里面——包会注入新文件，不能污染树仓库。
const HANDOVER_PACKAGE_VERSION = 'handover-package-v1';

function handoverPathKey(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

// 逐件 tmp+rename 复制；失败结构化返回（含目标路径），绝不半写不报。
function handoverCopyFile(abs, destDir, name) {
  const dest = path.join(destDir, name);
  const tmp = `${dest}.tmp`;
  let bytes;
  try { bytes = fs.readFileSync(abs); } catch (e) {
    return { ok: false, error: { code: 'HANDOVER_READ_FAILED', message: `${abs}：${String((e && e.message) || e).slice(0, 160)}`, next: `检查源文件权限：${abs}` } };
  }
  try {
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, dest);
  } catch (e) {
    return { ok: false, error: { code: 'HANDOVER_WRITE_FAILED', message: `${dest}：${String((e && e.message) || e).slice(0, 160)}`, next: `检查目标目录权限：${destDir}` } };
  }
  return { ok: true, bytes };
}

export async function buildHandoverPackage({ who, home = treeHome(), outDir, note = null } = {}) {
  const whoR = requireActor(who);
  if (whoR && whoR.ok === false) return whoR;
  const dest = expand(outDir);
  if (!dest) return fail('BAD_INPUT', '缺 outDir', 'node tree.mjs build --handover <目录> [--who <实例>] [--note <说明>]');
  const srcHome = path.resolve(home);
  const destKey = handoverPathKey(dest);
  const homeKey = handoverPathKey(srcHome);
  if (destKey === homeKey || destKey.startsWith(`${homeKey}/`)) {
    return fail('HANDOVER_OUT_INVALID', `交接包目录不能在 TREE_HOME 里：${dest}`, '换一个 TREE_HOME 之外的目录');
  }
  return withTreeWriteLock(srcHome, async () => {
    // 锁内现读 tree.json：拿锁前后可能被别的写事务重建过，以锁内为准。
    let treeJson = null;
    try { treeJson = JSON.parse(fs.readFileSync(path.join(srcHome, 'tree.json'), 'utf8')); } catch { treeJson = null; }
    if (!treeJson || typeof treeJson !== 'object') {
      return fail('HANDOVER_TREE_MISSING', `TREE_HOME 里没有可用的 tree.json：${srcHome}`, '先跑 node tree.mjs build 落一份树再打包');
    }
    const truth = treeTruth(treeJson, { treeHomeDir: srcHome });
    try { fs.mkdirSync(dest, { recursive: true }); } catch (e) {
      return fail('HANDOVER_WRITE_FAILED', `目标目录建不了：${dest}：${String((e && e.message) || e).slice(0, 160)}`, `检查 ${dest} 权限`);
    }
    const sources = [
      { role: 'tree-json', abs: path.join(srcHome, 'tree.json'), required: true },
      { role: 'entries-jsonl', abs: entriesPath(srcHome), required: false },
      { role: 'readme-md', abs: path.join(srcHome, 'README.md'), required: false },
      { role: 'file-events-batches', abs: path.join(srcHome, 'agent-file-events', 'batches.jsonl'), required: false },
      { role: 'file-events-events', abs: path.join(srcHome, 'agent-file-events', 'events.jsonl'), required: false },
    ];
    const files = [];
    for (const src of sources) {
      let ev;
      try { ev = fileEvidence(src.abs); } catch { ev = { exists: false }; }
      if (!ev.exists) {
        if (src.required) return fail('HANDOVER_SOURCE_MISSING', `${src.role} 缺失：${src.abs}`, `确认 ${srcHome} 里 ${path.basename(src.abs)} 存在`);
        files.push({ role: src.role, name: path.basename(src.abs), absent: true, bytes: null, sha256: null });
        continue;
      }
      const copy = handoverCopyFile(src.abs, dest, path.basename(src.abs));
      if (!copy.ok) return copy;
      files.push({ role: src.role, name: path.basename(src.abs), absent: false, bytes: ev.bytes, sha256: ev.sha256 });
    }
    // 外部真源只记哈希引用（registry.json 在 AGENT_LINK_HOME；registry.md 是唯一事实来源文档）。
    const refs = [];
    {
      const regJson = registryPath();
      let ev;
      try { ev = fileEvidence(regJson); } catch { ev = { exists: false }; }
      refs.push({ role: 'registry-json', path: regJson, exists: Boolean(ev.exists), bytes: ev.bytes ?? null, sha256: ev.sha256 ?? null });
      const regMd = defaultRegistryPath();
      let evMd;
      try { evMd = fileEvidence(regMd); } catch { evMd = { exists: false }; }
      refs.push({ role: 'registry-md', path: regMd, exists: Boolean(evMd.exists), bytes: evMd.bytes ?? null, sha256: evMd.sha256 ?? null });
    }
    // gitHead 只读 rev-parse，不提交不切换；取不到是 null，不编造。
    let gitHead = null;
    {
      const r = await runGit(['rev-parse', '--short', 'HEAD'], { cwd: srcHome, timeoutMs: 10000 });
      gitHead = r && r.code === 0 ? String(r.stdout || '').trim() : null;
    }
    const manifest = {
      v: HANDOVER_PACKAGE_VERSION,
      createdAt: new Date().toISOString(),
      who: whoR,
      note: typeof note === 'string' && note.trim() ? note.trim() : null,
      source: {
        home: srcHome, gitHead,
        treeSeq: Number.isInteger(treeJson.seq) ? treeJson.seq : 0,
        treeRev: Number.isInteger(treeJson.rev) ? treeJson.rev : 0,
        counts: treeJson.counts || null,
        fileEventsWatermark: (treeJson.fileEvents && treeJson.fileEvents.watermark) || null,
        registryRefs: refs,
      },
      truth: { ok: truth.ok, checked: truth.checked, problems: truth.problems.slice(0, 20), stale: (truth.stale || []).slice(0, 5) },
      files,
    };
    const manifestAbs = path.join(dest, 'manifest.json');
    try {
      fs.writeFileSync(`${manifestAbs}.tmp`, `${JSON.stringify(manifest, null, 2)}\n`);
      fs.renameSync(`${manifestAbs}.tmp`, manifestAbs);
    } catch (e) {
      return fail('HANDOVER_WRITE_FAILED', `manifest 写不进去：${manifestAbs}：${String((e && e.message) || e).slice(0, 160)}`, `检查 ${dest} 权限`);
    }
    return {
      ok: true, outDir: dest, manifestPath: manifestAbs, manifest,
      source: { home: srcHome, treeSeq: manifest.source.treeSeq, treeRev: manifest.source.treeRev, gitHead },
      files, truth: manifest.truth,
    };
  });
}

// 校验交接包：重算每件 bytes/sha256（缺/多/坏逐条报；absent 件不该被期待）。全程只读，不写盘。
export function verifyHandoverPackage({ packageDir } = {}) {
  const dir = expand(packageDir);
  if (!dir) {
    return { ok: false, packageDir: null, filesChecked: 0, problems: [{ code: 'BAD_INPUT', detail: '缺 packageDir' }], manifest: null };
  }
  const problems = [];
  let manifest = null;
  try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch (e) {
    problems.push({ code: 'HANDOVER_MANIFEST_MISSING', detail: `${path.join(dir, 'manifest.json')}：${String((e && e.message) || e).slice(0, 120)}` });
  }
  if (problems.length) return { ok: false, packageDir: dir, filesChecked: 0, problems, manifest: null };
  if (!manifest || manifest.v !== HANDOVER_PACKAGE_VERSION || !Array.isArray(manifest.files)) {
    return { ok: false, packageDir: dir, filesChecked: 0, problems: [{ code: 'HANDOVER_MANIFEST_INVALID', detail: `v=${manifest && manifest.v}，files=${Array.isArray(manifest && manifest.files) ? 'ok' : 'missing'}` }], manifest };
  }
  let filesChecked = 0;
  const expectedNames = new Set(['manifest.json']);
  for (const f of manifest.files) {
    if (!f || typeof f.name !== 'string') { problems.push({ code: 'HANDOVER_MANIFEST_INVALID', detail: `files 里有无名条目：${JSON.stringify(f).slice(0, 80)}` }); continue; }
    expectedNames.add(f.name);
    if (f.absent) continue;
    const ev = fileEvidence(path.join(dir, f.name));
    filesChecked += 1;
    if (!ev.exists) { problems.push({ code: 'HANDOVER_MISSING_FILE', detail: `${f.name}（role ${f.role}）不在包里` }); continue; }
    if (Number.isInteger(f.bytes) && ev.bytes !== f.bytes) problems.push({ code: 'HANDOVER_HASH_MISMATCH', detail: `${f.name}：bytes ${ev.bytes}≠manifest ${f.bytes}` });
    if (f.sha256 && ev.sha256 !== f.sha256) problems.push({ code: 'HANDOVER_HASH_MISMATCH', detail: `${f.name}：sha256 与 manifest 不符` });
  }
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) {
    problems.push({ code: 'HANDOVER_DIR_UNREADABLE', detail: `${dir}：${String((e && e.message) || e).slice(0, 120)}` });
  }
  const extra = names.filter((n) => !expectedNames.has(n) && !n.endsWith('.tmp')).slice(0, 20);
  for (const n of extra) problems.push({ code: 'HANDOVER_EXTRA_FILE', detail: n });
  return {
    ok: problems.length === 0, packageDir: dir, filesChecked, problems,
    manifest: { v: manifest.v, createdAt: manifest.createdAt || null, who: manifest.who || null, source: manifest.source || null, truth: manifest.truth || null },
  };
}