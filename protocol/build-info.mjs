// 进程构建自证：正在跑的服务到底是哪一版代码。
//
// 为什么必须有：MCP 不会热加载。改了代码不重启，进程继续用旧逻辑回答，
// 任何人（包括写代码的人）都会以为改动已生效。今晚就发生过一次：bootstrap 返回还是旧结构。
// 这条不靠文档提醒，靠进程内记录 + 现读仓库 HEAD 对比，不一致就是 stale。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..');

function readVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version || null; }
  catch { return null; }
}

/** 仓库当前 HEAD；读不到就是 null，不猜。 */
export function repoHeadNow() {
  try {
    const r = spawnSync('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 1500, windowsHide: true });
    return r.status === 0 && String(r.stdout || '').trim() ? String(r.stdout).trim() : null;
  } catch { return null; }
}

// 模块加载即进程（或 CLI 单次执行）启动时刻：这两个值在进程生命周期内不变。
export const BUILD = Object.freeze({
  version: readVersion(),
  repoHead: repoHeadNow(),
  loadedAt: new Date().toISOString(),
});

/**
 * stale = 进程加载时的 HEAD ≠ 仓库当前 HEAD。
 * CLI 每次都是新进程，通常不会 stale；常驻服务（hub）改了代码不重启，一定 stale。
 */
export function buildStatus({ headNow = repoHeadNow() } = {}) {
  const stale = Boolean(BUILD.repoHead && headNow && BUILD.repoHead !== headNow);
  return {
    version: BUILD.version,
    loadedAt: BUILD.loadedAt,
    repoHead: BUILD.repoHead,
    repoHeadNow: headNow,
    stale,
    note: stale
      ? '运行中的服务加载的是旧代码（进程内 HEAD ≠ 仓库当前 HEAD）：重启服务后新行为才生效'
      : null,
  };
}
