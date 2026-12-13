// 快照边界契约：TREE_HOME 的 Git 只冻结结构，旁账（审计/证据/台账/审批）永不进结构提交。
// 这里断言的是"边界本身"，不是某个提交的哈希：任何实现只要把旁账带进提交就会红。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildTree, writeTree, renderOutline, TREE_SNAPSHOT_PATHS } from '#core/tree.mjs';

const HAS_GIT = (() => {
  try { return spawnSync('git', ['--version'], { windowsHide: true }).status === 0; } catch { return false; }
})();
const SKIP = HAS_GIT ? false : '本机没有 git 可执行文件，跳过真实仓库用例';

const SIDECARS = ['audit.jsonl', 'agent-file-events/events.jsonl', 'ledger/activity.jsonl'];

function git(cwd, args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}
function trackedFiles(home) {
  return git(home, ['ls-files']).stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}
function commitFiles(home) {
  return git(home, ['show', '--name-only', '--pretty=format:', 'HEAD'])
    .stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}
function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-snap-'));
}
function registry(root) {
  const p = path.join(root, 'registry.md');
  fs.writeFileSync(p, [
    '# 边界测试台账',
    '',
    '| 任务 | 阶段 | 角色 | sessionId | workspace / 根 | 合同 | 产物 | verifier | 更新时间 |',
    '|---|---|---|---|---|---|---|---|---|',
    `| T1 | active | Manager | \`aaaa1111-9cbf\` | \`x\` / \`${root}\` | — | — | — | 2026-10-26T02:50:00+08:00 |`,
    '',
  ].join('\n'), 'utf8');
  return p;
}
async function freshTree(home, root) {
  const { tree } = await buildTree({
    registryMd: registry(root), repo: root, treeHomeDir: home,
    entriesHome: path.join(root, 'no-entries'), withGit: false,
  });
  return tree;
}
function seedSidecars(home) {
  fs.mkdirSync(path.join(home, 'agent-file-events'), { recursive: true });
  fs.mkdirSync(path.join(home, 'ledger'), { recursive: true });
  fs.writeFileSync(path.join(home, 'audit.jsonl'), '{"seq":1}\n', 'utf8');
  fs.writeFileSync(path.join(home, 'agent-file-events', 'events.jsonl'), '{"e":1}\n', 'utf8');
  fs.writeFileSync(path.join(home, 'ledger', 'activity.jsonl'), '{"a":1}\n', 'utf8');
}

test('快照白名单是固定的五个结构文件（防以后偷偷扩充）', () => {
  assert.deepEqual([...TREE_SNAPSHOT_PATHS].sort(), [
    '.gitignore', 'README.md', 'entries.jsonl', 'human-tree.json', 'tree.json',
  ]);
});

test('首次写入：旁账在磁盘、但不进结构提交', { skip: SKIP }, async () => {
  const root = tmpRoot();
  const home = path.join(root, 'tree');
  fs.mkdirSync(home, { recursive: true });
  seedSidecars(home);
  const tree = await freshTree(home, root);

  const w = await writeTree(tree, { home, commit: true });
  assert.equal(w.ok, true, JSON.stringify(w.git));

  const tracked = trackedFiles(home);
  for (const p of tracked) {
    assert.ok(TREE_SNAPSHOT_PATHS.includes(p), `被提交了非结构文件：${p}`);
  }
  assert.ok(tracked.includes('tree.json'));
  assert.ok(tracked.includes('README.md'));
  for (const s of SIDECARS) {
    assert.ok(!tracked.includes(s), `旁账进了索引：${s}`);
    assert.ok(fs.existsSync(path.join(home, s)), `旁账被删了（违反 B3）：${s}`);
  }
});

test('.gitignore 覆盖全部旁账，且不覆盖结构文件', { skip: SKIP }, async () => {
  const root = tmpRoot();
  const home = path.join(root, 'tree');
  fs.mkdirSync(home, { recursive: true });
  const tree = await freshTree(home, root);
  await writeTree(tree, { home, commit: true });

  const ignore = fs.readFileSync(path.join(home, '.gitignore'), 'utf8').split(/\r?\n/).map((s) => s.trim());
  for (const s of ['audit.jsonl', 'agent-file-events', 'ledger', 'approvals.json', 'approval-notifications.jsonl', '.lock', '*.tmp', 'tree-events.jsonl']) {
    assert.ok(ignore.includes(s), `.gitignore 缺 ${s}`);
  }
  for (const p of ['tree.json', 'README.md', 'entries.jsonl', 'human-tree.json']) {
    assert.ok(!ignore.includes(p), `.gitignore 误伤结构文件：${p}`);
  }
});

