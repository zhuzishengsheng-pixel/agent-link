// harness-contract.mjs —— harness 的协议层：能力、传输、manifest 校验、选择与能力表。
// 核心不认产品名；产品差异只能出现在 manifest 里。零依赖、纯函数、无 I/O。
export const MANIFEST_SCHEMA_ID = 'agent-link-harness-v1';

export const CAPABILITIES = Object.freeze([
  'discover', // 发现入口/会话
  'wake',     // 叫醒冷会话
  'launch',   // 启动进程/应用（通用命令，不认产品）
  'deliver',  // 投递正文
  'observe',  // 读取/观察
  'ack',      // 显式确认
  'cancel',   // 打断/停止
  'stream',   // 事件流
  'resume',   // 从断点继续
]);

export const TRANSPORT_TYPES = Object.freeze([
  'http-inject',
  'http-api',
  'mcp',
  'cli',
  'file-pull',
  'room-pull',
  'manual',
]);

export const VERIFICATIONS = Object.freeze(['verified', 'unverified', 'manual']);

// manifest.role 只是「这个 harness 接进来的实例」的默认角色；冲突时 registry instances.<name>.role 胜。
export const MANIFEST_ROLES = Object.freeze(['super_agent', 'member']);

// stdio 加载时的自注册声明；产品差异只放在 manifest，核心不识别产品名。
export const ONBOARDING_KEYS = Object.freeze([
  'appInstall', 'kind', 'displayName', 'instanceNameEnv', 'sessionIdEnv', 'sessionEnv', 'wakeTargetEnv',
]);

const TOP_KEYS = new Set(['schema', 'id', 'displayName', 'verification', 'role', 'onboarding', 'match', 'transports', 'notes', 'metadata']);
const ONBOARDING_KEY_SET = new Set(ONBOARDING_KEYS);
const MATCH_KEYS = new Set(['kinds', 'names', 'env', 'commands', 'files']);
const TRANSPORT_KEYS = new Set(['id', 'type', 'priority', 'capabilities', 'endpoint', 'command', 'probe', 'auth', 'notes', 'metadata']);
const ENDPOINT_KEYS = new Set(['host', 'port', 'portEnv', 'url', 'path', 'configPath']);
const COMMAND_KEYS = new Set(['bin', 'args', 'env', 'cwd', 'timeoutMs']);
const PROBE_KEYS = new Set(['kind', 'path', 'target', 'timeoutMs']);
const AUTH_KEYS = new Set(['kind', 'env']);
const ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

function isObj(v) { return v != null && typeof v === 'object' && !Array.isArray(v); }
function isStr(v) { return typeof v === 'string' && v.length > 0; }
function isStringArray(v, { allowEmpty = true } = {}) {
  if (!Array.isArray(v)) return false;
  if (!allowEmpty && v.length === 0) return false;
  return v.every((x) => typeof x === 'string' && x.length > 0);
}
function unique(arr) { return new Set(arr).size === arr.length; }
function badUnknown(obj, allowed, path, errors) {
  for (const k of Object.keys(obj || {})) {
    if (!allowed.has(k)) errors.push({ path: `${path}.${k}`, code: 'UNKNOWN_FIELD', message: `未知字段：${k}` });
  }
}
function capabilityRank(cap) { return CAPABILITIES.indexOf(cap); }

function validateOnboarding(value, errors) {
  const at = '$.onboarding';
  if (!isObj(value)) { errors.push({ path: at, code: 'TYPE', message: 'onboarding 必须是对象' }); return; }
  badUnknown(value, ONBOARDING_KEY_SET, at, errors);
  for (const k of ONBOARDING_KEYS) {
    if (value[k] !== undefined && !isStr(value[k])) {
      errors.push({ path: `${at}.${k}`, code: 'TYPE', message: `${k} 必须是非空字符串` });
    }
  }
}

