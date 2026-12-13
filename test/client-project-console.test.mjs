// 客户端项目页「点节点 → 节点控制台」的定向测试：不起服务、不碰真实端口/真实树。
// 用最小 DOM 桩在 vm 里跑 client/public/project.js，覆盖：
//   · 单实例（全局图）视图点任务/轮次 → 发 /api/console?panel=<实例>&node=<原始 id>，标题与内容非空；
//   · 节点 id 在全局图里带实例前缀（local::p:…），发给联络站的必须是树里的原始 id；
//   · 详情是非模态浮层（dialog popover=manual）：选中即开，关闭按钮/Esc 关闭并把焦点还给触发元素；
//   · 跨实例节点只给说明、不发请求（防止误打到本实例同名节点）；
//   · 聚合视图保持只读，点节点不发控制台请求；
//   · 默认视图是工作列表（不渲染 TreeTech），科技树/原始树按需切换。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_JS = path.join(__dirname, '..', 'client', 'public', 'project.js');

// ---------- 最小 DOM 桩（只实现 project.js 实际用到的接口） ----------
function makeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    className: '',
    textContent: '',
    children: [],
    dataset: {},
    style: { setProperty() {} },
    value: '',
    hidden: false,
    disabled: false,
    title: '',
    tabIndex: -1,
    open: false,
    isConnected: true,
    focusCalls: 0,
    _popoverOpen: false,
    onclick: null,
    oninput: null,
    onchange: null,
    onsubmit: null,
    appendChild(c) { this.children.push(c); return c; },
    append(c) { this.children.push(c); },
    insertBefore(c) { this.children.unshift(c); return c; },
    replaceChildren(...cs) { this.children = cs.slice(); },
    addEventListener() {},
    setAttribute() {},
    getBoundingClientRect() { return { width: 0 }; },
    getClientRects() { return this.isConnected ? [{}] : []; },
    focus() { this.focusCalls += 1; },
    contains(node) {
      if (node === this) return true;
      return this.children.some((c) => c.contains && c.contains(node));
    },
    matches(sel) {
      const s = String(sel || '');
      if (s === ':popover-open') return this._popoverOpen;
      return this.tagName === s.toUpperCase();
    },
    showPopover() { this._popoverOpen = true; },
    hidePopover() { this._popoverOpen = false; },
    close() { this.open = false; this._popoverOpen = false; },
    querySelector(sel) {
      const cls = String(sel || '').replace(/^\./, '');
      const find = (node) => {
        for (const c of node.children) {
          if (c.className && c.className.split(/\s+/).includes(cls)) return c;
          const hit = find(c);
          if (hit) return hit;
        }
        return null;
      };
      return find(this);
    },
    querySelectorAll(sel) {
      const s = String(sel || '');
      const scope = s.match(/^:scope > \.([\w-]+)$/);
      if (scope) return this.children.filter((c) => c.className && c.className.split(/\s+/).includes(scope[1]));
      const cls = s.replace(/^\./, '');
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (c.className && c.className.split(/\s+/).includes(cls)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    },
  };
  el.classList = {
    _set: new Set(),
    add(n) { this._set.add(n); },
    remove(n) { this._set.delete(n); },
    contains(n) { return this._set.has(n); },
    toggle(n, force) {
      const on = force === undefined ? !this._set.has(n) : Boolean(force);
      if (on) this._set.add(n); else this._set.delete(n);
      return on;
    },
  };
  return el;
}

function makeDom(storageSeed) {
  const byIdMap = new Map();
  const store = new Map(Object.entries(storageSeed || {}));
  const keyHandlers = [];
  const document = {
    querySelector(sel) {
      if (typeof sel === 'string' && sel.startsWith('#')) {
        const id = sel.slice(1);
        if (!byIdMap.has(id)) byIdMap.set(id, makeEl(id === 'tree-detail' ? 'dialog' : 'div'));
        return byIdMap.get(id);
      }
      return null;
    },
    querySelectorAll() { return []; },
    createElement(tag) { return makeEl(tag); },
    addEventListener(type, fn) { if (type === 'keydown') keyHandlers.push(fn); },
  };
  const localStorage = {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
  };
  const fireKey = (key) => {
    const event = { key, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} };
    for (const fn of keyHandlers) fn(event);
    return event;
  };
  return { document, localStorage, byId: (id) => document.querySelector('#' + id), store, fireKey };
}

