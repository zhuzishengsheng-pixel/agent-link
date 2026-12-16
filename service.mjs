#!/usr/bin/env node
// agent-link 进程生命周期：一个 CLI 管 hub(mcp-http.mjs) + panel(panel/server.mjs) 两个子进程。
// 跨平台（Linux / Windows / macOS）、零 npm、无后台巡检：健康探测只在 start/stop/status 当下做一次。
// 一切路径与端口靠推导/env，不带机器名、盘符、用户名；数据目录永远是 AGENT_LINK_HOME。
//
//   node service.mjs start|stop|restart|status [--json]
//
// 已装 systemd 单元（Linux）时，start/stop/restart 一律交给 systemctl，绝不另起一套进程。
// 其余情况用 run/<name>.pid + detached 子进程，日志追加到 log/<name>.log。
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// 行动分级：status=L0；start/stop/restart=L2（放行但全部审计）。
// 启停放 L2 是刻意的：否则「修面板要先过面板授权」会死锁；真正高危的 install/uninstall 在 L4。
import { gate } from '#protocol/action-tier.mjs';
import { bridgeStatusAll } from '#delivery/bridge-health.mjs';
import { readPlan, planSummary } from '#ops/resume-plan.mjs';
import { sourceSummary } from '#tree/sources.mjs';
import { resolveGit } from '#core/git-tool.mjs';

const IS_WIN = process.platform === 'win32';
const IS_POSIX = process.platform !== 'win32';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
export const UNIT_HUB = 'agent-link-hub.service';
export const UNIT_PANEL = 'agent-link-panel.service';
export const UNIT_CLIENT = 'agent-link-client.service';
export const TASK_NAME = 'AgentLink';   // Windows 计划任务名
export const RUN_VALUE = 'AgentLink';   // Windows HKCU\...\Run 值名（无管理员权限时的等价自启）

// ---------------------------------------------------------------- 路径与 env

export function homeDir() {
  return path.resolve(process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link'));
}
export function runDir() { return path.join(homeDir(), 'run'); }
export function logDir() { return path.join(homeDir(), 'log'); }
export function logPath(name) { return path.join(logDir(), `${name}.log`); }
export function pidPath(name) { return path.join(runDir(), `${name}.pid`); }
function auditPathHint(home) { return path.join(home, 'log', 'bridge-watch-audit.jsonl'); }

// node 绝对路径：优先解掉符号链接（Linux 上 /usr/bin/node 常是软链）
export function nodeBin() {
  try { return fs.realpathSync(process.execPath); } catch { return process.execPath; }
}

function intOr(v, d) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : d;
}
export function hubHost() { return process.env.AGENT_LINK_MCP_HOST || '127.0.0.1'; }
// deploy.json 是 deploy.mjs 的安装记录：env 没给端口时用它当默认值。
// 这样 Windows 计划任务（只跑 start.vbs，没有命令行参数）也能起在安装时选的端口上。
let _recCache = null;
let _recHome = null;
export function deployRecord() {
  const h = homeDir();
  if (_recHome === h) return _recCache;
  _recHome = h;
  try { _recCache = JSON.parse(fs.readFileSync(path.join(h, 'deploy.json'), 'utf8')); } catch { _recCache = null; }
  return _recCache;
}
export function hubPort() {
  return intOr(process.env.AGENT_LINK_MCP_PORT, intOr(deployRecord() && deployRecord().hubPort, 18891));
}
export function panelPort() {
  // 本机 panel 默认 18890。远端 Linux 实例上由 SSH 转发把本机 28790 打到远端 8790，那个 8790 是远端端口，不在此处。
  return intOr(process.env.PANEL_PORT, intOr(deployRecord() && deployRecord().panelPort, 18890));
}
export function clientPort() {
  return intOr(process.env.CLIENT_PORT, intOr(deployRecord() && deployRecord().clientPort, 8780));
}

// 桌面客户端（实例选择器）是 Windows 首发的托盘应用；POSIX 上默认不起（Linux 侧保持 hub+panel 原样），
// 要起就显式 AGENT_LINK_CLIENT=1。这样 deploy/start 在别的机器上不会凭空多出一个进程。
export function clientEnabled() {
  if (process.env.AGENT_LINK_CLIENT === '0') return false;
  if (process.env.AGENT_LINK_CLIENT === '1') return true;
  return IS_WIN;
}

// hub 可能绑 0.0.0.0（不推荐）；探测时换成能连的实际地址。
export function probeHost(host) {
  if (!host || host === '0.0.0.0' || host === '*') return '127.0.0.1';
  if (host === '::' || host === '[::]') return '::1';
  return host;
}

// 两个服务的权威描述（脚本相对仓库根、健康路径、端口、启动时显式注入的 env）
export function services() {
  return [
    {
      name: 'hub',
      script: path.join('protocol', 'mcp-http.mjs'),
      healthPath: '/health',
      port: hubPort(),
      host: probeHost(hubHost()),
      env: { AGENT_LINK_MCP_HOST: hubHost(), AGENT_LINK_MCP_PORT: String(hubPort()) },
      url: `http://${probeHost(hubHost())}:${hubPort()}/mcp/`,
    },
    {
      name: 'panel',
      script: path.join('panel', 'server.mjs'),
      healthPath: '/api/index',
      port: panelPort(),
      host: '127.0.0.1',
      env: { PANEL_PORT: String(panelPort()) },
      url: `http://127.0.0.1:${panelPort()}/`,
    },
  ];
}

// 桌面客户端（实例选择器）：Windows 默认随包启动；Linux/macOS 默认不参与（AGENT_LINK_CLIENT=1 可开）。
export function clientService() {
  return {
    name: 'client',
    script: path.join('interface', 'client.mjs'),
    healthPath: '/api/health',
    port: clientPort(),
    host: '127.0.0.1',
    env: { CLIENT_PORT: String(clientPort()), AGENT_LINK_MCP_PORT: String(hubPort()), PANEL_PORT: String(panelPort()) },
    url: `http://127.0.0.1:${clientPort()}/`,
  };
}

// service/deploy 实际要管的全部服务。核心 hub/panel 的定义不变，客户端只是加在末尾。
export function managedServices() {
  return clientEnabled() ? [...services(), clientService()] : services();
}

export function ensureDirs() {
  fs.mkdirSync(logDir(), { recursive: true });
  fs.mkdirSync(runDir(), { recursive: true });
}

// ---------------------------------------------------------------- 通用小工具

// Windows 控制台工具（schtasks/tasklist）输出常是 OEM 代码页（中文为 GBK），
// 直接用 utf8 解会变乱码 —— 先按 utf8 试，出现替换字符再按 GBK 解。
function decodeOut(buf) {
  if (!buf || !buf.length) return '';
  const s = buf.toString('utf8');
  if (!s.includes('\uFFFD')) return s.trim();
  try { return new TextDecoder('gbk').decode(buf).trim(); } catch { return s.trim(); }
}

export function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    windowsHide: true,
    timeout: opts.timeout || 20000,
    input: opts.input,
  });
  return {
    cmd, args,
    code: typeof r.status === 'number' ? r.status : (r.error ? -1 : 1),
    out: decodeOut(r.stdout),
    err: decodeOut(r.stderr),
    error: r.error ? String(r.error.message || r.error) : null,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- PID 文件

export function readPidFile(name) {
  let raw;
  try { raw = fs.readFileSync(pidPath(name), 'utf8').trim(); } catch { return null; }
  try {
    if (raw.startsWith('{')) {
      const j = JSON.parse(raw);
      return Number.isInteger(j.pid) && j.pid > 0 ? j : null;
    }
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? { pid: n } : null;
  } catch { return null; }
}

export function writePidFile(name, obj) {
  ensureDirs();
  fs.writeFileSync(pidPath(name), JSON.stringify(obj, null, 2) + '\n');
}

export function removePidFile(name) {
  try { fs.unlinkSync(pidPath(name)); } catch { /* 本来就没有 */ }
}

export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e && e.code === 'EPERM'); }
}

// 读进程命令行：Linux 读 /proc；Windows 走 CIM；mac 走 ps。读不到返回 null。
export function cmdlineOf(pid) {
  try {
    if (process.platform === 'linux') {
      return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim() || null;
    }
    if (IS_WIN) {
      const r = run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { timeout: 10000 });
      return r.code === 0 && r.out ? r.out.trim() : null;
    }
    const r = run('ps', ['-o', 'command=', '-p', String(pid)], { timeout: 5000 });
    return r.code === 0 && r.out ? r.out.trim() : null;
  } catch { return null; }
}

// ---------------------------------------------------------------- 网络探测

export function httpGet(host, port, pathname, timeoutMs = 2500) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let req;
    try {
      req = http.get({ host, port, path: pathname, timeout: timeoutMs, headers: { accept: 'application/json' } }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { if (body.length < 4194304) body += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(body); } catch { /* 非 JSON 也算有响应 */ }
          finish({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json, body: body.slice(0, 400) });
        });
        res.on('error', () => finish({ ok: false, status: 0, error: 'response error' }));
      });
      req.on('timeout', () => { req.destroy(new Error('timeout')); });
      req.on('error', (e) => finish({ ok: false, status: 0, error: (e && (e.code || e.message)) || 'error' }));
    } catch (e) {
      finish({ ok: false, status: 0, error: String((e && e.message) || e) });
    }
  });
}

// 端口是否可绑：能绑上 = 空闲（立刻释放）。
export function probePort(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const srv = net.createServer();
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    srv.once('error', (e) => done({ free: false, code: (e && e.code) || 'ERROR' }));
    srv.once('listening', () => srv.close(() => done({ free: true })));
    try { srv.listen(port, host); } catch (e) { done({ free: false, code: (e && e.code) || 'ERROR' }); }
  });
}

function imageName(pid) {
  const r = run('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'], { timeout: 10000 });
  if (r.code !== 0) return null;
  const first = r.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0];
  if (!first) return null;
  const m = first.match(/^"([^"]+)"/);
  return m ? m[1] : first.slice(0, 60);
}

