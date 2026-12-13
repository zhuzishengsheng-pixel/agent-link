// coord.mjs —— 薄协调层：能力/负载登记 + 任务认领/心跳/交付/验收 + 路由建议 + 事件流。
// 原则：事实优先、一份真相、投递是契约、轻量（事件驱动、不轮询、不靠 LLM 路由）。
// 状态是 sidecar（coord.json），不重写活树；任务本体仍在 tree-store，这里只记“谁认领/谁在跑/谁交付”。
// claim 是执行权，不是任务完成；accepted 只由验收动作写入。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { withFileLock } from '#core/file-lock.mjs';

export function homeDir() {
  return path.resolve(process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link'));
}
function coordPath() { return path.join(homeDir(), 'coord.json'); }
function coordLockPath() { return path.join(homeDir(), 'run', 'locks', 'coord.lock'); }
function eventsPath() { return path.join(homeDir(), 'log', 'coord-events.jsonl'); }
function now() { return new Date().toISOString(); }
function nowMs() { return Date.now(); }

const HEARTBEAT_FRESH_MS = 90 * 1000;
const CLAIM_LEASE_MS = 5 * 60 * 1000;
const TERMINAL_KEEP = 100;

function readState() {
  try {
    const j = JSON.parse(fs.readFileSync(coordPath(), 'utf8'));
    return { capabilities: j.capabilities || {}, claims: j.claims || {}, updatedAt: j.updatedAt || null };
  } catch { return { capabilities: {}, claims: {}, updatedAt: null }; }
}

function pruneClaims(s) {
  const rows = Object.entries(s.claims || {});
  const active = [];
  const terminal = [];
  for (const [id, c] of rows) {
    if (c && ['running', 'delivered'].includes(c.status) && Date.parse(c.leaseUntil || '') > nowMs()) active.push([id, c]);
    else terminal.push([id, c]);
  }
  terminal.sort((a, b) => (Date.parse(b[1] && b[1].heartbeatAt) || 0) - (Date.parse(a[1] && a[1].heartbeatAt) || 0));
  s.claims = Object.fromEntries([...active, ...terminal.slice(0, TERMINAL_KEEP)]);
  return s;
}

function writeStateLocked(s) {
  s.updatedAt = now();
  pruneClaims(s);
  fs.mkdirSync(path.dirname(coordPath()), { recursive: true });
  const tmp = coordPath() + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, coordPath());
}

function emit(evt) {
  try {
    fs.mkdirSync(path.dirname(eventsPath()), { recursive: true });
    fs.appendFileSync(eventsPath(), JSON.stringify({ at: now(), ...evt }) + '\n');
  } catch { /* 事件写不动不阻断协调 */ }
}

async function mutate(fn) {
  return withFileLock(coordLockPath(), async () => {
    const s = readState();
    const out = await fn(s);
    if (out && out.changed === false) return out.result || out;
    writeStateLocked(s);
    if (out && out.event) emit(out.event);
    return out && out.result ? out.result : out;
  }, { retries: 40, backoffMs: 25, staleMs: 30000, reentrant: false });
}

function claimFresh(c) {
  if (!c) return false;
  if (!['running', 'delivered'].includes(c.status)) return false;
  const lease = Date.parse(c.leaseUntil || '');
  if (Number.isFinite(lease)) return lease > nowMs();
  return Boolean(c.heartbeatAt) && (nowMs() - Date.parse(c.heartbeatAt)) < HEARTBEAT_FRESH_MS;
}

