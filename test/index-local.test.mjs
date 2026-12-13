import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ALLOWED_ROOTS, CC_WORK, DAILY_HOME, MANUAL_HOME, REPO_ROOT, WSINDEX_SCRIPT,
  defaultExec, runManualIndex, scanArgs, templateConfig,
} from '#tree/index-local.mjs';

function tmpBase(t, prefix = 'agent-link-index-local-') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* 临时区已清 */ } });
  return base;
}

// 假索引器：只按 args 里的 --home/--run-id 落 latest + receipt，用来验包装层读回与保旧逻辑。
function fakeExec({ code = 0, killed = false, spawnError = null, publish = true, stdout = '', stderr = '' } = {}) {
  const calls = [];
  const exec = async (args) => {
    calls.push(args);
    const home = args[args.indexOf('--home') + 1];
    const runId = args[args.indexOf('--run-id') + 1];
    if (code === 0 && !killed && !spawnError && publish) {
      const dir = path.join(home, 'runs', runId);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'receipt.json'), JSON.stringify({
        run_id: runId, files: 42, bytes: 4242, duration_ms: 7, refs_rows: 3,
        dupe_groups: 0, warnings: ['w1'], incremental: false,
      }));
      fs.writeFileSync(path.join(home, 'latest'), JSON.stringify({ run_id: runId, finished_at: 'x', files: 42, bytes: 4242 }));
    }
    return { code, killed, spawnError, stdout, stderr };
  };
  exec.calls = calls;
  return exec;
}

function layout(t) {
  const base = tmpBase(t);
  const src = path.join(base, 'src');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'a.md'), '# a\n');
  const home = path.join(base, 'manual');
  const daily = path.join(base, 'daily');
  fs.mkdirSync(daily, { recursive: true });
  fs.writeFileSync(path.join(daily, 'index.sqlite'), 'daily-data');
  return { base, src, home, daily };
}

const opts = (l, extra = {}) => ({
  home: l.home,
  allowedRoots: [l.base],
  dailyHome: l.daily,
  neverScanned: [l.daily, l.home],
  ...extra,
});

test('固定路径口径：专用 home 与每日 home 分家，白名单就是那三个根', () => {
  assert.equal(MANUAL_HOME, path.join(CC_WORK, 'handover', 'wsindex-manual'));
  assert.equal(DAILY_HOME, path.join(CC_WORK, 'handover', 'wsindex'));
  assert.notEqual(MANUAL_HOME, DAILY_HOME);
  assert.deepEqual(ALLOWED_ROOTS, [REPO_ROOT, path.join(CC_WORK, 'reverse-20261101'), path.join(CC_WORK, 'handover')]);
  assert.equal(WSINDEX_SCRIPT, path.join(CC_WORK, 'tools', 'wsindex', 'wsindex.py'));
  for (const r of ALLOWED_ROOTS) assert.ok(fs.existsSync(r), `白名单根目录应在位：${r}`);
});

test('scanArgs 只生成 scan 命令，且不许借用 auto- 前缀', () => {
  const args = scanArgs({ home: '/h', config: '/h/config/roots.json', runId: 'manual-20261120-090000' });
  assert.equal(args[1], '--home');
  assert.equal(args[0], WSINDEX_SCRIPT);
  assert.ok(args.includes('scan'));
  for (const banned of ['daily', 'purge', 'quarantine', 'restore', 'repowiki-export']) {
    assert.ok(!args.includes(banned), `不许出现 ${banned}`);
  }
  assert.throws(() => scanArgs({ home: '/h', config: '/h/c.json', runId: 'auto-20261120-090000' }), /auto-/);
});

