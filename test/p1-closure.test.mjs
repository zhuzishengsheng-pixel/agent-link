import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LINK = path.join(REPO, 'link.mjs');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-p1-closure-'));
const HOME = path.join(ROOT, 'home');
const TREE_HOME = path.join(HOME, 'project-tree');
const MATERIAL = path.join(ROOT, 'material');
const BASELINE_HOME = path.join(ROOT, 'baseline-home');
const REGISTRY_MD = path.join(ROOT, 'registry.md');
const ROOTS_CONFIG = path.join(ROOT, 'agent-roots.json');
const INDEX_CONFIG = path.join(ROOT, 'index-roots.json');
const ENV_KEYS = [
  'AGENT_LINK_HOME', 'AGENT_LINK_TREE_HOME', 'AGENT_LINK_REPO', 'AGENT_LINK_REGISTRY_MD',
  'AGENT_LINK_AGENT_ROOTS', 'AGENT_LINK_INDEX_ROOTS', 'AGENT_LINK_BASELINE_HOME',
  'AGENT_LINK_INSTANCE_NAME', 'AGENT_LINK_SESSION_ID', 'AGENT_LINK_GIT',
  'AGENT_LINK_GIT_CONFIG', 'AGENT_LINK_GIT_PATHS', 'QODER_BIN', 'QODER_HOME',
];
const SAVED_ENV = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function writeJson(file, value) {
  return writeText(file, `${JSON.stringify(value, null, 2)}\n`);
}

function snapshotFiles(dir) {
  const out = {};
  const visit = (current, prefix = '') => {
    if (!fs.existsSync(current)) return;
    for (const item of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(current, item.name);
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) visit(abs, rel);
      else if (item.isFile()) {
        const bytes = fs.readFileSync(abs);
        out[rel] = { bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
      }
    }
  };
  visit(dir);
  return out;
}

fs.mkdirSync(MATERIAL, { recursive: true });
fs.mkdirSync(HOME, { recursive: true });
writeJson(ROOTS_CONFIG, {
  version: 1,
  roots: [
    { id: 'material', policy: 'material', path: MATERIAL },
    { id: 'runtime', policy: 'runtime', path: HOME },
  ],
});
writeJson(INDEX_CONFIG, {
  version: 1,
  runtime_dirs: {
    'tree-home': { reason: '任务树真源，自身在写', fallback_relative: 'project-tree' },
    mailbox: { reason: '信箱真源，可能含正文', fallback_relative: 'mailbox' },
  },
  baseline: { eligible: [{ root: 'material' }], not_eligible: [] },
});
writeText(REGISTRY_MD, '# P1 测试台账\n\n> 唯一事实来源。\n');
process.env.AGENT_LINK_HOME = HOME;
process.env.AGENT_LINK_TREE_HOME = TREE_HOME;
process.env.AGENT_LINK_REPO = path.join(ROOT, 'repo');
process.env.AGENT_LINK_REGISTRY_MD = REGISTRY_MD;
process.env.AGENT_LINK_AGENT_ROOTS = ROOTS_CONFIG;
process.env.AGENT_LINK_INDEX_ROOTS = INDEX_CONFIG;
process.env.AGENT_LINK_BASELINE_HOME = BASELINE_HOME;
delete process.env.AGENT_LINK_INSTANCE_NAME;
delete process.env.AGENT_LINK_SESSION_ID;

const { createSession, TOOLS } = await import('#protocol/mcp-core.mjs');
const { beginBatch, recordFileEvent, endBatch, readEvents, batchesPath, eventsPath } = await import('#tree/file-events.mjs');
const { readOnlySelfCheck } = await import('#identity/self-check.mjs');
const { buildTree, loadTree, writeTree, entriesPath } = await import('#core/tree.mjs');
const { addTaskEntry } = await import('#core/tree-store.mjs');
const { declareAgent, resolveRegisteredActor, registerAgent } = await import('#core/registry.mjs');
const { bootstrapBaseline } = await import('#tree/index-baseline.mjs');
const { resolveGit, runGit } = await import('#core/git-tool.mjs');
const { createProject, addTask, updateTask, gitStatus } = await import('#tree/projects.mjs');
const { validateSchema } = await import('#core/runtime-schema.mjs');

// Windows 临时目录清理：rmSync 自带对 EPERM/ENOTEMPTY/EBUSY 等的有界重试（线性退避）。
// 重试耗尽仍删不掉时如实保留临时目录并记录告警，不抛错掩盖测试结果；其他错误照抛。
function removeTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'ENOTEMPTY' || err.code === 'EBUSY')) {
      console.warn(`[teardown] keeping temp dir, cleanup failed after bounded retries: ${dir} (${err.code})`);
      return;
    }
    throw err;
  }
}

test.after(() => {
  for (const key of ENV_KEYS) {
    if (SAVED_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = SAVED_ENV[key];
  }
  removeTempDir(ROOT);
});

async function call(session, name, args = {}) {
  const envelope = await session.callTool(name, args);
  return { envelope, payload: JSON.parse(envelope.content[0].text) };
}

function cli(args, extraEnv = {}) {
  const result = spawnSync(process.execPath, [LINK, ...args], {
    cwd: REPO,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  });
  let payload = null;
  try { payload = JSON.parse(result.stdout); } catch { /* 断言会带出 stdout */ }
  return { ...result, payload };
}

async function startIsolatedPanel(t, home, treeHomeDir) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const proc = spawn(process.execPath, [path.join(REPO, 'panel', 'server.mjs')], {
    cwd: REPO,
    env: {
      ...process.env,
      AGENT_LINK_HOME: home,
      AGENT_LINK_TREE_HOME: treeHomeDir,
      AGENT_LINK_REGISTRY_MD: REGISTRY_MD,
      AGENT_LINK_REPO: path.join(ROOT, 'repo'),
      PANEL_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  proc.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const timer = setTimeout(() => proc.kill(), 8000);
  t.after(() => {
    clearTimeout(timer);
    if (proc.exitCode === null) proc.kill();
  });
  await new Promise((resolve, reject) => {
    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      if (stdout.includes('[panel]')) { clearTimeout(timer); resolve(); }
    });
    proc.once('error', (error) => { clearTimeout(timer); reject(error); });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`隔离面板提前退出 ${code}: ${stderr.slice(-500)}`));
    });
  });
  return { base: `http://127.0.0.1:${port}`, proc };
}

function auditRows(home) {
  const file = path.join(home, 'audit.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
}

function baselineFixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-p1-baseline-'));
  t.after(() => removeTempDir(base));
  const material = path.join(base, 'material');
  const treeHome = path.join(base, 'tree-home');
  const home = path.join(base, 'baseline-home');
  const rootsConfig = path.join(base, 'agent-roots.json');
  const indexConfig = path.join(base, 'index-roots.json');
  writeText(path.join(material, 'a.md'), '# a\n');
  writeJson(rootsConfig, { version: 1, roots: [{ id: 'material', policy: 'material', path: material }] });
  writeJson(indexConfig, {
    version: 1,
    runtime_dirs: {
      'tree-home': { reason: '任务树真源，自身在写', fallback_relative: 'project-tree' },
      mailbox: { reason: '信箱真源，可能含正文', fallback_relative: 'mailbox' },
    },
    baseline: { eligible: [{ root: 'material' }], not_eligible: [] },
  });
  return {
    base, material, treeHome, home, rootsConfig, indexConfig,
    env: { ...process.env, AGENT_LINK_HOME: base, AGENT_LINK_TREE_HOME: treeHome },
  };
}

