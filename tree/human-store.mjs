// human-store.mjs —— 人读的技术树层：项目摘要 + 技术节点（milestones）。
// 与 Agent 明细分离：registry/entries 仍是后台真相源，这里只放人看的整合结果。
// 文件落在 TREE_HOME/human-tree.json；写入用 TREE_HOME 同一把跨进程锁。
import fs from 'node:fs';
import path from 'node:path';
import { treeHome } from '#core/tree.mjs';
import { withTreeWriteLock } from '#core/tree-lock.mjs';

const STATUSES = new Set(['done', 'running', 'blocked', 'pending']);
const MAX_PROJECTS = 200;
const MAX_MILESTONES = 80;
const MAX_RELATIONS = 20;

export function humanTreePath(home = treeHome()) {
  return path.join(home, 'human-tree.json');
}

function text(v, max) {
  return String(v == null ? '' : v).trim().slice(0, max);
}

function strList(v, max, eachMax) {
  if (!Array.isArray(v)) return [];
  return v.map((x) => text(x, eachMax)).filter(Boolean).slice(0, max);
}

function metrics(v) {
  if (!Array.isArray(v)) return [];
  return v
    .map((m) => (m && typeof m === 'object' ? { label: text(m.label, 40), value: text(m.value, 80) } : null))
    .filter((m) => m && m.label && m.value)
    .slice(0, 12);
}

function normMilestone(raw, i) {
  if (!raw || typeof raw !== 'object') return null;
  const title = text(raw.title, 120);
  if (!title) return null;
  return {
    id: text(raw.id, 80) || `m-${i + 1}`,
    title,
    status: STATUSES.has(raw.status) ? raw.status : 'pending',
    summary: text(raw.summary, 800),
    points: strList(raw.points, 12, 400),
    metrics: metrics(raw.metrics),
    evidence: strList(raw.evidence, 12, 500),
    at: text(raw.at, 40) || null,
    retired: raw.retired === true,
    retiredReason: text(raw.retiredReason, 240) || null,
  };
}

// 依赖的规范名是 dependsOn；prereq 是迁移期旧名，输入仍接受，输出镜像一份给旧消费者。
function relationList(a, b) {
  const out = [];
  for (const v of [a, b]) {
    if (!Array.isArray(v)) continue;
    for (const x of v) {
      const t = text(x, 160);
      if (t && !out.includes(t)) out.push(t);
    }
  }
  return out.slice(0, MAX_RELATIONS);
}

function normProject(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = text(raw.title, 160);
  if (!title) return null;
  const milestones = (Array.isArray(raw.milestones) ? raw.milestones : [])
    .map(normMilestone)
    .filter(Boolean)
    .slice(0, MAX_MILESTONES);
  const dependsOn = relationList(raw.dependsOn, raw.prereq);
  return {
    id: text(raw.id, 160) || null,
    title,
    summary: text(raw.summary, 800),
    status: STATUSES.has(raw.status) ? raw.status : null,
    order: Number.isFinite(raw.order) ? raw.order : null,
    kind: ['platform', 'app', 'tool', 'process', 'other'].includes(raw.kind) ? raw.kind : null,
    dependsOn,
    prereq: dependsOn,
    inheritedInto: strList(raw.inheritedInto, MAX_RELATIONS, 160),
    supersededBy: strList(raw.supersededBy, MAX_RELATIONS, 160),
    retired: raw.retired === true,
    retiredReason: text(raw.retiredReason, 300) || null,
    orderAt: text(raw.orderAt, 40) || null,
    origin: raw.origin && typeof raw.origin === 'object'
      ? {
          kind: text(raw.origin.kind, 20) || null,
          source: text(raw.origin.source, 240) || null,
          author: text(raw.origin.author, 120) || null,
          license: text(raw.origin.license, 60) || null,
          ref: text(raw.origin.ref, 240) || null,
        }
      : null,
    milestones,
  };
}

export function readHumanTree(home = treeHome()) {
  const p = humanTreePath(home);
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch (e) {
    const enoent = e && e.code === 'ENOENT';
    return { ok: true, available: false, path: p, reason: enoent ? 'not-found' : 'unreadable', projects: [], updatedAt: null };
  }
  try {
    const doc = JSON.parse(raw);
    const projects = (Array.isArray(doc && doc.projects) ? doc.projects : [])
      .map(normProject)
      .filter(Boolean)
      .slice(0, MAX_PROJECTS);
    return { ok: true, available: true, path: p, reason: null, projects, updatedAt: doc.updatedAt || null };
  } catch (e) {
    return { ok: false, available: true, path: p, reason: 'bad-json', detail: String((e && e.message) || e).slice(0, 200), projects: [], updatedAt: null };
  }
}

