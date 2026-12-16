// file-events.mjs —— P0：Agent 文件所有权（config/agent-roots.json）+ 文件变更清单 manifest。零依赖，Node 直跑。
//
// 这一层是设计冻结稿 §1 里的第 3 层「变更清单 manifest」：Agent 文件变更的真源，append-only。
// 它不是索引（P1 才投影成可丢弃的索引），也不替代任务树：
//   · 账本落 `TREE_HOME/agent-file-events/batches.jsonl` + `events.jsonl`（默认 $AGENT_LINK_TREE_HOME 下）；
//   · 绝不写 tree.json / entries.jsonl，不在 TREE_HOME 做 git 提交，不读任何文件内容（只 stat/lstat/realpath 元数据）；
//   · 写事务复用 tree-lock.mjs 那把 TREE_HOME/.lock —— 与活树写者共用同一个串行域，不会交错追加。
//
// 身份口径（设计 §2）：batchId 由本模块生成、单调、同 idempotencyKey 重放只留一条；调用方不许自报 batchId。
// agentRef/sessionRef 必须是稳定结构化身份，anonymous / unknown / 空串一律拒绝。
// 路径口径（设计 §4）：只承认「本批次开始时冻结的那几个声明根」；根外拒绝；先按声明根做包含性，
// 再逐段 lstat 挡 symlink/junction（本机实测 Windows 下两者都报 isSymbolicLink()），最后用 realpath 复核没逃逸。
// 入账的 path/oldPath 写 realpath 归一之后的真实路径：同一个文件的别名/大小写/链接前缀写法收敛成同一个字符串，P1 才对得上。
//
// 完整性：一行 = 一次 write + fsync；每行带 recHash（整行完整性）与事件的 payloadHash（语义身份，用于幂等/冲突）。
// 上一次写崩留下的半行：追加前先补一个换行，坏行留在原地由 readEvents/readBatches 标进 corrupt[]，绝不与新记录粘连。
// seq 每本账本独立单调递增；存在坏行时额外让出 corrupt 条数，避免与被截断行的 seq 撞号。
//
// 已知 P0 代价：每次写都在锁内全量读一遍账本（取 seq + 查重复 eventId）。P1 的索引投影消费 seq 之后，
// 这里才需要换成尾部缓存；现在先要保证口径正确。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { treeHome } from '#core/tree.mjs';
import { withTreeWriteLock } from '#core/tree-lock.mjs';

// 本模块已搬进子目录：HERE 仍表示仓库根（config/、wb-extension/ 都在根）
const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const LEDGER_VERSION = 1;
export const ACTIONS = Object.freeze(['add', 'modify', 'delete', 'rename']);
export const BATCH_STATUSES = Object.freeze(['completed', 'partial', 'failed', 'interrupted']);
export const ROOT_POLICIES = Object.freeze(['material', 'scratch', 'runtime']);
export const LEDGER_DIR_NAME = 'agent-file-events';
export const DEFAULT_AGENT_ROOTS_CONFIG = path.join(HERE, 'config', 'agent-roots.json');
export const DEFAULT_QUERY_LIMIT = 1000;
export const MAX_QUERY_LIMIT = 10000;

const MAX_SAMPLE = 160;
const MAX_TEXT = 500;
const ANONYMOUS_VALUES = new Set(['', 'anonymous', 'anon', 'anonym', 'unknown', 'unspecified', 'unregistered', 'none', 'null', 'undefined', 'n/a', 'na', '?', '???']);
const STABLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@#-]{1,119}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const GIT_COMMIT_RE = /^[0-9a-f]{7,40}$/;
const DOTDOT_RE = /(^|[\\/])\.\.([\\/]|$)/;

const AGENT_REF_FIELDS = ['agentId', 'instance', 'displayName'];
const SESSION_REF_FIELDS = ['sessionId', 'authorityEndpointId'];
const BEGIN_FIELDS = ['agentRef', 'sessionRef', 'taskId', 'roots', 'idempotencyKey', 'home', 'rootsConfig'];
const EVENT_FIELDS = ['batchId', 'eventId', 'action', 'path', 'oldPath', 'tombstone', 'bytes', 'sha256', 'mtime', 'taskId', 'gitCommit', 'home'];
const END_FIELDS = ['batchId', 'status', 'evidenceRef', 'reason', 'home'];

function fail(code, message, next) {
  return { ok: false, error: { code, message: String(message).slice(0, 500), next: next || null } };
}

function clip(s, n = MAX_SAMPLE) {
  const text = String(s == null ? '' : s);
  return text.length <= n ? text : `${text.slice(0, n)}…`;
}

function textOrNull(value) {
  if (value == null) return null;
  const s = String(value).trim();
  return s ? clip(s, MAX_TEXT) : null;
}

// ---------- 账本路径 ----------

export function ledgerDir(home = treeHome()) {
  return path.join(path.resolve(String(home)), LEDGER_DIR_NAME);
}

export function batchesPath(home = treeHome()) {
  return path.join(ledgerDir(home), 'batches.jsonl');
}

export function eventsPath(home = treeHome()) {
  return path.join(ledgerDir(home), 'events.jsonl');
}

// ---------- 规范哈希 ----------

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) if (value[key] !== undefined) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}

function hash16(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(canonical(obj)), 'utf8').digest('hex').slice(0, 16);
}

/** 整行完整性哈希：覆盖除 recHash 以外的全部字段（含 seq/at），所以事后改一个字就会 hash-mismatch。 */
function signRow(row) {
  const body = { ...row };
  delete body.recHash;
  row.recHash = hash16(body);
  return row;
}

// ---------- JSONL 读写（append-only） ----------

