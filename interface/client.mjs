#!/usr/bin/env node
// agent-link 客户端（启动器）：一个本地小服务，列出所有 agent-link 实例，用户在页面上选一个就打开那个实例的联络站。
//   - 实例来源：$AGENT_LINK_HOME/app-instances.json（权威，人可编辑） + 实例真源（registries/*.json 或 instances.json，只用来补登记信息）。
//   - 远端实例：客户端自己建 SSH 本地转发（只绑 127.0.0.1），断开后按退避重连；远端不可达就明确标「不可达」。
//   - 状态探测：只在 HTTP 请求当下做一次（页面打开/手动刷新/托盘查状态），无常驻定时器、不调 LLM、不烧 token。
//   - 只绑 127.0.0.1；不打印任何密钥/token；零 npm。
//
//   node client.mjs
//
// env：CLIENT_PORT（默认 8780）、AGENT_LINK_HOME、AGENT_LINK_CLIENT_AUTOCONNECT=0 可关掉页面触发的自动连远端。
import http from 'node:http';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  REPO_ROOT, homeDir, hubPort, panelPort, deployRecord,
  httpGet, probePort, cmdlineOf, isAlive, run,
} from '../service.mjs';
// 客户端两个动作是 L2（操作/连接）：放行但全部审计（TREE_HOME/audit.jsonl）。
// 页面上的「重启实例」同样是 L2（client.restart）：只在用户点击+确认后执行，pending/allow/executed 三笔都入链。
import { gate, gatePayload, appendAudit, hashArgs, listApprovals, decideApproval } from '#protocol/action-tier.mjs';
// 配置即声明：启动时把 workbuddy（mcp.json）与 win-main/win-sec（instances.json harness）声明进 registry。
import { declareKnown } from '#protocol/declare.mjs';
// 会话目录：本机 registry peer 直接读宿主会话库；ssh/local 实例代理到其联络站 /api/sessions（超时 4000ms）。
import { listSessionsFor, listSessionLinksFor, selectSession, setManagementSession, CREATE_BLOCKED } from '#identity/sessions.mjs';
import { deliver, readCursor, inbox, annotateMessage, countScopes } from '#delivery/mailbox.mjs';
import { peerState } from '#core/delivery-ledger.mjs';
import * as coord from '#core/coord.mjs';
import { registryPath, badName } from '#core/registry.mjs';
// 仅注册成员没有联络站：可达判定必须与 CLI/MCP 共用 route-status 的 manifest/probe 口径。
import { routeStatus } from '#delivery/route-status.mjs';
import { loadConfig as loadBridgeConfig } from '../adapters/qoder-bridge.mjs';

// WorkBuddy 没上报项目树，但它自己的会话产物索引在 ~/.workbuddy 下；聚合只读这两份，不写。
function wbHome() {
  return process.env.WB_HOME || path.join(process.env.USERPROFILE || '', '.workbuddy');
}
function readJsonQuiet(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}
function wbSessionMeta() {
  const out = new Map();
  const root = wbHome();
  let dirs = [];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const snap = readJsonQuiet(path.join(root, d.name, 'sidebar-list-snapshot.json'));
    for (const it of (snap && snap.items) || []) {
      if (it && it.id) out.set(it.id, { state: it.state || null, space: (it.space && it.space.name) || null });
    }
  }
  return out;
}
function wbArtifactsFor(sessionId) {
  const safe = String(sessionId || '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safe) return [];
  const j = readJsonQuiet(path.join(wbHome(), 'artifact-index', safe + '.json'));
  return Array.isArray(j && j.artifacts) ? j.artifacts : [];
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, '..', 'client', 'public');
const PANEL_PUBLIC = path.join(__dirname, '..', 'panel', 'public');
export const CLIENT_SERVER = { name: 'agent-link-client', version: '1.0' };
export const CLIENT_DEFAULT_PORT = 8780;
export const CLIENT_UNIT = 'agent-link-client.service';
const MAX_BODY = 65536;
const GROUP = '__group__'; // 群聊哨兵，与联络站一致（badName 不允许下划线，绝不会撞真实实例名）
const PROBE_TTL_MS = 1500;      // 同一实例 1.5s 内的重复探测合并，避免页面/托盘同时打两次
const PROBE_TIMEOUT_MS = 1600;
const PROBE_FAILURE_OFFLINE_THRESHOLD = 2;
// 可达性只敲轻量静态 /（毫秒级）；/api/index 是重聚合，只作详情补充，单独给预算，
// 它超时/失败不把活着的服务拖成「不可达」（1600ms 预算曾与 index 峰值相撞造成 0/6 误报）。
const DETAIL_TIMEOUT_MS = 5000;
const REGISTRY_PROBE_TIMEOUT_MS = 800;  // route-status 对 registry 成员的探测：页面要快，失败就如实标未证实
const SSH_CONNECT_TIMEOUT_MS = 9000;
const SSH_BACKOFF_MAX_MS = 60000;

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self'; frame-src http://127.0.0.1:*";

const IS_WIN = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 端口与路径

export function clientPort() {
  const n = Number(process.env.CLIENT_PORT || (deployRecord() && deployRecord().clientPort) || CLIENT_DEFAULT_PORT);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : CLIENT_DEFAULT_PORT;
}

export function instancesConfigPath() { return path.join(homeDir(), 'app-instances.json'); }
export function clientStatePath() { return path.join(homeDir(), 'client-state.json'); }

function readJSON(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function writeJSONAtomic(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(`${p}.tmp`, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(`${p}.tmp`, p);
}

function logLine(msg) {
  process.stdout.write(`[client] ${msg}\n`);
}

// ---------------------------------------------------------------- 实例配置

// 首次启动没有配置时，从 config/app-instances.example.json 复制一份（只动本机实例的端口，远端端口是远端的）。
// 已存在就绝不覆盖：这是用户的文件。
export function bootstrapInstancesConfig(opts = {}) {
  const target = instancesConfigPath();
  if (fs.existsSync(target)) {
    const cur = readJSON(target);
    const localPort = cur && cur.instances && cur.instances.local && cur.instances.local.panel
      ? Number(cur.instances.local.panel.port) || null
      : null;
    return { ok: true, existed: true, path: target, localPanelPort: localPort };
  }
  const pp = Number(opts.panelPort || panelPort());
  const hp = Number(opts.hubPort || hubPort());
  const example = path.join(REPO_ROOT, 'config', 'app-instances.example.json');
  let cfg = null;
  try { cfg = JSON.parse(fs.readFileSync(example, 'utf8')); } catch { cfg = null; }
  if (!cfg || typeof cfg !== 'object' || !cfg.instances || typeof cfg.instances !== 'object') {
    cfg = {
      schema: 'agent-link-app-instances-v1',
      default: 'local',
      instances: { local: { label: '本机 agent-link', transport: 'local', panel: { port: pp }, hub: { port: hp } } },
    };
  }
  if (cfg.instances.local && typeof cfg.instances.local === 'object') {
    cfg.instances.local.panel = { ...(cfg.instances.local.panel || {}), port: pp };
    cfg.instances.local.hub = { ...(cfg.instances.local.hub || {}), port: hp };
  }
  writeJSONAtomic(target, cfg);
  return { ok: true, existed: false, path: target };
}

function loadConfig() {
  bootstrapInstancesConfig();
  const cfg = readJSON(instancesConfigPath());
  if (!cfg || typeof cfg !== 'object' || !cfg.instances || typeof cfg.instances !== 'object') {
    return { schema: 'agent-link-app-instances-v1', default: 'local', instances: {} };
  }
  return cfg;
}

// 实例真源：只读登记信息（名字/类型/主机/端口/观测），联络站地址一律以 app-instances.json 为准。
// 优先级：显式 opt-in（env → 配置里的 registrySource）→ ~/.agent-link/registry.json（Agent 自注册活数据）
// → 仓库旁的 reverse-20261101 只作 observation；要把 legacy 当实例源必须显式 AGENT_LINK_LEGACY_REGISTRY=1。
export function readRegistrySource(cfg = null) {
  const explicit = [];
  if (process.env.AGENT_LINK_REGISTRY_DIR) explicit.push(process.env.AGENT_LINK_REGISTRY_DIR);
  if (cfg && typeof cfg.registrySource === 'string' && cfg.registrySource.trim()) explicit.push(cfg.registrySource);
  for (const raw of explicit) {
    const found = readRegistryAt(raw);
    if (found) return withLegacyObservations(found);
  }
  const own = readRegistryAt(path.join(homeDir(), 'registry.json'));
  const legacyOn = truthyFlag(process.env.AGENT_LINK_LEGACY_REGISTRY);
  if (own) {
    if (legacyOn) {
      const legacy = readRegistryAt(path.join(REPO_ROOT, '..', 'reverse-20261101'));
      if (legacy) {
        // opt-in 只补成员：home 里同名的条目仍然优先。
        return withLegacyObservations({
          ...own, format: 'agent-registry.json',
          instances: { ...legacy.instances, ...own.instances },
          extraSources: [legacy.path],
        });
      }
    }
    return withLegacyObservations({ ...own, format: 'agent-registry.json' });
  }
  if (legacyOn) {
    const legacy = readRegistryAt(path.join(REPO_ROOT, '..', 'reverse-20261101'));
    if (legacy) return withLegacyObservations(legacy);
  }
  return { found: false, path: null, format: null, instances: {}, observations: legacyObservations() };
}

// 一个候选（json 文件 / 含 instances.json 的目录 / 含 registries/*.json 的目录）→ 登记快照。
function readRegistryAt(raw) {
  const abs = path.resolve(String(raw));
  let st;
  try { st = fs.statSync(abs); } catch { return null; }
  if (st.isFile() && abs.endsWith('.json')) {
    const j = readJSON(abs);
    if (j && j.instances && typeof j.instances === 'object') {
      return { found: true, path: abs, format: 'instances.json', instances: j.instances, observations: observationsNear(path.dirname(abs)) };
    }
    return null;
  }
  if (!st.isDirectory()) return null;
  const direct = path.join(abs, 'instances.json');
  if (fs.existsSync(direct)) {
    const j = readJSON(direct);
    if (j && j.instances && typeof j.instances === 'object') {
      return { found: true, path: direct, format: 'instances.json', instances: j.instances, observations: observationsNear(abs) };
    }
  }
  const regDir = path.join(abs, 'registries');
  if (fs.existsSync(regDir)) {
    const merged = {};
    let files = [];
    try { files = fs.readdirSync(regDir).filter((f) => f.endsWith('.json')); } catch { files = []; }
    let used = 0;
    for (const f of files) {
      const j = readJSON(path.join(regDir, f));
      if (!j || !j.instances || typeof j.instances !== 'object') continue;
      Object.assign(merged, j.instances);
      used += 1;
    }
    if (used) {
      return { found: true, path: regDir, format: 'registries/*.json', instances: merged, observations: readObservations(regDir) };
    }
  }
  return null;
}

// legacy 目录只提供观测（running/version），不提供成员资格；成员资格以 home registry 为准。
function legacyObservations() {
  return observationsNear(path.join(REPO_ROOT, '..', 'reverse-20261101'));
}

function withLegacyObservations(found) {
  const legacy = legacyObservations();
  if (!Object.keys(legacy).length) return found;
  return { ...found, observations: { ...legacy, ...(found.observations || {}) } };
}

function readObservations(baseDir) {
  const rows = readJSON(path.join(baseDir, 'observations.json'));
  return (rows && rows.rows && typeof rows.rows === 'object') ? rows.rows : {};
}

// observations.json 常和 instances.json 不在同一层（真源在 registries/ 下），两处都看。
function observationsNear(baseDir) {
  const direct = readObservations(baseDir);
  if (Object.keys(direct).length) return direct;
  return readObservations(path.join(baseDir, 'registries'));
}

// ---------------------------------------------------------------- 仅注册成员的路由判定（共享口径）

// registry-only 条目没有联络站：能不能投递必须按 route-status 的 manifest/probe 判定。
// verified 只在探测证实 http-inject/http-api/mcp 通道活着时为真；TCP 连通、有名字、有登记都不算。
function registryRouteHint(name, entry = {}, bridgeConfig = null) {
  const b = bridgeConfig && bridgeConfig.instances && bridgeConfig.instances[name] ? bridgeConfig.instances[name] : null;
  return {
    kind: (entry && (entry.productId || entry.kind)) || (b && b.kind) || null,
    host: (entry && entry.host) || (b && b.host) || '127.0.0.1',
    port: Number(entry && entry.port) || Number(entry && entry.registryPort) || Number(b && b.port) || null,
    reach: (entry && entry.reach) || null,
  };
}

function bridgeConfigQuiet() {
  try { return loadBridgeConfig(); } catch { return null; }
}

async function registryRouteStatus(name, entry) {
  try {
    const hint = registryRouteHint(name, entry, bridgeConfigQuiet());
    const st = await routeStatus(name, { instance: hint, probeTimeoutMs: REGISTRY_PROBE_TIMEOUT_MS });
    return {
      harness: st.harness || null,
      kind: st.kind || hint.kind || null,
      verified: st.pushable === true,
      attemptable: st.ok === true,
      note: st.pushableNote || null,
      selected: st.selected ? { id: st.selected.id, type: st.selected.type, adapter: st.selected.adapter || null, status: st.selected.status } : null,
      verifiedVia: st.verifiedVia || null,
      routes: (st.routes || []).map((r) => ({ id: r.id, type: r.type, attemptable: r.attemptable, verified: r.verified, status: r.status })),
      error: st.error ? { code: st.error.code || null } : null,
    };
  } catch (e) {
    return {
      harness: null, kind: null, verified: false, attemptable: false,
      note: `路由判定失败：${String((e && e.message) || e).slice(0, 160)}`,
      selected: null, verifiedVia: null, routes: [], error: { code: 'ROUTE_STATUS_FAILED' },
    };
  }
}

// 注册成员的状态文案：verified 时点名"哪条通道被证实"（cdp/gateway）；未证实才写"有通道·待证实"。
// 不猜、不夸大：sidecar 缺失时说 sidecar 缺失，CDP 被证实时不改口说 gateway。
export function registryRouteView(route = {}) {
  const verified = route.verified === true;
  const attemptable = route.attemptable === true;
  const via = route.verifiedVia || null;
  const viaId = (via && via.id) || null;
  const selectedId = (route.selected && route.selected.id) || null;
  const effectiveId = viaId || selectedId;
  const viaType = (via && via.type) || (route.selected && route.selected.type) || null;
  const status = verified ? 'route-verified' : (attemptable ? 'route-attemptable' : 'registered');
  const statusLabel = verified
    ? `可投递（${effectiveId || '已证实通道'}）`
    : (attemptable ? '有通道·待证实' : '仅登记·无投递通道');
  let message;
  if (verified) {
    const gw = (route.routes || []).find((r) => r.id === 'gateway');
    const sidecar = viaId === 'cdp' && gw && gw.status === 'unresolved'
      ? '；gateway sidecar 未发现（数据管道随 WorkBuddy 活动会话存在），不代表通道坏了'
      : '';
    message = `探测证实 ${effectiveId || '主通道'}（${viaType || '?'}）可用${sidecar}；只证明可投递，不聚合它的消息`;
  } else {
    message = route.note || '登记只说明身份，不说明可达；在 app-instances.json 里给它配 panel 才能在这里打开';
  }
  return { status, statusLabel, message };
}

// ---------------------------------------------------------------- 隧道与探测状态（进程内）

const tunnelRecs = new Map();   // name -> { pid, localPanelPort, localHubPort, state, lastError, attempts, nextAttemptAt, startedAt, child }
const inflight = new Map();     // name -> Promise
const reconnectTimers = new Map(); // name -> setTimeout（ssh 断了按退避自愈；单实例只挂一个定时器，非轮询）
const probeCache = new Map();   // name -> { at, value }
const probeFailures = new Map(); // name -> 连续无响应次数；成功或明确 HTTP 响应后清零
let currentPort = clientPort();
let startedAt = new Date().toISOString();

function autoConnectEnabled() {
  return process.env.AGENT_LINK_CLIENT_AUTOCONNECT !== '0';
}

function tcpProbe(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    if (!port) { resolve({ ok: false, error: 'no port' }); return; }
    const t0 = Date.now();
    const s = net.connect({ host, port });
    let done = false;
    const finish = (v) => { if (done) return; done = true; try { s.destroy(); } catch { /* 已关 */ } resolve({ ms: Date.now() - t0, ...v }); };
    s.setTimeout(timeoutMs, () => finish({ ok: false, error: 'timeout' }));
    s.once('connect', () => finish({ ok: true }));
    s.once('error', (e) => finish({ ok: false, error: (e && (e.code || e.message)) || 'error' }));
  });
}

async function choosePort(preferred, exclude = null) {
  if (preferred && preferred !== exclude) {
    const pf = await probePort(preferred, '127.0.0.1');
    if (pf.free) return preferred;
  }
  return await new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(0));
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function tunnelLogPath(name) {
  return path.join(homeDir(), 'log', `tunnel-${String(name).replace(/[^\w.-]/g, '_')}.log`);
}

function persistState(extra = {}) {
  const prev = readJSON(clientStatePath()) || {};
  const tunnels = {};
  for (const [n, r] of tunnelRecs) {
    tunnels[n] = {
      pid: r.pid ?? null, localPanelPort: r.localPanelPort ?? null, localHubPort: r.localHubPort ?? null,
      state: r.state || 'down', lastError: r.lastError ?? null, startedAt: r.startedAt ?? null,
      attempts: r.attempts ?? 0, nextAttemptAt: r.nextAttemptAt ?? 0, updatedAt: new Date().toISOString(),
    };
  }
  writeJSONAtomic(clientStatePath(), {
    ...prev, ...extra,
    version: 1, port: currentPort, home: homeDir(), pid: process.pid,
    tunnels, updatedAt: new Date().toISOString(),
  });
  scheduleClientEvent('tunnels');
}

function restoreTunnelsFromState() {
  const st = readJSON(clientStatePath());
  if (!st || !st.tunnels || typeof st.tunnels !== 'object') return;
  for (const [name, r] of Object.entries(st.tunnels)) {
    if (!r || typeof r !== 'object') continue;
    tunnelRecs.set(name, {
      pid: Number.isInteger(r.pid) ? r.pid : null, child: null,
      localPanelPort: Number(r.localPanelPort) || null, localHubPort: Number(r.localHubPort) || null,
      state: 'unknown', lastError: r.lastError ?? null, startedAt: r.startedAt ?? null,
      attempts: 0, nextAttemptAt: 0,
    });
  }
}

// 上一轮客户端退出后留下的 ssh：先核命令行（同一 target + 同一本地端口）再认领/清理，绝不盲杀陌生进程。
async function identifyTunnelPid(pid, inst, localPanelPort) {
  if (!Number.isInteger(pid) || pid <= 0 || !isAlive(pid)) return false;
  const cmd = await cmdlineOf(pid);
  if (!cmd) return false;
  const norm = cmd.replace(/\\/g, '/');
  const target = inst.ssh && inst.ssh.target ? String(inst.ssh.target) : '';
  return norm.includes('-L') && norm.includes(`127.0.0.1:${localPanelPort}:`) && (!target || norm.includes(target));
}

async function stopTunnelProcess(pid, inst, localPanelPort) {
  if (!Number.isInteger(pid) || pid <= 0 || !isAlive(pid)) return { ok: true, note: 'already gone' };
  if (inst && localPanelPort && !(await identifyTunnelPid(pid, inst, localPanelPort))) {
    return { ok: false, note: '命令行对不上，未动它（可能是 PID 复用或别人的 ssh）' };
  }
  try { process.kill(pid); } catch { /* 已退出 */ }
  for (let i = 0; i < 20; i++) { if (!isAlive(pid)) return { ok: true }; await sleep(100); }
  try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
  return { ok: !isAlive(pid) };
}

// ---------------------------------------------------------------- 实例模型

function cfgEntries(cfg) {
  const out = [];
  const src = (cfg && cfg.instances) || {};
  const list = Array.isArray(src)
    ? src.map((x, i) => [x && x.name ? x.name : `instance-${i + 1}`, x])
    : Object.entries(src);
  for (const [name, raw] of list) {
    if (!raw || typeof raw !== 'object') continue;
    const transport = raw.transport === 'ssh' || (!raw.transport && raw.ssh)
      ? 'ssh'
      : (raw.transport === 'registry' ? 'registry' : 'local');
    const inst = {
      name,
      label: String(raw.label || raw.displayName || name),
      kind: String(raw.kind || 'agent-link'),
      transport,
      source: 'config',
      autoConnect: raw.autoConnect === true,
      note: raw.note || null,
    };
    if (transport === 'local') {
      inst.host = String((raw.host) || (raw.panel && raw.panel.host) || '127.0.0.1');
      inst.panelHost = String((raw.panel && raw.panel.host) || '127.0.0.1');
      inst.panelPort = Number((raw.panel && raw.panel.port) || panelPort());
      inst.hubHost = String((raw.hub && raw.hub.host) || '127.0.0.1');
      inst.hubPort = Number((raw.hub && raw.hub.port) || hubPort());
    } else if (transport === 'ssh') {
      const s = raw.ssh && typeof raw.ssh === 'object' ? raw.ssh : {};
      inst.host = String(s.target || raw.host || name);
      inst.ssh = {
        bin: String(s.bin || 'ssh'),
        target: String(s.target || raw.host || name),
        args: Array.isArray(s.args) ? s.args.map(String) : null,
        extraArgs: Array.isArray(s.extraArgs) ? s.extraArgs.map(String) : [],
      };
      inst.remotePanelPort = Number((raw.remote && raw.remote.panelPort) || 0);
      inst.remoteHubPort = Number((raw.remote && raw.remote.hubPort) || 0);
      inst.prefLocalPanelPort = Number((raw.local && raw.local.panelPort) || 0);
      inst.prefLocalHubPort = Number((raw.local && raw.local.hubPort) || 0);
      inst.panelPort = inst.remotePanelPort;
      inst.hubPort = inst.remoteHubPort;
    } else {
      inst.host = String(raw.host || '');
      inst.panelPort = null;
      inst.hubPort = null;
    }
    out.push(inst);
  }
  return out;
}

function registryOnlyEntries(cfg, reg) {
  const configured = new Set(Object.keys((cfg && cfg.instances) || {}));
  const out = [];
  for (const [name, r] of Object.entries(reg.instances || {})) {
    if (configured.has(name)) continue;
    if (!r || typeof r !== 'object') continue;
    const obs = (reg.observations && reg.observations[name]) || null;
    out.push({
      name,
      label: String(r.displayName || name),
      kind: String(r.kind || r.productId || 'registry'),
      transport: 'registry',
      source: 'registry',
      autoConnect: false,
      host: String(r.host || ''),
      reach: r.reach ?? null,
      panelPort: null,
      hubPort: null,
      registryPort: Number(r.port) || null,
      registryRunning: obs && typeof obs.running === 'boolean' ? obs.running : null,
      registryVersion: obs && obs.version ? String(obs.version) : null,
    });
  }
  return out;
}

function enrichFromRegistry(inst, reg) {
  const r = (reg.instances || {})[inst.name];
  if (!r || typeof r !== 'object') return inst;
  if (!inst.host || inst.host === inst.name) inst.host = String(r.host || inst.host);
  const obs = (reg.observations || {})[inst.name];
  if (obs && obs.version) inst.version = String(obs.version);
  if (inst.kind === 'agent-link' && (r.productId || r.kind)) inst.kind = String(r.productId || r.kind);
  return inst;
}

function buildInstanceList(cfg, reg) {
  const list = cfgEntries(cfg).map((x) => enrichFromRegistry(x, reg));
  return list.concat(registryOnlyEntries(cfg, reg));
}

function currentName(cfg) {
  const st = readJSON(clientStatePath());
  if (st && typeof st.current === 'string' && st.current.trim()) return st.current.trim();
  if (cfg && typeof cfg.default === 'string' && cfg.default.trim()) return cfg.default.trim();
  const names = Object.keys((cfg && cfg.instances) || {});
  return names.length ? names[0] : null;
}

function setCurrent(name) {
  persistState({ current: String(name) });
}

// ---------------------------------------------------------------- 重启规格（配置驱动 + 安全核对）

// 影像名守门表：按实例名钉死「这个实例应该是哪个进程映像」。
// 规格本身仍然从配置读（不写死路径/命令），这张表只做交叉核对：
// 配置写错或把 CN 与 intl 互换（两者同名不同映像）时一律拒绝，绝不误杀别的应用。
export const RESTART_IMAGE_GUARD = Object.freeze({
  'win-main': 'Qoder.exe',
  'win-sec': 'Qoder CN.exe',
  workbuddy: 'WorkBuddy.exe',
});

// 映像名只允许「文件名.exe」：不许带路径、引号、shell 元字符（taskkill /IM 只吃名字，防注入）。
const IMAGE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._()-]*\.exe$/i;
const RESTART_WAIT_MS = (() => {
  const n = Number(process.env.AGENT_LINK_RESTART_WAIT_MS);
  return Number.isFinite(n) && n >= 0 ? n : 1500;
})();