export async function setCapability(name, { kind = null, tools = [], skills = [], live = null, sessionId = null, load = null } = {}) {
  if (!name) return { ok: false, error: { code: 'BAD_INPUT', message: 'missing name' } };
  return mutate((s) => {
    const prev = s.capabilities[name] || {};
    s.capabilities[name] = {
      name,
      kind: kind ?? prev.kind ?? null,
      tools: Array.isArray(tools) && tools.length ? tools : (prev.tools || []),
      skills: Array.isArray(skills) && skills.length ? skills : (prev.skills || []),
      live: live == null ? (prev.live ?? null) : Boolean(live),
      sessionId: sessionId ?? prev.sessionId ?? null,
      load: load == null ? (prev.load ?? null) : Number(load),
      lastSeenAt: now(),
    };
    return { event: { type: 'capability', name, live: s.capabilities[name].live, load: s.capabilities[name].load }, result: { ok: true, capability: s.capabilities[name] } };
  });
}

export async function heartbeat(name, { load = null, live = null, sessionId = null } = {}) {
  if (!name) return { ok: false, error: { code: 'BAD_INPUT', message: 'missing name' } };
  return mutate((s) => {
    const c = s.capabilities[name] || { name, tools: [], skills: [] };
    c.lastSeenAt = now();
    if (load != null) c.load = Number(load);
    if (live != null) c.live = Boolean(live);
    if (sessionId != null) c.sessionId = sessionId;
    s.capabilities[name] = c;
    return { event: { type: 'heartbeat', name, load: c.load ?? null, live: c.live ?? null }, result: { ok: true, capability: c } };
  });
}

export function listCapabilities() {
  const s = readState();
  const t = Date.now();
  const rows = Object.values(s.capabilities).map((c) => ({
    ...c,
    fresh: c.lastSeenAt ? (t - Date.parse(c.lastSeenAt)) < HEARTBEAT_FRESH_MS : false,
  }));
  return { ok: true, capabilities: rows };
}

export async function claimTask(task, { instance, sessionId = null, project = null } = {}) {
  if (!task || !instance) return { ok: false, error: { code: 'BAD_INPUT', message: 'missing task/instance' } };
  return mutate((s) => {
    const prev = s.claims[task];
    // 同一实例的不同会话是两个责任单元，一样排队；只有同实例同会话的重入才放行。
    const meSession = sessionId || null;
    const prevSession = (prev && (prev.sessionId || null)) || null;
    const sameOwner = prev && prev.instance === instance && prevSession === meSession;
    if (prev && claimFresh(prev) && !sameOwner) {
      const who = prevSession ? `${prev.instance}/${prevSession}` : prev.instance;
      return { result: { ok: false, error: { code: 'CLAIM_CONFLICT', message: `任务已被 ${who} 认领且 claim 仍有效${prev.project ? `（项目 ${prev.project}）` : ''}`, next: '排队：等对方交付、leaseUntil 过期，或由人改派' }, claim: prev } };
    }
    const epoch = crypto.randomUUID();
    const at = now();
    const claim = {
      task, project, instance, sessionId, epoch,
      status: 'running', claimedAt: at, heartbeatAt: at,
      leaseUntil: new Date(Date.now() + CLAIM_LEASE_MS).toISOString(),
      ack: null, deliveredAt: null, acceptedAt: null, artifact: null,
    };
    s.claims[task] = claim;
    return { event: { type: 'claim', task, instance, project, epoch }, result: { ok: true, claim } };
  });
}

