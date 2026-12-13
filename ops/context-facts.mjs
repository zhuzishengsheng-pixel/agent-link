// context-facts.mjs —— 只读的任务执行 + 相关消息摘要投影。
// 不写任何事实、不缓存业务状态；每次从 TREE_HOME 和 mailbox 现读，sourceRevision 由输入决定。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { readEntries } from '#core/tree-store.mjs';

export const CONTEXT_FACTS_SCHEMA = 'agent-link-context-facts-v1';
export const PROJECTION_VERSION = 1;
export const DEFAULT_LIMITS = Object.freeze({
  maxTasks: 2000,
  maxMailboxRecords: 10000,
  maxDetailMessages: 100,
  maxHistory: 200,
  maxMessageText: 4000,
});
function limitsOf(limits) {
  const out = { ...DEFAULT_LIMITS };
  for (const k of Object.keys(DEFAULT_LIMITS)) {
    const n = Number(limits && limits[k]);
    if (Number.isInteger(n) && n > 0) out[k] = n;
  }
  return out;
}

function homeDir(home) { return path.resolve(home || process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link')); }
function treeDir(home, tree) { return path.resolve(tree || process.env.AGENT_LINK_TREE_HOME || path.join(homeDir(home), 'project-tree')); }
function sha256(text) { return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex'); }
function statOrNull(p) {
  try { const s = fs.statSync(p); return { bytes: s.size, mtime: s.mtime.toISOString(), ms: s.mtimeMs }; }
  catch { return null; }
}
function readJson(p) {
  try { return { ok: true, value: JSON.parse(fs.readFileSync(p, 'utf8')), raw: fs.readFileSync(p, 'utf8'), missing: false }; }
  catch (e) { return { ok: false, missing: Boolean(e && e.code === 'ENOENT'), error: String((e && e.message) || e).slice(0, 200), raw: null }; }
}
function parseMailbox(home, limits = DEFAULT_LIMITS) {
  const dir = path.join(homeDir(home), 'mailbox');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort(); } catch { /* none */ }
  const records = [];
  const bad = [];
  let bytes = 0;
  let latest = 0;
  let truncated = false;
  for (const file of files) {
    if (records.length >= limits.maxMailboxRecords) { truncated = true; break; }
    const p = path.join(dir, file);
    const st = statOrNull(p);
    if (st) { bytes += st.bytes; latest = Math.max(latest, st.ms); }
    let raw = '';
    try { raw = fs.readFileSync(p, 'utf8'); } catch { bad.push({ file, line: 0, error: 'unreadable' }); continue; }
    raw.split(/\r?\n/).forEach((line, index) => {
      if (records.length >= limits.maxMailboxRecords) { truncated = true; return; }
      if (!line.trim()) return;
      try {
        const m = JSON.parse(line);
        if (!m || typeof m !== 'object' || Array.isArray(m)) { bad.push({ file, line: index + 1, error: 'not-a-json-object' }); return; }
        records.push({ ...m, mailbox: file, line: index + 1, seq: Number.isInteger(m.seq) && m.seq > 0 ? m.seq : index + 1 });
      } catch (e) {
        bad.push({ file, line: index + 1, error: String((e && e.message) || e).slice(0, 120) });
      }
    });
  }
  records.sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')) || a.mailbox.localeCompare(b.mailbox) || a.line - b.line);
  return { dir, files, records, bad, bytes, latest, truncated };
}
export function messageTaskKey(m) {
  const meta = m && m.meta && typeof m.meta === 'object' ? m.meta : {};
  for (const key of ['task', 'taskId', 'nodeId']) if (typeof meta[key] === 'string' && meta[key]) return meta[key];
  return null;
}
function sourceUpdatedAt(...stats) {
  const ms = stats.map((s) => s && s.ms).filter((n) => Number.isFinite(n));
  return ms.length ? new Date(Math.max(...ms)).toISOString() : null;
}
function canonicalMessages(records) {
  return records.map((m) => ({
    mailbox: m.mailbox, line: m.line, seq: m.seq, msgId: m.msgId || null,
    from: m.from || null, to: m.to || null, at: m.at || null, text: m.text || '',
    meta: m.meta || null, scope: m.scope || null,
  }));
}

/**
 * 从任务树和信箱现读一份摘要；不写盘、不依赖进程缓存。
 * 任务消息只认显式 meta.task / meta.taskId / meta.nodeId，不按标题或时间猜。
 */
export function readMailboxRecords(home, limits = DEFAULT_LIMITS) { return parseMailbox(homeDir(home), limits); }

export function buildContextFacts({ home, treeHome: tree = null, limits = null } = {}) {
  const L = limitsOf(limits);
  const h = homeDir(home);
  const t = treeDir(home, tree);
  const treePath = path.join(t, 'tree.json');
  const entriesPath = path.join(t, 'entries.jsonl');
  const treeFile = statOrNull(treePath);
  const entriesFile = statOrNull(entriesPath);
  const treeRead = readJson(treePath);
  const entries = readEntries(t);
  const mailbox = parseMailbox(h, L);

  const taskTree = treeRead.ok && treeRead.value && Array.isArray(treeRead.value.nodes) ? treeRead.value : null;
  const nodes = taskTree ? taskTree.nodes : [];
  const byId = new Map(nodes.filter((n) => n && typeof n.id === 'string').map((n) => [n.id, n]));
  const projects = new Map(nodes.filter((n) => n.type === 'project').map((n) => [n.id, n]));
  const iterations = new Map(nodes.filter((n) => n.type === 'iteration').map((n) => [n.id, n]));
  const rejected = [];
  const linked = new Map();
  for (const m of mailbox.records) {
    const key = messageTaskKey(m);
    if (!key) continue;
    if (!linked.has(key)) linked.set(key, []);
    linked.get(key).push(m);
  }

  const allTaskNodes = nodes.filter((n) => n && n.type === 'task');
  const taskNodes = allTaskNodes.slice(0, L.maxTasks);
  const tasksTruncated = allTaskNodes.length > taskNodes.length;
  const tasks = [];
  for (const n of taskNodes) {
    if (typeof n.id !== 'string' || !n.id) { rejected.push({ kind: 'task', reason: 'missing-id' }); continue; }
    const parent = n.parentId ? byId.get(n.parentId) : null;
    const project = parent ? (parent.type === 'project' ? parent : projects.get(parent.parentId)) : null;
    const iteration = parent && parent.type === 'iteration' ? parent : (parent && parent.parentId ? iterations.get(parent.parentId) : null);
    const msgs = linked.get(n.id) || [];
    tasks.push({
      taskId: n.id,
      title: n.title || null,
      status: n.status ?? null,
      projectId: project ? project.id : null,
      projectTitle: project ? project.title || null : null,
      iterationId: iteration ? iteration.id : null,
      iterationTitle: iteration ? iteration.title || null : null,
      assignee: n.assignee ?? null,
      createdBy: n.createdBy ?? null,
      createdAt: n.createdAt ?? null,
      updatedAt: n.updatedAt ?? null,
      delivery: n.delivery ?? null,
      acceptance: n.acceptance ?? null,
      artifactCount: Array.isArray(n.artifacts) ? n.artifacts.length : 0,
      historyCount: (entries.folded.find((f) => f.id === n.id)?.events || []).length,
      messageCount: msgs.length,
      lastMessageAt: msgs.length ? msgs.map((m) => m.at).filter(Boolean).sort().slice(-1)[0] || null : null,
    });
  }
  tasks.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')) || a.taskId.localeCompare(b.taskId));

  const taskRevision = sha256(`${treeRead.raw || ''}\n---entries---\n${entries.records.map((e) => JSON.stringify(e)).join('\n')}`);
  const mailboxRevision = sha256(canonicalMessages(mailbox.records).map((m) => JSON.stringify(m)).join('\n'));
  const sourceRevision = sha256(`${taskRevision}|${mailboxRevision}`);
  const sourceUpdated = sourceUpdatedAt(treeFile, entriesFile, mailbox.latest ? { ms: mailbox.latest } : null);
  const ageMs = sourceUpdated ? Math.max(0, Date.now() - Date.parse(sourceUpdated)) : null;

  return {
    ok: true,
    schema: CONTEXT_FACTS_SCHEMA,
    projectionVersion: PROJECTION_VERSION,
    projection: { mode: 'on-demand', rebuildable: true, persisted: false },
    generatedAt: new Date().toISOString(),
    sourceRevision,
    sourceUpdatedAt: sourceUpdated,
    freshness: { status: treeFile || entriesFile ? 'fresh' : 'source-missing', ageMs },
    available: Boolean(taskTree),
    reason: taskTree ? null : (treeRead.missing ? 'tree-not-built' : 'tree-unreadable'),
    sources: [
      { sourceId: 'task-tree', path: treePath, revision: taskRevision, updatedAt: sourceUpdatedAt(treeFile), bytes: treeFile ? treeFile.bytes : null, badFrames: entries.bad.length, available: Boolean(taskTree) },
      { sourceId: 'mailbox', path: mailbox.dir, revision: mailboxRevision, updatedAt: mailbox.latest ? new Date(mailbox.latest).toISOString() : null, files: mailbox.files.length, bytes: mailbox.bytes, badFrames: mailbox.bad.length },
    ],
    counts: { projects: projects.size, iterations: iterations.size, tasks: tasks.length, linkedMessages: [...linked.values()].reduce((n, a) => n + a.length, 0), badFrames: entries.bad.length + mailbox.bad.length, rejected: rejected.length },
    limits: L,
    truncated: { tasks: tasksTruncated, mailbox: mailbox.truncated },
    rejected: [...rejected, ...entries.bad.map((b) => ({ kind: 'task-entry', line: b.line, error: b.why })), ...mailbox.bad.map((b) => ({ kind: 'mailbox', file: b.file, line: b.line, error: b.error }))],
    tasks,
  };
}

/** 单个任务的详情；history 来自 entries，messages 只取显式挂接的消息。 */
export function getContextFactTask({ home, treeHome: tree = null, taskId, limits = null } = {}) {
  const L = limitsOf(limits);
  const facts = buildContextFacts({ home, treeHome: tree, limits: L });
  if (!taskId) return { ...facts, ok: false, error: { code: 'BAD_INPUT', message: 'missing task' } };
  const summary = facts.tasks.find((t) => t.taskId === taskId);
  if (!summary) return { ...facts, ok: false, error: { code: 'TASK_NOT_FOUND', message: `没有这个任务：${taskId}` } };
  const t = treeDir(home, tree);
  const entries = readEntries(t);
  const mailbox = parseMailbox(home, L);
  const folded = entries.folded.find((f) => f.id === taskId);
  const history = (folded && Array.isArray(folded.events) ? folded.events : []).slice(-L.maxHistory);
  const related = mailbox.records.filter((m) => messageTaskKey(m) === taskId);
  const messages = related.slice(-L.maxDetailMessages).map((m) => ({
    mailbox: m.mailbox, line: m.line, seq: m.seq, msgId: m.msgId || null,
    from: m.from || null, to: m.to || null, at: m.at || null,
    text: String(m.text || '').slice(0, L.maxMessageText), meta: m.meta || null, scope: m.scope || null,
  }));
  const treeNode = (() => {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(t, 'tree.json'), 'utf8'));
      return (j.nodes || []).find((n) => n.id === taskId) || null;
    } catch { return null; }
  })();
  return {
    ok: true,
    ...facts,
    task: {
      ...summary,
      history,
      artifacts: treeNode && Array.isArray(treeNode.artifacts) ? treeNode.artifacts : [],
      messages,
      messagesCapped: related.length > L.maxDetailMessages,
      historyCapped: Boolean(folded && Array.isArray(folded.events) && folded.events.length > L.maxHistory),
    },
  };
}

export default { CONTEXT_FACTS_SCHEMA, PROJECTION_VERSION, buildContextFacts, getContextFactTask };