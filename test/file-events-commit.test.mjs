// file-events-commit（查询侧关联）单元测试：临时仓库 + 构造事件，不碰真实账本。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { removeTempDir } from './helpers/temp-dir.mjs';
import { linkCommit, commitDiff, relInRepo } from '#tree/file-events-commit.mjs';

const git = (repo, ...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim();

function makeRepo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'al-fe-commit-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  t.after(() => removeTempDir(root));
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'user.email', 't@localhost');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'two\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
  return repo;
}

test('commit ↔ 事件：按 path 命中，事件在提交之前算 linked', (t) => {
  const repo = makeRepo(t);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one modified\n');
  fs.writeFileSync(path.join(repo, 'c.txt'), 'new\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'modify a + add c');
  const when = new Date(Date.now() - 60_000).toISOString(); // 事件早于提交
  const events = [
    { eventId: 'e1', action: 'modify', path: path.join(repo, 'a.txt'), at: when },
    { eventId: 'e2', action: 'add', path: path.join(repo, 'c.txt'), at: when },
  ];
  const r = linkCommit({ repo, commit: 'HEAD', events });
  assert.equal(r.linkedCount, 2);
  assert.equal(r.pendingCount, 0);
  assert.equal(r.unmatched.length, 0);
  assert.equal(r.outsideRepo, 0);
  assert.deepEqual(r.linked.map((x) => x.eventId).sort(), ['e1', 'e2']);
});

test('commit ↔ 事件：事件晚于提交算 pending（还没被任何 commit 收进去）', (t) => {
  const repo = makeRepo(t);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one modified\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'modify a');
  const events = [{ eventId: 'e1', action: 'modify', path: path.join(repo, 'a.txt'), at: new Date(Date.now() + 60_000).toISOString() }];
  const r = linkCommit({ repo, commit: 'HEAD', events });
  assert.equal(r.linkedCount, 0);
  assert.equal(r.pendingCount, 1);
  assert.equal(r.pending[0].path, 'a.txt');
});

test('commit ↔ 事件：无事件的 diff 文件进 unmatched；仓库外事件不硬塞', (t) => {
  const repo = makeRepo(t);
  fs.writeFileSync(path.join(repo, 'b.txt'), 'two modified\n');
  fs.writeFileSync(path.join(repo, 'd.txt'), 'new\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'modify b + add d');
  const events = [{ eventId: 'e1', action: 'modify', path: path.join(path.dirname(repo), 'outside.dat'), at: new Date().toISOString() }];
  const r = linkCommit({ repo, commit: 'HEAD', events });
  assert.equal(r.eventCount, 1);
  assert.equal(r.outsideRepo, 1, '不在仓库内的事件不参与匹配');
  assert.equal(r.unmatched.length, 2, 'b/d 两个 diff 都没有事件');
});

test('commit ↔ 事件：rename 用新 path 匹配，from 保留旧路径', (t) => {
  const repo = makeRepo(t);
  git(repo, 'mv', 'b.txt', 'b2.txt');
  git(repo, 'commit', '-q', '-m', 'rename b → b2');
  const diff = commitDiff(repo, 'HEAD');
  const rn = diff.find((d) => d.action === 'rename');
  assert.ok(rn, '应识别出 rename');
  assert.equal(rn.path, 'b2.txt');
  assert.equal(rn.from, 'b.txt');
  const r = linkCommit({ repo, commit: 'HEAD', events: [{ eventId: 'e1', action: 'rename', path: path.join(repo, 'b2.txt'), at: new Date(Date.now() - 60_000).toISOString() }] });
  assert.equal(r.linkedCount, 1);
  assert.equal(relInRepo(repo, path.join(repo, 'b2.txt')), 'b2.txt');
});
