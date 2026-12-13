// fleet-facts.mjs —— 保守的只读 Fleet：只从真实 task/claim/message/delivery/acceptance 建边。
// 没有显式 delegation 证据就不造父子关系；未知任务单独列在 unknowns。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { readEntries } from '#core/tree-store.mjs';
import { readMailboxRecords, messageTaskKey, DEFAULT_LIMITS } from './context-facts.mjs';

export const FLEET_FACTS_SCHEMA = 'agent-link-fleet-facts-v1';
export const FLEET_PROJECTION_VERSION = 1;
export const FLEET_LIMITS = Object.freeze({ maxTasks: 2000, maxAgents: 500, maxEdges: 10000, maxMessages: 10000 });

function homeDir(home) { return path.resolve(home || process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link')); }
function treeDir(home, tree) { return path.resolve(tree || process.env.AGENT_LINK_TREE_HOME || path.join(homeDir(home), 'project-tree')); }
function sha256(s) { return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex'); }
function readRaw(p) { try { return { ok: true, raw: fs.readFileSync(p, 'utf8') }; } catch (e) { return { ok: false, raw: null, missing: Boolean(e && e.code === 'ENOENT') }; } }
function readJson(p) { const r = readRaw(p); if (!r.ok) return { ok: false, missing: r.missing, value: null, raw: null }; try { return { ok: true, missing: false, value: JSON.parse(r.raw), raw: r.raw }; } catch { return { ok: false, missing: false, value: null, raw: r.raw }; } }
function isHuman(name) { return /^(human:|user$|panel$|client$|console$)/i.test(String(name || '')); }

/**
 * 构建只读 Fleet。edges 的 source 字段永远指向事实源，不接受“名称相近/时间接近”的推断。
 * 没有显式 meta.parent/meta.child 或 kind=delegation 时，parentChild 为空，并在 unknowns 说明。
 */
export function buildFleetFacts({ home, treeHome: tree = null } = {}) {
  const h = homeDir(home);
  const t = treeDir(home, tree);
  const treeRead = readJson(path.join(t, 'tree.json'));
  const entries = readEntries(t);
  const coordRead = readJson(path.join(h, 'coord.json'));
  const mailbox = readMailboxRecords(h, { ...DEFAULT_LIMITS, maxMailboxRecords: FLEET_LIMITS.maxMessages });

  const nodes = treeRead.ok && treeRead.value && Array.isArray(treeRead.value.nodes) ? treeRead.value.nodes : [];
  const taskMap = new Map(nodes.filter((n) => n && n.type === 'task' && typeof n.id === 'string').map((n) => [n.id, n]));
  const claims = (coordRead.ok && coordRead.value && coordRead.value.claims) || {};
  const capabilities = (coordRead.ok && coordRead.value && coordRead.value.capabilities) || {};
  const agents = new Map();
  const edges = [];
  const unknowns = [];
  const pushEdge = (e) => {
    if (edges.length >= FLEET_LIMITS.maxEdges) return;
    edges.push(e);
  };
  const ensureAgent = (name, kind = null) => {
    const n = String(name || '').trim();
    if (!n) return null;
    if (!agents.has(n)) {
      const cap = capabilities[n] || null;
      agents.set(n, {
        name: n, role: isHuman(n) ? 'human' : 'agent', kind: cap && cap.kind || kind || null,
        capabilities: cap ? { tools: cap.tools || [], skills: cap.skills || [], live: cap.live ?? null, load: cap.load ?? null } : null,
        claimed: 0, assigned: 0, created: 0, delivered: 0, accepted: 0, messages: 0,
      });
    }
    return agents.get(n);
  };
  const taskList = [...taskMap.values()].slice(0, FLEET_LIMITS.maxTasks);
  for (const n of taskList) {
    const project = n.parentId ? nodes.find((x) => x.id === n.parentId) : null;
    const task = {
      taskId: n.id, title: n.title || null, status: n.status ?? null,
      projectId: project ? project.id : null, projectTitle: project ? project.title || null : null,
      assignee: n.assignee || null, createdBy: n.createdBy || null,
      claim: claims[n.id] ? { instance: claims[n.id].instance || null, status: claims[n.id].status || null, at: claims[n.id].claimedAt || null } : null,
      delivery: n.delivery || null, acceptance: n.acceptance || null,
    };
    if (n.assignee) {
      const a = ensureAgent(n.assignee); if (a) a.assigned += 1;
      pushEdge({ edgeId: `assigned|${n.assignee}|${n.id}`, kind: 'assigned', from: n.assignee, to: n.id, taskId: n.id, taskResolved: true, at: n.updatedAt || null, source: { sourceId: 'task-tree', path: path.join(t, 'tree.json'), nodeId: n.id } });
    }
    if (n.createdBy) {
      const a = ensureAgent(n.createdBy); if (a) a.created += 1;
      pushEdge({ edgeId: `created|${n.createdBy}|${n.id}`, kind: 'created', from: n.createdBy, to: n.id, taskId: n.id, taskResolved: true, at: n.createdAt || null, source: { sourceId: 'task-tree', path: path.join(t, 'tree.json'), nodeId: n.id } });
    }
    if (n.delivery && n.delivery.by) {
      const a = ensureAgent(n.delivery.by); if (a) a.delivered += 1;
      pushEdge({ edgeId: `delivered|${n.delivery.by}|${n.id}`, kind: 'delivered', from: n.delivery.by, to: n.id, taskId: n.id, taskResolved: true, at: n.delivery.at || null, source: { sourceId: 'task-tree', path: path.join(t, 'tree.json'), nodeId: n.id } });
    }
    if (n.acceptance && n.acceptance.by) {
      const a = ensureAgent(n.acceptance.by); if (a) a.accepted += 1;
      pushEdge({ edgeId: `accepted|${n.acceptance.by}|${n.id}`, kind: 'accepted', from: n.acceptance.by, to: n.id, taskId: n.id, taskResolved: true, at: n.acceptance.at || null, source: { sourceId: 'task-tree', path: path.join(t, 'tree.json'), nodeId: n.id } });
    }
  }
  for (const [taskId, c] of Object.entries(claims)) {
    if (!c || !c.instance) continue;
    const a = ensureAgent(c.instance); if (a) a.claimed += 1;
    const resolved = taskMap.has(taskId);
    pushEdge({ edgeId: `claim|${c.instance}|${taskId}`, kind: 'claim', from: c.instance, to: taskId, taskId, taskResolved: resolved, at: c.claimedAt || null, status: c.status || null, source: { sourceId: 'coord', path: path.join(h, 'coord.json'), claim: taskId } });
    if (!resolved) unknowns.push({ kind: 'claim-task', taskId, instance: c.instance, reason: 'claim 指向的任务不在当前 tree', source: { sourceId: 'coord', path: path.join(h, 'coord.json'), claim: taskId } });
  }
  const messageList = mailbox.records.slice(-FLEET_LIMITS.maxMessages);
  for (const m of messageList) {
    const from = m.from || null;
    const to = m.to || null;
    if (!from && !to) continue;
    const a = ensureAgent(from); if (a) a.messages += 1;
    ensureAgent(to);
    const taskId = messageTaskKey(m);
    const taskResolved = taskId ? taskMap.has(taskId) : null;
    pushEdge({
      edgeId: `message|${m.mailbox}|${m.line}`, kind: 'message', from, to, taskId,
      taskResolved, at: m.at || null,
      source: { sourceId: 'mailbox', path: path.join(h, 'mailbox', m.mailbox), line: m.line },
    });
    if (taskId && !taskResolved) unknowns.push({ kind: 'message-task', taskId, mailbox: m.mailbox, line: m.line, reason: '消息 meta.task 指向的任务不在当前 tree', source: { sourceId: 'mailbox', path: path.join(h, 'mailbox', m.mailbox), line: m.line } });
    const meta = m.meta && typeof m.meta === 'object' ? m.meta : {};
    const parent = meta.parentAgent || meta.parent;
    const child = meta.childAgent || meta.child;
    if (meta.kind === 'delegation' && typeof parent === 'string' && typeof child === 'string' && parent && child) {
      ensureAgent(parent); ensureAgent(child);
      pushEdge({ edgeId: `delegation|${m.mailbox}|${m.line}`, kind: 'delegation', from: parent, to: child, taskId: taskId || null, taskResolved, at: m.at || null, source: { sourceId: 'mailbox', path: path.join(h, 'mailbox', m.mailbox), line: m.line } });
    }
  }
  const agentList = [...agents.values()].slice(0, FLEET_LIMITS.maxAgents);
  const parentChild = edges.filter((e) => e.kind === 'delegation');
  if (!parentChild.length) unknowns.push({ kind: 'parent-child', reason: '没有显式 delegation metadata；不按名称或时间推断父子' });
  if (mailbox.truncated) unknowns.push({ kind: 'mailbox', reason: `mailbox 记录超过上限 ${FLEET_LIMITS.maxMessages}，已截断` });
  const sourceRevision = sha256(JSON.stringify({
    tree: treeRead.raw || null,
    entries: entries.records.map((e) => e.entry),
    coord: coordRead.raw || null,
    mailbox: messageList.map((m) => [m.mailbox, m.line, m.seq, m.msgId || null, m.from || null, m.to || null, m.at || null, m.meta || null]),
  }));
  return {
    ok: true, schema: FLEET_FACTS_SCHEMA, projectionVersion: FLEET_PROJECTION_VERSION,
    generatedAt: new Date().toISOString(), sourceRevision,
    availability: { tree: Boolean(treeRead.ok), coord: Boolean(coordRead.ok), mailbox: mailbox.records.length > 0 },
    limits: FLEET_LIMITS,
    truncated: { tasks: taskMap.size > taskList.length, agents: agents.size > agentList.length, edges: edges.length >= FLEET_LIMITS.maxEdges, mailbox: mailbox.truncated },
    sources: [
      { sourceId: 'task-tree', path: path.join(t, 'tree.json'), available: Boolean(treeRead.ok) },
      { sourceId: 'coord', path: path.join(h, 'coord.json'), available: Boolean(coordRead.ok) },
      { sourceId: 'mailbox', path: path.join(h, 'mailbox'), files: mailbox.files.length, records: mailbox.records.length, badFrames: mailbox.bad.length },
    ],
    agents: agentList,
    tasks: taskList.map((n) => ({
      taskId: n.id, title: n.title || null, status: n.status ?? null, assignee: n.assignee || null,
      claim: claims[n.id] ? { instance: claims[n.id].instance || null, status: claims[n.id].status || null, at: claims[n.id].claimedAt || null } : null,
    })),
    edges,
    parentChild,
    unknowns,
    counts: { agents: agentList.length, tasks: taskList.length, edges: edges.length, parentChild: parentChild.length, unknowns: unknowns.length },
  };
}

export default { FLEET_FACTS_SCHEMA, FLEET_PROJECTION_VERSION, FLEET_LIMITS, buildFleetFacts };