function fakeScan({ onRun = null } = {}) {
  const calls = [];
  const exec = async (args) => {
    calls.push(args);
    const home = args[args.indexOf('--home') + 1];
    const runId = args[args.indexOf('--run-id') + 1];
    if (onRun) await onRun({ home, runId, args });
    const dir = path.join(home, 'runs', runId);
    fs.mkdirSync(dir, { recursive: true });
    writeJson(path.join(dir, 'receipt.json'), {
      run_id: runId, files: 1, bytes: 4, duration_ms: 1, incremental: false,
      warnings: [], warning_count: 0, missing_roots: [],
    });
    writeJson(path.join(home, 'latest'), { run_id: runId, files: 1, bytes: 4 });
    return { code: 0, killed: false, spawnError: null, stdout: '', stderr: '' };
  };
  exec.calls = calls;
  return exec;
}

test('六个 MCP 新入口存在且 strict schema 先于身份/闸门', async () => {
  const names = ['link_file_begin', 'link_file_record', 'link_file_end', 'link_file_query', 'link_self_check', 'link_baseline_run'];
  for (const name of names) {
    const tool = TOOLS.find((item) => item.name === name);
    assert.ok(tool, `${name} 必须在 tools/list`);
    assert.equal(tool.inputSchema.additionalProperties, false, `${name} 必须拒绝未知字段`);
  }
  const beginSchema = TOOLS.find((item) => item.name === 'link_file_begin').inputSchema;
  assert.equal(Object.hasOwn(beginSchema.properties, 'batchId'), false, 'batchId 由系统生成');

  const session = createSession({});
  const invalidCases = [
    ['link_file_begin', { roots: ['material'], batchId: 'caller-batch' }],
    ['link_file_record', { batchId: 'b', action: 'bogus', path: '/x' }],
    ['link_file_record', { batchId: 'b', action: 'add', path: '/x', bytes: -1 }],
    ['link_file_record', { batchId: 'b', action: 'add', path: '/x', sha256: 'not-a-hash' }],
    ['link_file_query', { afterSeq: -1 }],
    ['link_file_query', { limit: 10001 }],
    ['link_self_check', { unexpected: true }],
    ['link_baseline_run', { confirm: false }],
    ['link_baseline_run', { confirm: true, unexpected: true }],
  ];
  for (const [name, args] of invalidCases) {
    const { envelope, payload } = await call(session, name, args);
    assert.equal(envelope.isError, true, `${name} 应被 schema 拒绝`);
    assert.equal(payload.error.code, 'BAD_INPUT', `${name}: ${JSON.stringify(payload)}`);
  }
  const anonymousBaseline = await call(session, 'link_baseline_run', { confirm: true });
  assert.equal(anonymousBaseline.payload.error.code, 'IDENTITY_REQUIRED');
  assert.equal(fs.existsSync(path.join(BASELINE_HOME, 'baseline.json')), false, '匿名调用不得触发基线');
  assert.equal(fs.existsSync(path.join(TREE_HOME, 'audit.jsonl')), false, 'schema/身份拒绝不得写审计');
});

test('MCP 真批次：幂等、冲突、事件去重、查询分页与跨会话 owner 拒绝', async () => {
  const session = createSession({});
  const registered = await call(session, 'link_register', { name: 'p1-writer', sessionId: 'writer-session' });
  assert.equal(registered.payload.ok, true, JSON.stringify(registered.payload));

  const beginArgs = { roots: ['material'], taskId: 'task-p1', idempotencyKey: 'begin-p1' };
  const first = await call(session, 'link_file_begin', beginArgs);
  assert.equal(first.payload.ok, true, JSON.stringify(first.payload));
  assert.match(first.payload.batchId, /^b\d{6}-[0-9a-f]+$/);
  const batchId = first.payload.batchId;
  const replay = await call(session, 'link_file_begin', beginArgs);
  assert.equal(replay.payload.ok, true);
  assert.equal(replay.payload.batchId, batchId);
  assert.equal(replay.payload.idempotent, true);
  const changed = await call(session, 'link_file_begin', { ...beginArgs, taskId: 'task-other' });
  assert.equal(changed.payload.error.code, 'IDEMPOTENCY_KEY_CONFLICT');

  const spoofed = await beginBatch({
    home: TREE_HOME, rootsConfig: ROOTS_CONFIG, roots: ['material'], batchId: 'caller-batch',
    agentRef: { agentId: 'p1-writer', instance: 'p1-writer' }, sessionRef: { sessionId: 'writer-session' },
  });
  assert.equal(spoofed.error.code, 'BEGIN_FIELD_NOT_ALLOWED');

  const fileA = writeText(path.join(MATERIAL, 'a.txt'), 'alpha\n');
  const fileB = writeText(path.join(MATERIAL, 'b.txt'), 'beta\n');
  const eventArgs = { batchId, eventId: 'event-a', action: 'add', path: fileA, bytes: 6 };
  const event = await call(session, 'link_file_record', eventArgs);
  assert.equal(event.payload.ok, true, JSON.stringify(event.payload));
  const duplicate = await call(session, 'link_file_record', eventArgs);
  assert.equal(duplicate.payload.deduped, true);
  const conflict = await call(session, 'link_file_record', { ...eventArgs, bytes: 7 });
  assert.equal(conflict.payload.error.code, 'EVENT_ID_CONFLICT');
  const second = await call(session, 'link_file_record', { batchId, eventId: 'event-b', action: 'modify', path: fileB, bytes: 5 });
  assert.equal(second.payload.ok, true, JSON.stringify(second.payload));

  const page = await call(session, 'link_file_query', { batchId, afterSeq: 0, limit: 1 });
  assert.equal(page.payload.ok, true);
  assert.equal(page.payload.events.length, 1);
  assert.equal(page.payload.truncated, true);
  assert.deepEqual(page.payload.nextCursor, { afterSeq: page.payload.events[0].seq, limit: 1 });
  assert.equal(page.payload.nextAfterSeq, page.payload.events[0].seq);
  const byEvent = await call(session, 'link_file_query', { batchId, eventId: 'event-b' });
  assert.deepEqual(byEvent.payload.events.map((item) => item.eventId), ['event-b']);

  const evidence = writeJson(path.join(ROOT, 'evidence', 'manifest.json'), { batchId, events: 2 });
  const closed = await call(session, 'link_file_end', { batchId, status: 'completed', evidenceRef: evidence });
  assert.equal(closed.payload.ok, true, JSON.stringify(closed.payload));
  const closeAgain = await call(session, 'link_file_end', { batchId, status: 'completed', evidenceRef: evidence });
  assert.equal(closeAgain.payload.idempotent, true);

  const other = createSession({});
  assert.equal((await call(other, 'link_register', { name: 'p1-writer', sessionId: 'other-session' })).payload.ok, true);
  const foreignRecord = await call(other, 'link_file_record', { batchId, action: 'add', path: fileA });
  assert.equal(foreignRecord.payload.error.code, 'BATCH_OWNER_MISMATCH');
  const foreignEnd = await call(other, 'link_file_end', { batchId, status: 'failed' });
  assert.equal(foreignEnd.payload.error.code, 'BATCH_OWNER_MISMATCH');
});

