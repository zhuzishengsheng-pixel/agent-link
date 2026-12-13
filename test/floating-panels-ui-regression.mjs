// 工单 #31 验收：详情浮层与新建工作浮层的可拖动 / 层级 / Esc / 窄屏行为（零 npm）。
// 用法：node test/floating-panels-ui-regression.mjs --out <证据目录> [--url http://127.0.0.1:8780]
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';

const argv = process.argv.slice(2);
const flag = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback; };
const out = path.resolve(flag('--out', fs.mkdtempSync(path.join(os.tmpdir(), 'al-float-ui-'))));
const base = flag('--url', 'http://127.0.0.1:8780').replace(/\/$/, '');
fs.mkdirSync(out, { recursive: true });
const edge = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((file) => fs.existsSync(file));
if (!edge) throw new Error('找不到 Edge');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const profilePids = (profile) => {
  const needle = path.resolve(profile).replace(/\\/g, '/').replace(/'/g, "''");
  const script = `$ErrorActionPreference='SilentlyContinue'; Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Replace('\\', '/').Contains('${needle}') } | ForEach-Object { $_.ProcessId }`;
  const result = spawnSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  if (result.error || result.status !== 0) throw new Error('Edge profile 进程反查失败');
  return String(result.stdout || '').split(/\s+/).map(Number).filter((pid) => Number.isInteger(pid) && pid > 0);
};
const cleanupProfile = (profile) => {
  const killed = new Set();
  const deadline = Date.now() + 5000;
  let left = profilePids(profile);
  while (left.length && Date.now() < deadline) {
    for (const pid of left) {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true });
      killed.add(pid);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    left = profilePids(profile);
  }
  return { ok: left.length === 0, killed: [...killed], left };
};
const waitFor = async (fn, label, timeout = 45000) => {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error('等待超时：' + label);
    await sleep(150);
  }
};

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-float-edge-'));
const child = spawn(edge, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--remote-debugging-port=0', '--user-data-dir=' + userDataDir,
  'about:blank',
], { stdio: 'ignore', windowsHide: true });
let ws;
let send;
const consoleErrors = [];
const networkErrors = [];
const requests = [];
let report;

