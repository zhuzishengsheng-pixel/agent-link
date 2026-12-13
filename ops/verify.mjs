#!/usr/bin/env node
// verify.mjs —— agent-link 一条命令验收（零 npm，不改任何状态）。
//
// 三块，每块给 PASS/FAIL/SKIP + 关键数字，最后给总退出码（全绿 0，否则非 0）：
//   1) 单测      node --test test/*.test.mjs（收集 tests/pass/fail + 退出码）
//   2) 本机      service.statusAll()：hub / panel（Windows 还有 client）HTTP 健康 + home 一致
//   3) 远端      app-instances.json 里选中的实例（默认 default 项）的 hub /health 与 panel /api/tree
//
// 远端两种走法（都不要求公网暴露，也不要求远端装 curl）：
//   · ssh 实例：本机临时起一条 `ssh -N -L 127.0.0.1:<空闲口>:127.0.0.1:<远端口>`，从本机回环探；
//   · http 实例：直接探 panel.host:panel.port。
// 远端不可达如实标 FAIL；本机压根没配远端标 SKIP——两者分开，不把"没配"说成"挂了"。
//
// 用法：
//   node verify.mjs           人可读汇总
//   node verify.mjs --json    机读 JSON（CI / 巡检）
//
// env：
//   AGENT_LINK_VERIFY_REMOTE=<实例名|http(s)://host:panelPort|off>
//       不设＝取 app-instances.json 的 default（远端类），再退回第一个 ssh / 远端实例；
//       off/none/skip/0＝跳过远端块。
//   AGENT_LINK_VERIFY_REMOTE_HUB_PORT=<端口>   env 直接给 URL 时补 hub 端口（不给则 hub 标 SKIP）
//   AGENT_LINK_VERIFY_REMOTE_TIMEOUT_MS=<毫秒> 远端探测预算（默认 15000）
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { statusAll, homeDir } from '../service.mjs';

// 本模块在 ops/ 下：仓库根是上一层（test/ 等在根）
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_DIR = path.join(REPO_ROOT, 'test');
const MAX_BODY = 4 * 1024 * 1024;

// ---------------------------------------------------------------- 小工具

function ok(name, detail = null) { return { name, status: 'PASS', reason: null, detail }; }
function bad(name, reason, detail = null) { return { name, status: 'FAIL', reason: String(reason || '失败'), detail }; }
function skip(name, reason, detail = null) { return { name, status: 'SKIP', reason: String(reason || '跳过'), detail }; }

function httpGetJson(host, port, pathname, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    let req;
    try {
      req = http.get({ host, port, path: pathname, timeout: timeoutMs, headers: { accept: 'application/json' } }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { if (body.length < MAX_BODY) body += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(body); } catch { /* 非 JSON 也如实报 HTTP 码 */ }
          done({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode || 0, json, bytes: Buffer.byteLength(body) });
        });
        res.on('error', () => done({ ok: false, status: 0, error: 'response error' }));
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', (e) => done({ ok: false, status: 0, error: (e && (e.code || e.message)) || 'error' }));
    } catch (e) {
      done({ ok: false, status: 0, error: String((e && e.message) || e) });
    }
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address() && srv.address().port;
      srv.close(() => (p ? resolve(p) : reject(new Error('no free port'))));
    });
  });
}

function waitTcp(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => {
      const s = net.connect({ host: '127.0.0.1', port });
      s.setTimeout(500);
      let done = false;
      const finish = (v) => { if (done) return; done = true; s.destroy(); resolve(v); };
      s.once('connect', () => finish(true));
      s.once('error', () => { if (Date.now() >= deadline) finish(false); else setTimeout(tick, 150); });
      s.once('timeout', () => { if (Date.now() >= deadline) finish(false); else setTimeout(tick, 150); });
    };
    tick();
  });
}

// ---------------------------------------------------------------- 1) 单测

