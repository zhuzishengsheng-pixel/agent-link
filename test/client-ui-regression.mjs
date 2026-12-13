// 客户端 8780 工作台浏览器回归（零 npm：Node 24 自带 WebSocket/fetch + Edge headless CDP）。
// 用法：node test/client-ui-regression.mjs --out <证据目录> [--url http://127.0.0.1:8780]
// 覆盖：三视口默认列表全宽/无横向溢出、诚实实例状态、详情浮层开合与焦点归还、
//       科技树按需、隔离区缺字段=未知、控制台/网络错误为零；截图 + JSON 断言留证。
// 前置：client（8780）已在跑；本脚本只读页面，不改任何服务/配置。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (n, d) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const OUT = flag('--out', fs.mkdtempSync(path.join(os.tmpdir(), 'al-client-reg-')));
const URL_BASE = flag('--url', 'http://127.0.0.1:8780');
fs.mkdirSync(OUT, { recursive: true });

const EDGE_CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];
const edge = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
if (!edge) { console.error('找不到 Edge'); process.exit(2); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function listProfileEdgePids(profile) {
  const needle = path.resolve(profile).replace(/\\/g, '/').replace(/'/g, "''");
  const ps = `$ErrorActionPreference='SilentlyContinue'; Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Replace('\\', '/').Contains('${needle}') } | ForEach-Object { $_.ProcessId }`;
  const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  if (r.error || r.status !== 0) throw new Error('Edge profile 进程反查失败: ' + String(r.error || r.stderr || r.status));
  return String(r.stdout || '').split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0);
}

function cleanupProfileEdge(profile) {
  const killed = new Set();
  const deadline = Date.now() + 5000;
  let left = listProfileEdgePids(profile);
  while (left.length && Date.now() < deadline) {
    for (const pid of left) {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true });
      killed.add(pid);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    left = listProfileEdgePids(profile);
  }
  return { ok: left.length === 0, killed: [...killed], left };
}
async function waitFor(fn, timeoutMs, label) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error('waitFor 超时: ' + label);
    await sleep(200);
  }
}

