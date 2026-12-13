import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  BASELINE_FILE_NAME, agentHomeDir, baselineConfigContent, baselineConfigPath, baselineFilePath,
  bootstrapBaseline, resolveBaselineRoots, resolveRuntimeDirs, validateBaselineConfig,
} from '#tree/index-baseline.mjs';
import { WSINDEX_SCRIPT, atOrUnder, defaultExec, keyOf } from '#tree/index-local.mjs';
import { loadAgentRoots } from '#tree/file-events.mjs';

function tmpBase(t, prefix = 'agent-link-index-baseline-') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* 临时区已清 */ } });
  return base;
}

function mkdir(...seg) {
  const p = path.join(...seg);
  fs.mkdirSync(p, { recursive: true });
  return p;
}

function touch(file, text = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

// 假索引器：只看 args 里的 --home/--run-id 落 latest + receipt，用来验包装层读回与保旧逻辑。
function fakeExec({ code = 0, killed = false, spawnError = null, publish = true, files = 42, stderr = '' } = {}) {
  const calls = [];
  const exec = async (args) => {
    calls.push(args);
    const home = args[args.indexOf('--home') + 1];
    const runId = args[args.indexOf('--run-id') + 1];
    if (code === 0 && !killed && !spawnError && publish) {
      const dir = mkdir(home, 'runs', runId);
      fs.writeFileSync(path.join(dir, 'receipt.json'), JSON.stringify({
        run_id: runId, files, bytes: files * 100, duration_ms: 9, incremental: false, warnings: ['w1'],
      }));
      fs.writeFileSync(path.join(home, 'latest'), JSON.stringify({ run_id: runId, files, bytes: files * 100 }));
    }
    return { code, killed, spawnError, stdout: '', stderr };
  };
  exec.calls = calls;
  return exec;
}

/**
 * 造一套自洽的假环境：P0 三根（材料根 repo-a、runtime 根 home-a、scratch 根 scratch-a），
 * home-a 底下就是要被收窄掉的 project-tree（TREE_HOME）与 mailbox。
 */
function fixture(t, { env = {}, indexDoc } = {}) {
  const base = tmpBase(t);
  const repoA = mkdir(base, 'p0', 'repo-a');
  touch(path.join(repoA, 'a.md'), '# a\n');
  const homeA = mkdir(base, 'p0', 'home-a');
  touch(path.join(homeA, 'registry.json'), '{"agents":{}}\n');
  const treeHome = mkdir(base, 'p0', 'home-a', 'project-tree');
  touch(path.join(treeHome, 'tree.json'), '{"nodes":[]}\n');
  const mailbox = mkdir(base, 'p0', 'home-a', 'mailbox');
  touch(path.join(mailbox, 'agent-a.jsonl'), '{"text":"正文不进索引"}\n');
  const scratchA = mkdir(base, 'p0', 'scratch-a');
  touch(path.join(scratchA, 'junk.tmp'), 'junk');

  const rootsConfig = path.join(base, 'agent-roots.json');
  fs.writeFileSync(rootsConfig, JSON.stringify({
    version: 1,
    roots: [
      { id: 'repo-a', policy: 'material', path: repoA },
      { id: 'home-a', policy: 'runtime', path: homeA },
      { id: 'scratch-a', policy: 'scratch', path: scratchA },
    ],
  }, null, 1));

  const doc = indexDoc === undefined ? {
    version: 1,
    runtime_dirs: {
      'tree-home': { reason: '任务树真源，自身在写', fallback_relative: 'project-tree' },
      mailbox: { reason: '信箱真源，可能含正文', fallback_relative: 'mailbox' },
    },
    baseline: {
      eligible: [{ root: 'repo-a' }, { root: 'home-a', exclude: ['tree-home', 'mailbox'] }],
      not_eligible: [{ root: 'scratch-a', reason: 'scratch，收尾会清理' }],
    },
  } : indexDoc;
  const indexConfig = path.join(base, 'index-roots.json');
  if (doc !== null) fs.writeFileSync(indexConfig, JSON.stringify(doc, null, 1));

  const home = path.join(base, 'home');
  const daily = mkdir(base, 'daily');
  touch(path.join(daily, 'index.sqlite'), 'daily-data');

  const resolvedEnv = {
    AGENT_LINK_HOME: homeA,
    AGENT_LINK_TREE_HOME: treeHome,
    ...env,
  };
  const opts = (extra = {}) => ({
    home,
    dailyHome: daily,
    rootsConfig,
    indexConfig,
    env: resolvedEnv,
    runId: 'baseline-t1',
    ...extra,
  });
  return { base, repoA, homeA, treeHome, mailbox, scratchA, home, daily, rootsConfig, indexConfig, env: resolvedEnv, opts };
}

const readBaseline = (home) => JSON.parse(fs.readFileSync(baselineFilePath(home), 'utf8'));
const excludedPaths = (cfg) => cfg.exclude_dirs.map((e) => keyOf(e.path));

test('首扫成功：baseline.json 落地，字段齐、roots 与实际扫描一致、不留临时件', async (t) => {
  const f = fixture(t);
  const exec = fakeExec();
  const r = await bootstrapBaseline(optsWithRun(f, { exec }));
  assert.equal(r.ok, true, JSON.stringify(r.error || r, null, 1));
  assert.equal(r.baselineWritten, true);
  assert.equal(exec.calls.length, 1);
  const args = exec.calls[0];
  assert.ok(args.includes('scan'), '只跑 scan');
  for (const banned of ['daily', 'purge', 'prune', 'quarantine', 'restore']) assert.ok(!args.includes(banned), `不许出现 ${banned}`);

  const b = readBaseline(f.home);
  assert.equal(b.v, 1);
  assert.equal(b.baselineId, `bl-1-${r.runId}`);
  assert.equal(b.epoch, 1);
  assert.equal(b.watermark.runId, r.runId);
  assert.equal(b.watermark.kind, 'run-id', '版本口径用 runId，不拿墙钟当版本');
  assert.ok(Date.parse(b.startedAt) && Date.parse(b.finishedAt), '墙钟只作时间记录');
  assert.deepEqual(b.roots.map((x) => x.id), ['repo-a', 'home-a']);
  assert.deepEqual(b.scannedRoots, b.roots.map((x) => x.path));
  assert.deepEqual(b.roots.find((x) => x.id === 'home-a').exclusions.map((e) => e.key).sort(), ['mailbox', 'tree-home']);
  assert.equal(b.receiptRef.files, 42);
  assert.equal(b.receiptRef.sha256?.length, 64, '回执要带指纹');
  assert.ok(fs.existsSync(b.receiptRef.path));
  assert.equal(b.latestRef.run_id, r.runId);
  assert.equal(b.configRef.created, true);
  assert.equal(b.sourceHash?.length, 64);
  assert.ok(b.sources.some((s) => s.role === 'index-baseline' && s.sha256?.length === 64));
  if (b.gitHead !== null) assert.match(b.gitHead, /^[0-9a-f]{40}$/);
  assert.match(b.note, /不是.*业务真源/, '基线自述：不是第二份真源');

  const leftovers = fs.readdirSync(f.home).filter((n) => n.endsWith('.tmp'));
  assert.deepEqual(leftovers, [], `不能有临时件残留：${leftovers}`);
  assert.ok(fs.existsSync(baselineConfigPath(f.home)));
});

function optsWithRun(f, extra = {}) {
  return f.opts({ runId: `baseline-${Math.random().toString(36).slice(2, 8)}`, ...extra });
}

test('只建一次：重复 bootstrap 回 ALREADY_BASELINED，旧 baseline 与 latest 一字节都不动', async (t) => {
  const f = fixture(t);
  const exec = fakeExec();
  const first = await bootstrapBaseline(optsWithRun(f, { exec }));
  assert.equal(first.ok, true, JSON.stringify(first.error || first));
  const baselineBytes = fs.readFileSync(baselineFilePath(f.home));
  const latestBytes = fs.readFileSync(path.join(f.home, 'latest'));
  assert.equal(exec.calls.length, 1);

  const again = await bootstrapBaseline(optsWithRun(f, { exec, runId: 'baseline-second' }));
  assert.equal(again.ok, false);
  assert.equal(again.code, 'ALREADY_BASELINED');
  assert.equal(again.existingBaseline.baselineId, first.record.baselineId);
  assert.deepEqual(again.existingBaseline.roots, ['repo-a', 'home-a']);
  assert.equal(exec.calls.length, 1, '重复触发一次都不许再扫');
  assert.ok(Buffer.compare(baselineBytes, fs.readFileSync(baselineFilePath(f.home))) === 0);
  assert.ok(Buffer.compare(latestBytes, fs.readFileSync(path.join(f.home, 'latest'))) === 0);
});

test('scan 失败：不写 baseline，旧 latest 原样保留（非零退出 / 没换指针 / 起不来 / 缺回执）', async (t) => {
  const cases = [
    { name: '非零退出', exec: fakeExec({ code: 1, stderr: '[REFUSED] lock' }) },
    { name: '退出 0 但没换指针', exec: fakeExec({ publish: false }) },
    { name: '进程起不来', exec: fakeExec({ spawnError: 'ENOENT' }) },
    { name: '超时被杀', exec: fakeExec({ killed: true, code: null }) },
  ];
  for (const c of cases) {
    const f = fixture(t);
    touch(path.join(f.home, 'latest'), '{"run_id":"old-keep-me"}\n');
    const keep = fs.readFileSync(path.join(f.home, 'latest'));
    const r = await bootstrapBaseline(optsWithRun(f, { exec: c.exec }));
    assert.equal(r.ok, false, c.name);
    assert.equal(r.stage, 'scan', c.name);
    assert.equal(r.baselineWritten, false, c.name);
    assert.equal(fs.existsSync(baselineFilePath(f.home)), false, `${c.name}：不许有 baseline`);
    assert.equal(r.latestPreserved, true, c.name);
    assert.ok(Buffer.compare(keep, fs.readFileSync(path.join(f.home, 'latest'))) === 0, c.name);
    const leftovers = fs.readdirSync(f.home).filter((n) => n.endsWith('.tmp'));
    assert.deepEqual(leftovers, [], `${c.name}：失败也要清掉自己的临时件`);
  }
});

test('根收窄：TREE_HOME 与 mailbox 既不在 roots 里，也必须整目录排除', async (t) => {
  const f = fixture(t);
  const res = resolveBaselineRoots({ rootsConfig: f.rootsConfig, indexConfig: f.indexConfig, env: f.env });
  assert.equal(res.ok, true, JSON.stringify(res.error || res));
  const homeRoot = res.roots.find((r) => r.id === 'home-a');
  assert.equal(homeRoot.policy, 'runtime');
  assert.deepEqual(homeRoot.exclusions.map((e) => keyOf(e.path)).sort(), [keyOf(f.mailbox), keyOf(f.treeHome)].sort());
  assert.equal(res.roots.find((r) => r.id === 'repo-a').exclusions.length, 0);
  assert.deepEqual(res.skipped.map((s) => s.id), ['scratch-a'], 'not_eligible 只登记原因，不进扫描');

  const cfg = baselineConfigContent({ home: f.home, resolved: res, dailyHome: f.daily });
  const ex = excludedPaths(cfg);
  assert.ok(ex.includes(keyOf(f.treeHome)), 'TREE_HOME 整目录排除');
  assert.ok(ex.includes(keyOf(f.mailbox)), '信箱整目录排除');
  assert.ok(ex.includes(keyOf(f.daily)) && ex.includes(keyOf(f.home)), '每日数据与自身照旧排除');
  assert.deepEqual(cfg.roots.map((r) => r.path), [f.repoA, f.homeA]);
  assert.ok(cfg.refs.exclude_prefixes.some((p) => keyOf(p) === keyOf(f.homeA)), 'runtime 根不做正文抽取');
  assert.equal(validateBaselineConfig({ cfg, resolved: res, home: f.home, dailyHome: f.daily }).length, 0);

  // 把排除项抹掉，校验必须挡下来（不能只靠配置写全）。
  const stripped = JSON.parse(JSON.stringify(cfg));
  stripped.exclude_dirs = stripped.exclude_dirs.filter((e) => !atOrUnder(e.path, f.homeA));
  const errs = validateBaselineConfig({ cfg: stripped, resolved: res, home: f.home, dailyHome: f.daily });
  assert.ok(errs.some((e) => e.code === 'RUNTIME_DIR_NOT_EXCLUDED'), JSON.stringify(errs));
});

test('根收窄跟着 env 走：TREE_HOME 搬到别的根内照样排除；指到根本体就拒绝', async (t) => {
  const f = fixture(t);
  // 挑一个"在两个根之外"的目录当搬迁目标。
  const elsewhere = mkdir(tmpBase(t), 'elsewhere-tree');
  const env = { ...f.env, AGENT_LINK_TREE_HOME: elsewhere };
  const res = resolveBaselineRoots({ rootsConfig: f.rootsConfig, indexConfig: f.indexConfig, env });
  assert.equal(res.ok, true);
  assert.deepEqual(res.roots.find((r) => r.id === 'home-a').exclusions.map((e) => e.key), ['mailbox'],
    '任务树搬走：home-a 只剩信箱要挡');
  assert.deepEqual(res.roots.find((r) => r.id === 'repo-a').exclusions, [], '搬到根外：谁都别排除');
  assert.equal(res.roots.some((r) => r.exclusions.some((e) => keyOf(e.path) === keyOf(elsewhere))), false,
    '搬到根外＝压根不在扫描范围内，不需要排除');

  const f2 = fixture(t);
  const env2 = { ...f2.env, AGENT_LINK_TREE_HOME: path.join(f2.repoA, 'work-tree') };
  const res2 = resolveBaselineRoots({ rootsConfig: f2.rootsConfig, indexConfig: f2.indexConfig, env: env2 });
  assert.ok(res2.roots.find((r) => r.id === 'repo-a').exclusions.some((e) => keyOf(e.path) === keyOf(path.join(f2.repoA, 'work-tree'))),
    '任务树搬到材料根里面，代码要强制把它从这个根的排除项里剔出去');

  const f3 = fixture(t);
  const env3 = { ...f3.env, AGENT_LINK_TREE_HOME: f3.homeA };
  const res3 = resolveBaselineRoots({ rootsConfig: f3.rootsConfig, indexConfig: f3.indexConfig, env: env3 });
  assert.equal(res3.ok, false);
  assert.equal(res3.code, 'BASELINE_ROOT_IS_RUNTIME');
});

test('配置越不了权：未声明的根、指到根外的排除、自相矛盾都挡在解析层', async (t) => {
  const cases = [
    { doc: { version: 1, baseline: { eligible: [{ root: 'ghost-root' }] } }, code: 'INDEX_ROOT_UNDECLARED' },
    { doc: { version: 1, baseline: { eligible: [{ root: 'repo-a' }], not_eligible: [{ root: 'ghost' }] } }, code: 'INDEX_ROOT_UNDECLARED' },
    { doc: { version: 1, baseline: { eligible: [{ root: 'repo-a' }, { root: 'repo-a' }] } }, code: 'INDEX_ROOT_DUPLICATE' },
    { doc: { version: 1, baseline: { eligible: [{ root: 'repo-a' }], not_eligible: [{ root: 'repo-a' }] } }, code: 'INDEX_ROOT_CONTRADICTION' },
    { doc: { version: 1, baseline: { eligible: [{ root: 'home-a', exclude: ['../outside'] }] } }, code: 'INDEX_ROOTS_INVALID' },
    { doc: { version: 1, baseline: { eligible: [{ root: 'home-a', nope: 1 }] } }, code: 'INDEX_ROOTS_INVALID' },
    { doc: { version: 2, baseline: { eligible: [{ root: 'repo-a' }] } }, code: 'INDEX_ROOTS_INVALID' },
    { doc: { version: 1, baseline: { eligible: [] } }, code: 'INDEX_ROOTS_INVALID' },
    { doc: null, code: 'INDEX_ROOTS_UNREADABLE' },
  ];
  for (const c of cases) {
    const f = fixture(t, { indexDoc: c.doc });
    const r = await bootstrapBaseline(optsWithRun(f, { exec: fakeExec() }));
    assert.equal(r.ok, false, JSON.stringify(c.doc));
    assert.equal(r.error.code, c.code, JSON.stringify(c.doc));
    assert.equal(fs.existsSync(baselineFilePath(f.home)), false);
  }
});

test('没有 runtime_dirs 声明也照样收窄：强制排除不依赖配置写全', async (t) => {
  const f = fixture(t, {
    indexDoc: { version: 1, baseline: { eligible: [{ root: 'repo-a' }, { root: 'home-a' }] } },
  });
  const res = resolveBaselineRoots({ rootsConfig: f.rootsConfig, indexConfig: f.indexConfig, env: f.env });
  assert.equal(res.ok, true);
  assert.deepEqual(res.roots.find((r) => r.id === 'home-a').exclusions.map((e) => e.key).sort(), ['mailbox', 'tree-home']);
  const exec = fakeExec();
  const r = await bootstrapBaseline(optsWithRun(f, { exec }));
  assert.equal(r.ok, true, JSON.stringify(r.error || r));
  const cfg = JSON.parse(fs.readFileSync(baselineConfigPath(f.home), 'utf8'));
  assert.ok(excludedPaths(cfg).includes(keyOf(f.treeHome)) && excludedPaths(cfg).includes(keyOf(f.mailbox)));
});

test('已有 config 与本次解析不一致 ⇒ BASELINE_CONFIG_DRIFT，不起进程、不写 baseline', async (t) => {
  const f = fixture(t);
  const cfgPath = baselineConfigPath(f.home);
  mkdir(path.dirname(cfgPath));
  fs.writeFileSync(cfgPath, JSON.stringify({ roots: [{ label: 'M_repo-a', path: f.repoA }], exclude_dirs: [] }, null, 1));
  const exec = fakeExec();
  const r = await bootstrapBaseline(optsWithRun(f, { exec }));
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'BASELINE_CONFIG_DRIFT');
  assert.equal(exec.calls.length, 0, '判定不过就不该起索引器');
  assert.equal(fs.existsSync(baselineFilePath(f.home)), false);
  assert.deepEqual(r.wantedRoots, [f.repoA, f.homeA]);

  fs.rmSync(cfgPath);
  const ok = await bootstrapBaseline(optsWithRun(f, { exec }));
  assert.equal(ok.ok, true, JSON.stringify(ok.error || ok));
  assert.equal(exec.calls.length, 1, '删掉漂移 config 后同一路径可复用');
});

