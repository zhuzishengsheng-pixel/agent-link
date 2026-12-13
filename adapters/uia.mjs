import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SCRIPT = path.join(HERE, '..', 'uia', 'observe.ps1');

const fail = (code, message, next) => ({ ok: false, code, message, next: next || null });

function defaultRun(args, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    const ps = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, ...args], { windowsHide: true });
    const out = [];
    const err = [];
    let killed = false;
    const timer = setTimeout(() => { killed = true; ps.kill(); }, timeoutMs);
    ps.stdout.on('data', (d) => out.push(d));
    ps.stderr.on('data', (d) => err.push(d));
    ps.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, killed, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8') });
    });
    ps.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, killed, stdout: Buffer.alloc(0), stderr: String(e.message || e) }); });
  });
}

function parseJson(buf) {
  const text = buf.toString('utf8').replace(/^\uFEFF/, '').trim();
  try { return { ok: true, data: JSON.parse(text) }; } catch (e) { return { ok: false, error: String(e.message), text }; }
}

async function run(args, opts = {}) {
  const runImpl = opts.runImpl || defaultRun;
  const r = await runImpl(args, opts);
  if (r.killed) return fail('TIMEOUT', 'UIA 读取超时（窗口可能无响应）', '确认目标窗口没有卡死；必要时先最小化再恢复');
  const parsed = parseJson(r.stdout);
  if (!parsed.ok) {
    return fail('BLOCKED', `UIA 输出不是 JSON（exit=${r.code}）`, parsed.text.slice(0, 160) || r.stderr.slice(0, 160));
  }
  const d = parsed.data;
  if (!d.ok) return fail(d.code || 'BLOCKED', d.message || 'uia failed', d.code === 'WINDOW_NOT_VISIBLE' ? '窗口最小化或不可见；不做事，不假装成功' : '确认窗口标题');
  return { ok: true, data: d };
}

export async function observe({ titleLike, max = 300 } = {}, opts = {}) {
  if (!titleLike) return fail('BLOCKED', 'titleLike required', '例如 --title "Qoder CN"');
  return run(['-TitleLike', titleLike, '-Max', String(max), '-Action', 'observe'], opts);
}

// 中文不能走命令行参数（会被控制台代码页吃掉），所以取全量、在 Node 侧过滤。
export async function find({ titleLike, nameLike, max = 2000 } = {}, opts = {}) {
  if (!titleLike || !nameLike) return fail('BLOCKED', 'titleLike and nameLike required', '例如 --title "Qoder CN" --name "发送任务消息"');
  const r = await run(['-TitleLike', titleLike, '-Max', String(max), '-Action', 'observe'], opts);
  if (!r.ok) return r;
  const needle = String(nameLike).toLowerCase();
  const found = (r.data.items || []).filter((i) => String(i.name || '').toLowerCase().includes(needle)).slice(0, 5);
  return { ok: true, data: { ...r.data, action: 'find', nameLike, found } };
}