test('六个 CLI 新入口可调用；baseline 命中临时哨兵而不扫描', () => {
  writeJson(path.join(BASELINE_HOME, 'baseline.json'), { baselineId: 'test-sentinel', runId: 'sentinel' });
  registerAgent({ name: 'p1-cli', sessionId: 'cli-session' });
  const actorEnv = { AGENT_LINK_INSTANCE_NAME: 'p1-cli', AGENT_LINK_SESSION_ID: 'cli-session' };

  const selfCheck = cli(['self-check'], actorEnv);
  assert.equal(selfCheck.payload.readOnly, true, selfCheck.stderr || selfCheck.stdout);
  assert.equal(selfCheck.payload.mode, 'report-only');
  assert.equal(selfCheck.payload.treeHome, TREE_HOME);
  assert.equal(selfCheck.payload.baselineHome, BASELINE_HOME);

  const noConfirm = cli(['baseline', 'run'], actorEnv);
  assert.equal(noConfirm.payload.error.code, 'BAD_INPUT');
  const baseline = cli(['baseline', 'run', '--confirm', 'true'], actorEnv);
  assert.equal(baseline.payload.code, 'ALREADY_BASELINED', baseline.stderr || baseline.stdout);
  assert.equal(baseline.payload.baselinePreserved, true);

  const begin = cli(['file', 'begin', '--roots', 'material', '--idempotency-key', 'cli-begin'], actorEnv);
  assert.equal(begin.payload.ok, true, begin.stderr || begin.stdout);
  const batchId = begin.payload.batchId;
  const target = writeText(path.join(MATERIAL, 'cli.txt'), 'cli\n');
  const record = cli(['file', 'record', '--batch', batchId, '--event', 'cli-event', '--action', 'add', '--path', target], actorEnv);
  assert.equal(record.payload.ok, true, record.stderr || record.stdout);
  const end = cli(['file', 'end', '--batch', batchId, '--status', 'completed'], actorEnv);
  assert.equal(end.payload.ok, true, end.stderr || end.stdout);
  const query = cli(['file', 'query', '--batch', batchId, '--event', 'cli-event']);
  assert.equal(query.payload.ok, true, query.stderr || query.stdout);
  assert.deepEqual(query.payload.events.map((item) => item.eventId), ['cli-event']);

  const spoofed = cli(['file', 'begin', '--roots', 'material', '--batch', 'caller-batch'], actorEnv);
  assert.equal(spoofed.payload.error.code, 'BAD_INPUT');
  assert.match(spoofed.payload.error.message, /未知参数/);
});

test('readEvents：过滤、keyset 分页、非法参数与有界坏行', async () => {
  const home = path.join(ROOT, 'ledger-query');
  const ref = { agentRef: { agentId: 'query-writer', instance: 'query-writer' }, sessionRef: { sessionId: 'query-session' } };
  const b1 = await beginBatch({ home, rootsConfig: ROOTS_CONFIG, roots: ['material'], ...ref });
  const b2 = await beginBatch({ home, rootsConfig: ROOTS_CONFIG, roots: ['material'], ...ref });
  assert.equal(b1.ok, true);
  assert.equal(b2.ok, true);
  const files = ['q1.txt', 'q2.txt', 'q3.txt', 'q4.txt', 'q5.txt'].map((name) => writeText(path.join(MATERIAL, name), name));
  const records = [
    { batchId: b1.batchId, eventId: 'q-add', action: 'add', path: files[0] },
    { batchId: b1.batchId, eventId: 'q-modify', action: 'modify', path: files[1] },
    { batchId: b1.batchId, eventId: 'q-rename', action: 'rename', path: files[2], oldPath: files[3] },
    { batchId: b1.batchId, eventId: 'q-delete', action: 'delete', path: files[3], tombstone: '测试删除' },
    { batchId: b2.batchId, eventId: 'q-other', action: 'add', path: files[4] },
  ];
  for (const record of records) assert.equal((await recordFileEvent({ home, ...record })).ok, true);

  const all = readEvents({ home });
  assert.deepEqual(all.events.map((item) => item.eventId), records.map((item) => item.eventId));
  assert.deepEqual(readEvents({ home, action: 'add' }).events.map((item) => item.eventId), ['q-add', 'q-other']);
  assert.deepEqual(readEvents({ home, batchId: b1.batchId }).events.map((item) => item.eventId), ['q-add', 'q-modify', 'q-rename', 'q-delete']);
  assert.deepEqual(readEvents({ home, eventId: 'q-modify' }).events.map((item) => item.batchId), [b1.batchId]);

  const first = readEvents({ home, afterSeq: 0, limit: 2 });
  assert.equal(first.truncated, true);
  assert.equal(first.events.length, 2);
  assert.deepEqual(first.nextCursor, { afterSeq: first.events[1].seq, limit: 2 });
  const second = readEvents({ home, afterSeq: first.nextCursor.afterSeq, limit: 2 });
  assert.deepEqual(second.events.map((item) => item.eventId), ['q-rename', 'q-delete']);
  const third = readEvents({ home, afterSeq: second.nextCursor.afterSeq, limit: 2 });
  assert.deepEqual(third.events.map((item) => item.eventId), ['q-other']);
  assert.equal(third.truncated, false);
  assert.equal(third.nextCursor, null);
  assert.equal(third.nextAfterSeq, null);

  const invalid = [
    [{ afterSeq: -1 }, 'AFTER_SEQ_INVALID'], [{ afterSeq: 1.5 }, 'AFTER_SEQ_INVALID'], [{ afterSeq: '1' }, 'AFTER_SEQ_INVALID'],
    [{ limit: 0 }, 'LIMIT_INVALID'], [{ limit: 10001 }, 'LIMIT_INVALID'], [{ limit: 1.5 }, 'LIMIT_INVALID'],
    [{ action: 'bogus' }, 'ACTION_NOT_ALLOWED'], [{ batchId: '' }, 'BAD_INPUT'], [{ eventId: 42 }, 'BAD_INPUT'],
  ];
  for (const [args, code] of invalid) assert.equal(readEvents({ home, ...args }).error.code, code, JSON.stringify(args));

  fs.appendFileSync(eventsPath(home), Array.from({ length: 12 }, (_, i) => `{bad-${i}}\n`).join(''));
  const bounded = readEvents({ home, limit: 3 });
  assert.equal(bounded.corrupt.length, 3);
  assert.equal(bounded.corruptTruncated, true);
  assert.equal(bounded.stats.corrupt, 12);
  assert.equal(bounded.stats.corruptReturned, 3);
});

