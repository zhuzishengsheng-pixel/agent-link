#!/usr/bin/env node
// agent-link 补桥守护：Qoder 每次自动更新会换 .qoder-versions/<ver> 整目录，新目录里没有
// local.session-bridge 插件 ⇒ 桥端口（win-sec 47901 / win-main 47902）不再监听。
// 这个守护用 fs.watch 盯着各本机安装根的版本目录与 catalog：一旦发现桥丢了/漂移/新版本目录出现，
// 就抢跑预置插件、再补 catalog 登记。事件驱动，不轮询、不定时巡检。
//
// 关键时序（0.5.11 实测）：更新器先建版本目录、稍后才写 catalog；应用随后重启进新版本。
// 旧实现只在“catalog 已就位”的目录上做一次性判断，看到新目录还没有 catalog 就当成 ok 再也不看，
// 于是补桥发生在应用重启之后，必须再重启一次才生效。现在改成：
//   · 新版本目录一出现就预置插件文件（catalog 未就绪也先放）；
//   · 对“解包中”的版本目录做有界短重试，catalog 一出现立刻登记；
//   · 补完仍会明确审计：运行中的 App 不会热加载插件，需下一次重启才监听。
//
// 它只补「盘上的插件 + catalog 登记」；自动重启 App 是另一道显式闸（默认关，见 bridge-health.mjs）。
//
//   node bridge-watch.mjs            常驻：启动补一次 + 事件触发补桥
//   node bridge-watch.mjs --once     只补一次就退出（不常驻）
//   node bridge-watch.mjs --check    只读报告各安装根的桥状态，一个字都不写
//
// env：AGENT_LINK_HOME（数据目录，审计与 pidfile 落这里）
//      AGENT_LINK_REVERSE_DIR（覆盖 reverse-20261101 安装器目录）
//      AGENT_LINK_REGISTRY_DIR（覆盖实例真源目录）
//      AGENT_LINK_BRIDGE_AUTORESTART=1（显式打开“无活会话时自动重启”）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveTargets, probeTcp, assessRestart, launchRestart, autoRestartArmed, listAppProcesses, registryWatchPaths } from './bridge-health.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_ID = 'local.session-bridge';
const DEBOUNCE_MS = 600;          // 事件防抖：更新会连写很多文件，合并成一次检查
const BASE_COOLDOWN_MS = 15000;   // 两次补桥之间的最小间隔
const RECENT_WINDOW_MS = 10 * 60 * 1000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const PENDING_RETRY_MS = 1500;    // 新版本目录解包中：短重试等 catalog 出现
const PENDING_MAX_MS = 3 * 60 * 1000;
const PORT_RECHECK_MS = 60 * 1000;
const EVIDENCE_TTL_MS = 10 * 1000;  // 运行 exe 证据的缓存窗口：事件再密也不重复起进程查询