// ---------- 夹具：本实例 local + 远端 linux，两边任务 id 故意相同 ----------
function treeOf(taskTitle) {
  return {
    roots: ['root'],
    nodes: [
      { id: 'root', parentId: null, type: 'root', title: '全部', children: ['g:main'] },
      { id: 'g:main', parentId: 'root', type: 'group', title: '主分组', children: ['p:demo'] },
      { id: 'p:demo', parentId: 'g:main', type: 'project', title: '演示项目', children: ['p:demo/i:1'] },
      { id: 'p:demo/i:1', parentId: 'p:demo', type: 'iteration', title: '第 1 轮', children: ['p:demo/i:1/t:1'] },
      { id: 'p:demo/i:1/t:1', parentId: 'p:demo/i:1', type: 'task', title: taskTitle, status: 'pending', children: [] },
    ],
    counts: { total: 5, groups: 1, projects: 1, iterations: 1, tasks: 1, done: 0, artifacts: 0, skills: 0 },
  };
}

const TREE_ALL = {
  ok: true,
  instances: [
    { name: 'local', label: '本机', ok: true, tree: treeOf('任务一') },
    { name: 'linux', label: 'Linux 权威', ok: true, tree: treeOf('任务一（Linux）') },
    {
      name: 'win-sec',
      label: 'WIN-SEC',
      ok: false,
      error: { code: 'UNREACHABLE', message: '没有联络站' },
      sessions: {
        ok: true,
        total: 4,
        samples: [
          { id: 's-win-sec-0', title: '演示项目 · 二', updatedAt: '2026-11-24T00:40:00.000Z', kind: 'standard', state: 'working' },
          { id: 's-win-sec-1', title: '演示项目 · 三', updatedAt: '2026-11-24T00:00:00.000Z', kind: 'standard' },
          { id: 's-win-sec-2', title: '演示项目 · 四', updatedAt: '2026-11-23T00:00:00.000Z', kind: 'standard' },
        ],
        // 被边引用但不在最近 8 条里：也要带标题进树，否则链只画一半；归档的只作为端点
        linked: [{ id: 's-win-sec-9', title: '早先的会话', updatedAt: '2026-11-20T00:00:00.000Z', kind: 'standard', archived: true }],
      },
      sessionLinks: {
        ok: true,
        total: 2,
        edges: [
          { from: 's-win-sec-0', to: 's-win-sec-1', action: 'create', status: 'accepted', at: '2026-11-24T00:40:00.000Z', count: 1 },
          { from: 's-win-sec-1', to: 's-win-sec-9', action: 'send', status: 'accepted', at: '2026-11-24T00:10:00.000Z', count: 3 },
        ],
      },
    },
  ],
};

const CONSOLE_TITLES = { 'p:demo': '演示项目', 'p:demo/i:1/t:1': '任务一', 'p:demo/i:1': '第 1 轮', 'g:main': '主分组' };

function waitFor(fn, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      let v;
      try { v = fn(); } catch (e) { reject(e); return; }
      if (v) { resolve(v); return; }
      if (Date.now() - started > timeoutMs) { reject(new Error('waitFor 超时')); return; }
      setTimeout(tick, 10);
    };
    tick();
  });
}

function detailText(node) {
  return [node.textContent, ...(node.children || []).map(detailText)].filter(Boolean).join(' ');
}

