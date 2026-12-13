// 会话目录（sessions.mjs）与两个 HTTP 入口的隔离自测。
// 全部在临时目录里造 fixture DB / registry / bridge-config：不读本机真实会话内容，也不写任何宿主 DB。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  appInstallFor, listSessionsFor, selectSession, setManagementSession,
  CREATE_BLOCKED, CREATE_BLOCKED_REASON,
} from '#identity/sessions.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.join(__dirname, '..', 'interface', 'client.mjs');
const PANEL = path.join(__dirname, '..', 'panel', 'server.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const T = (min) => 1767225600000 + min * 60000;   // 2026-01-01T00:00:00Z + min 分钟（固定值，断言可复算）

function withEnv(t, env) {
  const prev = {};
  for (const k of Object.keys(env)) {
    prev[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  t.after(() => {
    for (const k of Object.keys(env)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });
}

function makeQoderDb(file, rows) {
  const db = new DatabaseSync(file);
  db.exec(`create table chat_sessions (
    session_id text primary key, title text, session_kind text, cwd text,
    archived integer default 0, archived_at text, deleted_at text,
    updated_at integer, created_at integer)`);
  const ins = db.prepare('insert into chat_sessions (session_id,title,session_kind,cwd,archived,archived_at,deleted_at,updated_at,created_at) values (?,?,?,?,?,?,?,?,?)');
  for (const r of rows) {
    ins.run(r.id, r.title ?? null, r.kind ?? 'standard', r.cwd ?? 'D:\\demo', r.archived ? 1 : 0,
      r.archivedAt ?? null, r.deletedAt ?? null, r.updatedAt, r.updatedAt - 60000);
  }
  db.close();
}

function makeWbDb(file, rows) {
  const db = new DatabaseSync(file);
  db.exec(`create table sessions (
    id text primary key, title text, custom_title text, status text, cwd text,
    deleted_at text, updated_at integer, last_activity_at integer, unread integer, group_title text)`);
  const ins = db.prepare('insert into sessions (id,title,custom_title,status,cwd,deleted_at,updated_at,last_activity_at,unread,group_title) values (?,?,?,?,?,?,?,?,?,?)');
  for (const r of rows) {
    ins.run(r.id, r.title ?? null, r.customTitle ?? null, r.status ?? 'completed', r.cwd ?? 'D:\\wb', r.deletedAt ?? null,
      r.updatedAt, r.updatedAt, 0, r.groupTitle ?? null);
  }
  db.close();
}

function readJsonFile(p, fallback = null) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

// 一套隔离环境：临时 home + 两个 Qoder 库 + 一个 WorkBuddy 库 + 一个坏库 + bridge-config + registry。
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-sessions-'));
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 句柄未释放就下次清 */ } });
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const qcn = path.join(root, 'qoder-cn.sqlite');
  const qintl = path.join(root, 'qoder-intl.sqlite');
  const wb = path.join(root, 'workbuddy.db');
  const bad = path.join(root, 'not-a-db.sqlite');
  fs.writeFileSync(bad, 'this is definitely not a sqlite database\n');

  makeQoderDb(qcn, [
    { id: 'q-1', title: '会话一', updatedAt: T(50) },
    { id: 'q-2', title: '会话二', kind: 'automationExecution', updatedAt: T(40) },
    { id: 'q-3', title: '会话三', updatedAt: T(30) },
    { id: 'q-arch', title: '归档的', archived: true, updatedAt: T(90) },
    { id: 'q-del', title: '删掉的', deletedAt: '2026-01-02T00:00:00.000Z', updatedAt: T(80) },
  ]);
  makeQoderDb(qintl, [
    { id: 'i-1', title: '国际版一', updatedAt: T(55) },
    { id: 'i-2', title: '国际版二', updatedAt: T(45) },
  ]);
  makeWbDb(wb, [
    { id: 'w-1', title: 'wb 一', updatedAt: T(70) },
    { id: 'w-2', title: 'wb 删掉的', deletedAt: '2026-01-02T00:00:00.000Z', updatedAt: T(65) },
    { id: 'w-3', title: null, customTitle: '自定义标题', status: 'running', updatedAt: T(60) },
  ]);

  const bridge = path.join(root, 'bridge-config.json');
  fs.writeFileSync(bridge, JSON.stringify({
    version: 1,
    instances: {
      'win-sec': { kind: 'local-app', port: 47901, managementSession: 'q-3' },
      'win-main': { kind: 'local-app', port: 47902, managementSession: 'i-1' },
      workbuddy: { kind: 'room-only', port: null, managementSession: null },
    },
  }, null, 2));

  const registry = {
    instances: {
      'win-sec': { kind: 'qoder', displayName: 'WIN-SEC', appInstall: 'Qoder CN.exe' },
      'win-main': { kind: 'qoder', appInstall: 'Qoder.exe', managementSession: 'i-2' }, // registry 优先于 bridge-config 的 i-1
      workbuddy: { kind: 'workbuddy', appInstall: 'WorkBuddy.exe' },
      ghost: { kind: 'qoder', appInstall: 'NoSuchApp.exe' },                 // 不认识的安装
      'win-gone': { kind: 'qoder', appInstall: 'Qoder CN.exe' },             // 库文件不存在（实例级覆盖）
      'bad-db': { kind: 'qoder', appInstall: 'Qoder CN.exe' },               // 不是 sqlite
      nofb: { kind: 'qoder' },                                               // 无 appInstall：必须如实给 reason（没有名字兜底了）
    },
  };
  fs.writeFileSync(path.join(home, 'registry.json'), JSON.stringify(registry, null, 2));

  const env = {
    AGENT_LINK_HOME: home,
    AGENT_LINK_QODER_DBS: JSON.stringify({
      'Qoder CN.exe': qcn,
      'Qoder.exe': qintl,
      'win-gone': path.join(root, 'missing', 'main.sqlite'),
      'bad-db': bad,
    }),
    AGENT_LINK_WB_DB: wb,
    AGENT_LINK_BRIDGE_CONFIG: bridge,
  };
  withEnv(t, env);
  return {
    root, home, qcn, qintl, wb, bad, bridge, env,
    registryPath: path.join(home, 'registry.json'),
    statePath: path.join(home, 'client-state.json'),
  };
}