test('config 缺失时生成专用 config：三条排除齐全，然后按 scan 触发一次', async (t) => {
  const l = layout(t);
  const exec = fakeExec();
  const r = await runManualIndex(opts(l, { exec }));
  assert.equal(r.ok, true, JSON.stringify(r.error || r));
  assert.equal(r.configCreated, true);
  assert.equal(exec.calls.length, 1);
  const cfg = JSON.parse(fs.readFileSync(r.config, 'utf8'));
  const excluded = cfg.exclude_dirs.map((e) => path.resolve(e.path).toLowerCase());
  assert.ok(excluded.includes(l.daily.toLowerCase()), '每日数据整目录排除');
  assert.ok(excluded.includes(l.home.toLowerCase()), '手动 home 整目录排除');
  assert.deepEqual(cfg.roots.map((x) => x.path), [l.base]);
  assert.equal(r.latest.run_id, r.runId);
  assert.equal(r.receipt.files, 42);
  assert.equal(r.receipt.warning_count, 1);
  assert.equal(r.status.present, false, 'manual scan 不写 last_status.json');
  assert.equal(r.exitCode, 0);
  assert.equal(r.killed, false);
});

test('home 指向每日索引数据 ⇒ 直接拒绝，一次都不 spawn', async (t) => {
  const l = layout(t);
  const exec = fakeExec();
  const r = await runManualIndex(opts(l, { home: l.daily, config: path.join(l.daily, 'config', 'roots.json'), exec }));
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'HOME_IS_DAILY');
  assert.equal(exec.calls.length, 0);
});

test('root 出白名单 ⇒ ROOT_NOT_ALLOWED，不落 config、不 spawn', async (t) => {
  const l = layout(t);
  const outside = path.join(l.base, 'outside');
  fs.mkdirSync(path.join(outside, 'config'), { recursive: true });
  const cfgPath = path.join(outside, 'config', 'roots.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    workspace: l.base,
    roots: [{ label: 'X', path: outside }],
    exclude_dirs: [{ path: l.daily }, { path: l.home }],
  }));
  const exec = fakeExec();
  const r = await runManualIndex(opts(l, { config: cfgPath, allowedRoots: [l.src], exec }));
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'ROOT_NOT_ALLOWED');
  assert.equal(exec.calls.length, 0);
});

test('root 覆盖每日数据却没整目录排除 ⇒ LEAK_DAILY_DATA，不 spawn', async (t) => {
  const l = layout(t);
  fs.mkdirSync(path.dirname(l.home), { recursive: true });
  const cfgPath = path.join(l.base, 'cfg', 'roots.json');
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify({ workspace: l.base, roots: [{ label: 'L', path: l.base }], exclude_dirs: [] }));
  const exec = fakeExec();
  const r = await runManualIndex(opts(l, { config: cfgPath, exec }));
  assert.equal(r.ok, false);
  assert.ok(['LEAK_DAILY_DATA', 'LEAK_SELF_INDEX'].includes(r.error.code), r.error.code);
  assert.equal(exec.calls.length, 0);
});

test('坏 config ⇒ CONFIG_UNREADABLE；缺索引器 ⇒ SCRIPT_MISSING', async (t) => {
  const l = layout(t);
  const cfgPath = path.join(l.home, 'config', 'roots.json');
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, '{not json');
  const exec = fakeExec();
  const bad = await runManualIndex(opts(l, { config: cfgPath, exec }));
  assert.equal(bad.error.code, 'CONFIG_UNREADABLE');
  assert.equal(exec.calls.length, 0);

  const clean = await runManualIndex(opts(l, { script: path.join(l.base, 'nope.py'), exec: fakeExec() }));
  assert.equal(clean.error.code, 'SCRIPT_MISSING');
});

test('失败保留旧 latest：非零退出 / 指针没换 / 起进程失败 / 超时，四种都不许覆盖', async (t) => {
  const cases = [
    { name: 'scan 非零退出', exec: fakeExec({ code: 1, stderr: '[REFUSED] lock' }) },
    { name: '退出 0 但没换指针', exec: fakeExec({ publish: false }) },
    { name: '进程起不来', exec: fakeExec({ spawnError: 'ENOENT' }) },
    { name: '超时被杀', exec: fakeExec({ killed: true, code: null }) },
  ];
  for (const c of cases) {
    const l = layout(t);
    const first = await runManualIndex(opts(l, { exec: fakeExec() }));
    assert.equal(first.ok, true, c.name);
    const keep = fs.readFileSync(path.join(l.home, 'latest'));
    const r = await runManualIndex(opts(l, { exec: c.exec, runId: 'manual-second' }));
    assert.equal(r.ok, false, c.name);
    assert.equal(r.latestPreserved, true, c.name);
    assert.ok(Buffer.compare(keep, fs.readFileSync(path.join(l.home, 'latest'))) === 0, c.name);
    assert.equal(r.latest.run_id, first.runId, c.name);
  }
});

