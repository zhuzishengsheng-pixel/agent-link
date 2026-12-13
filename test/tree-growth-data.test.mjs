import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(root, 'client', 'public', 'project.js'), 'utf8')
  .replace(/export \{ NativeProject \};|export default NativeProject;/g, '');

function humanProject(id, title, extra = {}) {
  return { id, title, status: 'done', milestones: [], ...extra };
}

const fixture = {
  ok: true,
  instances: [
    {
      name: 'local', label: '本机', ok: true,
      tree: {
        roots: ['root'],
        nodes: [
          { id: 'root', parentId: null, type: 'root', title: '全部', children: ['g:main'] },
          { id: 'g:main', parentId: 'root', type: 'group', title: '主分组', children: ['p:panel', 'p:agent', 'p:comm', 'p:router', 'p:other'] },
          { id: 'p:panel', parentId: 'g:main', type: 'project', title: '管理面板', children: [] },
          { id: 'p:agent', parentId: 'g:main', type: 'project', title: 'Agent Link', assignee: '维护者', children: ['t:blocked', 't:s1', 't:s2'], git: { head: 'a'.repeat(40) }, artifacts: [{ path: 'D:/proof/receipt.json', bytes: 128, sha256: 'b'.repeat(64) }] },
          { id: 't:blocked', parentId: 'p:agent', type: 'task', title: '等待桥接验收', status: 'blocked', assignee: '验收者', children: [] },
          { id: 't:s1', parentId: 'p:agent', type: 'task', title: '同一会话溯源一', sessionId: 's:shared', children: [] },
          { id: 't:s2', parentId: 'p:agent', type: 'task', title: '同一会话溯源二', sessionId: 's:shared', children: [] },
          { id: 'p:comm', parentId: 'g:main', type: 'project', title: '通信', children: [] },
          { id: 'p:router', parentId: 'g:main', type: 'project', title: '路由器', children: [] },
          { id: 'p:other', parentId: 'g:main', type: 'project', title: '其他记录', children: [] },
        ],
        human: {
          available: true,
          projects: [
            humanProject('p:panel', '管理面板（PANEL）', { retired: true, retiredReason: '并入客户端原生项目页', inheritedInto: ['Agent Link'], orderAt: '2026-11-01' }),
            humanProject('p:agent', 'Agent Link', { status: 'running', dependsOn: ['通信'], orderAt: '2026-11-11', milestones: [{ id: 'm:cross', title: '跨实例闭环', status: 'running', at: '2026-11-20', evidence: ['D:/proof/receipt.json'] }] }),
            humanProject('p:comm', '通信', { orderAt: '2026-11-01', milestones: [{ id: 'm:base', title: '基础协议', status: 'done', at: '2026-11-02', evidence: [] }] }),
            humanProject('p:router', '路由器', { retired: true, retiredReason: '降为可选件', orderAt: '2026-11-03' }),
            humanProject('p:other', '其他记录', { orderAt: '2026-10-20' }),
            humanProject('p:ops', '运行体系与自动化（Ops）', { orderAt: '2026-11-04' }),
          ],
        },
      },
    },
    {
      name: 'linux', label: 'Linux', ok: true,
      tree: {
        roots: ['root'],
        nodes: [{ id: 'root', parentId: null, type: 'root', title: '全部', children: ['p:agent'] }, { id: 'p:agent', parentId: 'root', type: 'project', title: 'Agent Link', children: [] }],
        human: { available: true, projects: [humanProject('p:agent', 'Agent Link', { status: 'running', orderAt: '2026-11-12' })] },
      },
    },
    {
      name: 'win-sec', label: 'WIN-SEC', ok: false, error: { code: 'UNREACHABLE', message: '离线' },
      sessions: { ok: true, total: 5, samples: [
        { id: 's:1', title: '会话一', updatedAt: '2026-11-21T00:00:00Z' },
        { id: 's:2', title: '会话二', updatedAt: '2026-11-22T00:00:00Z' },
      ] },
    },
  ],
};