// 谁占着这个端口：返回 {pid, cmd} 或 null（拿不到就 null，绝不瞎猜）。
// Windows 优先用 Get-NetTCPConnection（比 netstat 可靠，某些沙箱/权限下 netstat 看不到 LISTENING 行）。
export function portOwner(port) {
  try {
    if (IS_WIN) {
      const ps = run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        `$c = Get-NetTCPConnection -LocalPort ${Number(port)} -ErrorAction SilentlyContinue | Where-Object { $_.OwningProcess -gt 0 } | Select-Object -First 1 -ExpandProperty OwningProcess; if ($c) { [Console]::Out.Write($c) }`,
      ], { timeout: 15000 });
      const pid = ps.code === 0 ? Number(String(ps.out).trim()) : NaN;
      if (Number.isInteger(pid) && pid > 0) return { pid, cmd: imageName(pid) };

      const r = run('netstat', ['-ano', '-p', 'tcp'], { timeout: 12000 });
      if (r.code !== 0) return null;
      for (const line of r.out.split(/\r?\n/)) {
        const m = line.trim().match(/^TCP\s+\S*:(\d+)\s+\S+\s+LISTENING\s+(\d+)/i);
        if (m && Number(m[1]) === Number(port)) {
          const p2 = Number(m[2]);
          return { pid: p2, cmd: imageName(p2) };
        }
      }
      return null;
    }
    // 非 root 的 ss 看不到 root 进程的 socket pid（systemd 单元默认跑在 root 下），
    // 所以拿不到 pid 时再试一次 `sudo -n ss`（免密才生效，不会弹密码），最后 lsof 兜底。
    const ssTry = (asRoot) => {
      const args = ['-H', '-ltnp', `sport = :${port}`];
      const r = asRoot ? run('sudo', ['-n', 'ss', ...args], { timeout: 8000 }) : run('ss', args, { timeout: 8000 });
      if (r.code !== 0 || !r.out) return null;
      const line = r.out.split(/\r?\n/)[0];
      const m = line.match(/users:\(\("([^"]+)",pid=(\d+)/);
      if (m) return { pid: Number(m[2]), cmd: m[1] };
      return { pid: null, cmd: null, raw: line.trim() };
    };
    const own = ssTry(false);
    if (own && own.pid) return own;
    const root = ssTry(true);
    if (root && root.pid) return root;
    if (own || root) return own || root;   // 认得出是「有人占」但认不出 pid

    const lsofTry = (asRoot) => {
      const args = ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc'];
      const r = asRoot ? run('sudo', ['-n', 'lsof', ...args], { timeout: 8000 }) : run('lsof', args, { timeout: 8000 });
      if (r.code !== 0 || !r.out) return null;
      const cm = (r.out.match(/^c(.+)$/m) || [])[1];
      const pm = (r.out.match(/^p(\d+)$/m) || [])[1];
      return pm ? { pid: Number(pm), cmd: cm || null } : null;
    };
    const lo = lsofTry(false) || lsofTry(true);
    if (lo) return lo;
  } catch { /* 探测工具缺失就返回 null */ }
  return null;
}

// ---------------------------------------------------------------- 日志尾巴

export function logTail(name, maxBytes = 65536) {
  const p = logPath(name);
  let st;
  try { st = fs.statSync(p); } catch { return { path: p, exists: false, size: 0, lines: [], lastError: null, errorCount: 0 }; }
  let text = '';
  try {
    const from = Math.max(0, st.size - maxBytes);
    const len = st.size - from;
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(p, 'r');
    fs.readSync(fd, buf, 0, len, from);
    fs.closeSync(fd);
    text = buf.toString('utf8');
  } catch { /* 读不动就只报 size */ }
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const errRe = /(\bERROR\b|\bERR\b|error:|EADDRINUSE|EACCES|EPERM|Unhandled|uncaught|throw )/i;
  const errs = lines.filter((l) => errRe.test(l));
  return {
    path: p, exists: true, size: st.size,
    lines: lines.slice(-8),
    lastError: errs.length ? errs[errs.length - 1].slice(0, 300) : null,
    errorCount: errs.length,
  };
}

// ---------------------------------------------------------------- systemd / 自启

export function userUnitDir() {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'systemd', 'user');
}
export function systemUnitDir() { return '/etc/systemd/system'; }

// 已装的 systemd 范围：'system' | 'user' | null
export function unitScope() {
  if (IS_WIN) return null;
  try {
    if (fs.existsSync(path.join(systemUnitDir(), UNIT_HUB))) return 'system';
    if (fs.existsSync(path.join(userUnitDir(), UNIT_HUB))) return 'user';
  } catch { /* 无权读就当没装 */ }
  return null;
}

// system 级单元要 root：非 root 一律 `sudo -n systemctl`（免密），否则 daemon-reload/start 会被 polkit 拦。
// 只读查询（is-enabled/is-active/show）由调用方传 { sudo:false }，避免 status 依赖 sudo。
export function systemctl(scope, args, opts = {}) {
  if (scope === 'user') return run('systemctl', ['--user', ...args], opts);
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  const wantSudo = opts.sudo !== undefined ? opts.sudo : (scope === 'system' && !isRoot);
  if (wantSudo) return run('sudo', ['-n', 'systemctl', ...args], opts);
  return run('systemctl', args, opts);
}

// 单元的主进程 pid（只读查询，不需要 sudo）
export function unitMainPid(scope, unit) {
  const r = systemctl(scope, ['show', '-p', 'MainPID', '--value', unit], { timeout: 15000, sudo: false });
  return r.code === 0 ? (Number(r.out) || null) : null;
}

// 读单元里声明的 env（权威真相在单元文件，不靠 deploy.json）
export function unitEnv(scope, unit) {
  const dir = scope === 'system' ? systemUnitDir() : userUnitDir();
  try {
    const txt = fs.readFileSync(path.join(dir, unit), 'utf8');
    const get = (k) => {
      const m = txt.match(new RegExp(`^Environment=${k}=(.*)$`, 'm'));
      return m ? m[1].trim() : null;
    };
    return { home: get('AGENT_LINK_HOME'), hubPort: get('AGENT_LINK_MCP_PORT'), panelPort: get('PANEL_PORT') };
  } catch { return null; }
}

// 单元存在「且与当前 env 一致」时，启停才交给 systemd；
// home/端口对不上（例如测试用临时 home、或换了端口没重装）就按本地进程处理，绝不误转成 systemctl 操作。
export function systemdScopeForEnv() {
  const scope = unitScope();
  if (!scope) return null;
  const hub = unitEnv(scope, UNIT_HUB);
  const panel = unitEnv(scope, UNIT_PANEL);
  if (!hub && !panel) return scope; // 读不到单元内容就按单元走
  const homeOK = [hub, panel].every((e) => !e || !e.home || path.resolve(e.home) === homeDir());
  const hubOK = !hub || !hub.hubPort || Number(hub.hubPort) === hubPort();
  const panelOK = !panel || !panel.panelPort || Number(panel.panelPort) === panelPort();
  return homeOK && hubOK && panelOK ? scope : null;
}

// 自启状态（人看 + 机读都从这里出，deploy.mjs 也用这一份）
export function autostartStatus() {
  if (IS_WIN) {
    const q = run('schtasks', ['/Query', '/TN', TASK_NAME, '/FO', 'LIST', '/V'], { timeout: 15000 });
    const installed = q.code === 0;
    const reg = run('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', RUN_VALUE], { timeout: 10000 });
    const runKey = reg.code === 0;
    const lines = installed ? q.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
    const pick = (re) => { const l = lines.find((x) => re.test(x)); return l || null; };
    return {
      platform: 'win32',
      method: installed ? 'schtasks' : (runKey ? 'run-key' : 'none'),
      installed: installed || runKey,
      task: TASK_NAME,
      taskQuery: installed ? { code: q.code, stateLine: pick(/计划任务状态|Scheduled Task State/i), actionLine: pick(/要运行的任务|Task To Run/i) } : { code: q.code, error: q.err || q.error },
      runKey: { name: RUN_VALUE, present: runKey, query: runKey ? reg.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-1)[0] || null : null },
    };
  }
  const scope = unitScope();
  if (!scope) {
    return { platform: process.platform, method: 'none', installed: false, scope: null, units: [UNIT_HUB, UNIT_PANEL] };
  }
  const en = systemctl(scope, ['is-enabled', UNIT_HUB, UNIT_PANEL], { sudo: false });
  const act = systemctl(scope, ['is-active', UNIT_HUB, UNIT_PANEL], { sudo: false });
  const pairs = (out) => {
    const vals = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    return [UNIT_HUB, UNIT_PANEL].map((u, i) => ({ unit: u, value: vals[i] ?? null }));
  };
  return {
    platform: process.platform,
    method: `systemd-${scope}`,
    installed: true,
    scope,
    enabled: pairs(en.out),
    enabledCode: en.code,
    active: pairs(act.out),
    activeCode: act.code,
    unitDir: scope === 'system' ? systemUnitDir() : userUnitDir(),
    units: [UNIT_HUB, UNIT_PANEL],
  };
}

// ---------------------------------------------------------------- 起停

function spawnService(svc) {
  ensureDirs();
  const lp = logPath(svc.name);
  const fd = fs.openSync(lp, 'a');
  const git = resolveGit({ probe: false });
  let child;
  try {
    child = spawn(nodeBin(), [path.join(REPO_ROOT, svc.script)], {
      cwd: REPO_ROOT,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
      env: {
        ...process.env, AGENT_LINK_HOME: homeDir(), ...svc.env,
        ...(git.available ? { AGENT_LINK_GIT: git.executable } : {}),
      },
    });
  } finally {
    try { fs.closeSync(fd); } catch { /* 已关 */ }
  }
  child.unref();
  return child.pid;
}

async function waitHealthy(svc, timeoutMs = 12000, intervalMs = 250) {
  const started = Date.now();
  let last = { ok: false, status: 0, error: 'not probed' };
  for (;;) {
    last = await httpGet(svc.host, svc.port, svc.healthPath);
    if (last.ok) return { ...last, waitedMs: Date.now() - started };
    if (Date.now() - started >= timeoutMs) return { ...last, timedOut: true, waitedMs: Date.now() - started };
    await sleep(intervalMs);
  }
}