function validateTransport(t, index, seenIds, errors) {
  const at = `transports[${index}]`;
  if (!isObj(t)) { errors.push({ path: at, code: 'TYPE', message: 'transport 必须是对象' }); return; }
  badUnknown(t, TRANSPORT_KEYS, at, errors);
  if (!isStr(t.id) || !ID_RE.test(t.id)) errors.push({ path: `${at}.id`, code: 'BAD_ID', message: 'id 必须是小写 ASCII/数字/连字符' });
  if (isStr(t.id) && seenIds.has(t.id)) errors.push({ path: `${at}.id`, code: 'DUPLICATE_ID', message: `transport id 重复：${t.id}` });
  if (isStr(t.id)) seenIds.add(t.id);
  if (!TRANSPORT_TYPES.includes(t.type)) errors.push({ path: `${at}.type`, code: 'BAD_TYPE', message: `transport type 只能是 ${TRANSPORT_TYPES.join('|')}` });
  if (t.priority != null && (!Number.isInteger(t.priority) || t.priority < 0 || t.priority > 1000)) {
    errors.push({ path: `${at}.priority`, code: 'BAD_PRIORITY', message: 'priority 必须是 0..1000 的整数' });
  }
  if (!Array.isArray(t.capabilities)) {
    errors.push({ path: `${at}.capabilities`, code: 'TYPE', message: 'capabilities 必须是数组' });
  } else {
    if (!unique(t.capabilities)) errors.push({ path: `${at}.capabilities`, code: 'DUPLICATE_CAPABILITY', message: 'capabilities 不能重复' });
    for (const c of t.capabilities) {
      if (!CAPABILITIES.includes(c)) errors.push({ path: `${at}.capabilities`, code: 'UNKNOWN_CAPABILITY', message: `未知能力：${c}` });
    }
    if (t.type !== 'manual' && t.capabilities.length === 0) {
      errors.push({ path: `${at}.capabilities`, code: 'EMPTY_CAPABILITIES', message: '非 manual 传输至少声明一个能力' });
    }
  }
  if (t.endpoint != null) {
    if (!isObj(t.endpoint)) errors.push({ path: `${at}.endpoint`, code: 'TYPE', message: 'endpoint 必须是对象' });
    else {
      badUnknown(t.endpoint, ENDPOINT_KEYS, `${at}.endpoint`, errors);
      if (t.endpoint.host != null && !isStr(t.endpoint.host)) errors.push({ path: `${at}.endpoint.host`, code: 'TYPE', message: 'host 必须是非空字符串' });
      if (t.endpoint.port != null && (!Number.isInteger(t.endpoint.port) || t.endpoint.port < 1 || t.endpoint.port > 65535)) errors.push({ path: `${at}.endpoint.port`, code: 'BAD_PORT', message: 'port 必须是 1..65535 的整数' });
      for (const k of ['portEnv', 'url', 'path', 'configPath']) if (t.endpoint[k] != null && !isStr(t.endpoint[k])) errors.push({ path: `${at}.endpoint.${k}`, code: 'TYPE', message: `${k} 必须是非空字符串` });
    }
  }
  if (t.type === 'http-inject' || t.type === 'http-api' || t.type === 'mcp') {
    const ep = t.endpoint;
    const hasEndpoint = isObj(ep) && (ep.port != null || isStr(ep.portEnv) || isStr(ep.url) || isStr(ep.configPath));
    const hasStdio = t.type === 'mcp' && isObj(t.command) && isStr(t.command.bin);
    if (!hasEndpoint && !hasStdio) errors.push({ path: `${at}.endpoint`, code: 'ENDPOINT_REQUIRED', message: `${t.type} 需要 endpoint(port/portEnv/url/configPath) 或 MCP stdio command` });
  }
  if (t.command != null) {
    if (!isObj(t.command)) errors.push({ path: `${at}.command`, code: 'TYPE', message: 'command 必须是对象' });
    else {
      badUnknown(t.command, COMMAND_KEYS, `${at}.command`, errors);
      if (!isStr(t.command.bin)) errors.push({ path: `${at}.command.bin`, code: 'TYPE', message: 'command.bin 必须是非空字符串' });
      if (t.command.args != null && !isStringArray(t.command.args)) errors.push({ path: `${at}.command.args`, code: 'TYPE', message: 'command.args 必须是字符串数组' });
      if (t.command.env != null && (!isObj(t.command.env) || !Object.values(t.command.env).every((v) => typeof v === 'string'))) errors.push({ path: `${at}.command.env`, code: 'TYPE', message: 'command.env 必须是字符串到字符串的对象' });
      if (t.command.cwd != null && typeof t.command.cwd !== 'string') errors.push({ path: `${at}.command.cwd`, code: 'TYPE', message: 'command.cwd 必须是字符串' });
      if (t.command.timeoutMs != null && (!Number.isInteger(t.command.timeoutMs) || t.command.timeoutMs < 100 || t.command.timeoutMs > 600000)) errors.push({ path: `${at}.command.timeoutMs`, code: 'BAD_TIMEOUT', message: 'timeoutMs 必须是 100..600000 的整数' });
    }
  }
  if (t.type === 'cli' && (!isObj(t.command) || !isStr(t.command.bin))) errors.push({ path: `${at}.command`, code: 'COMMAND_REQUIRED', message: 'cli 传输必须声明 command.bin' });
  if (t.probe != null) {
    if (!isObj(t.probe)) errors.push({ path: `${at}.probe`, code: 'TYPE', message: 'probe 必须是对象' });
    else {
      badUnknown(t.probe, PROBE_KEYS, `${at}.probe`, errors);
      if (t.probe.kind != null && !['http', 'command', 'file', 'none'].includes(t.probe.kind)) errors.push({ path: `${at}.probe.kind`, code: 'BAD_PROBE', message: 'probe.kind 只能是 http|command|file|none' });
      for (const k of ['path', 'target']) if (t.probe[k] != null && typeof t.probe[k] !== 'string') errors.push({ path: `${at}.probe.${k}`, code: 'TYPE', message: `${k} 必须是字符串` });
      if (t.probe.timeoutMs != null && (!Number.isInteger(t.probe.timeoutMs) || t.probe.timeoutMs < 100 || t.probe.timeoutMs > 60000)) errors.push({ path: `${at}.probe.timeoutMs`, code: 'BAD_TIMEOUT', message: 'probe.timeoutMs 必须是 100..60000 的整数' });
    }
  }
  if (t.auth != null) {
    if (!isObj(t.auth)) errors.push({ path: `${at}.auth`, code: 'TYPE', message: 'auth 必须是对象' });
    else {
      badUnknown(t.auth, AUTH_KEYS, `${at}.auth`, errors);
      if (t.auth.kind != null && !['none', 'derived-token', 'env', 'external'].includes(t.auth.kind)) errors.push({ path: `${at}.auth.kind`, code: 'BAD_AUTH', message: 'auth.kind 只能是 none|derived-token|env|external' });
      if (t.auth.env != null && !isStr(t.auth.env)) errors.push({ path: `${at}.auth.env`, code: 'TYPE', message: 'auth.env 必须是非空字符串' });
    }
  }
  if (t.notes != null && typeof t.notes !== 'string') errors.push({ path: `${at}.notes`, code: 'TYPE', message: 'notes 必须是字符串' });
  if (t.notes != null && String(t.notes).length > 500) errors.push({ path: `${at}.notes`, code: 'TOO_LONG', message: 'notes 最多 500 字符' });
  if (t.metadata != null && !isObj(t.metadata)) errors.push({ path: `${at}.metadata`, code: 'TYPE', message: 'metadata 必须是对象' });
}

