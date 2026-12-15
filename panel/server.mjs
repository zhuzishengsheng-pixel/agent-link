#!/usr/bin/env node
// 智能体联络站面板（新线）：联系人来自 registry，聊天来自 mailbox 聚合，任务来自 projects。
// 人类观察者只读：全程读文件 + SSE 事件驱动（fs.watch），绝不轮询、绝不 setInterval、绝不调用 LLM。
// 动态索引 /api/index 是整个面板的单一聚合入口；任何 registry/mailbox/projects 改动都经 SSE 推一份新索引。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { listPeers, homeDir } from '#core/registry.mjs';
import { mailboxDir, deliver, readMailbox, readCursor, unreadBySession } from '#delivery/mailbox.mjs';
import { peerState, messageState, stateLabel } from '#core/delivery-ledger.mjs';
import { loadTree, findNode, subtreeOf, gitLogOf, treeHome, treeJsonPath, readTreeEvents, planTreeResume, treeSeqOf, treeRevOf, TREE_DELTA_VERSION } from '#core/tree.mjs';
import { readHumanTree } from '#tree/human-store.mjs';
// 会话目录：按实例名只读宿主应用的会话库（apps 的 main.sqlite / workbuddy.db），映射不出来如实报，不扫全盘。
import { listSessionsFor } from '#identity/sessions.mjs';
import { currentBinding, appendBinding, appendActivity, listActivity, LEDGER_PATHS } from '#core/ledger.mjs';
import { actionsForNode, runAction } from '#ops/node-actions.mjs';
import {
  newEntryId, taskProvenanceFromTree,
  addTaskEntry, updateTaskEntry, createProjectEntry, deliverTaskEntry, acceptTaskEntry, reviewLegacyTask,
} from '#core/tree-store.mjs';
// 行动分级：面板 GET 全走 L0 审计；POST /api/send 是 L2、POST /api/task 是 L1（旧接口也纳管）。
// /api/approve 是这场闸门的人侧操作，不套「需要审批」；它自己写 approved/rejected 审计。
import { gate, gatePayload, listApprovals, decideApproval, auditTail, verifyAuditChain } from '#protocol/action-tier.mjs';
import { appendHumanAction, controlStatus, readControlState } from '#ops/control.mjs';
import { notifyApprovalDecision, notifyDecidedUnnotified } from '#ops/approval-effects.mjs';
import { sourceStatus, sourceSummary } from '#tree/sources.mjs';
import { effectSummary, readEffects } from '#ops/effects.mjs';
import { buildContextFacts, getContextFactTask } from '#ops/context-facts.mjs';
import { buildFleetFacts } from '#ops/fleet-facts.mjs';
import { loadHarnessManifests, manifestRoleForInstance } from '#protocol/harness-registry.mjs';
import { readEvents as readFileEvents } from '#tree/file-events.mjs';
import { readOnlySelfCheck } from '#identity/self-check.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');
const HOME = homeDir();
// 端口口径：本机 panel 默认 18890（与 deploy.json / service.mjs 一致）；8790 只出现在 Linux 远端的 SSH 转发目标里。
const PORT = Number(process.env.PANEL_PORT || 18890);
// 主界面是 client（8780）。panel 只做数据聚合读层，根路径一律把人类送回主界面。
const CLIENT_URL = process.env.AGENT_LINK_CLIENT_URL || 'http://127.0.0.1:8780/';
const MAX_BODY = 65536;
const GROUP = '__group__'; // 群聊哨兵：badName 不允许下划线，故绝不会与真实 peer 名冲突
const MSG_CAP = 300;       // 索引里携带的聊天上限，限定 SSE 载荷
const LEGACY_REVIEW_RE = /(验收|复核|待办|待确认|未完成|阻断|review|pending|TODO)/i;
const RECENT_CAP = 15;

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self'";

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const ct = req.headers['content-type'] || '';
    if (!ct.includes('application/json')) { reject({ code: 415, msg: 'Content-Type must be application/json' }); return; }
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject({ code: 413, msg: 'body too large' }); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject({ code: 400, msg: 'invalid JSON' }); } });
    req.on('error', () => reject({ code: 400, msg: 'read error' }));
  });
}

// 面板这一侧的统一闸门：who 固定 panel。L0 读失败不阻断（审计失败只报告）。
async function panelGate(verb, args, fn) {
  try {
    return await gate({ verb, args, who: 'panel', exec: fn });
  } catch (e) {
    return { ok: false, tier: 5, verb, error: { code: 'GATE_FAILED', message: String((e && e.message) || e).slice(0, 300), next: '看面板日志；动作未执行' } };
  }
}

// --- 新线聚合：只读文件，无副作用 ---

// 联系人 = registry.listPeers()。online 仅表示"已自报注册"（有 reportedAt），不谎报心跳存活。
// source 如实区分：mcp-register（自注册，已接入）/ declared（配置就绪，还没自注册）。
const SOURCE_LABEL = { 'mcp-register': '自注册', declared: '已声明·配置就绪' };
function getPeers() {
  // manifest 每轮只读一次：buildIndex 会频繁触发，不能每个 peer 各扫一遍 manifests。
  let manifests = null;
  const manifestRoleOf = (name, entry) => {
    if (!manifests) manifests = loadHarnessManifests().manifests;
    return manifestRoleForInstance({ name, kind: entry && entry.kind }, { manifests });
  };
  const r = listPeers({ manifestRoleOf });
  if (!r.ok) return [];
  return r.peers.map((p) => ({
    ...p,
    online: Boolean(p.reportedAt),
    sourceLabel: SOURCE_LABEL[p.source] || '来源未知',
    // 面板显示标签：只有 super_agent 才挂；member/default 不占位，避免改动现有视图。
    roleLabel: p.role === 'super_agent' ? 'Super Agent' : null,
  }));
}

// --- 节点控制台：归属会话 + 活动台账 ---

async function bindingInfo(nodeId, overrideInstance = null) {
  const binding = currentBinding(nodeId);
  const instance = overrideInstance || (binding && binding.instance) || null;
  let stale = false;
  let reason = null;
  let sessions = [];
  let session = null;
  if (binding) {
    const peer = getPeers().find((p) => p.name === binding.instance);
    if (!peer || !peer.online) { stale = true; reason = '实例未注册或不在线'; }
  }
  if (instance) {
    const r = await listSessionsFor(instance);
    if (!r.ok) {
      if (binding) { stale = true; reason = '会话库不可读：' + ((r.error && r.error.message) || 'unknown'); }
    } else {
      sessions = r.sessions.filter((s) => !s.archived).slice(0, 30).map((s) => ({ id: s.id, title: s.title, updatedAt: s.updatedAt, kind: s.kind }));
      if (binding && binding.sessionId) {
        session = r.sessions.find((s) => s.id === binding.sessionId) || null;
        if (!session) { stale = true; reason = '绑定的会话已不存在'; }
        else if (session.archived) { stale = true; reason = '绑定的会话已归档'; }
      }
    }
  }
  return { binding, instance, stale, reason, sessions, session };
}

async function wakePointer(instance, sessionId, threadId, nodeId) {
  if (!sessionId) return { ok: false, skipped: 'no-session' };
  try {
    const bridge = await import('../adapters/qoder-bridge.mjs');
    const r = await bridge.send(instance, {
      sessionId,
      text: `[Agent Link] 项目节点控制台有指令：thread=${threadId} node=${nodeId}。请读 Agent Link 收件箱，处理后在活动台账回执。`,
      mode: 'queue',
      requestId: threadId,
    });
    return { ok: r.ok !== false, delivered: r.delivered, error: r.error || null };
  } catch (e) {
    return { ok: false, error: { code: 'WAKE_FAILED', message: String((e && e.message) || e).slice(0, 200) } };
  }
}

function broadcastConsole() {
  try {
    const r = listActivity({ limit: 1 });
    const m = r.messages && r.messages[r.messages.length - 1];
    if (m) broadcast('console', { nodeId: m.nodeId, threadId: m.threadId, kind: m.kind, at: m.at });
  } catch { /* 事件只是提示，失败不掀翻面板 */ }
}