function bootProject(storageSeed, treeAll = TREE_ALL) {
  const dom = makeDom(storageSeed === undefined ? { 'agent-link-tree-view-v2': 'raw' } : storageSeed);
  const consoleCalls = [];
  const treeRenders = [];
  const fetchStub = async (url) => {
    const u = new URL(String(url), 'http://stub.local');
    if (u.pathname === '/api/tree-all') return { ok: true, json: async () => treeAll };
    if (u.pathname === '/api/overview') return { ok: true, json: async () => ({ ok: true, attention: [] }) };
    if (u.pathname === '/api/console') {
      consoleCalls.push(u);
      const node = u.searchParams.get('node') || '';
      const title = CONSOLE_TITLES[node];
      return {
        ok: true,
        json: async () => (title
          ? {
            ok: true,
            node: { id: node, title, type: 'task' },
            binding: null,
            instance: 'local',
            stale: false,
            peers: [{ name: 'local', label: '本机', online: true, kind: 'qoder' }],
            sessions: [],
            actions: [],
            activity: [{ kind: 'instruction', from: 'tester', status: 'ok', text: 'hello', at: '2026-11-24T00:00:00.000Z' }],
          }
          : { ok: false, error: { code: 'NO_NODE', message: '树里没有这个节点：' + node } }),
      };
    }
    throw new Error('unexpected fetch ' + url);
  };
  class FakeEventSource {
    constructor(url) { this.url = url; }
    addEventListener() {}
    close() {}
  }
  const sandbox = {
    console, setTimeout, clearTimeout, URL, URLSearchParams,
    EventSource: FakeEventSource,
    document: dom.document,
    localStorage: dom.localStorage,
    fetch: fetchStub,
  };
  sandbox.window = sandbox;
  sandbox.TreeTech = {
    render(host, data, opts) {
      treeRenders.push({ data, opts });
      host.replaceChildren();
    },
  };
  vm.createContext(sandbox);
  const src = fs.readFileSync(PROJECT_JS, 'utf8').replace(/export \{ NativeProject \};|export default NativeProject;/g, '');
  vm.runInContext(src, sandbox, { filename: PROJECT_JS });
  return { NativeProject: sandbox.NativeProject, dom, consoleCalls, treeRenders };
}

const detailOpen = (app) => app.dom.byId('tree-detail').matches(':popover-open');

test('单实例全局图点任务：发控制台请求、标题/内容非空、详情浮层选中即开', async () => {
  const app = bootProject();
  assert.equal(detailOpen(app), false, '未选中时详情浮层必须关闭（零宽）');
  await app.NativeProject.open('local');
  assert.equal(app.treeRenders.length, 1, '单实例加载后应渲染一次树');
  const ops = app.treeRenders[0].opts;

  ops.onSelect('local::p:demo/i:1/t:1');
  await waitFor(() => app.NativeProject.state.console.data);
  assert.equal(app.consoleCalls.length, 1, '点任务应发一次控制台请求');
  const u = app.consoleCalls[0];
  assert.equal(u.pathname, '/api/console');
  assert.equal(u.searchParams.get('panel'), 'local');
  assert.equal(u.searchParams.get('node'), 'p:demo/i:1/t:1', '要发树里的原始 id，不能带 local:: 前缀');
  assert.equal(app.NativeProject.state.console.data.ok, true);
  assert.ok(String(app.dom.byId('console-sub').textContent).includes('任务一'), '控制台标题应是节点标题');
  assert.ok(app.dom.byId('console-content').children.length > 0, '控制台内容不能为空');
  assert.equal(detailOpen(app), true, '选中节点应打开非模态详情浮层');

  // 关闭按钮：浮层关闭、选中清空、控制台回到空态；再点别的节点照常加载并重新打开
  app.dom.byId('tree-detail-close').onclick();
  assert.equal(detailOpen(app), false, '点关闭按钮应收起浮层');
  assert.equal(app.NativeProject.state.selectedId, null);
  assert.equal(app.dom.byId('console-sub').textContent, '点树上的卡片');
  ops.onSelect('local::p:demo/i:1');
  await waitFor(() => app.consoleCalls.length === 2 && app.NativeProject.state.console.nodeId === 'p:demo/i:1' && app.NativeProject.state.console.data);
  assert.equal(app.consoleCalls[1].searchParams.get('node'), 'p:demo/i:1');
  assert.ok(String(app.dom.byId('console-sub').textContent).includes('第 1 轮'));
  assert.equal(detailOpen(app), true, '再次选中应重新打开浮层');

  // 真实分组（原始 id 在联络站树里）照样能加载；合成聚合分组（agg:…）不发请求
  ops.onSelect('local::g:main');
  await waitFor(() => app.consoleCalls.length === 3 && app.NativeProject.state.console.nodeId === 'g:main' && app.NativeProject.state.console.data);
  assert.equal(app.consoleCalls[2].searchParams.get('node'), 'g:main');
  assert.ok(String(app.dom.byId('console-sub').textContent).includes('主分组'));
  ops.onSelect('agg:local');
  await Promise.resolve();
  assert.equal(app.consoleCalls.length, 3, '合成聚合分组不能拿去查控制台');
  assert.equal(app.dom.byId('console-sub').textContent, '点树上的卡片');
});