export function parseTestSummary(text) {
  const out = {};
  const num = (re) => {
    let m;
    let last = null;
    while ((m = re.exec(text))) last = m;
    return last ? Number(last[1]) : null;
  };
  out.tests = num(/(?:^|\n)[ \t]*(?:ℹ|#)[ \t]*tests[ \t]+(\d+)/g);
  out.pass = num(/(?:^|\n)[ \t]*(?:ℹ|#)[ \t]*pass[ \t]+(\d+)/g);
  out.fail = num(/(?:^|\n)[ \t]*(?:ℹ|#)[ \t]*fail[ \t]+(\d+)/g);
  out.skipped = num(/(?:^|\n)[ \t]*(?:ℹ|#)[ \t]*skipped[ \t]+(\d+)/g);
  out.durationMs = num(/(?:^|\n)[ \t]*(?:ℹ|#)[ \t]*duration_ms[ \t]+([\d.]+)/g);
  return out;
}

export function runTests({ timeoutMs = 20 * 60 * 1000 } = {}) {
  let files;
  try {
    files = fs.readdirSync(TEST_DIR).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => path.join(TEST_DIR, f));
  } catch (e) {
    return bad('单测', `test 目录读不了：${String((e && e.message) || e).slice(0, 200)}`);
  }
  if (!files.length) return bad('单测', `没找到 *.test.mjs（${TEST_DIR}）`);
  const started = Date.now();
  const concurrency = Math.max(1, Number(process.env.AGENT_LINK_VERIFY_TEST_CONCURRENCY) || 2);
  const r = spawnSync(process.execPath, ['--test', `--test-concurrency=${concurrency}`, ...files], {
    cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024,
  });
  const text = `${r.stdout || ''}\n${r.stderr || ''}`;
  const counts = parseTestSummary(text);
  const wall = Date.now() - started;
  const detail = { exitCode: r.status, files: files.length, ...counts, wallMs: wall };
  if (r.error && r.error.code === 'ETIMEDOUT') return bad('单测', `超时（>${Math.round(timeoutMs / 1000)}s）`, detail);
  if (r.status !== 0) {
    const tail = text.split(/\r?\n/).filter(Boolean).slice(-12).join('\n');
    return bad('单测', `node --test 退出码 ${r.status}；fail=${counts.fail ?? '?'}`, { ...detail, tail });
  }
  if (!counts.tests) return bad('单测', '没解析到测试计数（输出格式变了？）', { ...detail, tail: text.split(/\r?\n/).filter(Boolean).slice(-8).join('\n') });
  if (counts.fail !== 0) return bad('单测', `fail=${counts.fail}`, detail);
  return ok('单测', detail);
}

// ---------------------------------------------------------------- 2) 本机服务

export async function checkLocalServices() {
  let st;
  try {
    st = await statusAll();
  } catch (e) {
    return [bad('本机服务', `statusAll 失败：${String((e && e.message) || e).slice(0, 200)}`)];
  }
  const checks = [];
  for (const svc of st.services || []) {
    const detail = {
      url: svc.url, port: svc.port, http: svc.http, pid: svc.pid, pidSource: svc.pidSource,
      managedBy: svc.managedBy, viaTunnel: svc.viaTunnel, homeMatch: svc.homeMatch, reportedHome: svc.reportedHome,
      health: svc.health ? { server: svc.health.server || null, sessions: svc.health.sessions, home: svc.health.home, peers: svc.health.peers, projects: svc.health.projects } : null,
    };
    if (!svc.alive) {
      checks.push(bad(`本机 ${svc.name}`, svc.error || `端口 ${svc.port} 没响应`, detail));
      continue;
    }
    if (svc.homeMatch === false && !svc.viaTunnel) {
      checks.push(bad(`本机 ${svc.name}`, `home 不一致：进程报 ${svc.reportedHome}，本机是 ${st.home}`, detail));
      continue;
    }
    checks.push(ok(`本机 ${svc.name}`, detail));
  }
  if (!checks.length) checks.push(bad('本机服务', 'statusAll 没返回任何服务'));
  return checks;
}

// ---------------------------------------------------------------- 3) 远端

export function loadInstances(home = homeDir()) {
  const p = path.join(home, 'app-instances.json');
  try {
    const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
    return { ok: true, path: p, cfg };
  } catch (e) {
    return { ok: false, path: p, cfg: null, error: e && e.code === 'ENOENT' ? 'not-found' : String((e && e.message) || e).slice(0, 200) };
  }
}

function isRemoteInstance(v) {
  return Boolean(v && typeof v === 'object' && (v.transport === 'ssh' || v.ssh || v.remote || (v.panel && v.panel.host && v.panel.host !== '127.0.0.1' && v.panel.host !== 'localhost')));
}

/**
 * 选远端目标（纯函数，便于测）。
 * 返回 { kind:'ssh'|'http'|'skip'|'error', name, reason?, target?, bin?, host?, hubPort?, panelPort?, note?, source? }
 */
export function pickRemoteTarget(cfg, envValue = process.env.AGENT_LINK_VERIFY_REMOTE, envHubPort = process.env.AGENT_LINK_VERIFY_REMOTE_HUB_PORT) {
  const raw = String(envValue == null ? '' : envValue).trim();
  if (/^(off|none|skip|0|false)$/i.test(raw)) return { kind: 'skip', name: null, reason: 'AGENT_LINK_VERIFY_REMOTE 显式关闭' };
  const instances = cfg && cfg.instances && typeof cfg.instances === 'object' ? cfg.instances : {};

  if (/^https?:\/\//i.test(raw)) {
    let u;
    try { u = new URL(raw); } catch { return { kind: 'error', name: 'env', reason: `AGENT_LINK_VERIFY_REMOTE 不是合法 URL：${raw}` }; }
    const panelPort = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
    const hubPort = Number(envHubPort) || null;
    return { kind: 'http', name: 'env', host: u.hostname, panelPort, hubPort, note: null, source: 'env' };
  }

  let name = raw;
  if (!name) {
    const dflt = cfg && typeof cfg.default === 'string' ? cfg.default.trim() : '';
    if (dflt && isRemoteInstance(instances[dflt])) name = dflt;
    else {
      name = Object.keys(instances).find((n) => instances[n] && (instances[n].transport === 'ssh' || instances[n].ssh)) || '';
      if (!name) name = Object.keys(instances).find((n) => isRemoteInstance(instances[n])) || '';
      if (!name) return { kind: 'skip', name: null, reason: '本机没配远端实例（app-instances.json 里没有 ssh/远端条目）' };
    }
  }
  const inst = instances[name];
  if (!inst || typeof inst !== 'object') return { kind: 'error', name, reason: `实例不存在：${name}（${Object.keys(instances).join(' / ') || '实例表是空的'}）` };
  const note = inst.note ? String(inst.note) : null;

  if (inst.transport === 'ssh' || inst.ssh) {
    const ssh = inst.ssh && typeof inst.ssh === 'object' ? inst.ssh : {};
    const target = String(ssh.target || inst.host || name);
    const remote = inst.remote && typeof inst.remote === 'object' ? inst.remote : {};
    return {
      kind: 'ssh', name, target, bin: String(ssh.bin || 'ssh'), host: target,
      hubPort: Number(remote.hubPort) || 8791, panelPort: Number(remote.panelPort) || 8790,
      note, source: 'app-instances',
    };
  }
  const panel = inst.panel && typeof inst.panel === 'object' ? inst.panel : {};
  const hub = inst.hub && typeof inst.hub === 'object' ? inst.hub : {};
  if (!panel.port) return { kind: 'error', name, reason: `实例 ${name} 没有 panel 端口可探（transport=${inst.transport || '?'}）` };
  return {
    kind: 'http', name, host: String(panel.host || inst.host || '127.0.0.1'),
    panelPort: Number(panel.port), hubPort: hub.port ? Number(hub.port) : (Number(inst.remote && inst.remote.hubPort) || null),
    note, source: 'app-instances',
  };
}

function hubCheck(target, host, port, { via, timeoutMs }) {
  const name = `远端 ${target.name} · hub`;
  return httpGetJson(host, port, '/health', timeoutMs).then((r) => {
    const detail = {
      via, url: `http://${host}:${port}/health`, http: r.status, error: r.error || null,
      health: r.json ? { server: r.json.server || null, sessions: r.json.sessions, endpoint: r.json.endpoint, home: r.json.home } : null,
    };
    if (r.ok) return ok(name, detail);
    return bad(name, `HTTP ${r.status || 0}${r.error ? `（${r.error}）` : ''}`, detail);
  });
}

function panelCheck(target, host, port, { via, timeoutMs }) {
  const name = `远端 ${target.name} · panel`;
  return httpGetJson(host, port, '/api/tree', timeoutMs).then((r) => {
    const j = r.json || null;
    const detail = {
      via, url: `http://${host}:${port}/api/tree`, http: r.status, bytes: r.bytes || 0, error: r.error || null,
      counts: j && j.counts ? j.counts : null,
      nodes: j && Array.isArray(j.nodes) ? j.nodes.length : null,
      generatedAt: j ? j.generatedAt || null : null,
    };
    if (r.ok) return ok(name, detail);
    return bad(name, `HTTP ${r.status || 0}${r.error ? `（${r.error}）` : ''}${r.status === 200 ? '（返回不能解析）' : ''}`, detail);
  });
}

async function probeDirect(target, { timeoutMs }) {
  const checks = [];
  if (!target.hubPort) {
    checks.push(skip(`远端 ${target.name} · hub`, '没给 hub 端口（env 只给了 panel 地址；补 AGENT_LINK_VERIFY_REMOTE_HUB_PORT）', { via: 'http' }));
  } else {
    checks.push(await hubCheck(target, target.host, target.hubPort, { via: 'http', timeoutMs }));
  }
  checks.push(await panelCheck(target, target.host, target.panelPort, { via: 'http', timeoutMs }));
  return checks;
}

async function probeViaSsh(target, { timeoutMs }) {
  const budget = Math.max(3000, Number(timeoutMs) || 15000);
  let lpHub = null;
  let lpPanel = null;
  try {
    lpHub = await freePort();
    lpPanel = await freePort();
  } catch (e) {
    return [
      bad(`远端 ${target.name} · hub`, `本机挑不到空闲转发口：${String((e && e.message) || e).slice(0, 120)}`, { via: 'ssh' }),
      bad(`远端 ${target.name} · panel`, '同上：没有本地转发口', { via: 'ssh' }),
    ];
  }
  const args = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=8',
    '-o', 'ExitOnForwardFailure=yes',
    '-N',
    '-L', `127.0.0.1:${lpHub}:127.0.0.1:${target.hubPort}`,
    '-L', `127.0.0.1:${lpPanel}:127.0.0.1:${target.panelPort}`,
    target.target,
  ];
  const child = spawn(target.bin, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { if (stderr.length < 4000) stderr += d.toString('utf8'); });
  const exited = new Promise((resolve) => child.once('close', (code) => resolve(code)));
  let closed = false;
  exited.then(() => { closed = true; });

  const via = `ssh ${target.target} → 127.0.0.1:${target.hubPort}/${target.panelPort}（本机转发 ${lpHub}/${lpPanel}）`;
  try {
    const [hubReady, panelReady] = await Promise.all([
      waitTcp(lpHub, Math.min(8000, budget)),
      waitTcp(lpPanel, Math.min(8000, budget)),
    ]);
    if (!hubReady || !panelReady) {
      const why = stderr.trim()
        ? `ssh 转发没起来：${stderr.trim().split(/\r?\n/).slice(-3).join(' / ').slice(0, 300)}`
        : `ssh 转发没起来（${closed ? 'ssh 已退出' : '超时'}；检查 ${target.bin} ${target.target} 免密登录与远端端口）`;
      return [
        bad(`远端 ${target.name} · hub`, why, { via, sshExit: closed ? 'closed' : 'alive' }),
        bad(`远端 ${target.name} · panel`, why, { via, sshExit: closed ? 'closed' : 'alive' }),
      ];
    }
    const checks = [];
    checks.push(await hubCheck(target, '127.0.0.1', lpHub, { via, timeoutMs: 6000 }));
    checks.push(await panelCheck(target, '127.0.0.1', lpPanel, { via, timeoutMs: 6000 }));
    if (stderr.trim()) {
      const warn = stderr.trim().split(/\r?\n/).slice(-2).join(' / ').slice(0, 200);
      for (const c of checks) if (c.detail) c.detail.sshStderr = warn;
    }
    return checks;
  } finally {
    try { child.kill(); } catch { /* 已退 */ }
    // 给 ssh 一点时间收尾，避免测试/巡检期间残留
    await Promise.race([exited, new Promise((r) => setTimeout(r, 500))]);
  }
}

export async function probeRemoteTarget(target, { timeoutMs = Number(process.env.AGENT_LINK_VERIFY_REMOTE_TIMEOUT_MS) || 15000 } = {}) {
  if (target.kind === 'ssh') return probeViaSsh(target, { timeoutMs });
  if (target.kind === 'http') return probeDirect(target, { timeoutMs });
  return [];
}

// ---------------------------------------------------------------- 汇总

export function summarize(checks) {
  const n = (s) => checks.filter((c) => c.status === s).length;
  const fail = n('FAIL');
  return { ok: fail === 0, total: checks.length, pass: n('PASS'), fail, skip: n('SKIP'), exitCode: fail === 0 ? 0 : 1 };
}

function fmtNum(v) {
  return v == null ? '?' : String(v);
}

function printHuman(checks, summary, meta) {
  const L = [];
  L.push(`agent-link verify  (${meta.platform}, node ${meta.node})`);
  L.push(`  repo     ${meta.repo}`);
  L.push(`  home     ${meta.home}`);
  L.push(`  实例表   ${meta.instancesPath}${meta.instancesExists ? '' : '（不存在）'}`);
  L.push(`  远端     ${meta.remoteLabel}`);
  L.push('');
  for (const c of checks) {
    const tag = c.status === 'PASS' ? 'PASS' : c.status === 'FAIL' ? 'FAIL' : 'SKIP';
    L.push(`  [${tag}] ${c.name}`);
    if (c.status === 'PASS' && c.detail) L.push(`         ${meta.passLine(c)}`);
    else if (c.reason) L.push(`         ${c.reason}`);
  }
  L.push('');
  L.push(`  结论：${summary.ok ? '全绿' : '有失败'} — 通过 ${summary.pass} / 失败 ${summary.fail} / 跳过 ${summary.skip}（共 ${summary.total}）`);
  L.push(`  退出码 ${summary.exitCode}`);
  return L.join('\n');
}

function passLine(c) {
  const d = c.detail || {};
  if (c.name === '单测') return `tests ${fmtNum(d.tests)} · pass ${fmtNum(d.pass)} · fail ${fmtNum(d.fail)} · skipped ${fmtNum(d.skipped)} · ${fmtNum(d.wallMs)}ms · ${d.files} 个文件`;
  if (c.name.startsWith('拓扑')) return `default=${d.default || '?'} · 实例 ${Array.isArray(d.instances) ? d.instances.join('/') : '?'}`;
  if (c.name.startsWith('本机 ')) return `${d.url || ''} · http ${fmtNum(d.http)} · pid ${fmtNum(d.pid)} · ${d.managedBy || '?'}${d.homeMatch === true ? ' · home 一致' : ''}`;
  if (c.name.endsWith('· hub')) {
    const h = d.health || {};
    return `${d.url} · http ${fmtNum(d.http)} · server ${(h.server && `${h.server.name || '?'}@${h.server.version || '?'}`) || '?'} · sessions ${fmtNum(h.sessions)}`;
  }
  if (c.name.endsWith('· panel')) {
    const k = d.counts || {};
    return `${d.url} · http ${fmtNum(d.http)} · ${fmtNum(d.bytes)} B · 节点 ${fmtNum(d.nodes)}（项目 ${fmtNum(k.projects)} / 轮次 ${fmtNum(k.iterations)} / 任务 ${fmtNum(k.tasks)}）`;
  }
  return JSON.stringify(d).slice(0, 200);
}

// ---------------------------------------------------------------- main

function argHelp() {
  return [
    '用法：node verify.mjs [--json]',
    '',
    '  （无参）    人可读汇总：单测 + 本机 hub/panel/client + 远端 hub/panel；全绿退出码 0',
    '  --json      机读 JSON',
    '',
    'env：AGENT_LINK_VERIFY_REMOTE=<实例名|http(s)://host:panelPort|off>（默认取 app-instances.json 的 default 远端项）',
    '    AGENT_LINK_VERIFY_REMOTE_HUB_PORT=<端口>   AGENT_LINK_VERIFY_REMOTE_TIMEOUT_MS=<毫秒>',
  ].join('\n');
}

async function main() {
  const argv = process.argv.slice(2);
  const unknown = argv.filter((a) => a !== '--json' && a !== '--help' && a !== '-h');
  if (argv.includes('--help') || argv.includes('-h')) { process.stdout.write(`${argHelp()}\n`); return 0; }
  if (unknown.length) {
    process.stderr.write(`[verify] 不认识的参数：${unknown.join(' ')}\n${argHelp()}\n`);
    return 2;
  }
  const asJson = argv.includes('--json');
  const checks = [];

  const tests = runTests();
  checks.push(tests);

  checks.push(...await checkLocalServices());

  const img = loadInstances();
  const target = pickRemoteTarget(img.cfg);
  if (target.kind === 'skip') {
    const reason = img.ok ? target.reason : `实例表不存在或读不动（${img.path}）：${target.reason}`;
    checks.push(skip('远端', reason, { instancesPath: img.path }));
  } else if (target.kind === 'error') {
    checks.push(bad(`远端 ${target.name || ''}`.trim(), target.reason, { instancesPath: img.path }));
  } else {
    checks.push(...await probeRemoteTarget(target));
  }

  // 拓扑：默认实例必须可解释。authority=local 时允许本机业务权威；
  // 否则有远端时仍要求 default 指向远端，避免两边各自增长分叉。
  const instances = (img.cfg && img.cfg.instances) || {};
  const dflt = img.cfg && typeof img.cfg.default === 'string' ? img.cfg.default : '';
  const authority = img.cfg && typeof img.cfg.authority === 'string' ? img.cfg.authority : '';
  if (!Object.keys(instances).length) {
    checks.push(skip('拓扑 default', '实例表为空或读不到，没得比', { instancesPath: img.path }));
  } else if (!dflt) {
    checks.push(bad('拓扑 default', 'app-instances.json 没写 default', { instancesPath: img.path }));
  } else if (!isRemoteInstance(instances[dflt])) {
    const hasRemote = Object.keys(instances).some((n) => isRemoteInstance(instances[n]));
    const localDefault = instances[dflt] && instances[dflt].transport === 'local';
    if (authority === 'local' && localDefault) {
      checks.push(ok('拓扑 default', { default: dflt, authority: 'local', note: '业务权威在本机；远端仅 Agent/session 端点' }));
    } else {
      checks.push(hasRemote
        ? bad('拓扑 default', `default=${dflt} 指向本机 dev 实例，但表里有远端；客户端应默认连远端权威`, { default: dflt, authority: authority || null })
        : skip('拓扑 default', `default=${dflt} 是唯一实例（本机单机部署）`, { default: dflt }));
    }
  } else {
    checks.push(ok('拓扑 default', { default: dflt, instances: Object.keys(instances) }));
  }

  const summary = summarize(checks);
  const meta = {
    platform: `${process.platform}/${process.arch}`,
    node: process.version,
    repo: REPO_ROOT,
    home: homeDir(),
    instancesPath: img.path,
    instancesExists: img.ok,
    remoteLabel: target.kind === 'skip' ? `跳过（${target.reason}）` : target.kind === 'error' ? `配置错误：${target.reason}` : `${target.name}（${target.kind}${target.kind === 'ssh' ? ` ${target.target}` : ` ${target.host}:${target.panelPort}`}）`,
    passLine,
  };

  if (asJson) {
    const { passLine: _pl, ...jsonMeta } = meta;
    void _pl;
    process.stdout.write(`${JSON.stringify({
      ok: summary.ok,
      exitCode: summary.exitCode,
      generatedAt: new Date().toISOString(),
      ...jsonMeta,
      remote: target.kind === 'skip' || target.kind === 'error' ? { kind: target.kind, reason: target.reason } : { kind: target.kind, name: target.name, host: target.host, hubPort: target.hubPort || null, panelPort: target.panelPort || null, note: target.note || null },
      summary,
      checks,
    }, null, 2)}\n`);
  } else {
    process.stdout.write(`${printHuman(checks, summary, meta)}\n`);
  }
  return summary.exitCode;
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
  main().then((code) => { process.exitCode = code | 0; }).catch((e) => {
    process.stderr.write(`verify.mjs 异常: ${(e && e.stack) || e}\n`);
    process.exitCode = 1;
  });
}