import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeManifest } from '#protocol/harness-contract.mjs';
import { manifestWakeDecision, manifestWakePeers } from '#delivery/mail-waker.mjs';

function manifest(id, transports, names = [id]) {
  const r = normalizeManifest({
    schema: 'agent-link-harness-v1',
    id,
    displayName: id,
    match: names.length ? { names } : {},
    transports,
  });
  assert.equal(r.ok, true, `${id}: ${JSON.stringify(r.errors)}`);
  return r.manifest;
}

const M_NONE = manifest('wake-none', [{ id: 'm', type: 'file-pull', capabilities: ['deliver', 'observe'] }]);
const M_WAKE_ONLY = manifest('wake-only', [{ id: 'm', type: 'file-pull', capabilities: ['wake'] }]);
const M_LAUNCH_NO_AUTO = manifest('wake-launch-noauto', [
  { id: 'l', type: 'cli', capabilities: ['wake', 'launch'], command: { bin: 'C:/x/app.exe', args: [] } },
]);
const M_LAUNCH_AUTO = manifest('wake-launch-auto', [
  { id: 'l', type: 'cli', capabilities: ['wake', 'launch'], command: { bin: 'C:/x/app.exe', args: [] }, metadata: { autoLaunch: true } },
]);

test('manifestWakeDecision：无 wake 不纳入；有 wake 无 launch → unsupported', () => {
  assert.equal(manifestWakeDecision({ manifest: M_NONE }).mode, 'none');

  const only = manifestWakeDecision({ manifest: M_WAKE_ONLY });
  assert.equal(only.candidate, true);
  assert.equal(only.mode, 'unsupported');
  assert.equal(only.reason, 'no_launch_transport');
  assert.equal(only.wakeTransport, 'm');
});

test('manifestWakeDecision：有 launch 但未开 autoLaunch → unsupported；显式开启才 launch', () => {
  const noAuto = manifestWakeDecision({ manifest: M_LAUNCH_NO_AUTO });
  assert.equal(noAuto.mode, 'unsupported');
  assert.equal(noAuto.reason, 'auto_launch_not_enabled');
  assert.equal(noAuto.launchTransport, 'l');

  const auto = manifestWakeDecision({ manifest: M_LAUNCH_AUTO });
  assert.equal(auto.mode, 'launch');
  assert.equal(auto.transport.id, 'l');
  assert.equal(auto.transport.command.bin, 'C:/x/app.exe');
});

test('manifestWakePeers：只列出 manifest 命中的 registry 实例，不猜未命中', () => {
  const rows = manifestWakePeers({
    manifests: [M_NONE, M_WAKE_ONLY, M_LAUNCH_AUTO],
    peers: [
      { name: 'wake-only', kind: 'fixture' },
      { name: 'wake-launch-auto', kind: 'fixture' },
      { name: 'wake-none', kind: 'fixture' },
      { name: 'unmatched-peer', kind: 'other' },
    ],
  });
  assert.deepEqual(rows.map((r) => [r.peer, r.decision.mode]).sort(), [
    ['wake-launch-auto', 'launch'],
    ['wake-only', 'unsupported'],
  ]);
});
