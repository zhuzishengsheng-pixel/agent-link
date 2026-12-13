import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourcePath = path.join(root, 'client', 'public', 'source.js');
const source = fs.readFileSync(sourcePath, 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'client', 'public', 'identity-source.json'), 'utf8'));

function boot(fetchImpl) {
  const sandbox = { fetch: fetchImpl };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'source.js' });
  return sandbox.AgentLinkSource;
}

test('身份快照保留 TREE_HOME Git、统一贡献和迁移后的成员会话', () => {
  assert.equal(manifest.treeHome.status, 'ok');
  assert.equal(manifest.treeHome.git.short, 'c1554a9');
  assert.equal(manifest.treeHome.tree.nodeCount, 270);
  assert.equal(manifest.treeHome.tree.projectCount, 19);
  assert.deepEqual(manifest.registry.instances.map((entry) => entry.name).sort(), ['win-main', 'win-sec', 'workbuddy']);
  assert.deepEqual(manifest.registry.legacyAliases, ['agent-link-p1-main']);
  const member = manifest.registry.members.find((entry) => entry.memberId === 'agent-link-p1-main');
  assert.equal(member.instance, 'win-main');
  assert.equal(member.sessionId, '3bf3241a-2e47-5a24-a422-6a6a3a6ec61d');
  assert.equal(member.wakeTarget, member.sessionId);
  assert.deepEqual(member.capabilities, ['coordination', 'review', 'local-ops', 'management-lead']);
  assert.deepEqual(
    Object.fromEntries(Object.entries(manifest.treeHome.tree.contributors).map(([name, value]) => [name, [value.nodes, value.projects]])),
    { 'win-main': [73, 3], 'win-sec': [103, 5], linux: [30, 1], workbuddy: [9, 0] },
  );
  assert.equal(manifest.machineIdentity.instance, 'win-main');
  assert.equal(manifest.machineIdentity.treeSource, 'local');
});

test('树源只在 seq/rev/节点数一致时显示当前 Git，不一致显式报快照过期', async () => {
  const api = boot(async () => ({ ok: true, json: async () => manifest }));
  const loaded = await api.loadIdentitySource();
  assert.equal(loaded.ok, true);
  const current = api.treeSourceView({ seq: 69, rev: 2, nodes: Array.from({ length: 270 }) }, '__all__');
  assert.equal(current.ok, true);
  assert.equal(current.state, 'current');
  assert.equal(current.text, 'TREE_HOME@git c1554a9 · 270 节点');
  const stale = api.treeSourceView({ seq: 70, rev: 2, nodes: Array.from({ length: 271 }) }, '__all__');
  assert.equal(stale.ok, false);
  assert.equal(stale.state, 'stale');
  assert.match(stale.warning, /快照可能过期/);
});

test('树源快照缺失时显式报错，不静默返回可用来源', async () => {
  const api = boot(async () => { throw new Error('offline'); });
  const loaded = await api.loadIdentitySource();
  assert.equal(loaded.ok, false);
  const view = api.treeSourceView(null, 'local');
  assert.equal(view.ok, false);
  assert.equal(view.state, 'error');
  assert.match(view.text, /offline/);
});