/**
 * 按实例名从配置里取重启规格。两种写法都认：
 *   1) 顶层 `restart` 段按实例名放（推荐；不改变实例本身的 transport/联络站行为，登记项也能对上）
 *   2) 实例对象里内联 `restart`（只对 app-instances.json 里定义的实例有效，优先）
 * 只接受 image/exe 两个字段，其余一律忽略。返回 null 表示「这个实例没有重启规格」。
 */
export function restartSpecFor(cfg, name) {
  if (!cfg || typeof cfg !== 'object' || !name) return null;
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
  let instDef = null;
  if (Array.isArray(cfg.instances)) instDef = cfg.instances.find((x) => x && x.name === name) || null;
  else if (obj(cfg.instances)) instDef = cfg.instances[name] || null;
  const inline = instDef && typeof instDef === 'object' ? obj(instDef.restart) : null;
  const table = obj(cfg.restart);
  const top = table ? obj(table[name]) : null;
  const raw = inline || top;
  if (!raw) return null;
  return { image: raw.image, exe: raw.exe, source: inline ? 'instance' : 'restart' };
}

/**
 * 核对一份重启规格。返回 { ok:true, image, exe } 或结构化拒绝。
 * 顺序有意为之：先认「有没有/全不全」，再认平台，再认映像名形状与实例名守门，最后才碰文件系统。
 */
export function inspectRestartSpec(name, spec) {
  const deny = (code, message, next, extra = {}) => ({ ok: false, code, message, next, ...extra });
  if (!spec) {
    return deny('NO_RESTART_SPEC',
      `实例 ${name} 没有重启规格（配置里没有 restart.${name}，实例对象里也没有 restart）`,
      '在 app-instances.json 的顶层 restart 段里给这个实例写 { "image": "xxx.exe", "exe": "绝对路径" }，存盘后刷新页面');
  }
  const image = String(spec.image == null ? '' : spec.image).trim();
  const exe = String(spec.exe == null ? '' : spec.exe).trim();
  if (!image || !exe) {
    return deny('RESTART_SPEC_INCOMPLETE',
      `实例 ${name} 的重启规格不全（image=${image || '空'}，exe=${exe || '空'}）`,
      'image 写进程映像名（如 "Qoder CN.exe"），exe 写该应用的绝对路径；两个都要有',
      { image });
  }
  if (!IS_WIN) {
    return deny('UNSUPPORTED_PLATFORM', `当前平台 ${process.platform} 不支持客户端重启（依赖 taskkill/explorer.exe）`, '只在 Windows 客户端上用；Linux 远端实例请在那边用 service.mjs restart', { image });
  }
  if (!IMAGE_NAME_RE.test(image) || image.includes('\\') || image.includes('/')) {
    return deny('BAD_IMAGE',
      `映像名不合法：${image}（只接受形如 "App.exe" 的文件名，不带路径/引号/参数）`,
      'taskkill /IM 只吃映像名；带路径或参数的一律拒绝', { image });
  }
  const guard = RESTART_IMAGE_GUARD[name];
  if (guard && guard.toLowerCase() !== image.toLowerCase()) {
    return deny('IMAGE_MISMATCH',
      `实例 ${name} 的映像与守门表不一致：配置写 ${image}，应为 ${guard}`,
      `同名不同映像的应用不能混（intl=Qoder.exe，CN=Qoder CN.exe）；改配置或补 RESTART_IMAGE_GUARD`,
      { image, expected: guard });
  }
  if (!path.isAbsolute(exe) || exe.includes('"')) {
    return deny('BAD_EXE', `exe 必须是绝对路径且不含引号：${exe}`, '写完整的可执行文件路径，如 F:\\Qoder\\Qoder CN\\Qoder CN.exe', { image, exe });
  }
  let st = null;
  try { st = fs.statSync(exe); } catch { st = null; }
  if (!st || !st.isFile()) {
    return deny('EXE_NOT_FOUND', `exe 不存在：${exe}`, '确认应用装在哪；客户端只拉起真实存在的文件，不会兜底猜路径', { image, exe });
  }
  if (path.basename(exe).toLowerCase() !== image.toLowerCase()) {
    return deny('EXE_IMAGE_MISMATCH',
      `exe 文件名 ${path.basename(exe)} 与映像 ${image} 对不上（会杀错/拉起错应用）`,
      'image 必须是 exe 的文件名本身；杀之前两者必须指向同一个应用', { image, exe });
  }
  return { ok: true, image, exe };
}

/**
 * 把「怎么重启」变成纯数据：先按映像数进程 → taskkill /IM 精确映像 → explorer.exe 拉起 exe。
 * 单测直接断言这份 argv（不真杀进程），实现也只用这份，避免测试与实现漂移。
 */
export function restartPlan(image, exe) {
  return {
    precheck: { cmd: 'tasklist', args: ['/FI', `IMAGENAME eq ${image}`, '/NH', '/FO', 'CSV'] },
    kill: { cmd: 'taskkill', args: ['/IM', image, '/F', '/T'] },
    launch: { cmd: 'explorer.exe', args: [exe] },
  };
}

