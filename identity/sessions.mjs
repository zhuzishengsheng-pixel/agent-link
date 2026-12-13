// 会话目录：把「实例名」映射到宿主应用的会话数据库，只读列出会话。
//   - 实例 → 安装（appInstall）→ DB 路径：只用 registry 登记 + 名字兜底表 + 显式 env 覆盖；
//     映射不出来就如实说「不可用/为什么」，绝不扫全盘猜路径。
//   - 所有 DB 一律 node:sqlite 只读打开（readOnly），读失败给 DB_ERROR，绝不抛给调用方。
//   - 无定时器、无轮询、不打印任何 token；不写任何宿主 DB。
//
// 成功形状（listSessionsFor）：
//   { ok:true, instance, kind, appInstall, dbPath, managementSession, selected,
//     canCreate:false, createBlockedReason, observe:{mode,manifestId,transportId,adapter},
//     sessions:[{id,title,kind,cwd,archived,status,updatedAt,updatedAtMs,isManagement}] }
//   observe 只是来源标注：观察由 manifest 声明的适配器读宿主库完成，router 不做通用观察分发。
// 失败形状：{ ok:false, instance, error:{ code, message, next } }
//
// env：
//   AGENT_LINK_QODER_DBS   JSON 对象，覆盖「安装名或实例名 → DB 路径」，例 {"Qoder CN.exe":"C:/x/main.sqlite"}
//   AGENT_LINK_WB_DB       WorkBuddy DB 路径（等价于 AGENT_LINK_QODER_DBS 里写 WorkBuddy.exe）
//   AGENT_LINK_BRIDGE_CONFIG  首选 bridge-config.json（只读，用来解析管理会话）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { homeDir, registryPath, updateRegistryEntry } from '#core/registry.mjs';
import { loadHarnessManifests, observeRoute } from '#protocol/harness-registry.mjs';

// 宿主持有 chat.createSession，但桥插件没授权/路由：能力缺口如实登记，绝不伪造创建成功。
export const CREATE_BLOCKED_REASON = '宿主持有 chat.createSession API，但 session-bridge 插件没有授权/路由（需桥 v2 + 重启实例）';
export const CREATE_BLOCKED = Object.freeze({
  ok: false,
  error: {
    code: 'BRIDGE_CAPABILITY',
    message: '该实例的桥没有开放新建会话路由（宿主 chat.createSession 存在但插件未授权）',
    next: '先用「指定现有会话为管理会话」；桥 v2 落地后才能一键新建',
  },
});

// 安装 → 宿主库。appDir 是 %APPDATA% 下的应用目录；workbuddy 走 ~/.workbuddy/workbuddy.db。
const INSTALL_DB = Object.freeze({
  'Qoder CN.exe': { kind: 'qoder', appDir: 'com.qodercn.app.stable', table: 'chat_sessions' },
  'Qoder.exe': { kind: 'qoder', appDir: 'com.qoder.app.stable', table: 'chat_sessions' },
  'WorkBuddy.exe': { kind: 'workbuddy', appDir: null, table: 'sessions' },
});

// appInstall 的常见写法（bridge-config 里写的是 qoder / qoder-cn；注册表按 exe 名写）。只认这些别名，不做模糊猜。
const INSTALL_ALIASES = new Map([
  ['qoder cn.exe', 'Qoder CN.exe'], ['qoder-cn', 'Qoder CN.exe'], ['qodercn', 'Qoder CN.exe'],
  ['qoder cn', 'Qoder CN.exe'], ['com.qodercn.app.stable', 'Qoder CN.exe'],
  ['qoder.exe', 'Qoder.exe'], ['qoder', 'Qoder.exe'], ['qoder-intl', 'Qoder.exe'],
  ['qoder international', 'Qoder.exe'], ['com.qoder.app.stable', 'Qoder.exe'],
  ['workbuddy.exe', 'WorkBuddy.exe'], ['workbuddy', 'WorkBuddy.exe'], ['work buddy', 'WorkBuddy.exe'],
]);

