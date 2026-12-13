// 补桥守护隔离实测：临时安装根 + 临时真源；不碰 live CN/INTL，不启停常驻守护。
// 覆盖：新版本先出现 catalog 后写 → 预置/登记；真源新增第二个安装根 → 热重解析并补桥；
//       mixed 无运行证据只审计 unknown 零写入；根槽资源被整目录替换后重新挂上并补桥；
//       check 仍卡在 await 时目录被整目录换掉 → 触发合并补跑、空窗零旧槽写、失效句柄显式恢复、重建只补一次。
//
// 隔离合同（每个用例一套，父进程与子进程共用，绝不回落到真实安装/真实 hub home/生产端口）：
//   · fixture 目录：本文件专属 FIX_ROOT 下 mkdtemp，用例结束自己删除；
//   · 父进程 env：AGENT_LINK_HOME / AGENT_LINK_REGISTRY_DIR / QODER_BACKUP_DIR / QODER_ENSURE_STATE_DIR / TEMP / TMP 逐项钉死，
//     父进程调 ensureBridgeState 时也显式传 {home}，不靠 env 回落；
//   · 子进程 env：同一组值再显式展开一遍（含 STATE），并固定 AUTORESTART=0、REVERSE_DIR 为绝对源码路径；
//   · 端口：一律 listen(0) 现取现放，不用固定端口段，不去连真实桥口；
//   · 收尾：先 fs.closeSync(fd) → 杀掉并等待自己起的子进程真退出 → 恢复父 env → 删自己 fixture 并断言已删净。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { removeTempDir } from './helpers/temp-dir.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REVERSE = path.join(REPO, '..', 'reverse-20261101');
function childNodeExecutable() {
  if (process.platform !== 'win32' || path.basename(process.execPath).toLowerCase() !== 'qoder.exe') return process.execPath;
  const found = (spawnSync('where.exe', ['node.exe'], { encoding: 'utf8' }).stdout || '')
    .split(/\r?\n/).map((line) => line.trim()).find((line) => line && fs.existsSync(line));
  if (!found) throw new Error('Qoder Node 缺少可独立运行的 node.exe，无法启动 bridge-watch 测试子进程');
  return found;
}
const CHILD_NODE = childNodeExecutable();
// 夹具与守护子进程的写面全锁在本任务临时根下：不落到系统临时目录，更不碰真实安装根。
// 用本缺陷自己的过程目录，不去复用 agent-link-bridge-mixed-20261118（那批证据要保持原样）。
// fixtures-r2 = 屏障版竞争用例的新批次；fixtures/watch 是上一批（固定延时版）的产物，留着不覆盖。
const FIX_ROOT = path.join(REPO, '..', 'tmp', 'agent-link-bridge-watch-final-20261118', 'fixtures-r2', 'watch');
fs.mkdirSync(FIX_ROOT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (p) => String(p || '').replace(/\\/g, '/');
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
function readAudit(file) {
  try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)); }
  catch { return []; }
}
async function waitFor(fn, timeoutMs, label) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`等待超时：${label}`);
    await sleep(150);
  }
}
/** 现取一个空闲端口：守护只会去 connect 这个号码，绝不占/碰真实桥口。 */
async function freePort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  return port;
}