function ownerRoutingFixture() {
  const rawProject = (id, title, owner, children = [], extra = {}) => ({
    id, parentId: 'g:main', type: 'project', title, owner, children, status: 'pending', ...extra,
  });
  const projects = [
    rawProject('p:sec', '安全项目', 'win-sec', ['p:sec/i:1'], {
      status: 'running', summary: '安全子树', evidenceRef: 'tree://fixture/sec', assignee: '安全负责人', counts: { tasks: 1 },
    }),
    rawProject('p:main', '主实例项目', 'win-main', ['p:main/i:1']),
    rawProject('p:dep', '依赖项目', 'win-sec', [], { status: 'running', dependsOn: ['local::p:target'] }),
    rawProject('p:target', '留守项目', ''),
    rawProject('p:shared', '共享项目', 'shared'),
    rawProject('p:unknown', '未知项目', 'unknown'),
    rawProject('p:local-win', '本机待定项目', 'local-win'),
    rawProject('p:missing', '无目标组项目', 'no-such-instance'),
    rawProject('p:empty', '空负责人项目', ''),
    rawProject('p:almost', '非精确匹配项目', 'win-sec-extra'),
  ];
  return {
    ok: true,
    instances: [
      {
        name: 'local', label: '本机', ok: true,
        sessions: { ok: true, total: 2, samples: [
          { id: 'local-s1', title: '本机会话一', state: 'working' },
          { id: 'local-s2', title: '本机会话二' },
        ] },
        tree: {
          roots: ['root'],
          nodes: [
            { id: 'root', parentId: null, type: 'root', title: '全部', children: ['g:main'] },
            { id: 'g:main', parentId: 'root', type: 'group', title: '主分组', children: projects.map((p) => p.id), counts: { projects: projects.length, tasks: 1 } },
            ...projects,
            { id: 'p:sec/i:1', parentId: 'p:sec', type: 'iteration', title: '安全轮次', children: ['p:sec/i:1/t:1', 'p:sec/i:1/a:1'] },
            { id: 'p:sec/i:1/t:1', parentId: 'p:sec/i:1', type: 'task', title: '安全任务', status: 'blocked', sessionId: 'sec-session-ref', children: [] },
            { id: 'p:sec/i:1/a:1', parentId: 'p:sec/i:1', type: 'artifact', title: '安全产物', path: 'proof/sec.txt', children: [] },
            { id: 'p:main/i:1', parentId: 'p:main', type: 'iteration', title: '主实例轮次', children: [] },
          ],
          human: { available: true, projects: [
            { id: 'p:sec', title: '安全项目', status: 'running', milestones: [] },
            { id: 'p:main', title: '主实例项目', milestones: [] },
            { id: 'p:dep', title: '依赖项目', status: 'running', dependsOn: ['local::p:target'], milestones: [] },
            { id: 'p:target', title: '留守项目', milestones: [] },
          ] },
        },
      },
      {
        name: 'linux', label: 'Linux', ok: true,
        tree: {
          roots: ['root'],
          nodes: [
            { id: 'root', parentId: null, type: 'root', title: '全部', children: ['p:same'] },
            { id: 'p:same', parentId: 'root', type: 'project', title: '安全项目', owner: 'linux', children: [] },
          ],
          human: { available: true, projects: [{ id: 'p:same', title: '安全项目', milestones: [] }] },
        },
      },
      {
        name: 'win-sec', label: 'WIN-SEC', ok: false, error: { code: 'NO_PANEL' },
        sessions: { ok: true, total: 1, samples: [{ id: 'sec-s1', title: 'WIN-SEC 会话' }] },
      },
      {
        name: 'win-main', label: 'WIN-MAIN', ok: false, error: { code: 'NO_PANEL' },
        sessions: { ok: true, total: 1, samples: [{ id: 'main-s1', title: 'WIN-MAIN 会话' }] },
      },
    ],
  };
}

function boot(withCrypto = false, identitySource = null, aggregate = fixture, viewMode = 'tech') {
  const store = new Map();
  const sandbox = {
    console, URL, URLSearchParams, setTimeout, clearTimeout,
    document: { querySelector() { return null; }, querySelectorAll() { return []; }, addEventListener() {} },
    localStorage: { getItem: (k) => store.get(k) || null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
  };
  if (identitySource) sandbox.AgentLinkSource = identitySource;
  if (withCrypto) { sandbox.crypto = crypto.webcrypto; sandbox.TextEncoder = TextEncoder; }
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'project.js' });
  const app = sandbox.NativeProject;
  app.state.instance = '__all__';
  app.state.viewMode = viewMode;
  app.state.aggregate = aggregate;
  return app;
}