// 老条目没有 appInstall 时不兜底：安装名由实例自己注册时提供，代码不内置任何实例名。
export const NAME_FALLBACK_INSTALL = Object.freeze({});

// 遗留桥配置：只在显式给出 AGENT_LINK_LEGACY_BRIDGE_CONFIG 时参与，不内置任何本机路径。
const LEGACY_BRIDGE_CONFIG = process.env.AGENT_LINK_LEGACY_BRIDGE_CONFIG || null;
const SESSION_LIMIT_DEFAULT = 500;

function fail(instance, code, message, next) {
  return { ok: false, instance: instance ?? null, error: { code, message, next: next || null } };
}

function canonicalInstall(v) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (!t) return null;
  if (Object.prototype.hasOwnProperty.call(INSTALL_DB, t)) return t;
  return INSTALL_ALIASES.get(t.toLowerCase()) || null;
}

function roamingRoot() {
  if (process.env.APPDATA && process.env.APPDATA.trim()) return process.env.APPDATA.trim();
  if (process.platform === 'win32') return path.join(os.homedir(), 'AppData', 'Roaming');
  return null;
}

// env 覆盖每调用一次重读（测试会换 env，不缓存在模块级）。
function readEnvOverrides() {
  const raw = process.env.AGENT_LINK_QODER_DBS;
  if (raw == null || !String(raw).trim()) return { map: {}, error: null };
  try {
    const j = JSON.parse(raw);
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('必须是 JSON 对象');
    return { map: j, error: null };
  } catch (e) {
    return {
      map: {},
      error: {
        code: 'BAD_INPUT',
        message: `环境变量 AGENT_LINK_QODER_DBS 不是合法 JSON 对象：${String((e && e.message) || e).slice(0, 120)}`,
        next: '形如 {"Qoder CN.exe":"C:/Users/你/AppData/Roaming/com.qodercn.app.stable/main.sqlite"}',
      },
    };
  }
}

function resolveDbPath(instanceName, appInstall, opts, env) {
  const maps = [];
  if (opts.dbOverrides && typeof opts.dbOverrides === 'object' && !Array.isArray(opts.dbOverrides)) maps.push(opts.dbOverrides);
  maps.push(env.map);
  for (const m of maps) {
    for (const key of [instanceName, appInstall]) {
      const v = m[key];
      if (typeof v === 'string' && v.trim()) return path.resolve(v.trim());
    }
  }
  const d = INSTALL_DB[appInstall];
  if (d.kind === 'workbuddy') {
    if (typeof opts.wbDb === 'string' && opts.wbDb.trim()) return path.resolve(opts.wbDb.trim());
    if (process.env.AGENT_LINK_WB_DB && process.env.AGENT_LINK_WB_DB.trim()) return path.resolve(process.env.AGENT_LINK_WB_DB.trim());
    return path.join(os.homedir(), '.workbuddy', 'workbuddy.db');
  }
  const root = roamingRoot();
  if (!root) return null; // 非 Windows 且没给覆盖：路径不可知，如实报告
  return path.join(root, d.appDir, 'main.sqlite');
}

/**
 * 实例 → 安装/数据库。纯映射 + 存在性检查，不打开 DB、不写盘。
 * @returns {{kind:string|null, appInstall:string|null, dbPath:string|null, reason:null|{code,message,next}}}
 *   reason 为 null 表示可用；非 null 时 dbPath 可能仍有值（如文件不存在）。
 */
