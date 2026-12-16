// 保留策略（30 天）：超期批次/事件按 at 过期、manifests 按 mtime 过期；期内保留；坏行不静默丢。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTempDir } from './helpers/temp-dir.mjs';
import { pruneLedger, fileEventsRetentionDays } from '#tree/file-events.mjs';

const DAY = 24 * 3600 * 1000;

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'al-fe-ret-'));
  t.after(() => removeTempDir(home));
  const dir = path.join(home, 'agent-file-events');
  fs.mkdirSync(path.join(dir, 'manifests'), { recursive: true });
  return { home, dir };
}

test('保留：40 天前的批次/事件/manifest 被清；5 天前的保留', (t) => {
  const { home, dir } = fixture(t);
  const oldAt = new Date(Date.now() - 40 * DAY).toISOString();
  const newAt = new Date(Date.now() - 5 * DAY).toISOString();
  fs.writeFileSync(path.join(dir, 'events.jsonl'),
    [JSON.stringify({ at: oldAt, eventId: 'old-e' }), JSON.stringify({ at: newAt, eventId: 'new-e' })].join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'batches.jsonl'),
    [JSON.stringify({ at: oldAt, batchId: 'old-b' }), JSON.stringify({ at: newAt, batchId: 'new-b' })].join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'manifests', 'old.json'), '{}');
  fs.writeFileSync(path.join(dir, 'manifests', 'new.json'), '{}');
  const oldDate = new Date(Date.now() - 40 * DAY);
  fs.utimesSync(path.join(dir, 'manifests', 'old.json'), oldDate, oldDate);

  const r = pruneLedger({ home });
  assert.equal(r.ok, true);
  assert.equal(r.days, 30);
  assert.equal(r.removedEvents, 1);
  assert.equal(r.removedBatches, 1);
  assert.equal(r.removedManifests, 1);
  const ev = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8');
  assert.match(ev, /new-e/);
  assert.doesNotMatch(ev, /old-e/);
  assert.equal(fs.existsSync(path.join(dir, 'manifests', 'old.json')), false);
  assert.equal(fs.existsSync(path.join(dir, 'manifests', 'new.json')), true);
});

test('保留：天数默认 30，env 可调；坏行/无 at 行不静默丢', (t) => {
  assert.equal(fileEventsRetentionDays({}), 30);
  assert.equal(fileEventsRetentionDays({ AGENT_LINK_FILE_EVENTS_RETENTION_DAYS: '7' }), 7);
  assert.equal(fileEventsRetentionDays({ AGENT_LINK_FILE_EVENTS_RETENTION_DAYS: 'abc' }), 30);
  const { home, dir } = fixture(t);
  const oldAt = new Date(Date.now() - 10 * DAY).toISOString();
  fs.writeFileSync(path.join(dir, 'events.jsonl'),
    ['{bad json', JSON.stringify({ eventId: 'no-at' }), JSON.stringify({ at: oldAt, eventId: 'keep-10d' })].join('\n') + '\n');
  const r = pruneLedger({ home, days: 7 });
  assert.equal(r.removedEvents, 1, '只清 7 天外的合法 at 行');
  const ev = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8');
  assert.match(ev, /bad json/);
  assert.match(ev, /no-at/);
  assert.doesNotMatch(ev, /keep-10d/);
});