test('D8 真实数据映射：单根、会话不入图、聚合口径保持不变', () => {
  const app = boot();
  const aggregate = app.aggregateTree();
  const growth = app.growthTree();
  assert.equal(growth.layoutMode, 'growth');
  assert.equal(growth.roots.length, 1);
  assert.equal(growth.meta.projects, aggregate.meta.projects);
  assert.equal(growth.meta.milestones, aggregate.meta.milestones);
  assert.equal(growth.meta.done, aggregate.meta.done);
  assert.equal(growth.meta.sessionsAsNodes, 0);
  assert.equal(growth.projectLayer, true);
  assert.equal(growth.projectLayerProjects.length, 6);
  assert.equal(growth.meta.treeProjects, 6);
  assert.equal(growth.meta.projects, 7);
  assert.equal(growth.meta.supplementalProjects, 1);
  assert.ok(growth.nodes.every((n) => !n.sessionId));
  const local = growth.nodes.find((n) => n.type === 'group' && n.instance === 'local');
  const winsec = growth.nodes.find((n) => n.type === 'group' && n.instance === 'win-sec');
  assert.deepEqual({ ...local.counts }, { ...aggregate.nodes.find((n) => n.id === 'agg:local').counts });
  assert.equal(winsec.counts.sessions, 5);
});

test('D8 真实退役证据生成决策与灰桩，无后继只留灰桩', () => {
  const growth = boot().growthTree();
  const decision = growth.nodes.find((n) => n.type === 'decision' && n.sourceId === 'local::p:panel');
  assert.ok(decision);
  assert.equal(decision.at, '2026-11-01');
  assert.ok(decision.abandoned.length);
  const panelStump = growth.nodes.find((n) => n.id === 'growth:s:local::p:panel');
  assert.equal(panelStump.parentId, decision.id);
  assert.equal(panelStump.retired, true);
  const router = growth.nodes.find((n) => n.id === 'growth:s:local::p:router');
  assert.ok(router);
  assert.equal(router.parentId, 'growth:g:local');
});

test('D8 会话只留实例详情溯源；无树实例仅状态卡，重复实例项目保留', () => {
  const growth = boot().growthTree();
  const winsec = growth.nodes.find((n) => n.type === 'group' && n.instance === 'win-sec');
  assert.equal(winsec.treeUnavailable, true);
  assert.equal(winsec.summary, '项目树读取失败 · UNREACHABLE');
  assert.equal(winsec.noPanel, false);
  assert.equal(winsec.sessionSamples.length, 2);
  assert.equal(winsec.counts.sessions, 5);
  assert.equal(winsec.children.length, 0);
  assert.ok(!growth.nodes.some((n) => n.type === 'fold' && n.foldKind === 'sessions'));
  assert.ok(!growth.nodes.some((n) => n.sessionId));
  const linux = growth.nodes.find((n) => n.type === 'project' && n.instance === 'linux');
  assert.ok(linux);
  assert.equal(linux.sourceId, 'linux::p:agent');
  const local = growth.nodes.find((n) => n.type === 'group' && n.instance === 'local');
  assert.equal(local.counts.treeProjects, 5);
  assert.equal(local.counts.projects, 6);
  assert.equal(local.counts.sessions, null);
  assert.equal(local.counts.sessionRefs, 2);
});

test('实例贡献与同机树源分层：有贡献不降级 NO_PANEL，零贡献才标 NO_PANEL', () => {
  const identitySource = {
    contributionView(name) {
      if (name === 'win-main') return { actor: name, nodes: 73, projects: 3 };
      if (name === 'workbuddy') return { actor: name, nodes: 0, projects: 0 };
      return null;
    },
    machineIdentityFor(name) {
      return name === 'win-main' || name === 'local'
        ? { name: 'WIN-MAIN', instance: 'win-main', treeSource: 'local' }
        : null;
    },
    treeSourceView() { return { ok: true, state: 'current', text: 'TREE_HOME@git c1554a9 · 270 节点' }; },
  };
  const app = boot(false, identitySource);
  app.state.aggregate = {
    ...fixture,
    instances: [
      ...structuredClone(fixture.instances),
      { name: 'win-main', label: 'WIN-MAIN', ok: false, error: { code: 'NO_PANEL' } },
      { name: 'workbuddy', label: 'workbuddy', ok: false, error: { code: 'NO_PANEL' } },
    ],
  };
  const aggregate = app.aggregateTree();
  const local = aggregate.nodes.find((node) => node.id === 'agg:local');
  const main = aggregate.nodes.find((node) => node.id === 'agg:win-main');
  const buddy = aggregate.nodes.find((node) => node.id === 'agg:workbuddy');
  assert.equal(local.ownerKind, '本机树源');
  assert.equal(main.ownerKind, '本机实例身份');
  assert.equal(main.machineIdentity.treeSource, 'local');
  assert.equal(main.contributions.nodes, 73);
  assert.equal(main.summary, '无独立联络站 · 树贡献 73 节点/3 项目');
  assert.equal(main.noPanel, false);
  assert.equal(buddy.summary, '无独立联络站 · 零树贡献（仅可投递）');
  assert.equal(buddy.noPanel, true);
  const growth = app.growthTree();
  assert.equal(growth.nodes.find((node) => node.instance === 'win-main').contributions.nodes, 73);
});

