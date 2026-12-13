import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { listPeers, registryPath } from '#core/registry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, 'fixtures', 'register-one.mjs');

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-lock-'));
  const prev = process.env.AGENT_LINK_HOME;
  process.env.AGENT_LINK_HOME = home;
  t.after(() => {
    if (prev === undefined) delete process.env.AGENT_LINK_HOME;
    else process.env.AGENT_LINK_HOME = prev;
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* Windows 句柄未释放 */ }
  });
  return home;
}

function run(name, home) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [FIXTURE, name], {
      env: { ...process.env, AGENT_LINK_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}: ${err}`))));
    p.on('error', reject);
  });
}

test('并发自注册：8 个进程同时写，一个不丢、JSON 不坏、无残留锁/tmp', async (t) => {
  const home = tempHome(t);
  const names = Array.from({ length: 8 }, (_, i) => `inst-${i}`);
  await Promise.all(names.map((n) => run(n, home)));

  const raw = fs.readFileSync(registryPath(), 'utf8');
  const parsed = JSON.parse(raw);
  assert.equal(Object.keys(parsed.instances).length, 8, '8 条都在');

  const peers = listPeers();
  const got = peers.peers.map((p) => p.name).sort();
  assert.deepEqual(got, [...names].sort());
  for (const p of peers.peers) assert.equal(p.source, 'mcp-register');

  const leftovers = fs.readdirSync(home).filter((f) => f.endsWith('.tmp') || f.endsWith('.lock'));
  assert.deepEqual(leftovers, [], '锁和临时文件都已清理');
});

test('同名并发自注册：最后一条完整覆盖，不出现半截 JSON', async (t) => {
  const home = tempHome(t);
  await Promise.all(Array.from({ length: 6 }, () => run('same-name', home)));
  const parsed = JSON.parse(fs.readFileSync(registryPath(), 'utf8'));
  assert.equal(parsed.instances['same-name'].source, 'mcp-register');
  assert.ok(parsed.instances['same-name'].reportedAt);
});