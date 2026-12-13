// archive-move 契约：先记账再移动；失败留 pending/failed；目标已存在拒绝合并。
// 这几条是"东西不会移了不知道去哪"的机制，不是风格问题。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';

const TOOL = path.join(import.meta.dirname, '..', 'tools', 'archive-move.mjs');

function run(args, env) {
  return spawnSync(process.execPath, [TOOL, ...args], {
    encoding: 'utf8', env: { ...process.env, ...env }, windowsHide: true, timeout: 30000,
  });
}

function makeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-arch-'));
  const home = path.join(root, 'home');
  const from = path.join(root, 'junk');
  fs.mkdirSync(path.join(from, 'manifests'), { recursive: true });
  fs.writeFileSync(path.join(from, 'a.jsonl'), 'a\n');
  fs.writeFileSync(path.join(from, 'manifests', 'b.json'), '{"b":1}\n');
  return { root, home, from, to: path.join(home, 'archive', 'junk-20261213') };
}

const readIndex = (home, rel) => fs.readFileSync(path.join(home, 'archive', 'index.jsonl'), 'utf8')
  .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('成功：先写 pending 再 moved，文件搬走且清单哈希可校验', () => {
  const { home, from, to } = makeEnv();
  const r = run(['--from', from, '--to', to, '--reason', '测试归档', '--by', 'tester'], { AGENT_LINK_HOME: home });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.files, 2, '清单只数被归档的文件，不含自己');
  assert.ok(!fs.existsSync(from), '来源应已搬走');
  assert.ok(fs.existsSync(path.join(to, 'manifest.json')));

  const lines = readIndex(home);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].status, 'pending');
  assert.equal(lines[0].from, path.resolve(from));
  assert.equal(lines[0].to, path.resolve(to));
  assert.equal(lines[1].status, 'moved');
  assert.equal(lines[0].id, lines[1].id, '两行必须同一个 id');

  const manifest = JSON.parse(fs.readFileSync(path.join(to, 'manifest.json'), 'utf8'));
  const sha = crypto.createHash('sha256').update(fs.readFileSync(path.join(to, 'manifest.json'))).digest('hex');
  assert.equal(sha, lines[0].manifest.sha256, '总账记的清单哈希必须现读一致');
  assert.equal(manifest.counts.files, 2, '清单不含自己');
});

test('目标已存在：拒绝合并，来源不动、总账不增行', () => {
  const { home, from, to } = makeEnv();
  fs.mkdirSync(to, { recursive: true });
  const r = run(['--from', from, '--to', to, '--reason', 'x'], { AGENT_LINK_HOME: home });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /目标已存在/);
  assert.ok(fs.existsSync(from), '来源必须原样保留');
  assert.ok(!fs.existsSync(path.join(home, 'archive', 'index.jsonl')), '没有发生移动就不该写总账');
});

test('移动失败：总账留 pending + failed，来源不动', () => {
  const { root, home, from } = makeEnv();
  // 目标父目录不存在 → rename 必失败
  const to = path.join(root, 'no-such-parent', 'dest');
  const r = run(['--from', from, '--to', to, '--reason', 'x'], { AGENT_LINK_HOME: home });
  assert.notEqual(r.status, 0);
  const lines = readIndex(home);
  assert.equal(lines[0].status, 'pending');
  assert.equal(lines[1].status, 'failed');
  assert.ok(fs.existsSync(from), '失败时来源不能被删或移走');
});

test('--dry-run：不动文件、不写总账', () => {
  const { home, from, to } = makeEnv();
  const r = run(['--from', from, '--to', to, '--reason', 'x', '--dry-run'], { AGENT_LINK_HOME: home });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.dryRun, true);
  assert.ok(fs.existsSync(from));
  assert.ok(!fs.existsSync(to));
  assert.ok(!fs.existsSync(path.join(home, 'archive', 'index.jsonl')));
});

test('参数缺失直接拒绝，不写任何东西', () => {
  const { home, from } = makeEnv();
  const r = run(['--from', from], { AGENT_LINK_HOME: home });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /用法/);
});