test('D8 元数据回填负责人、停点、哈希与养分关系；fnv 回退可见', () => {
  const growth = boot().growthTree();
  const agent = growth.nodes.find((n) => n.type === 'project' && n.sourceId === 'local::p:agent');
  assert.equal(agent.assignee, '维护者');
  assert.equal(agent.blocker, '等待桥接验收');
  assert.equal(agent.materialHash, 'a'.repeat(40));
  assert.equal(agent.materialSource, 'git');
  const delivery = growth.nodes.find((n) => n.type === 'deliverable' && n.instance === 'local');
  assert.equal(delivery.materialHash, 'b'.repeat(64));
  assert.equal(delivery.materialSource, 'sha256');
  const comm = growth.nodes.find((n) => n.type === 'project' && n.sourceId === 'local::p:comm');
  assert.equal(comm.materialSource, 'fnv-fallback');
  assert.match(comm.materialHash, /^[0-9a-f]{8}$/);
  assert.ok(growth.growthRelations.some((r) => r.from === comm.id && r.to === agent.id && r.kind === 'dep'));
  assert.ok(growth.growthRelations.some((r) => r.from === 'growth:s:local::p:panel' && r.to === agent.id && r.kind === 'inh'));
});

test('D10 本机节点挂到真实父节点，缺失父节点不伪造挂载', async () => {
  const app = boot(true);
  const input = { parentId: 'growth:local::p:agent', parentTitle: 'Agent Link', type: 'milestone', title: '本机验收叶', content: '只存浏览器', owner: '执行会话', acceptance: '回传地址与证据' };
  const material = await app.localNodeMaterial(input);
  const rec = { schema: 1, id: 'growth:local:' + material.materialHash, ...input, ...material, createdAt: '2026-11-28T00:00:00.000Z' };
  app.state.localNodes = [rec, { ...rec, id: 'growth:local:orphan', parentId: 'growth:missing' }];
  const growth = app.growthTree();
  const local = growth.nodes.find((n) => n.id === rec.id);
  assert.ok(local);
  assert.equal(local.parentId, input.parentId);
  assert.equal(local.assignee, '执行会话');
  assert.equal(local.acceptance, '回传地址与证据');
  assert.ok(growth.nodes.find((n) => n.id === input.parentId).children.includes(rec.id));
  assert.ok(!growth.nodes.some((n) => n.id === 'growth:local:orphan'));
  assert.equal(growth.meta.localNodes, 1);
  assert.equal(growth.meta.sessionsAsNodes, 0);
  assert.equal(app.localNodeKey, 'agent-link-tree-local-nodes-v1');
  assert.equal(app.saveLocalNodes(), true);
});

test('D10 本机父节点可继续长出本机子节点，不因存储顺序丢叶', () => {
  const app = boot();
  const base = { parentTitle: 'Agent Link', title: '本机项目', content: '父内容', owner: '执行会话', acceptance: '可续建', materialSource: 'sha256', createdAt: '2026-11-28T00:00:00.000Z' };
  const parent = { ...base, id: 'growth:local:' + 'a'.repeat(64), parentId: 'growth:local::p:agent', type: 'project', materialHash: 'a'.repeat(64) };
  const child = { ...base, id: 'growth:local:' + 'b'.repeat(64), parentId: parent.id, type: 'milestone', title: '本机验收叶', materialHash: 'b'.repeat(64) };
  app.state.localNodes = [parent, child];
  const growth = app.growthTree();
  const parentNode = growth.nodes.find((n) => n.id === parent.id);
  const childNode = growth.nodes.find((n) => n.id === child.id);
  assert.ok(parentNode);
  assert.ok(childNode);
  assert.equal(childNode.parentId, parent.id);
  assert.ok(parentNode.children.includes(child.id));
  assert.equal(growth.meta.localNodes, 2);
});

