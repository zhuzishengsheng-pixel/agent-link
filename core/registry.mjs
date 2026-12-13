// 通用注册表：任何 Agent 接进 MCP 后自报家门，而不是写死实例路径。
// 复用 ~/.agent-link/registry.json 的 {instances:{}} 结构，mesh.mjs 仍能读。
// 被动 CRUD：只在被调用时读盘/写盘，无定时器、无巡检。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// SuperAgent 角色：权威在 registry 的 instances.<name>.role（按实例）；
// manifest.role 只是每 harness 的默认值，冲突时 registry 胜；都没有按 member。
export const ROLES = Object.freeze(['super_agent', 'member']);

export function isRole(v) {
  return v === 'super_agent' || v === 'member';
}

/** 角色解析（纯函数）：registry 已登记的有效值 > manifest 默认值 > member。 */
export function resolveRole(registryRole, manifestRole) {
  if (isRole(registryRole)) return { role: registryRole, roleSource: 'registry' };
  if (isRole(manifestRole)) return { role: manifestRole, roleSource: 'manifest' };
  return { role: 'member', roleSource: 'default' };
}

export function homeDir() {
  return process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link');
}

export function registryPath(home = homeDir()) {
  return path.join(home, 'registry.json');
}

// id 直接拼进文件名/键，边界校验：挡掉 ../ 与任何路径分隔符，保留汉字。
export function badName(name) {
  return typeof name !== 'string' || !name || name.includes('..') || /[\\/]/.test(name) || !/^[\p{L}\p{N}-]+$/u.test(name)
    || PLACEHOLDER_SET.has(String(name).toLowerCase());
}

export function badAppInstall(value) {
  return typeof value !== 'string' || value.includes('..') || /[\\/]/.test(value) || /[\x00-\x1f]/.test(value);
}

export const PLACEHOLDER_IDENTITIES = Object.freeze(['', 'anonymous', 'anon', 'anonym', 'unknown', 'unspecified', 'unregistered', 'none', 'null', 'undefined', 'n/a', 'na', '?', '???']);
const PLACEHOLDER_SET = new Set(PLACEHOLDER_IDENTITIES.map((s) => s.toLowerCase()));

export function isStableIdentity(value) {
  if (typeof value !== 'string' || value.length > 200) return false;
  const text = value.trim();
  if (PLACEHOLDER_SET.has(text.toLowerCase())) return false;
  // Human evidence uses the established human:<actor> form; its actor must still be real.
  if (text.toLowerCase().startsWith('human:')) return isStableIdentity(text.slice(6));
  return text.length > 0 && !/[\x00-\x1f]/.test(text);
}

export function actorError(who) {
  return fail('IDENTITY_REQUIRED', `匿名或占位身份不能写活树：${String(who ?? '')}`, 'MCP 先 link_register；CLI 传 --by 或设置 AGENT_LINK_INSTANCE_NAME（并与已注册会话一致）');
}

/** Read-only verification. A declared configuration row is not a registered identity. */
export function resolveRegisteredActor({ name, sessionId = null, requireSession = false, home } = {}) {
  const reg = readRegistry(home);
  const actor = typeof name === 'string' ? name.trim() : '';
  if (!isStableIdentity(actor) || badName(actor)) return { ok: false, error: actorError(actor) };
  const entry = reg.instances[actor];
  if (!entry || !entry.reportedAt || entry.source === 'declared' || !['mcp-register', 'link-report'].includes(entry.source)) {
    return { ok: false, error: { code: 'IDENTITY_NOT_REGISTERED', message: `实例未注册：${actor}`, next: '先 link_register；配置声明不能冒充已注册身份' } };
  }
  if (!requireSession) return { ok: true, name: actor, sessionId: null, entry, source: 'registry' };
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  const session = sessionEntriesFromEntry(entry).find((s) => s.sessionId === sid);
  if (!isStableIdentity(sid) || PLACEHOLDER_SET.has(sid.toLowerCase()) || !session || entry.source !== 'mcp-register') {
    return { ok: false, error: { code: 'SESSION_NOT_REGISTERED', message: `实例 ${actor} 的会话未注册：${sid || '(缺失)'}`, next: 'link_register 同时提供 name 与真实 sessionId' } };
  }
  return { ok: true, name: actor, sessionId: sid, entry, session, source: 'registry' };
}