async function waitPortFree(port, host, timeoutMs = 6000) {
  const started = Date.now();
  for (;;) {
    const p = await probePort(port, host);
    if (p.free) return true;
    if (Date.now() - started >= timeoutMs) return false;
    await sleep(200);
  }
}

async function waitExit(pid, timeoutMs) {
  const started = Date.now();
  for (;;) {
    if (!isAlive(pid)) return true;
    if (Date.now() - started >= timeoutMs) return !isAlive(pid);
    await sleep(150);
  }
}

const sameHome = (h, home) => Boolean(h && h.json && h.json.home && path.resolve(h.json.home) === home);

async function ensureOne(svc) {
  const home = homeDir();
  const rec = readPidFile(svc.name);
  if (rec && isAlive(rec.pid)) {
    const h = await httpGet(svc.host, svc.port, svc.healthPath);
    if (h.ok) return { svc, state: 'running', pid: rec.pid, health: h };
    return { svc, state: 'unhealthy', pid: rec.pid, health: h, log: logTail(svc.name) };
  }
  if (rec) removePidFile(svc.name); // 文件残留但进程已死

  const pf = await probePort(svc.port, svc.host);
  if (!pf.free) {
    const h = await httpGet(svc.host, svc.port, svc.healthPath);
    const owner = portOwner(svc.port);
    if (h.ok && sameHome(h, home)) {
      const pid = owner && owner.pid ? owner.pid : null;
      if (pid) {
        writePidFile(svc.name, {
          pid, port: svc.port, home, script: svc.script, execPath: nodeBin(),
          startedAt: new Date().toISOString(), adopted: true, repo: REPO_ROOT,
        });
      }
      return { svc, state: 'adopted', pid, health: h, owner };
    }
    return {
      svc, state: 'conflict', owner, portInUse: svc.port,
      foreignHome: h && h.json && h.json.home ? h.json.home : null,
      health: h,
    };
  }

  const pid = spawnService(svc);
  writePidFile(svc.name, {
    pid, port: svc.port, home, script: svc.script, execPath: nodeBin(),
    startedAt: new Date().toISOString(), repo: REPO_ROOT,
  });
  const h = await waitHealthy(svc);
  if (!h.ok) return { svc, state: 'failed', pid, health: h, log: logTail(svc.name), pidAlive: isAlive(pid) };
  return { svc, state: 'started', pid, health: h };
}

function portHint(svc) {
  if (svc.name === 'hub') return 'AGENT_LINK_MCP_PORT=<其它端口> node service.mjs start';
  if (svc.name === 'client') return 'CLIENT_PORT=<其它端口> node service.mjs start';
  return 'PANEL_PORT=<其它端口> node service.mjs start';
}

// only：可选的服务子集（ensure 用）。缺省＝全部，与既有 start 语义一致。
export const WATCHER_NAMES = ['bridge-watch', 'wb-notify', 'mail-waker', 'resume-watch', 'effect-runner', 'file-events-scan'];

export function parseOnly(raw, { known = null } = {}) {
  const list = String(raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const only = [...new Set(list)];
  const bad = known ? only.filter((n) => !known.includes(n)) : [];
  return { only: only.length ? only : null, bad };
}

export async function startAll({ only = null } = {}) {
  ensureDirs();
  const want = only && only.length ? new Set(only) : null;
  const wants = (name) => !want || want.has(name);
  const scope = IS_WIN ? null : systemdScopeForEnv();
  if (scope) {
    const units = [];
    if (wants('hub')) units.push(UNIT_HUB);
    if (wants('panel')) units.push(UNIT_PANEL);
    const r = units.length ? systemctl(scope, ['start', ...units], { timeout: 60000 }) : null;
    const results = [];
    for (const svc of services()) {
      if (!wants(svc.name)) continue;
      const h = await waitHealthy(svc, 15000);
      const pid = readPidFile(svc.name)?.pid ?? unitMainPid(scope, svc.name === 'hub' ? UNIT_HUB : UNIT_PANEL);
      results.push({ svc, state: h.ok ? 'started' : 'failed', pid, health: h, managedBy: `systemd-${scope}` });
    }
    if (clientEnabled() && wants('client')) {
      results.push({ svc: clientService(), state: 'skipped', note: 'systemd 场景下客户端不单独装单元（AGENT_LINK_CLIENT=1 只用于非 systemd 启动）' });
    }
    const out = { managedBy: `systemd-${scope}`, systemctl: r, results };
    if (wants('resume-watch')) out.resumeWatch = startResumeWatch();
    return out;
  }
  const results = [];
  for (const svc of managedServices()) {
    if (!wants(svc.name)) continue;
    results.push(await ensureOne(svc));
  }
  const out = { managedBy: 'pidfile', results };
  if (wants('bridge-watch')) out.bridgeWatch = startBridgeWatch();
  // 默认关闭。gateway 只能往「活会话」注入（安全），但 gateway 不可达时会 fallback 到 CDP，
  // 而 CDP 注入走的是 WB「新建任务」——新建会话 + 用 WB 默认模型（K3.1 Pro）。
  // 两个代价叠在一起：会话堆积 + 最贵档持续跑。要开就显式 AGENT_LINK_WB_NOTIFY=1。
  if (wants('wb-notify') && String(process.env.AGENT_LINK_WB_NOTIFY || '0') === '1') out.wbNotify = startWbNotify();
  // 自动唤醒默认关闭。原因（2026-12-11 用户实测）：唤醒经 WB CDP 走的是「新建任务」，
  // 也就是每封信都新建一个会话；而新会话用的是 WB 默认模型（K3.1 Pro，最贵一档），
  // 它读到信就会持续跑。信多了就是持续烧钱，且会话堆积。
  // 在 WB 暴露「在已有会话里注入」之前，只入信箱、不自动叫醒；要开就显式 AGENT_LINK_MAIL_WAKER=1。
  if (wants('mail-waker') && String(process.env.AGENT_LINK_MAIL_WAKER || '0') === '1') out.mailWaker = startMailWaker();
  if (wants('resume-watch')) out.resumeWatch = startResumeWatch();
  if (wants('effect-runner')) out.effectRunner = startEffectRunner();
  if (wants('file-events-scan')) out.fileEventsScan = startFileEventsScan();
  return out;
}

// status 的机读紧凑格式：<name>\t<running|stopped|disabled>\t<pid>
export function statusLines(st = {}) {
  const rows = [];
  const push = (name, state, pid) => rows.push([name, state, pid ?? ''].join('\t'));
  for (const r of st.services || st.results || []) push(r.name, r.alive ? 'running' : 'stopped', r.pid);
  for (const [key, name] of [['bridgeWatch', 'bridge-watch'], ['wbNotify', 'wb-notify'], ['mailWaker', 'mail-waker'], ['resumeWatch', 'resume-watch'], ['effectRunner', 'effect-runner'], ['fileEventsScan', 'file-events-scan']]) {
    const d = st[key];
    if (!d) continue;
    push(name, d.enabled === false ? 'disabled' : (d.alive ? 'running' : 'stopped'), d.pid);
  }
  return rows.join('\n');
}

async function identify(pid, svc) {
  const cmd = cmdlineOf(pid);
  const base = path.basename(svc.script);
  if (cmd) {
    const norm = cmd.replace(/\\/g, '/');
    return norm.includes(base)
      ? { ok: true, via: 'cmdline', cmd }
      : { ok: false, via: 'cmdline', cmd, reason: `pid ${pid} 的命令行里没有 ${base}` };
  }
  const h = await httpGet(svc.host, svc.port, svc.healthPath);
  if (h.ok && sameHome(h, homeDir())) return { ok: true, via: 'health' };
  return { ok: false, via: 'none', reason: `读不到 pid ${pid} 的命令行，健康探测也不属于本 home（可能 PID 已被复用）` };
}

async function terminate(pid) {
  try { process.kill(pid, IS_WIN ? undefined : 'SIGTERM'); } catch { /* 已退出 */ }
  if (await waitExit(pid, IS_WIN ? 8000 : 10000)) return 'terminated';
  try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
  if (await waitExit(pid, 4000)) return 'killed';
  return 'failed';
}

// mail-waker 会拉起 Rust 计时器子进程；Windows 上只杀父会留下孤儿，按进程树收。
async function terminateTree(pid) {
  if (!IS_WIN) return terminate(pid);
  run('taskkill', ['/PID', String(pid), '/T', '/F']);
  if (await waitExit(pid, 8000)) return 'terminated';
  return terminate(pid);
}

// adopt=false：只处理自己管的东西（run/*.pid），绝不按端口去认领别人的进程。
// 卸载走 adopt=false；service stop 走 adopt=true（含「无 PID 文件但端口上是同一个脚本」的回收）。
async function stopOne(svc, adopt = true) {
  const rec = readPidFile(svc.name);
  let pid = rec && isAlive(rec.pid) ? rec.pid : null;
  if (!pid && rec) removePidFile(svc.name); // 残留

  if (!pid) {
    const pf = await probePort(svc.port, svc.host);
    if (pf.free) return { svc, state: 'stopped', note: '未在跑（无 PID 文件，端口空闲）' };
    const owner = portOwner(svc.port);
    if (!adopt) return { svc, state: 'unmanaged', owner, note: `端口 ${svc.port} 上的进程不是本工具拉起的（没有 PID 文件），卸载不动它` };
    if (!owner || !owner.pid) return { svc, state: 'foreign', owner, note: `端口 ${svc.port} 被占，但认不出归属进程` };
    pid = owner.pid;
  }

  const ident = await identify(pid, svc);
  if (!ident.ok) {
    return { svc, state: 'refused', pid, reason: ident.reason, cmd: ident.cmd || null };
  }

  const how = await terminate(pid);
  if (how === 'failed') return { svc, state: 'failed', pid, reason: `进程 ${pid} 终止失败（可能有权限或已被保护）` };
  removePidFile(svc.name);
  const freed = await waitPortFree(svc.port, svc.host);
  return {
    svc, state: 'stopped', pid, how,
    note: freed ? null : `进程已停，但端口 ${svc.port} 仍被占（可能是别的进程）`,
  };
}

export async function stopAll({ adopt = true } = {}) {
  const scope = IS_WIN ? null : systemdScopeForEnv();
  if (scope) {
    const r = systemctl(scope, ['stop', UNIT_HUB, UNIT_PANEL], { timeout: 60000 });
    const results = [];
    for (const svc of services()) {
      const free = await waitPortFree(svc.port, svc.host, 8000);
      results.push({ svc, state: free ? 'stopped' : 'failed', managedBy: `systemd-${scope}`, note: free ? null : `端口 ${svc.port} 仍被占` });
    }
    return { managedBy: `systemd-${scope}`, systemctl: r, results, resumeWatch: await stopResumeWatch() };
  }
  const results = [];
  for (const svc of managedServices()) results.push(await stopOne(svc, adopt));
  // 客户端被硬杀时 ssh 子进程会留下：按 client-state.json 里登记的 pid+本地转发端口核命令行，只收拾自己那份
  const tunnels = clientTunnelPids().map((t) => {
    try { process.kill(t.pid); return { ...t, stopped: true }; } catch { return { ...t, stopped: false }; }
  });
  const bridgeWatch = await stopBridgeWatch();
  const wbNotify = await stopWbNotify();
  const mailWaker = await stopMailWaker();
  const fileEventsScan = await stopFileEventsScan();
  return { managedBy: 'pidfile', results, tunnels, bridgeWatch, wbNotify, mailWaker, fileEventsScan, resumeWatch: await stopResumeWatch(), effectRunner: await stopEffectRunner() };
}

// 读客户端的隧道台账（client-state.json），只认「ssh + 同一本地转发端口」的进程。
export function clientTunnelPids() {
  const p = path.join(homeDir(), 'client-state.json');
  let st;
  try { st = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return []; }
  const out = [];
  for (const [name, t] of Object.entries((st && st.tunnels) || {})) {
    const pid = Number(t && t.pid);
    const lp = Number(t && t.localPanelPort);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(lp) || lp <= 0) continue;
    if (!isAlive(pid)) continue;
    const cmd = cmdlineOf(pid);
    if (!cmd) continue;
    const norm = cmd.replace(/\\/g, '/');
    if (!/ssh/i.test(norm)) continue;
    if (!norm.includes(`-L`) || !norm.includes(`127.0.0.1:${lp}:`)) continue;
    out.push({ name, pid, localPanelPort: lp, cmd: norm.slice(0, 200) });
  }
  return out;
}