/** 校验 manifest；永不抛。返回 {ok,errors,manifest}。 */
export function validateManifest(input) {
  const errors = [];
  if (!isObj(input)) return { ok: false, errors: [{ path: '$', code: 'TYPE', message: 'manifest 必须是对象' }], manifest: input };
  badUnknown(input, TOP_KEYS, '$', errors);
  if (input.schema !== MANIFEST_SCHEMA_ID) errors.push({ path: '$.schema', code: 'BAD_SCHEMA', message: `schema 必须是 ${MANIFEST_SCHEMA_ID}` });
  if (!isStr(input.id) || !ID_RE.test(input.id)) errors.push({ path: '$.id', code: 'BAD_ID', message: 'id 必须是小写 ASCII/数字/连字符' });
  if (!isStr(input.displayName)) errors.push({ path: '$.displayName', code: 'TYPE', message: 'displayName 必须是非空字符串' });
  if (input.displayName != null && String(input.displayName).length > 80) errors.push({ path: '$.displayName', code: 'TOO_LONG', message: 'displayName 最多 80 字符' });
  if (input.verification != null && !VERIFICATIONS.includes(input.verification)) errors.push({ path: '$.verification', code: 'BAD_VERIFICATION', message: `verification 只能是 ${VERIFICATIONS.join('|')}` });
  // role 是可选的每 harness 默认值；未知值按 schema 错误拒绝，不做静默降级。
  if (input.role != null && !MANIFEST_ROLES.includes(input.role)) errors.push({ path: '$.role', code: 'BAD_ROLE', message: `role 只能是 ${MANIFEST_ROLES.join('|')}` });
  if (input.onboarding !== undefined) validateOnboarding(input.onboarding, errors);
  if (input.match != null) {
    if (!isObj(input.match)) errors.push({ path: '$.match', code: 'TYPE', message: 'match 必须是对象' });
    else {
      badUnknown(input.match, MATCH_KEYS, '$.match', errors);
      for (const k of MATCH_KEYS) {
        if (input.match[k] != null && (!isStringArray(input.match[k]) || !unique(input.match[k]))) {
          errors.push({ path: `$.match.${k}`, code: 'TYPE', message: `${k} 必须是不重复的非空字符串数组` });
        }
      }
    }
  }
  if (!Array.isArray(input.transports) || input.transports.length === 0) {
    errors.push({ path: '$.transports', code: 'TYPE', message: 'transports 必须是非空数组' });
  } else {
    const seen = new Set();
    input.transports.forEach((t, i) => validateTransport(t, i, seen, errors));
  }
  if (input.notes != null && typeof input.notes !== 'string') errors.push({ path: '$.notes', code: 'TYPE', message: 'notes 必须是字符串' });
  if (input.notes != null && String(input.notes).length > 1000) errors.push({ path: '$.notes', code: 'TOO_LONG', message: 'notes 最多 1000 字符' });
  if (input.metadata != null && !isObj(input.metadata)) errors.push({ path: '$.metadata', code: 'TYPE', message: 'metadata 必须是对象' });
  return { ok: errors.length === 0, errors, manifest: input };
}