/** CLI: explicit --by or environment identity must resolve to a genuine registration. */
export function resolveCliActor({ by, env = process.env, requireSession = false } = {}) {
  const name = typeof by === 'string' && by.trim() ? by.trim() : String(env.AGENT_LINK_INSTANCE_NAME || '').trim();
  const sessionId = typeof env.AGENT_LINK_SESSION_ID === 'string' ? env.AGENT_LINK_SESSION_ID.trim() : null;
  return resolveRegisteredActor({ name, sessionId, requireSession });
}

function fail(code, message, next) {
  return { ok: false, error: { code, message, next: next || null } };
}

function readRegistry(home = homeDir()) {
  try {
    const j = JSON.parse(fs.readFileSync(registryPath(home), 'utf8'));
    return { instances: (j && j.instances) || {} };
  } catch { return { instances: {} }; }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// 多个实例同一秒自注册时，Windows 的 rename 会被对方短暂占用，报 EPERM/EBUSY；
// 退避重试比让调用方失败更对——注册是幂等的。
function writeAtomic(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  let lastErr = null;
  for (let i = 0; i < 8; i++) {
    try { fs.renameSync(tmp, p); return; }
    catch (e) {
      lastErr = e;
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) break;
      sleepSync(10 * 2 ** i);
    }
  }
  try { fs.unlinkSync(tmp); } catch { /* 已被别人清掉 */ }
  throw lastErr;
}

const LOCK_STALE_MS = 10000;

