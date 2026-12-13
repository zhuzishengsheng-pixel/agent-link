// tree.mjs 的契约测试：解析不编造、树形正确、TREE_HOME 只写自己的 git、API 三层入口。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseRegistry, mapStatus, parseWhen, firstPath, artifactEvidence,
  buildTree, writeTree, loadTree, renderOutline, findNode, subtreeOf,
  BOOTSTRAP_ITEMS, MAX_HASH_BYTES, treeHome, treeJsonPath,
} from '#core/tree.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HERE = path.join(__dirname, '..');
const HAS_GIT = (() => { try { return spawnSync('git', ['--version'], { windowsHide: true }).status === 0; } catch { return false; } })();
const NO_GIT = HAS_GIT ? false : '本机没有 git 可执行文件，跳过真实仓库用例';

const REGISTRY_FIXTURE = [
  '# 测试台账',
  '',
  '> 唯一事实来源。',
  '',
  '## 当前层级',
  '',
  '| 任务 | 阶段 | 角色 | sessionId | workspace / 根 | 合同 | 产物 | verifier | 更新时间 |',
  '|---|---|---|---|---|---|---|---|---|',
  '| T0 | active | Manager | `aaaa1111-9cbf-418f` | `qoder、cn` / `ROOTDIR` | — | 本目录 | — | 2026-10-26T02:50:00+08:00 |',
  '| PANEL-20261026 | accepted → closed | Owner（Worker） | `bbbb2222-feb2` | `CC_work\\panel` | `contracts/p.md` | `out/panel.txt`（12 B） | — | 2026-10-26T03:54:00+08:00 |',
  '| ROUTER-20261026 | delivered | Owner（Worker） | `cccc3333-8bfe` | `CC_work\\router` | — | — | — | 2026-10-26T03:38:07+08:00 |',
  '| ROUTER-20261026-FIX1 | accepted → closed | Owner（Worker） | `cccc3333-8bfe` | `CC_work\\router` | — | — | — | 2026-10-26T03:58:00+08:00 |',
  '',
  '## 三实例拓扑',
  '',
  '| 实例 | sessionId | ChatNut 名称 | 状态 |',
  '|---|---|---|---|',
  '| Windows WIN-SEC | `bbbb2222-feb2` | `win-sec` | 已注册 |',
  '',
  '## 状态规则',
  '',
  '- `draft` → `contracted` → `running`（这是规则，不是工作记录）',
  '',
  '## 2026-11-07 · 门五仪器修复 ACCEPT（win-sec）',
  '',
  '- **R7 门五仪器两处口径修复 ACCEPT**（房 #1250，正件 `ops/R7.md`）：说明文字',
  '- **DISK-R3 单① ACCEPT**（房 #1257，正件 `ops/DISK-R3.md`）：说明文字',
  '  - **子条目**：并入上一条，不另立任务',
  '- **仍待用户决定（未动）**：transcript 搬运等三件',
  '- **顺带一条引用同一产物**：`out/panel.txt` 复用',
];

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Windows 临时目录清理：rmSync 自带对 EPERM/ENOTEMPTY/EBUSY 等的有界重试（线性退避）。
// 重试耗尽仍删不掉时如实保留临时目录并记录告警，不抛错掩盖测试结果；其他错误照抛。
function removeTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'ENOTEMPTY' || err.code === 'EBUSY')) {
      console.warn(`[teardown] keeping temp dir, cleanup failed after bounded retries: ${dir} (${err.code})`);
      return;
    }
    throw err;
  }
}

function seedRepo(root) {
  fs.mkdirSync(path.join(root, 'out'), { recursive: true });
  fs.writeFileSync(path.join(root, 'out', 'panel.txt'), 'hello-panel\n');
  fs.mkdirSync(path.join(root, 'contracts'), { recursive: true });
  fs.writeFileSync(path.join(root, 'contracts', 'p.md'), '# 合同\n');
}

// ---------- 纯函数：解析 ----------

