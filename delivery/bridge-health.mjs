#!/usr/bin/env node
// bridge-health.mjs —— session-bridge 的「已加载 / 未加载 / 掉线」判定与安全自愈闸。
//
// 三层事实分开看，绝不混成一句“桥挂了”：
//   1) 盘上插件：install.mjs ensureBridgeState（插件目录 + catalog 登记 + 三方 sha）
//   2) 运行时端口：127.0.0.1:<实例端口> 是否在听（插件只在 App 启动时加载，补盘不等于已加载）
//   3) 是否能安全重启：有没有活跃会话/近期写盘、重启预算是否用完、是否显式允许自动重启
//
// 自动重启默认关闭（AGENT_LINK_BRIDGE_AUTORESTART=1 才开）。这是刻意 fail-closed：
// 重启 App 会打断所有在跑会话，宁可标红等人/等管理方择时，也不盲重启。
// 真正执行重启的是独立 wscript 助手 bridge-restart-helper.vbs（杀进程 + explorer 拉起 + 写证据），
// 本模块只做判定、写计划、拉起助手，绝不从当前进程直接拉 App。
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_IDLE_MS = 10 * 60 * 1000;
export const MIN_IDLE_MS = 2 * 60 * 1000;
export const RESTART_MAX_PER_HOUR = 2;
export const RESTART_MIN_GAP_MS = 5 * 60 * 1000;