test('单实例点项目：项目本身也加载控制台，不被因果链吞掉', async () => {
  const app = bootProject();
  await app.NativeProject.open('local');
  const ops = app.treeRenders[0].opts;
  ops.onSelect('local::p:demo');
  await waitFor(() => app.NativeProject.state.console.data);
  assert.equal(app.consoleCalls.length, 1, '点项目应发一次控制台请求');
  assert.equal(app.consoleCalls[0].searchParams.get('node'), 'p:demo');
  assert.ok(String(app.dom.byId('console-sub').textContent).includes('演示项目'));
  assert.ok(app.dom.byId('console-content').children.length > 0, '项目控制台内容不能为空');
  assert.equal(app.NativeProject.state.causalFocus, null, '普通项目点击不应切进因果链');
});

test('聚合视图只读：点节点不发控制台请求', async () => {
  const app = bootProject();
  await app.NativeProject.open('__all__');
  const ops = app.treeRenders[app.treeRenders.length - 1].opts;
  ops.onSelect('local::p:demo/i:1/t:1');
  await Promise.resolve();
  assert.equal(app.consoleCalls.length, 0, '聚合视图不能去查控制台');
  assert.equal(app.NativeProject.state.console.data, null);
  assert.equal(app.dom.byId('console-sub').textContent, '聚合只读');
  assert.ok(String(app.dom.byId('console-content').children[0].textContent).includes('聚合视图只读'));
});

test('跨实例节点：不发请求，控制台给说明而不是误打本实例同名节点', async () => {
  const app = bootProject();
  await app.NativeProject.open('local');
  const ops = app.treeRenders[0].opts;
  ops.onSelect('linux::p:demo/i:1/t:1');
  await Promise.resolve();
  assert.equal(app.consoleCalls.length, 0, 'linux 的节点不能用本实例控制台去查');
  assert.equal(app.NativeProject.state.console.data, null);
  assert.equal(app.dom.byId('console-sub').textContent, '不在本实例');
  assert.ok(String(app.dom.byId('console-content').children[0].textContent).includes('linux'));
});

// 没有项目树的实例只显示状态卡；会话索引只进入实例卡详情，不进入因果图。
test('无树实例状态卡：会话只作详情溯源，不进因果链', async () => {
  const app = bootProject();
  await app.NativeProject.open('__all__');
  app.NativeProject.state.viewMode = 'tech';
  app.NativeProject.render();
  const ops = app.treeRenders[app.treeRenders.length - 1].opts;
  ops.onSelect('growth:g:win-sec');
  await Promise.resolve();
  assert.equal(app.NativeProject.state.causalFocus, null, '实例状态卡不进入因果链');
  assert.equal(app.NativeProject.state.causalMiss, null);
  const text = detailText(app.dom.byId('native-detail'));
  assert.ok(text.includes('会话溯源（会话不是图节点）'));
  assert.ok(text.includes('演示项目 · 四'));
  assert.ok(text.includes('会话索引：4'));
  assert.equal(text.split('聚合只读：会话状态未上报').length - 1, 1);
  assert.equal(text.includes('状态：状态未知'), false);
  assert.ok(text.includes('状态：进行中'));
  assert.equal(app.consoleCalls.length, 0, '聚合视图仍不发控制台请求');

  const full = app.NativeProject.aggregateTree();
  assert.ok(full.nodes.every((n) => !n.sessionId && !/::sess:/.test(n.id)), '会话不能成为主节点');
  assert.equal(full.nodes.find((n) => n.id === 'agg:win-sec').children.length, 0);
});