test('parseRegistry：主表 + 分节 bullet + 子条目并入 + 规则分节不生成任务', () => {
  const text = REGISTRY_FIXTURE.join('\n').replace(/ROOTDIR/g, 'C:\\root');
  const { records, stats } = parseRegistry(text);
  assert.equal(stats.tableRows, 4, '主任务表 4 行');
  assert.equal(stats.bullets, 4, '分节 bullet 4 条（状态规则那一节不算）');
  assert.equal(stats.nestedMerged, 1, '缩进子条目并入上一条');
  assert.equal(stats.skipped.length, 0);
  assert.equal(stats.undone, 1, '原文「仍待用户决定（未动）」照实计一条');

  const panel = records.find((r) => r.id === 'PANEL-20261026');
  assert.equal(panel.status, 'done');
  assert.equal(panel.assignee, 'win-sec', 'sessionId → 实例名（拓扑表给映射）');
  assert.equal(panel.artifact, 'out/panel.txt');
  assert.ok(panel.when);
  const router = records.find((r) => r.id === 'ROUTER-20261026');
  assert.equal(router.status, 'running');
  assert.equal(router.artifact, null, '产物列没有路径就不编');

  const rule = records.find((r) => /draft/.test(r.title));
  assert.equal(rule, undefined, '状态规则分节不是工作记录');

  const r7 = records.find((r) => /R7 门五仪器/.test(r.title));
  assert.equal(r7.kind, 'bullet');
  assert.ok(r7.line > 0, 'bullet 带 registry.md 行号');

  const disk = records.find((r) => /DISK-R3 单①/.test(r.title));
  assert.equal(disk.subNotes.length, 1, '子条目留在父条目的 provenance 里');
  assert.match(disk.subNotes[0].text, /子条目/);
});

test('mapStatus / parseWhen / firstPath：阶段映射与时间、路径提取的可预期行为', () => {
  assert.equal(mapStatus('accepted → closed（…待对侧自报）'), 'done');
  assert.equal(mapStatus('delivered → FIX1 in_progress'), 'running');
  assert.equal(mapStatus('claimed → in_progress'), 'running');
  assert.equal(mapStatus('rejected'), 'blocked');
  assert.equal(mapStatus(''), 'pending');
  assert.equal(mapStatus('PASS（M1–M3 复审）'), 'done');

  const w = parseWhen('（2026-11-07 18:37 管理方现读）');
  assert.ok(w && w.startsWith('2026-11-07'));
  assert.equal(parseWhen('没有日期'), null);

  assert.equal(firstPath('产物 `ops/R7.md` 7,070 B'), 'ops/R7.md');
  assert.equal(firstPath('绝对路径 D:\\a\\b\\c.md 在此'), 'D:\\a\\b\\c.md');
  assert.equal(firstPath('没有路径只有 123 B'), null);
});

test('artifactEvidence：真文件给 bytes/sha256，缺失/过大/目录如实标，不谎报', () => {
  const root = tmpDir('tree-ev-');
  seedRepo(root);
  const ok = artifactEvidence('out/panel.txt', { bases: [root] });
  const buf = fs.readFileSync(path.join(root, 'out', 'panel.txt'));
  assert.equal(ok.exists, true);
  assert.equal(ok.bytes, buf.length);
  assert.equal(ok.sha256, crypto.createHash('sha256').update(buf).digest('hex'));

  const miss = artifactEvidence('nope.md', { bases: [root] });
  assert.equal(miss.exists, false);
  assert.equal(miss.missing, true);
  assert.equal(miss.reason, 'not-found');

  const rel = artifactEvidence('a/b.md');
  assert.equal(rel.missing, true);
  assert.equal(rel.reason, 'unresolved-relative', '没有基目录就不瞎猜相对路径');

  const dir = artifactEvidence('out', { bases: [root] });
  assert.equal(dir.exists, true);
  assert.equal(dir.directory, true);

  // 超限文件只报字节，不算 sha256
  const big = path.join(root, 'big.bin');
  fs.writeFileSync(big, Buffer.alloc(MAX_HASH_BYTES + 10, 1));
  const bev = artifactEvidence(big);
  assert.equal(bev.exists, true);
  assert.equal(bev.sha256, null);
  assert.equal(bev.skipped, 'too-large');
});

// ---------- 建树 ----------

