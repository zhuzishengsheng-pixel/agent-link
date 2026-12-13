// G-ARCH-02 / G-ARCH-05：observe 归属解析 + WorkBuddy 唤醒守护声明。
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadHarnessManifests, observeRoute } from '#protocol/harness-registry.mjs';

const loaded = loadHarnessManifests();

test('observeRoute：有 observe 声明的实例解析到适配器，不新开观察通道', () => {
  const r = observeRoute({ manifests: loaded.manifests, instance: { name: 'win-sec', kind: 'qoder' } });
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'adapter');
  assert.equal(r.surface, 'sessions/wb-db');
  assert.equal(r.transportId, 'mailbox');
  assert.equal(r.adapter, 'mailbox');
});

test('observeRoute：无 observe 声明如实 none，不猜', () => {
  const r = observeRoute({
    manifests: [{ schema: 'agent-link-harness-v1', id: 'nobs', displayName: 'NoObserve', verification: 'manual', match: { kinds: ['x'] }, transports: [{ id: 't', type: 'http-inject', priority: 1, capabilities: ['deliver'] }] }],
    instance: { name: 'x', kind: 'x' },
  });
  assert.equal(r.ok, false);
  assert.equal(r.mode, 'none');
  assert.equal(r.code, 'NO_OBSERVE_TRANSPORT');
});

test('workbuddy manifest：wb-notify 作为唤醒守护登记，不双唤醒', () => {
  const wb = loaded.manifests.find((m) => m.id === 'workbuddy');
  assert.ok(wb, 'workbuddy manifest 应存在');
  const g = (wb.metadata && wb.metadata.guardians) || [];
  assert.equal(g.length, 1);
  assert.equal(g[0].name, 'wb-notify');
  assert.equal(g[0].ownsWake, true);
});
