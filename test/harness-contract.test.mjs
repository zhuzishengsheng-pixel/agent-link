import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MANIFEST_SCHEMA_ID, CAPABILITIES, TRANSPORT_TYPES, ONBOARDING_KEYS,
  validateManifest, normalizeManifest, selectTransport, matchHarness, capabilityMatrix,
} from '#protocol/harness-contract.mjs';
import { loadHarnessManifests, manifestForInstance, harnessStatus, HARNESS_MANIFESTS_DIR } from '#protocol/harness-registry.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function base(overrides = {}) {
  return {
    schema: MANIFEST_SCHEMA_ID,
    id: 'demo',
    displayName: 'Demo harness',
    transports: [{ id: 'pull', type: 'file-pull', capabilities: ['deliver', 'observe', 'ack'] }],
    ...overrides,
  };
}

test('contract：能力/传输是固定枚举，manifest 规范化为默认值', () => {
  assert.ok(CAPABILITIES.includes('wake') && CAPABILITIES.includes('cancel'));
  assert.ok(TRANSPORT_TYPES.includes('file-pull') && TRANSPORT_TYPES.includes('manual'));
  const v = validateManifest(base());
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  const n = normalizeManifest(base());
  assert.equal(n.ok, true);
  assert.equal(n.manifest.verification, 'unverified');
  assert.equal(n.manifest.transports[0].priority, 0);
  assert.deepEqual(n.manifest.capabilitySet, ['deliver', 'observe', 'ack']);
});

test('contract：坏 schema/未知字段/重复 id/未知能力/空能力/缺命令都拒绝', () => {
  const cases = [
    [{ ...base(), schema: 'v2' }, 'BAD_SCHEMA'],
    [{ ...base(), extra: true }, 'UNKNOWN_FIELD'],
    [{ ...base(), transports: [
      { id: 'x', type: 'file-pull', capabilities: ['deliver'] },
      { id: 'x', type: 'file-pull', capabilities: ['observe'] },
    ] }, 'DUPLICATE_ID'],
    [{ ...base(), transports: [{ id: 'x', type: 'file-pull', capabilities: ['teleport'] }] }, 'UNKNOWN_CAPABILITY'],
    [{ ...base(), transports: [{ id: 'x', type: 'file-pull', capabilities: [] }] }, 'EMPTY_CAPABILITIES'],
    [{ ...base(), transports: [{ id: 'x', type: 'cli', capabilities: ['deliver'] }] }, 'COMMAND_REQUIRED'],
    [{ ...base(), transports: [{ id: 'x', type: 'http-api', capabilities: ['deliver'] }] }, 'ENDPOINT_REQUIRED'],
    [{ ...base(), transports: [{ id: 'x', type: 'file-pull', capabilities: ['deliver'], priority: 1001 }] }, 'BAD_PRIORITY'],
  ];
  for (const [manifest, code] of cases) {
    const v = validateManifest(manifest);
    assert.equal(v.ok, false, code);
    assert.ok(v.errors.some((e) => e.code === code), `${code}: ${JSON.stringify(v.errors)}`);
  }
});

test('contract：onboarding 可选、字段白名单与 JSON schema 同步', () => {
  assert.deepEqual([...ONBOARDING_KEYS], [
    'appInstall', 'kind', 'displayName', 'instanceNameEnv', 'sessionIdEnv', 'sessionEnv', 'wakeTargetEnv',
  ]);
  const onboarding = {
    appInstall: 'Demo.exe', kind: 'demo', displayName: 'Demo',
    instanceNameEnv: 'DEMO_INSTANCE', sessionIdEnv: 'DEMO_SESSION', sessionEnv: 'DEMO_MANAGEMENT', wakeTargetEnv: 'DEMO_WAKE',
  };
  const v = validateManifest(base({ onboarding }));
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  assert.deepEqual(normalizeManifest(base({ onboarding })).manifest.onboarding, onboarding);
  assert.equal(validateManifest(base()).ok, true, 'onboarding 必须可选');

  for (const bad of [null, [], 'demo', { unknown: 'x' }, { appInstall: '' }, { sessionIdEnv: 7 }]) {
    const rejected = validateManifest(base({ onboarding: bad }));
    assert.equal(rejected.ok, false, `onboarding=${JSON.stringify(bad)} 应被拒绝`);
  }
  const unknown = validateManifest(base({ onboarding: { unknown: 'x' } }));
  assert.ok(unknown.errors.some((e) => e.code === 'UNKNOWN_FIELD' && e.path === '$.onboarding.unknown'));

  const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'harness-manifest.schema.json'), 'utf8'));
  assert.equal(schema.properties.onboarding.additionalProperties, false);
  assert.deepEqual(Object.keys(schema.properties.onboarding.properties).sort(), [...ONBOARDING_KEYS].sort());
});

