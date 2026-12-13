import test from 'node:test';
import assert from 'node:assert/strict';
import { launchSpec, launchTransport } from '#delivery/router.mjs';
import { normalizeManifest, CAPABILITIES } from '#protocol/harness-contract.mjs';

const NODE = process.execPath;

function t(mut = {}) {
  return {
    id: 'mock-launch',
    type: 'cli',
    capabilities: ['launch'],
    command: { bin: NODE, args: ['-e', 'process.exit(0)'], timeoutMs: 5000 },
    ...mut,
  };
}

test('launch：契约接受 launch 能力，未知能力仍拒绝', () => {
  assert.ok(CAPABILITIES.includes('launch'));
  const ok = normalizeManifest({
    schema: 'agent-link-harness-v1',
    id: 'launch-fixture',
    displayName: 'Launch Fixture',
    transports: [{ id: 'l', type: 'cli', capabilities: ['launch'], command: { bin: NODE, args: ['-e', '0'] } }],
  });
  assert.equal(ok.ok, true);
  assert.ok(ok.manifest.capabilitySet.includes('launch'));

  const bad = normalizeManifest({
    schema: 'agent-link-harness-v1',
    id: 'launch-bad',
    displayName: 'Launch Bad',
    transports: [{ id: 'l', type: 'cli', capabilities: ['launch-unknown'] }],
  });
  assert.equal(bad.ok, false);
});

test('launchSpec：能力/命令/参数校验与默认值', () => {
  assert.equal(launchSpec(t({ capabilities: ['deliver'] })).error.code, 'NO_LAUNCH_CAPABILITY');
  assert.equal(launchSpec(t({ command: null })).error.code, 'NO_COMMAND');
  assert.equal(launchSpec(t({ command: { bin: NODE, args: [1] } })).error.code, 'BAD_ARGS');

  const parsed = launchSpec(t({ command: { bin: NODE, args: [], env: { FOO: 'bar' } } }), { env: { BASE: '1' } });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.spec.args.length, 0);
  assert.equal(parsed.spec.env.FOO, 'bar');
  assert.equal(parsed.spec.env.BASE, '1');
  assert.equal(parsed.spec.timeoutMs, 10000);
});

test('launchTransport：detached=false 成功/非零退出/ENOENT/超时', async () => {
  const ok = await launchTransport(t(), { detached: false, timeoutMs: 5000 });
  assert.equal(ok.ok, true);
  assert.equal(ok.code, 0);

  const failed = await launchTransport(t({ command: { bin: NODE, args: ['-e', 'process.exit(3)'], timeoutMs: 5000 } }), { detached: false, timeoutMs: 5000 });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'LAUNCH_EXIT_NONZERO');
  assert.equal(failed.code, 3);

  const missing = await launchTransport(t({ command: { bin: 'agent-link-definitely-missing-exe', args: [], timeoutMs: 3000 } }), { detached: false, timeoutMs: 3000 });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'LAUNCH_FAILED');

  const slow = await launchTransport(t({ command: { bin: NODE, args: ['-e', 'setTimeout(()=>{},5000)'], timeoutMs: 5000 } }), { detached: false, timeoutMs: 200 });
  assert.equal(slow.ok, false);
  assert.equal(slow.error.code, 'LAUNCH_TIMEOUT');
});

test('launchTransport：detached=true 成功即返回 pid，env 透传', async () => {
  const r = await launchTransport(t({ command: { bin: NODE, args: ['-e', 'setTimeout(()=>process.exit(process.env.FOO==="bar"?0:1),100)'], env: { FOO: 'bar' }, timeoutMs: 3000 } }), { detached: true, timeoutMs: 3000 });
  assert.equal(r.ok, true);
  assert.equal(r.detached, true);
  assert.ok(Number.isInteger(r.pid) && r.pid > 0);
});
