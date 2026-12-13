// G-TREE-01 证据工具：合成源树跑通完整链路，并验证拒绝覆盖与真实源树只读。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs, snapshotTreeFiles } from '../tools/tree-online-evidence.mjs';

const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TOOL = path.join(HERE, 'tools', 'tree-online-evidence.mjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tree01-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source-tree');
  const out = path.join(root, 'evidence');
  const registry = path.join(root, 'registry.md');
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(registry, '# 测试台账\n\n> 唯一事实来源。\n');
  const entry = {
    id: 'e:tree01', parentId: null, type: 'task', title: '临时证据任务', status: 'pending', action: 'add',
    at: '2026-12-07T00:00:00Z', artifacts: [], provenance: { source: 'test', who: 'tester', text: 'test' },
  };
  fs.writeFileSync(path.join(source, 'entries.jsonl'), `${JSON.stringify(entry)}\n`);
  return { root, source, out, registry };
}

function run(env) {
  return spawnSync(process.execPath, [TOOL, '--source', env.source, '--out', env.out], {
    cwd: HERE, encoding: 'utf8', timeout: 30000, windowsHide: true,
    env: { ...process.env, AGENT_LINK_REGISTRY_MD: env.registry },
  });
}

test('参数解析要求源树与独立证据目录', () => {
  assert.throws(() => parseArgs([]), /--source/);
  assert.throws(() => parseArgs(['--source', 'a']), /--out|需要路径/);
  assert.equal(parseArgs(['--help']).help, true);
});

test('临时副本完成追加、投影、delta 重建与幂等重建，源树不变', (t) => {
  const env = fixture(t);
  const before = snapshotTreeFiles(env.source);
  const r = run(env);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const result = JSON.parse(fs.readFileSync(path.join(env.out, 'results.json'), 'utf8'));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.sourceUnchanged, true);
  assert.equal(result.tempRemoved, true);
  assert.deepEqual(snapshotTreeFiles(env.source), before);
  assert.match(result.steps.append.batchId, /^b\d{6}-[0-9a-f]{8}$/);
  assert.equal(result.steps.projection.nodeId, `fe:${result.steps.append.batchId}`);
  assert.equal(result.steps.projection.delta.mode, 'delta');
  assert.equal(result.steps.projection.addEvent.nodeId, result.steps.projection.nodeId);
  assert.equal(result.steps.idempotent.delta.mode, 'none');
});

test('已有 results.json 时拒绝覆盖', (t) => {
  const env = fixture(t);
  fs.mkdirSync(env.out, { recursive: true });
  const file = path.join(env.out, 'results.json');
  fs.writeFileSync(file, '{"keep":true}\n');
  const r = run(env);
  assert.equal(r.status, 2, r.stderr || r.stdout);
  assert.match(r.stderr, /拒绝覆盖/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"keep":true}\n');
});