test('D10 材质哈希使用规范 JSON 的 SHA-256，确定性可复算', async () => {
  const app = boot(true);
  const input = { parentId: 'growth:root', parentTitle: '项目创始愿景', type: 'project', title: '标题', content: '内容', owner: '负责人', acceptance: '验收' };
  const material = await app.localNodeMaterial(input);
  const canonical = JSON.stringify({ schema: 1, parentId: input.parentId, parentTitle: input.parentTitle, type: input.type, title: input.title, content: input.content, owner: input.owner, acceptance: input.acceptance });
  const expected = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
  assert.equal(material.materialHash, expected);
  assert.equal(material.materialSource, 'sha256');
  const again = await app.localNodeMaterial(input);
  assert.equal(again.materialHash, expected);
  assert.equal(again.materialSource, 'sha256');
});

test('D10 无 Web Crypto 时 fnv 回退可见，指令含地址、内容、验收与回执边界', async () => {
  const app = boot(false);
  const input = { parentId: 'growth:root', parentTitle: '项目创始愿景', type: 'project', title: '本机项目', content: '实现前端闭环', owner: '', acceptance: '复制与下载均可用' };
  const material = await app.localNodeMaterial(input);
  assert.equal(material.materialSource, 'fnv-fallback');
  assert.match(material.materialHash, /^[0-9a-f]{8}$/);
  const rec = { id: 'growth:local:' + material.materialHash, ...input, ...material };
  const instruction = app.localInstruction(rec);
  assert.match(instruction, /节点地址：/);
  assert.match(instruction, /父节点：/);
  assert.match(instruction, /实现前端闭环/);
  assert.match(instruction, /复制与下载均可用/);
  assert.match(instruction, /fnv 回退（非 SHA-256）/);
  assert.match(instruction, /未写 TREE_HOME/);
  assert.match(instruction, /未投递信箱、未提交 Git、未 push/);
});

test('owner=win-sec：整棵项目子树改挂目标实例，id/命名空间与内部父子关系不变', () => {
  const app = boot(false, null, structuredClone(ownerRoutingFixture()), 'raw');
  const aggregate = app.aggregateTree();
  const byId = new Map(aggregate.nodes.map((node) => [node.id, node]));
  const project = byId.get('local::p:sec');
  assert.equal(project.parentId, 'agg:win-sec');
  assert.equal(project.id, 'local::p:sec');
  assert.equal(project.instance, 'win-sec');
  assert.equal(project.sourceInstance, 'local');
  assert.equal(project.owner, 'win-sec');
  assert.equal(project.evidenceRef, 'tree://fixture/sec');
  assert.equal(project.summary, '安全子树');
  for (const [id, parentId] of [
    ['local::p:sec/i:1', 'local::p:sec'],
    ['local::p:sec/i:1/t:1', 'local::p:sec/i:1'],
    ['local::p:sec/i:1/a:1', 'local::p:sec/i:1'],
  ]) {
    assert.equal(byId.get(id).parentId, parentId, id);
    assert.equal(byId.get(id).instance, 'win-sec', id);
    assert.equal(byId.get(id).sourceInstance, 'local', id);
  }
  assert.equal(byId.get('local::g:main').children.includes(project.id), false);
  assert.equal(byId.get('local::g:main').counts.projects, 7);
  assert.equal(byId.get('local::g:main').counts.tasks, 0);
  assert.equal(byId.get('agg:win-sec').children.includes(project.id), true);
  assert.equal(byId.get('agg:win-sec').counts.projects, 2);
  assert.equal(byId.get('agg:win-sec').counts.sessionRefs, 1);
  assert.equal(byId.get('agg:local').counts.sessionRefs, 0);
  assert.equal(byId.get('agg:local').counts.projects, aggregate.nodes.filter((node) => node.type === 'project' && node.instance === 'local').length);
});

test('owner=win-main：路由到离线实例组并同步源/目标 children 与计数', () => {
  const app = boot(false, null, structuredClone(ownerRoutingFixture()), 'raw');
  const aggregate = app.aggregateTree();
  const byId = new Map(aggregate.nodes.map((node) => [node.id, node]));
  const project = byId.get('local::p:main');
  assert.equal(project.parentId, 'agg:win-main');
  assert.equal(project.instance, 'win-main');
  assert.equal(project.sourceInstance, 'local');
  assert.equal(byId.get('local::p:main/i:1').parentId, 'local::p:main');
  assert.equal(byId.get('local::p:main/i:1').instance, 'win-main');
  assert.equal(byId.get('agg:win-main').children.includes(project.id), true);
  assert.equal(byId.get('agg:win-main').counts.projects, 1);
  assert.equal(aggregate.meta.treeProjectsByInstance['win-main'], 1);
  assert.equal(byId.get('agg:win-main').counts.sessions, 1);
});