test('buildTree：root → 项目 → 轮次 → 任务/产物，计数自洽，不编造，可复跑', async (t) => {
  const root = tmpDir('tree-build-');
  t.after(() => removeTempDir(root));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  seedRepo(repo);
  const regPath = path.join(root, 'registry.md');
  fs.writeFileSync(regPath, REGISTRY_FIXTURE.join('\n').replace(/ROOTDIR/g, repo.replace(/\\/g, '\\\\')));
  const home = path.join(root, 'tree-home');

  const { tree, stats } = await buildTree({ registryMd: regPath, repo, treeHomeDir: home, withGit: false, now: new Date('2026-11-11T00:00:00Z') });
  assert.equal(stats.tableRows, 4);
  assert.equal(tree.version, 1);
  assert.deepEqual(tree.roots, ['root']);

  const byId = new Map(tree.nodes.map((n) => [n.id, n]));
  const rootNode = byId.get('root');
  assert.equal(rootNode.type, 'root');
  assert.ok(rootNode.children.length >= 3, '根下至少：agent-link 自举 + 面板 + 路由器');

  const parentsExist = (node) => {
    let cur = node;
    const seen = new Set();
    while (cur && cur.parentId) {
      assert.ok(byId.has(cur.parentId), `父节点必须存在：${cur.id} → ${cur.parentId}`);
      assert.ok(!seen.has(cur.id), '不能有环');
      seen.add(cur.id);
      cur = byId.get(cur.parentId);
    }
    return cur && cur.id === 'root';
  };
  for (const n of tree.nodes) assert.ok(parentsExist(n), `节点必须挂到 root 下：${n.id}`);

  // 节点结构字段齐全
  for (const n of tree.nodes) {
    for (const k of ['id', 'parentId', 'type', 'title', 'status', 'assignee', 'createdBy', 'createdAt', 'updatedAt', 'git', 'artifacts', 'links', 'provenance']) {
      assert.ok(k in n, `节点缺字段 ${k}：${n.id}`);
    }
    assert.ok(['root', 'group', 'project', 'iteration', 'task', 'artifact', 'skill'].includes(n.type));
    assert.ok(Array.isArray(n.artifacts) && Array.isArray(n.links));
    assert.ok(n.provenance && typeof n.provenance === 'object');
  }

  // 自举那支：只有在 data/bootstrap.json 存在时才建（发布版无该文件）。断言随数据走，不写死 21。
  if (BOOTSTRAP_ITEMS.length) {
    const al = tree.nodes.find((n) => n.type === 'project' && /agent-link（Agent 的微信）/.test(n.title));
    assert.ok(al, '有自举数据就必须有项目');
    assert.equal(al.counts.tasks, BOOTSTRAP_ITEMS.length);
    assert.equal(al.counts.done, BOOTSTRAP_ITEMS.length);
    const alIts = tree.nodes.filter((n) => n.parentId === al.id && n.type === 'iteration');
    assert.equal(alIts.length, 6, '平台/面板/客户端/基础设施/跨实例/技能');
    assert.deepEqual(alIts.map((n) => n.title).sort(), ['客户端', '基础设施', '平台', '技能', '跨实例', '面板'].sort());
    assert.ok(tree.nodes.some((n) => n.parentId === al.id && n.type === 'skill' && /agent-link-dev/.test(n.title)), 'agent-link-dev 技能节点');
  }

  // 面板项目：任务挂在「轮次」下，产物节点带真证据
  const panel = tree.nodes.find((n) => n.type === 'project' && n.title === '管理面板（PANEL）');
  assert.ok(panel);
  const panelIt = tree.nodes.filter((n) => n.parentId === panel.id);
  assert.equal(panelIt.length, 1);
  assert.equal(panelIt[0].type, 'iteration');
  assert.equal(panelIt[0].title, '主轮（2026-10-26）');
  const panelTask = tree.nodes.find((n) => n.parentId === panelIt[0].id && n.type === 'task');
  assert.equal(panelTask.status, 'done');
  assert.equal(panelTask.assignee, 'win-sec');
  assert.equal(panelTask.provenance.source, 'registry.md');
  assert.ok(panelTask.provenance.line > 0);
  const ev = panelTask.artifacts[0];
  assert.equal(ev.exists, true);
  assert.ok(ev.sha256 && ev.bytes > 0);
  const art = tree.nodes.find((n) => n.parentId === panelTask.id && n.type === 'artifact');
  assert.ok(art, '存在的产物要落成 artifact 节点');
  assert.equal(art.artifacts[0].sha256, ev.sha256);

  // FIX1 归到同一项目的独立轮次
  const router = tree.nodes.find((n) => n.type === 'project' && /路由器/.test(n.title));
  const routerIts = tree.nodes.filter((n) => n.parentId === router.id).map((n) => n.title);
  assert.ok(routerIts.some((t) => /主轮/.test(t)));
  assert.ok(routerIts.some((t) => /FIX1/.test(t)));

  // 缺口：产物列没有路径的任务，artifacts 为空，不编
  const routerTask = tree.nodes.find((n) => n.type === 'task' && /^ROUTER-20261026 ·/.test(n.title));
  assert.ok(routerTask);
  assert.deepEqual(routerTask.artifacts, []);

  // 同一真实产物被两处引用 → 互相连一条（跨项目串联）
  assert.ok(tree.counts.crossArtifactLinks >= 2, 'crossArtifactLinks=' + tree.counts.crossArtifactLinks);
  const linked = tree.nodes.filter((n) => n.links.some((l) => l.type === 'shares-artifact'));
  assert.ok(linked.length >= 2);

  // 计数自洽
  const c = tree.counts;
  assert.equal(c.total, tree.nodes.length);
  assert.equal(c.tasks, tree.nodes.filter((n) => n.type === 'task').length);
  assert.equal(c.projects, tree.nodes.filter((n) => n.type === 'project').length);
  assert.equal(c.iterations, tree.nodes.filter((n) => n.type === 'iteration').length);
  assert.equal(c.tasks, stats.tableRows + stats.bullets + BOOTSTRAP_ITEMS.length - 0, '任务 = 主表行 + bullet + 自举（子条目已并入）');

  // 幂等：同输入重建，节点 id 与计数一致（不重复堆）
  const again = await buildTree({ registryMd: regPath, repo, treeHomeDir: home, withGit: false, now: new Date('2026-11-11T01:00:00Z') });
  assert.equal(again.tree.nodes.length, tree.nodes.length);
  assert.deepEqual(again.tree.nodes.map((n) => n.id), tree.nodes.map((n) => n.id));

  // 大纲：缩进层级可读，带状态标记
  const outline = renderOutline(tree);
  assert.match(outline, /项目树（自动生成/);
  assert.match(outline, /\n {2}- /);
  assert.match(outline, /\n {4}- /);
  assert.match(outline, /\[x\]/);
  assert.match(outline, /\[ \]/, '未动的条目在大纲里是 [ ]');
});