test('readOnlySelfCheck：显式 home/treeHome/env 隔离且无写盘、扫描或审计', async (t) => {
  const isolatedRoot = path.join(ROOT, 'self-check-isolated');
  const isolatedHome = path.join(isolatedRoot, 'home');
  const isolatedTree = path.join(isolatedRoot, 'tree');
  const isolatedBaseline = path.join(isolatedRoot, 'baseline');
  const wrongHome = path.join(isolatedRoot, 'wrong-home');
  writeJson(path.join(isolatedTree, 'tree.json'), { nodes: [], quarantine: { count: 0, items: [] }, fileEvents: null });
  writeJson(path.join(isolatedHome, 'tree.json'), { nodes: [], quarantine: { count: 0, items: [] }, fileEvents: null });
  const before = snapshotFiles(isolatedRoot);
  const reads = [];
  const originalRead = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (...args) => {
    reads.push(String(args[0]));
    return originalRead(...args);
  });
  const env = {
    ...process.env,
    AGENT_LINK_HOME: wrongHome,
    AGENT_LINK_TREE_HOME: path.join(wrongHome, 'project-tree'),
    AGENT_LINK_BASELINE_HOME: path.join(wrongHome, 'baseline'),
  };
  const report = await readOnlySelfCheck({
    home: isolatedHome,
    treeHome: isolatedTree,
    baselineHome: isolatedBaseline,
    env,
    rootsConfig: ROOTS_CONFIG,
    indexConfig: INDEX_CONFIG,
  });
  assert.equal(report.readOnly, true);
  assert.equal(report.mode, 'report-only');
  assert.equal(report.treeHome, isolatedTree);
  assert.equal(report.baselineHome, isolatedBaseline);
  assert.equal(report.baseline.state, 'missing');
  assert.equal(report.declaredRoots.configPath, ROOTS_CONFIG);
  assert.equal(fs.existsSync(path.join(isolatedTree, 'audit.jsonl')), false);
  assert.equal(fs.existsSync(wrongHome), false);
  assert.equal(reads.some((file) => /wsindex\.py$/i.test(file)), false, 'self-check 不得启动或读取索引扫描器');
  assert.deepEqual(snapshotFiles(isolatedRoot), before, 'self-check 前后一个字节都不变');

  const fallback = await readOnlySelfCheck({ home: isolatedHome, env, rootsConfig: ROOTS_CONFIG, indexConfig: INDEX_CONFIG });
  assert.equal(fallback.treeHome, isolatedHome);
  assert.equal(fallback.baselineHome, isolatedHome);
  assert.equal(fs.existsSync(wrongHome), false);

  const session = createSession({});
  const mcp = await call(session, 'link_self_check');
  assert.equal(mcp.payload.readOnly, true);
  assert.equal(mcp.payload.mode, 'report-only');
  assert.equal(mcp.payload.treeHome, TREE_HOME);
  assert.equal(mcp.payload.baselineHome, BASELINE_HOME);
});

test('orphan quarantine 保留原 parentId/reason 与历史 entries，父恢复后解除', async () => {
  const home = path.join(ROOT, 'orphan-tree');
  const registryMd = path.join(ROOT, 'orphan-registry.md');
  const userFile = writeText(path.join(MATERIAL, 'orphan-user-file.txt'), 'do not move\n');
  writeText(registryMd, '# orphan 测试\n');
  const child = {
    id: 'e:orphan-child', parentId: 'p:missing-parent', type: 'task', title: '悬空任务', status: 'pending',
    action: 'add', at: '2026-11-25T00:00:00Z', artifacts: [userFile],
    provenance: { source: 'test', who: 'tester', text: 'test' },
  };
  writeText(entriesPath(home), `${JSON.stringify(child)}\n`);
  const before = fs.readFileSync(entriesPath(home));
  const built = await buildTree({ registryMd, repo: ROOT, treeHomeDir: home, entriesHome: home, withGit: false });
  const quarantined = built.tree.quarantine.items.find((item) => item.entryId === child.id);
  assert.ok(quarantined);
  assert.equal(quarantined.reason, 'parent_missing');
  assert.equal(quarantined.parentId, 'p:missing-parent');
  assert.equal(quarantined.originalParentId, 'p:missing-parent');
  assert.match(quarantined.quarantineId, /^quarantine:parent_missing:/);
  assert.equal(fs.existsSync(userFile), true);
  assert.equal(fs.readFileSync(userFile, 'utf8'), 'do not move\n');
  assert.deepEqual(fs.readFileSync(entriesPath(home)), before, 'quarantine 不改写历史 entries');

  const parent = {
    id: 'p:missing-parent', parentId: 'root', type: 'project', title: '恢复的父项目', status: null,
    action: 'add', at: '2026-11-25T00:01:00Z', artifacts: [],
    provenance: { source: 'test', who: 'tester', text: 'restore parent' },
  };
  fs.appendFileSync(entriesPath(home), `${JSON.stringify(parent)}\n`);
  const restoredBytes = fs.readFileSync(entriesPath(home));
  assert.deepEqual(restoredBytes.subarray(0, before.length), before, '恢复只追加，不重写历史');
  const rebuilt = await buildTree({ registryMd, repo: ROOT, treeHomeDir: home, entriesHome: home, withGit: false });
  assert.equal(rebuilt.tree.quarantine.items.some((item) => item.entryId === child.id), false, '父恢复后 quarantine 解除');
  assert.ok(rebuilt.tree.nodes.some((node) => node.id === child.id));
});

test('匿名/占位/declared 身份不能写活树；真实 mcp-register 会话可写且身份不可伪造', async () => {
  const entries = entriesPath(TREE_HOME);
  const before = fs.existsSync(entries) ? fs.readFileSync(entries) : Buffer.alloc(0);
  for (const who of ['anonymous', 'unknown', 'none', '']) {
    const rejected = await addTaskEntry({ project: `bad-${who || 'empty'}`, title: '不得写入', who, createdBy: who });
    assert.equal(rejected.error.code, 'IDENTITY_REQUIRED');
  }
  assert.equal((await declareAgent({ name: 'declared-only' })).ok, true);
  const declared = resolveRegisteredActor({ name: 'declared-only', requireSession: false });
  assert.equal(declared.ok, false);
  assert.equal(declared.error.code, 'IDENTITY_NOT_REGISTERED');
  const declaredCli = cli(['task', 'add', '--by', 'declared-only', '--project', 'declared-project', '--title', '不得写入']);
  assert.equal(declaredCli.payload.error.code, 'IDENTITY_NOT_REGISTERED');
  const anonymousSession = createSession({});
  const anonymousMcp = await call(anonymousSession, 'link_task_add', { project: 'anonymous-project', title: '不得写入' });
  assert.equal(anonymousMcp.payload.error.code, 'IDENTITY_REQUIRED');
  assert.deepEqual(fs.existsSync(entries) ? fs.readFileSync(entries) : Buffer.alloc(0), before, '被拒身份不得追加 entries');

  const session = createSession({});
  assert.equal((await call(session, 'link_register', { name: 'p1-real', sessionId: 'real-session' })).payload.ok, true);
  const written = await call(session, 'link_task_add', {
    project: 'real-project', title: '真实会话写入', createdBy: 'spoofed-anonymous',
  });
  assert.equal(written.payload.ok, true, JSON.stringify(written.payload));
  assert.equal(written.payload.task.createdBy, 'p1-real');
  const lines = fs.readFileSync(entries, 'utf8').trim().split(/\r?\n/);
  const last = JSON.parse(lines.at(-1));
  assert.equal(last.createdBy, 'p1-real');
  assert.equal(last.provenance.who, 'p1-real');
});

