// TREE-SPEC G1：git-tool——Git 可执行文件的解析与 runGit 的「永远结构化返回，绝不抛」语义。
// 只读（--version / rev-parse / status），不 init、不 commit、不碰任何真实仓库。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveGit, runGit } from '#core/git-tool.mjs';

function makeTemp(t, prefix = 'git-tool-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 临时区已清 */ } });
  return root;
}

test('G1 三个候选源全落空 → GIT_NOT_FOUND（结构化失败，带 searched 清单）', async (t) => {
  const root = makeTemp(t);
  const bogus = path.join(root, 'no-such-git.exe');
  // 派生根（process.execPath 子树）没法挪，homedir 可以挪到临时区；若派生根里仍有 git，则诚实跳过。
  const saved = { up: process.env.USERPROFILE, home: process.env.HOME };
  process.env.USERPROFILE = root;
  process.env.HOME = root;
  t.after(() => {
    if (saved.up === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = saved.up;
    if (saved.home === undefined) delete process.env.HOME; else process.env.HOME = saved.home;
  });
  const r = resolveGit({ env: { PATH: '', AGENT_LINK_GIT: bogus, AGENT_LINK_GIT_PATHS: '' }, probe: false });
  if (r.available) {
    t.skip(`本机 node 目录子树派生根里就有 git（${r.executable}），构造不出空环境`);
    return;
  }
  assert.equal(r.code, 'GIT_NOT_FOUND');
  assert.equal(r.available, false);
  assert.ok(Array.isArray(r.searched) && r.searched.length > 0, 'searched 清单不能为空');
  assert.ok(r.searched.some((p) => path.resolve(p) === path.resolve(bogus)), '显式候选必须出现在 searched 里');
});

test('G2 配置文件不是合法 JSON / 版本不对 → GIT_CONFIG_INVALID，configPath 如实给出', async (t) => {
  const root = makeTemp(t);
  const bad = path.join(root, 'git-config-bad.json');
  fs.writeFileSync(bad, '{ not json !!!');
  let r = resolveGit({ env: { AGENT_LINK_GIT_CONFIG: bad }, probe: false });
  assert.equal(r.available, false);
  assert.equal(r.code, 'GIT_CONFIG_INVALID');
  assert.equal(r.configPath, bad);

  const badVersion = path.join(root, 'git-config-v9.json');
  fs.writeFileSync(badVersion, JSON.stringify({ version: 9, path: 'x' }));
  r = resolveGit({ env: { AGENT_LINK_GIT_CONFIG: badVersion }, probe: false });
  assert.equal(r.available, false);
  assert.equal(r.code, 'GIT_CONFIG_INVALID');
});

test('G3 合法配置（version:1 + path 指向真 git）→ 走配置命中，PATH 为空也能找到', async (t) => {
  const base = resolveGit({ env: process.env, probe: false });
  if (!base.available) {
    t.skip('本机解析不出 git，跳过配置命中用例');
    return;
  }
  const root = makeTemp(t);
  const cfg = path.join(root, 'git-config.json');
  fs.writeFileSync(cfg, `${JSON.stringify({ version: 1, path: base.executable }, null, 2)}\n`);
  const r = resolveGit({ env: { PATH: '', AGENT_LINK_GIT: '', AGENT_LINK_GIT_CONFIG: cfg, AGENT_LINK_GIT_PATHS: '' }, probe: true });
  assert.equal(r.available, true, JSON.stringify({ code: r.code, message: r.message }));
  assert.equal(r.executable, base.executable);
  assert.equal(r.source, cfg, '命中来源必须标注是配置文件');
  assert.ok(String(r.version || '').includes('git version'), `probe 版本异常：${r.version}`);
});

test('G4 runGit 指向不存在的 cwd → 结构化返回（code≠0），绝不抛', async (t) => {
  const root = makeTemp(t);
  const r = await runGit(['status'], { cwd: path.join(root, 'no-such-cwd'), timeoutMs: 5000 });
  assert.equal(typeof r.code, 'number');
  assert.notEqual(r.code, 0);
  assert.equal(typeof r.stdout, 'string');
  assert.ok((r.stderr || '').length > 0 || r.spawnError === true, '失败要有 stderr 或 spawnError 标记');
});

test("G5 runGit(['--version']) → code 0 且输出含版本号（走同一 spawn 通道）", async (t) => {
  const base = resolveGit({ env: process.env, probe: false });
  if (!base.available) {
    t.skip('本机解析不出 git，跳过');
    return;
  }
  const r = await runGit(['--version'], { env: { PATH: '', AGENT_LINK_GIT: base.executable }, timeoutMs: 10000 });
  assert.equal(r.code, 0, JSON.stringify({ stderr: r.stderr, gitResolution: r.gitResolution }));
  assert.ok(String(r.stdout).includes('git version'), r.stdout);
});
