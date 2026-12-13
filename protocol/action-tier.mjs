// action-tier.mjs —— 行动分级 + 人工授权 + append-only 哈希链审计（零依赖）。
//
// 分级（用户已定「强制版」，不是 warn-only）：
//   L0 只读           放行
//   L1 本机写         放行
//   L2 操作/连接      放行（故意把 service start/stop/restart 放 L2：否则「修面板要先过面板授权」会死锁）
//   L3 打断           必须人工授权（link_interrupt）
//   L4 安装/卸载      必须人工授权（deploy install/uninstall）
//   L5 预留           未分级动词一律按 L5 处理（fail-closed，同样要授权）
//
// 授权协议（approvalId 状态在 hub，不传 token）：
//   1. L≥3 无 approvalId → 建 pending 记录 + 审计 pending → 返回 NEEDS_APPROVAL；
//   2. 人到面板 GET /api/approvals / POST /api/approve 批准或拒绝；
//   3. Agent 带 approvalId 重试 → 校验 存在/approved/未过期/未用过/argsHash 一致 → 标 used → 执行 → 审计 executed。
//
// 审计：TREE_HOME/audit.jsonl，每行 {seq,prevHash,hash,tier,verb,who,argsHash,decision,approvalId?,at,result?}，
// hash = sha256(prevHash + 本行规范串)。只追加；写入与树提交共用 TREE_HOME/.lock。
//
// 诚实边界：这道闸防的是误操作、无授权高危、事后留痕；不防恶意 Agent 直接脚本化调 /api/approve
// （协作模型，不是安全沙箱；真隔离要 harness/独立账号）。raw shell 不在覆盖范围内。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withTreeWriteLock } from '#core/tree-lock.mjs';
import { homeDir } from '#core/registry.mjs';
import { effectByApproval, enqueueApprovedEffect, appendEffectCompletion } from '#ops/effects.mjs';

// ---------------------------------------------------------------- 分级表

export const TIERS = Object.freeze([
  { tier: 0, key: 'read', label: 'L0 只读', approval: false, examples: 'link_health/link_peers/link_inbox；面板 GET；deploy status/access；service status；verify.mjs' },
  { tier: 1, key: 'local-write', label: 'L1 本机写', approval: false, examples: 'link_register；link_task_add/update；link_project_create；link_iteration_add；POST /api/task；tree 重建' },
  { tier: 2, key: 'operate', label: 'L2 操作/连接', approval: false, examples: 'link_send；POST /api/send；client /api/connect、/api/tunnel、/api/restart（用户点「重启」= 人工确认）；service start/stop/restart；router native send' },
  { tier: 3, key: 'interrupt', label: 'L3 打断（需授权）', approval: true, examples: 'link_interrupt（打断别的实例/会话）' },
  { tier: 4, key: 'deploy', label: 'L4 装/卸（需授权）', approval: true, examples: 'deploy install / uninstall' },
  { tier: 5, key: 'reserved', label: 'L5 预留/未分级（需授权）', approval: true, examples: '当前无暴露动作；未知动词自动落这一档（fail-closed）' },
]);

const TIER_BY_NUM = new Map(TIERS.map((t) => [t.tier, t]));

// 批准后怎么落地：auto=runner 直接执行；resume=叫回请求方带 approvalId 重试；
// notify=只通知；manual=只给人看。link_ack 仍是 L1，不因这个模式改变分级。
const SAFE_EFFECT_VERBS = new Set(['link_ack', 'link_task_add', 'link_task_update', 'link_task_ack', 'link_task_accept', 'link_send', 'link_interrupt']);
const ONE_SHOT_ACTORS = new Set(['link-cli', 'deploy-cli', 'anonymous', 'link']);
export function effectModeFor({ verb = '', who = '', args = {} } = {}) {
  const explicit = args && typeof args === 'object' ? String(args.effectMode || args.mode || '').toLowerCase() : '';
  if (['auto', 'resume', 'notify', 'manual'].includes(explicit)) return explicit;
  if (/^deploy\./.test(String(verb))) return 'manual';
  if (!SAFE_EFFECT_VERBS.has(String(verb))) return 'notify';
  return ONE_SHOT_ACTORS.has(String(who || '').toLowerCase()) ? 'auto' : 'resume';
}

export function tierInfo(tier) {
  return TIER_BY_NUM.get(Number(tier)) || TIER_BY_NUM.get(5);
}

export function isApprovalTier(tier) {
  return Number(tier) >= 3;
}

// 动词 → 档位。键是收口点里实际用的名字（MCP 工具名 / panel.* / client.* / service.* / deploy.* …）。
// 注意：POST /api/task、POST /api/send 是旧接口，同样纳管——它们不是旁路。
export const VERB_TIERS = Object.freeze({
  // L0 只读
  link_health: 0,
  link_onboard: 0,
  link_peers: 0,
  link_list: 0,
  link_inbox: 0,
  link_activity_list: 0,
  link_wait: 0,
  link_project_list: 0,
  link_task_list: 0,
  link_capability_list: 0,
  link_coord_status: 0,
  link_coord_events: 0,
  link_suggest_owner: 0,
  link_bootstrap: 0,
  link_discover: 0,
  link_ownership_plan: 0,
  link_file_query: 0,
  link_self_check: 0,
  link_closeout_list: 0,
  'panel.get': 0,
  'service.status': 0,
  'deploy.status': 0,
  'deploy.access': 0,
  'tree.show': 0,
  'tree.quarantine_plan': 0,
  'verify.run': 0,
  'link.health': 0,
  'link.list': 0,
  'link.status': 0,
  'link.sessions': 0,
  // L1 本机写
  link_register: 1,
  link_capability_set: 1,
  link_heartbeat: 1,
  link_task_claim: 1,
  link_project_claim: 1,
  link_task_heartbeat: 1,
  link_task_ack: 1,
  link_task_accept: 1,
  link_closeout: 1,
  link_ack: 1,
  link_task_add: 1,
  link_task_update: 1,
  link_milestone_set: 1,
  link_milestone_list: 0,
  link_project_create: 1,
  link_iteration_add: 1,
  link_file_begin: 1,
  link_file_record: 1,
  link_file_end: 1,
  link_baseline_run: 1,
  'panel.task': 1,
  'panel.node_bind': 1,
  'panel.activity_post': 1,
  link_activity_post: 1,
  'client.declare': 1,   // 客户端把配置里已知的接入意图声明进 registry（只写声明，不覆盖自注册）
  'tree.build': 1,
  'link.report': 1,
  'link.init': 1,
  'panel.action': 0,
  // L2 操作/连接
  link_send: 2,
  'panel.send': 2,
  'client.send': 2,      // 客户端聚合页「按实例投递」：L2 审计；真正投递还会面板侧再过一次 panel.send
  'client.connect': 2,
  'client.tunnel': 2,
  'client.restart': 2,   // 客户端页面「重启实例」：只按实例名，杀精确映像后 explorer 拉起；用户点击本身即人工确认
  'service.start': 2,
  'service.stop': 2,
  'service.restart': 2,
  'router.native_send': 2,
  'link.panel': 2,
  // L3 需授权
  link_interrupt: 3,
  // L4 需授权
  'deploy.install': 4,
  'deploy.uninstall': 4,
  // L5 预留/高危物理操作（未列出的动词自动落 5）
  'tree.quarantine_apply': 5,
  'tree.quarantine_restore': 5,
  link_ownership_apply: 5,
});