test('owner 为空、unknown/shared/local-win 或无目标组时保持源组', () => {
  const app = boot(false, null, structuredClone(ownerRoutingFixture()), 'raw');
  const aggregate = app.aggregateTree();
  const byId = new Map(aggregate.nodes.map((node) => [node.id, node]));
  for (const id of ['p:target', 'p:shared', 'p:unknown', 'p:local-win', 'p:missing', 'p:empty', 'p:almost']) {
    const project = byId.get('local::' + id);
    assert.equal(project.parentId, 'local::g:main', id);
    assert.equal(project.instance, 'local', id);
    assert.equal(project.sourceInstance, undefined, id);
    assert.equal(byId.get('local::g:main').children.includes(project.id), true, id);
  }
});

test('owner 路由同步全局项目索引：同名身份边与跨实例因果引用仍可解析', () => {
  const app = boot(false, null, structuredClone(ownerRoutingFixture()), 'tech');
  const aggregate = app.aggregateTree();
  const byId = new Map(aggregate.nodes.map((node) => [node.id, node]));
  const identity = aggregate.crossEdges.find((edge) => edge.from === 'local::p:sec' && edge.to === 'linux::p:same');
  assert.ok(identity, '移动后的项目仍按稳定 id 参与同名身份边');
  assert.equal(identity.fromInstance, 'win-sec');
  assert.equal(identity.toInstance, 'linux');
  assert.ok(byId.get('local::p:sec').crossPeers.some((peer) => peer.id === 'linux::p:same' && peer.instance === 'linux'));
  const dependent = byId.get('local::p:dep');
  assert.deepEqual(Array.from(dependent.dependsOnIds), ['local::p:target']);
  assert.equal(dependent.unresolvedRefs.some((ref) => ref.field === 'dependsOn'), false);
  const causal = aggregate.crossEdges.find((edge) => edge.from === 'local::p:dep' && edge.to === 'local::p:target');
  assert.ok(causal, '跨实例引用目标仍能在全局索引中解析');
  assert.equal(causal.fromInstance, 'win-sec');
  assert.equal(causal.toInstance, 'local');
  const growth = app.growthTree();
  const growthProject = growth.nodes.find((node) => node.sourceId === 'local::p:sec');
  assert.equal(growthProject.instance, 'win-sec');
  assert.equal(growthProject.sourceInstance, 'local');
  assert.equal(growthProject.assignee, '安全负责人');
  assert.equal(growthProject.blocker, '安全任务');
  const continuation = app.continuationInfo(growthProject);
  assert.equal(continuation.instance, 'win-sec');
  assert.equal(continuation.rawId, 'p:sec');
  assert.equal(continuation.address, 'local::p:sec');
  assert.equal(continuation.gaps.some((gap) => gap.includes('实例树未取到')), false);
});

test('local 项目全部移走后保留空实例簇与会话清单，会话仍不进入图', () => {
  const fixture = ownerRoutingFixture();
  for (const node of fixture.instances[0].tree.nodes) if (node.type === 'project') node.owner = 'win-sec';
  const app = boot(false, null, fixture, 'raw');
  const aggregate = app.aggregateTree();
  const local = aggregate.nodes.find((node) => node.id === 'agg:local');
  assert.ok(local);
  assert.equal(local.counts.projects, 0);
  assert.equal(local.counts.sessions, 2);
  assert.deepEqual(Array.from(local.sessionSamples, (sample) => sample.id), ['local-s1', 'local-s2']);
  assert.ok(aggregate.nodes.every((node) => node.type !== 'session' && !/::sess:/.test(node.id)));
  const growth = app.growthTree();
  const localGrowth = growth.nodes.find((node) => node.id === 'growth:g:local');
  assert.ok(localGrowth);
  assert.deepEqual(Array.from(localGrowth.children), []);
  assert.equal(localGrowth.counts.sessions, 2);
  assert.equal(localGrowth.sessionSamples.length, 2);
});

