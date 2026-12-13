// 面板自愈：会话启动时确保端口有东西在听，没有就拉起来。
//
// 设计前提（别在这里退化成“让进程永生”）：
//   面板是给人看的，agent 会话活着时才需要它实时；会话不在的场景交给单文件快照。
//   进程活不过会话是环境事实，不掩盖、不假装。
import net from 'node:net';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_PORT = Number(process.env.PANEL_PORT || 18890);
// 本模块在 ops/ 下：HERE 是模块目录，仓库根是上一层
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

function probe(port, timeoutMs = 600) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* 已关闭 */ }
      resolve(v);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

export async function ensurePanel({ port = DEFAULT_PORT, waitMs = 3000 } = {}) {
  if (await probe(port)) return { ok: true, started: false, port };
  const entry = path.join(REPO_ROOT, 'panel', 'server.mjs');
  try {
    const child = spawn(process.execPath, [entry], {
      cwd: REPO_ROOT,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, PANEL_PORT: String(port) },
    });
    child.unref();
  } catch (e) {
    return { ok: false, started: false, port, error: String((e && e.message) || e) };
  }
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
    if (await probe(port)) return { ok: true, started: true, port };
  }
  return { ok: false, started: true, port, error: '拉起后端口仍不通' };
}
