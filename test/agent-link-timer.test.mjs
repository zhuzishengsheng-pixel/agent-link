import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(REPO, 'bin', 'agent-link-timer.exe');

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(BIN, args, { windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('close', (code) => {
      const lines = out.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
      resolve({ code, out, err, ticks: lines });
    });
  });
}

test('Rust timer: interval ticks are JSON, ordered, and terminate by max-ticks', async () => {
  assert.equal(fs.existsSync(BIN), true, `missing ${BIN}; run tools/build-agent-link-timer.ps1`);
  const r = await run(['--interval-ms', '40', '--max-ticks', '3']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.ticks.length, 3);
  assert.deepEqual(r.ticks.map((x) => x.seq), [1, 2, 3]);
  assert.ok(r.ticks.every((x) => x.type === 'tick' && x.intervalMs === 40 && Number.isInteger(x.epochMs)));
});

test('Rust timer: --once emits one tick', async () => {
  const r = await run(['--once', '--interval-ms', '10']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.ticks.length, 1);
  assert.equal(r.ticks[0].seq, 1);
});

test('Rust timer: bad argument exits non-zero', async () => {
  const r = await run(['--interval-ms', 'nope']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /invalid interval-ms/);
});

test('Rust timer: --watch-dir reads metadata only and emits state then change', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-timer-watch-'));
  try {
    const child = spawn(BIN, ['--watch-dir', dir, '--interval-ms', '40', '--max-ticks', '2'], { windowsHide: true });
    let buffer = '';
    let wrote = false;
    const events = [];
    const closed = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve(code));
    });
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const index = buffer.indexOf('\n');
        if (index < 0) break;
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        events.push(JSON.parse(line));
        if (events.length === 1 && !wrote) {
          wrote = true;
          fs.writeFileSync(path.join(dir, 'mail.jsonl'), '{"seq":1}\n');
        }
      }
    });
    const code = await closed;
    assert.equal(code, 0);
    assert.equal(events.length, 2);
    assert.equal(events[0].type, 'state');
    assert.equal(events[0].exists, true);
    assert.equal(events[0].files, 0);
    assert.equal(events[1].type, 'change');
    assert.equal(events[1].files, 1);
    assert.ok(events[1].bytes >= 8);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Rust timer: --watch-file stays silent when metadata does not change', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-timer-file-'));
  const file = path.join(dir, 'mail.jsonl');
  fs.writeFileSync(file, 'one\n');
  try {
    const r = await run(['--watch-file', file, '--interval-ms', '30', '--once']);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.ticks.length, 1);
    assert.equal(r.ticks[0].type, 'state');
    assert.equal(r.ticks[0].files, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});