// 数一下当前有几个进程用这个映像（tasklist 的输出用 service.run 解 gbk）。
function countImage(image) {
  const r = run(restartPlan(image, '').precheck.cmd, restartPlan(image, '').precheck.args, { timeout: 8000 });
  if (r.code !== 0) return { ok: false, count: 0, out: (r.err || r.out || r.error || '').slice(0, 300) };
  const lines = String(r.out || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((s) => s.toLowerCase().includes(image.toLowerCase()));
  return { ok: true, count: lines.length, out: lines.slice(0, 8).join(' | ') };
}

// 精确按映像名杀进程树；失败不抛，如实回 { ok, code, out }（后面照旧尝试拉起）。
function killImage(image) {
  const pre = countImage(image);
  const r = run(restartPlan(image, '').kill.cmd, restartPlan(image, '').kill.args, { timeout: 20000 });
  const out = `${String(r.out || '').trim()}${r.err ? ` / ${String(r.err).trim()}` : ''}`.trim();
  return {
    ok: r.code === 0,
    code: typeof r.code === 'number' ? r.code : -1,
    out: out.slice(0, 400) || (r.error || ''),
    before: pre.ok ? pre.count : null,
    ...(pre.ok ? {} : { precheckError: pre.out || 'tasklist 失败' }),
  };
}

// 拉起一律走 explorer.exe "<exe>"：等价用户本人在桌面双击，用户会话环境干净。
// 绝不能改成直接 spawn 那个 exe / start：CN 壳的 QODER_PRODUCT_ID 会把 intl 实例污染成 CN。
function launchViaExplorer(exe) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    let child;
    try {
      const p = restartPlan('', exe).launch;
      child = spawn(p.cmd, p.args, { detached: true, windowsHide: true, stdio: 'ignore' });
    } catch (e) {
      done({ ok: false, error: String((e && e.message) || e).slice(0, 300) });
      return;
    }
    child.once('error', (e) => done({ ok: false, error: String((e && e.message) || e).slice(0, 300) }));
    child.once('spawn', () => { try { child.unref(); } catch { /* 已脱离 */ } done({ ok: true }); });
    const t = setTimeout(() => done({ ok: true, note: 'spawn 事件超时，按已发起处理' }), 3000);
    if (typeof t.unref === 'function') t.unref();
  });
}

// 杀 → 拉起 → 等一小会儿再看映像是否回来。返回体字段与 ops.md 一致，另带 post 观测。
async function restartApp(name, spec) {
  const kill = killImage(spec.image);
  const launch = await launchViaExplorer(spec.exe);
  const t0 = Date.now();
  let running = 0;
  while (Date.now() - t0 < RESTART_WAIT_MS) {
    await sleep(250);
    const n = countImage(spec.image);
    running = n.ok ? n.count : 0;
    if (running > 0) break;
  }
  const out = {
    ok: launch.ok,
    restarted: launch.ok,
    name,
    image: spec.image,
    kill: { code: kill.code, out: kill.out, before: kill.before, ...(kill.precheckError ? { precheckError: kill.precheckError } : {}) },
    launch: { ok: launch.ok, ...(launch.error ? { error: launch.error } : {}), ...(launch.note ? { note: launch.note } : {}) },
    post: { running, waitedMs: Date.now() - t0 },
    via: 'explorer.exe',
  };
  if (!launch.ok) {
    out.error = { code: 'LAUNCH_FAILED', message: `explorer.exe 没拉起 ${spec.exe}：${launch.error || '未知原因'}`, next: '看 exe 是否存在/可执行；或手动双击试一次' };
  }
  return out;
}

// 审计指针：appendAudit 成功才有，失败如实 null（不假装留痕）。
function auditRef(a) {
  return a && a.ok ? { seq: a.seq, hash: a.hash, path: a.path, at: a.at || null } : null;
}

/**
 * POST /api/restart 的全部逻辑：只认实例名 → 配置取规格 → 核对 → 审计 → 杀+拉起。
 * 返回 { httpStatus, payload }；payload 已经是 gatePayload 形状（tier/auditRef 齐全）。
 */
export async function restartInstance(name) {
  const cfg = loadConfig();
  const inst = findInstance(name);
  const argsHash = hashArgs({ name });
  const auditError = async (code) => auditRef(await appendAudit({
    tier: 2, verb: 'client.restart', who: 'panel', argsHash, decision: 'error', result: { ok: false, code },
  }));

  if (!inst) {
    return {
      httpStatus: 404,
      payload: {
        ok: false, restarted: false, name, canRestart: false,
        error: { code: 'NOT_FOUND', message: `没有这个实例：${name}`, next: 'GET /api/instances 看可用实例名；只接受实例名，不接受 image/exe/命令' },
        auditRef: await auditError('NOT_FOUND'),
      },
    };
  }

  const spec = restartSpecFor(cfg, name);
  const chk = inspectRestartSpec(name, spec);
  if (!chk.ok) {
    return {
      httpStatus: 400,
      payload: {
        ok: false, restarted: false, name, canRestart: false,
        image: chk.image || null,
        error: { code: chk.code, message: chk.message, next: chk.next },
        auditRef: await auditError(chk.code),
      },
    };
  }

  // 1) pending：用户已在页面确认，动作马上要下发
  const pending = await appendAudit({
    tier: 2, verb: 'client.restart', who: 'panel', argsHash, decision: 'pending',
    result: { ok: true, image: chk.image, exe: chk.exe, via: 'explorer.exe', specSource: spec.source },
  });

  // 2) 过闸门执行（L2 放行 + allow 审计）
  const g = await gate({ verb: 'client.restart', args: { name }, who: 'panel', exec: () => restartApp(name, chk) });
  const payload = gatePayload(g);

  // 3) executed / error：结果本身也要入链（kill 后拉起成功与否都在这里）
  const final = await appendAudit({
    tier: 2, verb: 'client.restart', who: 'panel', argsHash,
    decision: payload.ok ? 'executed' : 'error',
    result: {
      ok: Boolean(payload.ok), image: chk.image,
      killCode: payload.kill ? payload.kill.code : null,
      launchOk: payload.launch ? payload.launch.ok : null,
      running: payload.post ? payload.post.running : null,
      ...(payload.ok ? {} : { code: (payload.error && payload.error.code) || 'ERROR' }),
    },
  });

  if (Object.prototype.hasOwnProperty.call(payload, 'ok')) {
    payload.name = name;
    payload.canRestart = true;
    if (!payload.image) payload.image = chk.image;
    payload.auditRefs = { pending: auditRef(pending), allow: payload.auditRef || null, final: auditRef(final) };
  }
  probeCache.delete(name);   // 下次 /api/instances 重新探测这个实例（应用可能正在重启）
  return { httpStatus: 200, payload };
}

// ---------------------------------------------------------------- 状态探测

function statusOfInstance(inst) {
  const rec = tunnelRecs.get(inst.name) || null;
  const cached = probeCache.get(inst.name);
  if (cached && Date.now() - cached.at < PROBE_TTL_MS) return cached.value;
  return null;
}

function probeStatusLabel(status) {
  return ({ online: '在线', unknown: '待证实', unreachable: '不可达', offline: '离线', starting: '连接中' })[status] || status;
}

function failedProbeStatus(name, error) {
  if (error === 'ECONNREFUSED') {
    probeFailures.set(name, PROBE_FAILURE_OFFLINE_THRESHOLD);
    return 'offline';
  }
  const failures = (probeFailures.get(name) || 0) + 1;
  probeFailures.set(name, failures);
  return failures >= PROBE_FAILURE_OFFLINE_THRESHOLD ? 'offline' : 'unknown';
}

async function inspectInstance(inst, opts = {}) {
  const allowAuto = opts.allowAuto !== false && autoConnectEnabled();
  const rec = tunnelRecs.get(inst.name) || null;
  const base = {
    name: inst.name, label: inst.label, kind: inst.kind, host: inst.host,
    transport: inst.transport, source: inst.source, autoConnect: inst.autoConnect,
    note: inst.note || null,
    panelUrl: null, status: 'offline', statusLabel: '离线',
    http: 0, probeMs: null, error: null,
    detail: null,
    tunnel: null,
  };

  if (inst.transport === 'registry' || (!inst.panelPort && inst.registryPort)) {
    // 仅注册成员：可达/可投递一律由共享 route-status 判定，TCP 端口活着只说明“有个口在听”，证明不了能投递。
    const t0 = Date.now();
    const route = await registryRouteStatus(inst.name, inst);
    const view = registryRouteView(route);
    const verified = route.verified;
    const attemptable = route.attemptable;
    const v = {
      ...base,
      status: view.status, statusLabel: view.statusLabel,
      probeMs: Date.now() - t0,
      error: null,
      route,
      deliverable: verified,
      attemptable,
      detail: {
        bridgePort: inst.registryPort ?? null,
        registryRunning: inst.registryRunning,
        version: inst.registryVersion || null,
        reach: inst.reach || null,
        message: view.message,
      },
    };
    probeCache.set(inst.name, { at: Date.now(), value: v });
    return v;
  }

  if (inst.transport === 'local') {
    const t0 = Date.now();
    const h = await httpGet(inst.panelHost, inst.panelPort, '/', PROBE_TIMEOUT_MS);
    const online = h.status >= 200 && h.status < 400;
    const hb = inst.hubPort ? await httpGet(inst.hubHost, inst.hubPort, '/health', PROBE_TIMEOUT_MS) : { ok: false, status: 0 };
    const idx = online ? await httpGet(inst.panelHost, inst.panelPort, '/api/index', DETAIL_TIMEOUT_MS) : { ok: false, status: 0, json: null, error: null };
    const detailOk = Boolean(idx.ok && idx.json && idx.json.ok);
    let status;
    if (online) { probeFailures.delete(inst.name); status = 'online'; }
    else if (h.status > 0) { probeFailures.delete(inst.name); status = 'unreachable'; }
    else status = failedProbeStatus(inst.name, h.error);
    const v = {
      ...base,
      status,
      statusLabel: probeStatusLabel(status),
      panelUrl: `http://${inst.panelHost}:${inst.panelPort}/`,
      http: h.status || 0,
      probeMs: Date.now() - t0,
      error: online ? null : (h.error || (h.status ? `HTTP ${h.status}` : 'no response')),
      detail: detailOk ? {
        peerCount: idx.json.peerCount ?? null,
        messageCount: idx.json.messageCount ?? null,
        projectCount: idx.json.projectCount ?? null,
        taskCount: idx.json.taskCount ?? null,
        treeCounts: (idx.json.tree && idx.json.tree.counts) || null,
        home: idx.json.home || null,
        hubOk: Boolean(hb.ok),
        hubHttp: hb.status || 0,
        hubPort: inst.hubPort || null,
      } : (online ? {
        home: null,
        hubOk: Boolean(hb.ok),
        hubHttp: hb.status || 0,
        hubPort: inst.hubPort || null,
        detailNote: '联络站在线，但 /api/index 读取失败：' + (idx.error || ('HTTP ' + (idx.status || 0))),
      } : null),
    };
    probeCache.set(inst.name, { at: Date.now(), value: v });
    return v;
  }

  // --- ssh：先看隧道，按需（autoConnect）在后台起一次，状态立刻返回，页面会再刷 ---
  let r = rec;
  if (r && r.pid && !isAlive(r.pid)) {
    r.pid = null; r.child = null;
    r.state = 'down';
    r.lastError = r.lastError || '上次的通道进程已不在（客户端按需重连）';
    persistState();
  }
  const tunnelInfo = () => {
    const x = tunnelRecs.get(inst.name);
    if (!x) return { state: 'down', pid: null, localPanelPort: null, localHubPort: null, lastError: null };
    return { state: x.state || 'down', pid: x.pid ?? null, localPanelPort: x.localPanelPort ?? null, localHubPort: x.localHubPort ?? null, lastError: x.lastError ?? null };
  };

  if (!r || !r.localPanelPort) {
    if (allowAuto && inst.autoConnect) {
      ensureTunnel(inst, { force: opts.forceReconnect === true }).catch(() => { /* 失败由状态体现 */ });
      const v = { ...base, status: 'starting', statusLabel: '连接中', panelUrl: `http://127.0.0.1:${inst.prefLocalPanelPort || 0}/`, tunnel: { state: 'starting' }, error: null };
      probeCache.set(inst.name, { at: Date.now(), value: v });
      return v;
    }
    const v = {
      ...base, status: 'offline', statusLabel: '离线',
      panelUrl: `http://127.0.0.1:${inst.prefLocalPanelPort || 0}/`,
      tunnel: tunnelInfo(),
      error: '通道未连接（点「连接」由客户端建立 SSH 转发）',
    };
    probeCache.set(inst.name, { at: Date.now(), value: v });
    return v;
  }

  const t0 = Date.now();
  const h = await httpGet('127.0.0.1', r.localPanelPort, '/', PROBE_TIMEOUT_MS);
  const online = h.status >= 200 && h.status < 400;
  let status;
  if (online) { probeFailures.delete(inst.name); status = 'online'; }
  else if (h.status > 0) { probeFailures.delete(inst.name); status = 'unreachable'; }
  else {
    status = failedProbeStatus(inst.name, h.error);
    // 超时只说明这次没赶上，不能据此判断隧道已断；连续失败或明确拒连后才按需重连。
    if (status === 'offline' && allowAuto && inst.autoConnect && (opts.forceReconnect === true || Date.now() >= (r.nextAttemptAt || 0))) {
      ensureTunnel(inst, { force: opts.forceReconnect === true }).catch(() => {});
    }
  }
  const statusLabel = probeStatusLabel(status);
  const idx = online ? await httpGet('127.0.0.1', r.localPanelPort, '/api/index', DETAIL_TIMEOUT_MS) : { ok: false, status: 0, json: null, error: null };
  const detailOk = Boolean(idx.ok && idx.json && idx.json.ok);
  const v = {
    ...base,
    status, statusLabel,
    panelUrl: `http://127.0.0.1:${r.localPanelPort}/`,
    http: h.status || 0,
    probeMs: Date.now() - t0,
    error: online ? null : (h.error || (h.status ? `HTTP ${h.status}` : '通道转发不通')),
    detail: detailOk ? {
      peerCount: idx.json.peerCount ?? null,
      messageCount: idx.json.messageCount ?? null,
      projectCount: idx.json.projectCount ?? null,
      taskCount: idx.json.taskCount ?? null,
      treeCounts: (idx.json.tree && idx.json.tree.counts) || null,
      home: idx.json.home || null,
      hubOk: null,
    } : (online ? { home: null, hubOk: null, detailNote: '联络站在线，但 /api/index 读取失败：' + (idx.error || ('HTTP ' + (idx.status || 0))) } : null),
    tunnel: tunnelInfo(),
    remote: { panelPort: inst.remotePanelPort || null, hubPort: inst.remoteHubPort || null },
  };
  probeCache.set(inst.name, { at: Date.now(), value: v });
  return v;
}

// ---------------------------------------------------------------- SSH 隧道

function sshArgs(inst, localPanelPort, localHubPort) {
  const target = inst.ssh.target;
  const rp = inst.remotePanelPort;
  const rh = inst.remoteHubPort;
  const tokens = {
    '{target}': target,
    '{localPanelPort}': String(localPanelPort),
    '{remotePanelPort}': String(rp),
    '{localHubPort}': String(localHubPort || ''),
    '{remoteHubPort}': String(rh || ''),
    '{fwdPanel}': `127.0.0.1:${localPanelPort}:127.0.0.1:${rp}`,
    '{fwdHub}': localHubPort && rh ? `127.0.0.1:${localHubPort}:127.0.0.1:${rh}` : '',
  };
  const sub = (s) => Object.entries(tokens).reduce((acc, [k, v]) => acc.split(k).join(v), String(s));
  if (Array.isArray(inst.ssh.args) && inst.ssh.args.length) {
    return inst.ssh.args.map(sub).filter((s) => s !== '');
  }
  const args = [
    '-N',
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ConnectTimeout=8',
    '-L', tokens['{fwdPanel}'],
  ];
  if (tokens['{fwdHub}']) args.push('-L', tokens['{fwdHub}']);
  for (const a of inst.ssh.extraArgs) args.push(sub(a));
  args.push(target);
  return args;
}

