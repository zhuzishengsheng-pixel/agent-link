// G-TREE-05：owner 注册对齐 + retention 格式/只读审计。全部在临时 home，不碰真实树。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { removeTempDir } from './helpers/temp-dir.mjs';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const previousStale = process.env.AGENT_LINK_PEER_STALE_MS;
process.env.AGENT_LINK_PEER_STALE_MS = '1000';
const { addTaskEntry, updateTaskEntry, auditTreeFields, migrateOwnership } = await import('#core/tree-store.mjs');
const { buildTree } = await import('#core/tree.mjs');
if (previousStale === undefined) delete process.env.AGENT_LINK_PEER_STALE_MS;
else process.env.AGENT_LINK_PEER_STALE_MS = previousStale;

const NOW = Date.parse('2026-12-07T00:00:00.000Z');
const MIN_REGISTRY = '# 测试台账\n\n> 唯一事实来源。\n';

function sha(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function fixture(t, instances = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tree-owner-retention-'));
  const home = path.join(root, 'home');
  const treeHome = path.join(home, 'project-tree');
  const repo = path.join(root, 'repo');
  const registryMd = path.join(root, 'registry.md');
  fs.mkdirSync(treeHome, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(registryMd, MIN_REGISTRY);
  fs.writeFileSync(path.join(home, 'registry.json'), JSON.stringify({ instances }, null, 2) + '\n');
  const env = {
    AGENT_LINK_HOME: home,
    AGENT_LINK_TREE_HOME: treeHome,
    AGENT_LINK_REPO: repo,
    AGENT_LINK_REGISTRY_MD: registryMd,
  };
  const previous = {};
  for (const [key, value] of Object.entries(env)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    removeTempDir(root);
  });
  return { root, home, treeHome, repo, registryMd, registryFile: path.join(home, 'registry.json') };
}

function registered(at = new Date(NOW).toISOString(), source = 'mcp-register') {
  return { source, reportedAt: at };
}

function seedTree(treeHome, rows) {
  const entries = [
    { id: 'p:audit', parentId: 'root', type: 'project', title: '审计项目', status: null, at: new Date(NOW).toISOString(), artifacts: [], action: 'add', provenance: { source: 'test', who: 'tester', text: '' } },
    { id: 'p:audit/i:round', parentId: 'p:audit', type: 'iteration', title: '审计轮次', status: null, at: new Date(NOW).toISOString(), artifacts: [], action: 'add', provenance: { source: 'test', who: 'tester', text: '' } },
    ...rows.map((row, index) => ({
      id: `p:audit/i:round/e:${index}`, parentId: 'p:audit/i:round', type: 'task', title: `任务 ${index}`,
      status: 'pending', at: new Date(NOW).toISOString(), artifacts: [], action: 'add',
      provenance: { source: 'test', who: 'tester', text: '' }, ...row,
    })),
  ];
  fs.writeFileSync(path.join(treeHome, 'entries.jsonl'), entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  return entries;
}

test('owner 新写入只接受真实注册实例；declared/unknown 拒绝且零追加，stale 仍可用', async (t) => {
  const f = fixture(t, {
    'win-main': registered(),
    'stale-worker': registered('2000-01-01T00:00:00.000Z'),
    'declared-only': registered(new Date(NOW).toISOString(), 'declared'),
  });
  const added = await addTaskEntry({ project: 'owner 项目', title: '合法归属', createdBy: 'tester', owner: 'win-main' });
  assert.equal(added.ok, true, JSON.stringify(added.error));
  const entriesFile = path.join(f.treeHome, 'entries.jsonl');
  const before = fs.readFileSync(entriesFile, 'utf8');

  const unknown = await addTaskEntry({ project: 'owner 项目', title: '未知归属', createdBy: 'tester', owner: 'ghost' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'OWNER_NOT_REGISTERED');
  const declared = await updateTaskEntry({ task: added.task.id, owner: 'declared-only', who: 'tester' });
  assert.equal(declared.ok, false);
  assert.equal(declared.error.code, 'OWNER_NOT_REGISTERED');
  assert.equal(fs.readFileSync(entriesFile, 'utf8'), before, '被拒写不追加 entries');

  const stale = await updateTaskEntry({ task: added.task.id, owner: 'stale-worker', who: 'tester' });
  assert.equal(stale.ok, true, JSON.stringify(stale.error));
  assert.equal(stale.task.owner, 'stale-worker');
  const cleared = await updateTaskEntry({ task: added.task.id, owner: null, who: 'tester' });
  assert.equal(cleared.ok, true, JSON.stringify(cleared.error));
  assert.equal(cleared.task.owner, null);
});

test('retention 新写入校验 policy/expiresAt；非法日期拒绝且零追加', async (t) => {
  const f = fixture(t, {});
  const added = await addTaskEntry({ project: 'retention 项目', title: '合法任务', createdBy: 'tester' });
  assert.equal(added.ok, true, JSON.stringify(added.error));
  const entriesFile = path.join(f.treeHome, 'entries.jsonl');
  const before = fs.readFileSync(entriesFile, 'utf8');
  for (const retention of [
    { expiresAt: 'tomorrow' },
    { expiresAt: '2026-02-31' },
    { policy: 123 },
  ]) {
    const result = await updateTaskEntry({ task: added.task.id, retention, who: 'tester' });
    assert.equal(result.ok, false, JSON.stringify(retention));
    assert.equal(result.error.code, 'BAD_INPUT');
  }
  assert.equal(fs.readFileSync(entriesFile, 'utf8'), before);
  const ok = await updateTaskEntry({
    task: added.task.id,
    retention: { policy: 'keep-30d', expiresAt: '2027-01-01T00:00:00Z' },
    who: 'tester',
  });
  assert.equal(ok.ok, true, JSON.stringify(ok.error));
});

test('只读审计区分 registered/stale/unregistered/invalid 与 retention 各状态，不改历史', async (t) => {
  const f = fixture(t, {
    'win-main': registered(),
    'stale-worker': registered('2000-01-01T00:00:00.000Z'),
  });
  seedTree(f.treeHome, [
    { owner: 'win-main', retention: { expiresAt: '2027-01-01' } },
    { owner: 'stale-worker', retention: { expiresAt: '2026-01-01' } },
    { owner: 'ghost', retention: { policy: 'keep' } },
    { owner: 123, retention: { expiresAt: 'bad-date' } },
    { owner: null, retention: { policy: 123 } },
  ]);
  const entriesFile = path.join(f.treeHome, 'entries.jsonl');
  const before = sha(entriesFile);
  const audit = await auditTreeFields({ home: f.treeHome, registryMd: f.registryMd, now: NOW });
  assert.equal(audit.ok, true, JSON.stringify(audit.error));
  assert.equal(audit.clean, false);
  assert.equal(audit.summary.owners.registered, 2);
  assert.equal(audit.summary.owners.staleRegistered, 1);
  assert.equal(audit.summary.owners.unregistered, 1);
  assert.equal(audit.summary.owners.invalid, 1);
  assert.equal(audit.summary.retention.active, 1);
  assert.equal(audit.summary.retention.expired, 1);
  assert.equal(audit.summary.retention.noExpiry, 1);
  assert.equal(audit.summary.retention.invalid, 2);
  assert.equal(audit.findings, 5);
  assert.equal(audit.owners.find((row) => row.owner === 'stale-worker').status, 'registered');
  assert.equal(audit.owners.find((row) => row.owner === 'stale-worker').stale, true);
  assert.equal(sha(entriesFile), before, '审计不改写 entries');
  assert.equal(fs.existsSync(path.join(f.treeHome, 'tree.json')), false, '审计不物化 tree.json');
});

test('tree.mjs show --audit 输出机器可读结果；findings 时 exit 1，树数据文件不变', async (t) => {
  const f = fixture(t, { 'win-main': registered() });
  seedTree(f.treeHome, [{ owner: 'ghost', retention: { expiresAt: '2026-01-01' } }]);
  const built = await buildTree({ registryMd: f.registryMd, repo: f.repo, treeHomeDir: f.treeHome, entriesHome: f.treeHome, withGit: false });
  fs.writeFileSync(path.join(f.treeHome, 'tree.json'), JSON.stringify(built.tree, null, 2) + '\n');
  const entriesFile = path.join(f.treeHome, 'entries.jsonl');
  const treeFile = path.join(f.treeHome, 'tree.json');
  const before = { entries: sha(entriesFile), tree: sha(treeFile) };
  const otherTree = path.join(f.root, 'other-tree');
  const cli = spawnSync(process.execPath, [path.join(HERE, 'core', 'tree.mjs'), 'show', '--audit', '--json', '--no-git', '--registry', f.registryMd, '--home', f.treeHome], {
    env: { ...process.env, AGENT_LINK_HOME: f.home, AGENT_LINK_TREE_HOME: otherTree, AGENT_LINK_REPO: f.repo },
    encoding: 'utf8', windowsHide: true,
  });
  assert.equal(cli.status, 1, cli.stderr || cli.stdout);
  const audit = JSON.parse(cli.stdout);
  assert.equal(audit.kind, 'tree-owner-retention-audit');
  assert.equal(audit.summary.owners.unregistered, 1);
  assert.equal(audit.summary.retention.expired, 1);
  assert.equal(sha(entriesFile), before.entries);
  assert.equal(sha(treeFile), before.tree);
  assert.equal(fs.existsSync(path.join(f.treeHome, 'audit.jsonl')), true, '沿用 tree.show 的 append-only 审计链');
  assert.equal(fs.existsSync(path.join(otherTree, 'audit.jsonl')), false, '--home 与 env 不同时审计写在指定树');
});

test('审计期间源变化时 JSON/文本 CLI 都结构化失败，不抛 TypeError', async (t) => {
  const f = fixture(t, {});
  seedTree(f.treeHome, [{ owner: null }]);
  const preload = path.join(f.root, 'race.cjs');
  fs.writeFileSync(preload, `
const fs = require('node:fs');
const original = fs.statSync;
let entriesChecks = 0;
fs.statSync = function(file, ...args) {
  if (String(file).endsWith('entries.jsonl') && ++entriesChecks === 2) {
    fs.appendFileSync(file, JSON.stringify({id:'p:audit/i:round/e:late',parentId:'p:audit/i:round',type:'task',title:'迟到',status:'pending',at:'2026-12-07T00:00:00.000Z',artifacts:[],action:'add',provenance:{source:'test',who:'tester',text:''}})+'\\n');
  }
  return original.call(this, file, ...args);
};
`);
  for (const json of [true, false]) {
    const cli = spawnSync(process.execPath, [
      '--require', preload, path.join(HERE, 'core', 'tree.mjs'), 'show', '--audit',
      ...(json ? ['--json'] : []), '--no-git', '--registry', f.registryMd, '--home', f.treeHome,
    ], {
      env: { ...process.env, AGENT_LINK_HOME: f.home, AGENT_LINK_TREE_HOME: f.treeHome, AGENT_LINK_REPO: f.repo },
      encoding: 'utf8', windowsHide: true,
    });
    assert.equal(cli.status, 1, cli.stderr || cli.stdout);
    assert.doesNotMatch(cli.stderr, /TypeError/);
    if (json) assert.equal(JSON.parse(cli.stdout).error.code, 'AUDIT_SOURCE_CHANGED');
    else assert.match(cli.stderr, /AUDIT_SOURCE_CHANGED/);
  }
});

test('坏 entries 或 registry 不可用不误报 CLEAN', async (t) => {
  const f = fixture(t, {});
  seedTree(f.treeHome, [{ owner: null }]);
  fs.appendFileSync(path.join(f.treeHome, 'entries.jsonl'), '{broken\n');
  fs.unlinkSync(f.registryFile);
  const audit = await auditTreeFields({ home: f.treeHome, registryMd: f.registryMd, now: NOW });
  assert.equal(audit.ok, true, JSON.stringify(audit.error));
  assert.equal(audit.clean, false);
  assert.equal(audit.inputs.entries.badCount, 1);
  assert.deepEqual(audit.inputs.findings.map((row) => row.code), ['ENTRIES_CORRUPT', 'REGISTRY_UNAVAILABLE']);
  assert.equal(audit.findings, 2);
});

test('ownership migration 也拒绝 declared owner；已注册 stale owner 不因离线被拒', async (t) => {
  const f = fixture(t, {
    'stale-worker': registered('2000-01-01T00:00:00.000Z'),
    'declared-only': registered(new Date(NOW).toISOString(), 'declared'),
  });
  seedTree(f.treeHome, [{ owner: null }]);
  const entriesFile = path.join(f.treeHome, 'entries.jsonl');
  const before = fs.readFileSync(entriesFile, 'utf8');
  const bad = await migrateOwnership({
    updates: [{ id: 'p:audit/i:round/e:0', owner: 'declared-only', evidenceRef: 'evidence://bad' }],
    who: 'tester',
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.details[0].code, 'OWNER_NOT_REGISTERED');
  assert.equal(fs.readFileSync(entriesFile, 'utf8'), before);
  const ok = await migrateOwnership({
    updates: [{ id: 'p:audit/i:round/e:0', owner: 'stale-worker', evidenceRef: 'evidence://ok' }],
    who: 'tester',
  });
  assert.equal(ok.ok, true, JSON.stringify(ok.error));
});