test('buildTree：registry.md 缺失也出树，如实标 not-found（不假装有数据）', { skip: BOOTSTRAP_ITEMS.length ? false : '发布环境无自举数据' }, async (t) => {
  const root = tmpDir('tree-regmiss-');
  t.after(() => removeTempDir(root));
  const { tree } = await buildTree({ registryMd: path.join(root, 'nope.md'), repo: root, treeHomeDir: path.join(root, 'h'), withGit: false });
  assert.equal(tree.registry.available, false);
  assert.equal(tree.registry.reason, 'not-found');
  assert.equal(tree.counts.projects, 1, '只有 agent-link 自举那一支');
  assert.equal(tree.counts.tasks, BOOTSTRAP_ITEMS.length);
});

test('buildTree：真实 registry.md（存在才测）——解析稳定、坏行为 0', { skip: fs.existsSync(process.env.AGENT_LINK_REGISTRY_MD || path.join(os.homedir(), 'Documents', 'Qoder', 'trust-mechanism-20261025', 'registry.md')) ? false : '本机没有 registry.md' }, async () => {
  // entriesHome 指到一个不存在的目录：这条用例只验 registry 解析计数，不掺本机活实录。
  const { tree, stats } = await buildTree({ withGit: false, entriesHome: path.join(os.tmpdir(), 'agent-link-no-entries', String(process.pid)) });
  assert.equal(tree.registry.available, true);
  assert.equal(tree.entries.available, false);
  assert.ok(stats.tableRows >= 10, `主表行 ${stats.tableRows}`);
  assert.ok(stats.bullets >= 50, `分节 bullet ${stats.bullets}`);
  assert.equal(stats.skipped.length, 0, '真实台账不该有解析失败的行');
  assert.ok(tree.counts.projects >= 15);
  assert.equal(tree.counts.tasks, stats.tableRows + stats.bullets + BOOTSTRAP_ITEMS.length);
});

// ---------- 写盘 + 提交 ----------