function ensureTunnel(inst, opts = {}) {
  const name = inst.name;
  if (inflight.has(name)) return inflight.get(name);
  const p = doEnsureTunnel(inst, opts.force === true).finally(() => inflight.delete(name));
  inflight.set(name, p);
  return p;
}

async function doEnsureTunnel(inst, force) {
  if (!inst.ssh || !inst.ssh.target || !inst.remotePanelPort) {
    return { ok: false, reason: 'SSH 配置不全（需要 ssh.target 与 remote.panelPort）' };
  }
  let rec = tunnelRecs.get(inst.name) || null;
  const now = Date.now();
  if (!force && rec && rec.nextAttemptAt && now < rec.nextAttemptAt) {
    return { ok: false, reason: '退避中，稍后再试', rec };
  }

  // 1) 通道可能已经活着（上一轮客户端留下的 ssh，或已经在跑）：先认领
  if (rec && rec.localPanelPort) {
    const h = await httpGet('127.0.0.1', rec.localPanelPort, '/api/index', 1200);
    if (h.ok) {
      rec.state = 'up'; rec.lastError = null; rec.attempts = 0; rec.nextAttemptAt = 0;
      persistState();
      return { ok: true, rec, adopted: true };
    }
    if (rec.pid && isAlive(rec.pid)) {
      if (await identifyTunnelPid(rec.pid, inst, rec.localPanelPort)) {
        await stopTunnelProcess(rec.pid, inst, rec.localPanelPort);
      }
    }
    rec.pid = null; rec.child = null;
  }

  // 2) 选本机端口（优先配置/上次用过的，被占就临时挑一个），再起 ssh
  const lp = await choosePort(inst.prefLocalPanelPort || (rec && rec.localPanelPort) || 0);
  const lh = inst.remoteHubPort
    ? await choosePort(inst.prefLocalHubPort || (rec && rec.localHubPort) || 0, lp)
    : null;
  if (!lp) return { ok: false, reason: '本机找不到空闲端口' };

  rec = {
    ...(rec || {}),
    state: 'starting', localPanelPort: lp, localHubPort: lh || null,
    lastError: null, startedAt: new Date().toISOString(), nextAttemptAt: 0,
  };
  tunnelRecs.set(inst.name, rec);

  const args = sshArgs(inst, lp, lh);
  const bin = inst.ssh.bin || 'ssh';
  let fd = null;
  let child;
  try {
    fs.mkdirSync(path.dirname(tunnelLogPath(inst.name)), { recursive: true });
    fd = fs.openSync(tunnelLogPath(inst.name), 'a');
    child = spawn(bin, args, { windowsHide: true, stdio: ['ignore', fd, fd] });
  } catch (e) {
    if (fd != null) { try { fs.closeSync(fd); } catch { /* 已关 */ } }
    rec.state = 'error'; rec.lastError = `起不来 ${bin}：${String((e && e.message) || e)}`;
    rec.attempts = (rec.attempts || 0) + 1;
    rec.nextAttemptAt = Date.now() + Math.min(SSH_BACKOFF_MAX_MS, 5000 * 2 ** Math.min(rec.attempts - 1, 4));
    persistState();
    return { ok: false, reason: rec.lastError, rec };
  } finally {
    if (fd != null) { try { fs.closeSync(fd); } catch { /* 已关 */ } }
  }

  rec.child = child;
  rec.pid = child.pid;
  child.on('exit', (code, signal) => {
    const r = tunnelRecs.get(inst.name);
    if (!r || r.child !== child) return;
    r.child = null; r.pid = null;
    if (r.state !== 'up') {
      r.state = 'down';
      r.lastError = `ssh 退出（code ${code}${signal ? `, ${signal}` : ''}）`;
      r.attempts = (r.attempts || 0) + 1;
      r.nextAttemptAt = Date.now() + Math.min(SSH_BACKOFF_MAX_MS, 5000 * 2 ** Math.min(r.attempts - 1, 4));
    } else {
      r.state = 'down';
      r.lastError = `ssh 断开（code ${code}${signal ? `, ${signal}` : ''}），下次探测时按退避重连`;
      r.attempts = (r.attempts || 0) + 1;
      r.nextAttemptAt = Date.now() + Math.min(SSH_BACKOFF_MAX_MS, 5000 * 2 ** Math.min(r.attempts - 1, 4));
    }
    persistState();
    scheduleReconnect(inst, r);
  });
  child.on('error', (e) => {
    const r = tunnelRecs.get(inst.name);
    if (!r || r.child !== child) return;
    r.state = 'error'; r.lastError = String((e && e.message) || e);
    persistState();
  });
  persistState();

  // 3) 等通道可用：HTTP 有响应（哪怕 404）或 TCP 能连上，就说明转发已建立；远端联络站本身坏掉不怪通道
  const deadline = Date.now() + SSH_CONNECT_TIMEOUT_MS;
  for (;;) {
    if (child.exitCode != null) {
      rec.state = 'down';
      rec.lastError = rec.lastError || `ssh 退出（code ${child.exitCode}）`;
      rec.attempts = (rec.attempts || 0) + 1;
      rec.nextAttemptAt = Date.now() + Math.min(SSH_BACKOFF_MAX_MS, 5000 * 2 ** Math.min(rec.attempts - 1, 4));
      persistState();
      return { ok: false, reason: rec.lastError, rec };
    }
    const h = await httpGet('127.0.0.1', lp, '/api/index', 900);
    if (h.status > 0) {
      rec.state = 'up'; rec.lastError = null; rec.attempts = 0; rec.nextAttemptAt = 0;
      persistState();
      return { ok: true, rec, http: h.status };
    }
    const tcp = await tcpProbe('127.0.0.1', lp, 500);
    if (tcp.ok) {
      rec.state = 'up'; rec.lastError = null; rec.attempts = 0; rec.nextAttemptAt = 0;
      persistState();
      return { ok: true, rec, note: 'TCP 已通，远端联络站暂无 HTTP 响应' };
    }
    if (Date.now() >= deadline) {
      await stopTunnelProcess(child.pid, inst, lp);
      rec.child = null; rec.pid = null;
      rec.state = 'down';
      rec.lastError = 'SSH 转发在超时内没建起来（检查网络/免密/远端服务）';
      rec.attempts = (rec.attempts || 0) + 1;
      rec.nextAttemptAt = Date.now() + Math.min(SSH_BACKOFF_MAX_MS, 5000 * 2 ** Math.min(rec.attempts - 1, 4));
      persistState();
      return { ok: false, reason: rec.lastError, rec };
    }
    await sleep(250);
  }
}

// ssh 断开后按退避自愈一次：事件驱动（child exit 触发），单实例只挂一个定时器，不是轮询。
function scheduleReconnect(inst, rec) {
  if (!autoConnectEnabled() || !inst || !inst.autoConnect) return;
  if (reconnectTimers.has(inst.name)) return;
  const wait = rec && rec.nextAttemptAt ? rec.nextAttemptAt - Date.now() : 1000;
  const delay = Math.max(1000, Math.min(SSH_BACKOFF_MAX_MS, wait));
  const t = setTimeout(() => {
    reconnectTimers.delete(inst.name);
    ensureTunnel(inst, { force: false }).catch(() => {});
  }, delay);
  if (typeof t.unref === 'function') t.unref();
  reconnectTimers.set(inst.name, t);
}

async function stopAllTunnels() {
  for (const t of reconnectTimers.values()) { try { clearTimeout(t); } catch { /* 已触发 */ } }
  reconnectTimers.clear();
  for (const [name, r] of tunnelRecs) {
    if (!r || !Number.isInteger(r.pid) || !isAlive(r.pid)) continue;
    try {
      // 自己拉起的子进程直接收；恢复来的旧 ssh 先核命令行
      if (r.child && r.child.exitCode == null) process.kill(r.pid);
      else {
        const inst = lastInstances.get(name);
        if (inst && r.localPanelPort && await identifyTunnelPid(r.pid, inst, r.localPanelPort)) process.kill(r.pid);
      }
    } catch { /* 已退出 */ }
  }
}

let lastInstances = new Map();  // name -> inst（供退出清理时核命令行用）

// ---------------------------------------------------------------- HTTP

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': CSP });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const ct = req.headers['content-type'] || '';
    if (!ct.includes('application/json')) { reject({ code: 415, msg: 'Content-Type must be application/json' }); return; }
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) reject({ code: 413, msg: 'body too large' }); else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject({ code: 400, msg: 'invalid JSON' }); } });
    req.on('error', () => reject({ code: 400, msg: 'read error' }));
  });
}

// 向某个实例联络站发 JSON（投递消息用）。只打 127.0.0.1/隧道本地口，不碰公网。
function httpPostJson(host, port, pathname, payload, timeoutMs = 6000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let req;
    try {
      const body = JSON.stringify(payload ?? {});
      req = http.request({
        host, port, path: pathname, method: 'POST', timeout: timeoutMs,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), accept: 'application/json' },
      }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { if (raw.length < 262144) raw += c; });
        res.on('end', () => {
          let j = null;
          try { j = JSON.parse(raw); } catch { /* 非 JSON 有响应也如实带回状态码 */ }
          finish({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json: j, body: raw.slice(0, 400) });
        });
        res.on('error', () => finish({ ok: false, status: 0, error: 'response error' }));
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', (e) => finish({ ok: false, status: 0, error: (e && (e.code || e.message)) || 'error' }));
      req.end(body);
    } catch (e) {
      finish({ ok: false, status: 0, error: String((e && e.message) || e) });
    }
  });
}

function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? '/index.html' : urlPath;
  if (rel.includes('..') || rel.includes('\\')) { json(res, 400, { error: 'bad path' }); return; }
  const abs = path.join(PUBLIC, rel);
  if (!abs.startsWith(PUBLIC)) { json(res, 400, { error: 'bad path' }); return; }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) { json(res, 404, { error: 'not found' }); return; }
  const ext = path.extname(abs);
  res.writeHead(200, { 'content-type': (MIME[ext] || 'application/octet-stream') + '; charset=utf-8', 'content-security-policy': CSP, 'cache-control': ['.html','.js','.css'].includes(ext) ? 'no-store, must-revalidate' : 'public, max-age=60' });
  fs.createReadStream(abs).pipe(res);
}

async function listInstances(opts = {}) {
  const cfg = loadConfig();
  const reg = readRegistrySource(cfg);
  const list = buildInstanceList(cfg, reg);
  lastInstances = new Map(list.map((x) => [x.name, x]));
  const cur = currentName(cfg);
  const results = await Promise.all(list.map(async (inst) => {
    if (opts.only && inst.name !== opts.only) {
      const hit = probeCache.get(inst.name);
      if (hit) return hit.value;
    }
    try { return await inspectInstance(inst, opts); }
    catch (e) { return { name: inst.name, label: inst.label, kind: inst.kind, host: inst.host, transport: inst.transport, source: inst.source, note: inst.note || null, status: 'unknown', statusLabel: '待证实', error: String((e && e.message) || e), panelUrl: null, tunnel: null, detail: null, autoConnect: inst.autoConnect }; }
  }));
  return {
    ok: true,
    updatedAt: new Date().toISOString(),
    home: homeDir(),
    clientPort: currentPort,
    configPath: instancesConfigPath(),
    configExists: fs.existsSync(instancesConfigPath()),
    registry: { found: reg.found, path: reg.path, format: reg.format, count: Object.keys(reg.instances || {}).length },
    default: (cfg && typeof cfg.default === 'string' && cfg.default) || null,
    autoConnect: autoConnectEnabled(),
    current: cur,
    instances: results,
  };
}

function findInstance(name) {
  const cfg = loadConfig();
  const reg = readRegistrySource(cfg);
  const list = buildInstanceList(cfg, reg);
  lastInstances = new Map(list.map((x) => [x.name, x]));
  return list.find((x) => x.name === name) || null;
}

async function connectInstance(name, { force = true } = {}) {
  const inst = findInstance(name);
  if (!inst) return { ok: false, error: { code: 'NOT_FOUND', message: `没有这个实例：${name}`, next: 'GET /api/instances 看可用实例' } };
  if (inst.transport === 'registry') {
    return {
      ok: false, instance: await inspectInstance(inst, { allowAuto: false }),
      error: { code: 'NO_PANEL', message: `实例 ${name} 只有登记/投递通道，没有可打开的联络站页面`, next: '投递走 harness 通道；要在这里打开它，请在 app-instances.json 里给它配 panel' },
    };
  }
  if (inst.transport === 'ssh') {
    const r = await ensureTunnel(inst, { force });
    if (!r.ok) {
      const v = await inspectInstance(inst, { allowAuto: false });
      return { ok: false, error: { code: 'TUNNEL_DOWN', message: `SSH 通道没建起来：${r.reason || r.rec?.lastError || '未知原因'}`, next: '检查 ssh 免密与远端 agent-link 是否在跑' }, instance: v };
    }
  }
  const v = await inspectInstance(inst, { allowAuto: false });
  if (v.status !== 'online') {
    return { ok: false, error: { code: 'UNREACHABLE', message: `实例 ${name} 现在${v.statusLabel}：${v.error || '无响应'}`, next: inst.transport === 'local' ? '先把本机服务起起来：node service.mjs start' : '看远端的 agent-link 联络站是否在跑' }, instance: v };
  }
  setCurrent(name);
  probeCache.set(inst.name, { at: Date.now(), value: v });
  return { ok: true, name, panelUrl: v.panelUrl, instance: v };
}

// ---------------------------------------------------------------- 配置即声明

// 把「已知会接入、但还没自注册」的实例写进 hub registry（declare.mjs）。
// 启动一次 + 手动刷新(fresh=1)补一次；POST /api/declare 也可单独触发。幂等，已有 mcp-register 不覆盖。
function runDeclare(reason) {
  try {
    const cfg = loadConfig();
    const reg = readRegistrySource(cfg);
    const r = declareKnown({ instances: reg.instances });
    logLine(`declare(${reason})：发现 ${r.discovered.length}，新声明 ${r.declared.length}，未变 ${r.unchanged.length}，跳过 ${r.skipped.length}，错误 ${r.errors.length}`);
    for (const e of r.errors.slice(0, 3)) logLine(`declare 错误（${e.name}）：${e.message}`);
    return r;
  } catch (e) {
    logLine(`declare(${reason}) 失败：${String((e && e.message) || e)}`);
    return { ok: false, discovered: [], declared: [], unchanged: [], skipped: [], errors: [{ name: '(client)', message: String((e && e.message) || e) }] };
  }
}

// ---------------------------------------------------------------- 跨实例聚合（只读）

const AGG_LIMIT_DEFAULT = 120;
const AGG_LIMIT_MAX = 500;

function aggregateLimit(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return AGG_LIMIT_DEFAULT;
  return Math.min(Math.max(Math.trunc(n), 1), AGG_LIMIT_MAX);
}

function panelAddr(panelUrl) {
  try {
    const u = new URL(String(panelUrl));
    return { host: u.hostname, port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80) };
  } catch { return null; }
}

function instanceNextStep(inst) {
  if (inst && inst.transport === 'ssh') return '点实例卡上的「重连」；仍失败就看 ssh 免密与远端 agent-link 是否在跑';
  if (inst && inst.transport === 'registry') return '在 app-instances.json 里给它配 panel 地址，或让那边跑起 hub+联络站';
  return '确认本机联络站在跑：node service.mjs start';
}