/** 一个用例一份隔离环境：父 env 已钉死，dispose() 负责关 fd、收自己起的子进程、恢复父 env、删 fixture。 */
function fixture(name, extra = {}) {
  const dir = fs.mkdtempSync(path.join(FIX_ROOT, `${name}-`));
  // apply 屏障的信箱：只在本 fixture 目录里，父子都指这里；不用它的那三个用例也照样安全（没导入 preload 就当没这回事）。
  const gate = path.join(dir, 'apply-gate');
  const env = {
    AGENT_LINK_HOME: path.join(dir, 'home'),
    AGENT_LINK_REGISTRY_DIR: path.join(dir, 'instances.json'),
    QODER_BACKUP_DIR: path.join(dir, 'backups'),
    QODER_ENSURE_STATE_DIR: path.join(dir, 'state'),
    TEMP: dir,
    TMP: dir,
    APPLY_GATE_DIR: gate,
    APPLY_HOLD_MAX_MS: '25000',
    ...extra,
  };
  fs.mkdirSync(env.AGENT_LINK_HOME, { recursive: true });
  fs.mkdirSync(gate, { recursive: true });
  const saved = new Map(Object.entries(env).map(([k]) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  const kids = [];
  return {
    dir,
    gate,
    env,
    home: env.AGENT_LINK_HOME,
    registry: env.AGENT_LINK_REGISTRY_DIR,
    logDir: path.join(env.AGENT_LINK_HOME, 'log'),
    auditFile: path.join(env.AGENT_LINK_HOME, 'log', 'bridge-watch-audit.jsonl'),
    /** 父进程读也要显式带 home，别让它去读 ~/.agent-link 的真兼容账。 */
    opts: (extra = {}) => ({ home: env.AGENT_LINK_HOME, ...extra }),
    /** 真源只能指本用例 fixture 里的安装根。 */
    writeRegistry(instances) {
      fs.writeFileSync(env.AGENT_LINK_REGISTRY_DIR, JSON.stringify({ instances }, null, 2));
      const roots = Object.values(readJson(env.AGENT_LINK_REGISTRY_DIR).instances).map((i) => norm(i.installRoot));
      assert.ok(roots.length > 0 && roots.every((r) => r.startsWith(`${norm(dir)}/`)), '真源里只能有本用例 fixture 安装根');
    },
    track(child, fd) { kids.push({ child, fd }); return { child, fd }; },
    async dispose() {
      for (const { child, fd } of kids) {
        if (fd !== undefined && fd !== null) { try { fs.closeSync(fd); } catch { /* 已关 */ } }
        try { process.kill(child.pid); } catch { /* 已退 */ }
        const exited = new Promise((r) => {
          if (child.exitCode !== null || child.signalCode !== null) r(true);
          else child.once('exit', () => r(true));
        });
        const gone = await Promise.race([exited, sleep(8000).then(() => false)]);
        assert.equal(gone, true, `自己起的子进程 pid=${child.pid} 必须先真退出，否则删 fixture 会留残留`);
      }
      kids.length = 0;
      for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      if (removeTempDir(dir)) {
        assert.equal(fs.existsSync(dir), false, `fixture 必须被自己删净：${dir}`);
      }
    },
  };
}

/** 起守护：父子共用同一组隔离 env（子进程再显式展开一遍，含 STATE / AUTORESTART=0）。 */
function startDaemon(f) {
  fs.mkdirSync(f.logDir, { recursive: true });
  const logFile = path.join(f.logDir, 'bridge-watch.log');
  const fd = fs.openSync(logFile, 'a');
  const child = spawn(CHILD_NODE, [path.join(REPO, 'delivery', 'bridge-watch.mjs')], {
    cwd: REPO, detached: true, windowsHide: true, stdio: ['ignore', fd, fd],
    env: {
      ...process.env,
      ...f.env,
      AGENT_LINK_REVERSE_DIR: REVERSE,
      AGENT_LINK_BASES_ONLY: '1',
      AGENT_LINK_BRIDGE_AUTORESTART: '0',
    },
  });
  child.unref();
  f.track(child, fd);
  return { child, logFile };
}
function mkExt(slotRoot) { const p = path.join(slotRoot, 'resources', 'extensions'); fs.mkdirSync(p, { recursive: true }); return p; }
async function mkdirRetry(dir) {
  for (let attempt = 0; ; attempt++) {
    try { fs.mkdirSync(dir, { recursive: true }); return; }
    catch (err) {
      if (attempt >= 9 || !['EPERM', 'ENOTEMPTY', 'EBUSY'].includes(err.code)) throw err;
      await sleep(100);
    }
  }
}
function write(p, o) { fs.writeFileSync(p, JSON.stringify(o, null, 2)); }

/**
 * 竞争窗口的测试侧屏障（不进产品源码，不加产品专用 env 钩子）：
 * 在 apply 子进程自己的 process.exit 上设闸——走到这里说明 applyBridgeAt 的同步写盘（快照→拷插件→写 catalog→复验）已全部做完，
 * 于是 ready 文件 = "确实写完"，TCP 监听未放行 = "子进程还在，守护必然还卡在 await applyBridge"。
 * 三个踩过的坑都留在这里备查，别再踩：
 *  ① monkey-patch cp.spawn 去拦 'close' 无效——内置模块的命名导出改不动，守护拿到的还是原 spawn。
 *  ② server.listen(0) 之后立刻读 server.address().port 拿到 null——listen 是异步的，端口只在 'listening' 回调里有效，
 *    所以 ready 必须写在该回调内，才证明监听已就位；不要用 setTimeout 猜。
 *  ③ patched process.exit 若只是"返回"，调用方会继续往下掉：install.mjs 的 --apply 分支 exit(0) 之后还有 usage 兜底
 *    exit(1)（install.mjs:1072→1088），实测同一 pid 因此发出两条 ready（code 0 和 1）。
 *    现在闸幂等（只有第一次 exit 设闸）并用哨兵异常截断下坠，顶层只吞这个哨兵，其余错误显式报错退出。
 */
function applyGatePreload() {
  const p = path.join(FIX_ROOT, 'apply-gate-preload.mjs');
  const lines = [
    "import fs from 'node:fs';",
    "import net from 'node:net';",
    "import path from 'node:path';",
    "import process from 'node:process';",
    "const gate = process.env.APPLY_GATE_DIR || '';",
    "const maxHoldMs = Number(process.env.APPLY_HOLD_MAX_MS || 25000);",
    "const isApply = Boolean(gate) && process.argv.some((a) => String(a).includes('install.mjs')) && process.argv.includes('--apply');",
    "if (isApply) {",
    "  const realExit = process.exit.bind(process);",
    "  const SENTINEL = { applyGate: true };",
    "  let gated = false;",
    "  process.on('uncaughtException', (e) => {",
    "    if (e === SENTINEL) return; // 闸截断下坠用的哨兵，不是真错误",
    "    console.error('APPLY_GATE_FAIL 未预期异常 ' + ((e && (e.stack || e.message)) || e));",
    "    realExit(71);",
    "  });",
    "  process.exit = (code = 0) => {",
    "    // 走到这里，applyBridgeAt 的同步写盘（快照→拷插件→写 catalog→复验）已全部完成：这才是『写完』的确定点。",
    "    if (gated) throw SENTINEL; // 第二次及以后的 exit 不再发 ready，也不许掉到 usage 兜底",
    "    gated = true;",
    "    const bi = process.argv.indexOf('--base');",
    "    const token = Date.now() + '-' + process.pid;",
    "    const server = net.createServer();",
    "    let finished = false;",
    "    function finish() {",
    "      if (finished) return;",
    "      finished = true;",
    "      try { server.close(); } catch { /* 已关 */ }",
    "      realExit(code);",
    "    }",
    "    server.on('listening', () => {",
    "      const addr = server.address();",
    "      if (!addr || typeof addr.port !== 'number') {",
    "        console.error('APPLY_GATE_FAIL listening 后仍无端口 code=' + code);",
    "        realExit(70);",
    "        return;",
    "      }",
    "      fs.writeFileSync(path.join(gate, 'ready-' + token + '.json'), JSON.stringify({ token, pid: process.pid, port: addr.port, code, base: bi >= 0 ? process.argv[bi + 1] : null }) + '\\n');",
    "      // 兜底：父进程没来放行也不许留孤儿；到点按原 code 自己退出。等待靠监听句柄吊着事件循环，不忙等 CPU。",
    "      setTimeout(finish, maxHoldMs);",
    "    });",
    "    server.on('error', (e) => {",
    "      console.error('APPLY_GATE_FAIL 监听失败 ' + ((e && e.code) || '') + ' ' + ((e && e.message) || e) + ' code=' + code);",
    "      realExit(70); // 还没发出 ready，父进程手里没有这个子进程，直接按失败码退",
    "    });",
    "    server.on('connection', (sock) => { try { sock.end('released'); } catch { /* 忽略 */ } finish(); });",
    "    server.listen(0, '127.0.0.1');",
    "    throw SENTINEL; // 控制权交回事件循环：ready 是唯一出口，父进程放行才真退出",
    "  };",
    "}",
    "",
  ];
  fs.writeFileSync(p, lines.join('\n'));
  return pathToFileURL(p).href;
}


/** 读信箱里的 ready 记录，按 token（定宽毫秒-pid）时间序。 */
function gateReadys(gateDir) {
  try {
    return fs.readdirSync(gateDir).filter((n) => n.startsWith('ready-')).map((n) => readJson(path.join(gateDir, n)))
      .sort((a, b) => (a.token < b.token ? -1 : a.token > b.token ? 1 : 0));
  } catch { return []; }
}
/** 放行：连上子进程现取的随机端口即触发它按原 code 退出；连不通就返回 false（父进程侧断言据此判"屏障有没有被错过"）。 */
function gateRelease(rec) {
  return new Promise((resolve) => {
    const c = net.connect(rec.port, '127.0.0.1', () => { try { c.end(); } catch { /* 忽略 */ } setImmediate(() => { try { c.destroy(); } catch { /* 已关 */ } resolve(true); }); });
    c.on('error', () => resolve(false));
  });
}

test('守护：mixed 无运行证据只审计 unknown 零写入；根槽资源被整目录替换后重新挂上并补桥', { timeout: 180000 }, async () => {
  const installer = await import(pathToFileURL(path.join(REVERSE, 'install.mjs')).href);
  const f = fixture('mixed-noev');
  try {
    const mixed = path.join(f.dir, 'Mixed Install');
    const mRootExt = mkExt(mixed);
    const mRootCatalog = path.join(mRootExt, 'catalog.v1.json');
    write(mRootCatalog, { plugins: [] });
    const mOldExt = mkExt(path.join(mixed, '.qoder-versions', '0.5.12'));
    const mOldCatalog = path.join(mOldExt, 'catalog.v1.json');
    write(mOldCatalog, { plugins: [{ id: 'other.plugin', name: 'Other' }] });
    const rootBase = path.join(f.dir, 'Root Install');
    const rExt = mkExt(rootBase);
    const rCatalog = path.join(rExt, 'catalog.v1.json');
    write(rCatalog, { plugins: [] });
    f.writeRegistry({
      m: { kind: 'local-app', port: await freePort(), installRoot: mixed },
      r: { kind: 'local-app', port: await freePort(), installRoot: rootBase },
    });
    const { logFile } = startDaemon(f);
    await waitFor(() => {
      try { return fs.readFileSync(logFile, 'utf8').includes('进入事件监听'); } catch { return false; }
    }, 25000, '守护进入事件监听');

    // 根槽（唯一槽）启动即补好
    const firstApply = await waitFor(() => readAudit(f.auditFile).find((x) => x.action === 'apply' && norm(x.base) === norm(rootBase)), 30000, '根槽启动补桥');
    assert.equal(firstApply.version, null);
    assert.equal(firstApply.verdictAfter, 'ok');
    assert.equal(installer.ensureBridgeState(rootBase, f.opts()).slotKind, 'root');

    // mixed 无证据：只报槽位未证明，两个槽都不写，也不对旧槽伪报 ok
    const unproven = await waitFor(() => readAudit(f.auditFile).find((x) => x.action === 'slot_unproven' && norm(x.base) === norm(mixed)), 30000, 'mixed 无证据审计');
    assert.equal(unproven.decision, 'pending_evidence');
    assert.equal(unproven.status, 'mixed_evidence_required');
    assert.equal(unproven.mode, 'none');
    assert.match(String(unproven.reason || ''), /mixed_layout_needs_running_exe_evidence/);
    await sleep(1500);
    assert.equal(readAudit(f.auditFile).filter((x) => x.action === 'apply' && norm(x.base) === norm(mixed)).length, 0, 'mixed 无证据不得补桥');
    assert.equal(fs.existsSync(path.join(mRootExt, 'local.session-bridge')), false);
    assert.equal(fs.existsSync(path.join(mOldExt, 'local.session-bridge')), false);
    assert.deepEqual(readJson(mRootCatalog).plugins, [], '根 catalog 必须原样');
    assert.equal(readJson(mOldCatalog).plugins.length, 1, '旧槽 catalog 必须原样');

    // 更新器把根 resources 整目录换掉：新扩展根要重新挂上，桥要补回来
    removeTempDir(path.join(rootBase, 'resources'));
    await sleep(2500);
    await mkdirRetry(path.join(rootBase, 'resources', 'extensions'));
    write(rCatalog, { plugins: [] });
    const reApply = await waitFor(() => {
      const rows = readAudit(f.auditFile).filter((x) => x.action === 'apply' && norm(x.base) === norm(rootBase));
      return rows.length > 1 ? rows[rows.length - 1] : null;
    }, 60000, '根资源替换后重挂补桥');
    assert.equal(reApply.version, null);
    assert.equal(reApply.verdictAfter, 'ok', JSON.stringify(reApply));
    assert.ok(fs.existsSync(path.join(path.dirname(rCatalog), 'local.session-bridge', 'dist', 'node', 'main.cjs')));
    assert.equal(installer.ensureBridgeState(rootBase, f.opts()).verdict, 'ok');
  } finally {
    await f.dispose();
  }
});

test('守护：新版本先预置→catalog 后到自动登记；真源新增安装根热纳入', { timeout: 120000 }, async () => {
  const installer = await import(pathToFileURL(path.join(REVERSE, 'install.mjs')).href);
  const f = fixture('preseed-hot');
  try {
    const base1 = path.join(f.dir, 'Install One');
    const base2 = path.join(f.dir, 'Install Two');
    const v1 = path.join(base1, '.qoder-versions', 'v1');
    mkExt(v1); write(path.join(v1, 'resources', 'extensions', 'catalog.v1.json'), { plugins: [] });
    const flatExt = mkExt(base2); write(path.join(flatExt, 'catalog.custom.json'), { plugins: [] });
    f.writeRegistry({ one: { kind: 'local-app', port: await freePort(), installRoot: base1 } });
    const { logFile } = startDaemon(f);
    await waitFor(() => {
      try { return fs.readFileSync(logFile, 'utf8').includes('进入事件监听'); } catch { return false; }
    }, 25000, '守护进入事件监听');
    assert.equal(installer.ensureBridgeState(base1, f.opts()).verdict, 'ok', '启动时 base1 应已补好');

    // 新版本槽先出现、catalog 后写
    const v2 = path.join(base1, '.qoder-versions', 'v2');
    const ext2 = mkExt(v2);
    await waitFor(() => readAudit(f.auditFile).find((r) => r.action === 'preseed' && r.version === 'v2'), 20000, '预置 v2');
    assert.ok(fs.existsSync(path.join(ext2, 'local.session-bridge', 'dist', 'node', 'main.cjs')));
    write(path.join(ext2, 'catalog.v3.json'), { plugins: [] }); // 任意命名 catalog
    await waitFor(() => readAudit(f.auditFile).find((r) => r.action === 'apply' && r.version === 'v2' && r.ok === true), 25000, 'v2 自动登记');
    assert.equal(installer.ensureBridgeState(base1, f.opts()).version, 'v2');

    // 真源新增第二个安装根（flat + 任意 catalog 名）：不重启守护，热重解析并补桥
    f.writeRegistry({
      one: { kind: 'local-app', port: await freePort(), installRoot: base1 },
      two: { kind: 'local-app', port: await freePort(), installRoot: base2 },
    });
    await waitFor(() => readAudit(f.auditFile).find((r) => r.action === 'config_reloaded'), 20000, '真源热重解析');
    await waitFor(() => { try { return installer.ensureBridgeState(base2, f.opts()).verdict === 'ok'; } catch { return false; } }, 30000, 'base2 被补桥');
    assert.equal(installer.ensureBridgeState(base2, f.opts()).layout, 'flat');
    const slots2 = installer.ensureBridgeState(base2, f.opts()).catalogs.map((c) => c.file);
    assert.deepEqual(slots2, ['catalog.custom.json']);

    // 未知 schema：只审计 schema_unknown，零写入
    const base3 = path.join(f.dir, 'Unknown Layout');
    const ext3 = mkExt(base3);
    const badCatalog = path.join(ext3, 'catalog.v1.json');
    fs.writeFileSync(badCatalog, '{"not_a_catalog":true}');
    const badBefore = fs.readFileSync(badCatalog);
    f.writeRegistry({
      one: { kind: 'local-app', port: await freePort(), installRoot: base1 },
      two: { kind: 'local-app', port: await freePort(), installRoot: base2 },
      three: { kind: 'local-app', port: await freePort(), installRoot: base3 },
    });
    const unknownRow = await waitFor(() => readAudit(f.auditFile).find((r) => r.action === 'schema_unknown' && norm(r.base) === norm(base3)), 25000, '未知 schema 审计');
    assert.ok(unknownRow.unknown && unknownRow.unknown.length >= 1);
    assert.equal(Buffer.compare(badBefore, fs.readFileSync(badCatalog)), 0, '未知 schema 不得写盘');
    assert.equal(fs.existsSync(path.join(ext3, 'local.session-bridge')), false);
  } finally {
    await f.dispose();
  }
});

// 真进程证据版端到端：守护自己从 Get-CimInstance 扫到「根槽的 Qoder.exe 在跑」，
// 不是测试注入的参数。进程由独立 node 副本充当，只在临时安装根里活几秒，收尾必须自己退出。
test('守护端到端（真进程证据）：mixed 根槽按证据补桥→根 resources 整目录消失期零写→重建后自动补回根槽', { timeout: 300000 }, async () => {
  const installer = await import(pathToFileURL(path.join(REVERSE, 'install.mjs')).href);
  const sha12 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').slice(0, 12);
  const f = fixture('mixed-realexe');
  let app = null;
  try {
    const base = path.join(f.dir, 'Mixed Real');
    const rootExt = mkExt(base);
    const rootCatalog = path.join(rootExt, 'catalog.v1.json');
    write(rootCatalog, { plugins: [] });
    const oldExt = mkExt(path.join(base, '.qoder-versions', '0.5.12'));
    const oldCatalog = path.join(oldExt, 'catalog.v1.json');
    write(oldCatalog, { plugins: [{ id: 'other.plugin', name: 'Other' }] });

    // 把独立 node 复制成根槽的 Qoder.exe 常驻运行：进程名与路径都是真的，守护扫得到
    const rootExe = path.join(base, 'Qoder.exe');
    fs.copyFileSync(CHILD_NODE, rootExe);
    const keepAlive = path.join(f.dir, 'keepalive.js');
    fs.writeFileSync(keepAlive, 'setInterval(() => {}, 1000);\n');
    app = spawn(rootExe, [keepAlive], { detached: true, windowsHide: true, stdio: 'ignore' });
    app.unref();
    f.track(app, null); // 自己起的进程也进同一张收尾清单，先退出才许删 fixture

    f.writeRegistry({ m: { kind: 'local-app', port: await freePort(), installRoot: base, exe: rootExe } });
    const { logFile } = startDaemon(f);
    const applies = () => readAudit(f.auditFile).filter((x) => x.action === 'apply' && norm(x.base) === norm(base));
    await waitFor(() => {
      try { return fs.readFileSync(logFile, 'utf8').includes('进入事件监听'); } catch { return false; }
    }, 25000, '守护进入事件监听');

    // ① 基线：证据指向根槽 ⇒ 补桥目标是根槽，且复验到 selected_ready
    const a0 = await waitFor(() => (applies().length ? applies()[applies().length - 1] : null), 90000, '按真证据补根槽');
    assert.equal(a0.version, null, `证据在根槽，不该补到版本槽：${JSON.stringify(a0)}`);
    assert.equal(a0.status, 'running_exe_matched');
    assert.equal(a0.decisionAfter, 'selected_ready');
    assert.equal(a0.verdictAfter, 'ok', JSON.stringify(a0));
    assert.ok(fs.existsSync(path.join(rootExt, 'local.session-bridge', 'dist', 'node', 'main.cjs')));

    // ② 更新器把根 resources 整目录换掉：exe 还在根里但认不出槽 ⇒ 未证明，零写入
    const oldCatalogSha = sha12(oldCatalog);
    removeTempDir(path.join(base, 'resources'));
    const gapRow = await waitFor(
      () => readAudit(f.auditFile).find((x) => x.action === 'slot_unproven' && x.status === 'running_exe_not_resolved'),
      90000, '空窗期报「运行 exe 认不出槽」',
    );
    assert.equal(gapRow.decision, 'rejected_ambiguous');
    assert.equal(gapRow.mode, 'none');
    const nApplies = applies().length;
    await sleep(4000);
    assert.equal(applies().length, nApplies, '空窗期不得出现第二次补桥');
    assert.equal(sha12(oldCatalog), oldCatalogSha, '空窗期不许把桥塞给旧槽 catalog');
    assert.equal(fs.existsSync(path.join(oldExt, 'local.session-bridge')), false, '空窗期不许在旧槽新建插件目录');
    assert.equal(installer.ensureBridgeState(base, f.opts({ runningExes: [rootExe] })).authorization.decision, 'rejected_ambiguous');

    // ③ 解包完成：根扩展重建 ⇒ 守护自动把桥补回根槽，并停在稳定态
    await mkdirRetry(rootExt);
    write(rootCatalog, { plugins: [] });
    const a1 = await waitFor(() => (applies().length > nApplies ? applies()[applies().length - 1] : null), 90000, '根资源重建后补回根槽');
    assert.equal(a1.version, null);
    assert.equal(a1.statusAfter, 'running_exe_matched');
    assert.equal(a1.decisionAfter, 'selected_ready');
    assert.equal(a1.verdictAfter, 'ok', JSON.stringify(a1));
    const st = installer.ensureBridgeState(base, f.opts({ runningExes: [rootExe] }));
    assert.equal(st.slotKind, 'root');
    assert.equal(st.verdict, 'ok');
    assert.equal(st.authorization.decision, 'selected_ready');
    assert.equal(st.matched, st.expectedFiles);
    const stable = sha12(rootCatalog);
    await sleep(5000);
    assert.equal(sha12(rootCatalog), stable, '稳定后不再重复改写根 catalog');
    assert.equal(applies().length, nApplies + 1, `只该补该补的那一次：${applies().map((x) => `${x.version}|${x.verdictBefore}→${x.verdictAfter}`).join(' ')}`);
    assert.equal(sha12(oldCatalog), oldCatalogSha, '全程旧槽 catalog 未被改动');
  } finally {
    await f.dispose();
    assert.equal(app && app.exitCode !== null, true, '充当 App 的副本进程必须由本用例自己收掉');
  }
});

// 可控竞争回归：目录替换正好落在 check 的 await 里面。
// 窗口由测试侧 ready/release 屏障保证（apply 子进程写完之后停在 process.exit 里等放行），产品源码里不留任何测试钩子。
test('守护竞争回归（屏障版）：check 仍在 await 时 resources 被整目录换掉 ⇒ 触发合并不丢、空窗零旧槽写、失效句柄显式恢复、重建后一次补回根槽', { timeout: 300000 }, async () => {
  const installer = await import(pathToFileURL(path.join(REVERSE, 'install.mjs')).href);
  const sha12 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').slice(0, 12);
  const f = fixture('race-gate', { NODE_OPTIONS: `--import ${applyGatePreload()}` });
  let app = null;
  try {
    const base = path.join(f.dir, 'Race Mixed');
    const rootExt = mkExt(base);
    const rootCatalog = path.join(rootExt, 'catalog.v1.json');
    write(rootCatalog, { plugins: [] });
    const oldExt = mkExt(path.join(base, '.qoder-versions', '0.5.12'));
    const oldCatalog = path.join(oldExt, 'catalog.v1.json');
    write(oldCatalog, { plugins: [{ id: 'other.plugin', name: 'Other' }] });

    const rootExe = path.join(base, 'Qoder.exe');
    fs.copyFileSync(CHILD_NODE, rootExe);
    const keepAlive = path.join(f.dir, 'keepalive.js');
    fs.writeFileSync(keepAlive, 'setInterval(() => {}, 1000);\n');
    app = spawn(rootExe, [keepAlive], { detached: true, windowsHide: true, stdio: 'ignore' });
    app.unref();
    f.track(app, null);

    f.writeRegistry({ m: { kind: 'local-app', port: await freePort(), installRoot: base, exe: rootExe } });
    const { logFile } = startDaemon(f);
    const rows = () => readAudit(f.auditFile);
    const applies = () => rows().filter((x) => x.action === 'apply' && norm(x.base) === norm(base));
    const readyAfter = (token) => { const l = gateReadys(f.gate).filter((r) => r.token > token); return l.length ? l[l.length - 1] : null; };
    // 竞争用例失败时必须自带现场：ready 信箱、审计尾、守护日志尾都拼进断言消息，不然 fixture 一删就没证据了。
    const diag = (label) => {
      const gates = gateReadys(f.gate).map((r) => `${r.token}|pid=${r.pid}|port=${r.port}|base=${String(r.base || '').replace(/.*fixtures-r2\//, '')}|code=${r.code}`);
      const audit = rows().slice(-14).map((x) => `${String(x.at).slice(11, 23)} ${x.action}|trg=${x.trigger || '-'}|v=${x.version === null ? '(root)' : x.version}|kind=${x.slotKind || '-'}|st=${x.status || '-'}|${x.verdictBefore ? `${x.verdictBefore}→` : ''}${x.verdictAfter || x.reason || ''}`);
      let log = [];
      try { log = fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean).slice(-8).map((l) => l.replace(/.*fixtures-r2\//, '')); } catch { /* 还没日志 */ }
      return `\n[${label}]\n  gates(${gateReadys(f.gate).length}): ${gates.join('\n  gates: ') || '(none)'}\n  audit: ${audit.join('\n  audit: ') || '(none)'}\n  log: ${log.join('\n  log: ') || '(none)'}`;
    };

    // 启动那次 apply 同样被屏障拦住：先核对 ready 只可能来自本 fixture，再放行，守护才进得了事件监听
    const g0 = await waitFor(() => gateReadys(f.gate)[0] || null, 60000, '第一次 apply 的 ready 屏障');
    assert.equal(norm(g0.base), norm(base), 'ready 记录里的安装根只能是本 fixture');
    assert.equal(applies().length, 0, 'ready 已发而审计未落 ⇒ 子进程确实还卡在 await 里');
    assert.equal(await gateRelease(g0), true, '放行通道必须连得上');
    await waitFor(() => {
      try { return fs.readFileSync(logFile, 'utf8').includes('进入事件监听'); } catch { return false; }
    }, 25000, '守护进入事件监听');

    // 基线：启动补桥已完成，且只跑过一次 apply
    const a1 = await waitFor(() => applies()[0] || null, 60000, '启动补桥');
    assert.equal(a1.verdictAfter, 'ok', diag('baseline-a1'));
    assert.equal(applies().length, 1, diag('baseline-applies-count'));
    assert.equal(gateReadys(f.gate).length, 1, `基线阶段只允许一个 apply 子进程${diag('baseline-gates')}`);

    // ① 只删插件目录 ⇒ 触发第二次补桥，这次 apply 停在屏障里等放行
    removeTempDir(path.join(rootExt, 'local.session-bridge'));
    const g1 = await waitFor(() => readyAfter(g0.token), 120000, '第二次 apply 的 ready 屏障（= 写盘已全部完成）');
    assert.equal(norm(g1.base), norm(base));
    assert.equal(applies().length, 1, 'ready 代表快照/插件/catalog 都已同步写完，而审计还没落 ⇒ 守护此刻必然仍在 await applyBridge 里，这才算竞争窗口');

    // ② 竞争窗口内把根 resources 整目录换掉：checkBase 正在 await，事件必须被合并而不是丢弃
    const oldCatalogSha = sha12(oldCatalog);
    removeTempDir(path.join(base, 'resources'));
    await sleep(2000); // ≥3× 产品里的 600ms 防抖：让到期时间在 await 期内真走过去
    assert.equal(applies().length, 1, '放行前第二次 apply 的审计仍未落地 ⇒ 屏障没被测试进程负载错过');
    assert.equal(gateReadys(f.gate).length, 2, '空窗内不得再冒出别的 apply 子进程');
    assert.equal(await gateRelease(g1), true, '放行必须成功；连不上说明子进程已自行退出（屏障失效）');
    const a2 = await waitFor(() => applies()[1] || null, 60000, '放行后第二次补桥落审计');
    assert.equal(a2.version, null, JSON.stringify(a2));
    assert.equal(a2.slotKind, 'root', JSON.stringify(a2));

    // ③ 空窗结论要由"合并补跑"那一轮给出（trigger=dirty），不能等下一个事件来救
    const merged = await waitFor(() => rows().find((x) => x.action === 'slot_unproven' && x.trigger === 'dirty' && norm(x.base) === norm(base)) || null, 60000, 'busy 合并补跑给出空窗结论');
    assert.equal(merged.status, 'running_exe_not_resolved');
    assert.equal(merged.decision, 'rejected_ambiguous');

    // ④ 失效句柄要显式关闭并登记，不靠把 error 吞掉
    assert.ok(rows().some((x) => x.action === 'watch_stale' && norm(x.base) === norm(base)), '必须留下 watch_stale 审计：被换掉的目录句柄当场关掉并安排重挂');

    // ⑤ 空窗期零写：不补桥、不碰旧槽
    const nApplies = applies().length;
    await sleep(4000);
    assert.equal(applies().length, nApplies, '空窗期不得再补桥');
    assert.equal(gateReadys(f.gate).length, 2, '空窗期不得再起 apply 子进程');
    assert.equal(sha12(oldCatalog), oldCatalogSha, '空窗期旧槽 catalog 必须原样');
    assert.equal(fs.existsSync(path.join(oldExt, 'local.session-bridge')), false, '空窗期不许在旧槽新建插件目录');
    assert.equal(installer.ensureBridgeState(base, f.opts({ runningExes: [rootExe] })).authorization.decision, 'rejected_ambiguous');

    // ⑥ 重建：一次自动补回根槽，然后停在稳定态
    await mkdirRetry(rootExt);
    write(rootCatalog, { plugins: [] });
    const g2 = await waitFor(() => readyAfter(g1.token), 120000, '恢复那次 apply 的 ready 屏障');
    assert.equal(await gateRelease(g2), true, '放行恢复那次 apply');
    const a3 = await waitFor(() => (applies().length > nApplies ? applies()[applies().length - 1] : null), 60000, '重建后自动补回根槽');
    assert.equal(a3.version, null);
    assert.equal(a3.slotKind, 'root');
    assert.equal(a3.statusAfter, 'running_exe_matched');
    assert.equal(a3.decisionAfter, 'selected_ready');
    assert.equal(a3.verdictAfter, 'ok', JSON.stringify(a3));
    const st = installer.ensureBridgeState(base, f.opts({ runningExes: [rootExe] }));
    assert.equal(st.slotKind, 'root');
    assert.equal(st.verdict, 'ok');
    assert.equal(st.matched, st.expectedFiles);
    assert.equal(applies().length, nApplies + 1, `只该补该补的那一次：${applies().map((x) => `${x.version}|${x.verdictBefore}→${x.verdictAfter}|${x.trigger}`).join(' ')}`);
    assert.equal(gateReadys(f.gate).length, 3, '全程只允许那三次 apply 子进程');
    const stable = sha12(rootCatalog);
    await sleep(5000);
    assert.equal(sha12(rootCatalog), stable, '稳定后不再重复改写根 catalog');
    assert.equal(sha12(oldCatalog), oldCatalogSha, '全程旧槽 catalog 未被改动');
  } finally {
    // 用例半路失败也不给系统留被屏障卡住的 apply 子进程：把信箱里所有 ready 都放行，再收尾。
    for (const rec of gateReadys(f.gate)) { try { await gateRelease(rec); } catch { /* 已退 */ } }
    await f.dispose();
    try { fs.unlinkSync(path.join(FIX_ROOT, 'apply-gate-preload.mjs')); } catch { /* 本用例没建过 */ }
    assert.equal(app && app.exitCode !== null, true, '充当 App 的副本进程必须由本用例自己收掉');
  }
});
