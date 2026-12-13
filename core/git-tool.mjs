// Resolve a real Git executable without depending on an interactive shell PATH.
// Configuration: AGENT_LINK_GIT (absolute executable) or AGENT_LINK_GIT_CONFIG (JSON file),
// optionally {"version":1,"path":"...","searchPaths":["..."]}. Extra directories are portable configuration.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WINDOWS_NAMES = process.platform === 'win32' ? ['git.exe', 'git.cmd', 'git.bat'] : ['git'];
const PLACEHOLDERS = new Set(['', 'anonymous', 'anon', 'unknown', 'none', 'null', 'undefined', 'n/a']);

function failure(code, message, extra = {}) {
  return { available: false, code, message, executable: null, source: null, ...extra };
}

function isExecutable(file) {
  try { return fs.statSync(file).isFile() && (process.platform !== 'win32' || /\.(exe|cmd|bat)$/i.test(file)); } catch { return false; }
}

function configOf(env) {
  const explicit = env.AGENT_LINK_GIT_CONFIG;
  const file = explicit ? path.resolve(explicit) : null;
  if (!file || !fs.existsSync(file)) return { config: null, path: file, error: file ? 'unreadable' : null };
  try {
    const config = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!config || config.version !== 1 || (config.path !== undefined && typeof config.path !== 'string')) throw new Error('version/path invalid');
    if (config.searchPaths !== undefined && (!Array.isArray(config.searchPaths) || config.searchPaths.some((p) => typeof p !== 'string'))) throw new Error('searchPaths invalid');
    return { config, path: file, error: null };
  } catch (e) { return { config: null, path: file, error: String(e.message || e) }; }
}

function searchDir(dir) {
  for (const name of WINDOWS_NAMES) {
    const candidate = path.join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function toolManagedRoots(env) {
  const roots = [];
  // Derive locations from the executing application; do not embed usernames or machine paths.
  const execBase = path.dirname(process.execPath);
  roots.push(execBase, path.resolve(execBase, '..'));
  const qoderBin = env.QODER_BIN || env.QODER_HOME;
  if (qoderBin) roots.push(path.resolve(qoderBin));
  roots.push(path.join(os.homedir(), '.qoder'), path.join(os.homedir(), '.qoder-cn'));
  const extra = String(env.AGENT_LINK_GIT_PATHS || '').split(path.delimiter).map((s) => s.trim()).filter(Boolean);
  roots.push(...extra.map((p) => path.resolve(p.replace(/^~(?=$|[\\/])/, os.homedir()))));
  return roots;
}

export function resolveGit({ env = process.env, probe = true } = {}) {
  const explicit = String(env.AGENT_LINK_GIT || '').trim();
  const cfg = configOf(env);
  if (cfg.error) return failure('GIT_CONFIG_INVALID', `Git 配置读不了：${cfg.path}（${cfg.error}）`, { configPath: cfg.path });
  const candidates = [];
  if (explicit) candidates.push({ file: path.resolve(explicit.replace(/^~(?=$|[\\/])/, os.homedir())), source: 'AGENT_LINK_GIT' });
  if (cfg.config && cfg.config.path) candidates.push({ file: path.resolve(cfg.config.path.replace(/^~(?=$|[\\/])/, os.homedir())), source: cfg.path });
  const searchPaths = [
    ...String(env.PATH || '').split(path.delimiter).map((s) => s.trim()).filter(Boolean),
    ...(cfg.config && cfg.config.searchPaths || []),
    ...toolManagedRoots(env).flatMap((root) => [
      root,
      path.join(root, 'git', 'bin'), path.join(root, 'git', 'cmd'), path.join(root, 'git', 'mingw64', 'bin'),
      path.join(root, 'bin', 'git', 'bin'), path.join(root, 'bin', 'git', 'cmd'), path.join(root, 'bin', 'git', 'mingw64', 'bin'),
      path.join(root, 'PortableGit', 'bin'), path.join(root, 'Git', 'bin'),
    ]),
  ];
  for (const dir of searchPaths) candidates.push({ file: searchDir(dir), source: dir });
  const executable = candidates.find((c) => c.file && isExecutable(c.file));
  if (!executable) {
    return failure('GIT_NOT_FOUND', '没有找到可执行的 Git；设置 AGENT_LINK_GIT 或 AGENT_LINK_GIT_CONFIG', {
      searched: candidates.filter((c) => c.file).map((c) => c.file).slice(0, 40), configPath: cfg.path,
    });
  }
  const out = { available: true, executable: executable.file, source: executable.source, configPath: cfg.path, version: null, probe: null };
  if (probe) {
    try {
      const r = spawnSync(executable.file, ['--version'], { windowsHide: true, shell: false, encoding: 'utf8', timeout: 5000 });
      out.probe = { code: r.status, signal: r.signal, error: r.error ? String(r.error.message || r.error) : null };
      out.version = r.status === 0 ? String(r.stdout || '').trim() : null;
      if (r.error) out.available = false;
      if (r.status !== 0 && !r.error) out.available = false;
      if (!out.available) return { ...out, code: 'GIT_PROBE_FAILED', message: 'Git 可执行文件存在但 --version 失败' };
    } catch (e) { return { ...out, available: false, code: 'GIT_PROBE_FAILED', message: String(e.message || e) }; }
  }
  return out;
}

export function gitSpawnSpec(args, { cwd, env = process.env, timeoutMs = 15000, input = undefined } = {}) {
  const r = resolveGit({ env, probe: false });
  if (!r.available) return { ok: false, error: r };
  return { ok: true, command: r.executable, args, options: { cwd, windowsHide: true, shell: false, encoding: 'utf8', timeout: timeoutMs, ...(input !== undefined ? { input } : {}) }, git: r };
}

export function gitAvailable(env = process.env) { return resolveGit({ env }); }

/** Always resolves to a structured result; no shell and no dependency on inherited PATH alone. */
export function runGit(args, { cwd, env = process.env, timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    const spec = gitSpawnSpec(args, { cwd, env, timeoutMs });
    if (!spec.ok) {
      resolve({ code: -1, stdout: '', stderr: spec.error.message, spawnError: true, gitResolution: spec.error });
      return;
    }
    let child;
    try { child = spawn(spec.command, args, spec.options); }
    catch (e) { resolve({ code: -1, stdout: '', stderr: String(e.message || e), spawnError: true, gitResolution: spec.git }); return; }
    let stdout = '', stderr = '', done = false;
    const finish = (r) => { if (done) return; done = true; if (timer) clearTimeout(timer); resolve({ ...r, gitResolution: spec.git }); };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* already exited */ } finish({ code: -2, stdout, stderr: `${stderr} timeout after ${timeoutMs}ms`.trim(), timedOut: true }); }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (e) => finish({ code: -1, stdout: '', stderr: String(e.message || e), spawnError: true }));
    child.on('close', (code) => finish({ code, stdout, stderr }));
  });
}
