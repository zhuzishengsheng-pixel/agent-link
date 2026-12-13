// 卫生/Git 策略的纯函数测：保护 glob、gc 阈值、dryrun 覆盖检查（自包含临时树与 wsindex 配置）。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { removeTempDir } from './helpers/temp-dir.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hygiene-policy-'));
const tree = path.join(root, 'project-tree');
const wsindex = path.join(root, 'wsindex');
const previous = { treeHome: process.env.AGENT_LINK_TREE_HOME, wsindexHome: process.env.WSINDEX_HOME };
process.env.AGENT_LINK_TREE_HOME = tree;
process.env.WSINDEX_HOME = wsindex;
fs.mkdirSync(tree, { recursive: true });
fs.mkdirSync(path.join(wsindex, 'config'), { recursive: true });
const initialized = spawnSync('git', ['init', '--quiet'], { cwd: tree, windowsHide: true, encoding: 'utf8' });
assert.equal(initialized.status, 0, initialized.stderr);
fs.writeFileSync(path.join(wsindex, 'config', 'roots.json'), JSON.stringify({
  roots: [{ label: 'test-tree', path: tree }],
  exclude_dir_names: ['.git'],
  protected: [
    { glob: '*\\project-tree\\*', reason: 'tree-home' },
    { glob: '*\\.git\\*', reason: 'git-meta' },
    { glob: '*\\.git', reason: 'git-meta' },
    { glob: '*\\wsindex\\*', reason: 'wsindex' },
    { glob: '*\\.agent-link\\mailbox\\*', reason: 'mailbox' },
  ],
}, null, 2));
const { globMatch, protectedBy, gcAdvice, dryrun, GC_LIMITS } = await import('../tools/hygiene-policy.mjs');
after(() => {
  for (const [key, value] of Object.entries({ AGENT_LINK_TREE_HOME: previous.treeHome, WSINDEX_HOME: previous.wsindexHome })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  removeTempDir(root);
});

test('保护 glob：TREE_HOME 与 .git 命中，普通工作文件不命中', () => {
  const tree = process.env.AGENT_LINK_TREE_HOME;
  const samples = [
    [`${tree}\\tree.json`, '*\\project-tree\\*', true],
    [`${tree}\\.git\\config`, '*\\.git\\*', true],
    [`${tree}\\.git`, '*\\.git', true],
    ['/home/user/work/tmp/foo.bin', '*\\project-tree\\*', false],
  ];
  for (const [p, g, want] of samples) assert.equal(globMatch(g, p), want, `${g} vs ${p}`);
  const cfg = { protected: [{ glob: '*\\.git\\*', reason: 'git-meta' }] };
  assert.equal(protectedBy(cfg, `${tree}\\.git\\config`), 'git-meta');
  assert.equal(protectedBy(cfg, 'D:/work/plain.txt'), null);
});

test('gc 阈值：低于上限不建议，高过任一上限就建议 gc', () => {
  assert.equal(gcAdvice({ isRepo: true, looseObjects: 10, looseKiB: 10, packs: 0 }, 0).action, 'none');
  assert.equal(gcAdvice({ isRepo: true, looseObjects: GC_LIMITS.looseObjects + 1, looseKiB: 0, packs: 0 }, 0).action, 'git gc --prune=now');
  assert.equal(gcAdvice({ isRepo: true, looseObjects: 0, looseKiB: 0, packs: GC_LIMITS.packCount + 1 }, 0).action, 'git gc --prune=now');
  assert.equal(gcAdvice({ isRepo: true, looseObjects: 0, looseKiB: 0, packs: 0 }, (GC_LIMITS.repoMiB + 1) * 1024 * 1024).action, 'git gc --prune=now');
  assert.deepEqual(gcAdvice({ isRepo: false }, 0), { action: 'none', reasons: ['not-a-git-repo'] });
});

test('dryrun：TREE_HOME 已进 wsindex roots，且抽样路径受保护（只读）', () => {
  const out = dryrun();
  assert.equal(out.treeExists, true);
  assert.equal(out.wsindex.coverage.ok, true);
  assert.equal(out.wsindex.coverage.treeInRoots, true);
  assert.equal(out.wsindex.coverage.gitExcludedByName, true);
  for (const s of out.wsindex.coverage.samples) assert.ok(s.protectedBy, `未被保护：${s.path}`);
  assert.ok(out.gitDirSize.bytes > 0);
});