export function appInstallFor(instanceName, entry = null, opts = {}) {
  const name = typeof instanceName === 'string' ? instanceName.trim() : '';
  const self = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
  if (!name) {
    return { kind: null, appInstall: null, dbPath: null, reason: { code: 'BAD_INPUT', message: '缺少实例名', next: 'appInstallFor("win-sec", registryEntry)' } };
  }
  const env = readEnvOverrides();
  const explicitRaw = typeof self.appInstall === 'string' ? self.appInstall.trim() : '';
  const explicit = canonicalInstall(self.appInstall);
  const fallback = canonicalInstall(NAME_FALLBACK_INSTALL[name] || null);
  const appInstall = explicit || fallback || null;
  const kind = appInstall ? INSTALL_DB[appInstall].kind : (typeof self.kind === 'string' && self.kind.trim() ? self.kind.trim() : null);

  if (!appInstall) {
    const reason = explicitRaw
      ? {
        code: 'NO_APP_DB',
        message: `实例 ${name} 登记的 appInstall=${explicitRaw} 不认识，无法定位会话数据库`,
        next: '把 appInstall 改成 Qoder CN.exe / Qoder.exe / WorkBuddy.exe，或用 AGENT_LINK_QODER_DBS 显式给出 DB 路径',
      }
      : {
        code: 'NO_APP_DB',
        message: `实例 ${name} 没有 appInstall 登记，也不在本机名字兜底表里，无法定位会话数据库`,
        next: '在该实例注册/声明时带上 appInstall（Qoder CN.exe / Qoder.exe / WorkBuddy.exe）',
      };
    return { kind, appInstall: null, dbPath: null, reason };
  }

  if (env.error) return { kind, appInstall, dbPath: null, reason: env.error };

  const dbPath = resolveDbPath(name, appInstall, opts, env);
  if (!dbPath) {
    return {
      kind, appInstall, dbPath: null,
      reason: {
        code: 'NO_APP_DB',
        message: `本机是 ${process.platform}，${appInstall} 的默认数据库路径不可知`,
        next: '用 AGENT_LINK_QODER_DBS 指定该安装的 DB 路径（只读打开）',
      },
    };
  }
  if (!fs.existsSync(dbPath)) {
    return {
      kind, appInstall, dbPath,
      reason: {
        code: 'NO_APP_DB',
        message: `会话数据库不存在：${dbPath}`,
        next: '确认该应用已安装并至少启动过一次；或核对 appInstall 是否指到了另一侧安装',
      },
    };
  }
  return { kind, appInstall, dbPath, reason: null };
}

function readRegistryInstances(p) {
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const inst = j && j.instances;
    return inst && typeof inst === 'object' && !Array.isArray(inst) ? inst : {};
  } catch { return {}; }
}

function bridgeConfigCandidates(opts = {}) {
  if (opts.bridgeConfigPath) return [opts.bridgeConfigPath];
  const out = [];
  if (process.env.AGENT_LINK_BRIDGE_CONFIG && process.env.AGENT_LINK_BRIDGE_CONFIG.trim()) out.push(process.env.AGENT_LINK_BRIDGE_CONFIG.trim());
  out.push(path.join(homeDir(), 'bridge-config.json'));
  if (LEGACY_BRIDGE_CONFIG) out.push(LEGACY_BRIDGE_CONFIG);
  return out;
}

// 管理会话解析顺序：registry entry.managementSession → bridge-config 里 instances[name].managementSession → null。
function resolveManagementSession(instance, entry, opts = {}) {
  const own = entry && entry.managementSession;
  if (typeof own === 'string' && own.trim()) return own.trim();
  for (const p of bridgeConfigCandidates(opts)) {
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      const v = j && j.instances && j.instances[instance] && j.instances[instance].managementSession;
      if (typeof v === 'string' && v.trim()) return v.trim();
    } catch { /* 这个候选没有/读不了，试下一个；不猜 */ }
  }
  return null;
}

function stateFilePath(opts = {}) {
  return opts.statePath || path.join(homeDir(), 'client-state.json');
}

function resolveSelected(instance, opts = {}) {
  try {
    const j = JSON.parse(fs.readFileSync(stateFilePath(opts), 'utf8'));
    const v = j && j.sessions && j.sessions[instance] && j.sessions[instance].sessionId;
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  } catch { return null; }
}