test('writeTree：只在 TREE_HOME 建 git 并提交，重建即新版本；代码仓库不动', { skip: NO_GIT }, async (t) => {
  const root = tmpDir('tree-write-');
  t.after(() => removeTempDir(root));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  seedRepo(repo);
  // 代码仓库自己也是 git：结束时它的 HEAD 必须没变（我们绝不提交它）。
  const git = (args, cwd = repo) => spawnSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' });
  assert.equal(git(['init']).status, 0);
  assert.equal(git(['add', '-A']).status, 0);
  assert.equal(git(['-c', 'user.email=t@e', '-c', 'user.name=T', 'commit', '-m', 'code']).status, 0);
  const codeHeadBefore = git(['rev-parse', 'HEAD']).stdout.trim();
  const codeStatusBefore = git(['status', '--porcelain']).stdout.trim();

  const regPath = path.join(root, 'registry.md');
  fs.writeFileSync(regPath, REGISTRY_FIXTURE.join('\n').replace(/ROOTDIR/g, repo));
  const home = path.join(root, 'tree-home');

  const { tree } = await buildTree({ registryMd: regPath, repo, treeHomeDir: home });
  const w1 = await writeTree(tree, { home });
  assert.equal(w1.ok, true);
  assert.equal(w1.git.initialized, true);
  assert.equal(w1.git.commit.ok, true);
  assert.ok(w1.treeJson.bytes > 1000);
  assert.equal(w1.treeJson.sha256, crypto.createHash('sha256').update(fs.readFileSync(path.join(home, 'tree.json'))).digest('hex'));
  assert.ok(fs.existsSync(path.join(home, 'README.md')));
  assert.match(fs.readFileSync(path.join(home, 'README.md'), 'utf8'), /项目树（自动生成/);

  // 第二次 build：又是一个 commit，历史即版本树
  const { tree: tree2 } = await buildTree({ registryMd: regPath, repo, treeHomeDir: home });
  const w2 = await writeTree(tree2, { home });
  assert.equal(w2.git.commit.ok, true);
  const log = git(['log', '--oneline'], home).stdout.trim().split(/\r?\n/);
  assert.equal(log.length, 2, '应该有两条 tree 提交');
  assert.ok(log.every((l) => /tree: \d+ 节点/.test(l)));
  assert.equal(git(['ls-tree', '-r', '--name-only', 'HEAD'], home).stdout.trim().split(/\r?\n/).sort().join(','), '.gitignore,README.md,tree.json');

  // 代码仓库：HEAD 与工作区都没被我们碰过
  assert.equal(git(['rev-parse', 'HEAD']).stdout.trim(), codeHeadBefore);
  assert.equal(git(['status', '--porcelain']).stdout.trim(), codeStatusBefore);
  assert.ok(!fs.existsSync(path.join(home, '..', 'repo', '.git', 'refs', 'heads', 'tree')), '代码仓库不该出现 tree 分支');
});

test('loadTree：有 tree.json 就读它；没有就现算一份并标 built-in-memory', async (t) => {
  const root = tmpDir('tree-load-');
  t.after(() => {
    delete process.env.AGENT_LINK_TREE_HOME;
    removeTempDir(root);
  });
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  seedRepo(repo);
  const regPath = path.join(root, 'registry.md');
  fs.writeFileSync(regPath, REGISTRY_FIXTURE.join('\n').replace(/ROOTDIR/g, repo));
  const home = path.join(root, 'tree-home');
  process.env.AGENT_LINK_TREE_HOME = home;

  const first = await loadTree({ registryMd: regPath, withGit: false });
  assert.equal(first.ok, true);
  assert.equal(first.tree.meta.source, 'built-in-memory');
  assert.ok(first.warning, '应该给一条提醒（树还没落盘）');
  assert.equal(treeJsonPath(), path.join(home, 'tree.json'));
  assert.equal(treeHome(), home);

  const w = await writeTree(first.tree, { home, commit: false });
  assert.equal(w.ok, true);
  const second = await loadTree({ registryMd: regPath, withGit: false });
  assert.equal(second.tree.meta.source, 'tree.json');
  assert.equal(second.warning, null);
});