export function homeDir() {
  return path.resolve(process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link'));
}
function runDir(home = homeDir()) { return path.join(home, 'run'); }
function logDir(home = homeDir()) { return path.join(home, 'log'); }
export function snapshotPath(home = homeDir()) { return path.join(runDir(home), 'bridge-status.json'); }
export function historyPath(home = homeDir()) { return path.join(runDir(home), 'bridge-restart-history.jsonl'); }
export function helperPath() { return path.join(REPO_ROOT, 'bridge-restart-helper.vbs'); }

function readJSON(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }
function iso(t = Date.now()) { return new Date(t).toISOString(); }
function norm(p) { return String(p || '').replace(/\\/g, '/').replace(/\/+$/, ''); }

export function autoRestartArmed() {
  return String(process.env.AGENT_LINK_BRIDGE_AUTORESTART || '') === '1';
}
export function idleMsFromEnv() {
  const n = Number(process.env.AGENT_LINK_BRIDGE_IDLE_MS);
  return Number.isFinite(n) && n >= MIN_IDLE_MS ? n : DEFAULT_IDLE_MS;
}

// ---------------------------------------------------------------- 真源与目标

export function findReverseDir() {
  const candidates = [];
  if (process.env.AGENT_LINK_REVERSE_DIR) candidates.push(process.env.AGENT_LINK_REVERSE_DIR);
  const cfg = readJSON(path.join(homeDir(), 'app-instances.json'));
  if (cfg && typeof cfg.registrySource === 'string' && cfg.registrySource.trim()) candidates.push(cfg.registrySource);
  candidates.push(path.join(REPO_ROOT, '..', 'reverse-20261101'));
  for (const raw of candidates) {
    const abs = path.resolve(String(raw));
    if (fs.existsSync(path.join(abs, 'install.mjs'))) return abs;
  }
  return null;
}

/** 真源里所有可能变化的路径：app-instances、env registry、registrySource、reverse instances/registries。 */
export function registryWatchPaths({ reverseDir = findReverseDir() } = {}) {
  const out = [path.join(homeDir(), 'app-instances.json')];
  if (process.env.AGENT_LINK_REGISTRY_DIR) out.push(path.resolve(process.env.AGENT_LINK_REGISTRY_DIR));
  const cfg = readJSON(path.join(homeDir(), 'app-instances.json'));
  if (cfg && typeof cfg.registrySource === 'string' && cfg.registrySource.trim()) out.push(path.resolve(cfg.registrySource));
  if (reverseDir) {
    out.push(reverseDir);
    out.push(path.join(reverseDir, 'instances.json'));
    out.push(path.join(reverseDir, 'registries'));
  }
  return [...new Set(out)];
}

export async function loadInstaller(reverseDir = findReverseDir()) {
  if (!reverseDir) throw new Error('找不到 reverse-20261101 安装器目录（设 AGENT_LINK_REVERSE_DIR）');
  const mod = await import(pathToFileURL(path.join(reverseDir, 'install.mjs')).href);
  for (const fn of ['ensureBridgeState', 'allVersionDirNames', 'preseedBridgeAt', 'applyBridgeAt', 'authorizeSlotSelection', 'selectionView']) {
    if (typeof mod[fn] !== 'function') throw new Error(`install.mjs 没有导出 ${fn}`);
  }
  return mod;
}

function readInstancesFrom(raw) {
  const merged = {};
  if (!raw) return merged;
  const abs = path.resolve(String(raw));
  let st; try { st = fs.statSync(abs); } catch { return merged; }
  if (st.isFile() && abs.endsWith('.json')) {
    const j = readJSON(abs);
    if (j && j.instances) Object.assign(merged, j.instances);
    return merged;
  }
  if (!st.isDirectory()) return merged;
  const direct = readJSON(path.join(abs, 'instances.json'));
  if (direct && direct.instances) Object.assign(merged, direct.instances);
  const regDir = path.join(abs, 'registries');
  let files = [];
  try { files = fs.readdirSync(regDir).filter((f) => f.endsWith('.json')); } catch { files = []; }
  for (const f of files) {
    const j = readJSON(path.join(regDir, f));
    if (!j || !j.instances) continue;
    for (const [name, rec] of Object.entries(j.instances)) {
      const cur = merged[name];
      if (!cur) { merged[name] = rec; continue; }
      // instances.json 是权威：注册表只补缺字段，绝不把 exe/port 这类关键字段盖成 undefined。
      for (const [k, v] of Object.entries(rec || {})) if (cur[k] === undefined) cur[k] = v;
    }
  }
  return merged;
}

function productOf(exe, base, rec = null) {
  if (rec && typeof rec.dataDir === 'string' && rec.dataDir.trim()) {
    const dataDir = path.resolve(rec.dataDir.replace(/^~/, os.homedir()));
    const exeName = rec.exeName || path.basename(exe || '') || 'Qoder.exe';
    return { id: rec.productId || 'custom', dataDir, exeName };
  }
  const s = `${exe || ''} ${base || ''}`.toLowerCase();
  if (s.includes('qoder cn')) {
    return { id: 'qoder-cn', dataDir: path.join(os.homedir(), '.qoder-cn'), exeName: 'Qoder CN.exe' };
  }
  return { id: 'qoder-main', dataDir: path.join(os.homedir(), '.qoder'), exeName: 'Qoder.exe' };
}

/** 注册表里的 exe 经常停在旧版本；重启要拉的是“当前最新版本目录”里的那个可执行文件。
 *  注意：这只是"启动哪个 exe"的提示，不能当运行证据来选槽——选槽只认真在跑的 exe 路径。 */
function latestExeFor(base, exeName) {
  const vd = path.join(base, '.qoder-versions');
  let vers = [];
  try {
    vers = fs.readdirSync(vd)
      .filter((n) => { try { return fs.statSync(path.join(vd, n)).isDirectory(); } catch { return false; } })
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  } catch { return null; }
  for (let i = vers.length - 1; i >= 0; i -= 1) {
    const exe = path.join(vd, vers[i], exeName);
    if (fs.existsSync(exe)) return norm(exe);
  }
  return null;
}

/** 安装根自带 exe（App 从根运行）；和版本槽 exe 是两个不同的启动候选。 */
function rootExeFor(base, exeName) {
  const exe = path.join(base, exeName);
  return fs.existsSync(exe) ? norm(exe) : null;
}

function pathWithin(parent, child) {
  const p = norm(parent).toLowerCase();
  const c = norm(child).toLowerCase();
  return Boolean(p && c) && (c === p || c.startsWith(`${p}/`));
}

/**
 * 启动候选：能不能启动只问共享授权结论（authorization.decision），启动哪一个才看运行证据。
 * 拿不到结论=没证明，一律 blocked；这里不再用 layout/!exe 自己判一次槽位。
 */
export function chooseLaunchExe({ layout, rootExe = null, newestExe = null, registered = null, runningExes = [], authorization = null } = {}) {
  const view = { decision: (authorization && authorization.decision) || 'missing_authorization', status: (authorization && authorization.status) || null, mode: (authorization && authorization.mode) || null };
  const block = (reason) => ({ exe: null, source: null, blocked: reason, ...view });
  const pick = (exe, source) => ({ exe: norm(exe), source, blocked: null, ...view });
  if (!authorization || !authorization.allowed) return block(`slot_${view.decision}`);
  const anchors = [rootExe, newestExe, registered].filter(Boolean).map((e) => path.dirname(e));
  const inBase = [...new Set((runningExes || []).filter(Boolean).map(norm))]
    .filter((e) => anchors.some((a) => pathWithin(a, e)));
  if (inBase.length > 1) return block('conflicting_running_exe_evidence');
  if (inBase.length === 1) return pick(inBase[0], 'running-exe');
  if (layout === 'versioned') return newestExe ? pick(newestExe, 'version-scan-newest') : block('no_version_exe');
  if (layout === 'flat') {
    const exe = rootExe || registered;
    return exe ? pick(exe, rootExe ? 'flat-root-exe' : 'registered') : block('no_exe');
  }
  return block('layout_unknown');
}

// PowerShell 5.1 用控制台代码页写 stdout（本机 cp936），非 ASCII 路径按 UTF-8 解出来是乱码，
// 安装根落在中文目录时两条取证通道就再也匹配不上自己的进程。统一走这个口子取 JSON。
const PS_UTF8 = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;';
function runPowerShellJson(script, { timeoutMs = 6000 } = {}) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_UTF8 + script], { timeout: timeoutMs, windowsHide: true });
  const buf = r.stdout || Buffer.alloc(0);
  if (r.status !== 0 || !buf.length) {
    return { rows: [], error: (String(r.stderr || `status ${r.status}`).trim() || 'empty').slice(0, 160) };
  }
  const texts = [buf.toString('utf8')];
  try {
    const gbk = new TextDecoder('gbk').decode(buf);
    if (gbk !== texts[0]) texts.push(gbk);
  } catch { /* 无该代码页就只试 UTF-8 */ }
  for (const text of texts) {
    if (text.includes('\uFFFD')) continue; // 解坏了：换下一种，别把乱码路径当成证据
    try {
      const j = JSON.parse(text.trim());
      return { rows: Array.isArray(j) ? j : [j], error: null };
    } catch { /* 换下一种编码 */ }
  }
  return { rows: [], error: 'unparsable' };
}