// ---------- 起 Edge headless，读 DevToolsActivePort ----------
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-edge-'));
const child = spawn(edge, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--remote-debugging-port=0', '--user-data-dir=' + userDataDir,
  'about:blank',
], { stdio: 'ignore', windowsHide: true });
let cdpPort = 0;
try {
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  await waitFor(() => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').split('\n')[0].trim(), 20000, 'DevToolsActivePort');
  cdpPort = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0].trim());
  const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
  const page = targets.find((t) => t.type === 'page');
  if (!page) throw new Error('没有 page target');

  // ---------- 最小 CDP 客户端 ----------
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws 连接失败')); });
  let seq = 0;
  const pending = new Map();
  const consoleErrors = [];
  const networkErrors = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) reject(new Error(m.error.message)); else resolve(m.result);
      return;
    }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      consoleErrors.push({ kind: 'exception', text: (d.exception && d.exception.description) || d.text, url: d.url });
    } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      consoleErrors.push({ kind: 'console.error', text: (m.params.args || []).map((a) => a.value || a.description || '').join(' ').slice(0, 300) });
    } else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
      consoleErrors.push({ kind: 'log', text: m.params.entry.text, url: m.params.entry.url });
    } else if (m.method === 'Network.loadingFailed') {
      networkErrors.push({ kind: 'loadingFailed', errorText: m.params.errorText, type: m.params.type });
    } else if (m.method === 'Network.responseReceived' && m.params.response.status >= 400) {
      networkErrors.push({ kind: 'httpStatus', status: m.params.response.status, url: m.params.response.url });
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('页面求值异常: ' + JSON.stringify(r.exceptionDetails).slice(0, 400));
    return r.result.value;
  };
  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(OUT, name);
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    return file;
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Network.enable');

  const viewports = [
    { name: '1440x900', width: 1440, height: 900, mobile: false },
    { name: '1024x768', width: 1024, height: 768, mobile: false },
    { name: '390x844', width: 390, height: 844, mobile: false },
  ];
  const results = [];

  await send('Page.navigate', { url: URL_BASE + '/#project' });
  await waitFor(() => evaluate(`Boolean(window.NativeProject && NativeProject.state.instance === '__all__' && !NativeProject.state.loading && !NativeProject.state.error && (document.querySelector('#native-tree .tree-table') || document.querySelector('#native-tree .tt-svg')))`), 45000, '聚合项目页就绪');
  await evaluate(`(() => { const s = document.querySelector('#project-view-mode'); s.value = 'list'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await waitFor(() => evaluate(`Boolean(document.querySelector('#native-tree .tree-table'))`), 10000, '回归默认列表就绪');

  for (const vp of viewports) {
    await send('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.mobile });
    await evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const r = { viewport: vp.name, assertions: {}, screenshots: [] };

    // 1) 默认列表全宽 + 详情零宽 + 无横向溢出
    r.assertions.defaultList = await evaluate(`(() => {
      const table = document.querySelector('#native-tree .tree-table');
      const wrapper = document.querySelector('#native-tree .tree-wrapper');
      const host = document.querySelector('#native-tree');
      const detail = document.querySelector('#tree-detail');
      const tools = document.querySelector('#native-tree-tools');
      return {
        viewMode: NativeProject.state.viewMode,
        hasTable: Boolean(table),
        wrapperRole: wrapper && wrapper.getAttribute('role'),
        wrapperTabIndex: wrapper && wrapper.tabIndex,
        fullWidth: Boolean(wrapper && host && Math.abs(wrapper.getBoundingClientRect().width - host.clientWidth) <= 2),
        detailZeroWidth: Boolean(detail && detail.getBoundingClientRect().width === 0 && !detail.matches(':popover-open')),
        toolsHidden: Boolean(tools && tools.hidden),
        noHorizontalOverflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        overflowing: Array.from(document.querySelectorAll('body *')).map((node) => {
          const rect = node.getBoundingClientRect();
          if (rect.width === 0 || (rect.right <= window.innerWidth + 1 && rect.left >= -1)) return null;
          const style = getComputedStyle(node);
          return {
            tag: node.tagName, id: node.id, cls: node.className && String(node.className).slice(0, 160),
            left: Math.round(rect.left), right: Math.round(rect.right), width: Math.round(rect.width),
            minWidth: style.minWidth, display: style.display, position: style.position,
            overflowX: style.overflowX, text: (node.textContent || '').trim().slice(0, 80),
          };
        }).filter(Boolean).sort((a, b) => b.right - a.right).slice(0, 20),
      };
    })()`);

    // 2) 诚实状态：联络站在线 chips + 实例行状态签（注册成员≠UNREACHABLE）
    r.assertions.honestStatus = await evaluate(`(() => {
      const stats = document.querySelector('#native-stats').textContent;
      const rows = Array.from(document.querySelectorAll('#native-tree tr.tree-instance-row')).map((tr) => {
        const chip = tr.querySelector('.wb-inst-status');
        const nameBtn = tr.querySelector('.tree-open');
        return { id: nameBtn && nameBtn.dataset.treeId, name: nameBtn && nameBtn.textContent, status: chip && chip.textContent, cls: chip && chip.className };
      });
      const registry = NativeProject.state.aggregate.instances.filter((e) => e.transport === 'registry');
      const registryRows = registry.map((e) => {
        const id = 'agg:' + e.name;
        const tr = Array.from(document.querySelectorAll('#native-tree tr.tree-instance-row')).find((x) => x.dataset.treeId === id);
        const chip = tr && tr.querySelector('.wb-inst-status');
        const btn = tr && tr.querySelector('.tree-open');
        return {
          name: e.name, id, expectedStatus: e.statusLabel || '', attemptable: Boolean(e.attemptable),
          buttonTag: btn && btn.tagName, treeId: btn && btn.dataset.treeId, rowClickable: Boolean(tr && tr.onclick),
          status: chip && chip.textContent, cls: chip && chip.className,
        };
      });
      let registryClick = { skipped: true };
      const probe = registry.find((e) => e.attemptable) || registry[0];
      if (probe) {
        const id = 'agg:' + probe.name;
        const btn = Array.from(document.querySelectorAll('#native-tree .tree-open')).find((x) => x.dataset.treeId === id);
        if (btn) {
          btn.click();
          const detail = document.querySelector('#tree-detail');
          registryClick = {
            id, opened: Boolean(detail && detail.matches(':popover-open')),
            selectedId: NativeProject.state.selectedId,
            hasContent: document.querySelector('#native-detail').children.length > 0,
          };
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        }
      }
      const saved = NativeProject.state.aggregate.instances;
      NativeProject.state.aggregate.instances = [...saved, {
        name: '__route_probe__', label: '待证实回归探针', transport: 'registry', ok: false,
        status: 'route-attemptable', statusLabel: '有通道·待证实', attemptable: true, deliverable: false,
      }];
      NativeProject.render();
      const probeTr = Array.from(document.querySelectorAll('#native-tree tr.tree-instance-row')).find((x) => x.dataset.treeId === 'agg:__route_probe__');
      const probeBtn = probeTr && probeTr.querySelector('.tree-open');
      const probeChip = probeTr && probeTr.querySelector('.wb-inst-status');
      const attemptableProbe = {
        rowFound: Boolean(probeTr), buttonTag: probeBtn && probeBtn.tagName,
        treeId: probeBtn && probeBtn.dataset.treeId, clickable: Boolean(probeTr && probeTr.onclick),
        status: probeChip && probeChip.textContent, cls: probeChip && probeChip.className,
      };
      NativeProject.state.aggregate.instances = saved;
      NativeProject.render();
      return {
        statsHasPanels: stats.includes('联络站在线'),
        statsHasRegistry: stats.includes('注册成员可投递'),
        noUnreachableLabel: !stats.includes('UNREACHABLE') && rows.every((x) => !(x.status || '').includes('UNREACHABLE')),
        rows, registryCount: registry.length, registryRows, registryClick, attemptableProbe,
      };
    })()`);
    r.screenshots.push(await shot(`shot-${vp.name}-list.png`));

    // 3) 详情浮层：点项目行打开 → Esc 关闭 → 焦点回到该节点的可见 trigger
    const pick = await evaluate(`(() => {
      const btns = Array.from(document.querySelectorAll('#native-tree .tree-open'));
      const b = btns.find((x) => /^local::p:/.test(x.dataset.treeId || '')) || btns.find((x) => x.dataset.treeId !== 'agg:root') || btns[0];
      if (!b) return null;
      b.click();
      return b.dataset.treeId;
    })()`);
    if (!pick) throw new Error('列表里没有可点的行');
    await waitFor(() => evaluate(`document.querySelector('#tree-detail').matches(':popover-open')`), 8000, '详情浮层打开');
    r.assertions.detailOpen = await evaluate(`(() => {
      const d = document.querySelector('#tree-detail');
      const body = document.querySelector('#native-detail');
      const close = document.querySelector('#tree-detail-close');
      const list = document.querySelector('#native-tree .tree-wrapper');
      return {
        popoverOpen: d.matches(':popover-open'),
        width: Math.round(d.getBoundingClientRect().width),
        hasContent: body.children.length > 0,
        closeVisible: Boolean(close && close.getBoundingClientRect().width > 0),
        listStillFullWidth: Boolean(list && Math.abs(list.getBoundingClientRect().width - document.querySelector('#native-tree').clientWidth) <= 2),
        nonModal: !d.matches(':modal'),
      };
    })()`);
    r.screenshots.push(await shot(`shot-${vp.name}-detail.png`));
    r.assertions.detailClose = await evaluate(`((id) => {
      const signature = NativeProject.state.detailReturnFocusSig;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      const d = document.querySelector('#tree-detail');
      const ae = document.activeElement;
      return {
        closed: !d.matches(':popover-open') && d.getBoundingClientRect().width === 0,
        selectedCleared: NativeProject.state.selectedId === null,
        focusReturned: Boolean(ae && ae.dataset && ae.dataset.treeId === id && ae.getBoundingClientRect().width > 0),
        exactSignatureReturned: Boolean(signature && ae && ae.dataset && ae.dataset.treeId === signature.treeId && (ae.getAttribute('class') || '') === signature.className && (ae.getAttribute('role') || '') === signature.role && ae.getBoundingClientRect().width > 0),
        signature,
        activeTreeId: ae && ae.dataset ? ae.dataset.treeId : null,
        activeClass: ae && ae.getAttribute ? ae.getAttribute('class') : null,
        activeRole: ae && ae.getAttribute ? ae.getAttribute('role') : null,
      };
    })(${JSON.stringify(pick)})`);

    // 4) 科技树按需：切 tech 出图 + 工具条；切回 list 恢复表格
    await evaluate(`(() => { const s = document.querySelector('#project-view-mode'); s.value = 'tech'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await waitFor(() => evaluate(`Boolean(document.querySelector('#native-tree .tt-svg'))`), 15000, 'tech 图渲染');
    await sleep(1500); // 等入场动画落定再截图/量几何，避免拍到中间帧
    await evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    r.assertions.techOnDemand = await evaluate(`(async () => {
      const host = document.querySelector('#native-tree');
      const node = document.querySelector('#native-tree .tt-node');
      const text = node && node.querySelector('text');
      const nb = node && node.getBoundingClientRect();
      const tb = text && text.getBoundingClientRect();
      const tree = NativeProject.growthTree();
      const byId = new Map(tree.nodes.map((n) => [n.id, n]));
      const infoOf = (n) => n.meta || byId.get(n.id) || {};
      const count = (nodes, declaredSessions = null) => {
        const out = { projects: 0, milestones: 0, done: 0, sessions: null };
        for (const n of nodes || []) {
          if (n.type === 'project' || n.derivedProject) out.projects += 1;
          if (n.type === 'milestone') {
            out.milestones += 1;
            if (n.status === 'done') out.done += 1;
          }
          if (n.sessionId) out.sessions = (out.sessions || 0) + 1;
        }
        if (declaredSessions != null) out.sessions = Math.max(out.sessions || 0, Number(declaredSessions) || 0);
        return out;
      };
      const sameCounts = (a, b) => ['projects', 'milestones', 'done', 'sessions'].every((key) => a[key] === b[key]);
      const aggregate = NativeProject.aggregateTree();
      const aggregateCounts = count(aggregate.nodes);
      const headerExpected = {
        projects: aggregateCounts.projects + tree.meta.derivedProjects,
        milestones: aggregateCounts.milestones + tree.meta.sessionTechNodes,
        done: aggregateCounts.done,
        sessions: 0,
      };
      const mapCols = host.clientWidth < 560 ? 1 : (host.clientWidth < 900 ? 2 : 3);
      const overviewLayout = TreeTech.buildGrowthMapLayout(tree, { cols: mapCols });
      const overviewGroups = tree.nodes.filter((n) => n.type === 'group' && n.role === 'instance').map((g) => {
        const entry = NativeProject.state.aggregate.instances.find((e) => e.name === g.instance);
        const own = aggregate.nodes.filter((n) => n.instance === g.instance && n.id !== 'agg:' + g.instance);
        const expected = count(own, entry && entry.sessions && entry.sessions.ok ? entry.sessions.total : null);
        const layoutNode = overviewLayout.nodes.find((n) => n.id === g.id);
        const el = document.querySelector('[data-tree-id="' + CSS.escape(g.id) + '"]');
        const hints = el ? Array.from(el.querySelectorAll('.tt-map-hint')).map((hint) => hint.textContent || '') : [];
        const hint = hints.at(-1) || '';
        const sessionOnly = layoutNode && layoutNode.clusterNavigable === false;
        return {
          id: g.id, visible: Boolean(el), actual: g.counts || {}, expected,
          countOk: sameCounts(g.counts || {}, expected), sessionOnly,
          hint, aria: el && el.getAttribute('aria-label'),
          affordanceOk: Boolean(el && hint === (sessionOnly ? '仅看会话清单 →' : '点簇细看 →')
            && (el.getAttribute('aria-label') || '').startsWith(sessionOnly ? '仅查看会话清单：' : '查看实例子树：')),
          foldedSummary: layoutNode && layoutNode.meta.foldedSessions,
          summaryVisible: Boolean(layoutNode && layoutNode.meta.foldedSessions > 0 && el && Array.from(el.querySelectorAll('.tt-sub')).some((sub) => (sub.textContent || '').includes('折计 ' + layoutNode.meta.foldedSessions + ' 条'))),
        };
      });
      const overview = {
        clusterCount: document.querySelectorAll('#native-tree .tt-map-cluster').length,
        groups: overviewGroups,
        pass: overviewGroups.length > 0 && overviewGroups.every((g) => g.visible && g.countOk && g.affordanceOk),
      };
      const nonEmpty = overviewGroups.find((g) => !g.sessionOnly);
      if (!nonEmpty) throw new Error('地图概览没有可钻取的非空实例簇');
      const cluster = document.querySelector('#native-tree .tt-map-cluster[data-tree-id="' + CSS.escape(nonEmpty.id) + '"]');
      if (!cluster) throw new Error('非空实例簇未渲染：' + nonEmpty.id);
      cluster.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 700));
      const navSnapshot = {
        drilldownId: NativeProject.state.selectedId,
        breadcrumbs: Array.from(document.querySelectorAll('.tt-crumb')).map((el) => el.textContent.trim()),
        ancestorCount: document.querySelectorAll('#native-tree .tt-node.tt-ancestor').length,
      };
      const expanded = NativeProject.state.techExpanded;
      const layout = TreeTech.buildGrowthNavigationLayout(tree, NativeProject.state.selectedId);
      const visibleIds = new Set(layout.nodes.map((n) => n.id));
      const groups = tree.nodes.filter((n) => n.type === 'group' && n.role === 'instance').map((g) => {
        const entry = NativeProject.state.aggregate.instances.find((e) => e.name === g.instance);
        const own = aggregate.nodes.filter((n) => n.instance === g.instance && n.id !== 'agg:' + g.instance);
        const expected = count(own, entry && entry.sessions && entry.sessions.ok ? entry.sessions.total : null);
        const layoutNode = layout.nodes.find((n) => n.id === g.id);
        const meta = layoutNode ? infoOf(layoutNode) : {};
        const el = document.querySelector('[data-tree-id="' + CSS.escape(g.id) + '"]');
        return {
          id: g.id, visible: visibleIds.has(g.id), actual: g.counts || {}, expected,
          countOk: sameCounts(g.counts || {}, expected),
          sessionOnly: expected.projects === 0 && expected.sessions > 0,
          foldedSummary: meta.foldedSessions,
          summaryVisible: Boolean(el && el.querySelector('.tt-sub') && meta.foldedSessions != null && (el.querySelector('.tt-sub').textContent || '').includes('折计 ' + meta.foldedSessions + ' 条')),
        };
      });
      const folds = layout.nodes.map(infoOf).filter((n) => Array.isArray(n.foldedItems)).map((n) => {
        const expected = count(n.foldedItems);
        const actual = n.counts || {};
        const kind = n.foldKind || (n.title || '').replace(/\s+\d+$/, '');
        const el = document.querySelector('[data-tree-id="' + CSS.escape(n.id) + '"]');
        const sub = el && el.querySelector('.tt-sub');
        return {
          id: n.id, kind, expected, actual, items: n.foldedItems.length,
          countOk: kind === 'foldsess' ? actual.sessions === expected.sessions
            : (kind === 'foldfree' || kind === 'foldext' ? actual.projects === expected.projects : sameCounts(actual, expected)),
          countVisible: Boolean(sub && (sub.textContent || '').includes('折计 ' + n.foldedItems.length + ' 条')),
          leaked: n.foldedItems.filter((item) => visibleIds.has(item.id)).map((item) => item.id),
        };
      });
      const keyNodes = layout.nodes.filter((n) => !Array.isArray(infoOf(n).foldedItems) && (n.type === 'project' || n.type === 'milestone'));
      const hr = host.getBoundingClientRect();
      const keyInViewport = keyNodes.filter((n) => {
        const el = document.querySelector('[data-tree-id="' + CSS.escape(n.id) + '"]');
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.right > hr.left && r.left < hr.right && r.bottom > hr.top && r.top < hr.bottom;
      }).length;
      const initialCameraDebug = (() => {
        const viewport = document.querySelector('#native-tree .tt-viewport');
        const sample = keyNodes.slice(0, 10).map((n) => {
          const el = document.querySelector('[data-tree-id="' + CSS.escape(n.id) + '"]');
          const r = el && el.getBoundingClientRect();
          return { id: n.id, type: n.type, x: n.x, y: n.y, rect: r && { x: r.x, y: r.y, width: r.width, height: r.height } };
        });
        return {
          host: { x: hr.x, y: hr.y, width: hr.width, height: hr.height },
          viewportTransform: viewport && viewport.getAttribute('transform'),
          unrelatedNodes: document.querySelectorAll('#native-tree .tt-node.tt-unrelated').length,
          extent: layout.extent, keyInViewport, sample,
        };
      })();
      const foldInteractions = [];
      const seenKinds = new Set();
      for (const fold of folds) {
        if (seenKinds.has(fold.kind)) continue;
        const el = document.querySelector('[data-tree-id="' + CSS.escape(fold.id) + '"]');
        if (!el) { foldInteractions.push({ kind: fold.kind, found: false }); continue; }
        const signature = { treeId: el.dataset.treeId, className: el.getAttribute('class') || '', role: el.getAttribute('role') || '' };
        const expandedBefore = expanded.has(fold.id);
        el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        const drawer = document.querySelector('#tree-detail');
        const foldList = document.querySelector('#native-detail .human-milestones');
        const rows = foldList ? Array.from(foldList.querySelectorAll('.human-milestone')) : [];
        const rowTexts = rows.map((row) => ({
          title: (row.querySelector('.human-milestone-title') || {}).textContent || '',
          summary: (row.querySelector('.human-milestone-summary') || {}).textContent || '',
        }));
        const expandedAfter = expanded.has(fold.id);
        const selectedId = NativeProject.state.selectedId;
        const opened = Boolean(drawer.matches(':popover-open'));
        document.querySelector('#tree-detail-close').click();
        const ae = document.activeElement;
        const focusClass = String(ae?.getAttribute?.('class') || '').split(/\\s+/).filter((c) => c && c !== 'tt-nav-focus').sort().join(' ');
        const signatureClass = String(signature.className).split(/\\s+/).filter(Boolean).sort().join(' ');
        const candidate = document.querySelector('[data-tree-id="' + CSS.escape(fold.id) + '"]');
        foldInteractions.push({
          id: fold.id, kind: fold.kind, found: true, opened,
          selectedId, rows: rows.length, expectedRows: fold.items,
          rowTexts,
          rowsHaveTitleStatusTime: rowTexts.length > 0 && rowTexts.every((row) => row.title && row.summary.includes('状态：') && row.summary.includes('时间：')),
          expandedUnchanged: expandedBefore === expandedAfter,
          closed: !drawer.matches(':popover-open') && drawer.getBoundingClientRect().width === 0,
          focusReturned: Boolean(ae && ae.dataset && ae.dataset.treeId === signature.treeId && focusClass === signatureClass && ae.getAttribute('role') === signature.role && ae.getBoundingClientRect().width > 0),
          signature,
          activeTreeId: ae && ae.dataset ? ae.dataset.treeId : null,
          activeClass: ae && ae.getAttribute ? ae.getAttribute('class') : null,
          activeRole: ae && ae.getAttribute ? ae.getAttribute('role') : null,
          focusClass, signatureClass, activeWidth: ae && ae.getBoundingClientRect ? ae.getBoundingClientRect().width : null,
          candidateRects: candidate ? candidate.getClientRects().length : -1,
          candidateClass: candidate ? candidate.getAttribute('class') : null,
        });
        seenKinds.add(fold.kind);
      }
      return {
        hasSvg: Boolean(document.querySelector('#native-tree .tt-svg')),
        toolsVisible: !document.querySelector('#native-tree-tools').hidden,
        viewMode: NativeProject.state.viewMode,
        nodeTextInside: Boolean(nb && tb && tb.x >= nb.x - 1 && tb.y >= nb.y - 1 && tb.x + tb.width <= nb.x + nb.width + 1),
        headerOk: ['projects', 'milestones', 'done'].every((key) => tree.meta[key] === headerExpected[key]), headerExpected, headerActual: tree.meta,
        groups, overview, folds, ...navSnapshot,
        keyNodeCount: keyNodes.length, keyInViewport, initialCameraDebug,
        foldInteractions, foldKinds: Array.from(seenKinds),
        cameraDebug: (() => {
          const viewport = document.querySelector('#native-tree .tt-viewport');
          const sample = Array.from(document.querySelectorAll('#native-tree .tt-node')).slice(0, 6).map((node) => {
            const r = node.getBoundingClientRect();
            return { id: node.dataset.treeId, cls: node.getAttribute('class'), opacity: getComputedStyle(node).opacity, rect: { x: r.x, y: r.y, width: r.width, height: r.height } };
          });
          return { host: { x: hr.x, y: hr.y, width: hr.width, height: hr.height }, viewportTransform: viewport && viewport.getAttribute('transform'), focusCount: document.querySelector('#native-tree .tt-svg') && document.querySelector('#native-tree .tt-svg').dataset.focusCount, extent: layout.extent, sample };
        })(),
      };
    })()`);
    r.screenshots.push(await shot(`shot-${vp.name}-tech.png`));
    await evaluate(`(() => { const s = document.querySelector('#project-view-mode'); s.value = 'list'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await waitFor(() => evaluate(`Boolean(document.querySelector('#native-tree .tree-table'))`), 8000, '切回列表');

    // 5) 隔离区缺字段=未知（临时注入一条缺 reason/parentId 的隔离项，验完即还原）
    r.assertions.quarantineUnknown = await evaluate(`(() => {
      const entry = NativeProject.state.aggregate.instances.find((e) => e.ok && e.tree);
      if (!entry) return { skipped: true };
      const saved = entry.tree.quarantine;
      entry.tree.quarantine = { count: 1, items: [{ id: 'q-regression-probe' }] };
      NativeProject.render();
      const host = document.querySelector('#tree-quarantine-host');
      const text = host ? host.textContent : '';
      const item = host && host.querySelector('.tree-quarantine-item');
      const out = {
        visible: Boolean(host && host.getBoundingClientRect().height > 0),
        hasUnknownReason: text.includes('未知'),
        itemText: item ? item.textContent : null,
        title: item ? item.title : null,
      };
      entry.tree.quarantine = saved;
      NativeProject.render();
      return out;
    })()`);

    results.push(r);
  }

  // 汇总判定
  const checks = [];
  for (const r of results) {
    const a = r.assertions;
    checks.push([r.viewport + ' 默认列表全宽', a.defaultList.viewMode === 'list' && a.defaultList.hasTable && a.defaultList.fullWidth && a.defaultList.toolsHidden]);
    checks.push([r.viewport + ' 详情未选零宽', a.defaultList.detailZeroWidth]);
    checks.push([r.viewport + ' 无横向溢出', a.defaultList.noHorizontalOverflow]);
    checks.push([r.viewport + ' 列表可键盘聚焦', a.defaultList.wrapperRole === 'region' && a.defaultList.wrapperTabIndex === 0]);
    checks.push([r.viewport + ' 诚实状态chips', a.honestStatus.statsHasPanels && a.honestStatus.statsHasRegistry && a.honestStatus.noUnreachableLabel]);
    const rows = a.honestStatus.rows;
    const local = rows.find((x) => x.id === 'agg:local');
    const linux = rows.find((x) => x.id === 'agg:linux');
    const reg = a.honestStatus.registryRows;
    checks.push([r.viewport + ' 本机/Linux 在线', Boolean(local && local.status === '在线' && linux && linux.status === '在线')]);
    checks.push([r.viewport + ' 注册成员全集可点', a.honestStatus.registryCount > 0 && reg.length === a.honestStatus.registryCount && reg.every((x) => x.buttonTag === 'BUTTON' && x.treeId === x.id && x.rowClickable && x.status === x.expectedStatus)]);
    checks.push([r.viewport + ' 待证实为蓝档', a.honestStatus.attemptableProbe.rowFound && a.honestStatus.attemptableProbe.buttonTag === 'BUTTON' && a.honestStatus.attemptableProbe.treeId === 'agg:__route_probe__' && a.honestStatus.attemptableProbe.clickable && a.honestStatus.attemptableProbe.status === '有通道·待证实' && a.honestStatus.attemptableProbe.cls.includes('route')]);
    checks.push([r.viewport + ' 注册成员点击进详情', !a.honestStatus.registryClick.skipped && a.honestStatus.registryClick.opened && a.honestStatus.registryClick.selectedId === a.honestStatus.registryClick.id && a.honestStatus.registryClick.hasContent]);
    checks.push([r.viewport + ' 详情浮层打开', a.detailOpen.popoverOpen && a.detailOpen.width > 0 && a.detailOpen.hasContent && a.detailOpen.closeVisible && a.detailOpen.nonModal && a.detailOpen.listStillFullWidth]);
    checks.push([r.viewport + ' Esc关闭+焦点精确归还', a.detailClose.closed && a.detailClose.selectedCleared && a.detailClose.exactSignatureReturned]);
    const tech = a.techOnDemand;
    const sessionSummaries = tech.overview.groups.filter((g) => g.sessionOnly);
    const drilldown = tech.overview.groups.find((g) => !g.sessionOnly);
    const foldInteractionsOk = tech.foldInteractions.length > 0
      && tech.foldInteractions.length === tech.foldKinds.length
      && tech.foldInteractions.every((f) => f.found && f.opened && f.selectedId === f.id
        && f.rows === f.expectedRows && f.rowsHaveTitleStatusTime && f.expandedUnchanged
        && f.closed && f.focusReturned);
    checks.push([r.viewport + ' 科技树默认重点与口径/折计详情',
      tech.hasSvg && tech.toolsVisible && tech.viewMode === 'tech' && tech.nodeTextInside
      && tech.headerOk && tech.overview.pass && tech.overview.clusterCount === tech.overview.groups.length
      && drilldown && tech.drilldownId === drilldown.id && tech.breadcrumbs.length === 2 && tech.ancestorCount === 1
      && tech.keyNodeCount > 0
      && (r.viewport !== '1440x900' || tech.keyInViewport > 0)
      && tech.groups.length > 0 && tech.groups.every((g) => g.countOk)
      && tech.groups.some((g) => g.visible && g.id === tech.drilldownId)
      && sessionSummaries.filter((g) => g.foldedSummary > 0).every((g) => g.summaryVisible)
      && tech.folds.length > 0 && tech.folds.every((f) => f.countOk && f.countVisible && f.leaked.length === 0)
      && foldInteractionsOk]);
    checks.push([r.viewport + ' 隔离缺字段=未知', a.quarantineUnknown.skipped || (a.quarantineUnknown.visible && a.quarantineUnknown.hasUnknownReason)]);
  }
  // 页面卸载/导航引起的 ERR_ABORTED 不算错误；其余网络失败与 console 错误必须为零。
  const realNetworkErrors = networkErrors.filter((e) => e.errorText !== 'net::ERR_ABORTED');
  checks.push(['console 错误为零', consoleErrors.length === 0]);
  checks.push(['网络错误为零', realNetworkErrors.length === 0]);
  const failed = checks.filter(([, ok]) => !ok);
  const report = {
    at: new Date().toISOString(),
    url: URL_BASE,
    edge,
    viewports: results,
    checks: checks.map(([name, ok]) => ({ name, ok })),
    consoleErrors,
    networkErrors,
    verdict: failed.length === 0 ? 'PASS' : 'FAIL',
    failed: failed.map(([name]) => name),
  };
  fs.writeFileSync(path.join(OUT, 'browser-regression.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ verdict: report.verdict, failed: report.failed, checks: checks.length, consoleErrors: consoleErrors.length, networkErrors: realNetworkErrors.length, out: OUT }, null, 2));
  try { await send('Browser.close'); } catch { /* 已关 */ }
  ws.close();
  process.exitCode = failed.length === 0 ? 0 : 1;
} catch (e) {
  const report = { at: new Date().toISOString(), verdict: 'ERROR', error: String((e && e.stack) || e), out: OUT };
  fs.writeFileSync(path.join(OUT, 'browser-regression.json'), JSON.stringify(report, null, 2) + '\n');
  console.error(report.error);
  process.exitCode = 1;
} finally {
  let cleanup;
  let profileRemoved = false;
  try { cleanup = cleanupProfileEdge(userDataDir); } catch (error) { cleanup = { ok: false, killed: [], left: null, error: String(error) }; }
  if (cleanup.ok) {
    try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); profileRemoved = !fs.existsSync(userDataDir); } catch { /* 进程已清零；目录留给系统清理 */ }
  }
  console.log('edge-cleanup left=' + (cleanup.left == null ? 'unknown' : cleanup.left.length) + ' profileRemoved=' + profileRemoved + ' profile=' + userDataDir);
  if (!cleanup.ok || !profileRemoved) process.exitCode = 1;
}