test('findNode / subtreeOf：按 id 找节点与取子树', async (t) => {
  const root = tmpDir('tree-sub-');
  t.after(() => removeTempDir(root));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  seedRepo(repo);
  const regPath = path.join(root, 'registry.md');
  fs.writeFileSync(regPath, REGISTRY_FIXTURE.join('\n').replace(/ROOTDIR/g, repo));
  const { tree } = await buildTree({ registryMd: regPath, repo, treeHomeDir: path.join(root, 'h'), withGit: false });

  const panel = tree.nodes.find((n) => n.type === 'project' && n.title === '管理面板（PANEL）');
  assert.equal(findNode(tree, panel.id).id, panel.id);
  assert.equal(findNode(tree, 'nope'), null);
  assert.equal(subtreeOf(tree, 'nope'), null);
  const sub = subtreeOf(tree, panel.id);
  assert.ok(sub.length >= 3, '项目 + 轮次 + 任务 + 产物');
  assert.equal(sub[0].id, panel.id);
  assert.ok(sub.every((n) => n.id === panel.id || n.id.startsWith(panel.id + '/') || sub.some((x) => x.id === n.parentId)));
});

// ---------- HTTP API ----------

function startPanel(home, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const proc = spawn(process.execPath, [path.join(HERE, 'panel', 'server.mjs')], {
      env: { ...process.env, AGENT_LINK_HOME: home, PANEL_PORT: String(port), ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => { proc.kill(); reject(new Error('panel start timeout')); }, 10000);
    proc.stdout.on('data', (d) => {
      out += d.toString();
      if (out.includes('[panel]')) { clearTimeout(timer); resolve({ proc, base: `http://127.0.0.1:${port}` }); }
    });
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('exit', (code) => { if (!out.includes('[panel]')) { clearTimeout(timer); reject(new Error(`panel exited ${code}`)); } });
  });
}