// 端口开着的进程才是"当前加载着插件的那个安装"；按名字过滤会把它当不相干进程丢掉。
export function portOwnerEvidence(port, { timeoutMs = 6000 } = {}) {
  if (process.platform !== 'win32' || !Number.isInteger(port)) return { pids: [], exes: [], error: 'not_win32' };
  const ps = `$p=${Number(port)};`
    + ' $o=@(Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique);'
    + ' $r=@($o | ForEach-Object { $c=Get-CimInstance Win32_Process -Filter "ProcessId=$_" -ErrorAction SilentlyContinue; if ($c) { [pscustomobject]@{ ProcessId=$c.ProcessId; ExecutablePath=$c.ExecutablePath } } });'
    + ' $r | ConvertTo-Json -Compress';
  const { rows, error } = runPowerShellJson(ps, { timeoutMs });
  if (error) return { pids: [], exes: [], error };
  const pids = rows.map((x) => Number(x && x.ProcessId)).filter((x) => Number.isInteger(x) && x > 0);
  const exes = [...new Set(rows.map((x) => (x && x.ExecutablePath ? norm(x.ExecutablePath) : null)).filter(Boolean))];
  return { pids, exes, error: null };
}

/** 该安装根当前在跑的 exe（进程扫描 ∪ 端口属主，限安装根内）；空数组=真没取到证据。 */
export function installEvidence(target, { includePortOwner = true } = {}) {
  const wantBase = norm(target.base).toLowerCase();
  const apps = listAppProcesses(target);
  const owner = includePortOwner && target.port ? portOwnerEvidence(target.port) : { pids: [], exes: [] };
  const portExes = owner.exes.map(norm);
  const exes = [...new Set([...apps.map((a) => a.exe).filter(Boolean).map(norm), ...portExes])]
    .filter((e) => pathWithin(wantBase, e));
  const extraPids = owner.pids.filter((pid) => !apps.some((a) => a.pid === pid));
  return {
    exes,
    apps: apps.concat(extraPids.map((pid) => ({ pid, exe: portExes[0] || null, version: null, slotKind: 'unknown', startedAt: null }))),
    portEvidence: exes.some((e) => portExes.includes(e)),
    sources: [apps.length ? 'process-scan' : null, portExes.length ? 'port-owner' : null].filter(Boolean).join('+') || 'none',
  };
}