test('contract：require 能力选 transport；缺能力如实报 NO_TRANSPORT', () => {
  const m = normalizeManifest(base({
    transports: [
      { id: 'bridge', type: 'http-inject', priority: 100, capabilities: ['discover', 'wake', 'deliver', 'cancel'], endpoint: { host: '127.0.0.1', port: 1, path: '/inject' } },
      { id: 'mailbox', type: 'file-pull', priority: 10, capabilities: ['deliver', 'observe', 'ack'] },
    ],
  })).manifest;
  const cancel = selectTransport(m, { require: ['cancel'] });
  assert.equal(cancel.ok, true);
  assert.equal(cancel.transport.id, 'bridge');
  const ack = selectTransport(m, { require: ['deliver', 'ack'] });
  assert.equal(ack.ok, true);
  assert.equal(ack.transport.id, 'mailbox');
  const stream = selectTransport(m, { require: ['stream'] });
  assert.equal(stream.ok, false);
  assert.equal(stream.error.code, 'NO_TRANSPORT');
  assert.deepEqual(stream.error.missing, ['stream']);
  const unknown = selectTransport(m, { require: ['teleport'] });
  assert.equal(unknown.error.code, 'UNKNOWN_CAPABILITY');
});

test('matching：具体 kind 胜过通配；未验证 harness 不冒充可执行', () => {
  const loaded = loadHarnessManifests();
  assert.equal(loaded.ok, true, JSON.stringify(loaded.errors));
  assert.equal(loaded.manifests.length, 7);
  const q = matchHarness(loaded.manifests, { name: 'win-sec', kind: 'qoder' });
  assert.equal(q.ok, true);
  assert.equal(q.manifest.id, 'qoder');
  const a = matchHarness(loaded.manifests, { name: 'anti', kind: 'antigravity' });
  assert.equal(a.ok, true);
  assert.equal(a.manifest.id, 'antigravity');
  assert.equal(a.manifest.verification, 'unverified');
  const aDeliver = selectTransport(a.manifest, { require: ['deliver'] });
  assert.equal(aDeliver.ok, false);
  assert.equal(aDeliver.error.code, 'NO_TRANSPORT');
  const unknown = matchHarness(loaded.manifests, { name: 'mystery', kind: 'mystery-harness' });
  assert.equal(unknown.ok, true);
  assert.equal(unknown.manifest.id, 'generic-pull');
  const fixture = matchHarness(loaded.manifests, { name: '', kind: '', env: { GENERIC_CODEX_INSTANCE_NAME: 'fixture-lane' } });
  assert.equal(fixture.ok, true);
  assert.equal(fixture.manifest.id, 'generic-codex');
  assert.equal(fixture.manifest.onboarding.appInstall, 'GenericCodex.exe');
  const fb = manifestForInstance({ manifests: loaded.manifests, instance: { name: 'mystery', kind: 'mystery-harness' } });
  assert.equal(fb.ok, true);
  assert.equal(fb.manifest.id, 'generic-pull');
});

test('registry：七份 manifests 可加载，能力表不把未验证项写成可执行', () => {
  const st = harnessStatus();
  assert.equal(st.ok, true, JSON.stringify(st.errors));
  assert.equal(st.count, 7);
  assert.deepEqual(st.matrix.map((r) => r.id), ['antigravity', 'generic-codex', 'generic-pull', 'kimi-code', 'pi', 'qoder', 'workbuddy']);
  const anti = st.matrix.find((r) => r.id === 'antigravity');
  assert.equal(anti.verification, 'unverified');
  assert.deepEqual(anti.capabilitySet, []);
  const q = st.matrix.find((r) => r.id === 'qoder');
  assert.ok(q.capabilitySet.includes('cancel'));
  assert.equal(q.verification, 'verified');
  const wb = st.matrix.find((r) => r.id === 'workbuddy');
  assert.ok(wb.transports.some((t) => t.type === 'cli'));
});

test('schema 文件存在且是 v1 JSON Schema', () => {
  const p = path.join(__dirname, '..', 'config', 'harness-manifest.schema.json');
  const schema = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.equal(schema.$id.endsWith('/harness-manifest-v1.json'), true);
  assert.equal(schema.properties.schema.const, MANIFEST_SCHEMA_ID);
  assert.deepEqual(schema.properties.verification.enum, ['verified', 'unverified', 'manual']);
});

test('matrix：坏 manifest 不混进能力表，错误带路径', () => {
  const r = capabilityMatrix([
    base(),
    { schema: MANIFEST_SCHEMA_ID, id: 'bad', displayName: 'Bad', transports: [] },
  ]);
  assert.equal(r.ok, false);
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].id, 'demo');
  assert.ok(r.errors[0].errors.some((e) => e.code === 'TYPE'));
});