test('baseline：容量不足/不可测在写 config 与扫描前失败；扫描期账本变化标 pending', async (t) => {
  const capacity = baselineFixture(t);
  const exec = fakeScan();
  const insufficient = await bootstrapBaseline({
    home: capacity.home, rootsConfig: capacity.rootsConfig, indexConfig: capacity.indexConfig,
    env: { ...capacity.env, AGENT_LINK_BASELINE_MIN_FREE_BYTES: String(Number.MAX_SAFE_INTEGER) },
    exec, runId: 'capacity-insufficient',
  });
  assert.equal(insufficient.ok, false);
  assert.equal(insufficient.stage, 'capacity');
  assert.equal(insufficient.error.code, 'CAPACITY_INSUFFICIENT');
  assert.equal(insufficient.baselineWritten, false);
  assert.equal(exec.calls.length, 0);
  assert.equal(fs.existsSync(path.join(capacity.home, 'baseline', 'roots.json')), false);

  const unmeasurableExec = fakeScan();
  const statfsMock = t.mock.method(fs, 'statfsSync', () => { throw new Error('forced statfs failure'); });
  const unmeasurable = await bootstrapBaseline({
    home: capacity.home, rootsConfig: capacity.rootsConfig, indexConfig: capacity.indexConfig,
    env: capacity.env, exec: unmeasurableExec, runId: 'capacity-unmeasurable',
  });
  statfsMock.mock.restore();
  assert.equal(unmeasurable.ok, false);
  assert.equal(unmeasurable.stage, 'capacity');
  assert.equal(unmeasurable.error.code, 'CAPACITY_UNMEASURABLE');
  assert.equal(unmeasurableExec.calls.length, 0);
  assert.equal(fs.existsSync(path.join(capacity.home, 'baseline', 'roots.json')), false);

  const watermark = baselineFixture(t);
  const target = writeText(path.join(watermark.material, 'during-scan.txt'), 'during\n');
  const changingExec = fakeScan({
    onRun: async () => {
      const batch = await beginBatch({
        home: watermark.treeHome, rootsConfig: watermark.rootsConfig, roots: ['material'],
        agentRef: { agentId: 'watermark-writer', instance: 'watermark-writer' },
        sessionRef: { sessionId: 'watermark-session' },
      });
      assert.equal(batch.ok, true);
      assert.equal((await recordFileEvent({ home: watermark.treeHome, batchId: batch.batchId, action: 'add', path: target })).ok, true);
    },
  });
  const pending = await bootstrapBaseline({
    home: watermark.home, rootsConfig: watermark.rootsConfig, indexConfig: watermark.indexConfig,
    env: watermark.env, exec: changingExec, runId: 'watermark-pending',
  });
  assert.equal(pending.ok, true, JSON.stringify(pending.error || pending));
  assert.equal(pending.manifestPending, true);
  assert.equal(pending.record.watermark.pending, true);
  assert.notDeepEqual(pending.record.watermark.manifestStart.batches, pending.record.watermark.manifestEnd.batches);
  assert.notDeepEqual(pending.record.watermark.manifestStart.events, pending.record.watermark.manifestEnd.events);
});

test('Git：显式/config/PATH 优先级、通用目录发现、临时真实提交与只读失败降级', async (t) => {
  const gitName = process.platform === 'win32' ? 'git.exe' : 'git';
  const fakeRoot = path.join(ROOT, 'git-resolution');
  const explicitDir = path.join(fakeRoot, 'explicit');
  const configDir = path.join(fakeRoot, 'config');
  const pathDir = path.join(fakeRoot, 'path');
  const explicit = writeText(path.join(explicitDir, gitName), 'fake');
  const configured = writeText(path.join(configDir, gitName), 'fake');
  const onPath = writeText(path.join(pathDir, gitName), 'fake');
  const configFile = writeJson(path.join(fakeRoot, 'git-config.json'), { version: 1, path: configured, searchPaths: [] });
  const cleanEnv = { ...process.env, PATH: pathDir };
  delete cleanEnv.AGENT_LINK_GIT;
  delete cleanEnv.AGENT_LINK_GIT_CONFIG;
  delete cleanEnv.AGENT_LINK_GIT_PATHS;

  const explicitResolved = resolveGit({ env: { ...cleanEnv, AGENT_LINK_GIT: explicit, AGENT_LINK_GIT_CONFIG: configFile }, probe: false });
  assert.equal(explicitResolved.executable, explicit);
  assert.equal(explicitResolved.source, 'AGENT_LINK_GIT');
  const configResolved = resolveGit({ env: { ...cleanEnv, AGENT_LINK_GIT_CONFIG: configFile }, probe: false });
  assert.equal(configResolved.executable, configured);
  assert.equal(configResolved.source, configFile);
  const pathResolved = resolveGit({ env: cleanEnv, probe: false });
  assert.equal(pathResolved.executable, onPath);
  assert.equal(pathResolved.source, pathDir);

  const managedRoot = path.join(fakeRoot, 'managed');
  const managedGit = writeText(path.join(managedRoot, 'git', 'bin', gitName), 'fake');
  const managed = resolveGit({
    env: { ...cleanEnv, PATH: '', QODER_BIN: managedRoot, QODER_HOME: '' },
    probe: false,
  });
  assert.equal(managed.executable, managedGit, '清空 PATH 后应从通用工具目录布局发现 Git');
  assert.equal(managed.source, path.join(managedRoot, 'git', 'bin'));

  const realEnv = { ...process.env };
  delete realEnv.AGENT_LINK_GIT;
  delete realEnv.AGENT_LINK_GIT_CONFIG;
  delete realEnv.AGENT_LINK_GIT_PATHS;
  const discovered = resolveGit({ env: realEnv, probe: true });
  assert.equal(discovered.available, true, JSON.stringify(discovered));
  const gitEnv = { ...realEnv, AGENT_LINK_GIT: discovered.executable };
  const repo = path.join(fakeRoot, 'real-repo');
  fs.mkdirSync(repo, { recursive: true });
  assert.equal((await runGit(['init'], { cwd: repo, env: gitEnv })).code, 0);
  writeText(path.join(repo, 'README.md'), 'real git\n');
  assert.equal((await runGit(['add', '-A'], { cwd: repo, env: gitEnv })).code, 0);
  const commit = await runGit(['-c', 'user.name=Tester', '-c', 'user.email=test@example.com', 'commit', '-m', '真实临时提交'], { cwd: repo, env: gitEnv });
  assert.equal(commit.code, 0, commit.stderr);
  const head = await runGit(['rev-parse', 'HEAD'], { cwd: repo, env: gitEnv });
  assert.match(head.stdout.trim(), /^[0-9a-f]{40}$/);

  const registryMd = path.join(fakeRoot, 'registry.md');
  writeText(registryMd, '# Git 测试\n');
  const treeHome = path.join(fakeRoot, 'real-tree-home');
  const built = await buildTree({ registryMd, repo, treeHomeDir: treeHome, entriesHome: treeHome, withGit: true });
  assert.equal(built.tree.repo.git.head, head.stdout.trim(), 'gitRef 必须返回真实 HEAD，不能引用未定义 resolve');

  const savedGit = process.env.AGENT_LINK_GIT;
  process.env.AGENT_LINK_GIT = discovered.executable;
  t.after(() => {
    if (savedGit === undefined) delete process.env.AGENT_LINK_GIT;
    else process.env.AGENT_LINK_GIT = savedGit;
  });
  const firstWrite = await writeTree(built.tree, { home: treeHome, commit: true, message: 'tree: first' });
  assert.equal(firstWrite.ok, true, JSON.stringify(firstWrite.git));
  assert.equal(firstWrite.git.commit.ok, true);
  assert.match(firstWrite.git.head, /^[0-9a-f]{7,40}$/);
  built.tree.nodes.find((node) => node.id === 'root').title = '真实提交后的树';
  const secondWrite = await writeTree(built.tree, { home: treeHome, commit: true, message: 'tree: second' });
  assert.equal(secondWrite.ok, true, JSON.stringify(secondWrite.git));
  assert.equal(secondWrite.git.commit.ok, true);
  const count = await runGit(['rev-list', '--count', 'HEAD'], { cwd: treeHome, env: gitEnv });
  assert.equal(count.stdout.trim(), '2');

  const failedRepo = path.join(fakeRoot, 'failed-repo');
  fs.mkdirSync(path.join(failedRepo, '.git'), { recursive: true });
  const failedExec = async () => ({ code: -1, stdout: '', stderr: 'spawn git ENOENT', spawnError: true });
  const projectStatus = await gitStatus({ gitPath: failedRepo }, { exec: failedExec });
  assert.equal(projectStatus.available, false);
  assert.equal(projectStatus.reason, 'git-not-found');
  const failedTree = await buildTree({ registryMd, repo: failedRepo, treeHomeDir: path.join(fakeRoot, 'failed-tree'), withGit: true, exec: failedExec });
  assert.equal(failedTree.tree.repo.git, null, 'tree 只读 Git 失败应结构化降级为空引用');
});