function acquireLock(timeoutMs = 3000) {
  const lp = `${registryPath()}.lock`;
  fs.mkdirSync(path.dirname(lp), { recursive: true });
  const start = Date.now();
  for (let attempt = 0; ; attempt++) {
    try {
      const fd = fs.openSync(lp, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      fs.closeSync(fd);
      return { held: true, path: lp };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let stale = false;
      try { stale = Date.now() - fs.statSync(lp).mtimeMs > LOCK_STALE_MS; } catch { continue; }
      if (stale) { try { fs.unlinkSync(lp); } catch { /* 别人先清了 */ } continue; }
      if (Date.now() - start > timeoutMs) return { held: false, path: lp };
      sleepSync(Math.min(10 * (attempt + 1), 120));
    }
  }
}

function releaseLock(lock) {
  if (lock && lock.held) { try { fs.unlinkSync(lock.path); } catch { /* 已被接管 */ } }
}

// 读-改-写整体加锁：避免两个实例各自读到旧快照后互相覆盖（丢 entry 比 EPERM 更难查）。
function withRegistryLocked(fn) {
  const lock = acquireLock();
  try { return fn(readRegistry()); }
  finally { releaseLock(lock); }
}

/**
 * Agent 自注册。name 是它在 hub 里的唯一身份；其余字段都是它自己声明的。
 * reach：可选，告诉别人怎么回调它（native 端口/会话/URL 都行，hub 不解释，只转交）。
 * sessionId：会话级 endpoint 的会话 id。同一 name 下允许多个 session，逐条累积，不互相覆盖；
 *   旧字段 session（管理会话 id）语义不变。
 * wakeTarget：可选，属于某个会话；该会话被叫醒时用这个目标（桥的 sessionId）。缺省=sessionId。
 *   它只是唤醒地址，不是业务完成状态；不传就保留旧值，传 '' / null 清掉自定义目标。
 * role：可选，super_agent / member。写进 instances.<name>.role；省略=保留旧值，null=显式清空。
 *   非法值整体拒绝（BAD_ROLE），不静默改写。有效值缺省按 member。
 */
export function registerAgent({ name, kind = null, displayName = null, capabilities = null, reach = null, session = null, sessionId = null, sessionEpoch = null, port = null, note = null, wakeTarget = undefined, role = undefined, appInstall = undefined } = {}) {
  if (badName(name)) return fail('BAD_INPUT', `非法实例名：${String(name)}`, 'name 只能用字母/数字/汉字/连字符，不含路径分隔符');
  if (appInstall !== undefined && typeof appInstall !== 'string') return fail('BAD_INPUT', 'appInstall 必须是字符串', 'appInstall: "Qoder.exe"');
  const install = typeof appInstall === 'string' ? appInstall.trim() : '';
  if (install && badAppInstall(install)) return fail('BAD_INPUT', `非法 appInstall：${String(appInstall)}`, 'appInstall 不能含路径分隔符、.. 或控制字符');
  if (capabilities != null && !Array.isArray(capabilities)) return fail('BAD_INPUT', 'capabilities 必须是字符串数组', 'capabilities: ["coding","review"]');
  if (role !== undefined && role !== null && !isRole(role)) {
    return fail('BAD_ROLE', `非法 role：${String(role)}`, `role 只能是 ${ROLES.join('|')}；省略则保留旧值（有效值缺省 member）`);
  }
  let sid = null;
  if (sessionId != null && sessionId !== '') {
    if (typeof sessionId !== 'string') return fail('BAD_INPUT', 'sessionId 必须是字符串', 'sessionId: "<真实会话 id>"');
    sid = sessionId.trim();
    if (!isStableIdentity(sid)) {
      return fail('BAD_INPUT', `非法 sessionId：${String(sessionId)}`, 'sessionId 必须非空且不是匿名/占位值');
    }
  }
  let wt;
  if (wakeTarget !== undefined) {
    if (!sid) return fail('BAD_INPUT', 'wakeTarget 属于某个会话，必须同时提供 sessionId', '先带 sessionId 登记会话，再声明它的 wakeTarget');
    if (wakeTarget === null || wakeTarget === '') wt = null;
    else if (typeof wakeTarget !== 'string') return fail('BAD_INPUT', 'wakeTarget 必须是字符串', 'wakeTarget: "<该会话的唤醒目标>"');
    else {
      wt = wakeTarget.trim();
      if (!isStableIdentity(wt)) {
        return fail('BAD_INPUT', `非法 wakeTarget：${String(wakeTarget)}`, 'wakeTarget 必须是非空、非占位身份的字符串；省略则缺省用 sessionId');
      }
    }
  }
  const entry = withRegistryLocked((reg) => {
    const prev = reg.instances[name] || {};
    // capabilities 取并集：同一实例可能有多个进程各自声明能力（MCP server 长驻 + CLI 临时调用），
    // 后写者是"补充"而不是"覆盖"——实测 2026-12-11：CLI 重注册把 MCP 声明的 4 个能力整组清空。
    const mergedCapabilities = capabilities
      ? [...new Set([...(Array.isArray(prev.capabilities) ? prev.capabilities : []), ...capabilities])]
      : (prev.capabilities || []);
    const e = {
      ...prev,
      kind: kind || prev.kind || 'agent',
      displayName: displayName || prev.displayName || name,
      capabilities: mergedCapabilities,
      ...(install ? { appInstall: install } : {}),
      reach: reach ?? prev.reach ?? null,
      session: session ?? prev.session ?? null,
      port: port != null ? Number(port) : (prev.port ?? null),
      // 自注册即「活」：清掉 declare 留下的「配置就绪」note，绝不把声明态伪装成自注册态。
      note: note || null,
      reportedAt: new Date().toISOString(),
      source: 'mcp-register',
      // role 只在显式传入时改写；省略保留 prev.role（null=已显式清空，有效值按 member）。
      ...(role !== undefined ? { role } : {}),
    };
    if (sid) {
      const prevSessions = prev.sessions && typeof prev.sessions === 'object' && !Array.isArray(prev.sessions) ? prev.sessions : {};
      const at = new Date().toISOString();
      e.sessions = {
        ...prevSessions,
        [sid]: {
          sessionId: sid,
          epoch: sessionEpoch == null ? (prevSessions[sid] && prevSessions[sid].epoch) ?? null : String(sessionEpoch),
          capabilities: capabilities || prev.capabilities || [],
          // 只登记唤醒目标；null=未声明，读侧按 sessionId 兜底。
          wakeTarget: wakeTarget !== undefined ? wt : ((prevSessions[sid] && prevSessions[sid].wakeTarget) || null),
          registeredAt: (prevSessions[sid] && prevSessions[sid].registeredAt) || at,
          updatedAt: at,
        },
      };
    }
    reg.instances[name] = e;
    writeAtomic(registryPath(), reg);
    return e;
  });
  return { ok: true, name, entry, path: registryPath() };
}

function sessionEntriesFromEntry(entry) {
  const out = [];
  const seen = new Set();
  const add = (sessions, memberId = null) => {
    if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions)) return;
    for (const [sid, value] of Object.entries(sessions)) {
      if (!sid || seen.has(sid) || !value || typeof value !== 'object') continue;
      seen.add(sid);
      out.push({
        sessionId: sid,
        epoch: value.epoch ?? null,
        wakeTarget: typeof value.wakeTarget === 'string' && value.wakeTarget ? value.wakeTarget : null,
        capabilities: Array.isArray(value.capabilities) ? value.capabilities : [],
        registeredAt: value.registeredAt ?? null,
        updatedAt: value.updatedAt ?? null,
        memberId,
      });
    }
  };
  add(entry && entry.sessions);
  const members = entry && entry.members;
  if (members && typeof members === 'object' && !Array.isArray(members)) {
    for (const [memberId, member] of Object.entries(members)) add(member && member.sessions, memberId);
  }
  return out;
}

