import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readHumanTree, applyHumanUpdate, humanTreePath } from '#tree/human-store.mjs';

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'human-store-'));
}

test('人读技术层：写入项目与技术节点、按 id 合并、缺字段保留', async () => {
  const home = tmpHome();
  const r1 = await applyHumanUpdate({
    projects: [{
      id: 'p:磁盘卫生',
      title: '磁盘卫生（DISK / wsindex）',
      summary: '文件账本',
      status: 'running',
      milestones: [{ id: 'index', title: '全量索引', status: 'done', summary: '扫完了', points: ['129,318 个文件'] }],
    }],
  }, { home, who: 'test' });
  assert.equal(r1.ok, true);

  const a = readHumanTree(home);
  assert.equal(a.available, true);
  assert.equal(a.projects.length, 1);
  assert.equal(a.projects[0].milestones[0].title, '全量索引');
  assert.ok(fs.existsSync(humanTreePath(home)));

  const r2 = await applyHumanUpdate({
    project: { id: 'p:磁盘卫生' },
    milestones: [{ id: 'index', title: '工作区总账索引', status: 'done', points: ['增量扫描'] }],
  }, { home });
  assert.equal(r2.ok, true);
  const b = readHumanTree(home);
  assert.equal(b.projects[0].summary, '文件账本');
  assert.equal(b.projects[0].milestones.length, 1);
  assert.equal(b.projects[0].milestones[0].title, '工作区总账索引');
  assert.deepEqual(b.projects[0].milestones[0].points, ['增量扫描']);
});

test('人读技术层：空载荷与坏文件都如实报，不抛', async () => {
  const home = tmpHome();
  const bad = await applyHumanUpdate({}, { home });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'BAD_INPUT');

  fs.writeFileSync(humanTreePath(home), '{broken', 'utf8');
  const r = readHumanTree(home);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'bad-json');
});