async function legacyReviewRows() {
  const loaded = await loadTree({ withGit: false });
  const tree = loaded && loaded.tree ? loaded.tree : null;
  const nodes = tree && Array.isArray(tree.nodes) ? tree.nodes : [];
  const projects = new Map(nodes.filter((n) => n.type === 'project').map((n) => [n.id, n]));
  return nodes
    .filter((n) => n.type === 'task' && n.acceptance && n.acceptance.status === 'archived')
    .filter((n) => (n.artifacts || []).some((a) => a && a.exists === true) || LEGACY_REVIEW_RE.test(String(n.title || '')))
    .map((n) => {
      const parent = n.parentId ? nodes.find((x) => x.id === n.parentId) : null;
      const project = parent ? (parent.type === 'project' ? parent : projects.get(parent.parentId)) : null;
      const existing = (n.artifacts || []).filter((a) => a && a.exists === true);
      return {
        id: n.id,
        title: n.title,
        projectId: project ? project.id : null,
        project: project ? project.title : null,
        iteration: parent && parent.type === 'iteration' ? parent.title : null,
        artifacts: (n.artifacts || []).map((a) => ({ path: a.path || null, exists: a.exists === true, bytes: a.bytes ?? null })),
        evidence: existing[0] || null,
        reason: existing.length ? '有现读产物' : '标题含验收/复核/待办关键词',
      };
    })
    .sort((a, b) => String(a.project).localeCompare(String(b.project), 'zh-Hans-CN') || String(a.title).localeCompare(String(b.title), 'zh-Hans-CN'));
}

// 聊天 = mailboxDir() 下全部 *.jsonl 聚合。面板是人类观察者，看所有往来。
// id = <文件名>:<seq>；同时保留物理 line 与投递状态，读/ack/卡住都能分得清。
function approvalNotificationIds() {
  const out = new Set();
  try {
    const p = path.join(treeHome(), 'approval-notifications.jsonl');
    for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { const j = JSON.parse(line); if (j.msgId) out.add(j.msgId); } catch { /* skip */ }
    }
  } catch { /* none */ }
  return out;
}