export function homeDir() {
  return path.resolve(process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link'));
}
function logDir() { return path.join(homeDir(), 'log'); }
function runDir() { return path.join(homeDir(), 'run'); }
export function pidPath() { return path.join(runDir(), 'bridge-watch.pid'); }
export function auditPath() { return path.join(logDir(), 'bridge-watch-audit.jsonl'); }

function readJSON(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }
function stamp() { return new Date().toISOString(); }
function say(line) { process.stdout.write(`[${stamp()}] ${line}\n`); }

// append-only 审计：每次判定/补桥/预置/健康检查都记一行，绝不覆盖。
export function audit(obj) {
  try {
    fs.mkdirSync(logDir(), { recursive: true });
    fs.appendFileSync(auditPath(), JSON.stringify({ at: stamp(), ...obj }) + '\n');
  } catch { /* 审计写不动也不阻断守护 */ }
}

// ---------------------------------------------------------------- 真源解析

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

export function resolveBases() {
  const candidates = [];
  for (const raw of [process.env.QODER_INSTALL_ROOT, process.env.AGENT_LINK_INSTALL_ROOT]) {
    if (!raw) continue;
    for (const one of String(raw).split(/[;,]/).map((x) => x.trim()).filter(Boolean)) candidates.push(one);
  }
  if (process.env.AGENT_LINK_REGISTRY_DIR) candidates.push(process.env.AGENT_LINK_REGISTRY_DIR);
  if (process.env.AGENT_LINK_BASES_ONLY !== '1') {
    const cfg = readJSON(path.join(homeDir(), 'app-instances.json'));
    if (cfg && typeof cfg.registrySource === 'string' && cfg.registrySource.trim()) candidates.push(cfg.registrySource);
    candidates.push(path.join(REPO_ROOT, '..', 'reverse-20261101'));
  }

  const instances = {};
  const add = (recs) => {
    for (const [name, rec] of Object.entries(recs || {})) {
      const cur = instances[name];
      if (!cur) { instances[name] = rec; continue; }
      for (const [k, v] of Object.entries(rec || {})) if (cur[k] === undefined) cur[k] = v;
    }
  };
  for (const raw of candidates) {
    const abs = path.resolve(String(raw));
    let st; try { st = fs.statSync(abs); } catch { continue; }
    if (st.isFile() && abs.endsWith('.json')) {
      const j = readJSON(abs); if (j && j.instances) add(j.instances); continue;
    }
    if (!st.isDirectory()) continue;
    const direct = readJSON(path.join(abs, 'instances.json'));
    if (direct && direct.instances) { add(direct.instances); continue; }
    const regDir = path.join(abs, 'registries');
    let files = []; try { files = fs.readdirSync(regDir).filter((f) => f.endsWith('.json')); } catch { files = []; }
    for (const f of files) { const j = readJSON(path.join(regDir, f)); if (j && j.instances) add(j.instances); }
  }
  const bases = [];
  for (const rec of Object.values(instances)) {
    if (!rec || rec.kind !== 'local-app' || !rec.installRoot) continue;
    const base = String(rec.installRoot).replace(/\\/g, '/').replace(/\/+$/, '');
    if (!fs.existsSync(base)) continue; // flat 与 versioned 都收，布局由安装器判断
    if (!bases.includes(base)) bases.push(base);
  }
  return bases;
}

// ---------------------------------------------------------------- 补桥判定（纯函数，便于测试）

/**
 * 要不要补桥：先由共享授权结论决定「这个槽准不准写」，verdict 只说「这个选中槽缺什么」。
 * 返回 null=不动；返回 decision 字符串=可以对该槽补桥。
 */
export function decideRepair(state) {
  const auth = state && state.authorization;
  if (!auth || !auth.allowed) return null;
  const v = state.verdict;
  return v === 'bridge_absent' || v === 'catalog_absent' || v === 'content_drift' ? auth.decision : null;
}

export function computeBackoff(repairTimestamps, now = Date.now()) {
  const recent = repairTimestamps.filter((t) => now - t < RECENT_WINDOW_MS);
  if (recent.length < 3) return BASE_COOLDOWN_MS;
  return Math.min(BASE_COOLDOWN_MS * 2 ** (recent.length - 2), MAX_BACKOFF_MS);
}

/** 还没长出 catalog 的版本目录（解包中）。预置与短重试盯的是这一批。 */
export function pendingVersionDirs(installer, base) {
  const ready = new Set(installer.versionDirs(base));
  return installer.allVersionDirNames(base).filter((v) => !ready.has(v));
}

/** 探口限频：app-event 永远 60s；startup 只一次；post-apply 只在这次 apply 之后还没探过时放一次。 */
export function probeGate({ trigger, now, lastAt = 0, applyAt = 0, startupDone = false, minGapMs = 60000 }) {
  if (trigger === 'startup') return !startupDone;
  if (trigger === 'post-apply') return applyAt > lastAt;
  return now - lastAt >= minGapMs;
}

/**
 * 兼容回滚判定（纯函数，可注入时间）：
 * 只有“App 全部进程都启动于本次 apply 之后、版本等于本次 apply 的槽、且稳定 >=20s”才计数；
 * 两次计数至少隔 30s；否则只等待。portOpen/非 ok 一律清零。
 */
export function evaluateCompat({
  now, portOpen, stateVerdict, app = [], apply = null, previous = null,
  minStableMs = 20000, minGapMs = 30000,
} = {}) {
  if (portOpen || stateVerdict !== 'ok') return { action: 'clear', reason: portOpen ? 'bridge_open' : 'state_not_ok' };
  if (!apply || !Number.isFinite(apply.at)) return { action: 'waiting', reason: 'no_apply_context' };
  if (!app.length) return { action: 'waiting', reason: 'app_not_running' };
  const applied = apply.version == null ? '(flat)' : String(apply.version);
  const norm = (v) => (v == null ? '(flat)' : String(v));
  const versions = new Set(app.map((a) => norm(a.version)));
  if (versions.size !== 1 || !versions.has(applied)) return { action: 'waiting', reason: 'version_mismatch', applied, seen: [...versions] };
  const starts = app.map((a) => Number(a.startedAt));
  if (starts.some((t) => !Number.isFinite(t))) return { action: 'waiting', reason: 'start_time_unknown', applied };
  const oldest = Math.min(...starts);
  if (!(oldest > apply.at)) return { action: 'waiting', reason: 'process_started_before_apply', applied, appStartedAt: oldest, applyAt: apply.at };
  if (now - oldest < minStableMs) return { action: 'waiting', reason: 'app_not_stable', applied, appStartedAt: oldest, stableMs: now - oldest };
  const sameApp = Boolean(previous && Number(previous.appStartedAt) === oldest);
  if (sameApp && previous.lastAt && now - previous.lastAt < minGapMs) {
    return { action: 'waiting', reason: 'count_interval', applied, appStartedAt: oldest, lastAt: previous.lastAt };
  }
  const count = (sameApp && previous.count ? previous.count : 0) + 1;
  if (count === 1) return { action: 'count', count, applied, appStartedAt: oldest };
  return { action: 'rollback', count, applied, appStartedAt: oldest };
}

// ---------------------------------------------------------------- 守护主体

async function loadInstaller(reverseDir) {
  const mod = await import(pathToFileURL(path.join(reverseDir, 'install.mjs')).href);
  for (const fn of ['ensureBridgeState', 'versionDirs', 'allVersionDirNames', 'preseedBridgeAt', 'applyBridgeAt', 'analyzeSlot', 'detectLayout', 'findLatestSnapshot', 'recordCompat', 'compatBlocked', 'pluginBuild', 'registrySources', 'authorizeSlotSelection', 'selectionText']) {
    if (typeof mod[fn] !== 'function') throw new Error(`install.mjs 没有导出 ${fn}`);
  }
  return mod;
}

/** 补桥与读路径用同一个 selectSlot：把真在跑的 exe 原样传过去，不传版本猜测（null 既指根槽也指"不知道"）。 */
function applyBridge(reverseDir, base, evidence = {}) {
  const ev = typeof evidence === 'string' ? { runningVersion: evidence } : (evidence || {});
  return new Promise((resolve) => {
    const args = [path.join(reverseDir, 'install.mjs'), '--apply', '--base', base];
    // 写集钉在守护已经授权的那个槽上：不带选择器时安装器自动档会连"最新就绪版本槽"一起写，
    // mixed 布局下就等于把桥塞进旧版本槽，那不是守护该替用户做的决定。
    if (ev.slotKind === 'root') args.push('--root-slot');
    else if (ev.version) args.push('--version', String(ev.version));
    for (const exe of ev.runningExes || []) args.push('--running-exe', String(exe));
    if (ev.runningVersion) args.push('--running-version', String(ev.runningVersion));
    const child = spawn(process.execPath, args, {
      env: { ...process.env, QODER_INSTALL_ROOT: base },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', (e) => resolve({ code: -1, out, err: String((e && e.message) || e) }));
    child.on('close', (code) => resolve({ code: typeof code === 'number' ? code : -1, out: out.trim(), err: err.trim() }));
  });
}

async function main() {
  const mode = process.argv[2] || '--watch';
  const reverseDir = findReverseDir();
  if (!reverseDir) {
    process.stderr.write('找不到 reverse-20261101 安装器目录（设 AGENT_LINK_REVERSE_DIR 指向含 install.mjs 的目录）\n');
    process.exitCode = 2; return;
  }
  let installer;
  try { installer = await loadInstaller(reverseDir); }
  catch (e) { process.stderr.write(`加载安装器失败：${(e && e.message) || e}\n`); process.exitCode = 2; return; }

  let bases = resolveBases();
  const baseKey = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  let targets = resolveTargets({ reverseDir }).filter((t) => bases.includes(baseKey(t.base)));
  let targetByBase = new Map(targets.map((t) => [baseKey(t.base), t]));

  // 运行证据 = 此刻真在跑的 exe 全路径。mixed 布局（根槽 + 旧版本槽并存）只认这个，
  // 不按最大版本排序、不信注册表里的陈旧登记。带 TTL 缓存，避免每个事件都起一次查询。
  const exeEvidence = new Map(); // base -> { at, exes }
  function runningExeEvidence(base) {
    const now = Date.now();
    const hit = exeEvidence.get(base);
    if (hit && now - hit.at < EVIDENCE_TTL_MS) return hit.exes;
    const target = targetByBase.get(baseKey(base));
    const exes = target ? listAppProcesses(target).map((a) => a.exe).filter(Boolean) : [];
    exeEvidence.set(base, { at: now, exes });
    return exes;
  }

  if (mode === '--check') {
    for (const base of bases) {
      const s = installer.ensureBridgeState(base, { home: homeDir(), runningExes: runningExeEvidence(base) });
      const pending = pendingVersionDirs(installer, base);
      const target = targetByBase.get(base.replace(/\\/g, '/'));
      const port = target ? await probeTcp(target.port) : null;
      process.stdout.write(`BRIDGE base=${base} version=${s.authorization.allowed ? (s.version ?? '(root)') : '(none)'} kind=${s.slotKind || '-'} ${installer.selectionText(s)} verdict=${s.verdict} matched=${s.matched}/${s.expectedFiles} pending=[${pending.map((v) => v ?? '(root)').join(',')}] port=${target ? `${target.port}:${port.open ? 'listening' : 'DOWN'}${port.error ? `(${port.error})` : ''}` : '未配端口'}${s.reason ? ` reason=${s.reason}` : ''}\n`);
    }
    if (!bases.length) process.stdout.write('没有本机安装根（实例真源里没有带 .qoder-versions 的 local-app）\n');
    return;
  }

  // 单实例闸：已有活着的守护就退出，避免两份互相补桥。
  fs.mkdirSync(runDir(), { recursive: true });
  const existing = readJSON(pidPath());
  if (existing && Number.isInteger(existing.pid) && existing.pid > 0 && existing.pid !== process.pid) {
    try { process.kill(existing.pid, 0); say(`已有守护在跑 pid=${existing.pid}，本进程退出`); return; }
    catch { /* 残留 pidfile，继续 */ }
  }
  fs.writeFileSync(pidPath(), JSON.stringify({ pid: process.pid, startedAt: stamp(), repo: REPO_ROOT, reverseDir, bases }, null, 2) + '\n');

  const repairTimes = new Map();      // base -> [ts]
  const lastRepair = new Map();       // base -> ts
  const timers = new Map();           // base -> { timer, trigger, due }
  const checking = new Set();
  const dirtyBases = new Set();       // busy 期间来过的触发：合并成一次，本轮结束后补跑，不丢
  const rearmNeeded = new Set();      // 本轮关过失效 watch：结束时重挂，不要求 apply 成功
  const parentWatchers = new Map();   // base -> { w, entry }，安装根整目录消失时从父目录等它回来
  const baseWatchers = new Map();     // base -> [fs.FSWatcher]
  const pendingFirstSeen = new Map(); // `${base}::${version}` -> ts
  const preseedLast = new Map();      // `${base}::${version}` -> {ok,skipped,reason,copied}
  const lastPortCheck = new Map();    // base -> ts
  const lastHealthState = new Map();  // base -> state key
  const lastBlockKey = new Map();     // base -> 最近一次 restart_blocked 的 blockers 指纹
  const lastBlockAt = new Map();      // base -> ts（同一指纹最多 10 分钟报一次）
  const compatFails = new Map();       // base::appliedVersion -> {count,lastAt}
  const compatBlocked = new Set();     // 已回滚/标记 blocked 的 base::appliedVersion
  const compatWaitAt = new Map();      // base -> ts（等待重启的审计限频）
  const lastSnapshots = new Map();     // base::version -> snapshot dir
  const lastApply = new Map();         // base -> {at,version,snapshot}
  const startupProbed = new Set();     // base -> 启动后是否已立即探过口
  let stopping = false;
  const configWatchers = [];
  const appWatchers = [];

  function addGlobalWatcher(p, cb) {
    try {
      const w = fs.watch(p, { persistent: true }, cb);
      w.on('error', () => { /* 路径被替换时忽略 */ });
      configWatchers.push(w);
      return true;
    } catch { return false; }
  }

  function addGlobalWatcherRecursive(p, cb) {
    try {
      const w = fs.watch(p, { persistent: true, recursive: true }, cb);
      w.on('error', () => { /* 目录被替换时忽略 */ });
      configWatchers.push(w);
      return true;
    } catch { return false; }
  }

  function watchConfigPaths() {
    for (const w of configWatchers.splice(0)) { try { w.close(); } catch { /* 已关 */ } }
    for (const p of registryWatchPaths({ reverseDir })) {
      let st = null; try { st = fs.statSync(p); } catch { st = null; }
      if (st && st.isDirectory()) {
        if (!addGlobalWatcherRecursive(p, () => reloadConfig('config-dir'))) addGlobalWatcher(p, () => reloadConfig('config-dir'));
        continue;
      }
      const dir = st && st.isFile() ? path.dirname(p) : path.dirname(p);
      const name = path.basename(p);
      addGlobalWatcher(dir, (evt, fn) => { if (!fn || String(fn) === name) reloadConfig('config-file'); });
    }
  }

  function refreshAppWatchers() {
    for (const w of appWatchers.splice(0)) { try { w.close(); } catch { /* 已关 */ } }
    for (const t of targets) {
      const dirs = [path.join(t.product.dataDir, 'logs'), t.product.dataDir];
      for (const d of dirs) {
        try {
          const w = fs.watch(d, { persistent: true }, (evt, fn) => {
            if (!fn) return;
            schedule(baseKey(t.base), 300, 'app-event');
          });
          w.on('error', () => { /* 目录被替换时忽略 */ });
          appWatchers.push(w);
          break; // logs 存在就盯 logs，否则盯 dataDir 等 logs 出现
        } catch { /* 下一个 */ }
      }
    }
  }

  function reloadConfig(trigger) {
    const nextBases = resolveBases();
    const nextTargets = resolveTargets({ reverseDir }).filter((t) => nextBases.includes(baseKey(t.base)));
    for (const b of bases) if (!nextBases.includes(b)) { closeWatchers(b); closeParentWatch(b); rearmNeeded.delete(b); dirtyBases.delete(b); }
    bases = nextBases;
    targets = nextTargets;
    targetByBase = new Map(targets.map((t) => [baseKey(t.base), t]));
    for (const b of bases) refreshWatches(b);
    refreshAppWatchers();
    watchConfigPaths();
    audit({ action: 'config_reloaded', trigger, bases, targets: targets.map((t) => ({ name: t.name, base: t.base, port: t.port })) });
    say(`实例真源变化（${trigger}）：重解析 bases=[${bases.join(', ')}]`);
    for (const b of bases) schedule(b, 200, 'config');
  }


  async function checkBridgePort(base, state, trigger, now) {
    const target = targetByBase.get(String(base || '').replace(/\\/g, '/').replace(/\/+$/, ''));
    if (!target) return;
    const armed = autoRestartArmed();
    const last = lastPortCheck.get(base) || 0;
    const applyInfo = lastApply.get(baseKey(base));
    const allowProbe = probeGate({
      trigger, now, lastAt: last,
      applyAt: applyInfo ? applyInfo.at : 0,
      startupDone: startupProbed.has(base),
    });
    if (!allowProbe) return;
    if (trigger === 'startup') startupProbed.add(base);
    lastPortCheck.set(base, now);
    const port = await probeTcp(target.port);
    const slotInfo = { decision: state.authorization.decision, status: state.selection.status, mode: state.selection.mode };
    const shownVersion = state.authorization.allowed ? state.version : null;
    const key = `${state.verdict}|${port.open ? 'up' : 'down'}`;
    if (lastHealthState.get(base) !== key) {
      lastHealthState.set(base, key);
      if (port.open) {
        audit({ base, port: target.port, version: shownVersion, action: 'bridge_loaded', trigger, ...slotInfo, note: '桥口在听' });
        say(`桥在线 base=${base} port=${target.port}`);
      } else {
        audit({
          base, port: target.port, version: shownVersion, action: 'bridge_not_listening', trigger,
          ...slotInfo,
          portError: port.error,
          note: state.verdict === 'ok'
            ? '盘上插件 ok，但 App 启动后没监听：插件只在启动时加载，补盘后必须再重启一次 App；或插件已崩溃'
            : `盘上插件未就位（${state.verdict}），补好也需 App 重启才加载`,
          autoRestartArmed: armed,
        });
        say(`桥口不在听 base=${base} port=${target.port}（${port.error || '?'}）verdict=${state.verdict} autoRestart=${armed ? 'armed' : 'off'}`);
      }
    }
    // 兼容闭环（只在有“宿主重启进本次 apply 版本”的证据后计数）：
    // 旧进程仍在跑、版本不匹配、启动早于 apply、稳定不足 20s 都只等待；两次计数间隔 >=30s。
    const appNow = port.open ? [] : listAppProcesses(target);
    const applyMeta = lastApply.get(baseKey(base));
    const appliedVersion = applyMeta ? applyMeta.version : state.version;
    const ckey = `${baseKey(base)}::${appliedVersion ?? '(flat)'}`;
    const decision = evaluateCompat({
      now, portOpen: port.open, stateVerdict: state.verdict, app: appNow,
      apply: applyMeta, previous: compatFails.get(ckey),
    });
    if (decision.action === 'clear') {
      compatFails.delete(ckey);
    } else if (decision.action === 'waiting') {
      const lastWait = compatWaitAt.get(base) || 0;
      if (now - lastWait > 10 * 60 * 1000) {
        compatWaitAt.set(base, now);
        audit({
          base, port: target.port, action: 'compat_waiting_restart', trigger,
          reason: decision.reason, appliedVersion: appliedVersion ?? '(flat)',
          appVersion: appNow.map((a) => a.version).filter(Boolean)[0] || null,
          applyAt: applyMeta ? applyMeta.at : null, appStartedAt: decision.appStartedAt || null,
        });
      }
    } else if (decision.action === 'count') {
      compatFails.set(ckey, { count: 1, lastAt: now, appStartedAt: decision.appStartedAt });
      audit({
        base, port: target.port, action: 'compat_probe_failed', trigger,
        appliedVersion: appliedVersion ?? '(flat)', appStartedAt: decision.appStartedAt,
        applyAt: applyMeta ? applyMeta.at : null, count: 1,
      });
    } else if (decision.action === 'rollback' && !compatBlocked.has(ckey)) {
      let snap = applyMeta && applyMeta.snapshot ? { dir: applyMeta.snapshot } : null;
      if (!snap) snap = installer.findLatestSnapshot(base, appliedVersion);
      let rb;
      try { rb = snap ? installer.rollbackSnapshot(snap.dir) : { ok: false, error: 'no_snapshot' }; }
      catch (e2) { rb = { ok: false, error: String((e2 && e2.message) || e2) }; }
      compatBlocked.add(ckey);
      installer.recordCompat(homeDir(), {
        base,
        hostVersion: appliedVersion == null ? '(flat)' : String(appliedVersion),
        appVersion: appNow.map((a) => a.version).filter(Boolean)[0] || null,
        pluginBuild: installer.pluginBuild(),
        result: 'blocked',
        rolledBack: Boolean(rb.ok),
        snapshot: snap ? snap.dir : null,
        applyAt: applyMeta ? applyMeta.at : null,
        appStartedAt: decision.appStartedAt,
        evidence: { port: target.port, error: port.error, appPids: appNow.map((a) => a.pid), rollback: rb },
      });
      audit({
        base, port: target.port, action: rb.ok ? 'compat_rolled_back' : 'compat_blocked_no_snapshot',
        appliedVersion: appliedVersion ?? '(flat)', appStartedAt: decision.appStartedAt,
        snapshot: snap ? snap.dir : null, rollback: rb,
      });
      say(`宿主 ${appliedVersion ?? '(flat)'} 在重启后连续两次桥口未监听，已${rb.ok ? '回滚' : '标记 blocked（无快照）'}：${base}`);
    }
    if (!port.open && state.verdict === 'ok' && compatBlocked.has(ckey)) return;
    if (port.open || !armed) return;
    // 安全闸：不打断活会话。assessRestart 只看事实；safe 才允许拉助手。
    let assessment;
    try { assessment = await assessRestart(target, { installer, armed: true }); }
    catch (e) {
      audit({ base, action: 'restart_assess_error', trigger, error: String((e && e.message) || e).slice(0, 200) });
      return;
    }
    if (!assessment.safe) {
      const fingerprint = assessment.safety.join('|');
      const same = lastBlockKey.get(base) === fingerprint;
      if (!same || now - (lastBlockAt.get(base) || 0) > 10 * 60 * 1000) {
        lastBlockKey.set(base, fingerprint);
        lastBlockAt.set(base, now);
        audit({
          base, port: target.port, action: 'restart_blocked', trigger,
          reasons: assessment.safety,
          runningVersion: assessment.runningVersion,
          latestVersion: assessment.plugin.latest.version,
          activityLatestAt: assessment.activity.latestAt,
          activeFiles: assessment.activity.activeCount,
        });
        say(`自动重启被安全闸拦下 base=${base}：${assessment.safety.join('; ')}`);
      }
      return;
    }
    const launched = launchRestart(target, assessment, { reason: 'bridge_not_listening' });
    audit({
      base, port: target.port, action: launched.launched ? 'restart_launched' : 'restart_launch_failed',
      trigger, id: launched.id || null, evidence: launched.evidence || null,
      error: launched.error || null, reasons: launched.reasons || null,
      pids: assessment.app.map((a) => a.pid),
    });
    if (launched.launched) {
      say(`已拉起独立重启助手 base=${base} id=${launched.id} evidence=${launched.evidence}（本进程不直接碰 App）`);
      schedule(base, 45000, 'post-restart');
    }
  }

  async function checkBase(base, trigger) {
    if (checking.has(base)) { dirtyBases.add(base); return; }
    checking.add(base);
    try {
      const now = Date.now();
      const pending = pendingVersionDirs(installer, base);
      let preseededAny = false;

      // 1) 抢跑预置：新版本目录一出现就先放插件，不等 catalog。
      for (const version of pending) {
        const key = `${base}::${version}`;
        if (!pendingFirstSeen.has(key)) {
          pendingFirstSeen.set(key, now);
          audit({ base, version, action: 'version_seen', trigger, note: '新版本目录已出现（catalog 可能未就绪），开始抢跑预置' });
          say(`新版本目录 base=${base} version=${version}，抢跑预置`);
        }
        const pre = installer.preseedBridgeAt(base, version);
        const prev = preseedLast.get(key);
        if (pre.ok && pre.copied) {
          preseededAny = true;
          audit({ base, version, action: 'preseed', trigger, files: pre.files, dest: pre.dest, decision: pre.authorization.decision, status: pre.selection.status, mode: pre.selection.mode });
        } else if (!pre.ok && (!prev || prev.reason !== pre.reason)) {
          audit({ base, version, action: 'preseed_fail', trigger, reason: pre.reason, dest: pre.dest, decision: pre.authorization.decision, status: pre.selection.status, mode: pre.selection.mode });
        }
        preseedLast.set(key, { ok: pre.ok, skipped: pre.skipped, reason: pre.reason, copied: pre.copied });
        if (now - pendingFirstSeen.get(key) > PENDING_MAX_MS) {
          audit({ base, version, action: 'preseed_timeout', trigger, waitedMs: now - pendingFirstSeen.get(key) });
          pendingFirstSeen.delete(key);
        }
      }

      // 2) 常规自检：catalog 一出现，pending 变空，这里就会看到新版本并补登记。
      // 读路径带上运行 exe 证据，和后面写路径用的是同一个选槽入口。
      const exes = runningExeEvidence(base);
      const s = installer.ensureBridgeState(base, { home: homeDir(), runningExes: exes });
      const versionBlocked = installer.compatBlocked(homeDir(), s.version, base);
      const repair = decideRepair(s);
      if (versionBlocked) {
        audit({ base, version: s.version, action: 'plugin_incompatible', trigger, reason: '兼容账 blocked：不再重装，等待宿主升级或人工处理' });
        await checkBridgePort(base, s, trigger, now);
      } else if (!repair) {
        if (s.verdict !== 'ok') {
          if (!s.authorization.allowed) {
            // 槽位没证明：连"哪个槽坏了"都还不能说，只报未证明，不报修复目标。
            audit({ base, version: null, action: 'slot_unproven', trigger, decision: s.authorization.decision, status: s.selection.status, mode: s.selection.mode, reason: s.authorization.reason || s.reason || null });
          } else if (s.verdict === 'schema_unknown' || s.verdict === 'layout_unknown') {
            audit({ base, version: s.version, action: s.verdict, trigger, reason: s.reason || null, unknown: s.unknown || [] });
          } else {
            audit({ base, version: s.version, verdict: s.verdict, action: 'skip', reason: s.reason || null, trigger });
          }
        }
        await checkBridgePort(base, s, trigger, now);
      } else {
        const cooldown = computeBackoff(repairTimes.get(base) || [], now);
        const last = lastRepair.get(base) || 0;
        if (now - last < cooldown) {
          audit({ base, version: s.version, verdict: s.verdict, action: 'cooldown', waitMs: cooldown - (now - last), trigger });
          schedule(base, cooldown - (now - last) + 250, 'cooldown');
        } else {
          say(`补桥 base=${base} slot=${s.version ?? '(root)'} kind=${s.slotKind || '-'} verdict=${s.verdict} trigger=${trigger}`);
          const r = await applyBridge(reverseDir, base, { runningExes: exes, slotKind: s.slotKind, version: s.version });
          const after = installer.ensureBridgeState(base, { home: homeDir(), runningExes: exes });
          const ts = Date.now();
          const arr = repairTimes.get(base) || []; arr.push(ts); repairTimes.set(base, arr);
          lastRepair.set(base, ts);
          audit({
            base, version: s.version, verdictBefore: s.verdict, action: 'apply', trigger,
            exitCode: r.code, verdictAfter: after.verdict, matched: `${after.matched}/${after.expectedFiles}`,
            decision: repair, status: s.selection.status, mode: s.selection.mode, slotKind: s.slotKind,
            decisionAfter: after.authorization.decision, statusAfter: after.selection.status,
            ok: after.verdict === 'ok', output: r.out.slice(-400), err: r.err.slice(-200) || null,
            note: '插件只在 App 启动时加载；运行中的 App 不会被热更新，需下一次重启才监听桥口',
          });
          say(`补桥结果 base=${base} exit=${r.code} verdict=${after.verdict} sha=${after.matched}/${after.expectedFiles}`);
          const snap = installer.findLatestSnapshot(base, s.version);
          if (snap) lastSnapshots.set(`${baseKey(base)}::${s.version ?? '(flat)'}`, snap.dir);
          refreshWatches(base);
          if (after.verdict === 'ok') {
            lastApply.set(baseKey(base), { at: Date.now(), version: s.version, snapshot: snap ? snap.dir : null });
            compatFails.delete(`${baseKey(base)}::${s.version ?? '(flat)'}`);
            compatWaitAt.delete(base);
            schedule(base, 1200, 'post-apply');
          }
        }
      }

      // 3) 还有解包中的版本目录：有界短重试，等 catalog 出现就立刻登记。
      if (preseededAny) refreshWatches(base); // 新扩展根出现后，把递归 watcher 挂到它上面
      const pendingActive = pending.some((v) => {
        const t = pendingFirstSeen.get(`${base}::${v}`);
        return t && now - t <= PENDING_MAX_MS;
      });
      if (pendingActive && s.verdict !== 'schema_unknown') schedule(base, PENDING_RETRY_MS, 'pending');
      if (!pendingActive || s.verdict === 'schema_unknown') {
        for (const k of [...pendingFirstSeen.keys()]) if (k.startsWith(`${base}::`)) pendingFirstSeen.delete(k);
      }
    } catch (e) {
      audit({ base, action: 'error', error: String((e && e.message) || e).slice(0, 200), trigger });
    } finally {
      checking.delete(base);
      // 本轮关过失效句柄 ⇒ 无条件重挂一次，别把恢复押在 apply 成功上。
      if (rearmNeeded.delete(base)) refreshWatches(base);
      if (dirtyBases.delete(base) && !stopping) setImmediate(() => checkBase(base, 'dirty'));
    }
  }

  function schedule(base, ms = DEBOUNCE_MS, trigger = 'watch') {
    if (stopping) return;
    const now = Date.now();
    const due = now + ms;
    const cur = timers.get(base);
    // 只认更早的到期时间：事件再密也不把已经排好的检查往后推，否则风暴下检查会饿死；
    // cooldown / pending 重试排到的较早 deadline 同样不会被普通事件顶掉。
    if (cur && cur.due <= due) return;
    if (cur) clearTimeout(cur.timer);
    const timer = setTimeout(() => { timers.delete(base); checkBase(base, trigger); }, due - now);
    timers.set(base, { timer, trigger, due });
  }

  function closeWatchers(base) {
    for (const w of baseWatchers.get(base) || []) { try { w.close(); } catch { /* 已关 */ } }
    baseWatchers.delete(base);
  }

  function addWatcher(base, p, opts) {
    const rec = { dropped: false };
    let w;
    try {
      w = fs.watch(p, { persistent: true, ...opts }, () => {
        // 盯的目录被整目录换掉后，这只句柄不会报错，而是无界刷 rename（Windows 实测每只 ~1700 条/秒），
        // 每刷一条就推后一次防抖 ⇒ 检查永远不落地。路径已经不在了就当场关，交给重挂/父目录恢复。
        if (!fs.existsSync(p)) { dropStaleWatcher(base, rec, p); return; }
        schedule(base);
      });
    } catch { return false; }
    rec.w = w;
    w.on('error', () => dropStaleWatcher(base, rec, p));
    const arr = baseWatchers.get(base) || [];
    arr.push(w);
    baseWatchers.set(base, arr);
    return true;
  }

  function dropStaleWatcher(base, rec, p) {
    if (rec.dropped) return;
    rec.dropped = true;
    try { rec.w.close(); } catch { /* 已关 */ }
    const arr = baseWatchers.get(base) || [];
    const i = arr.indexOf(rec.w);
    if (i >= 0) arr.splice(i, 1);
    rearmNeeded.add(base);
    audit({ base, action: 'watch_stale', path: p, note: '被替换掉的目录句柄已关闭；本轮检查结束后重挂' });
    schedule(base, DEBOUNCE_MS, 'watch-stale');
  }

  function refreshWatches(base) {
    closeWatchers(base);
    const layout = installer.detectLayout(base);
    // 版本目录：新旧槽的出现与整目录替换都要能收到事件（替换后由下一次 refresh 重新挂上）。
    if (layout.versionDir && fs.existsSync(layout.versionDir)) {
      if (!addWatcher(base, layout.versionDir, { recursive: true })) addWatcher(base, layout.versionDir, {});
    }
    // 安装根与根 resources：App 从安装根运行（mixed）时资源被整目录替换，得靠这两只 watcher 重新发现。
    addWatcher(base, base, {});
    const res = path.join(base, 'resources');
    if (fs.existsSync(res)) addWatcher(base, res, {});
    // 每个槽（含根槽）已识别出的扩展根：catalog 任意命名都能收到事件。
    for (const slot of layout.slots) {
      const a = installer.analyzeSlot(base, slot.id);
      for (const root of a.extRoots) {
        if (!addWatcher(base, root, { recursive: true })) addWatcher(base, root, {});
      }
    }
    ensureParentWatch(base);
  }

  /** 安装根本身被整目录换掉时，父目录是唯一还稳的订阅点；等它名字再出现就整体重挂。 */
  function ensureParentWatch(base) {
    if (fs.existsSync(base)) { closeParentWatch(base); return; }
    if (parentWatchers.has(base)) return;
    const abs = path.resolve(base);
    const entry = path.basename(abs);
    const parent = path.dirname(abs);
    try {
      const w = fs.watch(parent, { persistent: true }, (evt, fn) => {
        const name = fn ? String(fn).split(/[\\/]/).filter(Boolean).pop() : entry;
        if (name !== entry) return;
        if (!fs.existsSync(base)) return;
        closeParentWatch(base);
        refreshWatches(base);
        schedule(base, 200, 'watch-parent');
      });
      w.on('error', () => closeParentWatch(base));
      parentWatchers.set(base, { w, entry });
      audit({ base, action: 'watch_parent_armed', path: parent, entry });
    } catch { /* 父目录也盯不住：留给真源变化或下一次检查再试 */ }
  }

  function closeParentWatch(base) {
    const cur = parentWatchers.get(base);
    if (!cur) return;
    parentWatchers.delete(base);
    try { cur.w.close(); } catch { /* 已关 */ }
  }

  function shutdown(sig) {
    if (stopping) return;
    stopping = true;
    say(`收到 ${sig}，退出`);
    for (const t of timers.values()) clearTimeout(t.timer);
    for (const base of baseWatchers.keys()) closeWatchers(base);
    for (const base of [...parentWatchers.keys()]) closeParentWatch(base);
    for (const w of [...configWatchers, ...appWatchers]) { try { w.close(); } catch { /* 已关 */ } }
    try { fs.unlinkSync(pidPath()); } catch { /* 已删 */ }
    process.exit(0);
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  say(`补桥守护启动 pid=${process.pid} reverse=${reverseDir} bases=[${bases.join(', ')}] mode=${mode} autoRestart=${autoRestartArmed() ? 'armed' : 'off'}`);
  audit({ action: 'start', pid: process.pid, bases, mode, reverseDir, autoRestartArmed: autoRestartArmed(), targets: targets.map((t) => ({ name: t.name, base: t.base, port: t.port })) });

  // 启动先补一次：守护没在跑的时候掉的桥，这里一次性补回。
  for (const base of bases) await checkBase(base, 'startup');

  if (mode === '--once') {
    for (const t of timers.values()) clearTimeout(t.timer);
    try { fs.unlinkSync(pidPath()); } catch { /* 已删 */ }
    say('--once 完成，退出');
    return;
  }

  for (const base of bases) refreshWatches(base);
  watchConfigPaths();
  refreshAppWatchers();
  say(`进入事件监听（fs.watch recursive，无轮询）：布局/slot/catalog/真源/App 日志变化都触发；未知 schema 只审计不写盘`);
  // fs.watch 的句柄会让进程常驻；无需 setInterval。
}

const isMain = (() => {
  try {
    if (!process.argv[1]) return false;
    const a = path.resolve(process.argv[1]);
    const b = fileURLToPath(import.meta.url);
    return a === path.resolve(b) || (process.platform === 'win32' && a.toLowerCase() === path.resolve(b).toLowerCase());
  } catch { return false; }
})();

if (isMain) {
  main().catch((e) => { process.stderr.write(`bridge-watch 异常：${(e && e.stack) || e}\n`); process.exitCode = 1; });
}