test('schema validator 覆盖新增工具使用的关键字并拒绝 additionalProperties', () => {
  const schema = {
    type: 'object',
    properties: {
      nullable: { type: ['string', 'null'], minLength: 2, maxLength: 4 },
      fixed: { const: true },
      choice: { enum: ['add', 'modify'] },
      count: { type: 'integer', minimum: 0, maximum: 2 },
      list: { type: 'array', minItems: 1, maxItems: 2, uniqueItems: true, items: { type: 'string', pattern: '^[a-z]+$' } },
    },
    required: ['nullable', 'fixed', 'choice', 'count', 'list'],
    additionalProperties: false,
  };
  assert.equal(validateSchema({ nullable: null, fixed: true, choice: 'add', count: 0, list: ['a'] }, schema).ok, true);
  assert.equal(validateSchema({ nullable: 'ab', fixed: true, choice: 'modify', count: 2, list: ['a', 'b'] }, schema).ok, true);
  const invalid = [
    { nullable: 'a', fixed: true, choice: 'add', count: 0, list: ['a'] },
    { nullable: 'abcde', fixed: true, choice: 'add', count: 0, list: ['a'] },
    { nullable: 'ab', fixed: false, choice: 'add', count: 0, list: ['a'] },
    { nullable: 'ab', fixed: true, choice: 'delete', count: 0, list: ['a'] },
    { nullable: 'ab', fixed: true, choice: 'add', count: 3, list: ['a'] },
    { nullable: 'ab', fixed: true, choice: 'add', count: 0, list: [] },
    { nullable: 'ab', fixed: true, choice: 'add', count: 0, list: ['a', 'a'] },
    { nullable: 'ab', fixed: true, choice: 'add', count: 0, list: ['A'] },
    { nullable: 'ab', fixed: true, choice: 'add', count: 0, list: ['a'], extra: 1 },
  ];
  for (const value of invalid) assert.equal(validateSchema(value, schema).ok, false, JSON.stringify(value));
  assert.equal(validateSchema({ choice: 'add' }, schema).ok, false, 'required 必须生效');
  assert.equal(validateSchema({ confirm: true }, TOOLS.find((tool) => tool.name === 'link_baseline_run').inputSchema).ok, true);
  assert.equal(validateSchema({ confirm: 1 }, TOOLS.find((tool) => tool.name === 'link_baseline_run').inputSchema).ok, false);
});

test('独立审查阻断负例 1/5：schema 定义递归白名单，false/unsupported 必须 BAD_SCHEMA', () => {
  const cases = [
    [false, {}, 'BAD_SCHEMA'],
    [null, {}, 'BAD_SCHEMA'],
    [{ $ref: '#/$defs/x' }, {}, 'BAD_SCHEMA'],
    [{ not: { type: 'string' } }, 'x', 'BAD_SCHEMA'],
    [{ anyOf: [{ type: 'string' }, { type: 'number' }] }, 'x', 'BAD_SCHEMA'],
    [{ oneOf: [{ type: 'string' }, { type: 'number' }] }, 'x', 'BAD_SCHEMA'],
    [{ allOf: [{ type: 'string' }] }, 'x', 'BAD_SCHEMA'],
    [{ type: 'object', properties: { unused: false } }, {}, 'BAD_SCHEMA'],
    [{ type: 'array', items: { anyOf: [{ type: 'string' }] } }, [], 'BAD_SCHEMA'],
    [{ type: 'object', additionalProperties: { not: {} } }, {}, 'BAD_SCHEMA'],
    [{ type: 'string', pattern: '[' }, 'x', 'BAD_SCHEMA'],
    [{ type: 'string', format: 'email' }, 'x', 'BAD_SCHEMA'],
  ];
  for (const [schema, value, code] of cases) {
    const result = validateSchema(value, schema);
    assert.equal(result.ok, false, `${JSON.stringify(schema)} 不得 fail-open`);
    assert.equal(result.code, code, JSON.stringify(result));
  }
  const additional = { type: 'object', additionalProperties: { type: 'integer', minimum: 1 } };
  assert.equal(validateSchema({ extra: 2 }, additional).ok, true);
  const rejected = validateSchema({ extra: '2' }, additional);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'BAD_INPUT');
  assert.equal(rejected.path, 'arguments.extra');
  assert.equal(validateSchema({}, { type: 'object', additionalProperties: true }).ok, true);
});

