// edge-shot.mjs —— 可回收的 headless Edge 截图 helper（CDP / 零依赖）。
//
// 事故背景：2026-11-12 的一次性 `node -e` 截图脚本用固定端口 933x + 只 edge.kill()，
// 留下 7 棵孤儿进程树（67 个 msedge，GPU 单核空转）。本文件是唯一允许的截图入口：
//   ① --remote-debugging-port=0，端口从 profile/DevToolsActivePort 现读（不再撞端口/连到旧实例）
//   ② 收尾先 CDP Browser.close，再 taskkill /PID <根> /T /F，再删临时 profile
//   ③ 全程 try/finally；异常/信号路径也回收
//   ④ 不允许 `| tail` 掩盖退出码
//
// 用法（单页截图）：
//   node tools/edge-shot.mjs --url http://127.0.0.1:18890/?embed=1#project --out evidence/x.png [--width 1440 --height 900 --wait 4000]
//
// 用法（自定义动作，库调用）：
//   import { withEdge } from './tools/edge-shot.mjs';
//   await withEdge({ width: 1440, height: 900 }, async ({ goto, shot, evaluate }) => { ... });

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function edgeBin() {
  return process.env.EDGE_BIN || DEFAULT_EDGE;
}

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function profileBasename(profile) { return path.basename(profile); }

// 按 --user-data-dir 精确找属于这个临时 profile 的 msedge（绝不按映像名乱杀真实 Edge）
function listProfileProcs(profile) {
  const base = profileBasename(profile).replace(/'/g, "''");
  const ps = `$ErrorActionPreference='SilentlyContinue'; Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='msedgewebview2.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${base}') } | ForEach-Object { $_.ProcessId }`;
  const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  return String(r.stdout || '').split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0);
}

function killProfileProcs(profile) {
  let killed = 0;
  for (let round = 0; round < 4; round += 1) {
    const pids = listProfileProcs(profile);
    if (!pids.length) return { ok: true, killed, left: [] };
    for (const pid of pids) { taskkillTree(pid); killed += 1; }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
  }
  const left = listProfileProcs(profile);
  return { ok: left.length === 0, killed, left };
}

function taskkillTree(pid) {
  if (!pid) return { ok: true, skipped: true };
  const r = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true });
  return { ok: r.status === 0, status: r.status, out: String(r.stdout || '').trim(), err: String(r.stderr || '').trim() };
}

async function waitExit(child, ms) {
  if (!child || child.exitCode !== null) return true;
  return new Promise((resolve) => {
    let done = false;
    const t = setTimeout(() => { if (!done) { done = true; resolve(false); } }, ms);
    child.once('exit', () => { if (!done) { done = true; clearTimeout(t); resolve(true); } });
  });
}

async function waitPort(profile, timeoutMs) {
  const file = path.join(profile, 'DevToolsActivePort');
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
      const port = Number(lines[0]);
      if (Number.isInteger(port) && port > 0) return { port, wsPath: lines[1] || '' };
    } catch { /* 还没写 */ }
    await sleep(120);
  }
  throw new Error(`DevToolsActivePort 未出现：${file}`);
}

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) p.reject(new Error(JSON.stringify(m.error)));
        else p.resolve(m.result);
      }
    };
  }
  open() { return new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; }); }
  send(method, params = {}, sessionId) {
    const id = ++this.seq;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    this.ws.send(JSON.stringify(msg));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

async function browserClose(port, timeoutMs = 4000) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return false;
    const v = await r.json();
    if (!v.webSocketDebuggerUrl) return false;
    const b = new CDP(v.webSocketDebuggerUrl);
    await b.open();
    const closed = await Promise.race([
      b.send('Browser.close').then(() => true).catch(() => true),
      sleep(timeoutMs).then(() => false),
    ]);
    b.close();
    return closed;
  } catch {
    return false;
  }
}

function removeProfile(dir) {
  for (let i = 0; i < 5; i += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      if (!fs.existsSync(dir)) return true;
    } catch { /* 可能有句柄，稍后再试 */ }
    try {
      // Windows 上个别 cache 文件句柄释放慢，用同步等待（一次性脚本，不再拉起新进程）
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200 * (i + 1));
    } catch { /* ignore */ }
  }
  return !fs.existsSync(dir);
}