// ── 级联风险：能驱动别的 Agent 去做高危动作的"指令型消息"要提档 ──
// 发消息本身是 L2；但正文明确要求对方执行高危动作（卸载/删除/推送/重启/安装/提权…）时，
// 它会在对方那边引发 L3/L4 效应。这类"高危指令"提档到 L3（要人工授权），并在审批里带 origin 溯源。
const SEND_VERBS = Object.freeze(['link_send', 'panel.send']);
const HIGH_RISK_RE = /(卸载|uninstall|删除|删掉|\brm\b|格式化|\bformat\b|推送|\bpush\b|重启|\brestart\b|安装|\binstall\b|提权|\bsudo\b|改配置|drop\s+table|truncate|清空|覆盖|remove\b|erase\b)/i;
const MACHINE_HEADER_RE = /\[(TASK|WAKE|REVIEW|ACCEPT|DELIVER|COORD)\]/i;

/** 判定一条发消息是否属于"指令 / 高危指令"。非发送类动词返回 null。永不抛。 */
export function detectCascade(verb, args = {}) {
  const v = String(verb == null ? '' : verb).trim();
  if (!SEND_VERBS.includes(v)) return null;
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const text = String(a.text != null ? a.text : (a.body != null ? a.body : ''));
  const intent = String(a.intent == null ? '' : a.intent).trim().toLowerCase();
  const directiveSignal = intent === 'directive' || MACHINE_HEADER_RE.test(text);
  const m = HIGH_RISK_RE.exec(text);
  if (!directiveSignal && !m) return null;
  // 只有"明确指令信号（intent=directive / 机器头）"或"祈使词紧邻高危动作词"才提档；
  // 普通聊天里出现 push/remove 这类词不误伤（如 'event push'）。
  if (m) {
    const before = text.slice(Math.max(0, m.index - 12), m.index);
    const imperative = /(请|帮我|帮忙|麻烦|去|执行|立即|立刻|马上|现在|给我|把)/.test(before);
    const atStart = before.trim() === '';
    if (directiveSignal || imperative || atStart) return { directive: true, cascadeRisk: 'high', riskReason: m[1] || m[0] };
  }
  return { directive: true, cascadeRisk: 'low', riskReason: null };
}

/**
 * 判定一个动作的档位。永不抛：未知/空动词按 L5（预留）处理，并标 unclassified:true。
 * 发送类动词若被判为"高危指令"，在基础档位上提到 L3（需授权）。
 * @returns {{verb:string,tier:number,label:string,requiresApproval:boolean,unclassified:boolean,cascade:object|null,cascadeElevated:boolean}}
 */
export function classify(verb, args = {}) {
  const v = String(verb == null ? '' : verb).trim();
  const known = Object.prototype.hasOwnProperty.call(VERB_TIERS, v);
  let tier = known ? VERB_TIERS[v] : 5;
  const cascade = detectCascade(v, args);
  let cascadeElevated = false;
  if (cascade && cascade.cascadeRisk === 'high' && tier < 3) { tier = 3; cascadeElevated = true; }
  const info = tierInfo(tier);
  return {
    verb: v,
    tier,
    label: info.label,
    requiresApproval: isApprovalTier(tier),
    unclassified: !known,
    argsType: args && typeof args === 'object' ? 'object' : typeof args,
    cascade,
    cascadeElevated,
  };
}

// ---------------------------------------------------------------- 路径 / 基础工具

// 与 tree.mjs 的 treeHome() 同一判据（不 import tree.mjs，避免把整棵树模块拖进 service/deploy）。
export function treeHome() {
  return path.resolve(process.env.AGENT_LINK_TREE_HOME || path.join(homeDir(), 'project-tree'));
}

export const AUDIT_FILE = 'audit.jsonl';
export const APPROVALS_FILE = 'approvals.json';
export const GENESIS_HASH = '0'.repeat(64);
export const APPROVAL_TTL_MS_DEFAULT = 10 * 60 * 1000;
export const POLICY_VERSION = '2026-11-16.1';

export function auditPath(home = treeHome()) { return path.join(home, AUDIT_FILE); }
export function approvalsPath(home = treeHome()) { return path.join(home, APPROVALS_FILE); }

export function approvalTtlMs() {
  const n = Number(process.env.AGENT_LINK_APPROVAL_TTL_MS);
  return Number.isFinite(n) && n > 0 ? n : APPROVAL_TTL_MS_DEFAULT;
}