test('独立审查阻断负例 2/5：begin 后声明根换 junction 必须拒绝且 events 零新增', async (t) => {
  const base = path.join(ROOT, 'root-identity-negative');
  const root = path.join(base, 'declared-root');
  const backup = path.join(base, 'declared-root-backup');
  const outside = path.join(base, 'outside');
  const home = path.join(base, 'ledger');
  const rootsConfig = path.join(base, 'roots.json');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  writeText(path.join(root, 'inside.txt'), 'inside\n');
  writeText(path.join(outside, 'escape.txt'), 'outside\n');
  writeJson(rootsConfig, { version: 1, roots: [{ id: 'root', policy: 'material', path: root }] });
  t.after(() => removeTempDir(base));

  const opened = await beginBatch({
    home, rootsConfig, roots: ['root'],
    agentRef: { agentId: 'root-writer', instance: 'root-writer' },
    sessionRef: { sessionId: 'root-session' },
  });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const before = fs.existsSync(eventsPath(home)) ? fs.readFileSync(eventsPath(home)) : Buffer.alloc(0);
  fs.renameSync(root, backup);
  let kind = null;
  for (const candidate of ['junction', 'dir']) {
    try { fs.symlinkSync(outside, root, candidate); kind = candidate; break; } catch { /* 试下一种 */ }
  }
  if (!kind) { t.skip('本机建不出 symlink/junction，无法构造根替换负例'); return; }

  const escaped = await recordFileEvent({ home, batchId: opened.batchId, eventId: 'root-escape', action: 'add', path: path.join(root, 'escape.txt') });
  assert.equal(escaped.ok, false, '声明根被换成 junction 后不得把外部路径当作新根');
  assert.ok(['ROOT_IDENTITY_CHANGED', 'PATH_REPARSE_SEGMENT'].includes(escaped.error.code), JSON.stringify(escaped));
  const after = fs.existsSync(eventsPath(home)) ? fs.readFileSync(eventsPath(home)) : Buffer.alloc(0);
  assert.deepEqual(after, before, '被拒事件不得追加 events.jsonl');
  assert.equal(readEvents({ home }).stats.rows, 0);
});

test('独立审查阻断负例 3/5：self-check/loadTree/buildTree 只读显式 env，不读全局 process.env', async (t) => {
  const base = path.join(ROOT, 'self-check-env-negative');
  const explicitRegistry = writeText(path.join(base, 'explicit-registry.md'), '# 显式台账\n');
  const wrongRegistry = writeText(path.join(base, 'wrong-registry.md'), '# 全局错误台账\n');
  const explicitRepo = path.join(base, 'explicit-repo');
  const wrongRepo = path.join(base, 'wrong-repo');
  const treeHomeDir = path.join(base, 'tree');
  const home = path.join(base, 'home');
  const baselineHome = path.join(base, 'baseline');
  fs.mkdirSync(explicitRepo, { recursive: true });
  fs.mkdirSync(wrongRepo, { recursive: true });
  const keys = ['AGENT_LINK_HOME', 'AGENT_LINK_TREE_HOME', 'AGENT_LINK_BASELINE_HOME', 'AGENT_LINK_REGISTRY_MD', 'AGENT_LINK_REPO'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.AGENT_LINK_HOME = path.join(base, 'wrong-home');
  process.env.AGENT_LINK_TREE_HOME = path.join(base, 'wrong-tree');
  process.env.AGENT_LINK_BASELINE_HOME = path.join(base, 'wrong-baseline');
  process.env.AGENT_LINK_REGISTRY_MD = wrongRegistry;
  process.env.AGENT_LINK_REPO = wrongRepo;
  t.after(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    removeTempDir(base);
  });
  const env = {
    ...process.env,
    AGENT_LINK_HOME: home,
    AGENT_LINK_TREE_HOME: treeHomeDir,
    AGENT_LINK_BASELINE_HOME: baselineHome,
    AGENT_LINK_REGISTRY_MD: explicitRegistry,
    AGENT_LINK_REPO: explicitRepo,
  };
  const before = snapshotFiles(base);
  const reads = [];
  const originalRead = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (...args) => {
    reads.push(String(args[0]));
    return originalRead(...args);
  });
  const report = await readOnlySelfCheck({ home, treeHome: treeHomeDir, baselineHome, env, rootsConfig: ROOTS_CONFIG, indexConfig: INDEX_CONFIG });
  assert.equal(report.readOnly, true);
  assert.equal(report.treeHome, treeHomeDir);
  assert.equal(report.baselineHome, baselineHome);
  assert.ok(reads.includes(explicitRegistry), 'self-check fallback build 必须读显式 registry');
  assert.equal(reads.includes(wrongRegistry), false, 'self-check 不得读全局 process.env 的 registry');

  const loaded = await loadTree({ treeHomeDir, withGit: false, env });
  assert.equal(loaded.tree.registry.path, explicitRegistry);
  assert.equal(loaded.tree.repo.path, explicitRepo);
  const built = await buildTree({ treeHomeDir: path.join(base, 'built-tree'), entriesHome: treeHomeDir, withGit: false, env });
  assert.equal(built.tree.registry.path, explicitRegistry);
  assert.equal(built.tree.repo.path, explicitRepo);
  assert.equal(fs.existsSync(path.join(treeHomeDir, 'tree.json')), false, '只读 self-check/loadTree 不得落 tree.json');
  assert.deepEqual(snapshotFiles(base), before, '只读 env 隔离检查前后文件不变');
});