/** 读一本账本：坏行不静默跳过，逐条进 corrupt[]；尾部半行另标 tailTruncated。 */
function readLedger(file) {
  const res = { ok: true, path: file, rows: [], corrupt: [], missing: false, tailTruncated: false, maxSeq: 0 };
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { res.missing = true; return res; }
  if (!raw) return res;
  const lines = raw.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  else res.tailTruncated = true;
  lines.forEach((line, i) => {
    const text = line.replace(/\r$/, '');
    const bad = (reason) => res.corrupt.push({ line: i + 1, reason, raw: clip(text) });
    if (!text.trim()) return bad('blank-line');
    let row;
    try { row = JSON.parse(text); } catch { return bad('unparsable'); }
    if (!row || typeof row !== 'object' || Array.isArray(row)) return bad('not-object');
    if (row.v !== LEDGER_VERSION) return bad(`version:${row.v}`);
    if (typeof row.recHash !== 'string' || !row.recHash) return bad('missing-hash');
    const body = { ...row };
    delete body.recHash;
    if (hash16(body) !== row.recHash) return bad('hash-mismatch');
    if (Number.isInteger(row.seq) && row.seq > res.maxSeq) res.maxSeq = row.seq;
    res.rows.push(row);
  });
  return res;
}

/** 一整行一次写入 + fsync；发现上次留了没有换行的尾巴就把它和新行一起写（半行保持原样，由读侧标坏）。 */
function appendRow(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'a+');
  let repairedTruncatedTail = false;
  try {
    const size = fs.fstatSync(fd).size;
    let prefix = '';
    if (size > 0) {
      const last = Buffer.alloc(1);
      if (fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a) {
        prefix = '\n';
        repairedTruncatedTail = true;
      }
    }
    fs.writeSync(fd, `${prefix}${JSON.stringify(row)}\n`);
    fs.fsyncSync(fd);
  } finally {
    try { fs.closeSync(fd); } catch { /* 已关 */ }
  }
  return repairedTruncatedTail;
}

/** 下一条 seq：坏行的 seq 读不出来，所以多让出 corrupt 条数，保证单调不复用。 */
const nextSeqOf = (ledger) => ledger.maxSeq + 1 + ledger.corrupt.length;

function foldBatches(rows) {
  const map = new Map();
  for (const row of rows) {
    if (row.kind === 'batch_open' && typeof row.batchId === 'string') {
      if (!map.has(row.batchId)) map.set(row.batchId, { open: null, close: null });
      if (!map.get(row.batchId).open) map.get(row.batchId).open = row;
    } else if (row.kind === 'batch_close' && typeof row.batchId === 'string') {
      if (!map.has(row.batchId)) map.set(row.batchId, { open: null, close: null });
      if (!map.get(row.batchId).close) map.get(row.batchId).close = row;
    }
  }
  return map;
}

const batchStatus = (entry) => (entry.close ? entry.close.status : entry.open ? 'open' : 'orphan-close');

function newBatchId(seq) {
  return `b${String(seq).padStart(6, '0')}-${crypto.randomBytes(4).toString('hex')}`;
}

// ---------- 身份校验 ----------

function checkStableId(value, codes, label) {
  if (typeof value !== 'string') {
    return fail(codes.invalid, `${label} 必须是字符串，收到 ${value === null ? 'null' : typeof value}`, '用稳定的 id，不要让调用方拼自由文本');
  }
  const v = value.trim();
  if (!v) return fail(codes.invalid, `${label} 不能为空`, '给一个稳定 id');
  if (ANONYMOUS_VALUES.has(v.toLowerCase())) {
    return fail(codes.anonymous, `${label}="${v}" 是匿名/占位身份，Agent Link 不接受 anonymous 自报`, '用注册过的稳定身份（agentId 如 win-sec 的执行会话；sessionId 用真实会话 id）');
  }
  if (!STABLE_ID_RE.test(v)) {
    return fail(codes.invalid, `${label}="${clip(v)}" 不是稳定 id：允许字母数字与 ._:@#-，长度 2–120，且首尾是字母数字`, '改成可长期复用的 id');
  }
  return { ok: true, value: v };
}

function unknownFields(obj, allowed) {
  return Object.keys(obj).filter((k) => !allowed.includes(k));
}

function normalizeAgentRef(agentRef) {
  if (!agentRef || typeof agentRef !== 'object' || Array.isArray(agentRef)) {
    return fail('AGENT_REF_INVALID', 'agentRef 需要对象 {agentId, instance, displayName?}', '不接受字符串自报身份');
  }
  const extra = unknownFields(agentRef, AGENT_REF_FIELDS);
  if (extra.length) return fail('AGENT_REF_FIELD_NOT_ALLOWED', `agentRef 多了不允许的字段：${extra.join(', ')}`, `只允许 ${AGENT_REF_FIELDS.join(' / ')}；身份里不放凭据`);
  const agentId = checkStableId(agentRef.agentId, { invalid: 'AGENT_REF_INVALID', anonymous: 'AGENT_REF_ANONYMOUS' }, 'agentRef.agentId');
  if (!agentId.ok) return agentId;
  const instance = checkStableId(agentRef.instance, { invalid: 'AGENT_REF_INVALID', anonymous: 'AGENT_REF_ANONYMOUS' }, 'agentRef.instance');
  if (!instance.ok) return instance;
  const ref = { agentId: agentId.value, instance: instance.value };
  if (agentRef.displayName != null) ref.displayName = clip(String(agentRef.displayName), 120);
  return { ok: true, agentRef: ref, agentKey: `${ref.agentId}@${ref.instance}` };
}

function normalizeSessionRef(sessionRef) {
  if (!sessionRef || typeof sessionRef !== 'object' || Array.isArray(sessionRef)) {
    return fail('SESSION_REF_INVALID', 'sessionRef 需要对象 {sessionId, authorityEndpointId?}', '每个批次都要能追到具体会话');
  }
  const extra = unknownFields(sessionRef, SESSION_REF_FIELDS);
  if (extra.length) return fail('SESSION_REF_FIELD_NOT_ALLOWED', `sessionRef 多了不允许的字段：${extra.join(', ')}`, `只允许 ${SESSION_REF_FIELDS.join(' / ')}`);
  const sessionId = checkStableId(sessionRef.sessionId, { invalid: 'SESSION_REF_INVALID', anonymous: 'SESSION_REF_ANONYMOUS' }, 'sessionRef.sessionId');
  if (!sessionId.ok) return sessionId;
  const ref = { sessionId: sessionId.value };
  if (sessionRef.authorityEndpointId != null) {
    const ep = checkStableId(sessionRef.authorityEndpointId, { invalid: 'SESSION_REF_INVALID', anonymous: 'SESSION_REF_INVALID' }, 'sessionRef.authorityEndpointId');
    if (!ep.ok) return ep;
    ref.authorityEndpointId = ep.value;
  }
  return { ok: true, sessionRef: ref };
}