// ---------------------------------------------------------------- 模块级

test('appInstallFor：exe 名/别名/名字兜底都认；映射不出来如实给 reason', (t) => {
  const s = setup(t);

  const a = appInstallFor('win-sec', { appInstall: 'Qoder CN.exe' });
  assert.equal(a.kind, 'qoder');
  assert.equal(a.appInstall, 'Qoder CN.exe');
  assert.equal(a.dbPath, path.resolve(s.qcn));
  assert.equal(a.reason, null);

  // bridge-config 里写的是 qoder-cn/qoder，别名也认
  assert.equal(appInstallFor('win-sec', { appInstall: 'qoder-cn' }).appInstall, 'Qoder CN.exe');
  assert.equal(appInstallFor('win-main', { appInstall: 'qoder' }).appInstall, 'Qoder.exe');
  // 老条目没有 appInstall：不再按实例名兜底（名字不能决定安装路径），如实给 null + reason
  const noInstall = appInstallFor('win-sec', {});
  assert.equal(noInstall.appInstall, null, '没有 appInstall 就不猜');
  assert.ok(noInstall.reason && noInstall.reason.code, '必须给出不可测的原因');

  // 不认识的名字 / 不认识的 appInstall / 库文件不在 → 都有 reason，不猜
  const unknownName = appInstallFor('stranger', {});
  assert.equal(unknownName.appInstall, null);
  assert.equal(unknownName.reason.code, 'NO_APP_DB');
  assert.match(unknownName.reason.message, /兜底表/);

  const ghost = appInstallFor('ghost', { appInstall: 'NoSuchApp.exe' });
  assert.equal(ghost.reason.code, 'NO_APP_DB');
  assert.match(ghost.reason.message, /NoSuchApp\.exe/);

  const gone = appInstallFor('win-gone', { appInstall: 'Qoder CN.exe' });
  assert.equal(gone.reason.code, 'NO_APP_DB');
  assert.match(gone.reason.message, /不存在/);
  assert.match(gone.dbPath, /missing/);
});