/** 校验并规范化：补默认值、能力去重、transport 按 priority 降序。 */
export function normalizeManifest(input) {
  const v = validateManifest(input);
  if (!v.ok) return { ok: false, errors: v.errors, manifest: null };
  const m = structuredClone(input);
  m.verification = m.verification || 'unverified';
  m.match = m.match || {};
  m.transports = m.transports.map((t) => {
    const out = { ...t, priority: t.priority ?? 0 };
    out.capabilities = [...new Set(t.capabilities)].sort((a, b) => capabilityRank(a) - capabilityRank(b));
    if (out.endpoint) out.endpoint = { ...out.endpoint };
    if (out.command) out.command = { ...out.command, args: out.command.args || [] };
    if (out.probe) out.probe = { kind: 'none', ...out.probe };
    if (out.auth) out.auth = { kind: 'none', ...out.auth };
    return out;
  }).sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
  m.capabilitySet = CAPABILITIES.filter((c) => m.transports.some((t) => t.capabilities.includes(c)));
  return { ok: true, errors: [], manifest: m };
}

/**
 * 选最合适的 transport。require 全部满足；prefer 只影响排序。
 * 没有任何 transport 满足 require 时返回 NO_TRANSPORT 与缺失能力，不静默降级。
 */
export function selectTransport(manifest, { require = [], prefer = [] } = {}) {
  const n = manifest && manifest.capabilitySet ? { ok: true, manifest } : normalizeManifest(manifest);
  if (!n.ok) return { ok: false, error: { code: 'INVALID_MANIFEST', errors: n.errors } };
  const m = n.manifest;
  const req = [...new Set(require)];
  const pref = [...new Set(prefer)];
  const unknown = [...req, ...pref].filter((c) => !CAPABILITIES.includes(c));
  if (unknown.length) return { ok: false, error: { code: 'UNKNOWN_CAPABILITY', capabilities: unknown } };
  const candidates = m.transports.filter((t) => req.every((c) => t.capabilities.includes(c)));
  if (!candidates.length) {
    const missing = req.filter((c) => !m.capabilitySet.includes(c));
    return { ok: false, error: { code: 'NO_TRANSPORT', manifestId: m.id, require: req, missing } };
  }
  candidates.sort((a, b) => {
    const pa = pref.filter((c) => a.capabilities.includes(c)).length;
    const pb = pref.filter((c) => b.capabilities.includes(c)).length;
    return pb - pa || b.priority - a.priority || a.id.localeCompare(b.id);
  });
  return { ok: true, manifestId: m.id, transport: candidates[0], matchedPrefer: pref.filter((c) => candidates[0].capabilities.includes(c)) };
}