function normalizeTaskId(taskId) {
  if (taskId == null || taskId === '') return { ok: true, taskId: null };
  if (typeof taskId !== 'string') return fail('TASK_ID_INVALID', 'taskId 给空或给字符串', '设计口径：可空但显式');
  const v = taskId.trim();
  if (!v) return { ok: true, taskId: null };
  if (v.length > MAX_TEXT || /[\u0000-\u001f\u007f]/.test(v)) return fail('TASK_ID_INVALID', `taskId="${clip(v)}" 不合法（含控制字符或超 ${MAX_TEXT} 字）`, '用树节点 id 或任务编号');
  return { ok: true, taskId: v };
}

// ---------- 声明根 ----------

function anchorDir(anchor, env = process.env) {
  if (anchor === 'repo') return HERE;
  if (anchor === 'ccwork') return path.resolve(HERE, '..');
  if (anchor === 'agentHome') return path.resolve(env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link'));
  return null;
}

export function agentRootsConfigPath({ rootsConfig, env = process.env } = {}) {
  return path.resolve(String(rootsConfig || env.AGENT_LINK_AGENT_ROOTS || DEFAULT_AGENT_ROOTS_CONFIG));
}

/**
 * 解析声明根清单（纯路径运算，不 stat、不扫盘）。
 * 优先级 env > anchor > path；path 是本机当前映射，两者不一致时保留 declaredPath 并标 pathDrift。
 */
export function loadAgentRoots({ rootsConfig, env = process.env } = {}) {
  const file = agentRootsConfigPath({ rootsConfig, env });
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (e) {
    return fail('AGENT_ROOTS_UNREADABLE', `声明根清单读不了：${file}（${String((e && e.message) || e).slice(0, 160)}）`, `准备好 ${DEFAULT_AGENT_ROOTS_CONFIG}，或显式传 rootsConfig`);
  }
  if (!doc || !Array.isArray(doc.roots) || !doc.roots.length) return fail('AGENT_ROOTS_INVALID', `${file} 里没有 roots 数组`, '每项要带 id/path/policy');
  const roots = [];
  const seen = new Set();
  for (const [i, item] of doc.roots.entries()) {
    if (!item || typeof item !== 'object') return fail('AGENT_ROOTS_INVALID', `${file} 第 ${i + 1} 项不是对象`);
    const extra = unknownFields(item, ['id', 'path', 'policy', 'anchor', 'relative', 'env', 'note']);
    if (extra.length) return fail('AGENT_ROOTS_INVALID', `${file} 第 ${i + 1} 项有不允许的字段：${extra.join(', ')}`, '清单里不放内容、不放凭据');
    const id = checkStableId(item.id, { invalid: 'AGENT_ROOTS_INVALID', anonymous: 'AGENT_ROOTS_INVALID' }, `${file} 第 ${i + 1} 项的 id`);
    if (!id.ok) return id;
    if (seen.has(id.value)) return fail('AGENT_ROOTS_DUPLICATE_ID', `根 id 重复：${id.value}`, '一个 id 只指一个目录');
    seen.add(id.value);
    if (!ROOT_POLICIES.includes(item.policy)) return fail('AGENT_ROOTS_INVALID', `根 ${id.value} 的 policy="${clip(item.policy)}" 不在 ${ROOT_POLICIES.join('|')}`);
    const fromEnv = item.env ? env[item.env] : null;
    const anchored = fromEnv ? { dir: path.resolve(String(fromEnv)), src: 'env' } : item.anchor ? (() => {
      const base = anchorDir(item.anchor, env);
      return base ? { dir: base, src: 'anchor' } : null;
    })() : null;
    if (item.anchor && !anchored && !fromEnv) return fail('AGENT_ROOTS_INVALID', `根 ${id.value} 的 anchor="${clip(item.anchor)}" 不认识`, '可用 repo / ccwork / agentHome');
    const resolved = anchored ? path.resolve(anchored.dir, item.relative || '.') : item.path ? path.resolve(String(item.path)) : null;
    if (!resolved) return fail('AGENT_ROOTS_INVALID', `根 ${id.value} 既没有 env/anchor 也没有 path`);
    const declared = item.path ? path.resolve(String(item.path)) : null;
    roots.push({
      id: id.value,
      policy: item.policy,
      path: resolved,
      declaredPath: declared,
      pathDrift: Boolean(declared && keyOf(declared) !== keyOf(resolved)),
      note: textOrNull(item.note),
    });
  }
  return { ok: true, configPath: file, roots };
}

function snapshotRoots(loaded, ids) {
  if (!Array.isArray(ids) || !ids.length) return fail('ROOTS_REQUIRED', 'beginBatch 需要 roots（声明根 id 数组，至少一个）', `见 ${loaded.configPath}`);
  const byId = new Map(loaded.roots.map((r) => [r.id, r]));
  const out = [];
  const seen = new Set();
  for (const raw of ids) {
    if (typeof raw !== 'string') return fail('ROOTS_INVALID', `roots 只能传声明根 id 字符串，收到 ${JSON.stringify(clip(String(raw), 60))}`, '路径不在这儿传：Agent 不能自己临时开根');
    const id = checkStableId(raw, { invalid: 'ROOTS_INVALID', anonymous: 'ROOTS_INVALID' }, 'roots 项');
    if (!id.ok) return id;
    if (seen.has(id.value)) continue;
    seen.add(id.value);
    const root = byId.get(id.value);
    if (!root) return fail('ROOT_NOT_DECLARED', `根 "${id.value}" 不在声明清单里：${loaded.configPath}`, '要新增根先改 config/agent-roots.json 并经用户/管理方明示，别绕过授权目录');
    out.push({ id: root.id, policy: root.policy, path: root.path, declaredPath: root.declaredPath, pathDrift: root.pathDrift || undefined });
  }
  return out.length ? { ok: true, roots: out } : fail('ROOTS_REQUIRED', 'roots 去重后为空');
}

// ---------- 路径安全 ----------

function keyOf(p) {
  return path.resolve(String(p)).replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
}

function atOrUnder(p, prefix) {
  const a = keyOf(p);
  const b = keyOf(prefix);
  return a === b || a.startsWith(`${b}/`);
}

/** 目标可能已被删除（delete/rename 的旧路径），退到最近存在的祖先求真实路径，剩余段原样接上。 */
function realpathNearest(abs) {
  let cur = abs;
  const tail = [];
  for (;;) {
    try { return { ok: true, real: path.resolve(fs.realpathSync(cur), ...tail) }; } catch (e) {
      const code = e && e.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EPERM') return { ok: false, reason: `realpath ${cur} 失败：${code || e}` };
      tail.unshift(path.basename(cur));
      const parent = path.dirname(cur);
      if (parent === cur) return { ok: false, reason: `连根都不存在：${abs}` };
      cur = parent;
    }
  }
}

/** 根身份只取稳定字段；mtime/ctime 会随目录内容变化，不能拿来判断根是否被替换。 */
function lstatIdentity(abs) {
  try {
    const st = fs.lstatSync(abs);
    const identity = {
      available: true,
      isSymbolicLink: Boolean(st.isSymbolicLink()),
      isDirectory: Boolean(st.isDirectory()),
      dev: Number.isFinite(st.dev) ? st.dev : null,
      ino: Number.isFinite(st.ino) ? st.ino : null,
      birthtimeMs: Number.isFinite(st.birthtimeMs) ? st.birthtimeMs : null,
    };
    identity.stableFields = ['dev', 'ino', 'birthtimeMs'].filter((key) => identity[key] !== null);
    identity.degraded = identity.stableFields.length === 0;
    identity.mode = identity.degraded ? 'lstat-type-only' : 'lstat-dev-ino-birthtime';
    return identity;
  } catch (e) {
    return {
      available: false, isSymbolicLink: null, isDirectory: null,
      dev: null, ino: null, birthtimeMs: null, stableFields: [], degraded: true,
      mode: 'realpath-only', reason: String((e && e.message) || e).slice(0, 160),
    };
  }
}

function sameIdentity(frozen, current) {
  if (!frozen || typeof frozen !== 'object' || !current || typeof current !== 'object') return false;
  if (frozen.available !== current.available) return false;
  if (!frozen.available) return true; // 两边都取不到 lstat：只靠已冻结的 realPath 比较，如实降级。
  if (frozen.isSymbolicLink !== current.isSymbolicLink || frozen.isDirectory !== current.isDirectory) return false;
  for (const key of ['dev', 'ino', 'birthtimeMs']) {
    if (frozen[key] !== null && frozen[key] !== current[key]) return false;
  }
  return true;
}

/** begin 时冻结声明项自身身份与真实目标身份；record 只复核，绝不把当前 realpath 当成新基准。 */
function freezeRoots(roots) {
  const out = [];
  for (const root of roots) {
    const real = realpathNearest(root.path);
    if (!real.ok) return { ok: false, error: fail('ROOT_UNRESOLVABLE', `根 ${root.id} 解析不了：${real.reason}`, root.path).error };
    out.push({
      ...root,
      realPath: real.real,
      declaredIdentity: lstatIdentity(root.path),
      identity: lstatIdentity(real.real),
    });
  }
  return { ok: true, roots: out };
}

function verifyFrozenRoots(roots) {
  if (!Array.isArray(roots) || !roots.length) {
    return { ok: false, error: fail('ROOT_IDENTITY_CHANGED', '批次没有冻结根身份，不能继续记账', '历史批次不可补写基准；请开新批次').error };
  }
  for (const root of roots) {
    if (typeof root.realPath !== 'string' || !root.realPath || !root.identity || !root.declaredIdentity) {
      return { ok: false, error: fail('ROOT_IDENTITY_CHANGED', `根 ${root.id} 的旧批次未冻结 realPath/身份，不能继续记账`, '历史记录不可改写；请开新批次').error };
    }
    const real = realpathNearest(root.path);
    if (!real.ok || keyOf(real.real) !== keyOf(root.realPath)) {
      return { ok: false, error: fail('ROOT_IDENTITY_CHANGED', `根 ${root.id} 的 realPath 已漂移：${root.realPath} → ${real.ok ? real.real : real.reason}`, '拒绝把当前文件系统当作新基准；请开新批次').error };
    }
    const declaredNow = lstatIdentity(root.path);
    if (declaredNow.available && declaredNow.isSymbolicLink && !(root.declaredIdentity.available && root.declaredIdentity.isSymbolicLink)) {
      return { ok: false, error: fail('PATH_REPARSE_SEGMENT', `声明根 ${root.id} 已被替换成 symlink/junction：${root.path}`, '根身份在 begin 时冻结；请恢复原根或开新批次').error };
    }
    if (!sameIdentity(root.declaredIdentity, declaredNow) || !sameIdentity(root.identity, lstatIdentity(real.real))) {
      return { ok: false, error: fail('ROOT_IDENTITY_CHANGED', `根 ${root.id} 的 inode/创建时间/类型身份已变化：${root.path}`, '拒绝把替换后的根当作原根；请开新批次').error };
    }
  }
  return { ok: true, roots };
}

/** 从声明根往下逐段 lstat：Windows 下 junction 与 symlink 都报 isSymbolicLink()，一次遍历挡两种。 */
function findReparseSegmentBelow(rootPath, abs) {
  const rel = path.relative(path.resolve(rootPath), path.resolve(abs));
  if (!rel || rel.startsWith('..')) return { ok: true };
  let cur = path.resolve(rootPath);
  for (const seg of rel.split(/[\\/]+/).filter(Boolean)) {
    cur = path.join(cur, seg);
    let st;
    try { st = fs.lstatSync(cur); } catch { return { ok: true }; }
    if (st.isSymbolicLink()) return { ok: false, segment: cur };
  }
  return { ok: true };
}

/**
 * 取命中的授权目录：重叠时**最长前缀**赢，不看声明顺序。
 * 反例：整体根（整个 CC_work）排前面时，会把 tmp 这种细根的 scratch 策略吞掉。
 */
export function pickRoot(absPath, roots = []) {
  const abs = path.resolve(String(absPath));
  let hit = null;
  for (const r of roots) {
    if (!atOrUnder(abs, r.path)) continue;
    if (!hit || String(r.path).length > String(hit.path).length) hit = r;
  }
  return hit;
}

/**
 * 事件路径必须在「本批次冻结的根」内：
 * ① 拒绝相对路径与 ".." 段；② 按声明路径做包含性；③ 根以下逐段挡 symlink/junction；④ realpath 复核没逃逸。
 */
function checkPathInRoots(label, raw, rootSnaps) {
  if (typeof raw !== 'string' || !raw.trim()) return fail('PATH_REQUIRED', `${label} 必须是非空字符串`);
  const text = raw.trim();
  if (text.includes('\u0000')) return fail('PATH_INVALID', `${label} 含 NUL 字符`);
  if (DOTDOT_RE.test(text)) return fail('PATH_DOTDOT_REJECTED', `${label} 不许含 ".." 段：想指到根外，直说别靠拼接`, '传绝对路径');
  if (!path.isAbsolute(text)) return fail('PATH_NOT_ABSOLUTE', `${label} 必须是绝对路径：${clip(text, 120)}`, '相对路径的含义随 cwd 漂，manifest 不认');
  const abs = path.resolve(text);
  const hit = pickRoot(abs, rootSnaps);
  if (!hit) return fail('PATH_OUTSIDE_ROOT', `${label} 不在本批次声明的根内：${abs}`, `本批次 roots：${rootSnaps.map((r) => `${r.id}=${r.path}`).join(' | ') || '（空）'}`);
  const reparse = findReparseSegmentBelow(hit.path, abs);
  if (!reparse.ok) return fail('PATH_REPARSE_SEGMENT', `${label} 的路径上有 symlink/junction：${reparse.segment}`, 'manifest 要记真实路径；把目标本身声明成根，别用链接绕');
  const resolved = realpathNearest(abs);
  if (!resolved.ok) return fail('PATH_UNRESOLVABLE', `${label} 解析不了真实路径：${resolved.reason}`, `${abs}`);
  const rootReal = hit.realPath;
  if (!rootReal) return fail('ROOT_IDENTITY_CHANGED', `声明根 ${hit.id} 没有 begin 时冻结的 realPath`, '历史批次不可补写基准；请开新批次');
  if (!atOrUnder(resolved.real, rootReal)) {
    return fail('PATH_REALPATH_ESCAPE', `${label} 的 realpath 跑出声明根：${resolved.real} ↛ ${hit.id}(${rootReal})`, '拒绝：junction/symlink 逃逸');
  }
  return { ok: true, real: resolved.real, rootId: hit.id, policy: hit.policy };
}

// ---------- 写入口 ----------

/** 开一批：身份与根先冻结进账本；同 idempotencyKey 重放只留一条。 */
export async function beginBatch(params = {}) {
  const extra = unknownFields(params, BEGIN_FIELDS);
  if (extra.length) return fail('BEGIN_FIELD_NOT_ALLOWED', `beginBatch 不接受的字段：${extra.join(', ')}`, `只允许 ${BEGIN_FIELDS.join(' / ')}；batchId 由本模块生成`);
  const ref = normalizeAgentRef(params.agentRef);
  if (!ref.ok) return ref;
  const sref = normalizeSessionRef(params.sessionRef);
  if (!sref.ok) return sref;
  const tid = normalizeTaskId(params.taskId);
  if (!tid.ok) return tid;
  const loaded = loadAgentRoots({ rootsConfig: params.rootsConfig });
  if (!loaded.ok) return loaded;
  const roots = snapshotRoots(loaded, params.roots);
  if (!roots.ok) return roots;
  let key = null;
  if (params.idempotencyKey != null) {
    const checked = checkStableId(params.idempotencyKey, { invalid: 'IDEMPOTENCY_KEY_INVALID', anonymous: 'IDEMPOTENCY_KEY_INVALID' }, 'idempotencyKey');
    if (!checked.ok) return checked;
    key = checked.value;
  }
  const home = path.resolve(String(params.home || treeHome()));
  const semantic = hash16({
    agentRef: ref.agentRef, sessionRef: sref.sessionRef, taskId: tid.taskId,
    roots: roots.roots.map((r) => ({ id: r.id, path: r.path, declaredPath: r.declaredPath ?? null, policy: r.policy })),
  });
  return withTreeWriteLock(home, () => {
    const file = batchesPath(home);
    const ledger = readLedger(file);
    if (key) {
      const existing = ledger.rows.find((r) => r.kind === 'batch_open' && r.idempotencyKey === key);
      if (existing) {
        if (existing.semanticHash && existing.semanticHash !== semantic) {
          return fail('IDEMPOTENCY_KEY_CONFLICT', `idempotencyKey "${key}" 已用于不同身份、会话、任务或声明根`, '重放必须保持 beginBatch 语义不变；新批次用新 key');
        }
        // P0 初版没有 semanticHash：只接受可证明相同的冻结载荷。
        if (!existing.semanticHash && hash16({
          agentRef: existing.agentRef, sessionRef: existing.sessionRef, taskId: existing.taskId ?? null,
          roots: (existing.roots || []).map((r) => ({ id: r.id, path: r.path, declaredPath: r.declaredPath ?? null, policy: r.policy })),
        }) !== semantic) {
          return fail('IDEMPOTENCY_KEY_CONFLICT', `idempotencyKey "${key}" 的旧记录与新 beginBatch 载荷不一致`, '历史记录不可改写；新批次用新 key');
        }
        const entry = foldBatches(ledger.rows).get(existing.batchId);
        return {
          ok: true,
          batchId: existing.batchId,
          batch: existing,
          status: batchStatus(entry),
          closed: Boolean(entry && entry.close),
          idempotent: true,
          home,
          path: file,
          corruptCount: ledger.corrupt.length,
        };
      }
    }
    const folded = foldBatches(ledger.rows);
    const seq = nextSeqOf(ledger);
    const batchId = newBatchId(seq);
    if (folded.has(batchId)) return fail('BATCH_ID_COLLISION', `生成的 batchId 已存在：${batchId}`, '随机后缀撞了，重试即可');
    const frozen = freezeRoots(roots.roots);
    if (!frozen.ok) return frozen;
    const row = signRow({
      v: LEDGER_VERSION,
      kind: 'batch_open',
      seq,
      batchId,
      agentRef: ref.agentRef,
      agentKey: ref.agentKey,
      sessionRef: sref.sessionRef,
      taskId: tid.taskId,
      roots: frozen.roots,
      semanticHash: semantic,
      idempotencyKey: key,
      at: new Date().toISOString(),
    });
    const repaired = appendRow(file, row);
    return { ok: true, batchId, batch: row, status: 'open', idempotent: false, home, path: file, roots: frozen.roots, corruptCount: ledger.corrupt.length, repairedTruncatedTail: repaired };
  });
}

/** 记一条文件变更：只存元数据；同 (batchId,eventId) 同载荷幂等，换载荷复用 ID 报冲突。 */
export async function recordFileEvent(params = {}) {
  const extra = unknownFields(params, EVENT_FIELDS);
  if (extra.length) return fail('EVENT_FIELD_NOT_ALLOWED', `recordFileEvent 不接受的字段：${extra.join(', ')}`, `只允许 ${EVENT_FIELDS.join(' / ')}——内容与密钥不进 manifest`);
  const batchId = typeof params.batchId === 'string' ? params.batchId.trim() : '';
  if (!batchId) return fail('BATCH_ID_REQUIRED', 'recordFileEvent 需要 batchId', '先 beginBatch');
  if (!ACTIONS.includes(params.action)) return fail('ACTION_NOT_ALLOWED', `action="${clip(params.action)}" 不在 ${ACTIONS.join('|')}`);
  if (params.eventId != null) {
    const checked = checkStableId(params.eventId, { invalid: 'EVENT_ID_INVALID', anonymous: 'EVENT_ID_INVALID' }, 'eventId');
    if (!checked.ok) return checked;
  }
  const tid = normalizeTaskId(params.taskId);
  if (!tid.ok) return tid;
  if (params.oldPath != null && params.action !== 'rename') return fail('OLD_PATH_NOT_ALLOWED', `action=${params.action} 不许带 oldPath`, 'oldPath 只属于 rename');
  if (params.action === 'rename' && params.oldPath == null) return fail('OLD_PATH_REQUIRED', 'rename 必须带 oldPath（tombstone 语义，不靠路径猜）');
  if (params.action === 'delete' && (typeof params.tombstone !== 'string' || !params.tombstone.trim())) return fail('TOMBSTONE_REQUIRED', 'delete 必须带 tombstone 字符串（一句「为什么没了」），否则与「从没登记过」无法区分');
  if (params.tombstone != null && !['delete', 'rename'].includes(params.action)) return fail('TOMBSTONE_NOT_ALLOWED', `action=${params.action} 不许带 tombstone`, 'tombstone 只用于删除/重命名');
  const bytes = params.bytes;
  if (bytes != null && !(Number.isInteger(bytes) && bytes >= 0 && bytes <= Number.MAX_SAFE_INTEGER)) return fail('BYTES_INVALID', `bytes=${JSON.stringify(bytes)} 需是非负整数`);
  const sha256 = params.sha256;
  if (sha256 != null && !(typeof sha256 === 'string' && SHA256_RE.test(sha256))) return fail('SHA256_INVALID', 'sha256 需是 64 位小写十六进制');
  const gitCommit = params.gitCommit;
  if (gitCommit != null && !(typeof gitCommit === 'string' && GIT_COMMIT_RE.test(gitCommit))) return fail('GIT_COMMIT_INVALID', 'gitCommit 需是 7–40 位十六进制');
  let mtime = params.mtime;
  if (mtime != null) {
    if (typeof mtime === 'string') { const parsed = Date.parse(mtime); if (!Number.isFinite(parsed)) return fail('MTIME_INVALID', `mtime="${clip(mtime, 60)}" 不是可读时间`); mtime = parsed; }
    if (typeof mtime !== 'number' || !Number.isFinite(mtime) || mtime < 0) return fail('MTIME_INVALID', 'mtime 需是非负毫秒或可解析的时间串');
    mtime = Math.round(mtime);
  }

  const home = path.resolve(String(params.home || treeHome()));
  return withTreeWriteLock(home, async () => {
    const batches = readLedger(batchesPath(home));
    const entry = foldBatches(batches.rows).get(batchId);
    if (!entry || !entry.open) return fail('BATCH_NOT_FOUND', `批次不存在：${batchId}`, '先 beginBatch');
    if (entry.close) return fail('BATCH_CLOSED', `批次已关闭（${entry.close.status}），不可重开后再记账`, '要记账请开新批次');
    const snapped = verifyFrozenRoots(entry.open.roots || []);
    if (!snapped.ok) return snapped;
    const target = checkPathInRoots('path', params.path, snapped.roots);
    if (!target.ok) return target;
    let oldChecked = null;
    if (params.action === 'rename') {
      oldChecked = checkPathInRoots('oldPath', params.oldPath, snapped.roots);
      if (!oldChecked.ok) return oldChecked;
    }
    const file = eventsPath(home);
    const events = readLedger(file);
    const payload = {
      v: LEDGER_VERSION,
      batchId,
      action: params.action,
      path: target.real,
      oldPath: oldChecked ? oldChecked.real : null,
      tombstone: textOrNull(params.tombstone),
      bytes: bytes == null ? null : bytes,
      sha256: sha256 == null ? null : sha256,
      mtime: mtime == null ? null : mtime,
      taskId: params.taskId === undefined ? (entry.open.taskId ?? null) : tid.taskId,
      gitCommit: gitCommit == null ? null : gitCommit,
    };
    const payloadHash = hash16(payload);
    const eventId = params.eventId != null ? params.eventId.trim() : `e${String(nextSeqOf(events)).padStart(8, '0')}-${crypto.randomBytes(3).toString('hex')}`;
    const dup = events.rows.find((r) => r.kind === 'file_event' && r.batchId === batchId && r.eventId === eventId);
    if (dup) {
      if (dup.payloadHash === payloadHash) return { ok: true, deduped: true, event: dup, path: file, home };
      return fail('EVENT_ID_CONFLICT', `eventId "${eventId}" 在批次 ${batchId} 已用于别的载荷（${dup.payloadHash} ≠ ${payloadHash}）`, '每条变更用自己的稳定 eventId，别复用');
    }
    const row = signRow({
      v: LEDGER_VERSION,
      kind: 'file_event',
      seq: nextSeqOf(events),
      eventId,
      batchId,
      agentKey: entry.open.agentKey,
      sessionId: entry.open.sessionRef.sessionId,
      payloadHash,
      at: new Date().toISOString(),
      ...payload,
      rootId: target.rootId,
      policy: target.policy,
    });
    const repaired = appendRow(file, row);
    return { ok: true, deduped: false, event: row, path: file, home, corruptCount: events.corrupt.length, repairedTruncatedTail: repaired };
  });
}

/** 关一批：记事件数与末位 seq；同 status+evidenceRef 重复调用幂等，换口径再关报冲突。 */
export async function endBatch(params = {}) {
  const extra = unknownFields(params, END_FIELDS);
  if (extra.length) return fail('END_FIELD_NOT_ALLOWED', `endBatch 不接受的字段：${extra.join(', ')}`, `只允许 ${END_FIELDS.join(' / ')}`);
  const batchId = typeof params.batchId === 'string' ? params.batchId.trim() : '';
  if (!batchId) return fail('BATCH_ID_REQUIRED', 'endBatch 需要 batchId');
  if (!BATCH_STATUSES.includes(params.status)) return fail('STATUS_NOT_ALLOWED', `status="${clip(params.status)}" 不在 ${BATCH_STATUSES.join('|')}`, '崩溃恢复用的 interrupted 一般由 sweepInterruptedBatches 代写，调用方也可显式关成 interrupted');
  const evidenceRef = textOrNull(params.evidenceRef);
  const reason = textOrNull(params.reason);
  const home = path.resolve(String(params.home || treeHome()));
  return withTreeWriteLock(home, () => {
    const file = batchesPath(home);
    const ledger = readLedger(file);
    const entry = foldBatches(ledger.rows).get(batchId);
    if (!entry || !entry.open) return fail('BATCH_NOT_FOUND', `批次不存在：${batchId}`);
    if (entry.close) {
      const same = entry.close.status === params.status && (entry.close.evidenceRef || null) === evidenceRef;
      if (same) return { ok: true, alreadyClosed: true, idempotent: true, batch: entry.close, home, path: file };
      return fail('BATCH_CLOSE_CONFLICT', `批次 ${batchId} 已按 ${entry.close.status} 关闭，不能再改成 ${params.status}`, '关闭不可重开；要更正就开一批新的并在 evidenceRef 里指过来');
    }
    const events = readLedger(eventsPath(home));
    const mine = events.rows.filter((r) => r.kind === 'file_event' && r.batchId === batchId);
    const row = signRow({
      v: LEDGER_VERSION,
      kind: 'batch_close',
      seq: nextSeqOf(ledger),
      batchId,
      status: params.status,
      evidenceRef,
      reason,
      eventCount: mine.length,
      lastSeq: mine.length ? mine[mine.length - 1].seq : null,
      openSeq: entry.open.seq,
      corruptEvents: events.corrupt.length,
      at: new Date().toISOString(),
    });
    const repaired = appendRow(file, row);
    return { ok: true, alreadyClosed: false, batch: row, home, path: file, repairedTruncatedTail: repaired };
  });
}

/** 重启后把仍开着的批次标 interrupted：不伪造完成，也只准这一次。 */
export async function sweepInterruptedBatches({ home, reason } = {}) {
  const target = path.resolve(String(home || treeHome()));
  return withTreeWriteLock(target, () => {
    const file = batchesPath(target);
    const ledger = readLedger(file);
    const folded = foldBatches(ledger.rows);
    const events = readLedger(eventsPath(target));
    const interrupted = [];
    let seq = nextSeqOf(ledger);
    for (const [batchId, entry] of folded) {
      if (!entry.open || entry.close) continue;
      const mine = events.rows.filter((r) => r.kind === 'file_event' && r.batchId === batchId);
      const row = signRow({
        v: LEDGER_VERSION,
        kind: 'batch_close',
        seq: seq++,
        batchId,
        status: 'interrupted',
        evidenceRef: null,
        reason: textOrNull(reason) || 'restarted-with-open-batch',
        eventCount: mine.length,
        lastSeq: mine.length ? mine[mine.length - 1].seq : null,
        openSeq: entry.open.seq,
        corruptEvents: events.corrupt.length,
        at: new Date().toISOString(),
      });
      appendRow(file, row);
      interrupted.push(batchId);
    }
    return { ok: true, home: target, path: file, interrupted, corruptCount: ledger.corrupt.length };
  });
}

// ---------- 只读查询 ----------

/** 只读：批次账本。不开锁、不建目录；坏行进 corrupt[]。 */
export function readBatches({ home, batchId, status } = {}) {
  const target = path.resolve(String(home || treeHome()));
  const file = batchesPath(target);
  if (!fs.existsSync(file)) return { ok: true, home: target, path: file, batches: [], corrupt: [], missing: true, stats: { rows: 0, corrupt: 0, open: 0, closed: 0 } };
  const ledger = readLedger(file);
  let batches = [...foldBatches(ledger.rows).entries()].map(([id, entry]) => ({
    batchId: id,
    status: batchStatus(entry),
    agentKey: entry.open ? entry.open.agentKey : null,
    agentRef: entry.open ? entry.open.agentRef : null,
    sessionRef: entry.open ? entry.open.sessionRef : null,
    taskId: entry.open ? entry.open.taskId ?? null : null,
    roots: entry.open ? entry.open.roots : [],
    idempotencyKey: entry.open ? entry.open.idempotencyKey ?? null : null,
    startedAt: entry.open ? entry.open.at : null,
    endedAt: entry.close ? entry.close.at : null,
    eventCount: entry.close ? entry.close.eventCount : null,
    evidenceRef: entry.close ? entry.close.evidenceRef : null,
    open: entry.open || null,
    close: entry.close || null,
  }));
  if (batchId) batches = batches.filter((b) => b.batchId === batchId);
  if (status) batches = batches.filter((b) => b.status === status);
  const open = batches.filter((b) => b.status === 'open').length;
  return {
    ok: true,
    home: target,
    path: file,
    batches,
    corrupt: ledger.corrupt,
    tailTruncated: ledger.tailTruncated,
    stats: { rows: ledger.rows.length, corrupt: ledger.corrupt.length, open, closed: batches.length - open },
  };
}

/** 只读：事件账本。默认限量返回（设计 §2：查询不返回全索引），truncated 如实标。 */
export function readEvents({ home, batchId, action, eventId, afterSeq, limit } = {}) {
  if (afterSeq !== undefined && (!Number.isInteger(afterSeq) || afterSeq < 0)) {
    return fail('AFTER_SEQ_INVALID', 'afterSeq 必须是非负整数', '首屏省略 afterSeq；续屏用上一页的 nextCursor.afterSeq');
  }
  if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0 || limit > MAX_QUERY_LIMIT)) {
    return fail('LIMIT_INVALID', `limit 必须是 1–${MAX_QUERY_LIMIT} 的整数`, '响应有界；用 nextCursor 续页');
  }
  if (action !== undefined && !ACTIONS.includes(action)) return fail('ACTION_NOT_ALLOWED', `action="${clip(action)}" 不在 ${ACTIONS.join('|')}`);
  for (const [key, value] of [['batchId', batchId], ['eventId', eventId]]) {
    if (value !== undefined && (typeof value !== 'string' || !value.trim())) return fail('BAD_INPUT', `${key} 必须是非空字符串`);
  }
  const target = path.resolve(String(home || treeHome()));
  const file = eventsPath(target);
  const cap = limit ?? DEFAULT_QUERY_LIMIT;
  const cursorSeq = afterSeq ?? 0;
  const ledger = fs.existsSync(file) ? readLedger(file) : { ok: true, path: file, rows: [], corrupt: [], missing: true, tailTruncated: false, maxSeq: 0 };
  let rows = ledger.rows.filter((r) => r.kind === 'file_event');
  if (batchId) rows = rows.filter((r) => r.batchId === batchId);
  if (action) rows = rows.filter((r) => r.action === action);
  if (eventId) rows = rows.filter((r) => r.eventId === eventId);
  rows = rows.filter((r) => r.seq > cursorSeq).sort((a, b) => a.seq - b.seq);
  const matched = rows.length;
  const truncated = matched > cap;
  if (truncated) rows = rows.slice(0, cap);
  const nextSeq = truncated && rows.length ? rows[rows.length - 1].seq : null;
  return {
    ok: true,
    home: target,
    path: file,
    events: rows,
    corrupt: ledger.corrupt.slice(0, cap),
    corruptTruncated: ledger.corrupt.length > cap,
    missing: ledger.missing,
    tailTruncated: ledger.tailTruncated,
    truncated,
    nextCursor: nextSeq == null ? null : { afterSeq: nextSeq, limit: cap },
    nextAfterSeq: nextSeq,
    stats: { rows: ledger.rows.length, matched, returned: rows.length, corrupt: ledger.corrupt.length, corruptReturned: Math.min(ledger.corrupt.length, cap), maxSeq: ledger.maxSeq },
  };
}