function columnNames(db, table) {
  try {
    return db.prepare('select name from pragma_table_info(?)').all(table).map((r) => String(r.name));
  } catch { return []; }
}

function toMs(v) {
  if (v == null) return null;
  if (typeof v === 'bigint') return toMs(Number(v));
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e11 && v > 1e8 ? Math.round(v * 1000) : Math.round(v);
  const s = String(v).trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return toMs(Number(s));
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

function shapeRow({ id, title, kind, cwd, archived, status, updatedAtMs, managementSession }) {
  const ms = toMs(updatedAtMs);
  return {
    id: id == null ? null : String(id),
    title: title == null || String(title).trim() === '' ? null : String(title),
    kind: kind == null ? null : String(kind),
    cwd: cwd == null ? null : String(cwd),
    archived: Boolean(archived),
    status: status == null ? null : String(status),
    updatedAt: ms == null ? null : new Date(ms).toISOString(),
    updatedAtMs: ms,
    isManagement: Boolean(id != null && managementSession && String(id) === managementSession),
  };
}

function readQoderRows(db, cols, managementSession) {
  const want = ['session_id', 'title', 'session_kind', 'cwd', 'archived', 'archived_at', 'deleted_at', 'updated_at'];
  const sel = want.filter((c) => cols.includes(c));
  if (!sel.includes('session_id')) throw new Error('chat_sessions 里没有 session_id 列，表结构不认识');
  const order = cols.includes('updated_at') ? ' order by updated_at desc' : '';
  const rows = db.prepare(`select ${sel.map((c) => `"${c}"`).join(',')} from chat_sessions${order}`).all();
  return rows.map((r) => {
    const archived = Boolean(r.archived) || r.deleted_at != null || r.archived_at != null;
    return shapeRow({
      id: r.session_id,
      title: r.title,
      kind: r.session_kind ?? null,
      cwd: r.cwd ?? null,
      archived,
      status: archived ? 'archived' : 'active',
      updatedAtMs: r.updated_at ?? null,
      managementSession,
    });
  });
}

function readWorkbuddyRows(db, cols, managementSession) {
  const want = ['id', 'title', 'custom_title', 'status', 'cwd', 'deleted_at', 'updated_at'];
  const sel = want.filter((c) => cols.includes(c));
  if (!sel.includes('id')) throw new Error('sessions 里没有 id 列，表结构不认识');
  const order = cols.includes('updated_at') ? ' order by updated_at desc' : '';
  const rows = db.prepare(`select ${sel.map((c) => `"${c}"`).join(',')} from sessions${order}`).all();
  return rows.map((r) => {
    const archived = r.deleted_at != null || String(r.status || '') === 'archived';
    return shapeRow({
      id: r.id,
      title: r.title || r.custom_title || null,
      kind: null,                    // WorkBuddy 没有 session_kind 概念，不硬编
      cwd: r.cwd ?? null,
      archived,
      status: archived ? 'archived' : (r.status ?? 'active'),
      updatedAtMs: r.updated_at ?? null,
      managementSession,
    });
  });
}

function readSessionsFromDb(ai, { includeArchived, limit, managementSession }) {
  const db = new DatabaseSync(ai.dbPath, { readOnly: true });
  try {
    const d = INSTALL_DB[ai.appInstall];
    const cols = columnNames(db, d.table);
    if (!cols.length) throw new Error(`数据库里没有 ${d.table} 表（${ai.dbPath}）`);
    const rows = d.kind === 'workbuddy' ? readWorkbuddyRows(db, cols, managementSession) : readQoderRows(db, cols, managementSession);
    const kept = includeArchived ? rows : rows.filter((r) => !r.archived);
    kept.sort((a, b) => {
      const ta = a.updatedAtMs == null ? -Infinity : a.updatedAtMs;
      const tb = b.updatedAtMs == null ? -Infinity : b.updatedAtMs;
      if (ta !== tb) return tb - ta;               // 降序
      return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
    });
    return kept.slice(0, limit);
  } finally {
    try { db.close(); } catch { /* 已关 */ }
  }
}

/**
 * 列某实例的会话（只读）。永不抛：任何读失败都折成 {ok:false,error:{code:...}}。
 * opts: { includeArchived, limit, registryPath, statePath, dbOverrides, wbDb, bridgeConfigPath }
 */
// 观察来源（只读）：manifest 的 observe 由适配器负责；标注不上就如实 none，不猜。
function observeOf(name, kind, manifests) {
  try {
    return observeRoute({ manifests: manifests || loadHarnessManifests().manifests, instance: { name, kind: kind || null } });
  } catch { return { ok: false, mode: 'none', code: 'MANIFEST_LOAD_FAILED' }; }
}

export async function listSessionsFor(instanceName, opts = {}) {
  const instance = typeof instanceName === 'string' ? instanceName.trim() : '';
  if (!instance) return fail(null, 'BAD_INPUT', '缺少实例名', 'GET /api/sessions?instance=<名>');

  const instances = readRegistryInstances(opts.registryPath || registryPath());
  if (!Object.prototype.hasOwnProperty.call(instances, instance)) {
    return fail(instance, 'UNKNOWN_INSTANCE', `本机 registry 里没有实例：${instance}`, '先让该实例自报家门（link_register / link report）；或 GET /api/peers 看现有实例');
  }
  const entry = instances[instance] && typeof instances[instance] === 'object' && !Array.isArray(instances[instance]) ? instances[instance] : {};

  const ai = appInstallFor(instance, entry, opts);
  if (ai.reason) return fail(instance, ai.reason.code, ai.reason.message, ai.reason.next);

  const managementSession = resolveManagementSession(instance, entry, opts);
  const includeArchived = opts.includeArchived === true;
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : SESSION_LIMIT_DEFAULT;

  let sessions;
  try {
    sessions = readSessionsFromDb(ai, { includeArchived, limit, managementSession });
  } catch (e) {
    return fail(instance, 'DB_ERROR', `读 ${ai.dbPath} 失败：${String((e && e.message) || e).slice(0, 200)}`, '只读打开，不会写它；确认文件没被占用/未加密，必要时先关掉该应用再试');
  }

  return {
    ok: true,
    instance,
    kind: ai.kind,
    appInstall: ai.appInstall,
    dbPath: ai.dbPath,
    observe: observeOf(instance, ai.kind, opts.manifests),
    managementSession,
    selected: resolveSelected(instance, opts),
    canCreate: false,
    createBlockedReason: CREATE_BLOCKED_REASON,
    sessions,
  };
}

/**
 * 会话之间的关系（只读）：Qoder 宿主库的 chat_session_input_provenance 记录
 * 「谁创建了哪个会话 / 谁给哪个会话直投了输入」，带 action 与时间。
 * 表不存在（如 WorkBuddy）就返回空边并说明，不猜、不造。
 * 成功形状：{ ok:true, instance, kind, total, edges:[{from,to,action,status,at,count}] }
 */
export async function listSessionLinksFor(instanceName, opts = {}) {
  const instance = typeof instanceName === 'string' ? instanceName.trim() : '';
  if (!instance) return fail(null, 'BAD_INPUT', '缺少实例名', 'listSessionLinksFor("win-sec")');
  const instances = readRegistryInstances(opts.registryPath || registryPath());
  if (!Object.prototype.hasOwnProperty.call(instances, instance)) {
    return fail(instance, 'UNKNOWN_INSTANCE', `本机 registry 里没有实例：${instance}`, '先让该实例自报家门（link_register）；或 GET /api/peers 看现有实例');
  }
  const entry = instances[instance] && typeof instances[instance] === 'object' && !Array.isArray(instances[instance]) ? instances[instance] : {};
  const ai = appInstallFor(instance, entry, opts);
  if (ai.reason) return fail(instance, ai.reason.code, ai.reason.message, ai.reason.next);
  if (ai.kind !== 'qoder') return { ok: true, instance, kind: ai.kind, total: 0, edges: [], note: '这个宿主没有会话输入来源表，暂不画会话之间的边' };

  let db;
  try { db = new DatabaseSync(ai.dbPath, { readOnly: true }); }
  catch (e) { return fail(instance, 'DB_ERROR', `读 ${ai.dbPath} 失败：${String((e && e.message) || e).slice(0, 200)}`, '只读打开，不会写它；确认文件没被占用/未加密'); }
  try {
    const table = db.prepare("select name from sqlite_master where type='table' and name=?").get('chat_session_input_provenance');
    if (!table) return { ok: true, instance, kind: ai.kind, total: 0, edges: [], note: '库里没有 chat_session_input_provenance 表' };
    const cols = columnNames(db, 'chat_session_input_provenance');
    const need = ['initiator_session_id', 'target_session_id', 'action', 'created_at'];
    if (!need.every((c) => cols.includes(c))) {
      return { ok: true, instance, kind: ai.kind, total: 0, edges: [], note: 'chat_session_input_provenance 表结构不认识：缺 ' + need.filter((c) => !cols.includes(c)).join('/') };
    }
    const selStatus = cols.includes('status') ? ', status' : ", '' as status";
    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 2000;
    const rows = db.prepare(
      'select initiator_session_id as src, target_session_id as dst, action, created_at' + selStatus
      + ' from chat_session_input_provenance'
      + ' where initiator_session_id is not null and target_session_id is not null and initiator_session_id <> target_session_id'
      + ' order by created_at desc limit ?'
    ).all(limit);
    const byKey = new Map();
    for (const r of rows) {
      const src = String(r.src || '').trim();
      const dst = String(r.dst || '').trim();
      if (!src || !dst) continue;
      const action = String(r.action || '').trim() || 'unknown';
      const atMs = toMs(r.created_at);
      const key = src + '|' + dst + '|' + action;
      let e = byKey.get(key);
      if (!e) { e = { from: src, to: dst, action, status: String(r.status || '') || null, at: null, atMs: null, count: 0 }; byKey.set(key, e); }
      e.count += 1;
      if (atMs != null && (e.atMs == null || atMs > e.atMs)) { e.atMs = atMs; e.at = new Date(atMs).toISOString(); }
    }
    const maxEdges = Number.isInteger(opts.maxEdges) && opts.maxEdges > 0 ? opts.maxEdges : 200;
    const edges = [...byKey.values()]
      .sort((a, b) => (b.atMs == null ? -1 : b.atMs) - (a.atMs == null ? -1 : a.atMs))
      .slice(0, maxEdges)
      .map(({ atMs, ...rest }) => rest);
    return { ok: true, instance, kind: ai.kind, appInstall: ai.appInstall, total: rows.length, edges };
  } catch (e) {
    return fail(instance, 'DB_ERROR', `读会话关系失败：${String((e && e.message) || e).slice(0, 200)}`, '只读打开；表结构变化时先看 chat_session_input_provenance 的列名');
  } finally {
    try { db.close(); } catch { /* 已关 */ }
  }
}

// 原子写：临时文件 + rename；Windows 上对方进程短暂占用时退避重试（与 registry 同策略）。
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function writeJsonAtomic(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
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

/**
 * 选定某实例的会话（null = 清除）。校验存在 → 写 client-state.json（保留其他字段）→ 写 registry entry.session。
 * @returns {{ok:true, choice:{instance,sessionId,sessionTitle,at}, statePath, registry}} 或 {ok:false, instance, error}
 */
export async function selectSession({ instance, sessionId = null } = {}, opts = {}) {
  const name = typeof instance === 'string' ? instance.trim() : '';
  if (!name) return fail(null, 'BAD_INPUT', '缺少 instance', 'POST /api/sessions/select {"instance":"win-sec","sessionId":"<id>|null"}');
  let id = null;
  if (sessionId != null) {
    if (typeof sessionId !== 'string') return fail(name, 'BAD_INPUT', 'sessionId 必须是字符串或 null', 'null 表示清除已选会话');
    id = sessionId.trim() || null;
  }

  const list = await listSessionsFor(name, { ...opts, includeArchived: true });
  if (!list.ok) return list;

  let title = null;
  if (id) {
    const found = list.sessions.find((s) => s.id === id);
    if (!found) {
      return fail(name, 'SESSION_NOT_FOUND', `实例 ${name} 的会话库里没有 ${id}`, `GET /api/sessions?instance=${name}&includeArchived=1 看可用会话；不猜、不新建`);
    }
    title = found.title;
  }

  const at = new Date().toISOString();
  const p = stateFilePath(opts);
  let prevState = null;
  try { prevState = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { prevState = null; }
  const next = prevState && typeof prevState === 'object' && !Array.isArray(prevState) ? prevState : {};
  const sessions = next.sessions && typeof next.sessions === 'object' && !Array.isArray(next.sessions) ? next.sessions : {};
  if (id) sessions[name] = { sessionId: id, sessionTitle: title, at };
  else delete sessions[name];
  next.sessions = sessions;
  next.updatedAt = at;
  try { writeJsonAtomic(p, next); }
  catch (e) {
    return fail(name, 'STATE_WRITE_FAILED', `写 ${p} 失败：${String((e && e.message) || e).slice(0, 200)}`, '检查 AGENT_LINK_HOME 是否可写；磁盘满/权限都可能');
  }

  const choice = { instance: name, sessionId: id, sessionTitle: id ? title : null, at };
  const reg = updateRegistryEntry(name, (prev) => ({ ...prev, session: id, sessionTitle: id ? title : null }));
  return {
    ok: true,
    choice,
    statePath: p,
    registry: { ok: reg.ok !== false, path: reg.path || null, error: reg.ok === false ? reg.error : null },
  };
}

/**
 * 把某会话登记为该实例的「管理会话」（只改 registry，不碰 bridge-config）。
 * 实际投递用的管理会话在 session-bridge 自己的 bridge-config 里，改它需要重启该实例 —— 这里如实说明。
 * @returns {{ok:true, instance, managementSession, managementSessionTitle, note, registry}} 或 {ok:false, instance, error}
 */
export async function setManagementSession({ instance, sessionId } = {}, opts = {}) {
  const name = typeof instance === 'string' ? instance.trim() : '';
  if (!name) return fail(null, 'BAD_INPUT', '缺少 instance', 'POST /api/sessions/management {"instance":"win-sec","sessionId":"<id>"}');
  if (typeof sessionId !== 'string' || !sessionId.trim()) return fail(name, 'BAD_INPUT', 'sessionId 必须是非空字符串', '先用 GET /api/sessions 取一个真实会话 id；不支持清除管理会话');

  const list = await listSessionsFor(name, { ...opts, includeArchived: true });
  if (!list.ok) return list;
  const found = list.sessions.find((s) => s.id === sessionId.trim());
  if (!found) {
    return fail(name, 'SESSION_NOT_FOUND', `实例 ${name} 的会话库里没有 ${sessionId}`, `GET /api/sessions?instance=${name}&includeArchived=1 看可用会话`);
  }

  const id = found.id;
  const title = found.title;
  const reg = updateRegistryEntry(name, (prev) => ({ ...prev, managementSession: id, managementSessionTitle: title }));
  if (reg.ok === false) return { ok: false, instance: name, error: reg.error };
  return {
    ok: true,
    instance: name,
    managementSession: id,
    managementSessionTitle: title,
    note: '只改了登记；session-bridge 实际投递用的管理会话在它自己的 bridge-config，改它需要重启该实例',
    registry: { ok: true, path: reg.path },
  };
}