/**
 * 按实例选择 manifest。匹配只看声明提示；无匹配返回 NO_MATCH，由调用方决定是否用 generic-pull。
 * 同名/同 kind 命中权重高于通配。
 */
export function matchHarness(manifests, instance = {}) {
  const list = (manifests || []).filter((m) => m && m.id);
  const name = String(instance.name || '');
  const kind = String(instance.kind || '');
  const envKeys = instance.env && typeof instance.env === 'object' ? Object.keys(instance.env) : [];
  const command = String(instance.command || '');
  const scored = [];
  for (const m of list) {
    const match = m.match || {};
    let score = 0;
    const matchedBy = [];
    if (Array.isArray(match.names) && name && match.names.includes(name)) { score += 100; matchedBy.push('name'); }
    if (Array.isArray(match.kinds) && kind && match.kinds.includes(kind)) { score += 50; matchedBy.push('kind'); }
    if (Array.isArray(match.kinds) && match.kinds.includes('*')) { score += 5; matchedBy.push('wildcard'); }
    if (Array.isArray(match.env) && envKeys.some((k) => match.env.includes(k))) { score += 20; matchedBy.push('env'); }
    if (Array.isArray(match.commands) && command && match.commands.some((c) => command.includes(c))) { score += 20; matchedBy.push('command'); }
    if (score > 0) scored.push({ manifest: m, score, matchedBy });
  }
  if (!scored.length) return { ok: false, error: { code: 'NO_MATCH', name, kind } };
  const rank = { verified: 3, unverified: 2, manual: 1 };
  scored.sort((a, b) => b.score - a.score
    || (rank[b.manifest.verification] || 0) - (rank[a.manifest.verification] || 0)
    || a.manifest.id.localeCompare(b.manifest.id));
  const best = scored[0];
  const ambiguous = scored.length > 1 && scored[1].score === best.score;
  return { ok: true, manifest: best.manifest, score: best.score, matchedBy: best.matchedBy, ambiguous, candidates: scored.map((x) => x.manifest.id) };
}

/** 生成能力表（给人看/给 API 看）；不探测、不假设入口可用。 */
export function capabilityMatrix(manifests) {
  const rows = [];
  const errors = [];
  for (const raw of manifests || []) {
    // registry 会在规范化结果上附带 file 等运行时字段；已规范化的不再送回校验器。
    const n = raw && raw.capabilitySet && Array.isArray(raw.transports)
      ? { ok: true, errors: [], manifest: raw }
      : normalizeManifest(raw);
    if (!n.ok) { errors.push({ id: raw && raw.id || null, errors: n.errors }); continue; }
    const m = n.manifest;
    rows.push({
      id: m.id,
      displayName: m.displayName,
      verification: m.verification,
      capabilitySet: m.capabilitySet,
      transportCount: m.transports.length,
      transports: m.transports.map((t) => ({ id: t.id, type: t.type, priority: t.priority, capabilities: t.capabilities })),
    });
  }
  return { ok: errors.length === 0, rows, errors };
}

export default { MANIFEST_SCHEMA_ID, CAPABILITIES, TRANSPORT_TYPES, VERIFICATIONS, MANIFEST_ROLES, ONBOARDING_KEYS, validateManifest, normalizeManifest, selectTransport, matchHarness, capabilityMatrix };