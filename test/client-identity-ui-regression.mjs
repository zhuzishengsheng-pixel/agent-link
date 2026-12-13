// R1–R4 身份与树源浏览器验收（零 npm，Node 24 WebSocket + Edge headless CDP）。
// 用法：node test/client-identity-ui-regression.mjs --out <证据目录> [--url http://127.0.0.1:8780]
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';

const argv = process.argv.slice(2);
const flag = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback; };
const out = path.resolve(flag('--out', fs.mkdtempSync(path.join(os.tmpdir(), 'al-identity-ui-'))));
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

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-identity-edge-'));
const child = spawn(edge, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--remote-debugging-port=0', '--user-data-dir=' + userDataDir,
  'about:blank',
], { stdio: 'ignore', windowsHide: true });
let ws;
let send;
const consoleErrors = [];
const networkErrors = [];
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
  const clickView = async (view) => {
    await evaluate(`(() => { const b = document.querySelector('#tabs [data-view="${view}"]'); if (!b) throw new Error('缺少视图按钮'); b.click(); })()`);
  };
  const settle = async () => {
    await evaluate(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
    await sleep(350);
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Network.enable');
  await send('Page.navigate', { url: base + '/#instances' });
  await waitFor(() => evaluate(`Boolean(window.AgentLinkSource && AgentLinkSource.identitySourceState()?.ok && document.querySelectorAll('#instances .card').length >= 5)`), '实例页与身份快照');

  const viewports = [
    { name: '1440x900', width: 1440, height: 900 },
    { name: '390x844', width: 390, height: 844 },
  ];
  const results = [];
  const checks = [];
  for (const viewport of viewports) {
    await send('Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: false });
    await clickView('instances');
    await settle();
    const instances = await evaluate(`(() => ({
      cards: Array.from(document.querySelectorAll('#instances .card')).map((card) => ({
        id: card.querySelector('.chip')?.textContent.trim() || '',
        label: card.querySelector('.name')?.textContent.trim() || '',
        text: card.textContent,
      })),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      source: AgentLinkSource.identitySourceState(),
    }))()`);
    const mainCard = instances.cards.find((card) => card.id === 'win-main');
    const localCard = instances.cards.find((card) => card.id === 'local');
    const expectedContributions = { 'win-sec': '103 节点/5 项目', linux: '30 节点/1 项目', workbuddy: '9 节点/0 项目', 'win-main': '73 节点/3 项目' };
    const contributionChecks = Object.entries(expectedContributions).map(([name, expected]) => ({ name, expected, ok: Boolean(instances.cards.find((card) => card.id === name)?.text.includes(expected)) }));
    const instancesPass = Boolean(mainCard && localCard
      && instances.cards.length === 5
      && !instances.cards.some((card) => card.label === 'Agent Link 管理主导' || card.id === 'agent-link-p1-main')
      && mainCard.text.includes('同一机器 · 本机实例身份')
      && localCard.text.includes('同一机器 · WIN-MAIN 树源')
      && contributionChecks.every((entry) => entry.ok)
      && instances.overflow <= 1);
    checks.push([viewport.name + ' 实例卡贡献与同机身份', instancesPass]);
    checks.push([viewport.name + ' 实例页无横向溢出', instances.overflow <= 1]);
    results.push({ viewport: viewport.name, instances: { ...instances, contributionChecks, screenshots: [await shot(`shot-${viewport.name}-instances.png`)] } });

    await clickView('approvals');
    await waitFor(() => evaluate(`Boolean(document.querySelector('#identity-members .member-card'))`), '授权页成员会话');
    await settle();
    const approvals = await evaluate(`(() => {
      const left = document.querySelector('#identity-instances');
      const right = document.querySelector('#identity-members');
      return {
        leftNames: Array.from(left.querySelectorAll('.identity-card-head .name')).map((node) => node.textContent.trim()),
        leftText: left.textContent,
        rightText: right.textContent,
        memberCount: right.querySelectorAll('.member-card').length,
        columns: getComputedStyle(document.querySelector('.identity-layout')).gridTemplateColumns,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    })()`);
    const approvalsPass = approvals.leftNames.includes('WIN-MAIN')
      && !approvals.leftNames.includes('Agent Link 管理主导')
      && !approvals.leftNames.includes('agent-link-p1-main')
      && approvals.memberCount === 1
      && approvals.rightText.includes('sessionId：3bf3241a-2e47-5a24-a422-6a6a3a6ec61d')
      && approvals.rightText.includes('wakeTarget：3bf3241a-2e47-5a24-a422-6a6a3a6ec61d')
      && approvals.rightText.includes('投递状态：未实测投递')
      && approvals.leftText.includes('旧实例别名已迁为成员会话并只读兼容')
      && approvals.overflow <= 1;
    checks.push([viewport.name + ' 授权页实例/成员分层与旧字段兼容', approvalsPass]);
    checks.push([viewport.name + ' 授权页无横向溢出', approvals.overflow <= 1]);
    const approvalShots = [await shot(`shot-${viewport.name}-approvals.png`)];
    if (viewport.width < 500) {
      await evaluate(`(() => { document.querySelector('#identity-members .member-card').scrollIntoView({ block: 'center' }); })()`);
      await settle();
      approvalShots.push(await shot(`shot-${viewport.name}-approvals-member.png`));
      await evaluate(`window.scrollTo(0, 0)`);
    }
    results.push({ viewport: viewport.name, approvals: { ...approvals, screenshots: approvalShots } });

    await clickView('project');
    await waitFor(() => evaluate(`Boolean(window.NativeProject && NativeProject.state.instance === '__all__' && !NativeProject.state.loading && !NativeProject.state.error && (document.querySelector('#native-tree .tree-table') || document.querySelector('#native-tree .tt-svg')))`), '聚合项目页');
    await evaluate(`(() => { const select = document.querySelector('#project-view-mode'); select.value = 'list'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await waitFor(() => evaluate(`Boolean(document.querySelector('#native-tree .tree-table'))`), '聚合项目列表');
    await evaluate(`(() => { const details = document.querySelector('#native-stats details'); if (details) details.open = true; })()`);
    await settle();
    const projectList = await evaluate(`(() => {
      const local = NativeProject.state.aggregate.instances.find((entry) => entry.name === 'local');
      const view = AgentLinkSource.treeSourceView(local && local.tree, '__all__');
      const aggregate = NativeProject.aggregateTree();
      const groups = aggregate.nodes.filter((node) => node.type === 'group' && node.role === 'instance').map((node) => ({ instance: node.instance, contributions: node.contributions, noPanel: node.noPanel }));
      return {
        instance: NativeProject.state.instance,
        sourceText: document.querySelector('#native-stats').textContent,
        sourceState: view,
        groups,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    })()`);
    const sourceVisible = projectList.sourceText.includes('TREE_HOME@git c1554a9 · 270 节点');
    const winMainGroup = projectList.groups.find((group) => group.instance === 'win-main');
    const buddyGroup = projectList.groups.find((group) => group.instance === 'workbuddy');
    const projectListPass = sourceVisible && projectList.sourceState.state === 'current'
      && winMainGroup?.contributions?.nodes === 73 && winMainGroup.contributions.projects === 3 && winMainGroup.noPanel === false
      && buddyGroup?.contributions?.nodes === 9 && buddyGroup.contributions.projects === 0 && buddyGroup.noPanel === false
      && projectList.overflow <= 1;
    checks.push([viewport.name + ' 项目页 Git 来源与贡献/NO_PANEL', projectListPass]);
    checks.push([viewport.name + ' 项目列表无横向溢出', projectList.overflow <= 1]);
    results.push({ viewport: viewport.name, projectList: { ...projectList, screenshots: [await shot(`shot-${viewport.name}-project-list.png`)] } });

    await evaluate(`(() => { const select = document.querySelector('#project-view-mode'); select.value = 'tech'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await waitFor(() => evaluate(`Boolean(document.querySelector('#native-tree .tt-svg'))`), '科技树');
    await settle();
    const projectTech = await evaluate(`(() => ({
      cards: Array.from(document.querySelectorAll('#native-tree [data-tree-id]')).filter((node) => node.matches('.tt-map-cluster, .tt-node')).map((node) => ({ id: node.dataset.treeId, text: node.textContent })),
      sourceText: document.querySelector('#native-stats').textContent,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    }))()`);
    const contributionTexts = ['贡献 73/3', '贡献 103/5', '贡献 30/1', '贡献 9/0'];
    const techContributions = contributionTexts.map((text) => ({ text, ok: projectTech.cards.some((card) => card.text.includes(text)) }));
    const projectTechPass = projectTech.sourceText.includes('TREE_HOME@git c1554a9 · 270 节点')
      && techContributions.every((entry) => entry.ok)
      && projectTech.overflow <= 1;
    checks.push([viewport.name + ' 科技树实例卡真实贡献', projectTechPass]);
    results.push({ viewport: viewport.name, projectTech: { ...projectList, cards: projectTech.cards, techContributions, screenshots: [await shot(`shot-${viewport.name}-project-tech.png`)] } });
  }

  const realNetworkErrors = networkErrors.filter((entry) => entry.errorText !== 'net::ERR_ABORTED');
  checks.push(['console 错误为零', consoleErrors.length === 0]);
  checks.push(['网络错误为零', realNetworkErrors.length === 0]);
  const failed = checks.filter(([, ok]) => !ok);
  report = {
    at: new Date().toISOString(),
    url: base,
    edge,
    viewports: results,
    checks: checks.map(([name, ok]) => ({ name, ok })),
    consoleErrors,
    networkErrors: realNetworkErrors,
    verdict: failed.length === 0 ? 'PASS' : 'FAIL',
    failed: failed.map(([name]) => name),
  };
  fs.writeFileSync(path.join(out, 'browser-regression.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ verdict: report.verdict, failed: report.failed, checks: checks.length, consoleErrors: consoleErrors.length, networkErrors: realNetworkErrors.length, out }, null, 2));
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
  if (!cleanup.ok || !profileRemoved) process.exitCode = 1;
}