export async function restartOne(name, { adopt = true } = {}) {
  if (name !== 'client' && name !== 'panel') throw new Error('restartOne 只允许 client 或 panel');
  ensureDirs();
  const svc = managedServices().find((s) => s.name === name);
  if (!svc) throw new Error(`服务未启用: ${name}`);
  const stop = await stopOne(svc, adopt);
  if (stop.state !== 'stopped') return { ok: false, service: name, stop, tunnels: [], start: null };
  const tunnels = name === 'client' ? clientTunnelPids().map((t) => {
    try { process.kill(t.pid); return { ...t, stopped: true }; }
    catch { return { ...t, stopped: false }; }
  }) : [];
  const start = await ensureOne(svc);
  return { ok: ['started', 'running', 'adopted'].includes(start.state), service: name, stop, tunnels, start };
}

// ---------------------------------------------------------------- 补桥守护（bridge-watch）

// Qoder 自动更新会换版本目录、整目录替换掉 local.session-bridge 插件，桥端口随之掉线。
// bridge-watch.mjs 用 fs.watch 事件驱动自动补桥（不轮询）。它没有端口、不做 HTTP 健康探测，
// 所以不进 managedServices()（否则 deploy 的端口健康循环会把它误判成 FAIL），由这里单独按 pidfile 管。
export function bridgeWatchEnabled() {
  if (process.env.AGENT_LINK_BRIDGE_WATCH === '0') return false;
  if (process.env.AGENT_LINK_BRIDGE_WATCH === '1') return true;
  return IS_WIN;   // 桥插件是 Windows Qoder  desktop 的事；Linux 侧默认不起
}

function bridgeWatchScript() { return path.join(REPO_ROOT, 'delivery', 'bridge-watch.mjs'); }

export function startBridgeWatch() {
  if (!bridgeWatchEnabled()) return { state: 'disabled', note: 'AGENT_LINK_BRIDGE_WATCH=0 或非 Windows' };
  const rec = readPidFile('bridge-watch');
  if (rec && isAlive(rec.pid)) return { state: 'running', pid: rec.pid };
  if (rec) removePidFile('bridge-watch');
  ensureDirs();
  const lp = logPath('bridge-watch');
  const fd = fs.openSync(lp, 'a');
  let child;
  try {
    child = spawn(nodeBin(), [bridgeWatchScript()], {
      cwd: REPO_ROOT, detached: true, windowsHide: true,
      stdio: ['ignore', fd, fd],
      env: { ...process.env, AGENT_LINK_HOME: homeDir() },
    });
  } finally { try { fs.closeSync(fd); } catch { /* 已关 */ } }
  child.unref();
  // pidfile 由守护自己写（含单实例闸）；这里只回报拉起的 pid。
  return { state: 'started', pid: child.pid };
}

export async function stopBridgeWatch() {
  if (!bridgeWatchEnabled()) return { state: 'disabled' };
  const rec = readPidFile('bridge-watch');
  if (!rec || !isAlive(rec.pid)) {
    if (rec) removePidFile('bridge-watch');
    return { state: 'stopped', note: '未在跑' };
  }
  // 核对命令行确属本守护，避免 PID 复用误杀。
  const cmd = cmdlineOf(rec.pid);
  if (cmd && !/bridge-watch\.mjs/i.test(cmd.replace(/\\/g, '/'))) {
    return { state: 'refused', pid: rec.pid, reason: `pid ${rec.pid} 命令行不是 bridge-watch.mjs（可能 PID 已被复用）` };
  }
  const how = await terminate(rec.pid);
  removePidFile('bridge-watch');
  return { state: how === 'failed' ? 'failed' : 'stopped', pid: rec.pid, how };
}

// ---------------------------------------------------------------- WorkBuddy 信箱提醒（wb-notify）

// WorkBuddy 更新/重启后不会自己读信箱，用户得手动跟它说「去读」。wb-notify.mjs 用 fs.watch 事件驱动：
// 信箱有新消息或会话活动一变，且有「真正未读」且网关可达，就往它的活会话注入 [COORD] 提醒。无端口、不做 HTTP 健康探测，
// 所以也不进 managedServices()，由这里单独按 pidfile 管（与 bridge-watch 同形）。
export function wbNotifyEnabled() {
  // 2026-12-16 修正：startAll 的启动门是「显式 AGENT_LINK_WB_NOTIFY=1」（默认关：防新建会话烧默认贵模型）。
  // 旧口径返回 IS_WIN=true 会让 status 误报 stopped（不是 disabled）→ doctor 报警 + ensure 每天空试 5 次。
  return IS_WIN && String(process.env.AGENT_LINK_WB_NOTIFY || '') === '1';
}

function wbNotifyScript() { return path.join(REPO_ROOT, 'delivery', 'wb-notify.mjs'); }

export function startWbNotify() {
  if (!wbNotifyEnabled()) return { state: 'disabled', note: 'AGENT_LINK_WB_NOTIFY=0 或非 Windows' };
  const rec = readPidFile('wb-notify');
  if (rec && isAlive(rec.pid)) return { state: 'running', pid: rec.pid };
  if (rec) removePidFile('wb-notify');
  ensureDirs();
  const lp = logPath('wb-notify');
  const fd = fs.openSync(lp, 'a');
  let child;
  try {
    child = spawn(nodeBin(), [wbNotifyScript()], {
      cwd: REPO_ROOT, detached: true, windowsHide: true,
      stdio: ['ignore', fd, fd],
      env: { ...process.env, AGENT_LINK_HOME: homeDir() },
    });
  } finally { try { fs.closeSync(fd); } catch { /* 已关 */ } }
  child.unref();
  return { state: 'started', pid: child.pid };
}

export async function stopWbNotify() {
  if (!wbNotifyEnabled()) return { state: 'disabled' };
  const rec = readPidFile('wb-notify');
  if (!rec || !isAlive(rec.pid)) {
    if (rec) removePidFile('wb-notify');
    return { state: 'stopped', note: '未在跑' };
  }
  const cmd = cmdlineOf(rec.pid);
  if (cmd && !/wb-notify\.mjs/i.test(cmd.replace(/\\/g, '/'))) {
    return { state: 'refused', pid: rec.pid, reason: `pid ${rec.pid} 命令行不是 wb-notify.mjs（可能 PID 已被复用）` };
  }
  const how = await terminate(rec.pid);
  removePidFile('wb-notify');
  return { state: how === 'failed' ? 'failed' : 'stopped', pid: rec.pid, how };
}

// ---------------------------------------------------------------- 项目文件变更采集（file-events-scan）

// file-events-scan.mjs 按树内项目 gitPath 扫描，把变更写进 file-events 账本（零 token、只读 stat）。
// 与 wb-notify 同形：按 pidfile 管，默认 Windows/Linux 都开。
export function fileEventsScanEnabled() {
  // 2026-12-15 用户要求：更新本身要自动进管理 → 默认开（AGENT_LINK_FILE_EVENTS_SCAN=0 显式关）。
  // 此前默认关的顾虑（无归属垃圾）已处理：roots 改从声明清单取、扫描范围∩授权根、
  // agentRef 不再冒名 workbuddy、失败不推进快照；事件仍是 observed 文件事实（taskId 空，不冒充证据）。
  return process.env.AGENT_LINK_FILE_EVENTS_SCAN !== '0';
}

function fileEventsScanScript() { return path.join(REPO_ROOT, 'tree', 'file-events-scan.mjs'); }