/** 读一个实例登记过的会话 id 列表（含 members；只读，不存在就是空表）。 */
export function agentSessions(name) {
  if (badName(name)) return [];
  return sessionEntriesFromEntry(readRegistry().instances[name]).map((s) => s.sessionId);
}

/** 读一个实例登记过的会话明细（含 members；只读，wakeTarget 原样返回，null=未声明）。 */
export function agentSessionEntries(name) {
  if (badName(name)) return [];
  return sessionEntriesFromEntry(readRegistry().instances[name]);
}

/**
 * 配置即声明：把「会接入、但还没自注册」的实例登记进 registry（source:'declared'）。
 *  - 只写名字/类型/displayName/reach/note；不伪造 session/port，也不写 reportedAt（面板据此显示「已声明·未注册」）。
 *  - 已有 mcp-register 记录的实例一律跳过，绝不用声明覆盖真实自注册。
 *  - 幂等：内容没变就不写盘（连 declaredAt 都保留首次值）。
 */
export function declareAgent({ name, kind = null, displayName = null, capabilities = null, reach = null, note = null } = {}) {
  if (badName(name)) return fail('BAD_INPUT', `非法实例名：${String(name)}`, 'name 只能用字母/数字/汉字/连字符，不含路径分隔符');
  if (capabilities != null && !Array.isArray(capabilities)) return fail('BAD_INPUT', 'capabilities 必须是字符串数组', 'capabilities: ["coding","review"]');
  return withRegistryLocked((reg) => {
    const prev = reg.instances[name];
    if (prev && prev.source === 'mcp-register') {
      return { ok: true, skipped: true, reason: 'mcp-register', name, path: registryPath() };
    }
    const entry = {
      ...(prev || {}),
      kind: kind || (prev && prev.kind) || 'agent',
      displayName: displayName || (prev && prev.displayName) || name,
      capabilities: capabilities || (prev && prev.capabilities) || [],
      reach: reach ?? (prev && prev.reach) ?? null,
      note: note ?? (prev && prev.note) ?? null,
      reportedAt: null,
      declaredAt: (prev && prev.declaredAt) || new Date().toISOString(),
      source: 'declared',
    };
    // 声明绝不新建 session/port 字段（没有就是没有）；prev 里已有的原样保留。
    if (!prev || !Object.prototype.hasOwnProperty.call(prev, 'session')) delete entry.session;
    if (!prev || !Object.prototype.hasOwnProperty.call(prev, 'port')) delete entry.port;
    const changed = !prev || ['kind', 'displayName', 'reach', 'note', 'reportedAt', 'source', 'declaredAt'].some((k) => (prev[k] ?? null) !== (entry[k] ?? null))
      || JSON.stringify(prev.capabilities || []) !== JSON.stringify(entry.capabilities || []);
    if (!changed) return { ok: true, name, entry: prev, unchanged: true, path: registryPath() };
    reg.instances[name] = entry;
    writeAtomic(registryPath(), reg);
    return { ok: true, name, entry, declared: true, path: registryPath() };
  });
}