// 逐实例取数：一个实例坏掉只标它 unreachable，绝不整体挂。
// 「可达」= 真的有一个能读 /api/index 的联络站；只有 bridge 端口的登记项一律算未接入，不假装可达。
async function aggregateInstance(inst, limit) {
  let v;
  try { v = await inspectInstance(inst, { allowAuto: true }); }
  catch (e) { v = { status: 'offline', statusLabel: '探测失败', panelUrl: null, error: String((e && e.message) || e) }; }
  const reachable = v.status === 'online' && inst.transport !== 'registry' && Boolean(v.panelUrl);
  const route = v.route || null;
  const deliverable = Boolean(route && route.verified);
  const attemptable = Boolean(route && route.attemptable);
  let error = null;
  if (!reachable) {
    if (inst.transport === 'registry') {
      // 有路由证据就不打红条：verified 只证明可投递，不证明能读它的消息；两者都不成立才如实标不可用。
      if (!deliverable && !attemptable) {
        error = {
          message: (v.detail && v.detail.message) || '没有可用的投递通道；未接入聚合',
          next: '在 app-instances.json 里给它配 panel 地址，或让它加载 harness 通道（如 Qoder session-bridge）',
        };
      }
    } else {
      error = { message: v.error || v.statusLabel || '不可达', next: instanceNextStep(inst) };
    }
  }
  const row = {
    name: inst.name, label: inst.label, kind: inst.kind, transport: inst.transport,
    note: inst.note || null, status: v.status, statusLabel: v.statusLabel,
    reachable, deliverable, attemptable, route, panelUrl: v.panelUrl || null,
    hubOk: v.detail ? (v.detail.hubOk ?? null) : null,
    peers: [], messages: [], peerCount: 0, messageCount: 0, totalMessages: 0,
    error,
  };
  const addr = reachable ? panelAddr(v.panelUrl) : null;
  if (!addr) return row;
  const [idx, msgs] = await Promise.all([
    httpGet(addr.host, addr.port, '/api/index', 5000),
    httpGet(addr.host, addr.port, `/api/messages?limit=${limit}`, 5000),
  ]);
  if (idx.ok && idx.json && idx.json.ok) {
    row.peers = (Array.isArray(idx.json.peers) ? idx.json.peers : []).map((p) => ({
      name: p.name, displayName: p.displayName ?? p.name, kind: p.kind ?? null,
      capabilities: Array.isArray(p.capabilities) ? p.capabilities : [],
      reach: p.reach ?? null, source: p.source ?? null, note: p.note ?? null,
      online: Boolean(p.online ?? p.reportedAt),
    }));
    row.peerCount = idx.json.peerCount ?? row.peers.length;
  } else {
    row.error = { message: '联系人读取失败：' + (idx.error || `HTTP ${idx.status || 0}`), next: '点「刷新」重试；确认联络站 /api/index 可用' };
  }
  if (msgs.ok && msgs.json && msgs.json.ok) {
    // 联络站的 /api/messages 只透传 from/to/text/at/meta；scope 在读侧统一归类（含 legacy），
    // meta.scope 是客户端群发/私聊穿过面板 hop 的载体。
    row.messages = (Array.isArray(msgs.json.messages) ? msgs.json.messages : []).map((m) => annotateMessage(m));
    row.totalMessages = msgs.json.total ?? row.messages.length;
    row.messageCount = row.messages.length;
  } else if (!row.error) {
    row.error = { message: '消息读取失败：' + (msgs.error || `HTTP ${msgs.status || 0}`), next: '点「刷新」重试；确认联络站 /api/messages 可用' };
  }
  return row;
}

// 联系人 = 各实例 peers 并集；同名去重，记下出现在哪些实例、来源集合。
function mergeContacts(rows) {
  const map = new Map();
  for (const row of rows) {
    for (const p of row.peers) {
      let c = map.get(p.name);
      if (!c) {
        c = { name: p.name, displayName: p.displayName, kind: p.kind, capabilities: [], reach: p.reach || null, notes: [], online: false, instances: [], sources: [], source: null };
        map.set(p.name, c);
      }
      if (p.reach && !c.reach) c.reach = p.reach;
      if (p.note && !c.notes.includes(p.note)) c.notes.push(p.note);
      for (const cap of p.capabilities) if (!c.capabilities.includes(cap)) c.capabilities.push(cap);
      if (!c.instances.includes(row.name)) c.instances.push(row.name);
      if (p.source && !c.sources.includes(p.source)) c.sources.push(p.source);
      if (p.online) { c.online = true; c.source = p.source || c.source; }
      else if (!c.source) c.source = p.source || null;
    }
  }
  const list = [...map.values()];
  list.sort((a, b) => String(a.displayName || a.name).localeCompare(String(b.displayName || b.name), 'zh-CN'));
  return list;
}

// 客户端直投会话的消息只落在本机（bridge 的 /inject 不进 mailbox）；单独记账，再并进时间线。
function clientChatPath() { return path.join(homeDir(), 'client-chat.jsonl'); }

function appendClientChat(rec) {
  try {
    fs.mkdirSync(path.dirname(clientChatPath()), { recursive: true });
    fs.appendFileSync(clientChatPath(), JSON.stringify(rec) + '\n');
  } catch { /* 记账失败不影响投递结果，但不能反过来假装成功 */ }
}

function readClientChat(limit = 200) {
  let text = '';
  try { text = fs.readFileSync(clientChatPath(), 'utf8'); } catch { return []; }
  const lines = text.split('\n').filter(Boolean);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    let r;
    try { r = JSON.parse(lines[i]); } catch { continue; }
    if (!r || typeof r !== 'object') continue;
    out.push({
      id: `client-${i}`,
      from: 'user',
      to: r.instance,
      text: r.text,
      at: r.at,
      instance: r.instance,
      instanceLabel: r.instance,
      channel: 'qoder-session',
      sessionId: r.sessionId || null,
      sessionTitle: r.sessionTitle || null,
      ok: r.ok !== false,
      error: r.error || null,
      scope: 'direct',
      fromKind: 'user',
      toKind: 'agent',
    });
  }
  return out.slice(-limit);
}

// ---------------------------------------------------------------- 用户已读游标（UI 未读角标）

// 两个游标互不干扰：
//   run/inbox-cursor-<peer>.json = Agent 自己的已读/已确认位置（link_inbox/link_ack 推进，是送达凭据）；
//   run/client-read-<peer>.json  = 人的界面看到哪儿了（点角标/打开该实例私聊推进），只供角标显示。
function userReadCursorPath(peer) {
  return path.join(homeDir(), 'run', `client-read-${peer}.json`);
}

function readUserCursor(peer) {
  try {
    const j = JSON.parse(fs.readFileSync(userReadCursorPath(peer), 'utf8'));
    return Number.isInteger(j.cursor) && j.cursor > 0 ? j.cursor : 0;
  } catch { return 0; }
}

function recordUserCursor(peer, cursor) {
  const c = Number(cursor);
  if (!Number.isInteger(c) || c < 0) return false;
  if (c <= readUserCursor(peer)) return false; // 只前进，不回退
  try {
    fs.mkdirSync(path.join(homeDir(), 'run'), { recursive: true });
    fs.writeFileSync(userReadCursorPath(peer), JSON.stringify({ peer, cursor: c, at: new Date().toISOString() }) + '\n');
    return true;
  } catch { return false; }
}

// 用户应看到的未读 = 本机信箱各 peer 里 scope=direct 且 from/to 含用户侧的消息，行号 > 用户游标。
// agent↔agent 协作消息（scope=agent）与用户群发（scope=group）都不计入。
function userUnreadByPeer() {
  let files = [];
  try { files = fs.readdirSync(path.join(homeDir(), 'mailbox')).filter((x) => x.endsWith('.jsonl')).sort(); } catch { return []; }
  const rows = [];
  for (const f of files) {
    const peer = f.replace(/\.jsonl$/, '');
    if (badName(peer)) continue;
    let total = 0;
    let messages = [];
    try {
      const r = inbox({ name: peer, since: 0, limit: 100000 });
      total = r.total || 0;
      messages = r.messages || [];
    } catch { continue; }
    const relevant = messages.filter((m) => m.scope === 'direct' && (m.fromKind === 'user' || m.toKind === 'user'));
    const cursor = readUserCursor(peer);
    rows.push({ peer, total, direct: relevant.length, cursor, unread: relevant.filter((m) => m.id > cursor).length });
  }
  return rows;
}