test('会话库 provenance：关联会话合并进实例详情溯源，不生成历史节点', async () => {
  const app = bootProject();
  await app.NativeProject.open('__all__');
  const full = app.NativeProject.aggregateTree();
  const winsec = full.nodes.find((n) => n.id === 'agg:win-sec');
  assert.equal(winsec.treeUnavailable, true);
  assert.equal(winsec.counts.sessions, 4);
  assert.deepEqual(Array.from(winsec.sessionSamples, (s) => s.id), ['s-win-sec-0', 's-win-sec-1', 's-win-sec-2', 's-win-sec-9']);
  assert.equal(winsec.sessionSamples.find((s) => s.id === 's-win-sec-9').archived, true);
  assert.equal(winsec.children.length, 0);
  assert.ok(!full.nodes.some((n) => n.id === 'agg:win-sec::hist' || /::sess:/.test(n.id)), '归档会话只留详情溯源，不建历史子组或主节点');

  app.NativeProject.state.viewMode = 'tech';
  app.NativeProject.render();
  const ops = app.treeRenders[app.treeRenders.length - 1].opts;
  ops.onSelect('growth:g:win-sec');
  await Promise.resolve();
  assert.equal(app.NativeProject.state.causalFocus, null, '有会话关系也不把状态卡升级成因果图');
  const text = detailText(app.dom.byId('native-detail'));
  assert.ok(text.includes('演示项目 · 二'));
  assert.ok(text.includes('早先的会话'));
  assert.equal(app.consoleCalls.length, 0);
});

// 技术视图的详情列表行走同一条路（project.js 的 selectTechNode）：
// 单实例下点行要读控制台；聚合视图下仍是只读，不发请求。
test('技术视图列表行：单实例读控制台，聚合视图不发请求', async () => {
  const app = bootProject();
  await app.NativeProject.open('local');
  app.NativeProject.selectTechNode({ id: 'p:demo', type: 'project', title: '演示项目', instance: 'local', human: true });
  await waitFor(() => app.NativeProject.state.console.data);
  assert.equal(app.consoleCalls.length, 1);
  assert.equal(app.consoleCalls[0].searchParams.get('node'), 'p:demo');
  assert.ok(String(app.dom.byId('console-sub').textContent).includes('演示项目'));

  const agg = bootProject();
  await agg.NativeProject.open('__all__');
  agg.NativeProject.selectTechNode({ id: 'local::p:demo', type: 'project', title: '演示项目', instance: 'local', human: true });
  await Promise.resolve();
  assert.equal(agg.consoleCalls.length, 0, '聚合视图只读，不发控制台请求');
  assert.equal(agg.dom.byId('console-sub').textContent, '聚合只读');
});

// 默认视图＝工作列表：不渲染 TreeTech；列表行打开详情浮层，Esc 关闭并把焦点还给触发行按钮。
test('默认工作列表：全宽表格、点行开浮层、Esc 关闭且焦点归还', async () => {
  const app = bootProject({}); // 无存储种子 → 默认 list
  assert.equal(app.NativeProject.state.viewMode, 'list');
  await app.NativeProject.open('local');
  assert.equal(app.treeRenders.length, 0, '默认列表视图不应渲染 TreeTech 图');
  const host = app.dom.byId('native-tree');
  const findCls = (n, cls) => (n.className && String(n.className).split(/\s+/).includes(cls)
    ? n
    : (n.children || []).map((c) => findCls(c, cls)).find(Boolean));
  const table = findCls(host, 'tree-table');
  assert.ok(table, '默认视图应渲染语义化工作列表表格');
  const openBtns = [];
  const collect = (n) => {
    if (n.className && String(n.className).split(/\s+/).includes('tree-open')) openBtns.push(n);
    for (const c of n.children || []) collect(c);
  };
  collect(host);
  assert.ok(openBtns.length > 0, '列表里应有打开详情的行按钮');
  assert.equal(openBtns[0].dataset.treeId, 'agg:root', '首行是聚合根');
  const openBtn = openBtns.find((b) => b.dataset.treeId === 'local::p:demo');
  assert.ok(openBtn, '默认应展开到本实例项目层（前缀 id）');

  openBtn.onclick({ stopPropagation() {} });
  await waitFor(() => app.NativeProject.state.console.data);
  assert.equal(detailOpen(app), true, '点列表行应打开详情浮层');
  assert.equal(app.consoleCalls.length, 1);
  assert.equal(app.consoleCalls[0].searchParams.get('node'), 'p:demo');
  assert.equal(app.NativeProject.state.detailReturnFocus, openBtn, '应记下触发元素用于焦点归还');

  const ev = app.dom.fireKey('Escape');
  assert.equal(ev.defaultPrevented, true, 'Esc 应被显式处理（popover=manual 不自动关）');
  assert.equal(detailOpen(app), false, 'Esc 应关闭浮层');
  assert.equal(app.NativeProject.state.selectedId, null);
  assert.ok(openBtn.focusCalls > 0, '关闭后焦点应还给可见的触发按钮');
});

