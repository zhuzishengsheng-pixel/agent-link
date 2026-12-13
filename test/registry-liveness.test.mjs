// G-ARCH-07：registry 存活期只做读侧判定，不删条目、不改写。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'al-reg-live-'));
process.env.AGENT_LINK_HOME = HOME;
const { listPeers, PEER_STALE_MS } = await import('#core/registry.mjs');

const DAY = 24 * 60 * 60 * 1000;
const now = Date.parse('2026-12-05T00:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

fs.mkdirSync(HOME, { recursive: true });
fs.writeFileSync(path.join(HOME, 'registry.json'), JSON.stringify({
  instances: {
    fresh: { kind: 'qoder', reportedAt: iso(now - DAY) },
    old: { kind: 'qoder', reportedAt: iso(now - 8 * DAY) },
    declared: { kind: 'kimi', declaredAt: iso(now - 2 * DAY), reportedAt: null },
    untimed: { kind: 'generic' },
  },
}));

test('listPeers：fresh/stale/无时间戳三种如实区分，不删条目', () => {
  const r = listPeers({ now });
  const by = Object.fromEntries(r.peers.map((p) => [p.name, p]));
  assert.equal(r.staleAfterMs, PEER_STALE_MS);
  assert.equal(by.fresh.liveness.stale, false);
  assert.equal(by.old.liveness.stale, true);
  assert.ok(by.old.liveness.ageMs >= 8 * DAY);
  assert.equal(by.declared.liveness.stale, false, 'reportedAt 缺失时用 declaredAt');
  assert.equal(by.untimed.liveness.stale, null, '无时间戳不臆断');
  assert.equal(r.peers.length, 4, '只读判定不删条目');
});

test('listPeers：staleAfterMs 可注入，判定随阈值变化', () => {
  const r = listPeers({ now, staleAfterMs: 1000 });
  assert.ok(r.peers.filter((p) => p.liveness.stale === true).length >= 3);
});

test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));