// 群聊时间线 = 各实例最近消息 + 本机直投会话消息合并、按时间排序，每条带实例标签。
function mergeMessages(rows, extra = []) {
  const out = [];
  for (const row of rows) {
    for (const m of row.messages) out.push({ ...m, instance: row.name, instanceLabel: row.label });
  }
  for (const m of extra) out.push(m);
  out.sort((a, b) => {
    const ta = a.at ? Date.parse(a.at) : 0;
    const tb = b.at ? Date.parse(b.at) : 0;
    if (ta !== tb) return ta - tb;
    const ka = `${a.instance}:${a.id}`;
    const kb = `${b.instance}:${b.id}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return out.slice(-AGG_LIMIT_MAX);
}

function configuredDefaultInstance(cfg) {
  const names = Object.keys((cfg && cfg.instances) || {});
  if (cfg && typeof cfg.default === 'string' && names.includes(cfg.default)) return cfg.default;
  if (names.includes('linux')) return 'linux';
  return names[0] || null;
}

function pickDefaultInstance(cfg, rows) {
  const names = Object.keys((cfg && cfg.instances) || {});
  if (cfg && typeof cfg.default === 'string' && names.includes(cfg.default)) return cfg.default;
  if (names.includes('linux')) return 'linux';
  const online = rows.find((r) => r.reachable);
  return online ? online.name : (names[0] || null);
}

export async function buildAggregate(opts = {}) {
  const cfg = loadConfig();
  const reg = readRegistrySource(cfg);
  const list = buildInstanceList(cfg, reg);
  lastInstances = new Map(list.map((x) => [x.name, x]));
  const limit = aggregateLimit(opts.limit);
  const rows = await Promise.all(list.map((inst) => aggregateInstance(inst, limit)));
  const contacts = mergeContacts(rows);
  const messages = mergeMessages(rows, readClientChat(limit));
  return {
    ok: true,
    updatedAt: new Date().toISOString(),
    home: homeDir(),
    limit,
    configPath: instancesConfigPath(),
    defaultInstance: pickDefaultInstance(cfg, rows),
    instances: rows,
    contacts,
    messages,
    totals: {
      instances: rows.length,
      reachable: rows.filter((r) => r.reachable).length,
      contacts: contacts.length,
      messages: messages.length,
      scopes: countScopes(messages),
    },
    note: '聚合只读：联系人/消息来自各实例联络站 /api/index 与 /api/messages；消息带 scope(direct=用户私聊/group=用户群发/agent=Agent 协作) 与 fromKind(user|agent)；发送按所选实例投递（默认权威实例）',
  };
}

// ---------------------------------------------------------------- 按实例投递

async function resolveSendTarget(inst) {
  if (!inst) return { ok: false, error: { code: 'NOT_FOUND', message: '没有这个实例', next: 'GET /api/aggregate 看可用实例' } };
  if (inst.transport === 'registry') {
    return { ok: false, error: { code: 'NO_PANEL', message: `实例 ${inst.name} 只有登记信息（bridge 端口），没有可投递的对话联络站`, next: '在 app-instances.json 里给它配 panel，或让那边跑起 agent-link hub+联络站' } };
  }
  if (inst.transport === 'ssh') {
    const rec = tunnelRecs.get(inst.name) || null;
    if ((!rec || !rec.localPanelPort) && autoConnectEnabled() && inst.autoConnect) {
      try { await ensureTunnel(inst, { force: false }); } catch { /* 失败由下面探测如实体现 */ }
    }
  }
  const cached = statusOfInstance(inst);
  const v = cached && cached.status === 'online' ? cached : await inspectInstance(inst, { allowAuto: false });
  if (v.status !== 'online') {
    return { ok: false, error: { code: 'UNREACHABLE', message: `实例 ${inst.name} 现在${v.statusLabel}：${v.error || '无响应'}`, next: instanceNextStep(inst) } };
  }
  const addr = panelAddr(v.panelUrl);
  if (!addr) return { ok: false, error: { code: 'NO_PANEL', message: `实例 ${inst.name} 没有可用的联络站地址`, next: instanceNextStep(inst) } };
  return { ok: true, host: addr.host, port: addr.port, panelUrl: v.panelUrl, instance: v };
}

// scope 走 meta 穿过联络站 hop：联络站的 /api/send 原样转交 meta（它不解析 scope），
// 落盘后由 mailbox 在读侧按 meta.scope 归类，私聊/群发语义不丢。
async function sendThroughInstance(name, to, text, scope) {
  const inst = findInstance(name);
  const target = await resolveSendTarget(inst);
  if (!target.ok) return { ok: false, delivered: false, instance: name, error: target.error };
  const r = await httpPostJson(target.host, target.port, '/api/send', { to, text, meta: { scope } });
  if (!r.json) {
    return {
      ok: false, delivered: false, instance: name, panelUrl: target.panelUrl,
      error: { code: 'PANEL_UNREACHABLE', message: `联络站投递失败（HTTP ${r.status || 0}）：${r.error || '无 JSON 响应'}`, next: '点「刷新」看实例状态；联络站可能刚重启' },
    };
  }
  // 联络站侧还会再过一次 panel.send（含级联高危判定）；它的 ok/error 原样带回。
  return { ...r.json, instance: name, panelUrl: target.panelUrl };
}

// ---------------------------------------------------------------- 会话目录（选会话 / 登记管理会话）

const SESSION_PROXY_TIMEOUT_MS = 4000;

function truthyFlag(v) {
  return ['1', 'true', 'yes', 'on'].includes(String(v == null ? '' : v).toLowerCase());
}

// 本机 registry peer 才直接读宿主库；其余（local/ssh 配置实例）代理到它的联络站。
function isLocalRegistryPeer(name) {
  const j = readJSON(registryPath());
  const inst = j && j.instances && typeof j.instances === 'object' && !Array.isArray(j.instances) ? j.instances : null;
  return Boolean(inst && Object.prototype.hasOwnProperty.call(inst, name));
}

// L1 本机写：直接写盘 + 审计（与 gate 的 allow 记录同形）。
// 不走 gate 是因为动作动词未在 VERB_TIERS 登记，gate 会把未分级动词按 L5 挂成待审批。
async function auditedWrite(verb, args, fn) {
  const argsHash = hashArgs(args);
  let result;
  try { result = await fn(); }
  catch (e) {
    result = { ok: false, error: { code: 'SESSION_WRITE_FAILED', message: String((e && e.message) || e).slice(0, 300), next: '看 client 日志；写盘或 registry 锁可能失败' } };
  }
  const failed = Boolean(result && result.ok === false);
  let audit = null;
  try {
    audit = await appendAudit({
      tier: 1, verb, who: 'client', argsHash,
      decision: failed ? 'error' : 'allow',
      result: failed ? { ok: false, code: (result.error && result.error.code) || 'ERROR' } : { ok: true },
    }, { create: true });
  } catch (e) {
    audit = { ok: false, error: { code: 'AUDIT_FAILED', message: String((e && e.message) || e).slice(0, 200), next: '写盘可能已生效但审计没落；检查 TREE_HOME 是否可写' } };
  }
  const out = { ...(result || { ok: true }), tier: 1, verb, auditRef: auditRef(audit) };
  if (audit && audit.ok === false) out.auditError = audit.error;
  return out;
}

// 代理到实例联络站的 /api/sessions（超时 4000ms）。联络站回了什么就原样带走，失败如实标。
async function proxySessionsToPanel(name, includeArchived) {
  const inst = findInstance(name);
  if (!inst) {
    return {
      ok: false, instance: name, via: null,
      error: { code: 'UNKNOWN_INSTANCE', message: `本机 registry 与 app-instances.json 都没有实例：${name}`, next: 'GET /api/instances 看可用实例；GET /api/aggregate 看各实例可达性' },
    };
  }
  const target = await resolveSendTarget(inst);
  if (!target.ok) return { ok: false, instance: name, via: 'panel', error: target.error };
  const qs = `/api/sessions?instance=${encodeURIComponent(name)}${includeArchived ? '&includeArchived=1' : ''}`;
  const r = await httpGet(target.host, target.port, qs, SESSION_PROXY_TIMEOUT_MS);
  if (r.json && Object.prototype.hasOwnProperty.call(r.json, 'ok')) {
    return { ...r.json, via: 'panel', panelUrl: target.panelUrl };
  }
  if (r.status && r.status !== 404) {
    return {
      ok: false, instance: name, via: 'panel', panelUrl: target.panelUrl,
      error: { code: 'UNREACHABLE', message: `联络站 /api/sessions 取不到（HTTP ${r.status}）：${r.error || (r.json && r.json.error) || '无 JSON 响应'}`, next: instanceNextStep(inst) },
    };
  }
  if (r.status === 404 && !r.json) {
    return {
      ok: false, instance: name, via: 'panel', panelUrl: target.panelUrl,
      error: { code: 'UNREACHABLE', message: `联络站没有 /api/sessions 路由（HTTP 404）：${r.error || '无 JSON 响应'}`, next: '把那边 agent-link 升级到带 /api/sessions 的版本' },
    };
  }
  // 老联络站对未知 /api/* 回 {"error":"unknown api"}：路由不存在，如实说，不假装成功
  return {
    ok: false, instance: name, via: 'panel', panelUrl: target.panelUrl,
    error: { code: 'PANEL_NO_ROUTE', message: `联络站没有 /api/sessions 路由（HTTP ${r.status || 0}）：${(r.json && r.json.error) || r.body || 'unknown api'}`, next: '把那边 agent-link 升级到带 /api/sessions 的版本' },
  };
}


// ---------------------------------------------------------------- 客户端 UI 事件（只发信号，不搬数据）
// 这不是 Agent 消息通道：只通知本机页面“某处变了”，不写事件日志、不调用 deliver/桥。
const clientSseClients = new Set();
const CLIENT_SSE_MAX_CLIENTS = 16;
const CLIENT_SSE_MAX_BUFFER = 64 * 1024;
let clientEventTimer = null;
let clientEventPending = new Set();

function broadcastClientEvent(kind) {
  if (!clientSseClients.size) return;
  const payload = `event: changed
data: ${JSON.stringify({ kind, at: new Date().toISOString() })}

`;
  for (const res of [...clientSseClients]) {
    if (res.writableLength > CLIENT_SSE_MAX_BUFFER) {
      try { res.destroy(); } catch { /* ignore */ }
      clientSseClients.delete(res);
      continue;
    }
    try { res.write(payload); } catch { clientSseClients.delete(res); }
  }
}

function scheduleClientEvent(kind = 'changed') {
  clientEventPending.add(kind);
  if (clientEventTimer || !clientSseClients.size) return;
  clientEventTimer = setTimeout(() => {
    clientEventTimer = null;
    const kinds = [...clientEventPending].sort();
    clientEventPending = new Set();
    broadcastClientEvent(kinds.length === 1 ? kinds[0] : 'changed');
  }, 250);
  if (typeof clientEventTimer.unref === 'function') clientEventTimer.unref();
}

function startClientWatchers() {
  try {
    fs.mkdirSync(homeDir(), { recursive: true });
    const w = fs.watch(homeDir(), (evt, fn) => {
      if (!fn || String(fn) === 'app-instances.json') scheduleClientEvent('config');
    });
    w.on('error', () => { /* keep alive; config refresh remains manual */ });
  } catch { /* HOME 不可监视：不阻断客户端 */ }
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${currentPort}`);
  const p = u.pathname;

  if (p === '/api/health' && req.method === 'GET') {
    const cfg = readJSON(instancesConfigPath());
    const count = cfg && cfg.instances && typeof cfg.instances === 'object' ? Object.keys(cfg.instances).length : 0;
    return json(res, 200, {
      ok: true, server: CLIENT_SERVER, home: homeDir(), port: currentPort,
      current: currentName(cfg), instanceCount: count, configPath: instancesConfigPath(), startedAt,
    });
  }

  if (p === '/api/instances' && req.method === 'GET') {
    const fresh = u.searchParams.get('fresh') === '1';
    const only = String(u.searchParams.get('only') || '').trim() || null;
    if (fresh) {
      if (only) probeCache.delete(only);   // 只让这一个实例重新探测，其余吃缓存
      else {
        probeCache.clear();
        runDeclare('refresh');   // 手动刷新时补一次声明（幂等；已有 mcp-register 不覆盖）
      }
    }
    return json(res, 200, await listInstances({ forceReconnect: fresh, only }));
  }

  // 配置即声明：把配置里已知的接入意图登记进 hub registry（L1，幂等）。
  if (p === '/api/declare' && req.method === 'POST') {
    const g = await gate({
      verb: 'client.declare', args: {}, who: 'client',
      exec: async () => {
        const cfg = loadConfig();
        const reg = readRegistrySource(cfg);
        return declareKnown({ instances: reg.instances });
      },
    });
    return json(res, 200, gatePayload(g));
  }

  // 节点控制台：绑定/指令/动作/活动，全部透传到所选实例的联络站（本阶段只支持同机 local）。
  if ((p === '/api/console' || p.startsWith('/api/console/')) && (req.method === 'GET' || req.method === 'POST')) {
    const isGet = req.method === 'GET';
    let body = {};
    if (!isGet) {
      try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { ok: false, error: { code: 'BAD_INPUT', message: e.msg } }); }
    }
    const panelName = String((isGet ? u.searchParams.get('panel') : body.panel) || '').trim();
    const inst = panelName ? findInstance(panelName) : null;
    if (!inst) return json(res, 404, { ok: false, error: { code: 'NO_PANEL_INSTANCE', message: '没有这个联络站实例：' + panelName, next: '项目页选一个实例' } });
    if (inst.transport === 'ssh') {
      return json(res, 501, { ok: false, error: { code: 'UNSUPPORTED_CROSS_HOST', message: '跨机 Linux 的节点控制台尚未打通（信箱/桥未跨机）', next: '先在 local 实例使用；Linux 只读树' } });
    }
    const target = await resolveSendTarget(inst);
    if (!target.ok) return json(res, 200, { ok: false, error: target.error });
    let r;
    if (isGet) {
      const node = String(u.searchParams.get('node') || '').trim();
      const owner = String(u.searchParams.get('owner') || '').trim();
      const qs = `/api/console?node=${encodeURIComponent(node)}${owner ? '&instance=' + encodeURIComponent(owner) : ''}`;
      r = await httpGet(target.host, target.port, qs, 10000);
    } else {
      const route = p;
      const payload = { ...body };
      delete payload.panel;
      r = await httpPostJson(target.host, target.port, route, payload, 20000);
    }
    if (!r || r.json == null) {
      return json(res, 200, { ok: false, error: { code: 'PANEL_UNREACHABLE', message: '联络站控制台接口读不到', next: '确认实例联络站在线后重试' } });
    }
    return json(res, r.status || 200, r.json);
  }

  // 本机 UI 事件：只推 changed 信号；不写日志、不投递 Agent 消息、不保存历史。
  if (p === '/api/client-events' && req.method === 'GET') {
    if (clientSseClients.size >= CLIENT_SSE_MAX_CLIENTS) {
      return json(res, 503, { ok: false, error: { code: 'TOO_MANY_CLIENTS', message: `客户端事件连接已达上限 ${CLIENT_SSE_MAX_CLIENTS}` } });
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write('retry: 3000\n');
    res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, at: new Date().toISOString() })}\n\n`);
    clientSseClients.add(res);
    req.on('close', () => clientSseClients.delete(res));
    return;
  }

  // 联络站 SSE：EventSource 用；本阶段只透传同机 local 联络站，不再新建轮询。
  if (p === '/api/events' && req.method === 'GET') {
    const panelName = String(u.searchParams.get('panel') || '').trim();
    const inst = panelName ? findInstance(panelName) : null;
    if (!inst) return json(res, 404, { ok: false, error: { code: 'NO_PANEL_INSTANCE', message: '没有这个联络站实例：' + panelName } });
    if (inst.transport === 'ssh') return json(res, 501, { ok: false, error: { code: 'UNSUPPORTED_CROSS_HOST', message: '跨机 SSE 代理尚未打通' } });
    const target = await resolveSendTarget(inst);
    if (!target.ok) return json(res, 200, { ok: false, error: target.error });
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' });
    const preq = http.request({ host: target.host, port: target.port, path: '/api/events', method: 'GET', headers: { accept: 'text/event-stream' } }, (pres) => {
      pres.setEncoding('utf8');
      pres.on('data', (c) => { try { res.write(c); } catch { /* 客户端断了 */ } });
      pres.on('end', () => { try { res.end(); } catch { /* ignore */ } });
    });
    preq.on('error', () => { try { res.end(); } catch { /* ignore */ } });
    req.on('close', () => { try { preq.destroy(); } catch { /* ignore */ } });
    preq.end();
    return;
  }

  // 项目页首屏摘要：把选中联络站的 attention/control 代理到客户端同源。
  if (p === '/api/overview' && req.method === 'GET') {
    const name = String(u.searchParams.get('instance') || '').trim();
    const inst = name ? findInstance(name) : null;
    if (!inst) return json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '没有这个实例：' + name } });
    const target = await resolveSendTarget(inst);
    if (!target.ok) return json(res, 200, { ok: false, error: target.error });
    const r = await httpGet(target.host, target.port, '/api/index', 5000);
    if (!r.ok || !r.json) return json(res, 200, { ok: false, error: { code: 'PANEL_UNREACHABLE', message: '联络站 /api/index 读不到（HTTP ' + (r.status || 0) + '）' } });
    return json(res, 200, {
      ok: true,
      instance: name,
      attention: Array.isArray(r.json.attention) ? r.json.attention : [],
      attentionCount: r.json.attentionCount || 0,
      control: r.json.control || null,
      projectCount: r.json.projectCount ?? null,
      taskCount: r.json.taskCount ?? null,
    });
  }

  // 来源标注动态化。client/public/identity-source.json 是 2026-11-29 的一次性快照，
  // 没有任何代码更新它，于是 source.js 里「树 seq/rev 与标注比对」永远不相等，
  // 界面一直挂「TREE_HOME 快照可能过期」。这里用当前树覆盖标注中的时间与计数，
  // 其余字段（members/machineIdentity/contributors）沿用模板，让标注与树说的是同一时刻。
  if (p === '/identity-source.json' && req.method === 'GET') {
    let base = null;
    try { base = JSON.parse(fs.readFileSync(path.join(PUBLIC, 'identity-source.json'), 'utf8')); } catch { base = null; }
    if (!base || typeof base !== 'object') {
      return json(res, 404, { ok: false, error: { code: 'NO_TEMPLATE', message: 'identity-source.json 模板缺失' } });
    }
    let live = null;
    try {
      const inst = findInstance('local');
      if (inst) {
        const target = await resolveSendTarget(inst);
        if (target.ok) {
          const r = await httpGet(target.host, target.port, '/api/tree', 8000);
          if (r.ok && r.json && r.json.ok) live = r.json;
        }
      }
    } catch { live = null; }
    if (live) {
      const nodes = Array.isArray(live.nodes) ? live.nodes : [];
      base.generatedAt = new Date().toISOString();
      base.treeHome = base.treeHome && typeof base.treeHome === 'object' ? base.treeHome : {};
      base.treeHome.status = 'ok';
      if (live.treeHome && live.treeHome.path) base.treeHome.path = live.treeHome.path;
      base.treeHome.tree = {
        ...(base.treeHome.tree || {}),
        seq: live.seq ?? null,
        rev: live.rev ?? null,
        nodeCount: nodes.length,
        projectCount: nodes.filter((n) => n && n.type === 'project').length,
        generatedAt: live.generatedAt || null,
      };
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(base));
    return;
  }

  // 原生项目页：把联络站的项目树 API 代理到客户端同源，避免 iframe/CORS。
  if (p === '/api/tree' && req.method === 'GET') {
    const name = String(u.searchParams.get('instance') || '').trim();
    const inst = name ? findInstance(name) : null;
    if (!inst) return json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '没有这个实例：' + name, next: 'GET /api/instances 看可用实例' } });
    const target = await resolveSendTarget(inst);
    if (!target.ok) return json(res, 200, { ok: false, error: target.error });
    const qs = [];
    for (const k of ['node', 'git']) if (u.searchParams.get(k)) qs.push(k + '=' + encodeURIComponent(u.searchParams.get(k)));
    const r = await httpGet(target.host, target.port, '/api/tree' + (qs.length ? '?' + qs.join('&') : ''), 12000);
    if (!r.ok || !r.json) {
      return json(res, 200, { ok: false, error: { code: 'PANEL_UNREACHABLE', message: '联络站 /api/tree 读不到（HTTP ' + (r.status || 0) + '）', next: '确认该实例联络站在线后点刷新' } });
    }
    return json(res, 200, r.json);
  }

  // 跨实例项目树聚合（只读）：并行取各实例联络站的 /api/tree，逐实例失败只标 error，绝不整体挂。
  // 不自动建 SSH 通道（allowAuto:false），只读当前已可达的联络站；与下拉里「全部实例」对应。
  if (p === '/api/tree-all' && req.method === 'GET') {
    const cfg = loadConfig();
    const reg = readRegistrySource(cfg);
    const list = buildInstanceList(cfg, reg);
    // 每实例独立上限：远端 SSH 探测可能要 10s+，不能让它拖住整页（本机数据本该秒回）。
    // 超时只把该实例标 TIMEOUT，其余照常返回 ——「部分可用」远好过「整页空态」。
    const perInstanceMs = Number(process.env.AGENT_LINK_TREE_ALL_TIMEOUT_MS || 3000);
    const rows = await Promise.all(list.map((inst) => Promise.race([
      (async () => {
      const base = { name: inst.name, label: inst.label || inst.name, transport: inst.transport };
      // 没上报项目树的实例：附带它自己的会话清单（本机 registry peer 可直读宿主会话库），供客户端按会话如实展示。
      const withSessions = async (row) => {
        if (isLocalRegistryPeer(inst.name)) {
          try {
            const l = await listSessionLinksFor(inst.name, { limit: 800, maxEdges: 200 });
            row.sessionLinks = l && l.ok
              ? { ok: true, total: l.total, edges: l.edges, note: l.note || null }
              : { ok: false, total: 0, edges: [], error: (l && l.error && l.error.code) || 'UNAVAILABLE' };
          } catch (e) {
            row.sessionLinks = { ok: false, total: 0, edges: [], error: String((e && e.message) || e).slice(0, 120) };
          }
          try {
            const s = await listSessionsFor(inst.name, { includeArchived: true });
            if (s && s.ok) {
              const wbMeta = inst.name === 'workbuddy' ? wbSessionMeta() : null;
              const all = (s.sessions || []).map((x) => {
                const rowS = { id: x.id, title: x.title || null, updatedAt: x.updatedAt || null, kind: x.kind || null, archived: Boolean(x.archived) };
                if (wbMeta) {
                  const m = wbMeta.get(x.id) || {};
                  rowS.state = m.state || null;
                  rowS.space = m.space || null;
                  const arts = wbArtifactsFor(x.id);
                  rowS.artifactTotal = arts.length;
                  rowS.artifacts = arts.slice(0, 24).map((a) => ({
                    name: a.name || a.title || '(未命名)',
                    kind: a.contentType || a.type || null,
                    bytes: Number.isFinite(Number(a.size)) ? Number(a.size) : null,
                    at: a.updatedAt || a.createdAt || null,
                  }));
                }
                return rowS;
              });
              // 只给最近 8 条「在用的」当样例；被关系边引用的会话（含已归档）也带上标题：
              // 否则因果链画到一半就断。归档的只作为链上的历史端点，不冒充在用会话。
              const edgeIds = new Set();
              for (const e of ((row.sessionLinks && row.sessionLinks.edges) || [])) { if (e.from) edgeIds.add(e.from); if (e.to) edgeIds.add(e.to); }
              const active = all.filter((x) => !x.archived);
              const samples = active.slice(0, 8);
              const sampleIds = new Set(samples.map((x) => x.id));
              const linked = edgeIds.size ? all.filter((x) => edgeIds.has(x.id) && !sampleIds.has(x.id)).slice(0, 160) : [];
              row.sessions = { ok: true, total: active.length, samples, linked };
            } else {
              row.sessions = { ok: false, total: 0, samples: [], linked: [], error: (s && s.error && s.error.code) || null };
            }
          } catch (e) {
            row.sessions = { ok: false, total: 0, samples: [], linked: [], error: String((e && e.message) || e).slice(0, 120) };
          }
        }
        return row;
      };
      let v;
      try { v = await inspectInstance(inst, { allowAuto: false }); }
      catch (e) { return withSessions({ ...base, ok: false, error: { code: 'PROBE_FAILED', message: String((e && e.message) || e) } }); }
      if (v.status !== 'online' || !v.panelUrl) {
        // 诚实口径：注册成员（bridge/cdp 可投递）本来就没有联络站，不是「不可达」；
        // SSH 连接中是 starting；只有真正离线/不可达的联络站才标 UNREACHABLE。
        const registryMember = inst.transport === 'registry' || v.status === 'route-verified' || v.status === 'route-attemptable';
        const code = registryMember ? 'NO_PANEL' : (v.status === 'starting' ? 'STARTING' : (v.status === 'online' ? 'NO_PANEL' : 'UNREACHABLE'));
        const message = registryMember
          ? ('注册成员无联络站：' + (v.statusLabel || v.status) + '；不提供项目树，投递走 harness 通道')
          : (v.status === 'starting' ? 'SSH 通道连接中，稍后刷新' : ('现在' + (v.statusLabel || v.status) + (v.error ? '：' + v.error : '')));
        return withSessions({
          ...base, ok: false, status: v.status, statusLabel: v.statusLabel,
          deliverable: Boolean(v.deliverable), attemptable: Boolean(v.attemptable),
          error: { code, message, next: instanceNextStep(inst) },
        });
      }
      const addr = panelAddr(v.panelUrl);
      if (!addr) return withSessions({ ...base, ok: false, error: { code: 'NO_PANEL', message: '联络站地址解析失败', next: instanceNextStep(inst) } });
      const r = await httpGet(addr.host, addr.port, '/api/tree', 12000);
      if (!r.ok || !r.json) return withSessions({ ...base, ok: false, error: { code: 'PANEL_UNREACHABLE', message: '联络站 /api/tree 读不到（HTTP ' + (r.status || 0) + '）', next: '确认该实例联络站在线后点刷新' } });
      return { ...base, ok: true, tree: r.json };
      })(),
      new Promise((resolve) => setTimeout(() => resolve({
        name: inst.name, label: inst.label || inst.name, transport: inst.transport,
        ok: false, timeout: true,
        error: { code: 'TIMEOUT', message: perInstanceMs + 'ms 内未响应，已跳过；稍后刷新', next: instanceNextStep(inst) },
      }), perInstanceMs)),
    ])));
    return json(res, 200, {
      ok: true,
      generatedAt: new Date().toISOString(),
      instances: rows,
      totals: { instances: rows.length, reachable: rows.filter((x) => x.ok).length },
      note: '聚合只读：项目树来自各实例联络站 /api/tree；点节点可进入该实例自己的控制台',
    });
  }

  // 共享的树渲染器：与联络站同一份源码，客户端只做同源转发。
  if ((p === '/shared/tree-tech.js' || p === '/shared/tree.css') && req.method === 'GET') {
    const file = path.join(PANEL_PUBLIC, p.slice('/shared/'.length));
    let body;
    try { body = fs.readFileSync(file); } catch { return json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'shared asset missing: ' + file } }); }
    res.writeHead(200, { 'content-type': (p.endsWith('.css') ? 'text/css' : 'text/javascript') + '; charset=utf-8', 'content-security-policy': CSP, 'cache-control': 'no-store, must-revalidate' });
    return res.end(body);
  }

  // 协调层只读状态：能力登记 + 任务认领/心跳/ack。
  if (p === '/api/coord' && req.method === 'GET') {
    return json(res, 200, coord.coordStatus());
  }

  // 协调事件 SSE：Agent 订阅增量（capability/heartbeat/claim/deliver/accept），不拉全图、不轮询数据。
  // 游标优先级 Last-Event-ID > ?since > 0——初始 URL 参数抢过恢复头会让每次自动重连都从头重放。
  // 积压靠 hasMore + setImmediate 在同一次连接内排空；监听先挂、再取首帧，消除 flush→watch 间隙。
  if (p === '/api/coord-events' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    const SSE_BATCH = 200;
    const headerRaw = String(req.headers['last-event-id'] || '').trim();
    const queryRaw = u.searchParams.get('since');
    const headerNum = Number(headerRaw);
    const queryNum = Number(queryRaw);
    // 事件 id 从 1 起，故 0 与非法值都不是有效游标，逐级退回。
    let since = headerRaw !== '' && Number.isFinite(headerNum) && headerNum > 0 ? Math.floor(headerNum)
      : queryRaw != null && Number.isFinite(queryNum) && queryNum > 0 ? Math.floor(queryNum) : 0;
    let closed = false;
    let queued = false;
    let w = null;
    let ka = null;

    const closeAll = () => {
      if (closed) return;
      closed = true;
      if (w) { try { w.close(); } catch { /* 已关 */ } w = null; }
      if (ka) { clearInterval(ka); ka = null; }
      try { res.end(); } catch { /* 已断 */ }
    };
    // 业务事件仍是无名帧（老客户端只解析 data:）；新增的控制信号一律带事件名，不会混进业务流。
    const writeFrame = (s) => { if (closed) return false; try { res.write(s); return true; } catch { closeAll(); return false; } };
    const writeNotice = (name, data) => writeFrame(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    const schedule = () => { if (queued || closed) return; queued = true; setImmediate(() => { queued = false; flush(); }); };

    function flush() {
      if (closed) return;
      const from = since;
      const r = coord.readEvents(from, SSE_BATCH);
      if (r.staleCursor) writeNotice('resync', { reason: 'cursor-past-end', was: from, totalLines: r.totalLines, note: '事件文件比游标短（截断或换文件），已从头重放' });
      if (r.readError) writeNotice('diagnostic', { code: 'READ_FAILED', detail: r.readError, since: from, note: '本批未取到，游标保持不变' });
      since = r.nextSince;
      // 控制帧排在本批事件之前，否则收到最后一条就收工的订阅方会漏掉诊断。
      if (r.badFrames) writeNotice('diagnostic', { code: 'BAD_FRAMES_SKIPPED', count: r.badFrames, lineIds: r.badLineIds, nextSince: r.nextSince, note: '坏行已跳过，游标照常前进' });
      for (const e of r.events) { if (!writeFrame(`id: ${e.id}\ndata: ${JSON.stringify(e)}\n\n`)) return; }
      if (!closed && r.hasMore) schedule();
    }

    req.on('close', closeAll);
    let watchError = null;
    try {
      w = fs.watch(path.join(homeDir(), 'log'), (ev, fn) => { if (!fn || String(fn) === 'coord-events.jsonl') schedule(); });
      w.on('error', (e) => { writeNotice('watch-error', { detail: String((e && e.code) || e), next: '监听已失效，本连接关闭后重连即可续传' }); closeAll(); });
    } catch (e) {
      watchError = String((e && e.code) || e);
    }
    flush(); // 监听已就位（或已确定挂不上）之后再排空首帧
    if (watchError) {
      writeNotice('watch-error', { detail: watchError, next: '事件目录不可监视：本连接即将关闭，重连后按 Last-Event-ID 续传' });
      closeAll();
      return;
    }
    ka = setInterval(() => { try { res.write(': ka\n\n'); } catch { /* closed */ } }, 30000);
    return;
  }

  // 跨实例聚合（只读）：联系人并集 + 群聊时间线合并；逐实例失败只标 unreachable。
  if (p === '/api/aggregate' && req.method === 'GET') {
    return json(res, 200, await buildAggregate({ limit: u.searchParams.get('limit') }));
  }

  // 会话目录（只读）：本机 registry peer 直接读宿主会话库（via=local-db）；配置里的 local/ssh 实例代理到其联络站（via=panel）。
  if (p === '/api/sessions' && req.method === 'GET') {
    const instance = String(u.searchParams.get('instance') || '').trim();
    const includeArchived = truthyFlag(u.searchParams.get('includeArchived'));
    if (!instance) return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'missing instance', next: 'GET /api/sessions?instance=<名>&includeArchived=1' } });
    let payload;
    if (isLocalRegistryPeer(instance)) {
      const g = await gate({ verb: 'link.sessions', args: { instance, includeArchived }, who: 'client', exec: () => listSessionsFor(instance, { includeArchived }) });
      payload = { ...gatePayload(g), via: 'local-db' };
    } else {
      payload = await proxySessionsToPanel(instance, includeArchived);
    }
    const status = payload.ok === false && payload.error && payload.error.code === 'UNKNOWN_INSTANCE' ? 404 : 200;
    if (instance === 'workbuddy' && payload.ok) payload.liveSessionId = await wbLiveSessionId();
    return json(res, status, payload);
  }

  // 选定会话（L1 本机写）：先按 DB 校验存在，再写 client-state.json（保留其他字段）与 registry entry.session。
  if (p === '/api/sessions/select' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { ok: false, error: { code: 'BAD_INPUT', message: e.msg, next: 'Content-Type: application/json' } }); }
    const instance = body && typeof body.instance === 'string' ? body.instance.trim() : '';
    if (!instance) return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'missing instance', next: 'POST /api/sessions/select {"instance":"win-sec","sessionId":"<id>"|null}' } });
    if (!isLocalRegistryPeer(instance)) {
      const inConfig = Boolean(findInstance(instance));
      return json(res, inConfig ? 409 : 404, {
        ok: false, instance,
        error: inConfig
          ? { code: 'NOT_LOCAL', message: `${instance} 是 app-instances.json 里的联络站实例，选会话只能写本机 registry`, next: '在实例自己的联络站上选；本机直接读会话库的只有本地 registry peer' }
          : { code: 'UNKNOWN_INSTANCE', message: `本机 registry 与 app-instances.json 都没有实例：${instance}`, next: 'GET /api/instances 看可用实例名' },
      });
    }
    let sessionId = null;
    if (body.sessionId != null) {
      if (typeof body.sessionId !== 'string') return json(res, 400, { ok: false, instance, error: { code: 'BAD_INPUT', message: 'sessionId 必须是字符串或 null', next: 'null 表示清除已选会话' } });
      sessionId = body.sessionId.trim() || null;
    }
    const w = await auditedWrite('link.session_select', { instance, sessionId }, () => selectSession({ instance, sessionId }));
    return json(res, 200, w);
  }

  // 登记管理会话（L1 本机写）：只改 registry，不碰 bridge-config（改它要重启该实例）。
  if (p === '/api/sessions/management' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { ok: false, error: { code: 'BAD_INPUT', message: e.msg, next: 'Content-Type: application/json' } }); }
    const instance = body && typeof body.instance === 'string' ? body.instance.trim() : '';
    const sessionId = body && typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    if (!instance) return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'missing instance', next: 'POST /api/sessions/management {"instance":"win-sec","sessionId":"<id>"}' } });
    if (!isLocalRegistryPeer(instance)) {
      const inConfig = Boolean(findInstance(instance));
      return json(res, inConfig ? 409 : 404, {
        ok: false, instance,
        error: inConfig
          ? { code: 'NOT_LOCAL', message: `${instance} 是 app-instances.json 里的联络站实例，管理会话只能登记进本机 registry`, next: '在实例自己的联络站上登记；或让那边 link report --session <id>' }
          : { code: 'UNKNOWN_INSTANCE', message: `本机 registry 与 app-instances.json 都没有实例：${instance}`, next: 'GET /api/instances 看可用实例名' },
      });
    }
    const w = await auditedWrite('link.session_management', { instance, sessionId }, () => setManagementSession({ instance, sessionId }));
    return json(res, 200, w);
  }

  // 新建会话：桥没有授权/路由，一律 501。绝不伪造创建成功（这是能力缺口，不是参数问题）。
  if (p === '/api/sessions/create' && req.method === 'POST') {
    try { await readBody(req); } catch { /* 一律 501：与请求体是否合法无关 */ }
    return json(res, 501, CREATE_BLOCKED);
  }

  // 直投会话（L2）：把话送进该实例里的某个 Qoder 会话（走 session-bridge /inject）。
  // WorkBuddy 投递：活会话经本体网关直投；冷会话/无通道时显式排队到信箱（queued 状态），
// 由 wb-notify 在该会话激活时自动提醒读取。排队是亮明的状态，不是悄悄改道，用户无需去 WB 重发。
async function sendToWorkBuddy(text, sessionId) {
  const gw = await import('../adapters/wb-gateway.mjs');
  const r = await gw.sendViaGateway(text, { sessionId: sessionId || undefined, timeoutMs: 20000 });
  const base = { at: new Date().toISOString(), instance: 'workbuddy', sessionId: sessionId || null, text };
  if (r.ok) {
    appendClientChat({ ...base, ok: true, delivered: r.delivered !== false, via: r.via || 'wb-gateway', error: null });
    return { ...r, ok: true, delivered: r.delivered !== false, instance: 'workbuddy', sessionId: sessionId || null, channel: 'wb-session' };
  }
  if (r.code === 'NO_CHANNEL' || r.code === 'BLOCKED') {
    // 冷会话/无活会话：先用 WB 自带 CLI 续指定会话（-r sid / -c 最近）把这条送进去；成功即算送达。
    try {
      const cli = await import('../adapters/wb-cli.mjs');
      const w = await cli.sendViaCli(text, { resume: sessionId || undefined, timeoutMs: Number(process.env.AGENT_LINK_WB_CLI_TIMEOUT_MS) || 120000 });
      if (w && w.ok) {
        appendClientChat({ ...base, ok: true, delivered: true, via: 'wb-cli', error: null });
        return { ok: true, delivered: true, via: 'wb-cli', instance: 'workbuddy', sessionId: sessionId || null, channel: 'wb-cli', note: '经 WB 自带 CLI 续会话投递（非排队）' };
      }
      if (w && w.code === 'AUTH_REQUIRED') base.cliAuthRequired = true;
    } catch { /* CLI 不可用则落回排队 */ }
    await deliver({ from: 'user', to: 'workbuddy', text, meta: { sessionId: sessionId || null, queued: true, reason: r.code }, scope: 'direct' });
    appendClientChat({ ...base, ok: true, delivered: false, queued: true, via: 'mailbox', error: null });
    return {
      ok: true, delivered: false, queued: true, via: 'mailbox', instance: 'workbuddy', sessionId: sessionId || null, channel: 'wb-session',
      next: 'WorkBuddy 该会话当前未激活：已存信箱排队，打开该会话后自动提醒送达，无需重发',
    };
  }
  appendClientChat({ ...base, ok: false, delivered: false, via: null, error: r.code || r.message });
  return { ok: false, delivered: false, instance: 'workbuddy', sessionId: sessionId || null, error: { code: r.code || 'BLOCKED', message: r.message, next: r.next || null } };
}

// 只读探测 WB 当前活会话 id（供会话列表标"活·可直投 / 冷·进统一信箱"）；探不到返回 null，不抛。
async function wbLiveSessionId() {
  try {
    const gw = await import('../adapters/wb-gateway.mjs');
    const g = await gw.discoverGateway({ timeoutMs: 1500 });
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 2000);
    const r = await fetch(`http://${g.host}:${g.port}/api/v1/sessions/live`, { headers: { Authorization: `Bearer ${g.password}` }, signal: ac.signal });
    clearTimeout(t);
    if (!r.ok) return null;
    const j = await r.json();
    return (j && j.data && j.data.sessionId) || null;
  } catch { return null; }
}