test('owner 路由后 local 空簇仍可打开会话清单，且不生成会话图节点', async () => {
  const treeAll = {
    ok: true,
    instances: [
      {
        name: 'local', label: '本机', ok: true,
        sessions: { ok: true, total: 2, samples: [
          { id: 'local-empty-s1', title: '空簇本机会话一', state: 'working' },
          { id: 'local-empty-s2', title: '空簇本机会话二' },
        ] },
        tree: {
          roots: ['root'],
          nodes: [
            { id: 'root', parentId: null, type: 'root', title: '全部', children: ['g:main'] },
            { id: 'g:main', parentId: 'root', type: 'group', title: '主分组', children: ['p:moved'] },
            { id: 'p:moved', parentId: 'g:main', type: 'project', title: '已路由项目', owner: 'win-sec', children: [] },
          ],
        },
      },
      {
        name: 'win-sec', label: 'WIN-SEC', ok: false, error: { code: 'NO_PANEL' },
        sessions: { ok: true, total: 1, samples: [{ id: 'sec-empty-s1', title: 'WIN-SEC 会话' }] },
      },
    ],
  };
  const app = bootProject(undefined, treeAll);
  await app.NativeProject.open('__all__');
  app.NativeProject.state.viewMode = 'tech';
  app.NativeProject.render();
  const ops = app.treeRenders[app.treeRenders.length - 1].opts;
  ops.onSelect('growth:g:local');
  await Promise.resolve();
  const text = detailText(app.dom.byId('native-detail'));
  assert.ok(text.includes('会话溯源（会话不是图节点）'));
  assert.ok(text.includes('空簇本机会话一'));
  assert.ok(text.includes('会话索引：2'));
  const full = app.NativeProject.aggregateTree();
  assert.equal(full.nodes.find((node) => node.id === 'agg:local').counts.projects, 0);
  assert.ok(full.nodes.every((node) => !node.sessionId && !/::sess:/.test(node.id)));
  assert.equal(app.consoleCalls.length, 0);
});

// 视图切换：list → tech 走 TreeTech；切换时收起浮层、清选中，视图选择写回新键。
test('视图切换：按需科技树、切换收起浮层、写回 agent-link-tree-view-v2', async () => {
  const app = bootProject({});
  await app.NativeProject.open('local');
  const host = app.dom.byId('native-tree');
  const findCls = (n, cls) => (n.className && String(n.className).split(/\s+/).includes(cls)
    ? n
    : (n.children || []).map((c) => findCls(c, cls)).find(Boolean));
  const openBtn = findCls(host, 'tree-open');
  assert.ok(openBtn, '列表里应有行按钮');
  openBtn.onclick({ stopPropagation() {} });
  await waitFor(() => detailOpen(app));
  const sel = app.dom.byId('project-view-mode');
  sel.value = 'tech';
  sel.onchange();
  assert.equal(app.NativeProject.state.viewMode, 'tech');
  assert.equal(app.dom.store.get('agent-link-tree-view-v2'), 'tech');
  assert.equal(detailOpen(app), false, '切换视图应收起详情浮层');
  assert.equal(app.NativeProject.state.selectedId, null);
  assert.ok(app.treeRenders.length > 0, 'tech 视图应渲染 TreeTech');
});