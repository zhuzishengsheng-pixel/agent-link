import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stopMailWaker } from '../service.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAIL_WAKER = path.join(REPO, 'delivery', 'mail-waker.mjs');
const TIMER_BIN = path.join(REPO, 'bin', 'agent-link-timer.exe');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, timeoutMs = 10000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = fn();
    if (value) return value;
    await sleep(50);
  }
  throw new Error(`timeout after ${timeoutMs}ms`);
}

function readJsonl(file) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e && e.code === 'EPERM'); }
}

test('mail-waker: Rust metadata timer detects a new mail and triggers one wake', async () => {
  assert.equal(fs.existsSync(TIMER_BIN), true, `missing ${TIMER_BIN}; run tools/build-agent-link-timer.ps1`);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-waker-timer-'));
  const audit = path.join(home, 'log', 'mail-waker-audit.jsonl');
  const delivery = path.join(home, 'log', 'delivery.jsonl');
  fs.mkdirSync(path.join(home, 'mailbox'), { recursive: true });
  fs.mkdirSync(path.join(home, 'log'), { recursive: true });
  fs.writeFileSync(path.join(home, 'bridge-config.json'), JSON.stringify({
    instances: {
      'test-self': { kind: 'local-app', port: 1 },
      'peer-a': { kind: 'local-app', port: 2 },
    },
  }, null, 2));

  const child = spawn(process.execPath, [MAIL_WAKER], {
    cwd: REPO,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      AGENT_LINK_HOME: home,
      AGENT_LINK_SELF: 'test-self',
      AGENT_LINK_MAIL_WAKER_DRY_RUN: '1',
      AGENT_LINK_TIMER: '1',
      AGENT_LINK_TIMER_BIN: TIMER_BIN,
      AGENT_LINK_TIMER_INTERVAL_MS: '50',
      AGENT_LINK_MAIL_WAKER_DEBOUNCE_MS: '100',
    },
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d.toString('utf8'); });
  child.stderr.on('data', (d) => { out += d.toString('utf8'); });

  try {
    await waitFor(() => readJsonl(audit).some((e) => e.action === 'start'));
    await waitFor(() => readJsonl(audit).some((e) => e.action === 'timer-start'));
    await waitFor(() => readJsonl(audit).some((e) => e.action === 'timer-baseline'));
    fs.appendFileSync(path.join(home, 'mailbox', 'peer-a.jsonl'), JSON.stringify({
      from: 'sender', to: 'peer-a', text: 'timer-1', at: '2026-01-01T00:00:01Z',
    }) + '\n');
    await waitFor(() => readJsonl(audit).some((e) => e.action === 'timer-change'));
    await waitFor(() => readJsonl(delivery).some((e) => e.evt === 'woke' && e.to === 'peer-a'));
  } catch (e) {
    console.error('AUDIT', JSON.stringify(readJsonl(audit), null, 2));
    console.error('DELIVERY', JSON.stringify(readJsonl(delivery), null, 2));
    console.error('MAILBOX', fs.readFileSync(path.join(home, 'mailbox', 'peer-a.jsonl'), 'utf8'));
    console.error('OUT', out);
    throw e;
  } finally {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('service stopMailWaker: Windows tree kill leaves no timer orphan', async () => {
  assert.equal(fs.existsSync(TIMER_BIN), true, `missing ${TIMER_BIN}; run tools/build-agent-link-timer.ps1`);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-waker-timer-stop-'));
  const audit = path.join(home, 'log', 'mail-waker-audit.jsonl');
  fs.mkdirSync(path.join(home, 'mailbox'), { recursive: true });
  fs.mkdirSync(path.join(home, 'log'), { recursive: true });
  fs.writeFileSync(path.join(home, 'bridge-config.json'), JSON.stringify({ instances: {} }, null, 2));

  const child = spawn(process.execPath, [MAIL_WAKER], {
    cwd: REPO,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      AGENT_LINK_HOME: home,
      AGENT_LINK_SELF: 'test-self',
      AGENT_LINK_MAIL_WAKER_DRY_RUN: '1',
      AGENT_LINK_TIMER: '1',
      AGENT_LINK_TIMER_BIN: TIMER_BIN,
      AGENT_LINK_TIMER_INTERVAL_MS: '1000',
    },
  });
  const prevHome = process.env.AGENT_LINK_HOME;
  const prevWaker = process.env.AGENT_LINK_MAIL_WAKER;
  try {
    await waitFor(() => readJsonl(audit).some((e) => e.action === 'timer-start'));
    const timerPid = readJsonl(audit).find((e) => e.action === 'timer-start').pid;
    assert.equal(alive(child.pid), true);
    assert.equal(alive(timerPid), true);
    process.env.AGENT_LINK_HOME = home;
    process.env.AGENT_LINK_MAIL_WAKER = '1';
    const res = await stopMailWaker();
    assert.equal(res.state, 'stopped', JSON.stringify(res));
    await waitFor(() => !alive(child.pid) && !alive(timerPid));
  } finally {
    if (prevHome == null) delete process.env.AGENT_LINK_HOME; else process.env.AGENT_LINK_HOME = prevHome;
    if (prevWaker == null) delete process.env.AGENT_LINK_MAIL_WAKER; else process.env.AGENT_LINK_MAIL_WAKER = prevWaker;
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    fs.rmSync(home, { recursive: true, force: true });
  }
});