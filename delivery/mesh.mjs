#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEBOUNCE_MS = 300;
const HEALTH_TIMEOUT_MS = 800;

export const DEFAULT_HOME = process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link');

function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

function writeAtomic(p, obj) {
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, p);
}

function appendEvent(home, ev) {
  const day = new Date().toISOString().slice(0, 10);
  ensureDir(path.join(home, 'log'));
  fs.appendFileSync(path.join(home, 'log', `${day}.jsonl`), JSON.stringify(ev) + '\n');
}

async function defaultProbe(entry) {
  if (entry.kind === 'local-app' && entry.port) {
    const started = Date.now();
    try {
      const r = await fetch(`http://127.0.0.1:${entry.port}/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
      const body = await r.json().catch(() => null);
      return { ok: r.status === 200 && (!body || body.ok !== false), detail: `http ${r.status}`, ms: Date.now() - started, body };
    } catch (e) {
      return { ok: false, detail: `no answer on ${entry.port}: ${String(e.message || e).slice(0, 80)}`, ms: Date.now() - started };
    }
  }
  if (entry.endpointFile) {
    const exists = fs.existsSync(entry.endpointFile);
    return { ok: exists, detail: exists ? 'endpoint file present' : 'endpoint file missing', ms: 0 };
  }
  return { ok: false, detail: 'no probe method', ms: 0 };
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MESH_WATCHES_PATH = path.join(REPO_ROOT, 'config', 'mesh-watches.json');

function expandHome(p) {
  const s = String(p || '');
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2));
  return s;
}

/**
 * 本机要监听哪些实例目录、端口是多少 —— 全部来自 config/mesh-watches.json（不入库）。
 * 没有配置文件就返回空表：空白安装不认识任何实例，等它自己注册，而不是内置我们这几个。
 * 支持 ~ 展开，方便示例配置跨账户使用。
 */
export function defaultWatches() {
  const doc = readJson(MESH_WATCHES_PATH, null);
  const list = doc && Array.isArray(doc.watches) ? doc.watches : [];
  return list
    .filter((w) => w && typeof w.name === 'string' && w.name.trim() && typeof w.dir === 'string' && w.dir.trim())
    .map((w) => ({
      name: w.name.trim(),
      dir: expandHome(w.dir),
      kind: w.kind === 'file' ? 'file' : 'local-app',
      ...(Number.isInteger(w.port) ? { port: w.port } : {}),
      ...(w.endpointFile ? { endpointFile: expandHome(w.endpointFile) } : {}),
    }));
}

/**
 * 事件驱动状态机：没有任何周期任务。
 * 只有 fs 事件、报到文件变化、或启动这一次，才会触发一次探测。
 */
export function createMesh({ home = DEFAULT_HOME, watches = defaultWatches(), probe = defaultProbe } = {}) {
  ensureDir(home);
  const statePath = path.join(home, 'state.json');
  const registryPath = path.join(home, 'registry.json');
  const state = { updatedAt: null, instances: {} };
  let registry = readJson(registryPath, { instances: {} }).instances || {};
  const watchers = [];
  const pending = new Map();
  let closed = false;

  function persist() {
    state.updatedAt = new Date().toISOString();
    writeAtomic(statePath, state);
  }

  async function refresh(name, reason) {
    if (closed) return null;
    const base = watches.find((w) => w.name === name) || { name };
    const entry = { ...base, ...(registry[name] || {}) };
    const result = await probe(entry, reason);
    const now = new Date().toISOString();
    const prev = state.instances[name];
    const next = result.ok ? 'ALIVE' : (prev && prev.state === 'ALIVE' ? 'DEGRADED' : 'DEAD');
    state.instances[name] = {
      state: next,
      lastEventAt: now,
      lastDetail: result.detail || null,
      ms: result.ms ?? null,
      kind: entry.kind || null,
      port: entry.port ?? null,
    };
    persist();
    appendEvent(home, { at: now, instance: name, reason, from: prev && prev.state, to: next, detail: result.detail || null });
    return state.instances[name];
  }

  function schedule(name, reason) {
    if (closed) return;
    if (pending.has(name)) { pending.get(name).reasons.push(reason); return; }
    const slot = { reasons: [reason], timer: null };
    slot.timer = setTimeout(() => {
      pending.delete(name);
      refresh(name, slot.reasons.join('+'));
    }, DEBOUNCE_MS);
    pending.set(name, slot);
  }

  function watchDir(w) {
    let target = w.dir;
    if (!fs.existsSync(target)) {
      // 目录还没建出来：挂父目录，等它出现；仍然是事件，不是轮询
      target = path.dirname(target);
      if (!fs.existsSync(target)) return;
    }
    try {
      const watcher = fs.watch(target, { persistent: true }, (eventType, filename) => {
        if (!filename) return schedule(w.name, `fs:${eventType}`);
        const abs = path.join(target, String(filename));
        if (target !== w.dir && path.resolve(abs) !== path.resolve(w.dir) && !path.resolve(w.dir).startsWith(path.resolve(abs))) return;
        schedule(w.name, `fs:${eventType}`);
      });
      watchers.push(watcher);
    } catch { /* 目录不可监视：该实例只能等报到事件 */ }
  }

  // E1 报到：registry.json 由适配器 / link report 写入；只认这个文件名，避免自己的 state.json 触发自己
  function watchRegistryFile() {
    try {
      const w = fs.watch(home, { persistent: true }, (eventType, filename) => {
        if (!filename || String(filename) !== 'registry.json') return;
        registry = readJson(registryPath, { instances: {} }).instances || {};
        const names = new Set([...watches.map((x) => x.name), ...Object.keys(registry)]);
        for (const n of names) schedule(n, 'registry');
      });
      watchers.push(w);
    } catch { /* 目录不可监视：只靠启动那一次 */ }
  }

  return {
    async start() {
      // 启动这一次=一次事件（不是周期）
      for (const w of watches) watchDir(w);
      watchRegistryFile();
      const names = new Set([...watches.map((w) => w.name), ...Object.keys(registry)]);
      await Promise.all([...names].map((n) => refresh(n, 'startup')));
      return state;
    },
    stop() {
      closed = true;
      for (const w of watchers) { try { w.close(); } catch { /* 已关 */ } }
      for (const slot of pending.values()) clearTimeout(slot.timer);
      pending.clear();
    },
    state: () => state,
    refresh,
    schedule,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const mesh = createMesh();
  process.stdout.write(`[mesh] watching ${defaultWatches().length} endpoints, zero timers\n`);
  process.on('SIGINT', () => { mesh.stop(); process.exit(0); });
  mesh.start().then((s) => process.stdout.write(JSON.stringify(s, null, 2) + '\n'));
}