test('面板 API：/api/tree 全量、?node= 子树、/api/tree/git 只读、坏节点 404', { skip: NO_GIT || !BOOTSTRAP_ITEMS.length ? '无 git 或无自举数据' : false }, async (t) => {
  const root = tmpDir('tree-api-');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  seedRepo(repo);
  const git = (args, cwd = repo) => spawnSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' });
  assert.equal(git(['init']).status, 0);
  assert.equal(git(['add', '-A']).status, 0);
  assert.equal(git(['-c', 'user.email=t@e', '-c', 'user.name=T', 'commit', '-m', '面板种子提交']).status, 0);

  const regPath = path.join(root, 'registry.md');
  fs.writeFileSync(regPath, REGISTRY_FIXTURE.join('\n').replace(/ROOTDIR/g, repo));
  const treeHomeDir = path.join(home, 'project-tree');

  const { tree } = await buildTree({ registryMd: regPath, repo, treeHomeDir });
  await writeTree(tree, { home: treeHomeDir, commit: false });

  const { proc, base } = await startPanel(home, { AGENT_LINK_REGISTRY_MD: regPath, AGENT_LINK_TREE_HOME: treeHomeDir, AGENT_LINK_REPO: repo });
  t.after(() => { proc.kill(); removeTempDir(root); });

  await t.test('GET /api/tree：整棵树 + 计数 + 真 git', async () => {
    const r = await fetch(`${base}/api/tree`).then((x) => x.json());
    assert.equal(r.ok, true);
    assert.equal(r.version, 1);
    assert.equal(r.treeHome, treeHomeDir);
    assert.equal(r.counts.total, r.nodes.length);
    assert.ok(r.counts.tasks >= 21);
    assert.ok(r.registry.available);
    assert.equal(r.repo.git.branch === 'master' || r.repo.git.branch === 'main', true);
    assert.match(r.repo.git.head, /^[0-9a-f]{40}$/);
    const al = r.nodes.find((n) => n.type === 'project' && /agent-link（Agent 的微信）/.test(n.title));
    assert.ok(al.git, 'agent-link 节点带真 git');
    assert.equal(al.git.commit.subject, '面板种子提交');
  });

  await t.test('GET /api/tree?node=<id>：子树 + 404', async () => {
    const all = await fetch(`${base}/api/tree`).then((x) => x.json());
    const al = all.nodes.find((n) => n.type === 'project' && /agent-link（Agent 的微信）/.test(n.title));
    const r = await fetch(`${base}/api/tree?node=${encodeURIComponent(al.id)}`).then((x) => x.json());
    assert.equal(r.ok, true);
    assert.equal(r.node.id, al.id);
    assert.ok(r.nodes.length > 5);
    assert.ok(r.nodes.every((n) => n.id === al.id || n.id.includes('/')));
    assert.equal(r.counts.total, r.nodes.length);
    const bad = await fetch(`${base}/api/tree?node=nope`);
    assert.equal(bad.status, 404);
    const body = await bad.json();
    assert.equal(body.error.code, 'NO_NODE');
    assert.ok(body.error.next);
  });

  await t.test('GET /api/tree/git?node=<id>：branch/head/log 只读；无 git 的节点如实拒绝', async () => {
    const all = await fetch(`${base}/api/tree`).then((x) => x.json());
    const al = all.nodes.find((n) => n.type === 'project' && /agent-link（Agent 的微信）/.test(n.title));
    const g = await fetch(`${base}/api/tree/git?node=${encodeURIComponent(al.id)}`).then((x) => x.json());
    assert.equal(g.ok, true);
    assert.match(g.head, /^[0-9a-f]{40}$/);
    assert.ok(Array.isArray(g.log) && g.log.length >= 1);
    assert.match(g.log[0], /面板种子提交/);
    assert.equal(g.repo, repo);

    const panel = all.nodes.find((n) => n.type === 'project' && n.title === '管理面板（PANEL）');
    const ng = await fetch(`${base}/api/tree/git?node=${encodeURIComponent(panel.id)}`).then((x) => x.json());
    assert.equal(ng.ok, false);
    assert.equal(ng.error.code, 'NO_GIT');
    assert.ok(ng.error.next);

    const missing = await fetch(`${base}/api/tree/git?node=nope`).then((x) => x.json());
    assert.equal(missing.ok, false);
    assert.equal(missing.error.code, 'NO_NODE');
    const noParam = await fetch(`${base}/api/tree/git`);
    assert.equal(noParam.status, 400);
  });

  await t.test('GET /api/index：带树元信息（version=size:mtime）与 machine pointers', async () => {
    const r = await fetch(`${base}/api/index`).then((x) => x.json());
    assert.equal(r.ok, true);
    assert.equal(r.tree.available, true);
    assert.match(r.tree.version, /^\d+:\d+$/);
    assert.equal(r.tree.counts.total, r.tree.counts.total);
    assert.ok(r.pointers.tree.includes('/api/tree'));
    assert.ok(r.pointers.treeGit.includes('/api/tree/git'));
    // 老端点照常
    assert.equal(Array.isArray(r.messages), true);
    assert.equal(Array.isArray(r.projects), true);
  });

  await t.test('HTML：顶 tab 仍是「项目」，页面挂着树的两栏骨架', async () => {
    // S2 起根路径 302 到主界面 client，内核页改由 /kernel 提供，这里探内核页
    const html = await fetch(`${base}/kernel`).then((x) => x.text());
    assert.ok(html.includes('data-view="task">项目'));
    assert.ok(html.includes('id="tree-root"'));
    assert.ok(html.includes('id="tree-detail"'));
    assert.ok(!html.includes('任务板'));
    const js = await fetch(`${base}/app.js`).then((x) => x.text());
    assert.ok(js.includes('/api/tree'));
    assert.ok(!/\.innerHTML\s*=/.test(js), '全部走 textContent，不写 innerHTML');
  });
});

test('面板 /api/tree：TREE_HOME 没建也能看（现算一份，不写盘）', { skip: BOOTSTRAP_ITEMS.length ? false : '发布环境无自举数据' }, async (t) => {
  const root = tmpDir('tree-apinobuild-');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const regPath = path.join(root, 'registry.md');
  fs.writeFileSync(regPath, REGISTRY_FIXTURE.join('\n').replace(/ROOTDIR/g, root));
  const { proc, base } = await startPanel(home, { AGENT_LINK_REGISTRY_MD: regPath, AGENT_LINK_TREE_HOME: path.join(home, 'project-tree') });
  t.after(() => { proc.kill(); removeTempDir(root); });

  const r = await fetch(`${base}/api/tree`).then((x) => x.json());
  assert.equal(r.ok, true);
  assert.equal(r.meta.source, 'built-in-memory');
  assert.ok(r.warning);
  assert.ok(r.counts.tasks >= 21);
  assert.equal(fs.existsSync(path.join(home, 'project-tree')), false, '现算不写盘');
  const idx = await fetch(`${base}/api/index`).then((x) => x.json());
  assert.equal(idx.tree.available, false);
  assert.equal(idx.tree.reason, 'not-built');
  assert.ok(idx.tree.next);
});