/** 只读目录存在性判布局（不 import 安装器，保持 resolveTargets 同步）：mixed = 版本槽与根资源同时在盘。 */
function layoutOf(base) {
  const vd = path.join(base, '.qoder-versions');
  let hasVersion = false;
  try { hasVersion = fs.readdirSync(vd).some((n) => { try { return fs.statSync(path.join(vd, n)).isDirectory(); } catch { return false; } }); } catch { hasVersion = false; }
  if (!hasVersion) return 'flat';
  return fs.existsSync(path.join(base, 'resources', 'extensions')) ? 'mixed' : 'versioned';
}

/** 本机可管的桥目标：实例真源里的 local-app + port + installRoot，且安装根盘上真的存在。 */
export function resolveTargets({ reverseDir = findReverseDir() } = {}) {
  let instances = {};
  for (const raw of [process.env.AGENT_LINK_REGISTRY_DIR, reverseDir]) {
    const found = readInstancesFrom(raw);
    if (Object.keys(found).length) { instances = found; break; }
  }
  const out = [];
  for (const [name, rec] of Object.entries(instances)) {
    if (!rec || rec.kind !== 'local-app') continue;
    const port = Number(rec.port);
    if (!Number.isInteger(port) || port <= 0 || port >= 65536) continue;
    const base = norm(rec.installRoot);
    if (!base || !fs.existsSync(base)) continue;
    const product = productOf(rec.exe, base, rec);
    const exeName = rec.exeName || product.exeName;
    const registered = rec.exe && fs.existsSync(rec.exe) ? norm(rec.exe) : null;
    const newestExe = latestExeFor(base, exeName);
    const rootExe = rootExeFor(base, exeName);
    const layout = layoutOf(base);
    // resolveTargets 手里没有安装器的授权结论，只报候选；能不能启动、拉哪一个由 assessRestart/bridgeStatusAll 带 authorization 再算。
    const launch = chooseLaunchExe({ layout, rootExe, newestExe, registered });
    out.push({
      name, base, port, layout, rootExe, newestExe, registered, product,
      exe: launch.exe,
      // exeSource 说清启动候选的来路；blocked=证明不了该拉哪个槽，由调用方降级为未核实。
      exeSource: launch.source,
      launch,
    });
  }
  return out;
}

// ---------------------------------------------------------------- 运行时探测

export function probeTcp(port, host = '127.0.0.1', timeoutMs = 1200) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const sock = new net.Socket();
    let done = false;
    const finish = (open, error) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* 已关 */ }
      resolve({ open, rttMs: Date.now() - t0, error: error || null });
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true, null));
    sock.once('timeout', () => finish(false, 'timeout'));
    sock.once('error', (e) => finish(false, (e && e.code) || String((e && e.message) || e)));
    try { sock.connect(port, host); } catch (e) { finish(false, String((e && e.message) || e)); }
  });
}