// Qoder 会话直投不进 mailbox，消息只出现在那个会话界面里，失败绝不悄悄改走信箱。
// WorkBuddy 例外且亮明：冷会话/无通道时显式 queued 排队到信箱（见 sendToWorkBuddy），不是悄悄改道。
  if (p === '/api/sessions/send' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { ok: false, delivered: false, error: { code: 'BAD_INPUT', message: e.msg, next: 'Content-Type: application/json' } }); }
    const instance = body && typeof body.instance === 'string' ? body.instance.trim() : '';
    const sessionId = body && typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    const text = body && typeof body.text === 'string' ? body.text : '';
    if (!instance || !sessionId || !text.trim()) {
      return json(res, 400, { ok: false, delivered: false, error: { code: 'BAD_INPUT', message: 'missing instance / sessionId / text', next: 'POST /api/sessions/send {"instance":"win-main","sessionId":"<id>","text":"…"}' } });
    }
    if (instance === 'workbuddy') {
      const g = await gate({
        verb: 'client.send',
        args: { instance, sessionId, text, channel: 'wb-session' },
        who: 'client',
        exec: () => sendToWorkBuddy(text, sessionId),
      });
      return json(res, 200, gatePayload(g));
    }
    if (!isLocalRegistryPeer(instance)) {
      const inConfig = Boolean(findInstance(instance));
      return json(res, inConfig ? 409 : 404, {
        ok: false, delivered: false, instance,
        error: inConfig
          ? { code: 'NOT_LOCAL', message: `${instance} 是配置里的联络站实例，直投会话只支持本机 registry peer`, next: '在实例自己的联络站上直投；或先让该实例自注册' }
          : { code: 'UNKNOWN_INSTANCE', message: `本机 registry 里没有实例：${instance}`, next: 'GET /api/instances 看可用实例名' },
      });
    }
    const g = await gate({
      verb: 'client.send',
      args: { instance, sessionId, text, channel: 'qoder-session' },
      who: 'client',
      exec: async () => {
        const list = await listSessionsFor(instance, { includeArchived: true });
        if (!list.ok) return { ok: false, delivered: false, instance, sessionId, error: list.error };
        const found = list.sessions.find((s) => s.id === sessionId);
        if (!found) {
          return { ok: false, delivered: false, instance, sessionId, error: { code: 'SESSION_NOT_FOUND', message: `实例 ${instance} 的会话库里没有 ${sessionId}`, next: `先点「切换会话」刷新列表；不猜、不新建` } };
        }
        let r;
        try {
          const bridge = await import('../adapters/qoder-bridge.mjs');
          r = await bridge.send(instance, { sessionId, text, mode: 'queue', requestId: `client-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` });
        } catch (e) {
          r = { ok: false, delivered: false, via: null, error: { code: 'NO_CHANNEL', message: String((e && e.message) || e).slice(0, 240), next: '确认该实例在跑且桥插件已加载；桥只认 session-bridge，不认 mailbox' } };
        }
        appendClientChat({
          at: new Date().toISOString(), instance, sessionId, sessionTitle: found.title,
          text, ok: r.ok !== false, delivered: r.delivered !== false, via: r.via || null,
          error: r.error ? r.error.code || r.error.message : null,
        });
        return {
          ...r, ok: r.ok !== false, delivered: r.delivered !== false,
          instance, sessionId, sessionTitle: found.title, channel: 'qoder-session',
        };
      },
    });
    return json(res, 200, gatePayload(g));
  }

  // 按实例投递消息：默认权威实例（配置 default，通常是 linux），也可点名 local。
  // send=L2：客户端这一层先审计，联络站侧 /api/send 会再过一次 panel.send。
  if (p === '/api/send' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { ok: false, delivered: false, error: { code: 'BAD_INPUT', message: e.msg, next: 'Content-Type: application/json' } }); }
    const to = body && typeof body.to === 'string' ? body.to.trim() : '';
    const text = body && typeof body.text === 'string' ? body.text : '';
    if (!to || !text.trim()) {
      return json(res, 400, { ok: false, delivered: false, error: { code: 'BAD_INPUT', message: 'missing to or text', next: 'POST /api/send {"instance":"linux","to":"__group__","text":"…"}' } });
    }
    const cfg = loadConfig();
    const name = (body.instance && String(body.instance).trim()) || configuredDefaultInstance(cfg);
    if (!name) {
      return json(res, 400, { ok: false, delivered: false, error: { code: 'NO_INSTANCE', message: '没有可投递的实例', next: '先编辑 app-instances.json 加一个实例，再点刷新' } });
    }
    const scope = to === GROUP ? 'group' : 'direct';
    const g = await gate({
      verb: 'client.send',
      args: { instance: name, to, text, scope },
      who: 'client',
      exec: () => (name === 'workbuddy' ? sendToWorkBuddy(text, null) : sendThroughInstance(name, to, text, scope)),
    });
    return json(res, 200, gatePayload(g));
  }

  if (p === '/api/status' && req.method === 'GET') {
    const all = await listInstances();
    return json(res, 200, {
      ok: true, home: all.home, port: all.clientPort, current: all.current, updatedAt: all.updatedAt,
      configPath: all.configPath,
      instances: all.instances.map((x) => ({ name: x.name, label: x.label, transport: x.transport, status: x.status, statusLabel: x.statusLabel, tunnel: x.tunnel, panelUrl: x.panelUrl, note: x.note || null })),
    });
  }

  // 投递状态（三态）：每个 peer 的总条数/游标/待消费数/唤醒次数/是否卡住。只读。
  if (p === '/api/deliveries' && req.method === 'GET') {
    let files = [];
    try { files = fs.readdirSync(path.join(homeDir(), 'mailbox')).filter((x) => x.endsWith('.jsonl')); } catch { files = []; }
    const peers = files.map((f) => f.replace(/\.jsonl$/, '')).sort();
    const rows = peers.map((peer) => {
      let total = 0;
      try { total = inbox({ name: peer, since: 0, limit: 1 }).total || 0; } catch { total = 0; }
      const cursor = readCursor(peer);
      const st = peerState(peer);
      const pending = Math.max(0, total - cursor);
      const state = pending <= 0 ? 'acked' : (st.stalled ? 'stalled' : (st.attempts > 0 ? 'woken' : 'queued'));
      return { peer, total, cursor, pending, state, attempts: st.attempts || 0, lastWakeAt: st.lastWakeAt ? new Date(st.lastWakeAt).toISOString() : null, stalled: Boolean(st.stalled) };
    });
    return json(res, 200, { ok: true, peers: rows });
  }
  // 用户私聊未读（给人看的角标）：scope=direct 且与用户相关（from=user 或 to=user）；Agent 协作流不计入。
  // 游标是「用户已读位置」（run/client-read-<peer>.json），与 Agent 的 ack 游标（run/inbox-cursor-<peer>.json，
  // 只有 link_inbox/link_ack 推进，是送达凭据）严格分离，互不推进。
  if (p === '/api/inbound-unread' && req.method === 'GET') {
    const peers = userUnreadByPeer();
    const unread = peers.reduce((n, x) => n + x.unread, 0);
    return json(res, 200, {
      ok: true, unread, peers,
      note: '用户私聊未读：scope=direct 且 from/to 含用户侧（user/panel/client/console）；Agent 协作流不计入',
    });
  }
  if (p === '/api/inbound-read' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { ok: false, error: { code: 'BAD_INPUT', message: e.msg, next: 'Content-Type: application/json' } }); }
    const peer = body && body.peer != null && String(body.peer).trim() ? String(body.peer).trim() : '';
    if (peer && badName(peer)) return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: `非法实例名：${peer}`, next: 'peer 省略=全部；否则传信箱实例名' } });
    const w = await auditedWrite('client.read_mark', { peer: peer || null }, () => {
      const marks = [];
      for (const row of userUnreadByPeer()) {
        if (peer && row.peer !== peer) continue;
        if (recordUserCursor(row.peer, row.total)) marks.push({ peer: row.peer, cursor: row.total });
      }
      return { ok: true, marked: marks, unread: userUnreadByPeer().reduce((n, x) => n + x.unread, 0) };
    });
    return json(res, 200, w);
  }
  // 原生「授权」：客户端直接读/写本机 TREE_HOME 的审批存储，不再依赖联络站页面。
  if (p === '/api/approvals' && req.method === 'GET') {
    const r = await listApprovals({ pendingOnly: false });
    if (!r.ok) return json(res, 200, { ok: false, error: r.error || null });
    return json(res, 200, { ok: true, pending: r.pending || [], approvals: (r.approvals || []).slice(-60), ttlMs: r.ttlMs });
  }
  if (p === '/api/approve' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { ok: false, error: { code: 'BAD_INPUT', message: e.msg, next: 'Content-Type: application/json' } }); }
    const approvalId = body && typeof body.approvalId === 'string' ? body.approvalId.trim() : '';
    const decision = (body && body.decision) === 'reject' ? 'reject' : 'approve';
    if (!approvalId) return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'missing approvalId', next: 'GET /api/approvals' } });
    const r = await decideApproval({ approvalId, decision, by: 'user' });
    return json(res, r.ok ? 200 : 400, r);
  }
  if (p === '/api/connect' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { ok: false, error: { code: 'BAD_INPUT', message: e.msg } }); }
    if (!body || typeof body.name !== 'string' || !body.name.trim()) {
      return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: 'missing name', next: 'POST /api/connect {"name":"local"}' } });
    }
    const name = body.name.trim();
    const g = await gate({ verb: 'client.connect', args: { name }, who: 'client', exec: () => connectInstance(name, { force: true }) });
    return json(res, 200, gatePayload(g));
  }

  if (p === '/api/tunnel' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch (e) { return json(res, e.code || 400, { ok: false, error: { code: 'BAD_INPUT', message: e.msg } }); }
    const inst = findInstance(body && body.name ? String(body.name) : '');
    if (!inst) return json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '没有这个实例' } });
    if (inst.transport !== 'ssh') return json(res, 400, { ok: false, error: { code: 'BAD_INPUT', message: '只有 ssh 实例有通道可管' } });
    const g = await gate({
      verb: 'client.tunnel',
      args: { name: inst.name, action: body.action || 'restart' },
      who: 'client',
      exec: async () => {
        if (body.action === 'stop') {
          const rec = tunnelRecs.get(inst.name);
          if (rec && rec.pid) await stopTunnelProcess(rec.pid, inst, rec.localPanelPort);
          if (rec) { rec.pid = null; rec.child = null; rec.state = 'down'; rec.nextAttemptAt = 0; persistState(); }
          return { ok: true, stopped: true, instance: await inspectInstance(inst, { allowAuto: false }) };
        }
        const r = await ensureTunnel(inst, { force: true });
        return { ok: r.ok, reason: r.reason || null, instance: await inspectInstance(inst, { allowAuto: false }) };
      },
    });
    return json(res, 200, gatePayload(g));
  }

  if (p === '/open' && req.method === 'GET') {
    const name = u.searchParams.get('name') || currentName(loadConfig());
    if (!name) { res.writeHead(302, { location: '/' }); return res.end(); }
    // 这是用户主动点开：通道断了就当场重连（不看退避）
    const r = await connectInstance(name, { force: true });
    if (r.ok && r.panelUrl) { res.writeHead(302, { location: r.panelUrl }); return res.end(); }
    const msg = encodeURIComponent((r.error && r.error.message) || `打不开 ${name}`);
    res.writeHead(302, { location: `/?notice=${msg}` });
    return res.end();
  }

  if (p.startsWith('/api/')) return json(res, 404, { error: 'unknown api' });
  if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
  serveStatic(req, res, p);
});