export function startFileEventsScan() {
  if (!fileEventsScanEnabled()) return { state: 'disabled', note: 'AGENT_LINK_FILE_EVENTS_SCAN=0' };
  const rec = readPidFile('file-events-scan');
  if (rec && isAlive(rec.pid)) return { state: 'running', pid: rec.pid };
  if (rec) removePidFile('file-events-scan');
  ensureDirs();
  const lp = logPath('file-events-scan');
  const fd = fs.openSync(lp, 'a');
  let child;
  try {
    child = spawn(nodeBin(), [fileEventsScanScript()], {
      cwd: REPO_ROOT, detached: true, windowsHide: true,
      stdio: ['ignore', fd, fd],
      env: { ...process.env, AGENT_LINK_HOME: homeDir() },
    });
  } finally { try { fs.closeSync(fd); } catch { /* 已关 */ } }
  child.unref();
  return { state: 'started', pid: child.pid };
}

export async function stopFileEventsScan() {
  if (!fileEventsScanEnabled()) return { state: 'disabled' };
  const rec = readPidFile('file-events-scan');
  if (!rec || !isAlive(rec.pid)) {
    if (rec) removePidFile('file-events-scan');
    return { state: 'stopped', note: '未在跑' };
  }
  const cmd = cmdlineOf(rec.pid);
  if (cmd && !/file-events-scan\.mjs/i.test(cmd.replace(/\\/g, '/'))) {
    return { state: 'refused', pid: rec.pid, reason: `pid ${rec.pid} 命令行不是 file-events-scan.mjs（可能 PID 已被复用）` };
  }
  const how = await terminate(rec.pid);
  removePidFile('file-events-scan');
  return { state: how === 'failed' ? 'failed' : 'stopped', pid: rec.pid, how };
}

// ---------------------------------------------------------------- 通用信箱→桥唤醒（mail-waker）
// 任何实例有新邮件到达，就用它的桥（/inject，queue 模式不打断）把目标会话叫醒；正文留信箱。
// 只敲有桥口的实例；room-only（workbuddy）由 wb-notify 负责。无端口、按 pidfile 管。
export function mailWakerEnabled() {
  // 2026-12-16 修正：与 startAll 的启动门一致——显式 AGENT_LINK_MAIL_WAKER=1 才 enabled（默认关）。
  return IS_WIN && String(process.env.AGENT_LINK_MAIL_WAKER || '') === '1';
}

function mailWakerScript() { return path.join(REPO_ROOT, 'delivery', 'mail-waker.mjs'); }

export function startMailWaker() {
  if (!mailWakerEnabled()) return { state: 'disabled', note: 'AGENT_LINK_MAIL_WAKER=0 或非 Windows' };
  const rec = readPidFile('mail-waker');
  if (rec && isAlive(rec.pid)) return { state: 'running', pid: rec.pid };
  if (rec) removePidFile('mail-waker');
  ensureDirs();
  const lp = logPath('mail-waker');
  const fd = fs.openSync(lp, 'a');
  let child;
  try {
    child = spawn(nodeBin(), [mailWakerScript()], {
      cwd: REPO_ROOT, detached: true, windowsHide: true,
      stdio: ['ignore', fd, fd],
      env: { ...process.env, AGENT_LINK_HOME: homeDir(), AGENT_LINK_SELF: process.env.AGENT_LINK_SELF || 'waker' },
    });
  } finally { try { fs.closeSync(fd); } catch { /* 已关 */ } }
  child.unref();
  return { state: 'started', pid: child.pid };
}

export async function stopMailWaker() {
  if (!mailWakerEnabled()) return { state: 'disabled' };
  const rec = readPidFile('mail-waker');
  if (!rec || !isAlive(rec.pid)) { if (rec) removePidFile('mail-waker'); return { state: 'stopped', note: '未在跑' }; }
  const cmd = cmdlineOf(rec.pid);
  if (cmd && !/mail-waker\.mjs/i.test(cmd.replace(/\\/g, '/'))) {
    return { state: 'refused', pid: rec.pid, reason: `pid ${rec.pid} 命令行不是 mail-waker.mjs（可能 PID 已被复用）` };
  }
  const how = await terminateTree(rec.pid);
  removePidFile('mail-waker');
  return { state: how === 'failed' ? 'failed' : 'stopped', pid: rec.pid, how };
}

// ---------------------------------------------------------------- 重启续跑守护（resume-watch）
// 只有 armed/running 的 resume-plan 才动作；事件驱动（计划文件/ack/桥 loaded），无空转轮询。
export function resumeWatchEnabled() {
  return process.env.AGENT_LINK_RESUME_WATCH !== '0';
}

function resumeWatchScript() { return path.join(REPO_ROOT, 'ops', 'resume-watch.mjs'); }

export function startResumeWatch() {
  if (!resumeWatchEnabled()) return { state: 'disabled', note: 'AGENT_LINK_RESUME_WATCH=0' };
  const rec = readPidFile('resume-watch');
  if (rec && isAlive(rec.pid)) return { state: 'running', pid: rec.pid };
  if (rec) removePidFile('resume-watch');
  ensureDirs();
  const lp = logPath('resume-watch');
  const fd = fs.openSync(lp, 'a');
  let child;
  try {
    child = spawn(nodeBin(), [resumeWatchScript()], {
      cwd: REPO_ROOT, detached: true, windowsHide: true,
      stdio: ['ignore', fd, fd],
      env: { ...process.env, AGENT_LINK_HOME: homeDir() },
    });
  } finally { try { fs.closeSync(fd); } catch { /* 已关 */ } }
  child.unref();
  return { state: 'started', pid: child.pid };
}

export async function stopResumeWatch() {
  if (!resumeWatchEnabled()) return { state: 'disabled' };
  const rec = readPidFile('resume-watch');
  if (!rec || !isAlive(rec.pid)) { if (rec) removePidFile('resume-watch'); return { state: 'stopped', note: '未在跑' }; }
  const cmd = cmdlineOf(rec.pid);
  if (cmd && !/resume-watch\.mjs/i.test(cmd.replace(/\\/g, '/'))) {
    return { state: 'refused', pid: rec.pid, reason: `pid ${rec.pid} 命令行不是 resume-watch.mjs（可能 PID 已被复用）` };
  }
  const how = await terminate(rec.pid);
  removePidFile('resume-watch');
  return { state: how === 'failed' ? 'failed' : 'stopped', pid: rec.pid, how };
}

// ---------------------------------------------------------------- 批准后效果执行器（effect-runner）
// append-only 队列 + 单实例；只执行白名单动词，deploy/未知动词留在人工。
export function effectRunnerEnabled() {
  return process.env.AGENT_LINK_EFFECT_RUNNER !== '0';
}

function effectRunnerScript() { return path.join(REPO_ROOT, 'ops', 'effect-runner.mjs'); }

export function startEffectRunner() {
  if (!effectRunnerEnabled()) return { state: 'disabled', note: 'AGENT_LINK_EFFECT_RUNNER=0' };
  const rec = readPidFile('effect-runner');
  if (rec && isAlive(rec.pid)) return { state: 'running', pid: rec.pid };
  if (rec) removePidFile('effect-runner');
  ensureDirs();
  const lp = logPath('effect-runner');
  const fd = fs.openSync(lp, 'a');
  let child;
  try {
    child = spawn(nodeBin(), [effectRunnerScript()], {
      cwd: REPO_ROOT, detached: true, windowsHide: true,
      stdio: ['ignore', fd, fd],
      env: { ...process.env, AGENT_LINK_HOME: homeDir() },
    });
  } finally { try { fs.closeSync(fd); } catch { /* 已关 */ } }
  child.unref();
  return { state: 'started', pid: child.pid };
}

export async function stopEffectRunner() {
  if (!effectRunnerEnabled()) return { state: 'disabled' };
  const rec = readPidFile('effect-runner');
  if (!rec || !isAlive(rec.pid)) { if (rec) removePidFile('effect-runner'); return { state: 'stopped', note: '未在跑' }; }
  const cmd = cmdlineOf(rec.pid);
  if (cmd && !/effect-runner\.mjs/i.test(cmd.replace(/\\/g, '/'))) {
    return { state: 'refused', pid: rec.pid, reason: `pid ${rec.pid} 命令行不是 effect-runner.mjs（可能 PID 已被复用）` };
  }
  const how = await terminate(rec.pid);
  removePidFile('effect-runner');
  return { state: how === 'failed' ? 'failed' : 'stopped', pid: rec.pid, how };
}

// ---------------------------------------------------------------- 状态

function dirStats(home) {
  const out = { home, registry: null, mailboxFiles: 0, projectFiles: 0 };
  try {
    const st = fs.statSync(path.join(home, 'registry.json'));
    out.registry = { bytes: st.size, mtime: st.mtime.toISOString() };
  } catch { /* 没有就是没有 */ }
  try {
    out.mailboxFiles = fs.readdirSync(path.join(home, 'mailbox')).filter((f) => f.endsWith('.jsonl')).length;
  } catch { /* 同上 */ }
  try {
    out.projectFiles = fs.readdirSync(path.join(home, 'projects')).filter((f) => f.endsWith('.json')).length;
  } catch { /* 同上 */ }
  return out;
}