function parseCimDate(v) {
  if (v == null) return null;
  if (typeof v === 'number') return v;
  const m = String(v).match(/\/Date\((\d+)\)\//);
  if (m) return Number(m[1]);
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
}

/** 按可执行文件全路径列出 App 进程；拿不到就返回 []，绝不猜。 */
export function listAppProcesses(target, { timeoutMs = 6000 } = {}) {
  if (process.platform !== 'win32') return [];
  const exeName = target.product && target.product.exeName ? target.product.exeName : 'Qoder.exe';
  const script = `Get-CimInstance Win32_Process -Filter "Name='${exeName.replace(/'/g, "''")}'" | Select-Object ProcessId,ExecutablePath,CreationDate | ConvertTo-Json -Compress`;
  const { rows } = runPowerShellJson(script, { timeoutMs });
  // 查不到（没在跑 / 权限不足 / 解不出）都退回"没有证据"，由调用方按未证明处理。
  const wantBase = target.base ? norm(target.base).toLowerCase() : null;
  const wantName = target.exe ? path.basename(norm(target.exe)).toLowerCase() : (exeName || '').toLowerCase();
  const out = [];
  for (const row of rows) {
    const exe = row && row.ExecutablePath ? norm(row.ExecutablePath) : null;
    if (wantName && exe && path.basename(exe).toLowerCase() !== wantName) continue;
    if (wantBase && exe && !exe.toLowerCase().startsWith(`${wantBase}/`)) continue;
    const pid = Number(row && row.ProcessId);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const vm = exe ? /\.qoder-versions\/([^/]+)\//i.exec(exe) : null;
    // version 为 null 有两种可能：真从安装根运行，或者压根看不出槽位。用 slotKind 区分开，
    // 免得下游把"不知道"当成"根槽"来用。
    const inBase = Boolean(exe && wantBase && exe.toLowerCase().startsWith(`${wantBase}/`));
    out.push({ pid, exe, version: vm ? vm[1] : null, slotKind: vm ? 'version' : inBase ? 'root' : 'unknown', startedAt: parseCimDate(row.CreationDate) });
  }
  return out;
}

// ---------------------------------------------------------------- 活跃度（无近期写盘）

function mtimeOf(p) {
  try { return fs.statSync(p).mtimeMs; } catch { return null; }
}

/**
 * 会话活跃度：只看 App 自己的会话 jsonl / state.json / 运行日志的 mtime。
 * 任何近期写盘都算“有人在干活”，宁可误判为忙，也不在别人跑到一半时杀 App。
 */
export function scanActivity(target, { idleMs = DEFAULT_IDLE_MS, now = Date.now() } = {}) {
  const dataDir = target.product.dataDir;
  const cutoff = now - idleMs;
  const active = [];
  let latest = 0;
  let latestFile = null;
  let checked = 0;
  let errors = 0;
  const consider = (p) => {
    const mt = mtimeOf(p);
    if (mt == null) { errors += 1; return; }
    checked += 1;
    if (mt > latest) { latest = mt; latestFile = p; }
    if (mt >= cutoff) active.push({ path: p, mtime: iso(mt), ageMs: now - mt });
  };
  const projectsDir = path.join(dataDir, 'projects');
  let workspaces = [];
  try { workspaces = fs.readdirSync(projectsDir); } catch { workspaces = []; }
  for (const ws of workspaces) {
    const wd = path.join(projectsDir, ws);
    let files = [];
    try { files = fs.readdirSync(wd); } catch { continue; }
    for (const f of files) {
      if (/\.jsonl$/i.test(f) || f === 'state.json') consider(path.join(wd, f));
    }
  }
  for (const f of ['qoder-context.log', 'qoder-context-hook.log']) {
    consider(path.join(dataDir, 'logs', f));
  }
  active.sort((a, b) => b.ageMs - a.ageMs);
  return {
    dataDir,
    exists: fs.existsSync(dataDir),
    idle: latest === 0 || (now - latest) >= idleMs,
    idleMs,
    latestAt: latest ? iso(latest) : null,
    latestAgeMs: latest ? now - latest : null,
    latestFile,
    activeCount: active.length,
    active: active.slice(0, 8),
    checked,
    errors,
  };
}

// ---------------------------------------------------------------- 插件状态

/** 槽位证明只从安装器的授权结论读；没给结论=没核实，消费端一律不自拼条件。 */
function slotAuthorization(installer, latest) {
  if (latest && latest.authorization) return latest.authorization;
  if (typeof installer.authorizeSlotSelection === 'function') return installer.authorizeSlotSelection(latest && latest.selection, 'health');
  return { allowed: false, decision: 'missing_authorization', status: null, mode: null, reason: null, evidence: null };
}

/** 读写共用同一选槽入口；ready 只看选中的槽——拿 runningVersion 再查一遍旧槽把它 ok 当就绪，就是原故障。 */
export function pluginState(installer, target, evidence = null) {
  const ev = typeof evidence === 'string' ? { runningVersion: evidence } : (evidence || {});
  const latest = installer.ensureBridgeState(target.base, { ...ev, home: homeDir() });
  const ready = latest.verdict === 'ok';
  const auth = slotAuthorization(installer, latest);
  const selection = latest.selection || selectionViewOf(auth);
  let why = null;
  if (!auth.allowed) why = `slot=${auth.decision}(status=${auth.status} mode=${auth.mode}${auth.reason ? ` reason=${auth.reason}` : ''})`;
  else if (!ready) why = `latest=${latest.verdict}${auth.reason ? `(${auth.reason})` : ''}`;
  return { latest, ready, authorized: auth.allowed, decision: auth.decision, status: auth.status, mode: auth.mode, selection, auth, why };
}

function selectionViewOf(auth) {
  return { how: null, status: auth.status || 'install_layout_not_recognized', mode: auth.mode || 'none', reason: auth.reason || null, evidence: auth.evidence || null };
}

/** 端口开合都取证；只有桥口在线时才查端口属主，避免端口关闭时白跑一次 PowerShell。 */
function evidenceFor(target, { portOpen = false } = {}) {
  const ev = installEvidence(target, { includePortOwner: portOpen });
  const runningVersion = ev.apps.map((a) => a.version).find(Boolean) || null;
  const runningSlot = ev.apps.some((a) => a.slotKind === 'root') ? null : runningVersion;
  return { ...ev, runningVersion, runningSlot };
}

// ---------------------------------------------------------------- 重启预算

export function readRestartHistory(home = homeDir(), now = Date.now()) {
  let lines = [];
  try { lines = fs.readFileSync(historyPath(home), 'utf8').split(/\r?\n/).filter(Boolean); } catch { return []; }
  const out = [];
  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.action !== 'launched') continue;
    const t = Date.parse(row.at);
    if (!Number.isFinite(t)) continue;
    if (now - t <= 60 * 60 * 1000) out.push({ ...row, atMs: t });
  }
  return out;
}