test('listSessionsFor：排序/过滤归档/isManagement/selected；失败码齐且不抛', async (t) => {
  const s = setup(t);
  fs.writeFileSync(s.statePath, JSON.stringify({
    current: 'local', version: 1, tunnels: { linux: { pid: 42, state: 'up' } },
    sessions: { 'win-sec': { sessionId: 'q-2', sessionTitle: '会话二', at: '2026-01-03T00:00:00.000Z' } },
  }, null, 2));

  const r = await listSessionsFor('win-sec');
  assert.equal(r.ok, true, JSON.stringify(r.error || {}));
  assert.equal(r.instance, 'win-sec');
  assert.equal(r.kind, 'qoder');
  assert.equal(r.appInstall, 'Qoder CN.exe');
  assert.equal(r.dbPath, path.resolve(s.qcn));
  assert.equal(r.canCreate, false);
  assert.equal(r.createBlockedReason, CREATE_BLOCKED_REASON);
  assert.equal(r.managementSession, 'q-3', 'registry 没有就取 bridge-config');
  assert.equal(r.selected, 'q-2', 'selected 来自 client-state.json');

  // 默认过滤归档/删除；按 updatedAtMs 降序（归档里更新的那条不参与排序）
  assert.deepEqual(r.sessions.map((x) => x.id), ['q-1', 'q-2', 'q-3']);
  assert.deepEqual(r.sessions.map((x) => x.updatedAtMs), [T(50), T(40), T(30)]);
  assert.equal(r.sessions[0].updatedAt, new Date(T(50)).toISOString());
  assert.equal(r.sessions[0].kind, 'standard');
  assert.equal(r.sessions[1].kind, 'automationExecution');
  assert.deepEqual(r.sessions.filter((x) => x.isManagement).map((x) => x.id), ['q-3']);

  // includeArchived：归档的/deleted 都回来，仍按时间降序
  const all = await listSessionsFor('win-sec', { includeArchived: true });
  assert.deepEqual(all.sessions.map((x) => x.id), ['q-arch', 'q-del', 'q-1', 'q-2', 'q-3']);
  assert.equal(all.sessions[0].archived, true);
  assert.equal(all.sessions[1].archived, true);
  assert.equal(all.sessions[2].archived, false);

  // registry entry.managementSession 优先于 bridge-config
  const m = await listSessionsFor('win-main');
  assert.equal(m.ok, true);
  assert.equal(m.appInstall, 'Qoder.exe');
  assert.equal(m.managementSession, 'i-2');
  assert.deepEqual(m.sessions.filter((x) => x.isManagement).map((x) => x.id), ['i-2']);

  // WorkBuddy：deleted 过滤、custom_title 兜底、无 session_kind 就如实 null
  const w = await listSessionsFor('workbuddy');
  assert.equal(w.ok, true);
  assert.equal(w.kind, 'workbuddy');
  assert.deepEqual(w.sessions.map((x) => x.id), ['w-1', 'w-3']);
  assert.equal(w.sessions[1].title, '自定义标题');
  assert.equal(w.sessions[1].kind, null);
  assert.equal(w.sessions[1].status, 'running');
  assert.equal(w.managementSession, null);

  // 失败面：未知实例 / 空名 / 安装不认识 / 库缺失 / 坏库 —— 全部结构化，不抛
  const unknown = await listSessionsFor('nobody');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'UNKNOWN_INSTANCE');
  assert.ok(unknown.error.next);

  const empty = await listSessionsFor('');
  assert.equal(empty.ok, false);
  assert.equal(empty.error.code, 'BAD_INPUT');

  const ghost = await listSessionsFor('ghost');
  assert.equal(ghost.ok, false);
  assert.equal(ghost.error.code, 'NO_APP_DB');

  const gone = await listSessionsFor('win-gone');
  assert.equal(gone.ok, false);
  assert.equal(gone.error.code, 'NO_APP_DB');
  assert.match(gone.error.message, /不存在/);

  const nofb = await listSessionsFor('nofb');
  assert.equal(nofb.ok, false);
  assert.equal(nofb.error.code, 'NO_APP_DB');

  const bad = await listSessionsFor('bad-db');
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'DB_ERROR');
  assert.ok(bad.error.next);
});

test('AGENT_LINK_QODER_DBS 不是合法 JSON：如实 BAD_INPUT，不静默回退', async (t) => {
  const s = setup(t);
  withEnv(t, { AGENT_LINK_QODER_DBS: '{oops' });
  const r = await listSessionsFor('win-sec');
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'BAD_INPUT');
  assert.match(r.error.message, /AGENT_LINK_QODER_DBS/);
  // 恢复后同一个实例立刻可用（说明 env 是每次现读的）
  withEnv(t, { AGENT_LINK_QODER_DBS: s.env.AGENT_LINK_QODER_DBS });
  assert.equal((await listSessionsFor('win-sec')).ok, true);
});