// ---------------------------------------------------------------- 保留策略（2026-12-15 用户令：暂定 30 天）

/**
 * 账本保留：超过 days 天的批次/事件行按 `at` 过期，manifests 按 mtime 过期。
 * 为什么：scan 常驻后每次变化 = 1 批 + 1 manifest，无上限会单调涨；天数可调（env，缺省 30）。
 * 行内 recHash 是单行完整性（无链），按行裁剪不会破坏其余行；坏行/无 at 的行保留不静默丢。
 */
export function fileEventsRetentionDays(env = process.env) {
  const n = Number(env.AGENT_LINK_FILE_EVENTS_RETENTION_DAYS);
  return Number.isFinite(n) && n > 0 ? n : 30;
}

export function pruneLedger({ home = treeHome(), days = fileEventsRetentionDays(), now = Date.now() } = {}) {
  const cutoff = now - days * 24 * 3600 * 1000;
  const pruneJsonl = (file) => {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { return 0; }
    const keep = [];
    let removed = 0;
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let at = NaN;
      try { at = Date.parse(JSON.parse(line).at); } catch { /* 坏行保留 */ }
      if (Number.isFinite(at) && at < cutoff) { removed += 1; continue; }
      keep.push(line);
    }
    if (removed) {
      const tmp = `${file}.prune.tmp`;
      fs.writeFileSync(tmp, keep.join('\n') + (keep.length ? '\n' : ''));
      fs.renameSync(tmp, file);
    }
    return removed;
  };
  const removedEvents = pruneJsonl(eventsPath(home));
  const removedBatches = pruneJsonl(batchesPath(home));
  let removedManifests = 0;
  const mdir = path.join(ledgerDir(home), 'manifests');
  try {
    for (const f of fs.readdirSync(mdir)) {
      const p = path.join(mdir, f);
      try {
        const st = fs.statSync(p);
        if (st.isFile() && st.mtimeMs < cutoff) { fs.unlinkSync(p); removedManifests += 1; }
      } catch { /* 并发/权限：跳过 */ }
    }
  } catch { /* 无 manifests 目录 */ }
  return { ok: true, days, cutoff: new Date(cutoff).toISOString(), removedEvents, removedBatches, removedManifests };
}
