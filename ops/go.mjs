#!/usr/bin/env node
// 唯一入口：双击就能用。做三件事，按顺序，每步都给出确定结果：
//   1. 杀掉残留的客户端进程（旧壳关窗后藏在后台，会让「再双击」看起来没反应）
//   2. 保证服务在跑（client/panel/hub 三端口）
//   3. 打开客户端窗口
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const SHELL = process.env.AGENT_LINK_SHELL || 'D:\\AgentLink';

function probe(port, timeoutMs = 600) {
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

async function waitPort(port, timeoutMs = 25000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await probe(port)) return true;
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

function killLeftoverShell() {
  try {
    execFileSync('taskkill', ['/IM', 'electron.exe', '/F'], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false; // 没有残留时会非零退出，正常
  }
}

function startServices() {
  const node = process.env.AGENT_LINK_NODE || process.execPath;
  const child = spawn(node, [path.join(REPO, 'service.mjs'), 'start'], {
    cwd: REPO, stdio: 'ignore', windowsHide: true, detached: true, env: { ...process.env },
  });
  child.unref();
}

function openClient() {
  const exe = path.join(SHELL, 'node_modules', 'electron', 'dist', 'electron.exe');
  if (!fs.existsSync(exe)) {
    console.log('');
    console.log('  找不到客户端程序：' + exe);
    console.log('  先在上面那个文件夹里执行 npm install。');
    return false;
  }
  const child = spawn(exe, [SHELL], {
    cwd: SHELL, stdio: 'ignore', windowsHide: false, detached: true,
  });
  child.unref();
  return true;
}

console.log('');
console.log('  Agent Link');

const already = await probe(8780);
if (already) {
  console.log('  服务已在跑。');
} else {
  console.log('  服务没在跑，正在启动…');
  startServices();
  const ok = await waitPort(8780);
  console.log(ok ? '  服务已启动。' : '  服务没起来——双击「Agent Link 停止」再试一次，或看它的报错。');
  if (!ok) { console.log(''); process.exit(1); }
}

const killed = killLeftoverShell();
if (killed) console.log('  已清理上一个藏在后台的窗口。');

if (openClient()) console.log('  正在打开界面…');
console.log('');
setTimeout(() => process.exit(0), 300);