// 节点级认领：与 claimTask 共用同一张 claims 表与同一套租约，用于占住项目节点。
// 语义差别只在调用方：认领任务=「我在做这件事」，认领项目=「这个项目归我管」。
// owner 同样判到会话级；租约 5 分钟，靠 heartbeat 续，不续即释放——「我还在这儿」这个事实本身就是心跳。
export async function claimNode(nodeId, { instance, sessionId = null, kind = 'project' } = {}) {
  if (!nodeId || !instance) return { ok: false, error: { code: 'BAD_INPUT', message: 'missing nodeId/instance' } };
  return mutate((s) => {
    const prev = s.claims[nodeId];
    const meSession = sessionId || null;
    const prevSession = (prev && (prev.sessionId || null)) || null;
    const sameOwner = prev && prev.instance === instance && prevSession === meSession;
    if (prev && claimFresh(prev) && !sameOwner) {
      const who = prevSession ? `${prev.instance}/${prevSession}` : prev.instance;
      return { result: { ok: false, error: { code: 'CLAIM_CONFLICT', message: `节点 ${nodeId} 已被 ${who} 占用（租约到 ${prev.leaseUntil || '未知'}）`, next: '排队：等对方释放或租约过期；要接管需人改派' }, claim: prev } };
    }
    const at = now();
    const claim = {
      task: nodeId, project: null, kind, instance, sessionId: meSession,
      epoch: crypto.randomUUID(), status: 'running', claimedAt: at, heartbeatAt: at,
      leaseUntil: new Date(Date.now() + CLAIM_LEASE_MS).toISOString(),
      ack: null, deliveredAt: null, acceptedAt: null, artifact: null,
    };
    s.claims[nodeId] = claim;
    return { event: { type: 'claim', task: nodeId, instance, kind, epoch: claim.epoch }, result: { ok: true, claim } };
  });
}

// 释放：只有当前 owner 能放。释放即删除认领，不做墓碑——认领不是树节点。
export async function releaseNode(nodeId, { instance, sessionId = null } = {}) {
  if (!nodeId || !instance) return { ok: false, error: { code: 'BAD_INPUT', message: 'missing nodeId/instance' } };
  return mutate((s) => {
    const c = s.claims[nodeId];
    if (!c) return { result: { ok: true, released: false, note: '本来就没被认领' } };
    const sameOwner = c.instance === instance && ((c.sessionId || null) === (sessionId || null));
    if (!sameOwner) {
      const owner = c.sessionId ? `${c.instance}/${c.sessionId}` : c.instance;
      return { result: { ok: false, error: { code: 'NOT_OWNER', message: `owner=${owner}` } } };
    }
    delete s.claims[nodeId];
    return { event: { type: 'claim_release', task: nodeId, instance, sessionId: c.sessionId || null, epoch: c.epoch }, result: { ok: true, released: true } };
  });
}

// 只读占用检查：写操作前调用，不改变状态。租约过期即视为空闲，避免“僵尸占用”挡住别人。
export function nodeGate({ nodeId, instance, sessionId = null } = {}) {
  if (!nodeId) return { ok: true };
  const c = readState().claims[nodeId];
  if (!c || !claimFresh(c)) return { ok: true };
  if (instance && c.instance === instance && ((c.sessionId || null) === (sessionId || null))) return { ok: true };
  const who = c.sessionId ? `${c.instance}/${c.sessionId}` : c.instance;
  return {
    ok: false,
    error: { code: 'NODE_BUSY', message: `节点 ${nodeId} 正由 ${who} 占用（租约到 ${c.leaseUntil || '未知'}）`, next: '排队：等对方释放或租约过期；要接管需人改派' },
    owner: { instance: c.instance, sessionId: c.sessionId || null, leaseUntil: c.leaseUntil || null },
  };
}

export async function heartbeatTask(task, { instance, sessionId = null, epoch = null } = {}) {
  return mutate((s) => {
    const c = s.claims[task];
    if (!c) return { result: { ok: false, error: { code: 'NO_CLAIM', message: '任务未认领' } } };
    // owner 判到会话级：同实例的另一个会话不能替别人保活。
    const mismatch = instance && (c.instance !== instance || (sessionId && c.sessionId && c.sessionId !== sessionId));
    if (mismatch) {
      const owner = c.sessionId ? `${c.instance}/${c.sessionId}` : c.instance;
      return { result: { ok: false, error: { code: 'NOT_OWNER', message: `owner=${owner}` } } };
    }
    if (epoch && c.epoch && epoch !== c.epoch) return { result: { ok: false, error: { code: 'STALE_EPOCH', message: `claim epoch 已过期：current=${c.epoch}`, claim: c } } };
    c.heartbeatAt = now();
    c.leaseUntil = new Date(Date.now() + CLAIM_LEASE_MS).toISOString();
    c.status = c.status === 'delivered' ? 'delivered' : 'running';
    return { event: { type: 'task_heartbeat', task, instance: c.instance, epoch: c.epoch }, result: { ok: true, claim: c } };
  });
}