try {
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  await waitFor(() => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').split('\n')[0].trim(), 'DevToolsActivePort', 20000);
  const port = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0].trim());
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = targets.find((target) => target.type === 'page');
  if (!page) throw new Error('没有 page target');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('CDP WebSocket 连接失败')); });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString());
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
      return;
    }
    if (message.method === 'Runtime.exceptionThrown') {
      const detail = message.params.exceptionDetails;
      consoleErrors.push({ kind: 'exception', text: (detail.exception && detail.exception.description) || detail.text });
    } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      consoleErrors.push({ kind: 'console.error', text: (message.params.args || []).map((arg) => arg.value || arg.description || '').join(' ').slice(0, 500) });
    } else if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
      consoleErrors.push({ kind: 'log', text: message.params.entry.text });
    } else if (message.method === 'Network.requestWillBeSent') {
      requests.push({ method: message.params.request.method, url: message.params.request.url });
    } else if (message.method === 'Network.loadingFailed' && message.params.errorText !== 'net::ERR_ABORTED') {
      networkErrors.push({ kind: 'loadingFailed', errorText: message.params.errorText, type: message.params.type });
    } else if (message.method === 'Network.responseReceived' && message.params.response.status >= 400) {
      networkErrors.push({ kind: 'httpStatus', status: message.params.response.status, url: message.params.response.url });
    }
  };
  send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error('页面求值异常：' + JSON.stringify(result.exceptionDetails).slice(0, 500));
    return result.result.value;
  };
  const shot = async (name) => {
    const result = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const file = path.join(out, name);
    fs.writeFileSync(file, Buffer.from(result.data, 'base64'));
    return file;
  };
  const settle = async () => {
    await evaluate(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
    await sleep(260);
  };
  // 真指针事件（不是合成 MouseEvent）：拖动与点击命中都走 CDP，才证明处理链在真实输入下成立。
  const mouse = (type, x, y, extra = {}) => send('Input.dispatchMouseEvent', { type, x: Math.round(x), y: Math.round(y), ...extra });
  const drag = async (from, to, steps = 8) => {
    await mouse('mousePressed', from.x, from.y, { button: 'left', clickCount: 1, buttons: 1 });
    for (let i = 1; i <= steps; i += 1) {
      await mouse('mouseMoved', from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps, { button: 'left', buttons: 1 });
    }
    await mouse('mouseReleased', to.x, to.y, { button: 'left', clickCount: 1, buttons: 0 });
    await settle();
  };
  const tap = async (x, y) => {
    await mouse('mousePressed', x, y, { button: 'left', clickCount: 1, buttons: 1 });
    await mouse('mouseReleased', x, y, { button: 'left', clickCount: 1, buttons: 0 });
    await settle();
  };
  const key = (type, keyValue, keyCode, modifiers) => send('Input.dispatchKeyEvent', {
    type, key: keyValue[0], code: keyValue[1], windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers,
  });

  const SNAP = `(() => {
    const box = (node) => { const b = node.getBoundingClientRect(); return { left: Math.round(b.left), top: Math.round(b.top), right: Math.round(b.right), bottom: Math.round(b.bottom), width: Math.round(b.width), height: Math.round(b.height) }; };
    const hits = (host, point) => { const hit = document.elementFromPoint(point.x, point.y); return Boolean(hit && host.contains(hit)); };
    const panel = (sel, closeSel) => {
      const node = document.querySelector(sel);
      if (!node) return null;
      const close = node.querySelector(closeSel);
      const head = node.querySelector('.float-head');
      const grip = node.querySelector('.float-grip');
      const rect = box(node);
      const closeBox = close ? box(close) : null;
      const closePoint = closeBox ? { x: closeBox.left + closeBox.width / 2, y: closeBox.top + closeBox.height / 2 } : null;
      const headBox = head ? box(head) : null;
      const headPoint = headBox ? { x: headBox.left + Math.min(70, headBox.width / 2), y: headBox.top + headBox.height / 2 } : null;
      const body = node.querySelector('.wb-detail-body, .tree-create-panel');
      return {
        open: node.matches(':popover-open'),
        rect,
        inline: { left: node.style.left || null, top: node.style.top || null },
        closeText: close ? close.textContent.trim() : null,
        closeVisible: Boolean(closeBox && closeBox.width > 0 && closeBox.height > 0),
        closeInViewport: Boolean(closeBox && closeBox.left >= 0 && closeBox.top >= 0 && closeBox.right <= window.innerWidth && closeBox.bottom <= window.innerHeight),
        closePoint,
        closeHittable: Boolean(close && closePoint && hits(close, closePoint)),
        headBox,
        headPoint,
        gripPresent: Boolean(grip),
        gripTabbable: Boolean(grip && grip.tabIndex === 0 && grip.getAttribute('role') === 'button'),
        gripDisplay: grip ? getComputedStyle(grip).display : null,
        headCursor: head ? getComputedStyle(head).cursor : null,
        headSelect: head ? getComputedStyle(head).userSelect : null,
        bodyOverflowX: body ? body.scrollWidth - body.clientWidth : null,
      };
    };
    const overlap = (a, b) => {
      if (!a || !b || !a.open || !b.open) return 0;
      const w = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
      const h = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
      return w > 0 && h > 0 ? Math.round(w * h) : 0;
    };
    const detail = panel('#tree-detail', '#tree-detail-close');
    const create = panel('.tree-create-dialog', '#tree-create-close');
    const cont = document.querySelector('#native-detail .cont-block');
    const pkg = document.querySelector('#native-detail .cont-package');
    const active = document.activeElement;
    return {
      detail, create,
      overlapArea: overlap(detail, create),
      debug: window.NativeProject ? NativeProject.floatDebug() : null,
      selectedId: window.NativeProject ? NativeProject.state.selectedId : null,
      active: active ? { id: active.id || null, treeId: active.dataset ? active.dataset.treeId || null : null, cls: (active.getAttribute('class') || '').split(/\\s+/).filter(Boolean).sort().join(' '), tag: active.tagName } : null,
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      bodyOverflow: document.body.scrollWidth - window.innerWidth,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      contPresent: Boolean(cont),
      contOverflow: cont ? cont.scrollWidth - cont.clientWidth : null,
      pkgStyle: pkg ? (() => { const s = getComputedStyle(pkg); return { whiteSpace: s.whiteSpace, overflowWrap: s.overflowWrap, maxWidth: s.maxWidth }; })() : null,
      pkgOverflow: pkg ? pkg.scrollWidth - pkg.clientWidth : null,
      pkgRect: pkg ? box(pkg) : null,
    };
  })()`;

  const openDetail = async () => evaluate(`(() => {
    const nodes = Array.from(document.querySelectorAll('#native-tree [data-tree-id].tt-node'));
    for (const n of nodes) {
      n.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      if (NativeProject.state.selectedId && document.querySelector('#tree-detail').matches(':popover-open')) return { id: n.dataset.treeId, ok: true };
    }
    return { ok: false, tried: nodes.length };
  })()`);

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Network.enable');
  await send('Page.navigate', { url: base + '/#project' });
  await waitFor(() => evaluate(`Boolean(window.NativeProject && NativeProject.state.instance === '__all__' && !NativeProject.state.loading && !NativeProject.state.error && (document.querySelector('#native-tree .tree-table') || document.querySelector('#native-tree .tt-svg')))`), '项目页可交互');

  const viewports = [
    { name: '1440x900', width: 1440, height: 900, mobile: false },
    { name: '390x844', width: 390, height: 844, mobile: true },
  ];
  const results = [];
  const checks = [];

  for (const vp of viewports) {
    const r = { viewport: vp.name, steps: [], screenshots: [] };
    await send('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.mobile });
    // 新建工作入口（右键）只在科技树 growth 布局里存在。
    await evaluate(`(() => { const s = document.querySelector('#project-view-mode'); if (s.value !== 'tech') { s.value = 'tech'; s.dispatchEvent(new Event('change', { bubbles: true })); } })()`);
    await waitFor(() => evaluate(`Boolean(document.querySelector('#native-tree .tt-svg'))`), vp.name + ' 科技树渲染');
    await settle();

    const picked = await openDetail();
    r.steps.push({ step: 'open-detail', picked });
    await waitFor(() => evaluate(`Boolean(document.querySelector('#tree-detail').matches(':popover-open'))`), vp.name + ' 详情浮层打开');
    await settle();

    // 新建入口只挂在 growth 布局的真实节点上；聚合科技树默认是地图态（只渲染 root + 5 个实例簇），
    // 地图态里没有可右键的 project/milestone 节点，必须先点簇下钻再右键。
    const drill = await evaluate(`(async () => {
      const nap = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 140)));
      const types = ['project', 'decision', 'milestone', 'deliverable'];
      const findTarget = () => {
        const tree = NativeProject.growthTree();
        const byId = new Map((tree.nodes || []).map((n) => [n.id, n]));
        const els = Array.from(document.querySelectorAll('#native-tree [data-tree-id]'))
          .filter((el) => el.classList.contains('tt-node'));
        for (const el of els) {
          const rec = byId.get(el.dataset.treeId);
          if (!rec || !types.includes(rec.type)) continue;
          const b = el.getBoundingClientRect();
          if (b.width <= 0 || b.height <= 0) continue;
          // 合成事件的坐标只用于右键菜单定位（源码里已夹进视口），节点本身在视口外也能命中。
          return {
            id: rec.id, type: rec.type,
            x: Math.round(Math.max(20, Math.min(b.left + 16, window.innerWidth - 40))),
            y: Math.round(Math.max(20, Math.min(b.top + 8, window.innerHeight - 40))),
            inViewport: b.left >= 0 && b.top >= 0 && b.right <= window.innerWidth && b.bottom <= window.innerHeight,
          };
        }
        return null;
      };
      const trail = [];
      let target = findTarget();
      for (let i = 0; i < 4 && !target; i += 1) {
        const clusters = Array.from(document.querySelectorAll('#native-tree .tt-map-cluster'))
          .filter((el) => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0; });
        const pick = clusters.find((el) => (el.dataset.treeId || '').indexOf('local') >= 0 && !trail.includes(el.dataset.treeId))
          || clusters.find((el) => !trail.includes(el.dataset.treeId));
        if (!pick) break;
        trail.push(pick.dataset.treeId);
        pick.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await nap();
        target = findTarget();
      }
      return { target, trail, clusterCount: document.querySelectorAll('#native-tree .tt-map-cluster').length, layout: (NativeProject.growthTree().layoutMode || null) };
    })()`);
    let menuPath = { ok: false, reason: '视图里找不到可右键的真实节点', target: drill.target };
    if (drill.target) {
      menuPath = await evaluate(`(() => {
        const t = ${JSON.stringify(drill.target)};
        const el = document.querySelector('[data-tree-id="' + CSS.escape(t.id) + '"]');
        if (!el) return { ok: false, reason: '节点已不在视图：' + t.id };
        el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: t.x, clientY: t.y }));
        const menu = document.querySelector('.tree-create-menu');
        const item = document.querySelector('.tree-create-menu-item');
        if (!menu || !item || !menu.matches(':popover-open')) return { ok: false, reason: '右键菜单没出现', nodeId: t.id };
        item.click();
        const dialog = document.querySelector('.tree-create-dialog');
        return { ok: Boolean(dialog && dialog.matches(':popover-open')), nodeId: t.id, hasCloseId: Boolean(dialog && dialog.querySelector('#tree-create-close')) };
      })()`);
    }
    // 右键入口在窄屏地图态可能没有可右键的真实节点；退到工具条上那个「新建工作」按钮，
    // 用真指针点它——两个入口都是用户可见控件，都必须真的把浮层开起来。
    let btnPath = null;
    if (!menuPath.ok) {
      const btnBox = await evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('#native-tree-tools .causal-tools button')).find((b) => b.textContent.includes('新建工作'));
        if (!btn) return { present: false };
        const b = btn.getBoundingClientRect();
        const cx = Math.round(b.left + b.width / 2);
        const cy = Math.round(b.top + b.height / 2);
        const hit = document.elementFromPoint(cx, cy);
        return { present: true, width: Math.round(b.width), height: Math.round(b.height), x: cx, y: cy, hittable: hit === btn || Boolean(hit && btn.contains(hit)) };
      })()`);
      if (btnBox.present === false) r.steps.push({ step: 'create-btn-missing' });
      if (btnBox.present && btnBox.width > 0 && btnBox.height > 0) {
        if (btnBox.hittable) await tap(btnBox.x, btnBox.y);
        else await evaluate(`(() => { const btn = Array.from(document.querySelectorAll('#native-tree-tools .causal-tools button')).find((b) => b.textContent.includes('新建工作')); btn.click(); return true; })()`);
        await settle();
      }
      const dialogOpen = await evaluate(`(() => {
        const dialog = document.querySelector('.tree-create-dialog');
        return { open: Boolean(dialog && dialog.matches(':popover-open')), hasCloseId: Boolean(dialog && dialog.querySelector('#tree-create-close')) };
      })()`);
      btnPath = { ...btnBox, ...dialogOpen, ok: Boolean(dialogOpen.open), via: btnBox.hittable ? 'pointer-tap' : 'dom-click' };
    }
    r.steps.push({ step: 'open-create', trail: drill.trail, clusterCount: drill.clusterCount, layout: drill.layout, menuPath, btnPath });
    const createOpened = menuPath.ok === true || Boolean(btnPath && btnPath.ok);
    checks.push([vp.name + ' 新建工作浮层经真实 UI 入口打开（树节点右键或工具条按钮）', createOpened]);
    if (!createOpened) { results.push(r); continue; }
    await settle();

    const both = await evaluate(SNAP);
    r.bothOpen = both;
    r.screenshots.push(await shot(`shot-${vp.name}-1-both-open.png`));

    checks.push([vp.name + ' 两浮层同开', both.detail.open && both.create.open && both.overlapArea > 0]);
    checks.push([vp.name + ' 新建工作带 id=tree-create-close 的关闭按钮', both.create.closeText === '关闭' && both.create.closeVisible]);
    checks.push([vp.name + ' 详情/新建都给了可聚焦拖动手柄', both.detail.gripTabbable && both.create.gripTabbable]);
    checks.push([vp.name + ' 页面无横向溢出', both.docOverflow <= 1 && both.bodyOverflow <= 1]);

    if (!vp.mobile) {
      checks.push([vp.name + ' 标题栏可拖且拖动时禁选中', both.detail.headCursor === 'grab' && both.detail.headSelect === 'none']);
      checks.push([vp.name + ' 初始层叠后两个关闭按钮都可点（不必先拖动）', both.detail.closeHittable && both.create.closeHittable]);
      checks.push([vp.name + ' 初始层叠后关闭按钮都在视口内', both.detail.closeInViewport && both.create.closeInViewport]);
      checks.push([vp.name + ' 打开顺序即层级（新建在最前）', both.debug.top === '新建工作' && both.debug.stack.join('|') === '节点详情|新建工作']);

      const before = both.detail.rect;
      await drag(both.detail.headPoint, { x: both.detail.headPoint.x - 420, y: both.detail.headPoint.y + 150 });
      const dragged = await evaluate(SNAP);
      r.afterDrag = dragged;
      r.screenshots.push(await shot(`shot-${vp.name}-2-detail-dragged.png`));
      checks.push([vp.name + ' 标题栏拖动改变位置', dragged.detail.inline.left !== null && dragged.detail.inline.top !== null
        && before.left - dragged.detail.rect.left > 200 && Math.abs(dragged.detail.rect.top - before.top) >= 1]);
      checks.push([vp.name + ' 拖动后详情升到最前', dragged.debug.top === '节点详情' && dragged.debug.stack.join('|') === '新建工作|节点详情']);
      checks.push([vp.name + ' 拖动后面板仍在视口内', dragged.detail.rect.left >= 0 && dragged.detail.rect.top >= 0
        && dragged.detail.rect.right <= vp.width + 1 && dragged.detail.rect.bottom <= vp.height + 1]);
      checks.push([vp.name + ' 拖动后两个关闭按钮都可点', dragged.detail.closeHittable && dragged.create.closeHittable]);

      await drag(dragged.detail.headPoint, { x: vp.width + 600, y: vp.height + 600 });
      const clamped = await evaluate(SNAP);
      r.afterClamp = clamped;
      r.screenshots.push(await shot(`shot-${vp.name}-3-clamped.png`));
      checks.push([vp.name + ' 越界拖动被夹回视口', clamped.detail.rect.left >= 0 && clamped.detail.rect.top >= 0
        && clamped.detail.rect.right <= vp.width + 1 && clamped.detail.rect.bottom <= vp.height + 1]);
      checks.push([vp.name + ' 夹回后自身关闭按钮可达', clamped.detail.closeHittable && clamped.detail.closeInViewport]);

      // 停到左上角，让下层新建工作面板的输入框露出来，再验证「点击即置顶 + 焦点不丢」
      await drag(clamped.detail.headPoint, { x: clamped.detail.headPoint.x - 900, y: 70 });
      const parked = await evaluate(SNAP);
      r.parked = parked;
      const inputBox = await evaluate(`(() => { const i = document.querySelector('#tree-create-title'); const b = i.getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2), covered: (document.elementFromPoint(Math.round(b.left + b.width / 2), Math.round(b.top + b.height / 2)) || {}).id || null }; })()`);
      await tap(inputBox.x, inputBox.y);
      const raised = await evaluate(SNAP);
      r.afterInputClick = { inputBox, raised };
      checks.push([vp.name + ' 点下层面板输入框即置顶且焦点保住', parked.debug.top === '节点详情' && raised.debug.top === '新建工作'
        && raised.active && raised.active.id === 'tree-create-title' && raised.detail.open && raised.create.open]);
      r.screenshots.push(await shot(`shot-${vp.name}-5-create-raised.png`));

      const kbFocus = await evaluate(`(() => { document.querySelector('#tree-detail .float-grip').focus(); return true; })()`);
      const kb0 = await evaluate(SNAP);
      await key('keyDown', ['ArrowLeft', 'ArrowLeft'], 37, 1);
      await key('keyUp', ['ArrowLeft', 'ArrowLeft'], 37, 1);
      await key('keyDown', ['ArrowLeft', 'ArrowLeft'], 37, 1);
      await key('keyUp', ['ArrowLeft', 'ArrowLeft'], 37, 1);
      await settle();
      const kb1 = await evaluate(SNAP);
      r.keyboardMove = { kbFocus, before: kb0.detail.rect, after: kb1.detail.rect, beforeSel: kb0.selectedId, afterSel: kb1.selectedId, active: kb1.active };
      checks.push([vp.name + ' Alt+方向键移动面板（手柄可键盘操作）', kb0.active.cls.includes('float-grip')
        && kb0.detail.rect.left - kb1.detail.rect.left === 32 && kb1.active.cls.includes('float-grip')]);
      checks.push([vp.name + ' 键盘移动不抢工作树选中/导航', kb1.selectedId === kb0.selectedId && kb1.debug.top === '节点详情']);
      checks.push([vp.name + ' 键盘移动后面板仍在视口内', kb1.detail.rect.left >= 0 && kb1.detail.rect.top >= 0]);
      r.screenshots.push(await shot(`shot-${vp.name}-6-keyboard-move.png`));

      const preEsc = await evaluate(SNAP);
      await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
      await settle();
      const esc1 = await evaluate(SNAP);
      const topBefore = preEsc.debug.top;
      checks.push([vp.name + ' Esc 只关最上层（不一次关两个）', esc1.debug.stack.length === 1
        && (topBefore === '新建工作' ? (!esc1.create.open && esc1.detail.open) : (!esc1.detail.open && esc1.create.open))]);
      r.screenshots.push(await shot(`shot-${vp.name}-4-esc-once.png`));
      await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
      await settle();
      const esc2 = await evaluate(SNAP);
      checks.push([vp.name + ' 第二次 Esc 关掉剩余面板', !esc2.detail.open && !esc2.create.open && esc2.debug.stack.length === 0]);
      checks.push([vp.name + ' Esc 关闭后焦点归还工作树', Boolean(esc2.active && esc2.active.treeId)]);

      const repicked = await openDetail();
      r.steps.push({ step: 'reopen-detail', repicked });
      await waitFor(() => evaluate(`Boolean(document.querySelector('#tree-detail').matches(':popover-open'))`), vp.name + ' 二次打开详情');
      await settle();
      const contProbe = await evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('#native-detail .cont-actions button')).find((b) => b.textContent.includes('一键生成续接包'));
        if (btn) btn.click();
        return Boolean(btn);
      })()`);
      await settle();
      const contSnap = await evaluate(SNAP);
      r.contProbe = { clickedGenerate: contProbe, contPresent: contSnap.contPresent, contOverflow: contSnap.contOverflow, pkgStyle: contSnap.pkgStyle, pkgOverflow: contSnap.pkgOverflow, pkgRect: contSnap.pkgRect };
      checks.push([vp.name + ' 续接块不横向溢出（只防溢出，不改语义）', contSnap.contPresent && contSnap.contOverflow <= 1 && contSnap.detail.bodyOverflowX <= 1
        && (!contProbe || (contSnap.pkgRect && contSnap.pkgRect.width > 0 && contSnap.pkgStyle.whiteSpace === 'pre-wrap'
          && contSnap.pkgStyle.overflowWrap === 'anywhere' && contSnap.pkgOverflow <= 1))]);
      const closePoint = contSnap.detail.closePoint;
      await tap(closePoint.x, closePoint.y);
      await settle();
      const afterBtnClose = await evaluate(SNAP);
      checks.push([vp.name + ' 点关闭按钮关面板且焦点归还', !afterBtnClose.detail.open && Boolean(afterBtnClose.active && afterBtnClose.active.treeId)]);
      checks.push([vp.name + ' 关闭后无横向溢出', afterBtnClose.docOverflow <= 1]);
    } else {
      checks.push([vp.name + ' 窄屏详情近全屏', both.detail.rect.width >= vp.width - 20 && both.detail.rect.height >= vp.height - 20]);
      checks.push([vp.name + ' 窄屏新建工作为大底部面板', both.create.rect.width >= vp.width - 20
        && both.create.rect.bottom >= vp.height - 20 && both.create.rect.height >= vp.height * 0.5]);
      checks.push([vp.name + ' 窄屏两关闭按钮都可点', both.detail.closeHittable && both.create.closeHittable]);
      checks.push([vp.name + ' 窄屏禁用拖动（手柄隐藏、标题栏不抓、无内联偏移）', both.detail.gripDisplay === 'none'
        && both.detail.headCursor !== 'grab' && both.detail.inline.left === null && both.detail.inline.top === null]);
      const mBefore = both.detail.rect;
      await drag(both.detail.headPoint, { x: both.detail.headPoint.x - 200, y: both.detail.headPoint.y + 260 });
      const mAfter = await evaluate(SNAP);
      r.mobileDragAttempt = { before: mBefore, after: mAfter.detail.rect, inline: mAfter.detail.inline, top: mAfter.debug.top };
      r.screenshots.push(await shot(`shot-${vp.name}-2-mobile-after-drag.png`));
      checks.push([vp.name + ' 窄屏拖动无效（位置与内联偏移都不变）', mAfter.detail.inline.left === null && mAfter.detail.inline.top === null
        && mAfter.detail.rect.left === mBefore.left && mAfter.detail.rect.top === mBefore.top]);
      checks.push([vp.name + ' 窄屏点详情使其成为唯一操作层', mAfter.debug.top === '节点详情' && mAfter.debug.mobile === true]);
      await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
      await settle();
      const mEsc = await evaluate(SNAP);
      r.screenshots.push(await shot(`shot-${vp.name}-3-mobile-create-sheet.png`));
      checks.push([vp.name + ' 窄屏 Esc 只关最上层', !mEsc.detail.open && mEsc.create.open]);
      checks.push([vp.name + ' 窄屏无横向溢出', mEsc.docOverflow <= 1 && mEsc.bodyOverflow <= 1 && mEsc.create.bodyOverflowX <= 1]);
      await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
      await settle();
      const mEsc2 = await evaluate(SNAP);
      r.screenshots.push(await shot(`shot-${vp.name}-4-mobile-closed.png`));
      checks.push([vp.name + ' 窄屏第二次 Esc 关剩余面板且焦点归还', !mEsc2.create.open && Boolean(mEsc2.active && mEsc2.active.treeId)]);
    }
    results.push(r);
  }

  // 客户端 app.js 每次刷新都会为「当前面板实例」开 EventSource('/api/events?panel=X')（app.js:295-296）。
  // 该实例离线时服务端回 application/json（见 sseProbe 正对照），浏览器就记一条 EventSource MIME 报错，
  // 这是环境状态不是浮层代码：与「页面 JS 异常 / console.error」分开记账，两边都必须是零或能归因。
  const mimeErrors = consoleErrors.filter((entry) => /EventSource's response has a MIME type/.test(entry.text));
  const codeErrors = consoleErrors.filter((entry) => !/EventSource's response has a MIME type/.test(entry.text));
  const sseUrls = [...new Set(requests.filter((entry) => String(entry.url).includes('/api/events')).map((entry) => entry.url))];
  const sseProbe = sseUrls.length ? await evaluate(`(async () => {
    const url = ${JSON.stringify(sseUrls[0])};
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(4000) });
      return { url, status: r.status, contentType: r.headers.get('content-type'), head: (await r.text()).slice(0, 180) };
    } catch (e) { return { url, error: String((e && e.message) || e) }; }
  })()`) : { skipped: '页面本轮没有发起 /api/events' };
  const origin = new URL(base).origin;
  const writeRequests = requests.filter((entry) => entry.url.startsWith(origin) && !['GET', 'HEAD', 'OPTIONS'].includes(String(entry.method).toUpperCase()));
  checks.push(['全程无写请求（POST/PUT/PATCH/DELETE）', writeRequests.length === 0]);
  checks.push(['页面 JS 异常与 console.error 为零', codeErrors.length === 0]);
  checks.push(['EventSource MIME 报错可用同 URL 现取归因为实例离线（非浮层代码）', mimeErrors.length === 0 || /application\/json/.test(sseProbe.contentType || '')]);
  const realNetworkErrors = networkErrors.filter((entry) => entry.errorText !== 'net::ERR_ABORTED');
  checks.push(['网络错误为零', realNetworkErrors.length === 0]);

  const failed = checks.filter(([, ok]) => !ok);
  report = {
    at: new Date().toISOString(),
    url: base,
    edge,
    ticket: '#31 详情与新建工作浮层可拖动、可关闭、有层级',
    files: { projectJs: 'client/public/project.js', styleCss: 'client/public/style.css' },
    requests: { total: requests.length, writeRequests },
    viewports: results,
    checks: checks.map(([name, ok]) => ({ name, ok })),
    consoleErrors,
    consoleErrorBreakdown: { pageCodeErrors: codeErrors, eventSourceMime: mimeErrors },
    sse: { urls: sseUrls, probe: sseProbe },
    networkErrors: realNetworkErrors,
    verdict: failed.length === 0 ? 'PASS' : 'FAIL',
    failed: failed.map(([name]) => name),
  };
  fs.writeFileSync(path.join(out, 'browser-regression.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ verdict: report.verdict, failed: report.failed, checks: checks.length, pageCodeErrors: codeErrors.length, eventSourceMime: mimeErrors.length, networkErrors: realNetworkErrors.length, writeRequests: writeRequests.length, out }, null, 2));
  process.exitCode = failed.length === 0 ? 0 : 1;
  try { await send('Browser.close'); } catch { /* 已关闭 */ }
  ws.close();
} catch (error) {
  report = { at: new Date().toISOString(), verdict: 'ERROR', error: String(error && error.stack || error), out };
  fs.writeFileSync(path.join(out, 'browser-regression.json'), JSON.stringify(report, null, 2) + '\n');
  console.error(report.error);
  process.exitCode = 1;
} finally {
  let cleanup;
  let profileRemoved = false;
  try { cleanup = cleanupProfile(userDataDir); } catch (error) { cleanup = { ok: false, left: null, error: String(error) }; }
  if (cleanup.ok) {
    try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); profileRemoved = !fs.existsSync(userDataDir); } catch { /* 进程已清零；目录留给系统清理 */ }
  }
  console.log('edge-cleanup left=' + (cleanup.left == null ? 'unknown' : cleanup.left.length) + ' profileRemoved=' + profileRemoved + ' profile=' + userDataDir);
  // 把残留证据也落进报告 JSON：只有 stdout 的话，交卷后没人能复核进程/目录是否真清了。
  try {
    const reportFile = path.join(out, 'browser-regression.json');
    if (fs.existsSync(reportFile)) {
      const prev = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
      prev.edgeCleanup = {
        leftCount: cleanup.left == null ? null : cleanup.left.length,
        leftPids: cleanup.left || [],
        killedPids: cleanup.killed || [],
        profileRemoved,
        profileDir: userDataDir,
      };
      fs.writeFileSync(reportFile, JSON.stringify(prev, null, 2) + '\n');
    }
  } catch { /* 收尾字段写不进报告，已由 exitCode 兜住 */ }
  if (!cleanup.ok || !profileRemoved) process.exitCode = 1;
}