test('plan 模式：只判定不出命令之外的任何东西', async (t) => {
  const l = layout(t);
  const exec = fakeExec();
  const r = await runManualIndex(opts(l, { plan: true, exec }));
  assert.equal(r.ok, true);
  assert.equal(r.plan, true);
  assert.equal(exec.calls.length, 0);
  assert.equal(fs.existsSync(l.home), false, 'plan 不建 home、不写 config');
  assert.ok(r.command.includes('scan'));
});

test('真 Python：临时小根跑一次 scan，指针/回执落地且不留临时文件', async (t) => {
  const probe = await defaultExec(['-c', 'import sys;print(sys.version_info[0])'], { timeoutMs: 20000 });
  if (probe.code !== 0) {
    t.skip(`本机没有可用的 python（${probe.spawnError || probe.stderr.slice(0, 80)}）`);
    return;
  }
  assert.ok(fs.existsSync(WSINDEX_SCRIPT), '索引器不在位就没法谈集成');
  const l = layout(t);
  fs.writeFileSync(path.join(l.src, 'note.md'), `ref ${path.join(l.src, 'a.md')}\n`);

  const ok = await runManualIndex(opts(l, { runId: 'manual-real-1' }));
  assert.equal(ok.ok, true, JSON.stringify(ok.error || ok.stderr));
  assert.equal(ok.latest.run_id, 'manual-real-1');
  assert.equal(ok.receipt.files, 2, JSON.stringify(ok.receipt));
  assert.equal(ok.receipt.config_sha256?.length, 64, '回执要带上 config 指纹');
  assert.ok(!fs.readdirSync(l.home).some((n) => n.startsWith('latest.') && n.endsWith('.tmp')),
    `latest 临时文件必须被原子替换掉：${fs.readdirSync(l.home)}`);
  assert.ok(!fs.existsSync(path.join(l.home, '.lock')), 'scan 结束锁要还');
  assert.equal(fs.existsSync(path.join(l.daily, 'latest')), false, '每日 home 一个字节都不许多出来');

  // 第二次：外部持锁（模拟每日任务正在跑）⇒ 包装层如实失败，旧指针原样保留。
  fs.mkdirSync(l.home, { recursive: true });
  const lockBody = JSON.stringify({ pid: 4242, cmd: 'daily', ts: Date.now() / 1000 });
  fs.writeFileSync(path.join(l.home, '.lock'), lockBody);
  const before = fs.readFileSync(path.join(l.home, 'latest'));
  const busy = await runManualIndex(opts(l, { runId: 'manual-real-2' }));
  assert.equal(busy.ok, false);
  assert.equal(busy.error.code, 'SCAN_FAILED');
  assert.match(busy.stderr, /REFUSED/);
  assert.equal(busy.latestPreserved, true);
  assert.ok(before.equals(fs.readFileSync(path.join(l.home, 'latest'))));
  assert.equal(busy.latest.run_id, 'manual-real-1');
  assert.equal(fs.readFileSync(path.join(l.home, '.lock'), 'utf8'), lockBody, '被拒的一方不许动别人的锁');
});

test('templateConfig 默认口径：三根 + 排除每日数据与自身', () => {
  const cfg = templateConfig();
  assert.deepEqual(cfg.roots.map((r) => r.path), ALLOWED_ROOTS);
  const ex = cfg.exclude_dirs.map((e) => e.path);
  assert.deepEqual(ex, [DAILY_HOME, MANUAL_HOME]);
  assert.equal(cfg.hash.key_globs.length, 0, '手动索引默认不逐文件哈希');
});
