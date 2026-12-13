#!/usr/bin/env node
// 服务状态与控制。存在的理由：托盘图标在 Windows 上会被折叠，用户关掉窗口后
// 既看不到界面也不知道进程在不在——「状态不可知」本身就是设计错误。
// 这个脚本只回答三个问题：在不在跑、怎么启动、怎么停掉。
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const SERVICES = [
  ['client', 8780, '/'],
  ['panel', 18890, '/api/index'],
  ['hub', 18891, '/health'],
];

function probe(port, timeoutMs = 700) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const fin = (v) => { if (done) return; done = true; try { sock.destroy(); } catch { /* */ } resolve(v); };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => fin(true));
    sock.once('timeout', () => fin(false));
    sock.once('error', () => fin(false));
  });
}

async function snapshot() {
  const rows = [];
  for (const [name, port] of SERVICES) rows.push({ name, port, up: await probe(port) });
  const up = rows.filter((r) => r.up).length;
  return { rows, up, state: up === 0 ? 'stopped' : (up === rows.length ? 'running' : 'partial') };
}

function resolveNode() {
  const cands = [
    process.env.AGENT_LINK_NODE,
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
    process.execPath,
  ].filter(Boolean);
  for (const c of cands) { try { if (fs.existsSync(c)) return c; } catch { /* */ } }
  return process.execPath;
}

function runService(args) {
  const node = resolveNode();
  // detached + ignore + unref：服务必须是独立进程。
  // 之前用 stdio:'inherit' 且没 detached，等于把服务绑在 cmd 窗口上——
  // 用户关掉黑框，服务跟着死。这就是「按提示启动了、一会儿又全没了」的根因。
  const child = spawn(node, [path.join(REPO, 'service.mjs'), ...args], {
    cwd: REPO, stdio: 'ignore', windowsHide: true, detached: true, env: { ...process.env },
  });
  child.unref();
  return child.pid;
}

async function waitFor(predicate, timeoutMs = 20000, stepMs = 400) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return predicate();
}

function line(label, text) {
  const pad = ' '.repeat(Math.max(1, 12 - label.length * 2));
  console.log(`  ${label}${pad}${text}`);
}

async function printStatus() {
  const s = await snapshot();
  console.log('');
  console.log('  Agent Link 服务状态');
  console.log('  ' + '-'.repeat(46));
  for (const r of s.rows) {
    line(r.name, (r.up ? '在线  ' : '离线  ') + '127.0.0.1:' + r.port);
  }
  console.log('  ' + '-'.repeat(46));
  if (s.state === 'running') console.log('  结论：全部在线，界面可以打开。');
  else if (s.state === 'stopped') console.log('  结论：没在跑。双击「Agent Link 启动」即可。');
  else console.log('  结论：部分在线。双击「Agent Link 重启」可修好。');
  console.log('');
  return s;
}

const cmd = String(process.argv[2] || 'status').toLowerCase();

if (cmd === 'status') {
  await printStatus();
} else if (cmd === 'start') {
  const s0 = await snapshot();
  if (s0.state === 'running') { console.log('\n  已经在跑。\n'); process.exit(0); }
  console.log('\n  正在启动…');
  runService(['start']);
  await waitFor(async () => (await snapshot()).state === 'running', 25000);
  await printStatus();
} else if (cmd === 'stop') {
  console.log('\n  正在停止…');
  runService(['stop']);
  await waitFor(async () => (await snapshot()).state === 'stopped', 15000);
  await printStatus();
} else if (cmd === 'restart') {
  console.log('\n  正在重启…');
  runService(['restart']);
  await waitFor(async () => (await snapshot()).state === 'running', 25000);
  await printStatus();
} else {
  console.log('用法：node ops/control.mjs [status|start|stop|restart]');
}