function nowIso() { return new Date().toISOString(); }
function sha256(text) { return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex'); }
function cell(s) { return String(s == null ? '' : s); }
function clip(s, n) {
  const t = cell(s).replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

function fail(code, message, next) {
  return { ok: false, error: { code, message, next: next || null } };
}

function lockFailure(r, code) {
  const e = (r && r.error) || {};
  return fail(code, `${e.message || 'TREE_HOME 锁不可用'}`, e.next || '检查 TREE_HOME 是否可写、是否有别的进程长期持锁');
}

// 进程内串行：tree-lock 的 withTreeWriteLock 对同进程并发调用是可重入的（会一起进临界区），
// 所以审批/审计这类同一文件的多次写必须先在本模块里排成一条链。
let storeQueue = Promise.resolve();
function serial(fn) {
  const run = storeQueue.then(fn, fn);
  storeQueue = run.then(() => undefined, () => undefined);
  return run;
}

async function withStore(fn, home = treeHome()) {
  const r = await serial(() => withTreeWriteLock(home, () => fn(home)));
  if (r && r.ok === false && r.error && (r.error.code === 'TREE_LOCKED' || r.error.code === 'TREE_LOCK_FAILED')) {
    return lockFailure(r, 'APPROVAL_STORE_LOCKED');
  }
  return r;
}

async function appendAuditSerial(fields, opts = {}) {
  const home = opts.home || treeHome();
  // 抢锁本身会 mkdir TREE_HOME；create:false 的只读审计必须先确认目录已存在。
  if (opts.create === false && !fs.existsSync(home)) {
    return fail('AUDIT_NOT_INITIALIZED', `TREE_HOME 还没建立，L0 只读动作不落审计：${home}`, '先有一次写/启停/授权动作，TREE_HOME 建立后只读也会入链');
  }
  const r = await serial(() => withTreeWriteLock(home, () => appendAuditLocked(fields, home, opts)));
  if (r && r.ok === false && r.error && (r.error.code === 'TREE_LOCKED' || r.error.code === 'TREE_LOCK_FAILED')) {
    return lockFailure(r, 'AUDIT_UNAVAILABLE');
  }
  return r;
}

// ---------------------------------------------------------------- 参数哈希 / 摘要

/** 键名递归排序的规范 JSON：同一组实参任何时候得到同一串。 */
export function canonicalJson(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'string') return JSON.stringify(value);
  if (t === 'undefined') return 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (t === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(String(value));
}

/** 把审批凭证字段剔掉再算 hash：重试时带 approvalId 不能改变 argsHash。 */
export function stripApprovalArgs(args = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === 'approvalId' || k === 'approval_id' || k === 'approval') continue;
    out[k] = v;
  }
  return out;
}

export function hashArgs(args = {}) {
  try {
    return sha256(canonicalJson(stripApprovalArgs(args)));
  } catch {
    return sha256(String(args));
  }
}

/** 面板「参数摘要」用：只取关键字段，绝不把整段正文塞进列表。 */
export function summarizeArgs(args = {}, max = 180) {
  const a = args && typeof args === 'object' ? args : {};
  const parts = [];
  const keys = ['action', 'name', 'project', 'title', 'to', 'instance', 'session', 'status', 'task', 'taskId', 'text', 'decision', 'home'];
  for (const k of keys) {
    const v = a[k];
    if (v == null || v === '') continue;
    parts.push(`${k}=${clip(v, 60)}`);
    if (parts.join(' · ').length >= max) break;
  }
  if (!parts.length) {
    const ks = Object.keys(a);
    parts.push(ks.length ? `字段 ${ks.slice(0, 8).join(',')}` : '(无参数)');
  }
  return clip(parts.join(' · '), max);
}

function resultBrief(r) {
  if (r == null) return { ok: true };
  if (typeof r !== 'object') return { ok: Boolean(r), value: clip(r, 80) };
  const o = { ok: r.ok !== false };
  if (r.error && r.error.code) o.code = clip(r.error.code, 60);
  if (r.action) o.action = clip(r.action, 40);
  const node = r.task || r.project || r.iteration;
  if (node && typeof node === 'object' && node.id) o.nodeId = clip(node.id, 160);
  if (r.path) o.path = clip(r.path, 200);
  return o;
}

// ---------------------------------------------------------------- 审计哈希链

function auditBody(rec) {
  const o = {
    seq: rec.seq,
    prevHash: rec.prevHash,
    tier: rec.tier,
    verb: rec.verb,
    who: rec.who,
    argsHash: rec.argsHash,
    decision: rec.decision,
  };
  if (rec.approvalId) o.approvalId = rec.approvalId;
  o.at = rec.at;
  if (Object.prototype.hasOwnProperty.call(rec, 'result')) o.result = rec.result;
  return JSON.stringify(o);
}

function auditHash(rec) {
  return sha256(`${rec.prevHash}${auditBody(rec)}`);
}

const AUDIT_KEYS = new Set(['seq', 'prevHash', 'hash', 'tier', 'verb', 'who', 'argsHash', 'decision', 'approvalId', 'at', 'result']);
const AUDIT_DECISIONS = new Set(['pending', 'approved', 'rejected', 'allow', 'executed', 'error']);

function readRaw(file) {
  try {
    return { ok: true, raw: fs.readFileSync(file, 'utf8'), exists: true };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, raw: '', exists: false };
    return fail('AUDIT_UNREADABLE', `审计文件读不出来：${String((e && e.message) || e).slice(0, 200)}`, `检查 ${file} 的读取权限`);
  }
}

/**
 * 校验整条链。返回 {ok,path,lines,lastSeq,lastHash,broken?}；被篡改/断链/字段非法都在 broken 里给行号与原因。
 * 只读，不抢锁（校验时可能有人在追加，末行可能正在写——那会以 broken 如实报，不猜）。
 */