test('selectSession：校验存在 → 写 client-state（保住其他字段）→ 写 registry；null 清除', async (t) => {
  const s = setup(t);
  fs.writeFileSync(s.statePath, JSON.stringify({
    current: 'local', version: 1, port: 8780, tunnels: { linux: { pid: 42, state: 'up' } },
  }, null, 2));

  const r = await selectSession({ instance: 'win-sec', sessionId: 'q-2' });
  assert.equal(r.ok, true, JSON.stringify(r.error || {}));
  assert.deepEqual({ instance: r.choice.instance, sessionId: r.choice.sessionId, sessionTitle: r.choice.sessionTitle },
    { instance: 'win-sec', sessionId: 'q-2', sessionTitle: '会话二' });

  const state = readJsonFile(s.statePath);
  assert.equal(state.sessions['win-sec'].sessionId, 'q-2');
  assert.equal(state.sessions['win-sec'].sessionTitle, '会话二');
  assert.equal(state.current, 'local', '其他字段必须保留');
  assert.equal(state.port, 8780);
  assert.equal(state.tunnels.linux.pid, 42);

  const reg = readJsonFile(s.registryPath);
  assert.equal(reg.instances['win-sec'].session, 'q-2');
  assert.equal(reg.instances['win-sec'].sessionTitle, '会话二');
  assert.equal(reg.instances['win-sec'].appInstall, 'Qoder CN.exe', 'registry 已有字段不许被冲掉');

  assert.equal((await listSessionsFor('win-sec')).selected, 'q-2', 'selected 读回一致');

  // 不存在的会话：拒绝，且状态不被改
  const missing = await selectSession({ instance: 'win-sec', sessionId: 'nope' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'SESSION_NOT_FOUND');
  assert.equal(readJsonFile(s.statePath).sessions['win-sec'].sessionId, 'q-2');

  // 未知实例：直接透传 listSessionsFor 的失败码
  const unknown = await selectSession({ instance: 'nobody', sessionId: null });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'UNKNOWN_INSTANCE');

  // null = 清除
  const cleared = await selectSession({ instance: 'win-sec', sessionId: null });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.choice.sessionId, null);
  const state2 = readJsonFile(s.statePath);
  assert.equal(Object.prototype.hasOwnProperty.call(state2.sessions, 'win-sec'), false);
  assert.equal(state2.current, 'local');
  const reg2 = readJsonFile(s.registryPath);
  assert.equal(reg2.instances['win-sec'].session, null);
  assert.equal(reg2.instances['win-sec'].sessionTitle, null);
  assert.equal((await listSessionsFor('win-sec')).selected, null);
});

test('setManagementSession：只写 registry（managementSession/Title），bridge-config 一字不动', async (t) => {
  const s = setup(t);
  const bridgeBefore = fs.readFileSync(s.bridge, 'utf8');

  const r = await setManagementSession({ instance: 'win-sec', sessionId: 'q-1' });
  assert.equal(r.ok, true, JSON.stringify(r.error || {}));
  assert.equal(r.managementSession, 'q-1');
  assert.equal(r.managementSessionTitle, '会话一');
  assert.match(r.note, /重启/);
  assert.match(r.note, /bridge-config/);

  const reg = readJsonFile(s.registryPath);
  assert.equal(reg.instances['win-sec'].managementSession, 'q-1');
  assert.equal(reg.instances['win-sec'].managementSessionTitle, '会话一');
  assert.equal(reg.instances['win-sec'].appInstall, 'Qoder CN.exe');
  assert.equal(fs.readFileSync(s.bridge, 'utf8'), bridgeBefore, '绝不改 bridge-config');

  const listed = await listSessionsFor('win-sec');
  assert.equal(listed.managementSession, 'q-1', 'registry 覆盖后立刻生效（读侧一致）');
  assert.deepEqual(listed.sessions.filter((x) => x.isManagement).map((x) => x.id), ['q-1']);

  const missing = await setManagementSession({ instance: 'win-sec', sessionId: 'nope' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'SESSION_NOT_FOUND');

  const noId = await setManagementSession({ instance: 'win-sec', sessionId: '' });
  assert.equal(noId.ok, false);
  assert.equal(noId.error.code, 'BAD_INPUT');
});

test('CREATE_BLOCKED：能力缺口如实登记，不伪造成功', () => {
  assert.equal(CREATE_BLOCKED.ok, false);
  assert.equal(CREATE_BLOCKED.error.code, 'BRIDGE_CAPABILITY');
  assert.match(CREATE_BLOCKED.error.message, /chat\.createSession/);
  assert.match(CREATE_BLOCKED.error.next, /桥 v2/);
  assert.match(CREATE_BLOCKED_REASON, /插件没有授权/);
});

// ---------------------------------------------------------------- HTTP（面板 + 客户端）

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}

