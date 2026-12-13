import { spawn } from 'node:child_process';
import path from 'node:path';

export const DEFAULT_CLI = process.env.WB_CLI
  || 'F:/Workbuddy/resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs';

function runCli(args, { timeoutMs = 120000, exec = defaultExec } = {}) {
  return new Promise((resolve) => {
    // 兼容回调式与 Promise 式两种执行器（测试里用后者更顺手）
    const maybe = exec(args, { timeoutMs }, resolve);
    if (maybe && typeof maybe.then === 'function') {
      maybe.then(resolve, (e) => resolve({ code: -1, killed: false, stdout: '', stderr: String((e && e.message) || e) }));
    }
  });
}

function defaultExec(args, { timeoutMs }, done) {
  const p = spawn(process.execPath, args, { windowsHide: true });
  let out = '', err = '';
  let killed = false;
  const t = setTimeout(() => { killed = true; p.kill(); }, timeoutMs);
  p.stdout.on('data', (d) => { out += d.toString('utf8'); });
  p.stderr.on('data', (d) => { err += d.toString('utf8'); });
  p.on('close', (code) => {
    clearTimeout(t);
    done({ code, killed, stdout: out, stderr: err });
  });
  p.on('error', (e) => { clearTimeout(t); done({ code: -1, killed, spawnError: String(e.code || e.message || e), stdout: out, stderr: String(e.message || e) }); });
}

/**
 * 用 WorkBuddy 自带的无头 CLI 起一轮。
 * 这是"我们叫醒它"的唯一正路：不走 GUI、不碰凭据存储。
 * 当前阻塞：CLI 需要先登录（AUTH_REQUIRED），登录后本函数即可用。
 */
export async function sendViaCli(text, { resume, sessionId, continueRecent = false, timeoutMs = 120000, cli = DEFAULT_CLI } = {}, opts = {}) {
  if (!text || !String(text).trim()) return { ok: false, delivered: false, deliveryState: 'not_sent', code: 'BLOCKED', reason: 'bad_input', message: 'text required', next: '传一段正文' };
  const args = [cli, '-p', String(text), '--output-format', 'json'];
  if (resume) args.push('--resume', String(resume));
  else if (sessionId) args.push('--session-id', String(sessionId));
  else if (continueRecent) args.push('--continue');

  const started = Date.now();
  const r = await runCli(args, { timeoutMs, ...opts });
  const ms = Date.now() - started;
  const combined = `${r.stdout}\n${r.stderr}`;

  // 起进程后超时：对端可能已经收到并开跑，结果未知，不许再换通道重投。
  if (r.killed) {
    return { ok: false, delivered: false, deliveryState: 'unknown', code: 'TIMEOUT', reason: 'killed_after_spawn', message: `CLI 超过 ${timeoutMs} ms 未返回`, next: 'CLI 可能已起轮：先核对 WorkBuddy 会话，不要自动重投', ms };
  }
  // 进程根本没起来 / 未登录：确定没送出，可以安全 fallback。
  if (r.spawnError) {
    return { ok: false, delivered: false, deliveryState: 'not_sent', code: 'NO_CHANNEL', reason: 'spawn_failed', message: `CLI 无法启动：${r.spawnError}`, next: `确认 CLI 路径可执行（当前 ${cli}）`, ms };
  }
  if (/Authentication required|Please use \/login/i.test(combined)) {
    return { ok: false, delivered: false, deliveryState: 'not_sent', code: 'AUTH_REQUIRED', reason: 'not_logged_in', message: 'CLI 未登录', next: '在终端运行 codebuddy 并 /login（一次性），或设置 CODEBUDDY_API_KEY', ms };
  }
  // 非零退出无法区分"拒收"与"跑了一半才崩"，保守记 unknown。
  if (r.code !== 0) {
    return { ok: false, delivered: false, deliveryState: 'unknown', code: 'BLOCKED', reason: 'exit_nonzero', message: combined.trim().slice(0, 300), next: '看 CLI 输出定位；本条结果未知，不会自动重投', ms };
  }

  let reply = r.stdout.trim();
  let parsed = null;
  try { parsed = JSON.parse(reply); } catch { /* 非 JSON 就按文本返回 */ }
  const session = parsed && (parsed.session_id || parsed.sessionId) || null;
  const textOut = parsed && (parsed.result || parsed.text || parsed.response) || reply;
  return { ok: true, delivered: true, deliveryState: 'confirmed', via: 'wb-cli', reply: textOut, sessionId: session, ms, raw: parsed || undefined };
}