export function verifyAuditChain({ home = treeHome() } = {}) {
  const p = auditPath(home);
  const raw = readRaw(p);
  if (!raw.ok) return { ...raw, path: p, lines: 0, lastSeq: 0, lastHash: GENESIS_HASH, broken: null };
  const lines = raw.raw.split(/\r?\n/).filter((s) => s.trim());
  let prevHash = GENESIS_HASH;
  let lastSeq = 0;
  for (let i = 0; i < lines.length; i += 1) {
    let rec;
    try { rec = JSON.parse(lines[i]); } catch {
      return { ok: false, path: p, lines: lines.length, lastSeq, lastHash: prevHash, broken: { line: i + 1, reason: 'bad-json' } };
    }
    const unknown = Object.keys(rec).filter((k) => !AUDIT_KEYS.has(k));
    if (unknown.length) return { ok: false, path: p, lines: lines.length, lastSeq, lastHash: prevHash, broken: { line: i + 1, reason: 'unknown-field', field: unknown[0] } };
    if (!Number.isInteger(rec.seq) || rec.seq !== lastSeq + 1) {
      return { ok: false, path: p, lines: lines.length, lastSeq, lastHash: prevHash, broken: { line: i + 1, reason: 'bad-seq', seq: rec.seq, expected: lastSeq + 1 } };
    }
    if (rec.prevHash !== prevHash) {
      return { ok: false, path: p, lines: lines.length, lastSeq, lastHash: prevHash, broken: { line: i + 1, reason: 'prev-hash-mismatch', seq: rec.seq } };
    }
    if (!AUDIT_DECISIONS.has(rec.decision)) {
      return { ok: false, path: p, lines: lines.length, lastSeq, lastHash: prevHash, broken: { line: i + 1, reason: 'bad-decision', decision: rec.decision } };
    }
    const expect = auditHash(rec);
    if (rec.hash !== expect) {
      return { ok: false, path: p, lines: lines.length, lastSeq, lastHash: prevHash, broken: { line: i + 1, reason: 'hash-mismatch', seq: rec.seq } };
    }
    prevHash = rec.hash;
    lastSeq = rec.seq;
  }
  return { ok: true, path: p, exists: raw.exists, lines: lines.length, lastSeq, lastHash: prevHash, broken: null };
}

/** 只取最后 n 条已解析记录（面板展示用，不校验整链）。 */
export function auditTail(n = 10, { home = treeHome() } = {}) {
  const p = auditPath(home);
  const raw = readRaw(p);
  if (!raw.ok) return { ok: false, path: p, pathError: raw.error, records: [] };
  const lines = raw.raw.split(/\r?\n/).filter((s) => s.trim());
  const take = Math.max(1, Math.min(Number(n) || 10, 200));
  const records = [];
  for (const line of lines.slice(-take)) {
    try {
      const rec = JSON.parse(line);
      records.push({
        seq: rec.seq, tier: rec.tier, verb: rec.verb, who: rec.who,
        decision: rec.decision, approvalId: rec.approvalId || null, at: rec.at, result: rec.result ?? null,
      });
    } catch { records.push({ bad: true, raw: clip(line, 120) }); }
  }
  return { ok: true, path: p, exists: raw.exists, total: lines.length, records };
}

function appendAuditLocked(fields, home, { create = true } = {}) {
  const p = auditPath(home);
  // 只读动作不能因为审计而凭空造出 TREE_HOME（既有契约：GET /api/tree 在树没建时不写盘）。
  // TREE_HOME 尚未建立时 L0 审计标 skipped，响应里如实报；首次 L1/L2/授权动作会把它建起来。
  if (!create && !fs.existsSync(home)) {
    return fail('AUDIT_NOT_INITIALIZED', `TREE_HOME 还没建立，L0 只读动作不落审计：${home}`, '先有一次写/启停/授权动作，TREE_HOME 建立后只读也会入链');
  }
  const raw = readRaw(p);
  if (!raw.ok) return raw;
  const lines = raw.raw.split(/\r?\n/).filter((s) => s.trim());
  let prevHash = GENESIS_HASH;
  let seq = 1;
  if (lines.length) {
    let last;
    try { last = JSON.parse(lines[lines.length - 1]); } catch {
      return fail('AUDIT_CHAIN_BROKEN', `audit.jsonl 末行不是 JSON（第 ${lines.length} 行）`, '人工核对后再追加；链坏时 L≥3 一律拒绝');
    }
    if (last.hash !== auditHash(last)) {
      return fail('AUDIT_CHAIN_BROKEN', `audit.jsonl 末行哈希对不上（第 ${lines.length} 行）`, '审计链疑似被改；人工核对后再追加；链坏时 L≥3 一律拒绝');
    }
    prevHash = last.hash;
    seq = Number(last.seq) + 1;
  }
  const rec = {
    seq,
    prevHash,
    hash: '',
    tier: Number(fields.tier) || 0,
    verb: cell(fields.verb).slice(0, 120),
    who: clip(fields.who || 'anonymous', 80),
    argsHash: cell(fields.argsHash).slice(0, 64),
    decision: cell(fields.decision),
    ...(fields.approvalId ? { approvalId: cell(fields.approvalId).slice(0, 120) } : {}),
    at: cell(fields.at) || nowIso(),
    ...(Object.prototype.hasOwnProperty.call(fields, 'result') ? { result: fields.result } : {}),
  };
  if (!AUDIT_DECISIONS.has(rec.decision)) {
    return fail('AUDIT_BAD_DECISION', `非法审计 decision：${rec.decision}`, `只允许 ${[...AUDIT_DECISIONS].join('|')}`);
  }
  rec.hash = auditHash(rec);
  try {
    fs.mkdirSync(home, { recursive: true });
    fs.appendFileSync(p, `${JSON.stringify(rec)}\n`, 'utf8');
    return { ok: true, path: p, seq: rec.seq, hash: rec.hash, at: rec.at };
  } catch (e) {
    return fail('AUDIT_UNWRITABLE', `审计写不进去：${String((e && e.message) || e).slice(0, 200)}`, `检查 ${home} 是否可写`);
  }
}

/** 追加一条审计（append-only + 哈希链；与 tree 提交共用 TREE_HOME/.lock）。create:false = 不新建 TREE_HOME。 */
export async function appendAudit(fields, { create = true, home = treeHome() } = {}) {
  const r = await appendAuditSerial(fields, { create, home });
  if (r && r.ok === false && r.error && r.error.code === 'TREE_LOCK_FAILED') return lockFailure(r, 'AUDIT_UNAVAILABLE');
  return r;
}

// ---------------------------------------------------------------- 审批存储