test('plan 模式：不建 home、不写 config、不起进程', async (t) => {
  const f = fixture(t);
  const exec = fakeExec();
  const r = await bootstrapBaseline(optsWithRun(f, { exec, plan: true }));
  assert.equal(r.ok, true);
  assert.equal(r.wouldCreateConfig, true);
  assert.equal(exec.calls.length, 0);
  assert.equal(fs.existsSync(f.home), false, 'plan 一个字节都不许写');
  assert.ok(r.command.includes('scan'));
  assert.equal(r.roots.length, 2);
});

test('口径与权威实现一致：treeHome()/mailboxDir() 现算再对表', async (t) => {
  const { treeHome } = await import('#core/tree.mjs');
  const { mailboxDir } = await import('#delivery/mailbox.mjs');
  const dirs = resolveRuntimeDirs({ env: process.env });
  assert.equal(keyOf(dirs.find((d) => d.key === 'tree-home').path), keyOf(treeHome()));
  assert.equal(keyOf(dirs.find((d) => d.key === 'mailbox').path), keyOf(mailboxDir()));
  const saved = { ...process.env };
  try {
    process.env.AGENT_LINK_TREE_HOME = 'D:\\somewhere-else\\tree';
    delete process.env.AGENT_LINK_HOME;
    assert.equal(keyOf(resolveRuntimeDirs().find((d) => d.key === 'tree-home').path), keyOf(treeHome()));
    assert.equal(keyOf(agentHomeDir()), keyOf(path.join(os.homedir(), '.agent-link')));
  } finally {
    for (const k of ['AGENT_LINK_HOME', 'AGENT_LINK_TREE_HOME']) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('真实清单只读解析：agent-home 收窄到去掉 project-tree/mailbox，四个根进、四个根不进', async (t) => {
  const saved = { ...process.env };
  try {
    delete process.env.AGENT_LINK_HOME;
    delete process.env.AGENT_LINK_TREE_HOME;
    delete process.env.AGENT_LINK_AGENT_ROOTS;
    const res = resolveBaselineRoots({});
    assert.equal(res.ok, true, JSON.stringify(res.error || res));
    assert.deepEqual(res.roots.map((r) => r.id).sort(),
      ['agent-home', 'agent-link-repo', 'ccwork-handover', 'ccwork-reverse-20261101'].sort());
    assert.deepEqual(res.skipped.map((s) => s.id).sort(),
      ['ccwork-tmp', 'f-d-temp-archive-20261120', 'f-qoderwake', 'g-d-archive-20261120'].sort());
    const home = res.roots.find((r) => r.id === 'agent-home');
    assert.deepEqual(home.exclusions.map((e) => keyOf(e.path)).sort(),
      [keyOf(path.join(res.runtimeDirs.find((d) => d.key === 'tree-home').path)), keyOf(path.join(os.homedir(), '.agent-link', 'mailbox'))].sort());
    for (const r of res.roots) {
      for (const ex of r.exclusions) assert.ok(atOrUnder(ex.path, r.path), `${ex.path} 必须在 ${r.id} 之内`);
      assert.ok(!exclusionsTouch(r, res.runtimeDirs), 'roots 本身不许是任务树/信箱');
    }
    const p0 = loadAgentRoots({});
    assert.equal(p0.ok, true);
    const declared = p0.roots.map((r) => r.path);
    for (const r of res.roots) {
      assert.ok(declared.some((d) => keyOf(r.path) === keyOf(d) || atOrUnder(r.path, d)), `${r.path} 必须落在 P0 声明根之内`);
    }
    assert.equal(declared.length, 8, 'P1-A 不删 P0 已声明的根');
    assert.ok(!res.roots.some((r) => keyOf(r.path) === keyOf(path.join(os.homedir(), '.agent-link', 'project-tree'))));
  } finally {
    for (const k of ['AGENT_LINK_HOME', 'AGENT_LINK_TREE_HOME', 'AGENT_LINK_AGENT_ROOTS']) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

function exclusionsTouch(root, runtimeDirs) {
  return runtimeDirs.some((d) => atOrUnder(root.path, d.path));
}

test('真 Python：临时小根跑一次真 scan，baseline 指纹与回执对得上，第二次被拒', async (t) => {
  const probe = await defaultExec(['-c', 'import sys;print(sys.version_info[0])'], { timeoutMs: 20000 });
  if (probe.code !== 0) {
    t.skip(`本机没有可用的 python（${probe.spawnError || String(probe.stderr).slice(0, 80)}）`);
    return;
  }
  assert.ok(fs.existsSync(WSINDEX_SCRIPT), '索引器不在位就没法谈集成');
  const f = fixture(t);
  touch(path.join(f.repoA, 'note.md'), `see ${path.join(f.homeA, 'registry.json')}\n`);
  const r = await bootstrapBaseline(optsWithRun(f, {}));
  assert.equal(r.ok, true, JSON.stringify(r.error || r.stderr || r));
  assert.equal(r.scan.exitCode, 0);
  const b = readBaseline(f.home);
  // 该数出来的就三个：repo-a/a.md、repo-a/note.md、home-a/registry.json；任务树与信箱各一个文件都不许进来。
  assert.equal(b.receiptRef.files, 3, JSON.stringify(b.receiptRef));
  const real = crypto.createHash('sha256').update(fs.readFileSync(b.receiptRef.path)).digest('hex');
  assert.equal(b.receiptRef.sha256, real, 'baseline 里的回执指纹要能对回文件');
  assert.ok(b.latestRef.run_id === b.runId);
  assert.equal(fs.existsSync(path.join(f.daily, 'latest')), false, '每日 home 一个字节都不许多出来');
  assert.equal(fs.existsSync(path.join(f.home, '.lock')), false, '扫完锁要还');
  assert.deepEqual(fs.readdirSync(f.home).filter((n) => n.endsWith('.tmp')), [], '原子替换后不留临时件');

  const baselineText = fs.readFileSync(baselineFilePath(f.home), 'utf8');
  const again = await bootstrapBaseline(optsWithRun(f, {}));
  assert.equal(again.code, 'ALREADY_BASELINED');
  assert.equal(fs.readFileSync(baselineFilePath(f.home), 'utf8'), baselineText, '第二次连一个字节都不该动');
});

test('基线文件名字与 home 归属：都落在索引 home 里，不碰 P0 账本', async (t) => {
  const f = fixture(t);
  assert.equal(BASELINE_FILE_NAME, 'baseline.json');
  assert.equal(baselineFilePath(f.home), path.join(f.home, 'baseline.json'));
  assert.equal(baselineConfigPath(f.home), path.join(f.home, 'baseline', 'roots.json'));
  const r = await bootstrapBaseline(optsWithRun(f, { exec: fakeExec() }));
  assert.equal(r.ok, true, JSON.stringify(r.error || r));
  assert.equal(fs.existsSync(path.join(f.treeHome, 'baseline.json')), false, 'TREE_HOME 里不许长出基线产物');
  assert.equal(fs.readdirSync(f.mailbox).length, 1, '信箱目录维持原样');
  assert.equal(fs.readdirSync(f.scratchA).length, 1, 'not_eligible 的 scratch 根保持原样');
});