async function waitJson(url, timeoutMs = 12000) {
  const started = Date.now();
  let lastErr = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
      lastErr = new Error(`HTTP ${r.status}`);
    } catch (e) { lastErr = e; }
    await sleep(150);
  }
  throw lastErr || new Error(`timeout ${url}`);
}

const post = (base, p, obj) => fetch(`${base}${p}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj),
}).then(async (x) => ({ status: x.status, json: await x.json() }));

test('面板 GET /api/sessions（panel.get 审计）+ 客户端代理/选择/管理/创建', { timeout: 120000 }, async (t) => {
  const s = setup(t);
  const panelPort = await freePort();
  const deadPort = await freePort();

  // 客户端配置：local 指向本测试面板；dead 指向一个没人听的口。registrySource 指向空清单，隔离真实 harness。
  const emptyInstances = path.join(s.root, 'empty-instances.json');
  fs.writeFileSync(emptyInstances, JSON.stringify({ version: 2, instances: {} }, null, 2));
  fs.writeFileSync(path.join(s.home, 'app-instances.json'), JSON.stringify({
    schema: 'agent-link-app-instances-v1',
    registrySource: emptyInstances,
    default: 'local',
    instances: {
      local: { label: '本机面板', transport: 'local', panel: { host: '127.0.0.1', port: panelPort }, hub: { port: 1 } },
      dead: { label: '挂掉的', transport: 'local', panel: { host: '127.0.0.1', port: deadPort }, hub: { port: 1 } },
    },
  }, null, 2));

  const panel = spawn(process.execPath, [PANEL], {
    env: { ...process.env, ...s.env, PANEL_PORT: String(panelPort) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => panel.kill());
  await waitJson(`http://127.0.0.1:${panelPort}/api/index`);
  const base = `http://127.0.0.1:${panelPort}`;

  // 1) 面板直读：活跃会话 + tier/verb 审计徽标
  const one = await fetch(`${base}/api/sessions?instance=win-sec`).then(async (x) => ({ status: x.status, json: await x.json() }));
  assert.equal(one.status, 200);
  assert.equal(one.json.ok, true, JSON.stringify(one.json.error || {}));
  assert.equal(one.json.verb, 'panel.get');
  assert.equal(one.json.tier, 0);
  assert.deepEqual(one.json.sessions.map((x) => x.id), ['q-1', 'q-2', 'q-3']);
  assert.equal(one.json.managementSession, 'q-3');
  // G-ARCH-02：观察来源只做标注，仍是 sessions/wb-db 适配器读库
  assert.equal(one.json.observe.mode, 'adapter');
  assert.equal(one.json.observe.surface, 'sessions/wb-db');

  // 2) includeArchived=1
  const withArch = await fetch(`${base}/api/sessions?instance=win-sec&includeArchived=1`).then((x) => x.json());
  assert.equal(withArch.sessions.length, 5);
  assert.equal(withArch.sessions[0].id, 'q-arch');

  // 3) 未知实例 404 / 缺参数 400
  const unknown = await fetch(`${base}/api/sessions?instance=nobody`);
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).error.code, 'UNKNOWN_INSTANCE');
  const noParam = await fetch(`${base}/api/sessions`);
  assert.equal(noParam.status, 400);

  // 4) 客户端：本机 registry peer 直接读库（via=local-db）
  const clientPort = await freePort();
  const client = spawn(process.execPath, [CLIENT], {
    env: { ...process.env, ...s.env, CLIENT_PORT: String(clientPort), AGENT_LINK_CLIENT_AUTOCONNECT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => client.kill());
  await waitJson(`http://127.0.0.1:${clientPort}/api/health`);
  const cbase = `http://127.0.0.1:${clientPort}`;

  const localDb = await fetch(`${cbase}/api/sessions?instance=win-sec`).then(async (x) => ({ status: x.status, json: await x.json() }));
  assert.equal(localDb.status, 200);
  assert.equal(localDb.json.ok, true);
  assert.equal(localDb.json.via, 'local-db');
  assert.equal(localDb.json.verb, 'link.sessions');
  assert.deepEqual(localDb.json.sessions.map((x) => x.id), ['q-1', 'q-2', 'q-3']);

  // 5) 诚实失败透传：库不可用不是 404
  const ghost = await fetch(`${cbase}/api/sessions?instance=ghost`);
  assert.equal(ghost.status, 200);
  assert.equal((await ghost.json()).error.code, 'NO_APP_DB');
  const nowhere = await fetch(`${cbase}/api/sessions?instance=nowhere`);
  assert.equal(nowhere.status, 404);
  assert.equal((await nowhere.json()).error.code, 'UNKNOWN_INSTANCE');
  const noInstance = await fetch(`${cbase}/api/sessions`);
  assert.equal(noInstance.status, 400);

  // 6) 代理到面板（via=panel）：local 面板上也没有同名实例 → 原样带回 UNKNOWN_INSTANCE
  const proxied = await fetch(`${cbase}/api/sessions?instance=local`).then(async (x) => ({ status: x.status, json: await x.json() }));
  assert.equal(proxied.json.via, 'panel');
  assert.equal(proxied.status, 404);
  assert.equal(proxied.json.error.code, 'UNKNOWN_INSTANCE');

  // 7) 代理不可达：如实 UNREACHABLE
  const dead = await fetch(`${cbase}/api/sessions?instance=dead`).then(async (x) => ({ status: x.status, json: await x.json() }));
  assert.equal(dead.status, 200);
  assert.equal(dead.json.ok, false);
  assert.equal(dead.json.via, 'panel');
  assert.equal(dead.json.error.code, 'UNREACHABLE');
  assert.ok(dead.json.error.next);

  // 8) 选会话：HTTP 200 + L1 审计 + 双写（state + registry）
  fs.writeFileSync(s.statePath, JSON.stringify({ current: 'local', version: 1, tunnels: { linux: { pid: 7 } } }, null, 2));
  const sel = await post(cbase, '/api/sessions/select', { instance: 'win-sec', sessionId: 'q-2' });
  assert.equal(sel.status, 200);
  assert.equal(sel.json.ok, true, JSON.stringify(sel.json.error || {}));
  assert.equal(sel.json.tier, 1);
  assert.equal(sel.json.verb, 'link.session_select');
  assert.ok(sel.json.auditRef && sel.json.auditRef.seq > 0, '选会话必须落审计链');
  assert.equal(sel.json.choice.sessionId, 'q-2');
  const st = readJsonFile(s.statePath);
  assert.equal(st.sessions['win-sec'].sessionId, 'q-2');
  assert.equal(st.current, 'local', '客户端 state 的其他字段保留');
  assert.equal(readJsonFile(s.registryPath).instances['win-sec'].session, 'q-2');

  // 9) 选不存在的会话 → SESSION_NOT_FOUND；远端配置实例 → 409 NOT_LOCAL；缺 instance → 400
  const badSel = await post(cbase, '/api/sessions/select', { instance: 'win-sec', sessionId: 'nope' });
  assert.equal(badSel.json.ok, false);
  assert.equal(badSel.json.error.code, 'SESSION_NOT_FOUND');
  const notLocal = await post(cbase, '/api/sessions/select', { instance: 'local', sessionId: 'x' });
  assert.equal(notLocal.status, 409);
  assert.equal(notLocal.json.error.code, 'NOT_LOCAL');
  const badReq = await post(cbase, '/api/sessions/select', {});
  assert.equal(badReq.status, 400);

  // 10) 登记管理会话：只写 registry，bridge-config 不动，note 说清要重启才生效
  const bridgeBefore = fs.readFileSync(s.bridge, 'utf8');
  const mgmt = await post(cbase, '/api/sessions/management', { instance: 'win-sec', sessionId: 'q-1' });
  assert.equal(mgmt.status, 200);
  assert.equal(mgmt.json.ok, true, JSON.stringify(mgmt.json.error || {}));
  assert.equal(mgmt.json.managementSession, 'q-1');
  assert.match(mgmt.json.note, /bridge-config/);
  assert.equal(readJsonFile(s.registryPath).instances['win-sec'].managementSession, 'q-1');
  assert.equal(fs.readFileSync(s.bridge, 'utf8'), bridgeBefore, '绝不真去改 bridge-config');
  assert.ok(mgmt.json.auditRef && mgmt.json.auditRef.seq > 0);

  // 11) 新建会话：一律 501，绝不伪造
  const create = await post(cbase, '/api/sessions/create', { instance: 'win-sec', title: '新会话' });
  assert.equal(create.status, 501);
  assert.equal(create.json.ok, false);
  assert.equal(create.json.error.code, 'BRIDGE_CAPABILITY');
  assert.match(create.json.error.next, /桥 v2/);
  const createNoBody = await post(cbase, '/api/sessions/create', {});
  assert.equal(createNoBody.status, 501);
});