function readStoreLocked(home) {
  const p = approvalsPath(home);
  let raw;
  try { raw = fs.readFileSync(p, 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, path: p, exists: false, data: { version: 1, approvals: {} } };
    return fail('APPROVAL_STORE_UNREADABLE', `审批存储读不出来：${String((e && e.message) || e).slice(0, 200)}`, `检查 ${p} 的读取权限`);
  }
  if (!raw.trim()) return { ok: true, path: p, exists: true, data: { version: 1, approvals: {} } };
  let j;
  try { j = JSON.parse(raw); } catch {
    return fail('APPROVAL_STORE_CORRUPT', `审批存储不是 JSON：${p}`, '人工修好或删除该文件（删除=丢弃所有待批准记录）');
  }
  if (!j || typeof j !== 'object') return fail('APPROVAL_STORE_CORRUPT', '审批存储结构不对', '应为 {version,approvals:{}}');
  if (!j.approvals || typeof j.approvals !== 'object' || Array.isArray(j.approvals)) j.approvals = {};
  return { ok: true, path: p, exists: true, data: j };
}

function writeStoreLocked(home, data) {
  const p = approvalsPath(home);
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, updatedAt: nowIso(), approvals: data.approvals || {} }, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, p);
    return { ok: true, path: p };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 清不掉就算了 */ }
    return fail('APPROVAL_STORE_UNWRITABLE', `审批存储写不进去：${String((e && e.message) || e).slice(0, 200)}`, `检查 ${home} 是否可写；审批存储不可写时 L≥3 一律拒绝`);
  }
}

function publicApproval(a) {
  const expMs = Date.parse(a.exp);
  const expired = Number.isFinite(expMs) ? Date.now() > expMs : true;
  return {
    approvalId: a.approvalId,
    verb: a.verb,
    tier: a.tier,
    tierLabel: tierInfo(a.tier).label,
    argsHash: a.argsHash,
    args: a.args || {},
    summary: a.summary || '',
    who: a.who,
    target: a.target || null,
    replyTo: a.replyTo || null,
    at: a.at,
    exp: a.exp,
    status: a.status,
    expired,
    note: a.note || null,
    origin: a.origin || null,
    directive: a.directive == null ? null : Boolean(a.directive),
    cascadeRisk: a.cascadeRisk || null,
    riskReason: a.riskReason || null,
    approvedBy: a.approvedBy || null,
    approvedAt: a.approvedAt || null,
    rejectedBy: a.rejectedBy || null,
    rejectedAt: a.rejectedAt || null,
    usedAt: a.usedAt || null,
    expiredAt: a.expiredAt || null,
    supersededAt: a.supersededAt || null,
    dedupeKey: a.dedupeKey || null,
    policyVersion: a.policyVersion || null,
    mode: a.mode || a.effectMode || null,
    requester: a.requester || a.who || null,
    waitingSince: a.waitingSince || a.at || null,
    scope: a.scope || null,
  };
}

function listAllLocked(home) {
  const st = readStoreLocked(home);
  if (!st.ok) return st;
  let changed = false;
  const now = Date.now();
  for (const rec of Object.values(st.data.approvals)) {
    if (rec.status === 'pending' && Date.parse(rec.exp) <= now) {
      rec.status = 'expired';
      rec.expiredAt = nowIso();
      changed = true;
    }
    // Policy migrations can make an old pending record irrelevant. Retire it
    // visibly instead of leaving a forever-pending queue item.
    const tierNow = VERB_TIERS[rec.verb];
    if (rec.status === 'pending' && tierNow != null && tierNow < 3 && rec.cascadeRisk !== 'high') {
      rec.status = 'superseded';
      rec.supersededAt = nowIso();
      changed = true;
    }
  }
  if (changed) {
    const w = writeStoreLocked(home, st.data);
    if (!w.ok) return w;
  }
  const approvals = Object.values(st.data.approvals).map(publicApproval);
  approvals.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  return { ok: true, path: st.path, exists: st.exists, approvals };
}

/** 只读列出审批（默认 excludeExpired 只影响 pending 视图）。 */
export async function listApprovals({ pendingOnly = false, home = treeHome() } = {}) {
  const r = await serial(() => listAllLocked(home));
  if (!r.ok) return r;
  const pending = r.approvals.filter((a) => a.status === 'pending' && !a.expired);
  return { ok: true, path: r.path, exists: r.exists, ttlMs: approvalTtlMs(), pending, approvals: pendingOnly ? pending : r.approvals };
}

/** 面板 /api/index 用的轻量入口：只返回 pending（已过期的不算）。 */
export async function pendingApprovals({ home = treeHome() } = {}) {
  const r = await listApprovals({ pendingOnly: true, home });
  return r.ok ? r.pending : [];
}