/**
 * 其它入口（link report 等）改 registry 的公共通路：同样在锁内读-改-写。
 * patchFn 收到旧 entry，返回新 entry（返回 null/undefined 表示不改）。
 * 未显式改 role 的 patch 一律保留已登记 role——顺手抹掉角色会让 SuperAgent 绑定无声丢失。
 */
export function updateRegistryEntry(name, patchFn) {
  if (badName(name)) return fail('BAD_INPUT', `非法实例名：${String(name)}`, 'name 只能用字母/数字/汉字/连字符，不含路径分隔符');
  return withRegistryLocked((reg) => {
    const prev = reg.instances[name] || {};
    const next = patchFn(prev) || prev;
    if (next && typeof next === 'object'
      && !Object.prototype.hasOwnProperty.call(next, 'role')
      && Object.prototype.hasOwnProperty.call(prev, 'role')) {
      next.role = prev.role;
    }
    reg.instances[name] = next;
    writeAtomic(registryPath(), reg);
    return { ok: true, name, entry: next, path: registryPath() };
  });
}

// 存活期只做读侧判定：超过该年龄的登记不再算「新鲜」，但不删除、不改写条目。
// reportedAt 只在 mcp-register/link-report 时刷新，故默认取宽（7 天），可用 env 覆盖。
export const PEER_STALE_MS = Number(process.env.AGENT_LINK_PEER_STALE_MS) > 0
  ? Number(process.env.AGENT_LINK_PEER_STALE_MS)
  : 7 * 24 * 60 * 60 * 1000;

function peerLiveness(entry, now, staleAfterMs) {
  const lastSeenAt = (entry && (entry.reportedAt || entry.declaredAt)) || null;
  const ms = lastSeenAt ? Date.parse(lastSeenAt) : NaN;
  if (!Number.isFinite(ms)) return { lastSeenAt, ageMs: null, stale: null };
  const ageMs = Math.max(0, now - ms);
  return { lastSeenAt, ageMs, stale: ageMs > staleAfterMs };
}

/**
 * 列全部实例。默认带出角色三件套：
 *   role=有效角色（registry > manifest > member），roleSource=证据来源，
 *   registryRole=磁盘原值（可能是 null/历史脏值），manifestRole=匹配到的 harness 默认值。
 * manifestRoleOf(name, entry) 由调用方注入（registry 不读 manifest，避免层次倒挂）。
 * liveness 只读：{ lastSeenAt, ageMs, stale }；stale=null 表示无时间戳可判，不臆断。
 */
export function listPeers({ manifestRoleOf, now = Date.now(), staleAfterMs = PEER_STALE_MS } = {}) {
  const reg = readRegistry();
  const peers = Object.entries(reg.instances).map(([name, e]) => {
    const manifestRole = typeof manifestRoleOf === 'function' ? manifestRoleOf(name, e) : null;
    const effective = resolveRole(e.role, manifestRole);
    return {
      name,
      kind: e.kind ?? null,
      displayName: e.displayName ?? name,
      capabilities: Array.isArray(e.capabilities) ? e.capabilities : [],
      reach: e.reach ?? null,
      session: e.session ?? null,
      sessions: sessionEntriesFromEntry(e).map((s) => s.sessionId),
      port: e.port ?? null,
      note: e.note ?? null,
      role: effective.role,
      roleSource: effective.roleSource,
      registryRole: e.role ?? null,
      manifestRole: isRole(manifestRole) ? manifestRole : null,
      reportedAt: e.reportedAt ?? null,
      declaredAt: e.declaredAt ?? null,
      source: e.source ?? null,
      liveness: peerLiveness(e, now, staleAfterMs),
    };
  });
  return { ok: true, peers, total: peers.length, path: registryPath(), staleAfterMs };
}