export async function statusAll() {
  const home = homeDir();
  const scope = IS_WIN ? null : systemdScopeForEnv();
  const auto = autostartStatus();
  const results = [];
  for (const svc of managedServices()) {
    const rec = readPidFile(svc.name);
    const pidAlive = rec ? isAlive(rec.pid) : false;
    const h = await httpGet(svc.host, svc.port, svc.healthPath);
    const lt = logTail(svc.name);
    let owner = null;
    let pid = pidAlive ? rec.pid : null;
    if (h.ok && !pid) {
      if (scope) pid = unitMainPid(scope, svc.name === 'hub' ? UNIT_HUB : UNIT_PANEL);
      if (!pid) {
        owner = portOwner(svc.port);   // 没有 PID 文件时，从端口归属补一个 pid
        pid = owner && owner.pid ? owner.pid : null;
      }
    }
    if (!h.ok) {
      const pf = await probePort(svc.port, svc.host);
      if (!pf.free) owner = portOwner(svc.port);
    }
    // 端口上如果是 ssh 转发，答案来自远端机器，不能用本机 home 去判它
    const viaTunnel = Boolean(owner && /^ssh/i.test(String(owner.cmd || '')));
    const reportedHome = h.json && h.json.home ? path.resolve(String(h.json.home)) : null;
    results.push({
      name: svc.name,
      script: svc.script,
      url: svc.url,
      host: svc.host,
      port: svc.port,
      healthPath: svc.healthPath,
      pid,
      pidSource: pidAlive ? 'pidfile' : (scope && pid ? 'systemd' : (owner && owner.pid ? 'port' : null)),
      viaTunnel,
      reportedHome,
      homeMatch: reportedHome ? reportedHome === home : null,
      pidFile: fs.existsSync(pidPath(svc.name)) ? pidPath(svc.name) : null,
      stalePidFile: Boolean(rec && !pidAlive),
      alive: h.ok,
      http: h.ok ? h.status : (h.status || 0),
      health: h.json || null,
      error: h.ok ? null : (h.error || `HTTP ${h.status}`),
      portOwner: owner,
      log: lt,
      managedBy: scope ? `systemd-${scope}` : 'pidfile',
    });
  }
  // 只有「本机进程却报了别的 home」才算错；SSH 隧道过来的远端服务单独标注
  const homeMismatch = results.some((r) => r.homeMatch === false && !r.viaTunnel);
  const bwRec = readPidFile('bridge-watch');
  const bwAlive = bwRec ? isAlive(bwRec.pid) : false;
  const bridgeWatch = {
    enabled: bridgeWatchEnabled(),
    pid: bwAlive ? bwRec.pid : null,
    alive: bwAlive,
    stalePidFile: Boolean(bwRec && !bwAlive),
    log: logTail('bridge-watch'),
  };
  const wnRec = readPidFile('wb-notify');
  const wnAlive = wnRec ? isAlive(wnRec.pid) : false;
  const wbNotify = {
    enabled: wbNotifyEnabled(),
    pid: wnAlive ? wnRec.pid : null,
    alive: wnAlive,
    stalePidFile: Boolean(wnRec && !wnAlive),
    log: logTail('wb-notify'),
  };
  const mwkRec = readPidFile('mail-waker');
  const mwkAlive = mwkRec ? isAlive(mwkRec.pid) : false;
  const mailWaker = {
    enabled: mailWakerEnabled(),
    pid: mwkAlive ? mwkRec.pid : null,
    alive: mwkAlive,
    stalePidFile: Boolean(mwkRec && !mwkAlive),
    log: logTail('mail-waker'),
  };
  const rsRec = readPidFile('resume-watch');
  const rsAlive = rsRec ? isAlive(rsRec.pid) : false;
  const resumeWatch = {
    enabled: resumeWatchEnabled(),
    pid: rsAlive ? rsRec.pid : null,
    alive: rsAlive,
    stalePidFile: Boolean(rsRec && !rsAlive),
    log: logTail('resume-watch'),
  };
  const efRec = readPidFile('effect-runner');
  const efAlive = efRec ? isAlive(efRec.pid) : false;
  const effectRunner = {
    enabled: effectRunnerEnabled(),
    pid: efAlive ? efRec.pid : null,
    alive: efAlive,
    stalePidFile: Boolean(efRec && !efAlive),
    log: logTail('effect-runner'),
  };
  const fesRec = readPidFile('file-events-scan');
  const fesAlive = fesRec ? isAlive(fesRec.pid) : false;
  const fileEventsScan = {
    enabled: fileEventsScanEnabled(),
    pid: fesAlive ? fesRec.pid : null,
    alive: fesAlive,
    stalePidFile: Boolean(fesRec && !fesAlive),
    log: logTail('file-events-scan'),
  };
  const resume = planSummary(readPlan(home), Date.now(), home);
  // 事件源只做轻量概览（pidfile + 文件存在），完整诊断走 /api/sources 或 tools/source-status.mjs。
  let sources = null;
  try { sources = sourceSummary({ home }); } catch (e) { sources = { ok: false, error: String((e && e.message) || e).slice(0, 160) }; }
  // 桥是“运行时端口 + 盘上插件”两层事实，单独一块报；拿不到真源时降级成 error，不影响服务状态。
  let bridges = null;
  try { bridges = await bridgeStatusAll({ home }); }
  catch (e) { bridges = { error: String((e && e.message) || e).slice(0, 200), targets: [] }; }
  return {
    ok: results.every((r) => r.alive),
    platform: `${process.platform}/${process.arch}`,
    node: { bin: nodeBin(), version: process.version },
    repo: REPO_ROOT,
    home,
    data: dirStats(home),
    managedBy: scope ? `systemd-${scope}` : 'pidfile',
    hubHost: hubHost(),
    services: results,
    bridges,
    bridgeWatch,
    wbNotify,
    mailWaker,
    resumeWatch,
    effectRunner,
    // 2026-12-15 修：statusAll 漏了 fileEventsScan → status --tsv 看不到 → ensure 永不补它（掉线不自愈）。
    fileEventsScan,
    resume,
    sources,
    autostart: auto,
    homeMismatch,
    checkedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------- 输出

function label(rev) {
  switch (rev.state) {
    case 'started': return 'STARTED';
    case 'running': return 'ALREADY-RUNNING';
    case 'adopted': return 'ALREADY-RUNNING(adopted)';
    case 'stopped': return 'STOPPED';
    case 'unhealthy': return 'UNHEALTHY';
    case 'conflict': return 'PORT-CONFLICT';
    case 'refused': return 'REFUSED';
    case 'foreign': return 'FOREIGN-OWNER';
    default: return String(rev.state || 'UNKNOWN').toUpperCase();
  }
}

function printStart(res) {
  const lines = [];
  lines.push(`agent-link service start  (${process.platform}/${process.arch}, node ${process.version})`);
  lines.push(`  home   ${homeDir()}`);
  lines.push(`  repo   ${REPO_ROOT}`);
  lines.push(`  mode   ${res.managedBy}`);
  let bad = false;
  for (const r of res.results) {
    const s = r.svc;
    if (r.state === 'started' || r.state === 'running' || r.state === 'adopted') {
      lines.push(`  ${s.name.padEnd(9)}  ${label(r)}  pid ${r.pid ?? '?'}  ${s.host}:${s.port}${s.healthPath}  HTTP ${r.health.status}  ${s.url}`);
    } else if (r.state === 'unhealthy') {
      bad = true;
      lines.push(`  ${s.name.padEnd(9)}  ${label(r)}  pid ${r.pid} 端口 ${s.port} 有进程但健康探测失败（HTTP ${r.health && r.health.status}）`);
      if (r.log && r.log.lastError) lines.push(`         日志最近错误: ${r.log.lastError}`);
      lines.push(`         看日志: ${logPath(s.name)}`);
    } else if (r.state === 'conflict') {
      bad = true;
      const o = r.owner;
      const who = o && o.pid ? `pid ${o.pid}${o.cmd ? ` (${o.cmd})` : ''}` : '未知进程';
      lines.push(`  ${s.name.padEnd(9)}  ${label(r)}  端口 ${r.portInUse} 已被 ${who} 占用`);
      if (r.foreignHome) lines.push(`         占用者的数据目录是 ${r.foreignHome}，与本次 ${homeDir()} 不一致（面板会看不到真数据）`);
      lines.push(`         若为 Workbuddy 等无关进程，请换端口：${portHint(s)}`);
      lines.push(`         若是本服务遗留进程，先 node service.mjs stop`);
    } else if (r.state === 'skipped') {
      lines.push(`  ${s.name.padEnd(9)}  SKIPPED  ${r.note || ''}`);
    } else {
      bad = true;
      lines.push(`  ${s.name.padEnd(9)}  ${label(r)}  pid ${r.pid ?? '?'} 端口 ${s.port} 未就绪（${(r.health && (r.health.error || r.health.status)) || '未知'}）`);
      if (r.pidAlive === false) lines.push('         进程已退出');
      if (r.log) {
        lines.push(`         日志: ${r.log.path}`);
        for (const l of r.log.lines.slice(-5)) lines.push(`           | ${l}`);
      }
    }
  }
  if (res.bridgeWatch) {
    const bw = res.bridgeWatch;
    if (bw.state === 'disabled') lines.push(`  bridge-watch  SKIPPED  ${bw.note || ''}`);
    else if (bw.state === 'running') lines.push(`  bridge-watch  ALREADY-RUNNING  pid ${bw.pid}  事件驱动自动补桥`);
    else lines.push(`  bridge-watch  STARTED  pid ${bw.pid}  事件驱动自动补桥（fs.watch recursive，无轮询；新版本目录一出现就抢跑预置，catalog 就绪自动 --apply）`);
  }
  if (res.wbNotify) {
    const wn = res.wbNotify;
    if (wn.state === 'disabled') lines.push(`  wb-notify   SKIPPED  ${wn.note || ''}`);
    else if (wn.state === 'running') lines.push(`  wb-notify   ALREADY-RUNNING  pid ${wn.pid}  WorkBuddy 信箱自动提醒`);
    else lines.push(`  wb-notify   STARTED  pid ${wn.pid}  WorkBuddy 信箱自动提醒（fs.watch，无轮询；有未读且会话可达即注入 [COORD]）`);
  }
  if (res.mailWaker) {
    const mw = res.mailWaker;
    if (mw.state === 'disabled') lines.push(`  mail-waker  SKIPPED  ${mw.note || ''}`);
    else if (mw.state === 'running') lines.push(`  mail-waker  ALREADY-RUNNING  pid ${mw.pid}  信箱→桥自动唤醒`);
    else lines.push(`  mail-waker  STARTED  pid ${mw.pid}  信箱→桥自动唤醒（fs.watch + Rust 元数据计时器兜底；无模型轮询）`);
  }
  if (res.resumeWatch) {
    const rw = res.resumeWatch;
    if (rw.state === 'disabled') lines.push(`  resume-watch SKIPPED  ${rw.note || ''}`);
    else if (rw.state === 'running') lines.push(`  resume-watch ALREADY-RUNNING  pid ${rw.pid}  重启续跑计划守护`);
    else lines.push(`  resume-watch STARTED  pid ${rw.pid}  重启续跑计划守护（步骤图推进；只有 armed/running plan 才动作）`);
  }
  if (res.effectRunner) {
    const ef = res.effectRunner;
    if (ef.state === 'disabled') lines.push(`  effect-runner SKIPPED  ${ef.note || ''}`);
    else if (ef.state === 'running') lines.push(`  effect-runner ALREADY-RUNNING  pid ${ef.pid}  已批准动作自动执行`);
    else lines.push(`  effect-runner STARTED  pid ${ef.pid}  已批准动作自动执行（fs.watch + 到期 timer；白名单动词，deploy 不自动）`);
  }
  if (res.homeMismatch) {
    bad = true;
    lines.push('  ERROR hub 与 panel 的 AGENT_LINK_HOME 不一致：面板看不到 hub 的真数据，请先停掉再统一 home 启动');
  }
  if (bad) lines.push('  结果: 有服务没起来（见上），退出码 1');
  process.stdout.write(lines.join('\n') + '\n');
  return bad ? 1 : 0;
}

function printStop(res) {
  const lines = [`agent-link service stop  (mode ${res.managedBy})`];
  let bad = false;
  for (const r of res.results) {
    const s = r.svc;
    if (r.state === 'stopped') lines.push(`  ${s.name.padEnd(9)}  STOPPED${r.pid ? `  pid ${r.pid} (${r.how || 'gone'})` : ''}${r.note ? `  - ${r.note}` : ''}`);
    else if (r.state === 'unmanaged') {
      lines.push(`  ${s.name.padEnd(9)}  UNMANAGED  端口 ${s.port} 上的进程不是本工具拉起的（无 PID 文件），未处理`);
    } else if (r.state === 'foreign') {
      const o = r.owner;
      lines.push(`  ${s.name.padEnd(9)}  PORT ${s.port} 被 ${o && o.pid ? `pid ${o.pid}${o.cmd ? ` (${o.cmd})` : ''}` : '未知进程'} 占用，但不是本次管理的服务，未处理${r.note ? `（${r.note}）` : ''}`);
    } else if (r.state === 'refused') {
      bad = true;
      lines.push(`  ${s.name.padEnd(9)}  REFUSED  pid ${r.pid}: ${r.reason}`);
      lines.push(`         若是残留 PID 文件，删掉 ${pidPath(s.name)} 后重试`);
    } else {
      bad = true;
      lines.push(`  ${s.name.padEnd(9)}  ${label(r)}  ${r.reason || r.note || ''}`);
    }
  }
  for (const t of res.tunnels || []) {
    lines.push(`  tunnel    ${t.name}  pid ${t.pid}  ${t.stopped ? 'STOPPED' : '未停（进程可能已被保护）'}`);
  }
  process.stdout.write(lines.join('\n') + '\n');
  return bad ? 1 : 0;
}

function printStatus(st) {
  const L = [];
  const yn = (b) => (b ? 'yes' : 'no');
  L.push(`agent-link service status  (${st.platform}, node ${st.node.version})`);
  L.push(`  home       ${st.home}`);
  L.push(`  repo       ${st.repo}`);
  L.push(`  node       ${st.node.bin}`);
  L.push(`  managed    ${st.managedBy}${st.managedBy === 'pidfile' ? ' (service.mjs 直接拉起)' : ' (systemctl 接管)'}`);
  for (const s of st.services) {
    if (s.alive) {
      const h = s.health || {};
      const extra = s.name === 'hub'
        ? `server ${(h.server && `${h.server.name}@${h.server.version}`) || '?'}  sessions ${h.sessions ?? '?'}  endpoint ${h.endpoint ?? '?'}`
        : s.name === 'client'
          ? `instances ${h.instanceCount ?? '?'}  current ${h.current ?? '?'}  endpoint ${s.url}open`
          : `peers ${h.peerCount ?? '?'}  projects ${h.projectCount ?? '?'}  tasks ${h.taskCount ?? '?'}  messages ${h.messageCount ?? '?'}`;
      const tunnelNote = s.viaTunnel ? '  [SSH 隧道→远端]' : (s.homeMatch === false ? '  [home 与本机不一致]' : '');
      L.push(`  ${s.name.padEnd(9)} RUNNING  pid ${s.pid ?? '(untracked)'}  ${s.host}:${s.port}  GET ${s.healthPath} ${s.http}  ${extra}  home ${h.home ?? '(未上报)'}${tunnelNote}`);
    } else {
      const o = s.portOwner ? `  端口占用者: pid ${s.portOwner.pid}${s.portOwner.cmd ? ` (${s.portOwner.cmd})` : ''}` : '';
      L.push(`  ${s.name.padEnd(9)} DOWN     ${s.host}:${s.port}  ${s.error || 'no response'}${o}`);
      if (s.stalePidFile) L.push('           注意: run/ 里有 PID 文件但进程已死（残留，start 会自动清）');
    }
  }
  const d = st.data;
  L.push(`  data       ${d.home}  registry.json ${d.registry ? `${d.registry.bytes} B` : 'missing'}  mailbox ${d.mailboxFiles} 文件  projects ${d.projectFiles} 文件`);
  const br = st.bridges;
  if (br) {
    if (br.error) L.push(`  bridges    UNKNOWN  ${br.error}`);
    else {
      L.push(`  bridges    autoRestart=${br.armed ? 'armed' : 'off'}  idleWindow=${Math.round((br.idleMs || 0) / 60000)}min  snapshot ${path.join(st.home, 'run', 'bridge-status.json')}`);
      for (const t of br.targets || []) {
        const state = t.portOpen ? 'LOADED' : String(t.state || 'DOWN').toUpperCase();
        L.push(`             ${String(t.name).padEnd(9)} ${String(t.port).padEnd(6)} ${state.padEnd(22)} ${t.reason || ''}`);
        if (!t.portOpen) {
          L.push(`             插件 latest=${t.plugin.latestVersion || '-'} ${t.plugin.latestVerdict} ${t.plugin.matched}  running=${t.runningVersion || '(未启动)'}  活跃度=${t.activity && t.activity.idle ? 'idle' : 'ACTIVE'}${t.selfHeal ? `  安全闸=${t.selfHeal.safeNow ? '可重启' : `不可（${t.selfHeal.blockers.join(',')}）`}` : ''}`);
        }
      }
    }
  }
  const bw = st.bridgeWatch;
  if (bw) {
    if (!bw.enabled) L.push('  bridge-watch  关闭（AGENT_LINK_BRIDGE_WATCH=0 或非 Windows）');
    else if (bw.alive) L.push(`  bridge-watch RUNNING  pid ${bw.pid}  事件驱动自动补桥（fs.watch recursive，无轮询；抢跑预置+自动 --apply；插件只在 App 启动时加载，补盘后仍需一次重启）`);
    else L.push(`  bridge-watch DOWN     未在跑${bw.stalePidFile ? '（run/ 有残留 pidfile，start 会清）' : ''}  起：node service.mjs start`);
    if (bw.log && bw.log.exists) L.push(`             审计 ${auditPathHint(st.home)}  日志 ${bw.log.size} B${bw.log.lastError ? `  最近错误: ${bw.log.lastError}` : ''}`);
  }
  const wn = st.wbNotify;
  if (wn) {
    if (!wn.enabled) L.push('  wb-notify    关闭（AGENT_LINK_WB_NOTIFY=0 或非 Windows）');
    else if (wn.alive) L.push(`  wb-notify   RUNNING  pid ${wn.pid}  WorkBuddy 信箱自动提醒（fs.watch，无轮询；有未读且会话可达即注入 [COORD]，重启后自动补提醒）`);
    else L.push(`  wb-notify   DOWN     未在跑${wn.stalePidFile ? '（run/ 有残留 pidfile，start 会清）' : ''}  起：node service.mjs start`);
    if (wn.log && wn.log.exists) L.push(`             审计 ${path.join(st.home, 'log', 'wb-notify-audit.jsonl')}  日志 ${wn.log.size} B${wn.log.lastError ? `  最近错误: ${wn.log.lastError}` : ''}`);
  }
  const mw = st.mailWaker;
  if (mw) {
    if (!mw.enabled) L.push('  mail-waker   关闭（AGENT_LINK_MAIL_WAKER=0 或非 Windows）');
    else if (mw.alive) L.push(`  mail-waker  RUNNING  pid ${mw.pid}  信箱→桥自动唤醒（fs.watch + Rust 元数据计时器兜底；有新信就 queue 唤醒目标实例的会话）`);
    else L.push(`  mail-waker  DOWN     未在跑${mw.stalePidFile ? '（run/ 有残留 pidfile，start 会清）' : ''}  起：node service.mjs start`);
    if (mw.log && mw.log.exists) L.push(`             审计 ${path.join(st.home, 'log', 'mail-waker-audit.jsonl')}  日志 ${mw.log.size} B${mw.log.lastError ? `  最近错误: ${mw.log.lastError}` : ''}`);
  }
  const rsw = st.resumeWatch;
  if (rsw) {
    if (!rsw.enabled) L.push('  resume-watch 关闭（AGENT_LINK_RESUME_WATCH=0）');
    else if (rsw.alive) L.push(`  resume-watch RUNNING  pid ${rsw.pid}  步骤图推进（只有 armed/running plan 才动作；事件驱动，无空转）`);
    else L.push(`  resume-watch DOWN     未在跑${rsw.stalePidFile ? '（run/ 有残留 pidfile，start 会清）' : ''}  起：node service.mjs start`);
  }
  const efr = st.effectRunner;
  if (efr) {
    if (!efr.enabled) L.push('  effect-runner 关闭（AGENT_LINK_EFFECT_RUNNER=0）');
    else if (efr.alive) L.push(`  effect-runner RUNNING  pid ${efr.pid}  已批准动作自动执行（白名单动词；deploy/未知动词不自动）`);
    else L.push(`  effect-runner DOWN     未在跑${efr.stalePidFile ? '（run/ 有残留 pidfile，start 会清）' : ''}  起：node service.mjs start`);
  }
  if (st.sources) L.push(`  sources     ${st.sources.ok ? 'OK' : 'ATTENTION'}  stale=[${(st.sources.stale || []).join(',')}]  missing=[${(st.sources.missing || []).join(',')}]`);
  const rp = st.resume;
  if (rp && rp.exists) {
    L.push(`  resume-plan ${rp.status}${rp.active ? ' (active)' : ''}  ${rp.doneCount}/${rp.total} steps  planId=${rp.planId}  runnable=[${(rp.runnable || []).join(',')}]${rp.stalledReason ? `  STALLED=${rp.stalledReason}` : ''}`);
    L.push(`             deadline=${rp.deadlineAt}  ${rp.planPath || ''}`);
  } else if (rsw && rsw.enabled) {
    L.push('  resume-plan 无计划（重启前先 arm，否则会话会冷掉）');
  }
  const a = st.autostart;
  if (a.method === 'systemd-system' || a.method === 'systemd-user') {
    L.push(`  autostart  ${a.method}  已装=yes  目录 ${a.unitDir}`);
    L.push(`             enabled: ${a.enabled.map((x) => `${x.unit}=${x.value}`).join('  ')}`);
    L.push(`             active : ${a.active.map((x) => `${x.unit}=${x.value}`).join('  ')}`);
  } else if (a.method === 'schtasks') {
    L.push(`  autostart  Windows 计划任务 "${a.task}" 已装=yes${a.taskQuery && a.taskQuery.stateLine ? `  ${a.taskQuery.stateLine}` : ''}`);
    if (a.runKey && a.runKey.present) L.push(`             同时存在 HKCU Run 项 "${a.runKey.name}"（fallback 残留，uninstall 会一起清）`);
  } else if (a.method === 'run-key') {
    L.push(`  autostart  HKCU Run 项 "${a.runKey.name}" 已装=yes（非管理员 fallback，不是计划任务）`);
  } else {
    L.push(`  autostart  未安装（node ops/deploy.mjs install）`);
  }
  for (const s of st.services) {
    const lg = s.log;
    L.push(`  log        ${lg.path} ${lg.exists ? `${lg.size} B` : '(无)'}${lg.lastError ? `  最近错误: ${lg.lastError}` : ''}`);
  }
  if (st.homeMismatch) L.push('  WARN       有服务上报的 home 与本次 status 的 home 不一致，面板可能看不到真数据');
  else if (st.services.some((x) => x.viaTunnel)) L.push('  note       有服务经 SSH 隧道连到远端（远端 home 与本机不同是正常的）');
  process.stdout.write(L.join('\n') + '\n');
  return st.ok && !st.homeMismatch ? 0 : 1;
}

// ---------------------------------------------------------------- CLI

function parseFlags(argv) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      flags[k] = v;
    } else flags._.push(a);
  }
  return flags;
}