function readMailboxAll() {
  const dir = mailboxDir();
  const approvalIds = approvalNotificationIds();
  let files;
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort(); } catch { return []; }
  const out = [];
  for (const f of files) {
    const name = f.replace(/\.jsonl$/i, '');
    const r = readMailbox(name);
    if (!r.ok) continue;
    const st = peerState(name);
    for (const m of r.records) {
      out.push({
        id: `${f}:${m.seq}`,
        file: f,
        line: m.line,
        seq: m.seq,
        msgId: m.msgId || null,
        from: m.from ?? null,
        to: m.to ?? null,
        text: m.text ?? '',
        at: m.at ?? null,
        meta: m.meta ?? null,
        state: (m.msgId && approvalIds.has(m.msgId)) || (m.meta && m.meta.kind === 'approval') ? 'notification' : messageState(st, m.seq, r.maxSeq),
      });
    }
  }
  out.sort((a, b) => {
    const ta = a.at ? Date.parse(a.at) : 0;
    const tb = b.at ? Date.parse(b.at) : 0;
    if (ta !== tb) return ta - tb;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return out;
}

// 树仓库的轻量元信息：版本戳 = tree.json 的 size:mtime，变了前端才重取（不轮询）。
// 只读一次文件（按版本戳缓存），不做哈希，不 spawn git。
let treeMetaCache = { version: null, value: null };
function treeMeta() {
  const p = treeJsonPath();
  try {
    const st = fs.statSync(p);
    const version = `${st.size}:${Math.round(st.mtimeMs)}`;
    if (treeMetaCache.version === version) return treeMetaCache.value;
    const tree = JSON.parse(fs.readFileSync(p, 'utf8'));
    const value = {
      available: true, path: p, home: path.dirname(p), version,
      counts: tree.counts || null, generatedAt: tree.generatedAt || null,
      entries: tree.entries ? { path: tree.entries.path, lines: tree.entries.lines, folded: tree.entries.folded, badCount: tree.entries.badCount || 0 } : null,
    };
    treeMetaCache = { version, value };
    return value;
  } catch (e) {
    const enoent = e && e.code === 'ENOENT';
    return {
      available: false, path: p, home: path.dirname(p), version: null, counts: null,
      reason: enoent ? 'not-built' : 'unreadable',
      detail: enoent ? null : String((e && e.message) || e).slice(0, 200),
      next: 'node tree.mjs build（在 agent-link 仓库里跑，写进 TREE_HOME 并提交）',
    };
  }
}

// 动态索引：整个面板的单一聚合入口（peers / projects+tasks / messages / 树元信息 / 溯源指针）。
// 任务只读 TREE_HOME（tree-store），不再读旧的 projects/*.json。
function gitStatusFromNode(git) {
  if (!git) return { available: false, reason: 'no-git-path' };
  if (git.available === false) return { ...git };
  if (git.error) return { available: false, reason: 'git-error', detail: git.error };
  if (git.initialized === false) return { available: false, reason: git.reason || 'git-error', gitPath: git.path || null };
  return {
    available: true,
    gitPath: git.repo || null,
    branch: git.branch || null,
    detached: Boolean(git.detached),
    empty: Boolean(git.empty),
    commit: git.commit || null,
  };
}

async function buildIndex() {
  watchTarget(treeHome(), () => scheduleTreeChange());
  const peers = getPeers();
  // One tree read for the whole index. Per-project listTasks/loadTree in a loop made
  // the client's 1.5s probe time out once the tree had dozens of projects.
  const loaded = await loadTree({ withGit: false });
  const tree = loaded && loaded.tree ? loaded.tree : null;
  const treeNodes = tree && Array.isArray(tree.nodes) ? tree.nodes : [];
  const projectNodes = treeNodes.filter((n) => n.type === 'project');
  const taskTotals = { pending: 0, running: 0, blocked: 0, done: 0 };
  const projectDetails = [];
  for (const p of projectNodes) {
    const sub = subtreeOf(tree, p.id) || [];
    const tasks = sub.filter((n) => n.type === 'task').map((n) => {
      const delivery = n.delivery || null;
      const acceptance = n.acceptance || null;
      const completed = Boolean(acceptance && acceptance.status === 'accepted');
      const legacyDone = n.status === 'done' && !delivery && !acceptance;
      const legacyArchived = Boolean(acceptance && acceptance.status === 'archived');
      return {
        id: n.id, title: n.title, assignee: n.assignee ?? null, status: n.status,
        artifact: Array.isArray(n.artifacts) && n.artifacts[0] ? n.artifacts[0].path : null,
        artifacts: n.artifacts ?? [], createdBy: n.createdBy ?? null,
        createdAt: n.createdAt ?? null, updatedAt: n.updatedAt ?? null, updatedBy: n.updatedBy ?? (n.provenance && n.provenance.who) ?? null,
        delivery, acceptance, completed, legacyDone, legacyArchived,
        artifactEvidence: Array.isArray(n.artifacts) && n.artifacts[0] ? n.artifacts[0] : null,
        history: Array.isArray(n.history) ? n.history.map((h) => ({ ...h, when: h.when ?? h.at ?? null, what: h.what ?? h.text ?? null })) : [],
        provenance: `/api/provenance?project=${encodeURIComponent(p.id)}&task=${encodeURIComponent(n.id)}`,
      };
    });
    const byStatus = { pending: 0, running: 0, blocked: 0, done: 0 };
    for (const t of tasks) if (byStatus[t.status] !== undefined) byStatus[t.status] += 1;
    for (const s of Object.keys(taskTotals)) taskTotals[s] += byStatus[s] || 0;
    projectDetails.push({
      id: p.id, name: p.title, createdAt: p.createdAt ?? null,
      gitPath: p.gitPath || (p.git && (p.git.repo || p.git.path)) || null,
      gitStatus: gitStatusFromNode(p.git),
      taskCount: tasks.length, byStatus,
      byAcceptance: {
        accepted: tasks.filter((t) => t.completed).length,
        pending: tasks.filter((t) => t.delivery && !t.completed).length,
        legacy: tasks.filter((t) => t.legacyDone).length,
        archived: tasks.filter((t) => t.legacyArchived).length,
      },
      tasks,
    });
  }
  const all = readMailboxAll();
  // 授权/审计：只读文件，进索引给前端（SSE 由 TREE_HOME 的 fs.watch 推）。链校验放 /api/approvals，避免每次索引都读全文件。
  const ap = await listApprovals({ pendingOnly: true });
  const tail = auditTail(8);
  const controlState = readControlState();
  const attention = [];
  let legacyTotal = 0;
  let legacyReviewTotal = 0;
  let legacyReviewProjectId = null;
  const legacyProjects = [];
  for (const p of projectDetails) {
    const legacy = p.tasks.filter((t) => t.legacyDone);
    if (legacy.length) { legacyTotal += legacy.length; legacyProjects.push({ id: p.id, count: legacy.length }); }
    for (const t of p.tasks) {
      if (t.legacyArchived && (t.artifactEvidence && t.artifactEvidence.exists || LEGACY_REVIEW_RE.test(String(t.title || '')))) {
        legacyReviewTotal += 1;
        if (!legacyReviewProjectId) legacyReviewProjectId = p.id;
      }
      if (t.delivery && !t.completed) attention.push({
        kind: 'awaiting-acceptance', severity: 'warn', projectId: p.id, taskId: t.id,
        title: t.title, why: '已交付但还没验收', action: '看证据并验收/退回', since: t.delivery.at || null,
      });
      if (t.status === 'blocked') attention.push({
        kind: 'blocked-task', severity: 'error', projectId: p.id, taskId: t.id,
        title: t.title, why: '任务被标为 blocked', action: '看阻塞原因并改派或解除', since: t.updatedAt || null,
      });
      // 失败必须进「待我处理」：不写这条，执行方沉默失败时面板一片绿，只能靠人盯。
      if (t.status === 'failed') attention.push({
        kind: 'failed-task', severity: 'error', projectId: p.id, taskId: t.id,
        title: t.title,
        why: (t.failure && t.failure.note) ? `失败：${String(t.failure.note).slice(0, 120)}` : '任务失败（未写原因）',
        action: '看失败原因，决定重试 / 改派 / 收回',
        since: (t.failure && t.failure.at) || t.updatedAt || null,
      });
    }
  }
  if (legacyTotal > 0) attention.push({
    kind: 'legacy-evidence', severity: 'info', projectId: legacyProjects[0] ? legacyProjects[0].id : null,
    title: '历史账（缺验收）', count: legacyTotal,
    why: '旧版把 done 直接当完成；没有 delivery/acceptance 记录（涉及 ' + legacyProjects.length + ' 个项目）',
    action: '需要时按项目补验收，不必逐条处理', since: null,
  });
  if (legacyReviewTotal > 0) attention.push({
    kind: 'legacy-review', severity: 'info', projectId: legacyReviewProjectId,
    title: '历史账复核候选', count: legacyReviewTotal,
    why: '这些旧账有产物或带验收/复核关键词；已归档但未逐条验证',
    action: '按项目抽查，不必全量重做；需要时再打开原任务', since: null,
  });
  const effects = effectSummary();
  if (effects.counts.stalled > 0) attention.push({
    kind: 'stalled-effect', severity: 'error', title: '已批准的自动动作卡住了',
    count: effects.counts.stalled, why: 'effect-runner 重试超限或遇到不可重试错误',
    action: '看 /api/effects 的 error/attempts；修好后重新发起或人工执行', since: null,
  });
  const stalledByPeer = new Map();
  for (const m of all) if (m.state === 'stalled') stalledByPeer.set(m.to || m.file, (stalledByPeer.get(m.to || m.file) || 0) + 1);
  for (const [peer, count] of stalledByPeer) attention.push({
    kind: 'stalled-delivery', severity: 'error', peer, title: `投递给 ${peer} 卡住了`,
    count, why: '多次唤醒没有看到对方读取；旧批次不会自动反复打扰', action: '确认对方会话是否可达；修复后打开新批次/重试',
    since: null,
  });
  for (const a of (ap.ok ? ap.pending : [])) attention.push({
    kind: 'approval', severity: 'warn', approvalId: a.approvalId, title: `${a.verb} 等待人工授权`,
    why: a.summary || 'L≥3 动作', action: '批准/拒绝', since: a.at || null, who: a.who,
  });

  // 未读消息：action 要动手，fyi（回执/告知）读一下即可。
  // 2026-12-14 的教训：GitHub 完成回执躺在信箱 21 小时没人知道——面板必须给数，不能只留在信箱。
  let unread = null;
  try {
    const u = unreadBySession(String(process.env.AGENT_LINK_INSTANCE_NAME || 'workbuddy'));
    if (u && u.ok) {
      unread = { unread: u.unread, pending: u.pending, fyiUnread: u.fyiUnread, sessions: u.sessions };
      if (u.unread > 0) attention.push({
        kind: 'unread-mail',
        severity: u.pending > 0 ? 'warn' : 'info',
        title: `有 ${u.unread} 条未读消息`,
        count: u.unread,
        why: u.pending > 0
          ? `其中 ${u.pending} 条要你动手，${u.fyiUnread} 条是回执/告知`
          : '回执/告知，读一下即可（不打断）',
        action: '打开消息列表查看',
        since: null,
      });
    }
  } catch { unread = null; }
  for (const s of (controlState.stopped || [])) {
    const taskId = String(s.scope || '').replace(/^task:/, '');
    attention.push({
      kind: 'stopped-task', severity: 'error', taskId,
      projectId: taskId.startsWith('p:') ? taskId.split('/')[0] : null,
      title: '任务被人叫停', why: s.reason || '人工叫停后不会自动恢复',
      action: '需要继续时由人显式恢复', since: s.at || null, who: s.by || null,
    });
  }
  attention.sort((a, b) => (a.severity === 'error' && b.severity !== 'error' ? -1 : a.severity !== 'error' && b.severity === 'error' ? 1 : 0));
  const treeInfo = treeMeta();
  const sourceRevisionParts = {
    tree: treeInfo && treeInfo.version || null,
    messages: { count: all.length, maxSeq: all.reduce((n, m) => Math.max(n, Number(m.seq) || 0), 0), last: (all[all.length - 1] || {}).msgId || null },
    peers: peers.map((p) => [p.name, p.source, p.reportedAt || p.declaredAt || null, p.role, p.roleSource]).sort(),
    approvals: (ap.ok ? ap.pending : []).map((a) => [a.approvalId, a.status, a.exp || null]).sort(),
    control: { lastSeq: controlState.lastSeq || 0, paused: (controlState.paused || []).map((x) => x.scope).sort(), stopped: (controlState.stopped || []).map((x) => x.scope).sort() },
    effects: effects.counts,
  };
  const sourceRevision = crypto.createHash('sha256').update(JSON.stringify(sourceRevisionParts)).digest('hex');
  return {
    ok: true,
    sourceRevision,
    sourceRevisionParts,
    updatedAt: new Date().toISOString(),
    home: HOME,
    peers,
    peerCount: peers.length,
    registeredCount: peers.filter((p) => p.source === 'mcp-register').length,
    declaredCount: peers.filter((p) => p.source === 'declared').length,
    projects: projectDetails,
    projectCount: projectDetails.length,
    taskCount: projectDetails.reduce((n, p) => n + p.taskCount, 0),
    taskTotals,
    messages: all.slice(-MSG_CAP),
    recentMessages: all.slice(-RECENT_CAP),
    messageCount: all.length,
    tree: treeInfo,
    approvals: ap.ok ? ap.pending : [],
    approvalCount: ap.ok ? ap.pending.length : 0,
    approvalsError: ap.ok ? null : ap.error,
    attention,
    attentionCount: attention.length,
    unread,
    sources: sourceSummary(),
    effects,
    control: controlState,
    audit: { path: tail.path, exists: tail.exists, total: tail.total ?? 0, records: tail.ok ? tail.records : [] },
    pointers: {
      index: '/api/index',
      tree: '/api/tree（?node=<id> 取子树）',
      treeGit: '/api/tree/git?node=<id>（该节点 repo 的 branch/head/log，只读）',
      treeEvents: '/api/tree/events?since=<seq>[&node=<id>]（树增量事件流 SSE：tree-delta；snapshot 兜底）',
      fileEvents: '/api/file-events?afterSeq=<seq>&limit=<n>（P0 keyset 分页；nextCursor 续页）',
      selfCheck: '/api/self-check（P1 只读自检，不扫描/不修复/不写审计）',
      messages: '/api/messages',
      provenance: '/api/provenance?project=<id>&task=<n>',
      events: '/api/events',
      sources: 'GET /api/sources（事件源 + 唯一消费者诊断）',
      contextFacts: 'GET /api/context-facts（任务执行 + 显式挂接消息摘要；?task=<id> 取详情）',
      fleetFacts: 'GET /api/fleet-facts（只读任务/claim/message/交付/验收关系；缺证据不造连线）',
      effects: 'GET /api/effects（已批准动作队列；?state=stalled 过滤）',
      approvals: 'GET /api/approvals（待批准 + 审计链校验）',
      approve: 'POST /api/approve {approvalId, decision:"approve"|"reject"}',
    },
  };
}

// --- SSE：fs.watch 事件驱动广播，nextTick 合并同 tick 的多次事件，无定时器、无轮询 ---
const sseClients = new Set();
const SSE_MAX_BUFFER = 1024 * 1024;
let broadcastPending = false;
let indexBuildSeq = 0;
let lastBroadcastRevision = null;
let lastIndexData = null;

function broadcast(event, data) {
  const id = event === 'index' && data && data.sourceRevision ? `rev-${data.sourceRevision}` : null;
  const payload = `${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of [...sseClients]) {
    // 慢消费者不能无限堆积；超过 1MB 直接断开，由 EventSource 重连拿当前快照。
    if (res.writableLength > SSE_MAX_BUFFER) {
      try { res.destroy(); } catch { /* ignore */ }
      sseClients.delete(res);
      continue;
    }
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
}

function broadcastIndex() {
  if (!sseClients.size) return;
  const seq = ++indexBuildSeq;
  // git 探测是异步的；出错只丢这一次推送，绝不掀翻面板。
  buildIndex().then((idx) => {
    if (seq !== indexBuildSeq) return; // 旧 build 不能覆盖新 build
    if (idx.sourceRevision && idx.sourceRevision === lastBroadcastRevision) return;
    lastIndexData = idx;
    lastBroadcastRevision = idx.sourceRevision || null;
    broadcast('index', idx);
  }).catch(() => { /* 下次事件再推 */ });
}

function scheduleBroadcast() {
  if (broadcastPending) return;
  broadcastPending = true;
  process.nextTick(() => { broadcastPending = false; broadcastIndex(); });
}

// --- 树增量事件流（G-TREE-02 / T2b）：只读 tree-events.jsonl，骑在同一个 TREE_HOME fs.watch 上 ---
// 设计边界：
//   · 不发/不起新守护、不加 setInterval：只在 TREE_HOME fs.watch 回调与连接建立时推；
//   · 读者只读，绝不推进 seq/rev（seq 只由 writeTree 这个唯一写路径推进）；
//   · /api/events 行为与载荷不变；这里只是另一条**附加**订阅（event: tree-delta）。
const treeClients = new Set(); // { res, nodeId, cursor, scanned, gone }
const TREE_SSE_MAX_BUFFER = 1024 * 1024;
let treePumpPending = false;

function scheduleTreeDeltaPump() {
  if (treePumpPending) return;
  treePumpPending = true;
  process.nextTick(() => { treePumpPending = false; pumpTreeDeltas().catch(() => { /* 下一轮事件再推 */ }); });
}

// TREE_HOME 的任何变化：照旧推整份索引，同时喂树增量订阅。
function scheduleTreeChange() {
  scheduleBroadcast();
  scheduleTreeDeltaPump();
}

function writeTreeSse(res, payload) {
  try {
    res.write(`event: tree-delta\ndata: ${JSON.stringify(payload)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function deltaPayload(e) {
  return {
    v: e.v || TREE_DELTA_VERSION, seq: e.seq, at: e.at ?? null, op: e.op,
    nodeId: e.nodeId ?? null, type: e.type ?? null, parentId: e.parentId ?? null,
    changed: Array.isArray(e.changed) ? e.changed : [], rev: Number.isInteger(e.rev) ? e.rev : 0,
  };
}

// 子树快照：复用 /api/tree?node= 的口径（node + subtree nodes + 覆盖后的 counts）。
function subtreeSnapshot(tree, node) {
  const nodes = subtreeOf(tree, node.id) || [];
  return {
    version: tree.version, generatedAt: tree.generatedAt ?? null, treeHome: tree.treeHome ?? null,
    seq: treeSeqOf(tree), rev: treeRevOf(tree), nodeId: node.id, node, nodes,
    counts: { ...(tree.counts || {}), total: nodes.length },
    registry: tree.registry || null, orphans: tree.orphans || null, quarantine: tree.quarantine || null, fileEvents: tree.fileEvents || null, repo: tree.repo || null,
  };
}

// 发一份快照，并把游标推到当前 tree.seq（快照就是校准点）。节点已消失时 tree=null + NO_NODE，
// 不拿旧节点或猜测的子树冒充。
function sendTreeSnapshot(client, tree) {
  const seq = treeSeqOf(tree);
  const payload = {
    v: TREE_DELTA_VERSION, op: 'snapshot', seq, rev: treeRevOf(tree),
    at: new Date().toISOString(), nodeId: client.nodeId || null, tree: null,
  };
  if (!client.nodeId) {
    payload.tree = tree;
  } else {
    const node = findNode(tree, client.nodeId);
    if (node) payload.tree = subtreeSnapshot(tree, node);
    else payload.error = { code: 'NO_NODE', message: `树里已经没有这个节点：${client.nodeId}`, nodeId: client.nodeId };
  }
  client.gone = Boolean(client.nodeId) && !findNode(tree, client.nodeId);
  const ok = writeTreeSse(client.res, payload);
  if (!ok) return false;
  client.cursor = seq;
  client.scanned = Math.max(client.scanned, seq);
  return true;
}

// 事件是否落在客户端锁定的子树里：add/update 看 nodeId，remove 看旧 parentId（节点本身已经没了）。
function inSubtreeOf(event, ids) {
  if (!ids) return true;
  return event.op === 'remove' ? ids.has(event.parentId) : ids.has(event.nodeId);
}

// 把一批已校验连续的日志事件写给一个客户端。返回 'ok' | 'snapshot' | 'closed'。
// 游标只在事件**真的写出**时前进；被过滤掉的事件只推进 scanned（不重复扫描，也不冒充已投递）。
function deliverTreeEvents(client, tree, events) {
  const ids = client.nodeId ? new Set((subtreeOf(tree, client.nodeId) || []).map((n) => n.id)) : null;
  for (const e of events) {
    if (e.op === 'snapshot') return 'snapshot';
    client.scanned = Math.max(client.scanned, e.seq);
    if (!inSubtreeOf(e, ids)) continue;
    if (client.res.writableLength > TREE_SSE_MAX_BUFFER) return 'closed';
    if (!writeTreeSse(client.res, deltaPayload(e))) return 'closed';
    client.cursor = e.seq;
  }
  return 'ok';
}

// 事件驱动的增量泵：TREE_HOME fs.watch 触发（nextTick 合并同 tick 的多次事件），
// 读当前 tree.json 做校准点、读日志尾部补事件。没有连接就直接返回，不做任何 IO。
async function pumpTreeDeltas() {
  if (!treeClients.size) return;
  const home = treeHome();
  let tree = null;
  try { tree = JSON.parse(await fs.promises.readFile(treeJsonPath(), 'utf8')); } catch { /* 树文件还没写出来：这轮不推 */ }
  if (!tree) return;
  const seq = treeSeqOf(tree);
  for (const client of [...treeClients]) {
    const res = client.res;
    if (res.writableLength > TREE_SSE_MAX_BUFFER) {
      try { res.destroy(); } catch { /* ignore */ }
      treeClients.delete(client);
      continue;
    }
    try {
      if (client.nodeId) {
        const node = findNode(tree, client.nodeId);
        if (!node) {
          // 锁定的节点消失了：发一次带 NO_NODE 的快照并停在这条流上，不猜它的子树。
          if (!client.gone) sendTreeSnapshot(client, tree);
          continue;
        }
        if (client.gone) {
          // 节点又回来了：旧快照已作废，重新给一份子树快照（不拿 delta 拼一棵客户端没有的树）。
          sendTreeSnapshot(client, tree);
          continue;
        }
      }
      if (client.scanned >= seq) continue;
      const log = readTreeEvents(home, { since: client.scanned });
      const plan = planTreeResume({ treeSeq: seq, since: client.scanned, log });
      if (plan.mode === 'snapshot') { sendTreeSnapshot(client, tree); continue; }
      const out = deliverTreeEvents(client, tree, plan.events);
      if (out === 'snapshot') sendTreeSnapshot(client, tree);
      else if (out === 'closed') { try { res.destroy(); } catch { /* ignore */ } treeClients.delete(client); }
    } catch {
      treeClients.delete(client);
      try { res.destroy(); } catch { /* ignore */ }
    }
  }
}

const watchers = new Map();
const replacementWatchers = new Map();
function watchTarget(target, cb) {
  if (watchers.has(target)) return;
  try { if (!fs.existsSync(target)) return; } catch { return; }
  try {
    const w = fs.watch(target, { persistent: true }, cb);
    w.on('error', () => { try { w.close(); } catch { /* 已关 */ } watchers.delete(target); });
    watchers.set(target, w);
  } catch { /* 不可监视：忽略，下次 ensureWatchers 再试 */ }
}

// 目录被原子替换时，旧 inode 上的 watch 不会再收到事件；盯父目录的 rename，
// 重新绑定目标，并把这次变化当作一次真实更新推出去。
function watchReplacement(target, cb) {
  if (replacementWatchers.has(target)) return;
  const parent = path.dirname(target);
  const base = path.basename(target);
  try {
    const w = fs.watch(parent, { persistent: true }, (evt, fn) => {
      if (fn && String(fn) !== base) return;
      try { const old = watchers.get(target); if (old) old.close(); } catch { /* 已关 */ }
      watchers.delete(target);
      watchTarget(target, cb);
      cb(evt, fn);
    });
    w.on('error', () => { try { w.close(); } catch { /* 已关 */ } replacementWatchers.delete(target); });
    replacementWatchers.set(target, w);
  } catch { /* 父目录不可监视：忽略 */ }
}

function projectsDir() {
  return path.join(HOME, 'projects');
}

// HOME 非递归 watch 抓 registry.json 改动与 mailbox/projects 目录的创建；子目录 watch 抓内部文件追加。
// TREE_HOME 也盯着：`node tree.mjs build` 重写 tree.json 后，面板会自己推一份新索引（前端按版本戳重取树）。
function ensureWatchers() {
  watchTarget(HOME, () => { scheduleBroadcast(); ensureWatchers(); });
  watchReplacement(mailboxDir(), () => scheduleBroadcast());
  watchTarget(mailboxDir(), () => scheduleBroadcast());
  watchReplacement(projectsDir(), () => scheduleBroadcast());
  watchTarget(projectsDir(), () => scheduleBroadcast());
  watchReplacement(treeHome(), () => scheduleTreeChange());
  watchTarget(treeHome(), () => scheduleTreeChange());
  watchReplacement(LEDGER_PATHS.ledgerDir(), () => broadcastConsole());
  watchTarget(LEDGER_PATHS.ledgerDir(), () => broadcastConsole());
}

function setupWatchers() {
  try { fs.mkdirSync(HOME, { recursive: true }); } catch { /* 已存在或不可建 */ }
  ensureWatchers();
}

// --- static ---
// 前端只保留一个入口：/kernel（内核调试页）。静态资源仍按 /style.css 等原路径提供，不破 app.js 里的绝对引用。
const KERNEL_PATHS = new Set(['/kernel', '/kernel/']);
function serveStatic(req, res, urlPath) {
  let rel = KERNEL_PATHS.has(urlPath) ? '/index.html' : urlPath;
  if (rel.includes('..') || rel.includes('\\')) { json(res, 400, { error: 'bad path' }); return; }
  const abs = path.join(PUBLIC, rel);
  if (!abs.startsWith(PUBLIC)) { json(res, 400, { error: 'bad path' }); return; }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) { json(res, 404, { error: 'not found' }); return; }
  const ext = path.extname(abs);
  res.writeHead(200, { 'content-type': (MIME[ext] || 'application/octet-stream') + '; charset=utf-8', 'content-security-policy': CSP, 'cache-control': ['.html','.js','.css'].includes(ext) ? 'no-store, must-revalidate' : 'public, max-age=60' });
  fs.createReadStream(abs).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = u.pathname;

  if (p.startsWith('/api/')) {
    res.setHeader('content-security-policy', CSP);

    if (p === '/api/index' && req.method === 'GET') {
      const g = await panelGate('panel.get', { path: '/api/index' }, buildIndex);
      return json(res, 200, gatePayload(g));
    }

    // P1 self-check is strictly read-only: deliberately bypasses gate/audit and never scans or repairs.
    if (p === '/api/self-check' && req.method === 'GET') {
      const report = await readOnlySelfCheck();
      return json(res, 200, report);
    }

    if (p === '/api/file-events' && req.method === 'GET') {
      const allowed = new Set(['afterSeq', 'limit', 'batchId', 'action', 'eventId']);
      const extra = [...u.searchParams.keys()].filter((k) => !allowed.has(k));
      if (extra.length) return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: `未知查询参数：${extra.join(', ')}` } });
      const parse = (key, min, max) => {
        const raw = u.searchParams.get(key);
        if (raw === null) return { ok: true, value: undefined };
        if (!/^\d+$/.test(raw)) return { ok: false, error: { code: 'BAD_INPUT', message: `${key} 必须是非负整数` } };
        const value = Number(raw);
        if (!Number.isSafeInteger(value) || value < min || value > max) return { ok: false, error: { code: 'BAD_INPUT', message: `${key} 超出允许范围` } };
        return { ok: true, value };
      };
      const afterSeq = parse('afterSeq', 0, Number.MAX_SAFE_INTEGER);
      const limit = parse('limit', 1, 10000);
      if (!afterSeq.ok || !limit.ok) return json(res, 400, !afterSeq.ok ? afterSeq.error : limit.error);
      const query = { afterSeq: afterSeq.value, limit: limit.value, batchId: u.searchParams.get('batchId') || undefined, action: u.searchParams.get('action') || undefined, eventId: u.searchParams.get('eventId') || undefined };
      const g = await panelGate('panel.get', { path: '/api/file-events', ...query }, () => readFileEvents(query));
      const payload = gatePayload(g);
      return json(res, payload.ok === false ? 400 : 200, payload);
    }

    // 整棵树（Agent 可读）：GET /api/tree 全量；GET /api/tree?node=<id> 取子树。
    if (p === '/api/tree' && req.method === 'GET') {
      watchTarget(treeHome(), () => scheduleTreeChange()); // 树仓库可能是建好之后才出现，来一次请求就补挂
      const nodeId = u.searchParams.get('node');
      const g = await panelGate('panel.get', { path: '/api/tree', node: nodeId || null }, async () => {
        const r = await loadTree();
        const tree = r.tree;
        if (nodeId) {
          const node = findNode(tree, nodeId);
          if (!node) {
            return { ok: false, nodeId, error: { code: 'NO_NODE', message: `树里没有这个节点：${nodeId}`, next: 'GET /api/tree 看全部节点 id' } };
          }
          const nodes = subtreeOf(tree, nodeId);
          return {
            ok: true, nodeId, node, nodes,
            counts: { ...tree.counts, total: nodes.length },
            treeHome: tree.treeHome, generatedAt: tree.generatedAt, meta: tree.meta || null,
            registry: tree.registry || null, orphans: tree.orphans || null, quarantine: tree.quarantine || null,
            fileEvents: tree.fileEvents || null, repo: tree.repo || null,
          };
        }
        return { ok: true, ...tree, human: readHumanTree(), warning: r.warning || null };
      });
      const payload = gatePayload(g);
      const status = payload.ok === false && payload.error && payload.error.code === 'NO_NODE' ? 404 : 200;
      return json(res, status, payload);
    }

    // 某个节点所绑定 repo 的 branch/head/最近提交（只读，绝不写仓库）。
    if (p === '/api/tree/git' && req.method === 'GET') {
      const nodeId = u.searchParams.get('node');
      if (!nodeId) return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'missing node', next: '/api/tree/git?node=<id>' } });
      const limit = Math.min(Math.max(Number(u.searchParams.get('limit') || 20), 1), 200);
      const g = await panelGate('panel.get', { path: '/api/tree/git', node: nodeId, limit }, async () => {
        const r = await loadTree();
        const node = findNode(r.tree, nodeId);
        if (!node) return { ok: false, error: { code: 'NO_NODE', message: `树里没有这个节点：${nodeId}`, next: 'GET /api/tree 看全部节点 id' } };
        const brief = { id: node.id, title: node.title, type: node.type, git: node.git || null };
        if (!node.git || !node.git.repo) {
          return {
            ok: false, node: brief,
            error: {
              code: 'NO_GIT', message: '这个节点没有绑定 git 仓库',
              next: '只有绑了真实仓库的节点（如 agent-link 项目）才有；registry.md 里的记录本机没有对应仓库，不硬编',
            },
          };
        }
        const lg = await gitLogOf(node.git.repo, { limit });
        return lg.ok
          ? { ok: true, node: brief, repo: lg.repo, branch: lg.branch, head: lg.head, log: lg.log }
          : { ok: false, node: brief, error: { code: 'GIT_UNAVAILABLE', reason: lg.reason, message: `读不到 git：${lg.reason}${lg.detail ? ' · ' + lg.detail : ''}`, next: '确认该目录是 git 仓库且 git 在 PATH' } };
      });
      const payload = gatePayload(g);
      const status = payload.ok === false && payload.error && payload.error.code === 'NO_NODE' ? 404 : 200;
      return json(res, status, payload);
    }

    // 树增量事件流（G-TREE-02 / T2b）：GET /api/tree/events?since=<seq>[&node=<id>]
    //   · once per connection：retry → 快照 或 since 之后的 delta（event: tree-delta）；
    //   · 之后的推送骑在现有 TREE_HOME fs.watch 上（无新守护、无轮询、无 per-client watcher）；
    //   · 读者只读：seq/rev 只由 writeTree 推进；/api/events 的载荷与行为不变。
    if (p === '/api/tree/events' && req.method === 'GET') {
      const sinceRaw = u.searchParams.get('since');
      const nodeId = u.searchParams.get('node');
      let since = null;
      if (sinceRaw !== null && sinceRaw !== '') {
        if (!/^\d+$/.test(sinceRaw)) {
          return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: `since 必须是非负整数：${sinceRaw}`, next: 'GET /api/tree/events?since=<seq>[&node=<id>]' } });
        }
        since = Number(sinceRaw);
        if (!Number.isSafeInteger(since)) {
          return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: `since 超出安全整数范围：${sinceRaw}`, next: '传 tree.json 里的 seq（整数）' } });
        }
      }
      const g = await panelGate('panel.get', { path: '/api/tree/events', since, node: nodeId || null }, async () => ({ ok: true }));
      if (!g.ok) return json(res, 500, gatePayload(g));
      watchTarget(treeHome(), () => scheduleTreeChange()); // 树仓库可能建好之后才出现：来一次订阅就补挂
      const r = await loadTree({ withGit: false });
      const tree = r.tree;
      if (nodeId && !findNode(tree, nodeId)) {
        return json(res, 404, { ok: false, nodeId, error: { code: 'NO_NODE', message: `树里没有这个节点：${nodeId}`, next: 'GET /api/tree 看全部节点 id；不带 node 订阅整棵树' } });
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write('retry: 2000\n');
      const client = { res, nodeId: nodeId || null, cursor: 0, scanned: 0, gone: false };
      if (since === null) {
        // 没给 since：先发快照（客户端从 tree.seq 起接着听）。
        sendTreeSnapshot(client, tree);
      } else {
        const log = readTreeEvents(treeHome(), { since });
        const plan = planTreeResume({ treeSeq: treeSeqOf(tree), since, log });
        if (plan.mode === 'snapshot') {
          sendTreeSnapshot(client, tree);
        } else {
          client.cursor = since;
          client.scanned = since;
          const out = deliverTreeEvents(client, tree, plan.events);
          if (out !== 'ok') sendTreeSnapshot(client, tree);
        }
      }
      if (client.gone) {
        // 节点在快照时已经不在：这一条流只发 NO_NODE 快照，之后不再猜子树。
        req.on('close', () => treeClients.delete(client));
        return;
      }
      treeClients.add(client);
      req.on('close', () => treeClients.delete(client));
      // 连接被对端粗暴断开时，res 上的 error 不能变成未捕获异常（只把这条订阅摘掉）。
      res.on('error', () => treeClients.delete(client));
      return;
    }

    // 会话清单（只读）：实例名 → 宿主会话库。映射不出来/文件不在都如实报错，不扫全盘猜。
    // 前端选会话、客户端代理跨实例查询都走这里；GET 一律过 panel.get 审计。
    if (p === '/api/sessions' && req.method === 'GET') {
      const instance = u.searchParams.get('instance');
      const includeArchived = ['1', 'true', 'yes'].includes(String(u.searchParams.get('includeArchived') || '').toLowerCase());
      if (!instance) {
        return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'missing instance', next: '/api/sessions?instance=<名>&includeArchived=1' } });
      }
      const g = await panelGate('panel.get', { path: '/api/sessions', instance, includeArchived }, () => listSessionsFor(instance, { includeArchived }));
      const payload = gatePayload(g);
      const status = payload.ok === false && payload.error && payload.error.code === 'UNKNOWN_INSTANCE' ? 404 : 200;
      return json(res, status, payload);
    }

    // --- 节点控制台：绑定 / 指令 / 只读动作 / 活动台账 ---
    if (p === '/api/console' && req.method === 'GET') {
      const nodeId = String(u.searchParams.get('node') || '').trim();
      const instance = String(u.searchParams.get('instance') || '').trim() || null;
      if (!nodeId) return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'missing node', next: '/api/console?node=<id>' } });
      const g = await panelGate('panel.get', { path: '/api/console', node: nodeId, instance }, async () => {
        const r = await loadTree();
        const node = findNode(r.tree, nodeId);
        if (!node) return { ok: false, error: { code: 'NO_NODE', message: '树里没有这个节点：' + nodeId, next: 'GET /api/tree 看节点 id' } };
        const info = await bindingInfo(nodeId, instance);
        return {
          ok: true,
          node: { id: node.id, title: node.title, type: node.type, status: node.status || null, counts: node.counts || null },
          ...info,
          peers: getPeers().map((x) => ({ name: x.name, label: x.displayName || x.name, online: x.online, kind: x.kind, role: x.role, roleLabel: x.roleLabel })),
          actions: actionsForNode(node),
          activity: listActivity({ nodeId, limit: 100 }).messages,
        };
      });
      const payload = gatePayload(g);
      return json(res, payload.ok === false && payload.error && payload.error.code === 'NO_NODE' ? 404 : 200, payload);
    }

    if (p === '/api/console/bind' && req.method === 'POST') {
      let body; try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { ok: false, error: { code: 'BAD_INPUT', message: e.msg } }); }
      const nodeId = String(body.nodeId || '').trim();
      const instance = String(body.instance || '').trim();
      const sessionId = body.sessionId ? String(body.sessionId).trim() : null;
      const action = body.action === 'unbind' ? 'unbind' : 'bind';
      if (!nodeId || (action === 'bind' && !instance)) return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'missing nodeId or instance' } });
      if (action === 'unbind') {
        const g = await panelGate('panel.node_bind', { nodeId, action }, async () => {
          const r = await appendBinding({ nodeId, action: 'unbind', who: 'panel' });
          if (r.ok) { broadcastConsole(); ensureWatchers(); }
          return r;
        });
        return json(res, 200, gatePayload(g));
      }
      const peer = getPeers().find((x) => x.name === instance);
      if (!peer) return json(res, 404, { ok: false, error: { code: 'UNKNOWN_INSTANCE', message: 'registry 里没有实例：' + instance, next: '先让该实例自注册（link_register）' } });
      let sessionTitle = null;
      if (sessionId) {
        const sr = await listSessionsFor(instance);
        if (!sr.ok) return json(res, 409, { ok: false, error: { code: 'SESSIONS_UNAVAILABLE', message: (sr.error && sr.error.message) || '会话库不可读' } });
        const s = sr.sessions.find((x) => x.id === sessionId);
        if (!s) return json(res, 404, { ok: false, error: { code: 'SESSION_NOT_FOUND', message: '会话不存在：' + sessionId } });
        if (s.archived) return json(res, 409, { ok: false, error: { code: 'SESSION_ARCHIVED', message: '会话已归档，不能绑定为 Owner', next: '换一个活会话' } });
        sessionTitle = s.title || null;
      }
      const g = await panelGate('panel.node_bind', { nodeId, instance, sessionId }, async () => {
        const r = await appendBinding({ nodeId, instance, sessionId, sessionTitle, who: 'panel' });
        if (r.ok) { broadcastConsole(); ensureWatchers(); }
        return r;
      });
      return json(res, 200, gatePayload(g));
    }

    if (p === '/api/console/instruction' && req.method === 'POST') {
      let body; try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { ok: false, error: { code: 'BAD_INPUT', message: e.msg } }); }
      const nodeId = String(body.nodeId || '').trim();
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      const target = body.target && typeof body.target === 'object'
        ? { instance: String(body.target.instance || '').trim() || null, sessionId: body.target.sessionId ? String(body.target.sessionId) : null }
        : null;
      if (!nodeId || !text) return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'missing nodeId or text' } });
      const chosen = target && target.instance ? target : currentBinding(nodeId);
      if (!chosen || !chosen.instance) {
        return json(res, 409, { ok: false, error: { code: 'BIND_REQUIRED', message: '这个节点还没有绑定 Owner', next: '先选一个实例/会话并绑定' } });
      }
      const threadId = newEntryId('th');
      const g = await panelGate('panel.send', { nodeId, threadId, to: chosen.instance, sessionId: chosen.sessionId || null, text }, async () => {
        await appendActivity({ threadId, nodeId, kind: 'instruction', from: 'console', to: chosen, text, status: 'queued' });
        const linkCli = path.resolve(__dirname, '..', 'link.mjs');
        const hint = '\n回执（Agent Link 活动台账，只追加）：node "' + linkCli + '" activity post --thread ' + threadId + ' --node ' + nodeId + ' --text "<回执摘要>" --status ok';
        const d = await deliver({ from: 'console', to: chosen.instance, text: '[INSTRUCTION] node=' + nodeId + ' thread=' + threadId + ' | ' + text + hint, meta: { threadId, nodeId } });
        if (!d.ok) {
          await appendActivity({ threadId, nodeId, kind: 'status', from: 'console', status: 'failed', text: (d.error && d.error.message) || '信箱投递失败' });
          return { ok: false, threadId, error: d.error };
        }
        const wake = await wakePointer(chosen.instance, chosen.sessionId, threadId, nodeId);
        const a = await appendActivity({
          threadId, nodeId, kind: 'status', from: 'console', status: 'sent',
          text: wake.ok ? '已投 Agent Link 信箱并叫醒 Owner' : '已投 Agent Link 信箱（未叫醒）',
          meta: { mailboxId: d.message && d.message.id, wake },
        });
        broadcastConsole();
        return { ok: true, threadId, delivery: { via: d.via, mailboxId: d.message && d.message.id }, wake, activity: a.activity };
      });
      return json(res, 200, gatePayload(g));
    }

    if (p === '/api/console/action' && req.method === 'POST') {
      let body; try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { ok: false, error: { code: 'BAD_INPUT', message: e.msg } }); }
      const nodeId = String(body.nodeId || '').trim();
      const actionId = String(body.actionId || '').trim();
      if (!nodeId || !actionId) return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'missing nodeId or actionId' } });
      const r = await loadTree();
      const node = findNode(r.tree, nodeId);
      if (!node) return json(res, 404, { ok: false, error: { code: 'NO_NODE', message: '树里没有这个节点：' + nodeId } });
      const g = await panelGate('panel.action', { nodeId, actionId }, async () => {
        const out = await runAction(actionId, { node });
        const a = await appendActivity({
          nodeId, kind: 'action', actionId, from: 'console',
          status: out.ok ? 'ok' : 'error',
          text: out.ok ? (out.summary || '') : ((out.error && out.error.message) || '动作失败'),
          result: { ok: out.ok, summary: out.ok ? (out.summary || '') : ((out.error && out.error.message) || ''), data: out.data || null },
        });
        broadcastConsole();
        return { ...out, activity: a.activity };
      });
      return json(res, 200, gatePayload(g));
    }

    if (p === '/api/console/activity' && req.method === 'POST') {
      let body; try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { ok: false, error: { code: 'BAD_INPUT', message: e.msg } }); }
      const threadId = String(body.threadId || '').trim();
      if (!threadId) return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'missing threadId' } });
      const g = await panelGate('panel.activity_post', { threadId, nodeId: body.nodeId || null, kind: body.kind || 'reply' }, async () => {
        const r2 = await appendActivity({
          threadId,
          nodeId: body.nodeId ? String(body.nodeId) : null,
          kind: ['reply', 'status'].includes(body.kind) ? body.kind : 'reply',
          from: body.from ? String(body.from) : 'agent',
          text: body.text == null ? null : String(body.text),
          status: body.status ? String(body.status) : null,
          result: body.result && typeof body.result === 'object' ? body.result : null,
        });
        if (r2.ok) broadcastConsole();
        return r2;
      });
      return json(res, 200, gatePayload(g));
    }

    if (p === '/api/messages' && req.method === 'GET') {
      const limit = Math.min(Math.max(Number(u.searchParams.get('limit') || 200), 1), 1000);
      const peer = u.searchParams.get('peer');
      const g = await panelGate('panel.get', { path: '/api/messages', limit, peer: peer || null }, async () => {
        let msgs = readMailboxAll();
        if (peer) msgs = msgs.filter((m) => m.from === peer || m.to === peer);
        return { ok: true, messages: msgs.slice(-limit), total: msgs.length };
      });
      return json(res, 200, gatePayload(g));
    }

    if (p === '/api/provenance' && req.method === 'GET') {
      const project = u.searchParams.get('project');
      const task = u.searchParams.get('task');
      if (!project || task == null || task === '') return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'missing project or task', next: '/api/provenance?project=<id>&task=<n>' } });
      const g = await panelGate('panel.get', { path: '/api/provenance', project, task }, () => taskProvenanceFromTree({ project, task }));
      return json(res, 200, gatePayload(g));
    }

    if (p === '/api/events' && req.method === 'GET') {
      const g = await panelGate('panel.get', { path: '/api/events' }, async () => ({ ok: true }));
      if (!g.ok) return json(res, 500, gatePayload(g));
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write('retry: 2000\n');
      const snapshot = await buildIndex();
      // 重连时先推当前快照；EventSource 不需要回放旧事件，快照本身就是校准点。
      const initial = lastIndexData && lastBroadcastRevision !== snapshot.sourceRevision ? lastIndexData : snapshot;
      lastIndexData = initial;
      lastBroadcastRevision = initial.sourceRevision || null;
      const initialId = initial.sourceRevision ? `id: rev-${initial.sourceRevision}\n` : '';
      res.write(`${initialId}event: index\ndata: ${JSON.stringify(initial)}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    // 事件源只读诊断：每源的事实文件、去重键、消费者与健康；不修复、不写。
    if (p === '/api/sources' && req.method === 'GET') {
      const g = await panelGate('panel.get', { path: '/api/sources' }, async () => sourceStatus());
      return json(res, 200, gatePayload(g));
    }

    // 只读 Fleet 关系：每条边都带事实源；没有显式 delegation 就不造父子。
    if (p === '/api/fleet-facts' && req.method === 'GET') {
      const g = await panelGate('panel.get', { path: '/api/fleet-facts' }, async () => buildFleetFacts());
      return json(res, 200, gatePayload(g));
    }

    // 任务执行 + 显式挂接消息的只读摘要；详情用 ?task=<tree task id>。
    if (p === '/api/context-facts' && req.method === 'GET') {
      const taskId = u.searchParams.get('task');
      const g = await panelGate('panel.get', { path: '/api/context-facts', task: taskId || null }, async () => (
        taskId ? getContextFactTask({ taskId }) : buildContextFacts()
      ));
      const code = g && g.result && g.result.error && g.result.error.code;
      return json(res, code === 'TASK_NOT_FOUND' ? 404 : 200, gatePayload(g));
    }

    // 已批准动作队列：只读，给人看卡在哪一步。
    if (p === '/api/effects' && req.method === 'GET') {
      const state = u.searchParams.get('state') || null;
      const g = await panelGate('panel.get', { path: '/api/effects', state }, async () => {
        const r = readEffects({ state });
        return { ...r, summary: effectSummary() };
      });
      return json(res, 200, gatePayload(g));
    }

    // 待批准列表 + 整链校验 + 最近审计（给人看的授权工作台）。
    if (p === '/api/approvals' && req.method === 'GET') {
      const g = await panelGate('panel.get', { path: '/api/approvals' }, async () => {
        const r = await listApprovals();
        if (!r.ok) return r;
        const chain = verifyAuditChain();
        return {
          ok: true, pending: r.pending, approvals: r.approvals, path: r.path, ttlMs: r.ttlMs,
          chain: { ok: chain.ok, path: chain.path, lines: chain.lines, lastSeq: chain.lastSeq, lastHash: chain.lastHash, broken: chain.broken },
          auditTail: auditTail(20),
        };
      });
      return json(res, 200, gatePayload(g));
    }

    // 人侧批准/拒绝。它本身不套「需要审批」——这是闸门的另一侧；approved/rejected 会写进哈希链。
    if (p === '/api/approve' && req.method === 'POST') {
      const ct = String(req.headers['content-type'] || '');
      if (!/^application\/json\b/i.test(ct)) return json(res, 415, { ok: false, error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'POST /api/approve 需要 application/json' } });
      let body;
      try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { ok: false, error: { code: 'BAD_INPUT', message: e.msg } }); }
      if (!body || typeof body.approvalId !== 'string' || !body.approvalId.trim()) {
        return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'missing approvalId', next: 'GET /api/approvals 看待批准列表；POST {"approvalId":"…","decision":"approve"|"reject"}' } });
      }
      const decision = String(body.decision || 'approve').toLowerCase();
      if (decision !== 'approve' && decision !== 'reject') {
        return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'decision 只能是 approve|reject', next: 'POST {"approvalId":"…","decision":"reject"}' } });
      }
      const actor = String(body.actor || 'panel').trim().toLowerCase();
      if (!/^[a-z0-9_-]{1,40}$/.test(actor)) return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'actor 只允许字母/数字/下划线/连字符' } });
      let r;
      try { r = await decideApproval({ approvalId: body.approvalId.trim(), decision, by: `human:${actor}` }); }
      catch (e) { r = { ok: false, error: { code: 'CONFIG', message: String((e && e.message) || e).slice(0, 300), next: '审批存储异常：检查 TREE_HOME/approvals.json 是否可写' } }; }
      if (r && r.ok && r.approval) {
        try { r.notification = await notifyApprovalDecision(r.approval); }
        catch (e) { r.notification = { ok: false, error: { code: 'NOTIFY_FAILED', message: String((e && e.message) || e).slice(0, 200) } }; }
      }
      scheduleBroadcast();
      return json(res, 200, r);
    }

    if (p === '/api/control' && req.method === 'GET') {
      return json(res, 200, controlStatus());
    }

    if (p === '/api/control' && req.method === 'POST') {
      const ct = String(req.headers['content-type'] || '');
      if (!/^application\/json\b/i.test(ct)) return json(res, 415, { ok: false, error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'POST /api/control 需要 application/json' } });
      let body; try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { ok: false, error: { code: 'BAD_INPUT', message: e.msg } }); }
      const actor = String(body.actor || 'panel').trim().toLowerCase();
      if (!/^[a-z0-9_-]{1,40}$/.test(actor)) return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'actor 只允许字母/数字/下划线/连字符' } });
      const r = await appendHumanAction({
        action: body.action, scope: body.scope || 'global', task: body.task || null,
        reason: body.reason || null, by: `human:${actor}`,
      });
      if (r.ok) scheduleBroadcast();
      return json(res, r.ok ? 200 : 400, r);
    }

    if (p === '/api/legacy-review' && req.method === 'GET') {
      const rows = await legacyReviewRows();
      return json(res, 200, { ok: true, total: rows.length, rows });
    }

    if (p === '/api/legacy-review' && req.method === 'POST') {
      const ct = String(req.headers['content-type'] || '');
      if (!/^application\/json\b/i.test(ct)) return json(res, 415, { ok: false, error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'POST /api/legacy-review 需要 application/json' } });
      let body; try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { ok: false, error: { code: 'BAD_INPUT', message: e.msg } }); }
      const actor = String(body.actor || 'panel').trim().toLowerCase();
      if (!/^[a-z0-9_-]{1,40}$/.test(actor)) return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'actor 只允许字母/数字/下划线/连字符' } });
      if (!body.task) return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'missing task' } });
      const decision = String(body.decision || 'reviewed').toLowerCase();
      const by = `human:${actor}`;
      let r;
      if (decision === 'accept') {
        if (!body.evidence) return json(res, 400, { ok: false, error: { code: 'EVIDENCE_REQUIRED', message: '历史账验收必须给 evidence', next: '例如 {kind:"human",note:"人工抽查通过"}' } });
        r = await acceptTaskEntry({ task: body.task, decision: 'accept', evidence: body.evidence, note: body.note ?? null, by });
      } else if (decision === 'reviewed') {
        r = await reviewLegacyTask({ task: body.task, evidence: body.evidence ?? { kind: 'human', note: '人工抽查' }, note: body.note ?? null, by });
      } else {
        return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'decision 只能是 reviewed|accept' } });
      }
      if (r.ok) scheduleBroadcast();
      return json(res, r.ok ? 200 : 400, r);
    }

    if (p === '/api/task/accept' && req.method === 'POST') {
      const ct = String(req.headers['content-type'] || '');
      if (!/^application\/json\b/i.test(ct)) return json(res, 415, { ok: false, error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'POST /api/task/accept 需要 application/json' } });
      let body; try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { ok: false, error: { code: 'BAD_INPUT', message: e.msg } }); }
      const actor = String(body.actor || 'panel').trim().toLowerCase();
      if (!/^[a-z0-9_-]{1,40}$/.test(actor)) return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'actor 只允许字母/数字/下划线/连字符' } });
      const r = await acceptTaskEntry({
        project: body.project ?? null, task: body.task, taskId: body.taskId ?? null,
        decision: body.decision || 'accept', evidence: body.evidence ?? null,
        note: body.note ?? null, by: `human:${actor}`,
      });
      if (r.ok) scheduleBroadcast();
      return json(res, r.ok ? 200 : 400, gatePayload({ tier: 1, verb: 'panel.task_accept', result: r, audit: null, ok: r.ok }));
    }

    if (p === '/api/send' && req.method === 'POST') {
      let body; try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { ok: false, error: { code: 'BAD_INPUT', message: e.msg } }); }
      if (!body.to || typeof body.text !== 'string' || !body.text.trim()) {
        return json(res, 400, { ok: false, delivered: false, error: { code: 'BAD_INPUT', message: 'missing to or text', next: '群聊 to=__group__；私聊 to=<peer 名>' } });
      }
      // 群聊：对每个已注册 peer 各 deliver 一条；@名字 只发给被 @ 的。私聊：只发该 peer。
      const g = await panelGate('panel.send', { to: body.to, text: body.text, meta: body.meta ?? null, origin: body.origin ?? null, intent: body.intent ?? null }, async () => {
        let targets;
        if (body.to === GROUP) {
          const names = getPeers().map((x) => x.name);
          const mentioned = names.filter((n) => body.text.includes('@' + n));
          targets = mentioned.length ? mentioned : names;
          if (!targets.length) return { ok: false, delivered: false, error: { code: 'NO_PEERS', message: '没有已注册的收件人', next: '先让 Agent link_register 自报家门' } };
        } else {
          targets = [body.to];
        }
        const results = [];
        let allOk = true;
        for (const to of targets) {
          let r;
          // 保留上一轮的兜底语义：deliver 抛错时返回结构化失败（CONFIG），绝不崩面板。
          try { r = await deliver({ from: 'panel', to, text: body.text, meta: body.meta ?? null }); }
          catch (e) { r = { ok: false, delivered: false, via: 'mailbox', error: { code: 'CONFIG', message: String((e && e.message) || e).slice(0, 200), next: 'mailbox 投递失败：检查 AGENT_LINK_HOME/mailbox 是否可写' } }; }
          results.push(r);
          if (!r.ok) allOk = false;
        }
        scheduleBroadcast();
        // 私聊（单目标）回 deliver 原始结果；群聊一律回聚合（含 count），即使只 @ 了一个人。
        if (body.to !== GROUP && results.length === 1) return results[0];
        return { ok: allOk, delivered: allOk, via: 'mailbox', count: results.length, results };
      });
      return json(res, 200, gatePayload(g));
    }

    if (p === '/api/task' && req.method === 'POST') {
      let body; try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { ok: false, error: { code: 'BAD_INPUT', message: e.msg } }); }
      if (!body || !['add', 'update', 'create-project'].includes(body.action)) {
        return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'action must be add|update|create-project' } });
      }
      const g = await panelGate('panel.task', { action: body.action, project: body.project ?? null, taskId: body.taskId ?? null, title: body.title ?? null, name: body.name ?? null }, async () => {
        let r;
        try {
          if (body.action === 'add') {
            r = await addTaskEntry({ project: body.project, title: body.title, assignee: body.assignee, createdBy: 'panel' });
          } else if (body.action === 'update') {
            r = await updateTaskEntry({
              project: body.project, task: body.task || body.taskId, status: body.status,
              artifact: body.artifact, updatedBy: 'panel',
            });
          } else {
            r = await createProjectEntry({ name: body.name, gitPath: body.gitPath, createdBy: 'panel' });
          }
        } catch (e) {
          r = { ok: false, error: { code: 'CONFIG', message: String((e && e.message) || e).slice(0, 200), next: 'tree-store 异常：检查 TREE_HOME 是否可写' } };
        }
        if (r.ok) scheduleBroadcast();
        return r;
      });
      return json(res, 200, gatePayload(g));
    }

    return json(res, 404, { error: 'unknown api' });
  }
  // 根路径不再出界面：panel 不是第二个界面，302 到 client 主界面（可用 AGENT_LINK_CLIENT_URL 覆盖）。
  if (p === '/' || p === '/index.html') {
    res.writeHead(302, { location: CLIENT_URL, 'cache-control': 'no-store' });
    res.end();
    return;
  }
  if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
  serveStatic(req, res, p);
});

setupWatchers();
server.listen(PORT, '127.0.0.1', () => {
  process.stdout.write(`[panel] http://127.0.0.1:${PORT}\n`);
  // 补发“之前已批准、但批准时没有事件通道”的决定；一次性 CLI 已经退出时只能靠这条。
  notifyDecidedUnnotified().then((r) => {
    if (r && r.results && r.results.some((x) => x && x.ok && !x.skipped)) {
      process.stdout.write(`[panel] approval notifications: ${JSON.stringify(r.results)}\n`);
    }
  }).catch((e) => process.stderr.write(`[panel] approval notify failed: ${(e && e.message) || e}\n`));
});