// 交付：只把执行权标成 delivered，不写 accepted。
export async function deliverTask(task, { instance, epoch = null, artifact = null } = {}) {
  return mutate((s) => {
    const c = s.claims[task];
    if (!c) return { result: { ok: false, error: { code: 'NO_CLAIM', message: '任务未认领' } } };
    if (instance && c.instance !== instance) return { result: { ok: false, error: { code: 'NOT_OWNER', message: `owner=${c.instance}` } } };
    if (epoch && c.epoch && epoch !== c.epoch) return { result: { ok: false, error: { code: 'STALE_EPOCH', message: `claim epoch 已过期：current=${c.epoch}`, claim: c } } };
    c.status = 'delivered';
    c.ack = now();
    c.deliveredAt = c.ack;
    if (artifact) c.artifact = artifact;
    return { event: { type: 'deliver', task, instance: c.instance, epoch: c.epoch, artifact }, result: { ok: true, claim: c } };
  });
}

// 兼容旧调用：ackTask 旧语义是“完成”，现在只表示交付。
export async function ackTask(task, opts = {}) {
  return deliverTask(task, opts);
}

export async function acceptTask(task, { instance = null, epoch = null, by = 'human', decision = 'accept' } = {}) {
  return mutate((s) => {
    const c = s.claims[task];
    if (!c) return { result: { ok: false, error: { code: 'NO_CLAIM', message: '任务未认领' } } };
    if (instance && c.instance !== instance) return { result: { ok: false, error: { code: 'NOT_OWNER', message: `owner=${c.instance}` } } };
    if (epoch && c.epoch && epoch !== c.epoch) return { result: { ok: false, error: { code: 'STALE_EPOCH', message: `claim epoch 已过期：current=${c.epoch}`, claim: c } } };
    const act = String(decision || 'accept').toLowerCase();
    if (!['accept', 'reject'].includes(act)) return { result: { ok: false, error: { code: 'BAD_INPUT', message: 'decision 只能是 accept|reject' } } };
    if (c.status !== 'delivered' && act === 'accept') {
      return { result: { ok: false, error: { code: 'NOT_DELIVERED', message: '任务还没交付，不能验收', next: '先由 owner 调用 link_task_ack 交付' } } };
    }
    if (act === 'accept' && !String(by || '').startsWith('human:') && instance && instance === c.instance) {
      return { result: { ok: false, error: { code: 'SELF_ACCEPT_FORBIDDEN', message: 'owner 不能自己验收自己的任务', next: '由协调者或人侧 actor 验收' } } };
    }
    c.status = act === 'accept' ? 'accepted' : 'rejected';
    c.acceptedAt = now();
    c.acceptedBy = String(by || 'human');
    return { event: { type: act === 'accept' ? 'accept' : 'reject', task, instance: c.instance, epoch: c.epoch, by: c.acceptedBy }, result: { ok: true, claim: c } };
  });
}

export function coordStatus() {
  const s = readState();
  const claims = Object.values(s.claims);
  // 按项目看“现在谁在管”：只列租约仍有效的认领；过期的不算占用，避免误判。
  const owned = claims.filter(claimFresh).map((c) => ({
    project: c.project || null, task: c.task, instance: c.instance, sessionId: c.sessionId || null,
    status: c.status, leaseUntil: c.leaseUntil || null,
  }));
  return { ok: true, capabilities: Object.values(s.capabilities), claims, owned, updatedAt: s.updatedAt };
}