const HELP = [
  'node service.mjs <start|stop|restart|status|ensure> [--json]',
  '',
  '  start     幂等启动 hub + panel（已在跑就只报告，不重复起）；--only a,b 只处理指定服务',
  '  ensure    幂等自愈（bin/agent-link-ensure.exe）：只补死掉的守护，5 分钟周期任务用它',
  '  status --tsv  机读紧凑格式：name<TAB>running|stopped|disabled<TAB>pid',
  '  stop      按 run/<name>.pid 优雅停止（POSIX 先 SIGTERM，超时 SIGKILL）',
  '  restart   stop + start；--service client|panel 只重启目标服务（不动 hub 与附属常驻件）',
  '  status    人看 + --json 机读：活否/端口/HTTP 码/数据目录/自启/日志最近错误',
  '',
  'env（默认值）: AGENT_LINK_HOME=~/.agent-link  AGENT_LINK_MCP_HOST=127.0.0.1',
  '               AGENT_LINK_MCP_PORT=18891（受管 hub；mcp-http 单跑默认 8791）  PANEL_PORT=18890  CLIENT_PORT=8780（Windows 客户端）',
  '               AGENT_LINK_TIMER=0 关闭 mail-waker 的 Rust 元数据计时器（默认随 bin 存在启用）',
  '自启安装/卸载/远程访问: node ops/deploy.mjs <install|uninstall|status|access>',
].join('\n');