export async function withEdge(opts, fn) {
  const width = Number(opts && opts.width) || 1440;
  const height = Number(opts && opts.height) || 900;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-shot-'));
  let child = null;
  let browserWs = null;
  let exited = false;
  const spawnedAt = Date.now();

  const cleanup = async () => {
    // ① CDP 优雅关闭（端口从 DevToolsActivePort 现读，绝不复用硬编码端口）
    try {
      if (!exited && process.env.EDGE_SHOT_SKIP_BROWSER_CLOSE !== '1') {
        const p = await waitPort(profile, 1200).catch(() => null);
        if (p) await browserClose(p.port);
      }
    } catch { /* fall through to taskkill */ }
    // ② 等进程树自己退
    const graceful = await waitExit(child, 4000);
    exited = Boolean(graceful) || (child && child.exitCode !== null);
    // ③ 还不退就按根 PID 精确杀树（只杀我们自己拉起的这一个根）
    let killed = null;
    if (child && !exited && child.pid) {
      killed = taskkillTree(child.pid);
      await waitExit(child, 3000);
      exited = child.exitCode !== null || !alive(child.pid);
    }
    try { if (browserWs) browserWs.close(); } catch { /* ignore */ }
    // ④ 根进程可能先退、把 renderer/crashpad 变成孤儿：按 --user-data-dir 精确清这个 profile 的所有进程
    const profileKill = killProfileProcs(profile);
    // ⑤ 删临时 profile（进程树死透之后）
    const profileRemoved = removeProfile(profile);
    return {
      pid: child ? child.pid : null,
      closed: Boolean(graceful),
      killed,
      profileKill,
      alive: child ? alive(child.pid) : false,
      profile,
      profileRemoved,
      elapsedMs: Date.now() - spawnedAt,
    };
  };

  const onSignal = (sig) => {
    // 信号路径只做同步回收，避免 process.exit 前留孤儿
    if (child && child.pid) taskkillTree(child.pid);
    killProfileProcs(profile);
    removeProfile(profile);
    process.stderr.write(`[edge-shot] signal=${sig} -> tree killed, profile=${profile}\n`);
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    child = spawn(edgeBin(), [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      `--window-size=${width},${height}`,
      'about:blank',
    ], { stdio: 'ignore', windowsHide: true });
    child.once('exit', () => { exited = true; });

    const { port } = await waitPort(profile, 15000);
    const v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    if (!v.webSocketDebuggerUrl) throw new Error('拿不到 browser websocket');
    const browser = new CDP(v.webSocketDebuggerUrl);
    await browser.open();
    browserWs = browser;
    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });

    await browser.send('Runtime.enable', {}, sessionId);
    await browser.send('Page.enable', {}, sessionId);
    await browser.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, sessionId);

    const evaluate = async (expression, awaitPromise = true) => {
      const r = await browser.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true }, sessionId);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || ''));
      return r.result.value;
    };
    const goto = async (url, settleMs = 2500) => {
      await browser.send('Page.navigate', { url }, sessionId);
      await sleep(settleMs);
    };
    const shot = async (outPath) => {
      const r = await browser.send('Page.captureScreenshot', { format: 'png' }, sessionId);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, Buffer.from(r.data, 'base64'));
      return outPath;
    };

    return await fn({ browser, targetId, sessionId, evaluate, goto, shot, port, profile });
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    const result = await cleanup();
    process.stderr.write(`[edge-shot] cleanup ${JSON.stringify(result)}\n`);
    // 明确失败：进程树还活着或 profile 没删掉
    if (result.alive || !result.profileRemoved || (result.profileKill && result.profileKill.ok === false)) {
      throw new Error('EDGE_CLEANUP_FAILED ' + JSON.stringify(result));
    }
  }
}

// ---------------- CLI：单页截图 ----------------
async function cli() {
  const args = process.argv.slice(2);
  const get = (name, def = null) => {
    const i = args.indexOf('--' + name);
    return i >= 0 && args[i + 1] != null ? args[i + 1] : def;
  };
  const url = get('url');
  const out = get('out');
  if (!url || !out) {
    process.stderr.write('用法：node tools/edge-shot.mjs --url <url> --out <png> [--width 1440] [--height 900] [--wait 4000]\n');
    process.exit(2);
  }
  const width = Number(get('width', 1440));
  const height = Number(get('height', 900));
  const wait = Number(get('wait', 4000));
  await withEdge({ width, height }, async ({ goto, shot, evaluate }) => {
    await goto(url, wait);
    const title = await evaluate('document.title');
    const p = await shot(out);
    process.stdout.write(`SHOT ${p} title=${JSON.stringify(title)}\n`);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  cli().catch((e) => {
    process.stderr.write(String((e && e.stack) || e) + '\n');
    process.exitCode = 1;
  });
}


export default { withEdge };