test('独立审查阻断负例 4/5：panel/archive/projects 外部身份不可冒充，低层仍只拒绝 null/占位', async (t) => {
  await t.test('panel POST /api/task 忽略客户端 createdBy/updatedBy', async (t) => {
    const home = path.join(ROOT, 'panel-identity-negative-home');
    const treeHomeDir = path.join(ROOT, 'panel-identity-negative-tree');
    const { base } = await startIsolatedPanel(t, home, treeHomeDir);
    const post = (body) => fetch(`${base}/api/task`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }).then((response) => response.json());
    const project = await post({ action: 'create-project', name: '面板身份边界', createdBy: 'anonymous' });
    assert.equal(project.ok, true, JSON.stringify(project));
    const added = await post({ action: 'add', project: project.project.id, title: '不可冒充', createdBy: 'declared-only' });
    assert.equal(added.ok, true, JSON.stringify(added));
    assert.equal(added.task.createdBy, 'panel');
    const updated = await post({ action: 'update', project: project.project.id, taskId: added.task.id, status: 'running', updatedBy: 'anonymous' });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    assert.equal(updated.task.updatedBy, 'panel');
    assert.equal(updated.task.history.at(-1).who, 'panel');
  });

  await t.test('archive --apply 的 --by 必须已注册，declared/未注册不得写 entries', async (t) => {
    const { createProjectEntry, addTaskEntry, updateTaskEntry } = await import('#core/tree-store.mjs');
    const base = path.join(ROOT, 'archive-identity-negative');
    const home = path.join(base, 'home');
    const treeHomeDir = path.join(base, 'tree');
    const registryMd = writeText(path.join(base, 'registry.md'), '# 归档身份测试\n');
    const keys = ['AGENT_LINK_HOME', 'AGENT_LINK_TREE_HOME', 'AGENT_LINK_REGISTRY_MD', 'AGENT_LINK_REPO'];
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    process.env.AGENT_LINK_HOME = home;
    process.env.AGENT_LINK_TREE_HOME = treeHomeDir;
    process.env.AGENT_LINK_REGISTRY_MD = registryMd;
    process.env.AGENT_LINK_REPO = path.join(base, 'repo');
    t.after(() => {
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      removeTempDir(base);
    });
    const project = await createProjectEntry({ name: '归档身份边界', createdBy: 'human:seed' });
    assert.equal(project.ok, true, JSON.stringify(project));
    const task = await addTaskEntry({ project: project.project.id, title: '旧账', createdBy: 'human:seed' });
    assert.equal(task.ok, true, JSON.stringify(task));
    assert.equal((await updateTaskEntry({ project: project.project.id, task: task.task.id, status: 'done', updatedBy: 'human:seed' })).ok, true);
    assert.equal((await declareAgent({ name: 'declared-only' })).ok, true);
    const entries = entriesPath(treeHomeDir);
    const before = fs.readFileSync(entries);
    const archiveEnv = { ...process.env, AGENT_LINK_INSTANCE_NAME: '', AGENT_LINK_SESSION_ID: '' };
    const run = (args) => spawnSync(process.execPath, [path.join(REPO, 'tools', 'archive-legacy-tasks.mjs'), ...args], {
      cwd: REPO, env: archiveEnv, encoding: 'utf8', timeout: 30000, windowsHide: true,
    });
    const declared = run(['--apply', '--by', 'declared-only', '--json']);
    let declaredPayload = null;
    try { declaredPayload = JSON.parse(declared.stdout); } catch { /* 断言带出 stdout */ }
    assert.notEqual(declared.status, 0, declared.stdout + declared.stderr);
    assert.equal(declaredPayload.ok, false);
    assert.equal(declaredPayload.error.code, 'IDENTITY_NOT_REGISTERED');
    assert.deepEqual(fs.readFileSync(entries), before, 'declared 身份不得归档或追加 entries');
    const unregistered = run(['--apply', '--by', 'never-registered', '--json']);
    const unregisteredPayload = JSON.parse(unregistered.stdout);
    assert.notEqual(unregistered.status, 0);
    assert.equal(unregisteredPayload.error.code, 'IDENTITY_NOT_REGISTERED');
    assert.deepEqual(fs.readFileSync(entries), before);
    const missing = run(['--apply', '--json']);
    const missingPayload = JSON.parse(missing.stdout);
    assert.notEqual(missing.status, 0);
    assert.equal(missingPayload.error.code, 'IDENTITY_REQUIRED');
    assert.deepEqual(fs.readFileSync(entries), before);

    assert.equal((await registerAgent({ name: 'archive-human' })).ok, true);
    const accepted = run(['--apply', '--by', 'archive-human', '--json']);
    const acceptedPayload = JSON.parse(accepted.stdout);
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
    assert.equal(acceptedPayload.ok, true);
    assert.ok(acceptedPayload.result.archived >= 1);
    assert.notDeepEqual(fs.readFileSync(entries), before, '已注册身份应实际归档并追加 entries');
  });

  await t.test('projects 低层拒绝 null/占位但不强加注册校验', async (t) => {
    const home = path.join(ROOT, 'projects-identity-negative-home');
    const previous = process.env.AGENT_LINK_HOME;
    process.env.AGENT_LINK_HOME = home;
    t.after(() => {
      if (previous === undefined) delete process.env.AGENT_LINK_HOME;
      else process.env.AGENT_LINK_HOME = previous;
      removeTempDir(home);
    });
    const project = await createProject({ name: '低层身份边界' });
    assert.equal(project.ok, true);
    for (const createdBy of [undefined, null, '', 'anonymous', 'unknown', 'none']) {
      const rejected = addTask({ project: project.project.id, title: `拒绝-${String(createdBy)}`, createdBy });
      assert.equal(rejected.ok, false, `createdBy=${String(createdBy)} 必须拒绝`);
      assert.equal(rejected.error.code, 'IDENTITY_REQUIRED');
    }
    const valid = addTask({ project: project.project.id, title: '有效身份', createdBy: 'human:tester' });
    assert.equal(valid.ok, true);
    const file = valid.path;
    const before = fs.readFileSync(file);
    for (const updatedBy of [undefined, null, '', 'anonymous', 'unknown', 'none']) {
      const rejected = updateTask({ project: project.project.id, taskId: valid.task.id, status: 'running', updatedBy });
      assert.equal(rejected.ok, false, `updatedBy=${String(updatedBy)} 必须拒绝`);
      assert.equal(rejected.error.code, 'IDENTITY_REQUIRED');
    }
    assert.deepEqual(fs.readFileSync(file), before, '被拒身份不得改写项目文件');
    const internal = addTask({ project: project.project.id, title: '低层稳定身份', createdBy: 'declared-only' });
    assert.equal(internal.ok, true, '低层不负责注册校验，稳定身份仍可供内部调用');
  });
});

test('独立审查阻断负例 5/5：file query 走 L0 审计且查询成功，self-check 继续零审计', async (t) => {
  await t.test('MCP link_file_query 新增审计并保留查询结果', async (t) => {
    const home = path.join(ROOT, 'mcp-query-audit-negative-home');
    const treeHomeDir = path.join(ROOT, 'mcp-query-audit-negative-tree');
    fs.mkdirSync(treeHomeDir, { recursive: true });
    const keys = ['AGENT_LINK_HOME', 'AGENT_LINK_TREE_HOME'];
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    process.env.AGENT_LINK_HOME = home;
    process.env.AGENT_LINK_TREE_HOME = treeHomeDir;
    t.after(() => {
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      removeTempDir(path.join(ROOT, 'mcp-query-audit-negative'));
    });
    const session = createSession({});
    const before = auditRows(treeHomeDir).length;
    const queried = await call(session, 'link_file_query', { limit: 1 });
    assert.equal(queried.payload.ok, true, JSON.stringify(queried.payload));
    assert.equal(queried.payload.tier, 0);
    assert.equal(queried.payload.verb, 'link_file_query');
    assert.ok(queried.payload.auditRef);
    const rows = auditRows(treeHomeDir);
    assert.equal(rows.length, before + 1);
    assert.equal(rows.at(-1).verb, 'link_file_query');
    assert.equal(rows.at(-1).tier, 0);
    const beforeSelfCheck = rows.length;
    const checked = await call(session, 'link_self_check');
    assert.equal(checked.payload.readOnly, true);
    assert.equal(auditRows(treeHomeDir).length, beforeSelfCheck, 'read-only self-check 继续显式绕过审计');
  });

  await t.test('panel GET /api/file-events 新增审计且 self-check 零审计', async (t) => {
    const home = path.join(ROOT, 'panel-query-audit-negative-home');
    const treeHomeDir = path.join(ROOT, 'panel-query-audit-negative-tree');
    fs.mkdirSync(treeHomeDir, { recursive: true });
    const { base } = await startIsolatedPanel(t, home, treeHomeDir);
    const before = auditRows(treeHomeDir).length;
    const response = await fetch(`${base}/api/file-events?limit=1`);
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.ok, true, JSON.stringify(payload));
    assert.equal(payload.tier, 0);
    assert.equal(payload.verb, 'panel.get');
    assert.ok(payload.auditRef);
    const rows = auditRows(treeHomeDir);
    assert.equal(rows.length, before + 1);
    assert.equal(rows.at(-1).verb, 'panel.get');
    assert.equal(rows.at(-1).tier, 0);
    const checkedResponse = await fetch(`${base}/api/self-check`);
    const checked = await checkedResponse.json();
    assert.equal(checkedResponse.status, 200);
    assert.equal(checked.readOnly, true);
    assert.equal(auditRows(treeHomeDir).length, rows.length, 'panel self-check 继续显式绕过审计');
  });
});