test('旧仓库自愈：已跟踪的旁账在下次写入时被摘出索引，工作区文件保留', { skip: SKIP }, async () => {
  const root = tmpRoot();
  const home = path.join(root, 'tree');
  fs.mkdirSync(home, { recursive: true });
  const tree = await freshTree(home, root);
  await writeTree(tree, { home, commit: true });

  // 模拟旧版本：旁账被 add -A 跟踪进历史（现在 .gitignore 会拦，故用 -f）
  seedSidecars(home);
  for (const s of SIDECARS) git(home, ['add', '-f', '--', s]);
  const legacy = git(home, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'legacy: add -A']);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.ok(trackedFiles(home).some((p) => p.startsWith('agent-file-events/')), '前置条件：旁账应已被跟踪');

  // 同一棵树再写入一次：要么走边界校正分支，要么走完整写入，两条路都必须把旁账摘出索引
  const w = await writeTree(tree, { home, commit: true });
  assert.equal(w.ok, true, JSON.stringify(w.git));
  assert.ok(Array.isArray(w.git.boundary?.removed) && w.git.boundary.removed.length > 0, '未报告摘除的旁账');

  const tracked = trackedFiles(home);
  for (const s of SIDECARS) {
    assert.ok(!tracked.includes(s), `旁账仍在索引：${s}`);
    assert.ok(fs.existsSync(path.join(home, s)), `摘索引时误删工作区文件：${s}`);
  }
  assert.equal(git(home, ['status', '--porcelain', '--', '.gitignore']).stdout.trim(), '', '.gitignore 不应因此变脏');
});

test('结构变化时：提交只含结构，旁账变更不入快照', { skip: SKIP }, async () => {
  const root = tmpRoot();
  const home = path.join(root, 'tree');
  fs.mkdirSync(home, { recursive: true });
  const tree = await freshTree(home, root);
  await writeTree(tree, { home, commit: true });

  // 旁账持续增长
  seedSidecars(home);
  fs.appendFileSync(path.join(home, 'audit.jsonl'), '{"seq":2}\n');

  // 结构真的变了
  const next = JSON.parse(JSON.stringify(tree));
  next.nodes[0].title = `${next.nodes[0].title}（边界测试）`;
  const w = await writeTree(next, { home, commit: true });
  assert.equal(w.ok, true, JSON.stringify(w.git));

  const files = commitFiles(home);
  assert.ok(files.includes('tree.json'), '结构变化应进提交');
  for (const s of SIDECARS) {
    assert.ok(!files.includes(s), `最新提交吞了旁账：${s}`);
  }
  // 投影的正文仍然由同一次重建产出（T3）
  assert.equal(fs.readFileSync(path.join(home, 'README.md'), 'utf8'), renderOutline(next));
});

test('旁账单独增长：提交里只出现结构文件', { skip: SKIP }, async () => {
  const root = tmpRoot();
  const home = path.join(root, 'tree');
  fs.mkdirSync(home, { recursive: true });
  const tree = await freshTree(home, root);
  await writeTree(tree, { home, commit: true });

  // 旁账持续增长：审计追加、证据新增 manifest
  seedSidecars(home);
  fs.appendFileSync(path.join(home, 'audit.jsonl'), '{"seq":2}\n');
  fs.writeFileSync(path.join(home, 'agent-file-events', 'manifests-b000001.json'), '{"m":1}\n');

  const again = await writeTree(tree, { home, commit: true });
  assert.equal(again.ok, true, JSON.stringify(again.git));

  // 即使这一步因投影时间戳变化产生提交，提交内容也只能是结构文件
  for (const f of commitFiles(home)) {
    assert.ok(TREE_SNAPSHOT_PATHS.includes(f), `提交里出现旁账：${f}`);
  }
  const tracked = trackedFiles(home);
  assert.ok(!tracked.some((p) => p.startsWith('agent-file-events/')), '旁账目录不应被跟踪');
  assert.ok(!tracked.includes('audit.jsonl'), '审计不应被跟踪');
  assert.ok(fs.existsSync(path.join(home, 'audit.jsonl')));
});