/**
 * 纯函数安全闸：只根据事实算 blockers，不读盘、不探测。便于单测，也便于两条入口共用同一口径。
 * 空数组 = 可以安全重启；任何一条不满足都拒绝。
 */
export function evaluateSafety({ portOpen, appCount = 0, pluginReady = false, activity = null, history = [], now = Date.now() }) {
  const safety = [];
  if (portOpen) safety.push('bridge_online');
  if (!portOpen && appCount === 0) safety.push('app_not_running');
  if (!pluginReady) safety.push('plugin_not_ready');
  if (!activity || !activity.idle) safety.push(`active_writes(${activity ? `${activity.activeCount} files within ${Math.round(activity.idleMs / 60000)}min; latest ${activity.latestAgeMs}ms ago` : 'activity unknown'})`);
  if (history.length >= RESTART_MAX_PER_HOUR) safety.push(`restart_budget_exhausted(${history.length}/${RESTART_MAX_PER_HOUR} in 1h)`);
  const last = history.length ? Math.max(...history.map((h) => h.atMs || 0)) : 0;
  if (last && now - last < RESTART_MIN_GAP_MS) safety.push(`restart_cooldown(${Math.round((RESTART_MIN_GAP_MS - (now - last)) / 1000)}s left)`);
  return safety;
}

// ---------------------------------------------------------------- 安全闸

/**
 * 评估“现在能不能安全重启这个 App”。safe=true 只代表安全闸全过；
 * ok=true 还要求显式打开自动重启（AGENT_LINK_BRIDGE_AUTORESTART=1）。
 */
export async function assessRestart(target, {
  home = homeDir(), installer = null, idleMs = idleMsFromEnv(), now = Date.now(), armed = autoRestartArmed(),
} = {}) {
  installer = installer || await loadInstaller();
  const port = await probeTcp(target.port);
  const ev = evidenceFor(target, { portOpen: port.open });
  const app = ev.apps;
  const runningVersion = ev.runningVersion;
  const plugin = pluginState(installer, target, { runningExes: ev.exes, runningVersion });
  const launch = chooseLaunchExe({
    layout: target.layout, rootExe: target.rootExe, newestExe: target.newestExe,
    registered: target.registered, runningExes: ev.exes, authorization: plugin.auth,
  });
  const activity = scanActivity(target, { idleMs, now });
  const history = readRestartHistory(home, now);
  const safety = evaluateSafety({
    portOpen: port.open, appCount: app.length, pluginReady: plugin.ready, activity, history, now,
  });
  // 证明不了该拉哪个槽就不许自动拉：修对了槽却去启动另一个槽等于没修。blocked 已经带上共享 decision。
  if (!port.open && launch.blocked) safety.push('install_unverified');
  const safe = safety.length === 0;
  const reasons = [...safety];
  if (!armed) reasons.push('auto_restart_disabled');
  return {
    at: iso(now), name: target.name, base: target.base, exe: launch.exe, port: target.port,
    safe, armed, ok: safe && armed, reasons, safety,
    portState: port, app, runningVersion, plugin, activity,
    // launch 与安装选择同口径；blocked 时 exe=null，launchRestart 会拒。
    layout: target.layout, launch, slotDecision: launch.decision, slotStatus: launch.status, slotMode: launch.mode,
    evidenceSource: ev.sources, installEvidenceCount: ev.exes.length,
    budget: { used: history.length, max: RESTART_MAX_PER_HOUR },
    idleMs,
  };
}