export async function main(argv = process.argv.slice(2)) {
  const cmd = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'status';
  const flags = parseFlags(argv.slice(cmd === argv[0] ? 1 : 0));
  const asJson = Boolean(flags.json);

  if (cmd === 'help' || cmd === '-h' || cmd === '--help') { process.stdout.write(HELP + '\n'); return 0; }
  if (!['start', 'stop', 'restart', 'status', 'ensure'].includes(cmd)) {
    process.stderr.write(`未知命令: ${cmd}\n\n${HELP}\n`);
    return 2;
  }

  // L0/L2 审计失败只报告（g.audit.ok=false），不阻断启停/状态——否则坏审计目录会把运维锁死。
  const gated = async (verb, args, fn) => {
    try { return await gate({ verb, args, who: 'service-cli', exec: fn }); }
    catch (e) { return { ok: false, tier: 5, verb, error: { code: 'GATE_FAILED', message: String((e && e.message) || e).slice(0, 300), next: '看 service 日志；动作未执行' } }; }
  };
  if (cmd === 'status') {
    const g = await gated('service.status', { json: asJson }, () => statusAll());
    const st = g.result;
    if (!st) { process.stderr.write(`status 未执行：${(g.error && g.error.message) || '未知'}${g.error && g.error.next ? `（${g.error.next}）` : ''}\n`); return 1; }
    if (flags.tsv) { process.stdout.write(statusLines(st) + '\n'); return st.ok && !st.homeMismatch ? 0 : 1; }
    if (asJson) { process.stdout.write(JSON.stringify(st, null, 2) + '\n'); return st.ok && !st.homeMismatch ? 0 : 1; }
    return printStatus(st);
  }

  if (cmd === 'ensure') {
    const exe = path.join(REPO_ROOT, 'bin', 'agent-link-ensure.exe');
    if (!fs.existsSync(exe)) {
      process.stderr.write(`ensure 未构建：先跑 tools/build-agent-link-ensure.ps1（缺 ${exe}）\n`);
      return 1;
    }
    // 只做委托；真正拉起服务的那一步仍走 service start 的分级审计，不在这里重复记。
    const pass = argv.slice(1).filter((a) => a !== '--json');
    const r = spawnSync(exe, pass, { cwd: REPO_ROOT, windowsHide: true, stdio: 'inherit', env: { ...process.env, AGENT_LINK_HOME: homeDir() } });
    if (r.error) { process.stderr.write(`ensure 执行失败：${r.error.message}\n`); return 1; }
    return r.status ?? 1;
  }

  if (cmd === 'start') {
    const known = [...managedServices().map((s) => s.name), ...WATCHER_NAMES];
    const sel = parseOnly(flags.only, { known });
    if (sel.bad.length) {
      process.stderr.write(`--only 含未知服务: ${sel.bad.join(', ')}；可用: ${known.join(', ')}\n`);
      return 2;
    }
    const g = await gated('service.start', sel.only ? { only: sel.only } : {}, () => startAll({ only: sel.only }));
    const res = g.result;
    if (!res) { process.stderr.write(`start 未执行：${(g.error && g.error.message) || '未知'}\n`); return 1; }
    if (asJson) {
      const ok = res.results.every((r) => ['started', 'running', 'adopted'].includes(r.state));
      process.stdout.write(JSON.stringify({ ok, ...res, home: homeDir() }, null, 2) + '\n');
      return ok ? 0 : 1;
    }
    return printStart(res);
  }

  if (cmd === 'stop') {
    const g = await gated('service.stop', {}, () => stopAll());
    const res = g.result;
    if (!res) { process.stderr.write(`stop 未执行：${(g.error && g.error.message) || '未知'}\n`); return 1; }
    if (asJson) {
      const ok = res.results.every((r) => ['stopped', 'foreign'].includes(r.state));
      process.stdout.write(JSON.stringify({ ok, ...res }, null, 2) + '\n');
      return ok ? 0 : 1;
    }
    return printStop(res);
  }

  // restart
  const service = flags.service;
  if (service != null && service !== 'client' && service !== 'panel') {
    process.stderr.write(`--service 只允许 client 或 panel: ${String(service)}\n`);
    return 2;
  }
  const g = await gated('service.restart', service ? { service } : {}, async () => {
    if (service) return restartOne(service);
    const s = await stopAll();
    const stoppedBad = s.results.some((r) => r.state === 'refused' || r.state === 'failed');
    if (stoppedBad) process.stderr.write('停止阶段未完全成功，继续尝试启动（见 start 输出）\n');
    const r = await startAll();
    return { ok: r.results.every((x) => ['started', 'running', 'adopted'].includes(x.state)), stop: s, start: r };
  });
  const res = g.result;
  if (!res) { process.stderr.write(`restart 未执行：${(g.error && g.error.message) || '未知'}\n`); return 1; }
  const r = res.start;
  if (asJson) {
    process.stdout.write(JSON.stringify(service ? res : { ok: res.ok, stop: res.stop, start: r }, null, 2) + '\n');
    return res.ok ? 0 : 1;
  }
  if (service) {
    if (!r) return printStop({ managedBy: 'pidfile', results: [res.stop], tunnels: res.tunnels });
    printStart({ managedBy: 'pidfile', results: [r] });
    for (const t of res.tunnels || []) process.stdout.write(`  tunnel    ${t.name}  pid ${t.pid}  ${t.stopped ? 'STOPPED' : '未停（进程可能已被保护）'}\n`);
    return res.ok ? 0 : 1;
  }
  return printStart(r);
}

const isMain = (() => {
  try {
    if (!process.argv[1]) return false;
    const a = path.resolve(process.argv[1]);
    const b = fileURLToPath(import.meta.url);
    return a === path.resolve(b) || (IS_WIN && a.toLowerCase() === path.resolve(b).toLowerCase());
  } catch { return false; }
})();

if (isMain) {
  main().then((code) => { process.exitCode = code | 0; }).catch((e) => {
    process.stderr.write(`service.mjs 异常: ${(e && e.stack) || e}\n`);
    process.exitCode = 1;
  });
}