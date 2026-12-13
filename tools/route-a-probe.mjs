#!/usr/bin/env node
// Route A probe: read-only bridge capability inventory.
// Never prints tokens or pairing material. Sending requires explicit --send,
// --instance, --session and --text, and is never done to a management session by default.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, health, send } from '../adapters/qoder-bridge.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const args = process.argv.slice(2);
function flag(name) {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true) : null;
}
function outPath() {
  const explicit = flag('--out');
  if (explicit) return path.resolve(String(explicit));
  const stamp = new Date().toISOString().slice(0, 10);
  return path.join(ROOT, 'evidence', `route-a-${stamp}`, 'capabilities.json');
}

const cfg = loadConfig();
const rows = [];
for (const [name, inst] of Object.entries(cfg.instances || {})) {
  const row = {
    instance: name,
    kind: inst.kind || null,
    port: inst.port ?? null,
    pushable: inst.kind !== 'room-only' && inst.port != null,
    health: null,
    api: null,
    executionObserved: false,
    ackSupported: null,
    note: null,
  };
  if (!row.pushable) {
    row.note = 'room-only or no bridge port';
    rows.push(row);
    continue;
  }
  try {
    const h = await health(name, { config: cfg });
    row.health = { ok: !!h.ok, status: h.error ? 'error' : 'ok', error: h.error || null };
    row.api = h.ok && h.health && Array.isArray(h.health.api) ? h.health.api : null;
  } catch (e) {
    row.health = { ok: false, status: 'error', error: String((e && e.message) || e).slice(0, 200) };
  }
  rows.push(row);
}

const doSend = Boolean(flag('--send'));
if (doSend) {
  const instance = flag('--instance');
  const session = flag('--session');
  const text = flag('--text');
  if (!instance || !session || !text) {
    process.stderr.write('--send requires --instance <name> --session <id> --text <literal>; refusing to guess a target\n');
    process.exitCode = 2;
  } else {
    const row = rows.find((x) => x.instance === instance);
    if (!row) {
      process.stderr.write(`unknown instance: ${instance}\n`);
      process.exitCode = 2;
    } else {
      const r = await send(instance, { sessionId: String(session), text: String(text), mode: 'queue', requestId: `route-a-probe-${Date.now()}` }, { config: cfg });
      row.injectResult = {
        ok: !!r.ok,
        via: r.via || null,
        mode: r.mode || null,
        deduped: Boolean(r.deduped),
        steps: r.receipt && r.receipt.steps ? r.receipt.steps : null,
        error: r.error || null,
        executionObserved: false,
        note: 'bridge ok/steps only prove the request was accepted, not that the session executed it',
      };
    }
  }
}

const doc = {
  generatedAt: new Date().toISOString(),
  repo: ROOT,
  configPath: process.env.AGENT_LINK_CONFIG || null,
  note: 'read-only capability matrix; tokens are never included',
  rows,
};
const p = outPath();
fs.mkdirSync(path.dirname(p), { recursive: true });
fs.writeFileSync(p, JSON.stringify(doc, null, 2) + '\n', 'utf8');
process.stdout.write(JSON.stringify({ ok: true, path: p, rows }, null, 2) + '\n');