/** 只拉起独立 wscript 助手；本进程不直接碰 App。 */
export function launchRestart(target, assessment, { home = homeDir(), reason = 'bridge_down' } = {}) {
  if (!assessment.safe) return { launched: false, error: 'unsafe', reasons: assessment.reasons };
  const exe = (assessment.launch && assessment.launch.exe) || (target.launch && target.launch.exe) || target.exe;
  if (!exe) {
    const blocked = (assessment.launch && assessment.launch.blocked) || (target.launch && target.launch.blocked) || 'no_exe';
    return { launched: false, error: 'launch_slot_unproven', reasons: [blocked], decision: (assessment.launch && assessment.launch.decision) || null };
  }
  if (!fs.existsSync(helperPath())) return { launched: false, error: 'no_helper', reasons: [helperPath()] };
  const pids = assessment.app.map((a) => a.pid);
  if (!pids.length) return { launched: false, error: 'no_pids', reasons: ['没有可杀的 App 进程'] };
  const id = `br-${Date.now().toString(36)}-${process.pid}`;
  const evidence = path.join(logDir(home), `bridge-restart-${id}.evidence.json`);
  fs.mkdirSync(runDir(home), { recursive: true });
  fs.mkdirSync(logDir(home), { recursive: true });
  const child = spawn('wscript.exe', [helperPath(), exe, pids.join(','), evidence, id], {
    detached: true, windowsHide: true, stdio: 'ignore',
  });
  child.unref();
  const plan = {
    id, at: iso(), reason, name: target.name, base: target.base, exe, pids,
    evidence, helperPid: child.pid,
    gate: {
      safe: assessment.safe, armed: assessment.armed,
      runningVersion: assessment.runningVersion,
      latestVersion: assessment.plugin.latest.version,
      launchSource: (assessment.launch && assessment.launch.source) || null,
      launchBlocked: (assessment.launch && assessment.launch.blocked) || null,
      activityLatestAt: assessment.activity.latestAt,
      activityIdleMs: assessment.activity.latestAgeMs,
    },
  };
  fs.writeFileSync(path.join(runDir(home), `bridge-restart-${id}.json`), JSON.stringify(plan, null, 2) + '\n');
  fs.appendFileSync(historyPath(home), JSON.stringify({
    at: plan.at, action: 'launched', id, name: target.name, base: target.base, pids, evidence, helperPid: child.pid, reason,
  }) + '\n');
  return { launched: true, id, plan, evidence };
}

// ---------------------------------------------------------------- 状态快照

export function writeSnapshot(home, snapshot) {
  const p = snapshotPath(home);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2) + '\n');
  fs.renameSync(tmp, p);
  return p;
}