// 路由建议：只给“谁最合适”，不替 Agent 决策；live + 能力匹配 + 负载低优先。
export function suggestOwner({ capability = null, prefer = null, exclude = [] } = {}) {
  const s = readState();
  const t = Date.now();
  const rows = Object.values(s.capabilities)
    .filter((c) => !exclude.includes(c.name))
    .map((c) => ({ ...c, fresh: c.lastSeenAt ? (t - Date.parse(c.lastSeenAt)) < HEARTBEAT_FRESH_MS : false }));
  const hasCap = (c) => !capability || (c.tools || []).includes(capability) || (c.skills || []).includes(capability);
  const live = rows.filter((c) => c.live && c.fresh && hasCap(c));
  const pool = live.length ? live : rows.filter(hasCap);
  pool.sort((a, b) => (a.load ?? 99) - (b.load ?? 99));
  const pick = (prefer && pool.find((c) => c.name === prefer)) || pool[0] || null;
  return { ok: true, owner: pick ? pick.name : null, candidates: pool.map((c) => c.name), live: live.map((c) => c.name) };
}

// 游标契约：since/nextSince = 已消费的物理行数（提交边界是换行，未以 \n 结尾的尾段不解析也不推进；事件 id 即服务器行号）。
export const MAX_EVENT_LIMIT = 1000;
const BAD_FRAME_REPORT_MAX = 20;

export function readEvents(since = 0, limit = 200) {
  const evPath = eventsPath();
  const from = Number.isFinite(Number(since)) ? Math.max(0, Math.floor(Number(since))) : 0;
  const want = Number.isFinite(Number(limit)) ? Math.min(MAX_EVENT_LIMIT, Math.max(0, Math.floor(Number(limit)))) : 0;
  let raw;
  try {
    raw = fs.readFileSync(evPath, 'utf8');
  } catch (e) {
    const missing = e && e.code === 'ENOENT';
    // 读不动时不动游标：丢一帧比把订阅方踢回 0 重放好。
    if (missing) return { ok: true, path: evPath, events: [], nextSince: from, hasMore: false, totalLines: 0, pendingTailBytes: 0, badFrames: 0, badLineIds: [], emptyFrames: 0, staleCursor: false, limit: want };
    return { ok: true, path: evPath, events: [], nextSince: from, hasMore: false, totalLines: null, pendingTailBytes: null, badFrames: 0, badLineIds: [], emptyFrames: 0, staleCursor: false, limit: want, readError: String((e && e.code) || e) };
  }
  const lines = String(raw).split('\n');
  // 换行后那截（未写完的残段或 split 产生的空串）都还没提交，一律摘掉。
  const tail = raw !== '' && !raw.endsWith('\n') ? lines[lines.length - 1] : '';
  lines.pop();
  const staleCursor = from > lines.length;
  const start = staleCursor ? 0 : from;
  const out = [];
  const badLineIds = [];
  let badFrames = 0;
  let emptyFrames = 0;
  let consumed = start;
  if (want > 0) {
    for (let i = start; i < lines.length; i += 1) {
      let evt = null;
      try {
        const j = JSON.parse(lines[i]);
        if (j && typeof j === 'object') evt = j;
      } catch { /* 坏行：计入诊断后跳过 */ }
      consumed = i + 1; // 已提交行无论好坏都推进，避免卡在同一个坏帧上
      if (!evt) {
        if (lines[i].trim() === '') { emptyFrames += 1; continue; } // 空行只是分隔，占位但不算损坏
        badFrames += 1;
        if (badLineIds.length < BAD_FRAME_REPORT_MAX) badLineIds.push(i + 1);
        continue;
      }
      out.push({ ...evt, id: i + 1 });
      if (out.length >= want) break;
    }
  }
  return {
    ok: true,
    path: evPath,
    events: out,
    nextSince: consumed,
    hasMore: consumed < lines.length,
    totalLines: lines.length,
    pendingTailBytes: Buffer.byteLength(tail, 'utf8'),
    badFrames,
    badLineIds,
    emptyFrames,
    staleCursor,
    limit: want,
  };
}