// ---------------------------------------------------------------- 启动

export function startServer(port = clientPort()) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    startClientWatchers();
server.listen(port, '127.0.0.1', () => {
      currentPort = server.address().port;
      startedAt = new Date().toISOString();
      restoreTunnelsFromState();
      persistState({ current: currentName(loadConfig()) });
      logLine(`http://127.0.0.1:${currentPort}  home=${homeDir()}`);
      // 启动即声明一次：workbuddy(mcp.json) / win-main、win-sec(instances.json) 先作为「已声明」联系人出现，
      // 用户不必先开一个 Agent 会话才看得到它们。幂等，绝不覆盖已有的 mcp-register。
      runDeclare('startup');
      // 一次性：默认/上次选中的 ssh 实例若标了 autoConnect，启动时就把通道接好（不是轮询）
      if (autoConnectEnabled()) {
        try {
          const cfg = loadConfig();
          const list = buildInstanceList(cfg, readRegistrySource(cfg));
          const targets = list.filter((x) => x.transport === 'ssh' && x.autoConnect);
          for (const inst of targets) ensureTunnel(inst, { force: true }).catch(() => {});
        } catch { /* 配置坏了也不影响页面 */ }
      }
      resolve({ port: currentPort });
    });
  });
}

function shutdown() {
  stopAllTunnels().finally(() => {
    try { server.close(); } catch { /* 已关 */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

const isMain = (() => {
  try {
    if (!process.argv[1]) return false;
    const a = path.resolve(process.argv[1]);
    const b = fileURLToPath(import.meta.url);
    return a === b || (IS_WIN && a.toLowerCase() === b.toLowerCase());
  } catch { return false; }
})();

if (isMain) {
  startServer().catch((e) => {
    process.stderr.write(`client.mjs 起不来（端口 ${clientPort()}）：${(e && e.message) || e}\n`);
    process.exitCode = 1;
  });
}