export async function bridgeStatusAll({
  home = homeDir(), installer = null, idleMs = idleMsFromEnv(), now = Date.now(), write = true,
} = {}) {
  installer = installer || await loadInstaller();
  const targets = resolveTargets();
  const rows = [];
  for (const target of targets) {
    const port = await probeTcp(target.port);
    const ev = evidenceFor(target, { portOpen: port.open });
    const app = ev.apps;
    const runningVersion = ev.runningVersion;
    // 证据指向哪个槽：根槽用 null 表示，与 latest.version 同一口径可比。
    const runningSlot = ev.runningSlot;
    const plugin = pluginState(installer, target, { runningExes: ev.exes, runningVersion });
    const launch = chooseLaunchExe({
      layout: target.layout, rootExe: target.rootExe, newestExe: target.newestExe,
      registered: target.registered, runningExes: ev.exes, authorization: plugin.auth,
    });
    // 状态只由「共享 decision + 就绪 + 端口」三件事实推出；selection/layout 字符串不再自己判。
    const unproven = !plugin.authorized;
    const whySlot = `decision=${plugin.decision} status=${plugin.status} mode=${plugin.mode}`;
    const activity = scanActivity(target, { idleMs, now });
    let state = 'loaded';
    let reason = null;
    if (port.open) {
      if (unproven) {
        state = 'online_unverified';
        reason = `桥口在听，但槽位没证明（${whySlot}${plugin.auth.reason ? `，${plugin.auth.reason}` : ''}）；先取证再判插件`;
      } else if (!plugin.ready) {
        state = 'online_plugin_not_ready';
        reason = `桥口在听，但已证明槽的插件 ${plugin.latest.verdict}${plugin.latest.reason ? `（${plugin.latest.reason}）` : ''}`;
      }
    } else if (unproven) {
      state = 'install_unverified';
      reason = `槽位没证明（${whySlot}${plugin.auth.reason ? `，${plugin.auth.reason}` : ''}）：不自动补桥也不重启`;
    } else if (!plugin.ready) {
      state = 'down_plugin_missing';
      reason = `插件未就位：${plugin.latest.verdict}${plugin.latest.reason ? `（${plugin.latest.reason}）` : ''}`;
    } else if (ev.exes.length && plugin.latest.verdict === 'ok' && String(plugin.latest.version ?? '(root)') !== String(runningSlot ?? '(root)')) {
      state = 'down_needs_restart';
      reason = `App 正跑 ${runningSlot ?? '(根槽)'}，插件已补进 ${plugin.latest.version ?? '(根槽)'}；插件只在启动时加载，需要一次重启`;
    } else if (!app.length) {
      state = 'down_app_not_running';
      reason = '桥口没在听，且找不到该安装根的 App 进程';
    } else {
      state = 'down_plugin_not_loaded';
      reason = `插件盘上 ok，但 App（${runningVersion || '版本未知'}）启动后端口未监听：插件未加载或已崩溃`;
    }
    const safety = [];
    if (!port.open) {
      if (!app.length) safety.push('app_not_running');
      if (!plugin.ready) safety.push('plugin_not_ready');
      if (launch.blocked) safety.push('install_unverified');
      if (!activity.idle) safety.push('active_writes');
      if (readRestartHistory(home, now).length >= RESTART_MAX_PER_HOUR) safety.push('restart_budget_exhausted');
    }
    rows.push({
      name: target.name,
      base: target.base,
      port: target.port,
      state,
      reason,
      portOpen: port.open,
      portError: port.error,
      rttMs: port.rttMs,
      runningVersion,
      runningSlot,
      layout: target.layout,
      launch,
      evidenceSource: ev.sources,
      installEvidenceCount: ev.exes.length,
      appPids: app.map((a) => a.pid),
      appStartedAt: app[0] && app[0].startedAt ? iso(app[0].startedAt) : null,
      plugin: {
        latestVersion: plugin.latest.version,
        latestVerdict: plugin.latest.verdict,
        layout: plugin.latest.layout,
        slotKind: plugin.latest.slotKind ?? null,
        pickedBy: plugin.selection.how,
        selection: plugin.selection,
        decision: plugin.decision,
        ready: plugin.ready,
        catalogs: plugin.latest.catalogs,
        matched: `${plugin.latest.matched}/${plugin.latest.expectedFiles}`,
      },
      activity: {
        dataDir: activity.dataDir,
        idle: activity.idle,
        idleMs: activity.idleMs,
        latestAt: activity.latestAt,
        latestAgeMs: activity.latestAgeMs,
        activeCount: activity.activeCount,
        active: activity.active,
      },
      selfHeal: {
        armed: autoRestartArmed(),
        safeNow: !port.open && safety.length === 0,
        blockers: safety,
      },
    });
  }
  const snapshot = {
    at: iso(now),
    armed: autoRestartArmed(),
    idleMs,
    targets: rows,
  };
  if (write) writeSnapshot(home, snapshot);
  return snapshot;
}

export function readSnapshot(home = homeDir()) {
  return readJSON(snapshotPath(home));
}