function mergeProject(existing, incoming) {
  if (!existing) return incoming;
  const out = { ...existing, ...incoming };
  if (!incoming.summary) out.summary = existing.summary;
  if (incoming.status == null) out.status = existing.status;
  if (incoming.order == null) out.order = existing.order;
  if (incoming.kind == null) out.kind = existing.kind;
  if (!incoming.dependsOn || !incoming.dependsOn.length) out.dependsOn = existing.dependsOn || existing.prereq || [];
  out.prereq = out.dependsOn;
  if (!incoming.inheritedInto || !incoming.inheritedInto.length) out.inheritedInto = existing.inheritedInto || [];
  if (!incoming.supersededBy || !incoming.supersededBy.length) out.supersededBy = existing.supersededBy || [];
  // 退役是单向状态：一旦为 true 不会因后续普通写入被清掉；要复活只能手改 JSON。
  if (incoming.retired !== true) out.retired = existing.retired === true;
  if (!incoming.retiredReason) out.retiredReason = existing.retiredReason || null;
  if (!incoming.orderAt) out.orderAt = existing.orderAt || null;
  if (!incoming.origin) out.origin = existing.origin;
  const byId = new Map((existing.milestones || []).map((m) => [m.id, m]));
  for (const m of incoming.milestones || []) {
    const prev = byId.get(m.id) || {};
    const merged = { ...prev, ...m };
    if (m.retired !== true) merged.retired = prev.retired === true;
    if (!m.retiredReason) merged.retiredReason = prev.retiredReason || null;
    byId.set(m.id, merged);
  }
  out.milestones = [...byId.values()];
  return out;
}

/**
 * 合并写入。payload 可以是：
 *   { projects: [project, ...] }                    // 批量
 *   { project: {id,title,summary,status,order}, milestones: [...] }
 * 按项目 id（缺省用标题）与节点 id 合并；未提供的字段保持原值。
 */
export async function applyHumanUpdate(payload, { home = treeHome(), who = null } = {}) {
  const rawIncoming = [];
  if (payload && Array.isArray(payload.projects)) {
    for (const p of payload.projects) if (p && typeof p === 'object') rawIncoming.push(p);
  } else if (payload && (payload.project || payload.milestones)) {
    rawIncoming.push({ ...(payload.project || {}), milestones: payload.milestones || [] });
  }
  if (!rawIncoming.length) return { ok: false, error: { code: 'BAD_INPUT', message: '没有可写的项目或技术节点', next: '传 {projects:[...]} 或 {project:{...},milestones:[...]}' } };

  return withTreeWriteLock(home, async () => {
    const cur = readHumanTree(home);
    const existing = cur.projects || [];
    const incoming = [];
    for (const raw of rawIncoming) {
      const key = raw.id || raw.title;
      const before = existing.find((p) => (p.id || p.title) === key);
      if (!raw.title && before) raw.title = before.title;
      const n = normProject(raw);
      if (n) incoming.push(n);
    }
    if (!incoming.length) return { ok: false, error: { code: 'BAD_INPUT', message: '项目缺标题，且没有可匹配的现有项目', next: '新项目必须同时给 id/title' } };
    const doc = { version: 1, updatedAt: new Date().toISOString(), projects: existing };
    const byKey = new Map();
    for (const p of doc.projects) byKey.set(p.id || p.title, p);
    let changed = 0;
    for (const p of incoming) {
      const key = p.id || p.title;
      const before = byKey.get(key);
      const merged = mergeProject(before, p);
      byKey.set(key, merged);
      changed += 1;
    }
    doc.projects = [...byKey.values()].slice(0, MAX_PROJECTS);
    doc.updatedBy = who || null;
    const fp = humanTreePath(home);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(`${fp}.tmp`, JSON.stringify(doc, null, 2) + '\n', 'utf8');
    fs.renameSync(`${fp}.tmp`, fp);
    return { ok: true, path: fp, projects: doc.projects.length, changed, updatedAt: doc.updatedAt };
  });
}