function newApprovalId() {
  return `apv_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * 批准 / 拒绝。decision ∈ {approve,reject}。审计一条 approved/rejected。
 * 过期或已经决定过的记录不再接受决定。
 */
export async function decideApproval({ approvalId, decision = 'approve', by = 'panel', home = treeHome(), effectHome = null } = {}) {
  const id = cell(approvalId).trim();
  const act = cell(decision).trim().toLowerCase();
  if (!id) return fail('BAD_INPUT', 'missing approvalId', 'GET /api/approvals 看待批准列表');
  if (act !== 'approve' && act !== 'reject') return fail('BAD_INPUT', `decision 只能是 approve|reject（收到 ${decision}）`, 'POST /api/approve {"approvalId":"…","decision":"approve"}');
  const r = await withStore((home) => {
    const st = readStoreLocked(home);
    if (!st.ok) return st;
    const rec = st.data.approvals[id];
    if (!rec) {
      // 审批决定本身也留痕：拿一个不存在的 id 来批/拒，照样记 error（否则这块是审计盲区）。
      const a = appendAuditLocked({
        tier: 3, verb: 'panel.approve', who: by, argsHash: hashArgs({ approvalId: id }),
        decision: 'error', approvalId: id, result: { ok: false, code: 'APPROVAL_UNKNOWN' },
      }, home);
      return { ...fail('APPROVAL_UNKNOWN', `没有这个 approvalId：${id}`, 'GET /api/approvals 看待批准列表'), audit: a.ok ? a : null };
    }
    const expMs = Date.parse(rec.exp);
    if (Number.isFinite(expMs) && Date.now() > expMs && rec.status === 'pending') {
      rec.status = 'expired';
      const w = writeStoreLocked(home, st.data);
      if (!w.ok) return w;
      const a = appendAuditLocked({ tier: rec.tier, verb: rec.verb, who: by, argsHash: rec.argsHash, decision: 'error', approvalId: id, result: { ok: false, code: 'APPROVAL_EXPIRED' } }, home);
      return { ...fail('APPROVAL_EXPIRED', `approvalId 已过期：${id}`, '重新发起动作，拿新的 approvalId 再批准'), audit: a.ok ? a : null };
    }
    if (rec.status !== 'pending') {
      if (act === 'approve' && rec.status === 'approved') return { ok: true, unchanged: true, approval: publicApproval(rec) };
      if (act === 'reject' && rec.status === 'rejected') return { ok: true, unchanged: true, approval: publicApproval(rec) };
      const code = rec.status === 'used' ? 'APPROVAL_USED' : rec.status === 'rejected' ? 'APPROVAL_DENIED' : 'APPROVAL_ALREADY_DECIDED';
      const a = appendAuditLocked({
        tier: rec.tier, verb: rec.verb, who: by, argsHash: rec.argsHash,
        decision: 'error', approvalId: id, result: { ok: false, code },
      }, home);
      return { ...fail(code, `approvalId 当前状态是 ${rec.status}，不能再决定`, '重新发起动作，拿新的 approvalId'), audit: a.ok ? a : null };
    }
    const at = nowIso();
    if (act === 'approve') {
      rec.status = 'approved';
      rec.approvedBy = clip(by, 80);
      rec.approvedAt = at;
    } else {
      rec.status = 'rejected';
      rec.rejectedBy = clip(by, 80);
      rec.rejectedAt = at;
    }
    const w = writeStoreLocked(home, st.data);
    if (!w.ok) return w;
    const a = appendAuditLocked({
      tier: rec.tier, verb: rec.verb, who: by, argsHash: rec.argsHash,
      decision: act === 'approve' ? 'approved' : 'rejected', approvalId: id,
      result: { ok: act === 'approve' },
    }, home);
    if (!a.ok) return { ...fail('AUDIT_FAILED', `决定已写入，但审计失败：${a.error.message}`, a.error.next), approval: publicApproval(rec) };
    return { ok: true, approval: publicApproval(rec), audit: a };
  }, home);
  if (r && r.ok && r.approval && r.approval.status === 'approved') {
    try { r.effect = await enqueueApprovedEffect(r.approval, { home: effectHome }); }
    catch (e) { r.effect = { ok: false, error: { code: 'EFFECT_ENQUEUE_FAILED', message: String((e && e.message) || e).slice(0, 200) } }; }
  }
  return r;
}

function approvalArgs(args = {}) {
  const a = stripApprovalArgs(args);
  if (a && typeof a.text === 'string') a.text = clip(a.text, 1000);
  return a;
}

function createPendingLocked({ verb, tier, who, argsHash, args = {}, target = null, replyTo = null, summary, note, origin = null, directive = null, cascadeRisk = null, riskReason = null }, home) {
  const st = readStoreLocked(home);
  if (!st.ok) return st;
  const ttl = approvalTtlMs();
  const at = nowIso();
  const dedupeKey = sha256(`${verb}|${tier}|${argsHash}|${POLICY_VERSION}`);
  // Same action + same params + same policy -> one pending record. A refresh or a
  // second caller must not inflate the human queue.
  for (const existing of Object.values(st.data.approvals)) {
    if (existing.status === 'pending' && existing.dedupeKey === dedupeKey && Date.parse(existing.exp) > Date.now()) {
      return { ok: true, reused: true, approval: publicApproval(existing), audit: null };
    }
  }
  const rec = {
    approvalId: newApprovalId(),
    verb, tier, argsHash, dedupeKey,
    policyVersion: POLICY_VERSION,
    who: clip(who || 'anonymous', 80),
    requester: clip(who || 'anonymous', 80),
    target: target ? clip(target, 80) : null,
    replyTo: replyTo ? clip(replyTo, 80) : null,
    args: approvalArgs(args),
    at,
    waitingSince: at,
    exp: new Date(Date.now() + ttl).toISOString(),
    status: 'pending',
    mode: effectModeFor({ verb, who, args }),
    summary: clip(summary, 200),
    note: note ? clip(note, 240) : null,
    origin: origin ? clip(origin, 160) : null,
    directive: directive == null ? null : Boolean(directive),
    cascadeRisk: cascadeRisk || null,
    riskReason: riskReason ? clip(riskReason, 60) : null,
  };
  st.data.approvals[rec.approvalId] = rec;
  // 顺手清理非常老的终态记录（保留 500 条上限，防止 approvals.json 无限涨）。
  const ids = Object.keys(st.data.approvals);
  if (ids.length > 500) {
    const drop = ids
      .map((id) => st.data.approvals[id])
      .filter((x) => x.status !== 'pending')
      .sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0))
      .slice(0, ids.length - 500);
    for (const x of drop) delete st.data.approvals[x.approvalId];
  }
  const w = writeStoreLocked(home, st.data);
  if (!w.ok) return w;
  const a = appendAuditLocked({
    tier, verb, who: rec.who, argsHash, decision: 'pending', approvalId: rec.approvalId,
    result: { ok: false, code: 'NEEDS_APPROVAL', origin: rec.origin || null, cascadeRisk: rec.cascadeRisk || null },
  }, home);
  if (!a.ok) {
    // 审计写不进去 → fail-closed：不留一个无法追踪的待批准记录。
    delete st.data.approvals[rec.approvalId];
    writeStoreLocked(home, st.data);
    return { ...fail('AUDIT_UNAVAILABLE', `待批准记录建不了（审计失败）：${a.error.message}`, a.error.next), approval: null, audit: null };
  }
  return { ok: true, approval: publicApproval(rec), audit: a };
}

function validateApprovalLocked({ approvalId, verb, tier, argsHash, who }, home) {
  const st = readStoreLocked(home);
  if (!st.ok) return st;
  const rec = st.data.approvals[approvalId];
  if (!rec) {
    const a = appendAuditLocked({ tier, verb, who, argsHash, decision: 'error', approvalId, result: { ok: false, code: 'APPROVAL_UNKNOWN' } }, home);
    return { ...fail('APPROVAL_UNKNOWN', `没有这个 approvalId：${approvalId}`, 'GET /api/approvals 看待批准列表'), audit: a.ok ? a : null };
  }
  const expMs = Date.parse(rec.exp);
  const expired = !Number.isFinite(expMs) || Date.now() > expMs;
  let code = null;
  let message = null;
  let next = '重新发起动作，拿新的 approvalId 再走一遍';
  if (rec.status === 'rejected') { code = 'APPROVAL_DENIED'; message = '这次动作被人拒绝了'; next = '不要重放；如确需执行，重新发起并等新的批准'; }
  else if (rec.status === 'used') { code = 'APPROVAL_USED'; message = '这个 approvalId 已经用过（防重放）'; }
  else if (rec.status === 'expired' || expired && rec.status !== 'approved') { code = 'APPROVAL_EXPIRED'; message = '这个 approvalId 已过期（默认 10 分钟）'; }
  else if (rec.status === 'pending') { code = 'APPROVAL_PENDING'; message = '还没人批准这个动作'; next = '到面板「授权」区批准后，再带 approvalId 重试'; }
  else if (rec.status !== 'approved') { code = 'APPROVAL_ALREADY_DECIDED'; message = `approvalId 状态异常：${rec.status}`; }
  else if (expired) { code = 'APPROVAL_EXPIRED'; message = '批准已过期（默认 10 分钟）'; }
  else if (rec.verb !== verb || Number(rec.tier) !== Number(tier) || rec.argsHash !== argsHash) {
    code = 'APPROVAL_MISMATCH'; message = '实参与批准时的参数不一致（argsHash/verb/tier 对不上）'; next = '按批准时的原参数重试；改参数必须重新审批';
  }
  if (code) {
    const a = appendAuditLocked({ tier, verb, who, argsHash, decision: 'error', approvalId, result: { ok: false, code } }, home);
    if (code === 'APPROVAL_EXPIRED' && rec.status === 'pending') {
      rec.status = 'expired';
      writeStoreLocked(home, st.data);
    }
    return { ...fail(code, message, next), audit: a.ok ? a : null };
  }
  // 先标 used 再执行：并发双重放行不可能，且执行中崩掉也不会留下可重放的 approval。
  rec.status = 'used';
  rec.usedAt = nowIso();
  const w = writeStoreLocked(home, st.data);
  if (!w.ok) return w;
  return { ok: true, approval: publicApproval(rec) };
}

// ---------------------------------------------------------------- 闸门

function execError(e) {
  return { ok: false, error: { code: 'EXEC_FAILED', message: String((e && e.message) || e).slice(0, 300), next: '看服务日志；动作可能未完成' } };
}

// 级联防环：同一实例在窗口内发送过多 → 疑似 A→B→A 回环，先拦下要人核对。
const SEND_WINDOW_MS = 10 * 60 * 1000;
const SEND_LIMIT = (() => { const n = Number(process.env.AGENT_LINK_SEND_LIMIT); return Number.isFinite(n) && n > 0 ? n : 40; })();
const sendLog = new Map();
function noteSendAndCheckLoop(actor) {
  const now = Date.now();
  const arr = (sendLog.get(actor) || []).filter((t) => now - t < SEND_WINDOW_MS);
  arr.push(now);
  sendLog.set(actor, arr);
  return arr.length > SEND_LIMIT;
}

/**
 * 统一闸门。所有动作都应走这里：先分级，L0–L2 直接执行并审计 allow；
 * L≥3 没有有效 approvalId 就建 pending 并返回 NEEDS_APPROVAL，绝不执行。
 *
 * 返回形态（调用方用 gatePayload() 拍平给外部）：
 *   { ok, tier, verb, result?, audit:{ok,seq,hash,path}|{ok:false,error}, approval?, error? }
 */
export async function gate({ verb, args = {}, who = 'anonymous', approvalId = null, exec, note = null, home = treeHome(), effectHome = null } = {}) {
  const info = classify(verb, args);
  const tier = info.tier;
  const actor = clip(who || 'anonymous', 80);
  const argsHash = hashArgs(args);
  const key = cell(approvalId || (args && (args.approvalId || args.approval_id || args.approval)) || '').trim() || null;
  if (typeof exec !== 'function') {
    return { ok: false, tier, verb: info.verb, error: { code: 'BAD_INPUT', message: 'gate 需要 exec 函数', next: '只在内部调用；外部动作一律经 MCP/面板/CLI 入口' } };
  }

  // 级联防环（发送类动词，L2 也适用）：短窗口内同一实例发太多 → 疑似回环，拦下。
  if (SEND_VERBS.includes(info.verb) && noteSendAndCheckLoop(actor)) {
    let audit;
    try { audit = await appendAudit({ tier, verb: info.verb, who: actor, argsHash, decision: 'error', result: { ok: false, code: 'CASCADE_LOOP_SUSPECT' } }, { home }); } catch { audit = null; }
    return {
      ok: false, tier, verb: info.verb, audit,
      error: { code: 'CASCADE_LOOP_SUSPECT', message: `10 分钟内同一实例已发 ${SEND_LIMIT}+ 条，疑似级联回环`, next: '停下核对是否 A→B→A 回环；确认后稍后重试，或用 AGENT_LINK_SEND_LIMIT 调整阈值' },
    };
  }

  if (!isApprovalTier(tier)) {
    let result;
    let threw = null;
    try { result = await exec(); } catch (e) { threw = e; result = execError(e); }
    const ok = !threw && (!result || typeof result !== 'object' || result.ok !== false);
    let audit;
    try {
      audit = await appendAudit({ tier, verb: info.verb, who: actor, argsHash, decision: 'allow', result: resultBrief(result) }, { create: tier >= 1, home });
    } catch (e) {
      audit = fail('AUDIT_FAILED', String((e && e.message) || e).slice(0, 200), '读类动作不因审计失败而全挂；这里如实报');
    }
    // L0–L2：审计失败只报告，不阻断（否则面板/只读接口会被一个坏审计目录全卡死）。
    return { ok, tier, verb: info.verb, result, audit };
  }

  // L≥3：从这里开始一律 fail-closed。
  if (!key) {
    const origin = cell(args && (args.origin || args.becauseOf || args.via)).trim() || null;
    const casc = info.cascade || null;
    const noteParts = [];
    if (note) noteParts.push(note);
    if (info.unclassified) noteParts.push('未分级动词，按 L5 处理');
    if (origin) noteParts.push(`触发自 ${origin}`);
    if (casc && casc.cascadeRisk === 'high') noteParts.push(`级联风险·高危指令(${casc.riskReason})`);
    const target = cell(args && (args.to || args.name || args.instance || args.target)).trim() || null;
    const replyTo = (actor && !['link-cli', 'anonymous', 'panel'].includes(actor)) ? actor : target;
    const created = await withStore((h) => createPendingLocked({
      verb: info.verb,
      tier,
      who: actor,
      argsHash,
      args,
      target,
      replyTo,
      summary: summarizeArgs(args),
      note: noteParts.join(' · ') || null,
      origin,
      directive: casc ? casc.directive : null,
      cascadeRisk: casc ? casc.cascadeRisk : null,
      riskReason: casc ? casc.riskReason : null,
    }, h), home);
    if (!created.ok) {
      return { ok: false, tier, verb: info.verb, error: created.error, audit: created.audit || null };
    }
    return {
      ok: false,
      tier,
      verb: info.verb,
      approvalId: created.approval.approvalId,
      approval: created.approval,
      audit: created.audit,
      error: {
        code: 'NEEDS_APPROVAL',
        approvalId: created.approval.approvalId,
        tier,
        verb: info.verb,
        exp: created.approval.exp,
        summary: created.approval.summary,
        cascadeRisk: casc ? casc.cascadeRisk : null,
        origin,
        note: '在面板批准后带 approvalId 重试（不要自动轮询/伪造批准）',
      },
    };
  }

  const checked = await withStore((h) => validateApprovalLocked({ approvalId: key, verb: info.verb, tier, argsHash, who: actor }, h), home);
  if (!checked.ok) {
    return { ok: false, tier, verb: info.verb, approvalId: key, error: checked.error, audit: checked.audit || null };
  }

  // 自动执行的 effect 已经完成时，重试不能再执行一次。
  const effect = effectByApproval({ home: effectHome, approvalId: key });
  if (effect && effect.state === 'done') {
    let audit;
    try {
      audit = await appendAudit({
        tier, verb: info.verb, who: actor, argsHash,
        decision: 'executed', approvalId: key,
        result: { ok: true, code: 'ALREADY_EXECUTED', effectId: effect.effectId },
      }, { home });
    } catch { audit = null; }
    return {
      ok: true, tier, verb: info.verb, approvalId: key, approval: checked.approval,
      result: effect.result, effect, alreadyExecuted: true, executed: false, audit,
    };
  }
  if (effect && (effect.state === 'queued' || effect.state === 'running')) {
    let audit;
    try {
      audit = await appendAudit({
        tier, verb: info.verb, who: actor, argsHash,
        decision: 'error', approvalId: key,
        result: { ok: false, code: 'EFFECT_IN_PROGRESS', effectId: effect.effectId },
      }, { home });
    } catch { audit = null; }
    return {
      ok: false, tier, verb: info.verb, approvalId: key, approval: checked.approval, effect, audit,
      error: {
        code: 'EFFECT_IN_PROGRESS', approvalId: key, effectId: effect.effectId, state: effect.state,
        message: '这个批准已经交给 effect-runner 执行，不要重复执行',
        next: '看 run/effects.json 的最终状态；失败会让它重试或标 stalled',
      },
    };
  }

  let result;
  let threw = null;
  try { result = await exec(); } catch (e) { threw = e; result = execError(e); }
  const ok = !threw && (!result || typeof result !== 'object' || result.ok !== false);
  const effectUpdate = effect
    ? await appendEffectCompletion({
      home: effectHome, effectId: effect.effectId, state: ok ? 'done' : 'failed',
      result: ok ? result : null, error: ok ? null : (result && result.error) || { code: 'EXEC_FAILED', message: '执行失败' },
      attempts: effect.attempts,
    })
    : null;
  let audit;
  try {
    audit = await appendAudit({
      tier, verb: info.verb, who: actor, argsHash,
      decision: ok ? 'executed' : 'error', approvalId: key,
      result: resultBrief(result),
    }, { home });
  } catch (e) {
    audit = fail('AUDIT_FAILED', String((e && e.message) || e).slice(0, 200), '动作已执行，但审计写不进去；后续 L≥3 会被拒绝');
  }
  return { ok, tier, verb: info.verb, result, audit, approval: checked.approval, effect: effect || null, effectUpdate, executed: true };
}

/**
 * 把 gate 结果拍平成对外 payload：保留 result 原有字段，再挂 tier 徽标 + auditRef。
 * 树节点内容（tree.json/entries.jsonl）不夹审计；审计指针只出现在响应里（tier + auditRef）。
 */
export function gatePayload(g) {
  const meta = { tier: g.tier, tierLabel: tierInfo(g.tier).label, verb: g.verb };
  if (g.audit && g.audit.ok) meta.auditRef = { seq: g.audit.seq, hash: g.audit.hash, path: g.audit.path, at: g.audit.at || null };
  else meta.auditRef = null;
  if (g.audit && g.audit.ok === false) meta.auditError = g.audit.error || null;
  if (g.approval) meta.approval = { approvalId: g.approval.approvalId, status: g.approval.status, exp: g.approval.exp, mode: g.approval.mode || null, origin: g.approval.origin || null, cascadeRisk: g.approval.cascadeRisk || null };
  if (g.alreadyExecuted) meta.alreadyExecuted = true;
  if (g.effect) meta.effect = { effectId: g.effect.effectId, state: g.effect.state, mode: g.effect.mode, attempts: g.effect.attempts };
  if (g.result && typeof g.result === 'object' && !Array.isArray(g.result)) {
    const out = { ...g.result, ...meta };
    if (g.ok === false && out.ok !== false) out.ok = false;
    if (g.error && !out.error) out.error = g.error;
    return out;
  }
  if (g.ok) return { ok: true, ...meta };
  return { ok: false, ...meta, error: g.error || { code: 'GATE_FAILED', message: '动作未执行', next: null } };
}