// test/file-events.test.mjs —— P0 交付面：Agent 专属根声明 + 文件变更 manifest 账本。
// 全部落在临时 TREE_HOME / 临时 roots 清单上：不碰真 tree.json、不碰每日索引、不扫真实根。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ACTIONS, BATCH_STATUSES, DEFAULT_AGENT_ROOTS_CONFIG, ROOT_POLICIES,
  agentRootsConfigPath, beginBatch, batchesPath, endBatch, eventsPath,
  loadAgentRoots, readBatches, readEvents, recordFileEvent, sweepInterruptedBatches,
} from '#tree/file-events.mjs';

const SHA_A = 'a'.repeat(64);
const SESSION = { sessionId: '2d699a87-6e08-49fe-913b-46b6e93ec6a4', authorityEndpointId: 'efd4d55d-dfe2-4092-99da-11ebc4e6313e' };
const AGENT = { agentId: 'worker-agent-link-p0', instance: 'win-sec' };
const err = (r) => JSON.stringify(r.error || { ok: r.ok });

function tempTree(t, prefix = 'agent-link-p0-tree-') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const prev = process.env.AGENT_LINK_TREE_HOME;
  process.env.AGENT_LINK_TREE_HOME = home;
  t.after(() => {
    if (prev === undefined) delete process.env.AGENT_LINK_TREE_HOME;
    else process.env.AGENT_LINK_TREE_HOME = prev;
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* 临时区已清 */ }
  });
  return home;
}

/** 临时根清单：root-a（材料）/ root-b（草稿）/ outside（故意不在任何批次声明里）。 */
function fixture(t, home) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-p0-roots-'));
  t.after(() => { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* 临时区已清 */ } });
  const rootA = path.join(base, 'root-a');
  const rootB = path.join(base, 'root-b');
  const outside = path.join(base, 'outside');
  const deep = path.join(rootA, 'deep');
  for (const d of [rootA, rootB, outside, deep]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(rootA, 'a.md'), '# a\n');
  const rootsConfig = path.join(base, 'agent-roots.json');
  fs.writeFileSync(rootsConfig, `${JSON.stringify({
    version: 1,
    roots: [
      { id: 'root-a', path: rootA, policy: 'material', note: '材料根' },
      { id: 'root-b', path: rootB, policy: 'scratch' },
      { id: 'outside', path: outside, policy: 'material' },
    ],
  }, null, 2)}\n`);
  return { base, rootA, rootB, outside, deep, rootsConfig, home };
}

const fx = (t) => fixture(t, tempTree(t));

const open = (f, extra = {}) => beginBatch({
  agentRef: AGENT, sessionRef: SESSION, taskId: 't:p0', roots: ['root-a'],
  rootsConfig: f.rootsConfig, home: f.home, ...extra,
});

const opened = async (f, extra) => {
  const r = await open(f, extra);
  assert.equal(r.ok, true, err(r));
  return r;
};

const readLines = (file) => {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()); } catch { return []; }
};

/** 把最后一行砍掉一截且不留换行：模拟写到一半进程没了。 */
function truncateTail(file, drop = 14) {
  const raw = fs.readFileSync(file, 'utf8');
  const body = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
  const idx = body.lastIndexOf('\n');
  const lastLine = body.slice(idx + 1);
  const keep = Math.max(1, lastLine.length - drop);
  fs.writeFileSync(file, `${idx >= 0 ? body.slice(0, idx + 1) : ''}${lastLine.slice(0, keep)}`);
}

test('P0 主流程：begin→record→end 落两本账本，关闭行带真实事件数', async (t) => {
  const f = fx(t);
  const b = await opened(f);
  assert.match(b.batchId, /^b\d{6}-[0-9a-f]{8}$/);
  assert.equal(b.batch.agentKey, `${AGENT.agentId}@${AGENT.instance}`);
  assert.deepEqual(b.batch.roots.map((r) => r.id), ['root-a']);
  assert.equal(b.batch.sessionRef.authorityEndpointId, SESSION.authorityEndpointId);

  const first = await recordFileEvent({ batchId: b.batchId, eventId: 'e-1', action: 'add', path: path.join(f.rootA, 'a.md'), bytes: 4, sha256: SHA_A, mtime: '2026-11-20T09:00:00.000Z', gitCommit: '26a533a' });
  assert.equal(first.ok, true, err(first));
  assert.equal(first.event.seq, 1);
  assert.equal(first.event.sessionId, SESSION.sessionId);
  assert.equal(first.event.taskId, 't:p0', '未显式给 taskId 时继承批次，仍写「显式可空」字段');
  assert.equal(first.event.rootId, 'root-a');
  assert.equal(first.event.policy, 'material');
  assert.equal(first.event.mtime, Date.parse('2026-11-20T09:00:00.000Z'), 'ISO mtime 归一成毫秒');

  const second = await recordFileEvent({ batchId: b.batchId, action: 'modify', path: path.join(f.rootA, 'b.md'), bytes: 9, taskId: null });
  assert.equal(second.ok, true, err(second));
  assert.equal(second.event.seq, 2, 'seq 单调递增');
  assert.equal(second.event.taskId, null, '显式传 null 就是把任务置空，不偷偷继承');
  assert.match(second.event.eventId, /^e\d{8}-[0-9a-f]{6}$/, '缺 eventId 时模块生成稳定形态');

  const e = await endBatch({ batchId: b.batchId, status: 'completed', evidenceRef: 'CC_work/tmp/agent-link-p0-manifest-20261120/status.json', home: f.home });
  assert.equal(e.ok, true, err(e));
  assert.equal(e.batch.eventCount, 2);
  assert.equal(e.batch.lastSeq, 2);
  assert.equal(e.batch.openSeq, 1);

  const list = readBatches({ home: f.home });
  assert.equal(list.batches.length, 1);
  assert.equal(list.batches[0].status, 'completed');
  assert.equal(list.batches[0].evidenceRef, 'CC_work/tmp/agent-link-p0-manifest-20261120/status.json');
  assert.equal(readEvents({ home: f.home, batchId: b.batchId }).events.length, 2);
  assert.deepEqual(fs.readdirSync(path.join(f.home, 'agent-file-events')), ['batches.jsonl', 'events.jsonl']);
  assert.equal(readLines(batchesPath(f.home)).length, 2, '一行开、一行关');
});

test('写面只有账本：不建 tree.json / entries.jsonl / .git / audit，TREE_HOME 不被撑脏', async (t) => {
  const f = fx(t);
  const b = await opened(f);
  await recordFileEvent({ batchId: b.batchId, eventId: 'e-x', action: 'add', path: path.join(f.rootA, 'new.md') });
  await endBatch({ batchId: b.batchId, status: 'partial', reason: '部分完成', home: f.home });
  for (const name of ['tree.json', 'entries.jsonl', 'README.md', '.git', 'audit.jsonl', 'approvals.json']) {
    assert.equal(fs.existsSync(path.join(f.home, name)), false, `不该出现 ${name}`);
  }
  assert.deepEqual(fs.readdirSync(f.home), ['agent-file-events'], 'TREE_HOME 下只多出账本目录（.lock 已释放）');
});

test('未传 home 时按 treeHome() 解析（含 AGENT_LINK_TREE_HOME 覆盖）', async (t) => {
  const home = tempTree(t);
  const f = fixture(t, home);
  const b = await beginBatch({ agentRef: AGENT, sessionRef: SESSION, roots: ['root-a'], rootsConfig: f.rootsConfig });
  assert.equal(b.ok, true, err(b));
  assert.equal(b.home, path.resolve(home));
  assert.equal(fs.existsSync(path.join(home, 'agent-file-events', 'batches.jsonl')), true);
  assert.equal(batchesPath(), path.join(path.resolve(home), 'agent-file-events', 'batches.jsonl'));
  assert.equal(readBatches().batches.length, 1, '只读侧同样默认落 treeHome()');
});

test('根外路径一律拒绝：根外 / 相对 / ".." / NUL，根内新文件放行', async (t) => {
  const f = fx(t);
  const b = await opened(f);
  const out = await recordFileEvent({ batchId: b.batchId, eventId: 'e-out', action: 'add', path: path.join(f.outside, 'leak.md') });
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'PATH_OUTSIDE_ROOT');
  const rel = await recordFileEvent({ batchId: b.batchId, action: 'add', path: 'root-a/a.md' });
  assert.equal(rel.error.code, 'PATH_NOT_ABSOLUTE');
  const up = await recordFileEvent({ batchId: b.batchId, action: 'add', path: `${f.rootA}${path.sep}..${path.sep}outside${path.sep}x.md` });
  assert.equal(up.error.code, 'PATH_DOTDOT_REJECTED');
  const collapsed = await recordFileEvent({ batchId: b.batchId, action: 'add', path: path.join(f.rootA, '..', 'outside', 'x.md') });
  assert.equal(collapsed.error.code, 'PATH_OUTSIDE_ROOT', '被 path.join 折好的 ".." 也逃不出包含性检查');
  const nul = await recordFileEvent({ batchId: b.batchId, action: 'add', path: `${path.join(f.rootA, 'x')}\u0000.md` });
  assert.equal(nul.error.code, 'PATH_INVALID');
  const inRoot = await recordFileEvent({ batchId: b.batchId, action: 'add', path: path.join(f.deep, 'still-to-come.md'), bytes: 1 });
  assert.equal(inRoot.ok, true, err(inRoot));
  assert.equal(readEvents({ home: f.home }).events.length, 1, '被拒的四条一条都没写');
});

test('批次根在 begin 时冻结：清单后来扩权也管不到已开的批次', async (t) => {
  const f = fx(t);
  const b = await opened(f);
  const widened = await recordFileEvent({ batchId: b.batchId, action: 'add', path: path.join(f.rootB, 'x.md') });
  assert.equal(widened.ok, false);
  assert.equal(widened.error.code, 'PATH_OUTSIDE_ROOT', 'root-b 在清单里但没进本批次 → 仍然越权');
  fs.writeFileSync(f.rootsConfig, `${JSON.stringify({ version: 1, roots: [{ id: 'root-a', path: f.rootA, policy: 'material' }] }, null, 2)}\n`);
  const stillOk = await recordFileEvent({ batchId: b.batchId, action: 'add', path: path.join(f.rootA, 'still.md') });
  assert.equal(stillOk.ok, true, err(stillOk), '记账只看批次快照，不看现读清单');
});

test('junction / symlink 挡在根外：真实路径才进 manifest', async (t) => {
  const f = fx(t);
  const linkOut = path.join(f.rootA, 'link-out');
  let kind = null;
  for (const candidate of ['junction', 'dir']) {
    try { fs.symlinkSync(f.outside, linkOut, candidate); kind = candidate; break; } catch { /* 换下一种 */ }
  }
  if (!kind) { t.skip('本机建不出 symlink/junction（无开发者模式/权限），逃逸面由 PATH_DOTDOT + 包含性覆盖'); return; }
  const b = await opened(f);
  const esc = await recordFileEvent({ batchId: b.batchId, action: 'add', path: path.join(linkOut, 'x.md') });
  assert.equal(esc.ok, false, `${kind} 逃逸必须被拒`);
  assert.equal(esc.error.code, 'PATH_REPARSE_SEGMENT');
  const linkIn = path.join(f.rootA, 'link-in');
  try { fs.symlinkSync(f.deep, linkIn, kind === 'junction' ? 'junction' : 'dir'); } catch { /* 根内链接面单独跳过 */ }
  if (kind === 'dir' ? fs.existsSync(linkIn) : fs.existsSync(linkIn)) {
    const inner = await recordFileEvent({ batchId: b.batchId, action: 'add', path: path.join(linkIn, 'x.md') });
    assert.equal(inner.error.code, 'PATH_REPARSE_SEGMENT', '根内链接也让记录的含义随链接目标漂，manifest 只认真实路径');
  }
});

test('第二道闸：lstat 认不出的链接也要被 realpath 拦住', async (t) => {
  const f = fx(t);
  const linkOut = path.join(f.rootA, 'blind-link');
  let kind = null;
  for (const candidate of ['junction', 'dir']) {
    try { fs.symlinkSync(f.outside, linkOut, candidate); kind = candidate; break; } catch { /* 换下一种 */ }
  }
  if (!kind) { t.skip('本机建不出链接目标'); return; }
  const b = await opened(f);
  const realLstat = fs.lstatSync;
  fs.lstatSync = (p, ...rest) => {
    const st = realLstat(p, ...rest);
    // 模拟「libuv 没把它标成 symlink」的读法：逐段闸门失明，只剩 realpath 复核。
    if (String(p).replace(/\\/g, '/').toLowerCase() === String(linkOut).replace(/\\/g, '/').toLowerCase()) return { isSymbolicLink: () => false };
    return st;
  };
  try {
    const esc = await recordFileEvent({ batchId: b.batchId, action: 'add', path: path.join(linkOut, 'x.md') });
    assert.equal(esc.ok, false);
    assert.equal(esc.error.code, 'PATH_REALPATH_ESCAPE', err(esc));
  } finally {
    fs.lstatSync = realLstat;
  }
});

test('eventId 幂等：同载荷重放只留一条，换载荷复用 ID 报冲突', async (t) => {
  const f = fx(t);
  const b = await opened(f);
  const args = { batchId: b.batchId, eventId: 'e-same', action: 'add', path: path.join(f.rootA, 'a.md'), bytes: 4, sha256: SHA_A };
  const one = await recordFileEvent(args);
  const two = await recordFileEvent(args);
  assert.equal(one.ok, true, err(one));
  assert.equal(two.ok, true, err(two));
  assert.equal(two.deduped, true);
  assert.equal(two.event.seq, one.event.seq, '重放不产生新 seq');
  assert.equal(readEvents({ home: f.home }).events.length, 1);
  assert.equal(readLines(eventsPath(f.home)).length, 1);
  const clash = await recordFileEvent({ ...args, bytes: 5 });
  assert.equal(clash.ok, false);
  assert.equal(clash.error.code, 'EVENT_ID_CONFLICT');
  const moved = await recordFileEvent({ ...args, path: path.join(f.rootA, 'z.md') });
  assert.equal(moved.error.code, 'EVENT_ID_CONFLICT');
  assert.equal(readEvents({ home: f.home }).events.length, 1, '冲突不写盘');
  const otherBatch = await opened(f);
  const sameIdOtherBatch = await recordFileEvent({ ...args, batchId: otherBatch.batchId });
  assert.equal(sameIdOtherBatch.ok, true, err(sameIdOtherBatch), '幂等域是「同一批次内同 eventId」');
});

test('身份闸门：anonymous / 缺字段 / 自报 batchId 全部拒收且不留字节', async (t) => {
  const f = fx(t);
  const cases = [
    [{ agentRef: { agentId: 'anonymous', instance: 'win-sec' } }, 'AGENT_REF_ANONYMOUS'],
    [{ agentRef: { agentId: 'UNKNOWN', instance: 'win-sec' } }, 'AGENT_REF_ANONYMOUS'],
    [{ agentRef: { agentId: '   ', instance: 'win-sec' } }, 'AGENT_REF_INVALID'],
    [{ agentRef: { agentId: 'worker-1' } }, 'AGENT_REF_INVALID'],
    [{ agentRef: { agentId: 'worker-1', instance: 'unknown' } }, 'AGENT_REF_ANONYMOUS'],
    [{ agentRef: 'worker-1@win-sec' }, 'AGENT_REF_INVALID'],
    [{ agentRef: { agentId: 'worker-1', instance: 'win-sec', token: 'Bearer abc' } }, 'AGENT_REF_FIELD_NOT_ALLOWED'],
    [{ agentRef: { agentId: 'worker 1!', instance: 'win-sec' } }, 'AGENT_REF_INVALID'],
    [{ agentRef: { agentId: 'worker-1', instance: 'win-sec' }, sessionRef: { sessionId: 'anonymous' } }, 'SESSION_REF_ANONYMOUS'],
    [{ agentRef: { agentId: 'worker-1', instance: 'win-sec' }, sessionRef: {} }, 'SESSION_REF_INVALID'],
    [{ agentRef: { agentId: 'worker-1', instance: 'win-sec' }, sessionRef: { sessionId: 's-1', apiKey: 'x' } }, 'SESSION_REF_FIELD_NOT_ALLOWED'],
    [{ agentRef: { agentId: 'worker-1', instance: 'win-sec' }, sessionRef: { sessionId: 's-1' }, taskId: 'a\u0000b' }, 'TASK_ID_INVALID'],
  ];
  for (const [patch, code] of cases) {
    const r = await beginBatch({ agentRef: AGENT, sessionRef: SESSION, roots: ['root-a'], rootsConfig: f.rootsConfig, home: f.home, ...patch });
    assert.equal(r.ok, false, JSON.stringify(patch));
    assert.equal(r.error.code, code, JSON.stringify(patch));
  }
  const selfReported = await beginBatch({ agentRef: AGENT, sessionRef: SESSION, roots: ['root-a'], rootsConfig: f.rootsConfig, home: f.home, batchId: 'i-decided-my-own-id' });
  assert.equal(selfReported.error.code, 'BEGIN_FIELD_NOT_ALLOWED', 'batchId 只能由模块生成');
  assert.equal(readBatches({ home: f.home }).missing, true, '被拒的 begin 一个字节都不写');
  assert.equal(fs.existsSync(f.home), true);
  assert.deepEqual(fs.readdirSync(f.home), [], 'TREE_HOME 里连目录都没多出来');
});

test('授权目录：未声明的根、空根、把路径当根报成未授权', async (t) => {
  const f = fx(t);
  const undeclared = await beginBatch({ agentRef: AGENT, sessionRef: SESSION, roots: ['nope'], rootsConfig: f.rootsConfig, home: f.home });
  assert.equal(undeclared.error.code, 'ROOT_NOT_DECLARED');
  const empty = await beginBatch({ agentRef: AGENT, sessionRef: SESSION, roots: [], rootsConfig: f.rootsConfig, home: f.home });
  assert.equal(empty.error.code, 'ROOTS_REQUIRED');
  const asPath = await beginBatch({ agentRef: AGENT, sessionRef: SESSION, roots: [f.rootA], rootsConfig: f.rootsConfig, home: f.home });
  assert.equal(asPath.error.code, 'ROOTS_INVALID', 'Agent 不能临时把自己想写的目录报成根');
  const inline = await beginBatch({ agentRef: AGENT, sessionRef: SESSION, roots: [{ id: 'root-a' }], rootsConfig: f.rootsConfig, home: f.home });
  assert.equal(inline.error.code, 'ROOTS_INVALID');
  const badConfig = await beginBatch({ agentRef: AGENT, sessionRef: SESSION, roots: ['root-a'], rootsConfig: path.join(f.base, 'missing.json'), home: f.home });
  assert.equal(badConfig.error.code, 'AGENT_ROOTS_UNREADABLE');
  const dupConfig = path.join(f.base, 'dup.json');
  fs.writeFileSync(dupConfig, JSON.stringify({ version: 1, roots: [{ id: 'root-a', path: f.rootA, policy: 'material' }, { id: 'root-a', path: f.rootB, policy: 'scratch' }] }));
  assert.equal(loadAgentRoots({ rootsConfig: dupConfig }).error.code, 'AGENT_ROOTS_DUPLICATE_ID');
  const badPolicy = path.join(f.base, 'bad-policy.json');
  fs.writeFileSync(badPolicy, JSON.stringify({ version: 1, roots: [{ id: 'root-a', path: f.rootA, policy: 'forever' }] }));
  assert.equal(loadAgentRoots({ rootsConfig: badPolicy }).error.code, 'AGENT_ROOTS_INVALID');
});

test('tombstone 语义：delete 要说为什么，rename 必须给 oldPath 且 oldPath 也在根内', async (t) => {
  const f = fx(t);
  const b = await opened(f);
  const gone = path.join(f.rootA, 'a.md');
  assert.equal((await recordFileEvent({ batchId: b.batchId, action: 'delete', path: gone })).error.code, 'TOMBSTONE_REQUIRED');
  assert.equal((await recordFileEvent({ batchId: b.batchId, action: 'delete', path: gone, tombstone: true })).error.code, 'TOMBSTONE_REQUIRED', '布尔不算说明');
  assert.equal((await recordFileEvent({ batchId: b.batchId, action: 'rename', path: path.join(f.rootA, 'b.md') })).error.code, 'OLD_PATH_REQUIRED');
  assert.equal((await recordFileEvent({ batchId: b.batchId, action: 'modify', path: gone, tombstone: '不该出现' })).error.code, 'TOMBSTONE_NOT_ALLOWED');
  assert.equal((await recordFileEvent({ batchId: b.batchId, action: 'modify', path: gone, oldPath: path.join(f.rootA, 'z.md') })).error.code, 'OLD_PATH_NOT_ALLOWED');
  const del = await recordFileEvent({ batchId: b.batchId, eventId: 'e-del', action: 'delete', path: gone, tombstone: '批次收尾按纪律二清理', bytes: 4 });
  assert.equal(del.ok, true, err(del));
  assert.equal(del.event.tombstone, '批次收尾按纪律二清理');
  const ren = await recordFileEvent({ batchId: b.batchId, action: 'rename', path: path.join(f.rootA, 'b.md'), oldPath: gone });
  assert.equal(ren.ok, true, err(ren));
  const sameKey = (p) => String(p).replace(/\\/g, '/').toLowerCase();
  assert.equal(sameKey(ren.event.oldPath), sameKey(gone));
  assert.equal(path.basename(ren.event.oldPath), 'a.md');
  const renOut = await recordFileEvent({ batchId: b.batchId, action: 'rename', path: path.join(f.rootA, 'c.md'), oldPath: path.join(f.outside, 'x.md') });
  assert.equal(renOut.error.code, 'PATH_OUTSIDE_ROOT');
});

test('元数据闸门：action 白名单、字段白名单、bytes/sha256/gitCommit/mtime 格式', async (t) => {
  const f = fx(t);
  const b = await opened(f);
  assert.deepEqual([...ACTIONS], ['add', 'modify', 'delete', 'rename']);
  const bad = [
    [{ action: 'chmod' }, 'ACTION_NOT_ALLOWED'],
    [{ action: 'ADD' }, 'ACTION_NOT_ALLOWED'],
    [{ content: '文件正文绝不进 manifest' }, 'EVENT_FIELD_NOT_ALLOWED'],
    [{ secretToken: 'sk-xxx' }, 'EVENT_FIELD_NOT_ALLOWED'],
    [{ bytes: -1 }, 'BYTES_INVALID'],
    [{ bytes: '12' }, 'BYTES_INVALID'],
    [{ sha256: 'deadbeef' }, 'SHA256_INVALID'],
    [{ gitCommit: 'not-a-hash' }, 'GIT_COMMIT_INVALID'],
    [{ mtime: '昨天' }, 'MTIME_INVALID'],
    [{ mtime: -5 }, 'MTIME_INVALID'],
  ];
  for (const [patch, code] of bad) {
    const r = await recordFileEvent({ batchId: b.batchId, action: 'add', path: path.join(f.rootA, 'a.md'), ...patch });
    assert.equal(r.ok, false, JSON.stringify(patch));
    assert.equal(r.error.code, code, JSON.stringify(patch));
  }
  const noPath = await recordFileEvent({ batchId: b.batchId, action: 'add' });
  assert.equal(noPath.error.code, 'PATH_REQUIRED');
  const noBatch = await recordFileEvent({ batchId: 'b000999-deadbeef', action: 'add', path: path.join(f.rootA, 'a.md') });
  assert.equal(noBatch.error.code, 'BATCH_NOT_FOUND');
  const autoId = await recordFileEvent({ batchId: b.batchId, action: 'add', path: path.join(f.rootA, 'a.md') });
  assert.equal(autoId.ok, true, err(autoId));
  assert.equal(readEvents({ home: f.home }).events.length, 1, '只有合法那条落账');
});

test('关闭即终局：并发重复关闭只留一条，改口径报冲突，关闭后不再记账', async (t) => {
  const f = fx(t);
  const b = await opened(f);
  await recordFileEvent({ batchId: b.batchId, eventId: 'e-1', action: 'add', path: path.join(f.rootA, 'a.md') });
  const [c1, c2] = await Promise.all([
    endBatch({ batchId: b.batchId, status: 'completed', evidenceRef: 'ev-1', home: f.home }),
    endBatch({ batchId: b.batchId, status: 'completed', evidenceRef: 'ev-1', home: f.home }),
  ]);
  assert.equal(c1.ok, true, err(c1));
  assert.equal(c2.ok, true, err(c2));
  assert.notEqual(Boolean(c1.alreadyClosed), Boolean(c2.alreadyClosed), '并发重复关闭只有一条真写进去');
  const closes = readLines(batchesPath(f.home)).map((l) => JSON.parse(l)).filter((r) => r.kind === 'batch_close');
  assert.equal(closes.length, 1);
  const again = await endBatch({ batchId: b.batchId, status: 'completed', evidenceRef: 'ev-1', home: f.home });
  assert.equal(again.idempotent, true);
  const flip = await endBatch({ batchId: b.batchId, status: 'failed', home: f.home });
  assert.equal(flip.error.code, 'BATCH_CLOSE_CONFLICT');
  const late = await recordFileEvent({ batchId: b.batchId, action: 'add', path: path.join(f.rootA, 'late.md') });
  assert.equal(late.error.code, 'BATCH_CLOSED');
  const unknown = await endBatch({ batchId: b.batchId, status: 'done', home: f.home });
  assert.equal(unknown.error.code, 'STATUS_NOT_ALLOWED');
  assert.deepEqual([...BATCH_STATUSES], ['completed', 'partial', 'failed', 'interrupted']);
});

test('并发写多条事件：行不粘连、seq 不重号、eventId 不串', async (t) => {
  const f = fx(t);
  const b = await opened(f);
  const rs = await Promise.all([1, 2, 3, 4, 5].map((i) => recordFileEvent({
    batchId: b.batchId, eventId: `e-${i}`, action: 'add', path: path.join(f.rootA, `f${i}.md`), bytes: i,
  })));
  assert.ok(rs.every((r) => r.ok), JSON.stringify(rs.map((r) => r.error || r.ok)));
  const rows = readLines(eventsPath(f.home)).map((l) => JSON.parse(l));
  assert.equal(rows.length, 5);
  assert.deepEqual(rows.map((r) => r.seq).sort((x, y) => x - y), [1, 2, 3, 4, 5]);
  assert.deepEqual(rows.map((r) => r.eventId).sort(), ['e-1', 'e-2', 'e-3', 'e-4', 'e-5']);
  assert.equal(readEvents({ home: f.home }).corrupt.length, 0, '并发写没留下坏行');
});

test('坏行可识别：半行 / 缺哈希 / 改过一个字节，分别标出不静默丢', async (t) => {
  const f = fx(t);
  const b = await opened(f);
  await recordFileEvent({ batchId: b.batchId, eventId: 'e-1', action: 'add', path: path.join(f.rootA, 'a.md'), bytes: 4 });
  await recordFileEvent({ batchId: b.batchId, eventId: 'e-2', action: 'modify', path: path.join(f.rootA, 'a.md'), bytes: 5 });
  const file = eventsPath(f.home);
  truncateTail(file);

  const half = readEvents({ home: f.home });
  assert.equal(half.tailTruncated, true);
  assert.equal(half.corrupt.length, 1);
  assert.equal(half.corrupt[0].reason, 'unparsable');
  assert.deepEqual(half.events.map((e) => e.eventId), ['e-1'], '好行照读，坏行只标不丢');

  const after = await recordFileEvent({ batchId: b.batchId, eventId: 'e-3', action: 'add', path: path.join(f.rootA, 'c.md'), bytes: 6 });
  assert.equal(after.ok, true, err(after));
  assert.equal(after.repairedTruncatedTail, true, '补换行动作如实回报');
  const glued = readEvents({ home: f.home });
  assert.equal(glued.corrupt.length, 1);
  assert.equal(glued.tailTruncated, false);
  assert.deepEqual(glued.events.map((e) => e.eventId), ['e-1', 'e-3']);
  assert.ok(!glued.corrupt[0].raw.includes('e-3'), '新记录没被粘到半行尾巴上');
  assert.ok(glued.events[1].seq > 2, `坏行让出 seq：e-3 的 seq=${glued.events[1].seq} 不与被截断行撞号`);

  fs.appendFileSync(file, '{"v":1,"seq":77,"batchId":"handcrafted"}\n');
  const noHash = readEvents({ home: f.home });
  assert.ok(noHash.corrupt.some((c) => c.reason === 'missing-hash'), '手工伪造的无哈希行要被认出来');

  const lines = readLines(file);
  const target = lines.find((l) => l.includes('"eventId":"e-1"'));
  fs.writeFileSync(file, `${lines.map((l) => (l === target ? l.replace('"action":"add"', '"action":"delete"') : l)).join('\n')}\n`);
  const tampered = readEvents({ home: f.home });
  assert.ok(tampered.corrupt.some((c) => c.reason === 'hash-mismatch'), '事后改一个字节 → hash-mismatch');
  assert.ok(!tampered.events.some((e) => e.eventId === 'e-1'), '被改的行不再当可信事件返回');
});

test('重启没收尾的批次：sweep 标 interrupted（带真实事件数），标完照样不能重开', async (t) => {
  const f = fx(t);
  const left = await opened(f, { idempotencyKey: 'task-agent-link-p0-20261120' });
  const done = await opened(f, { idempotencyKey: 'other-task-20261120' });
  await recordFileEvent({ batchId: left.batchId, action: 'add', path: path.join(f.rootA, 'a.md') });
  await endBatch({ batchId: done.batchId, status: 'completed', home: f.home });

  const swept = await sweepInterruptedBatches({ home: f.home, reason: 'worker 重启时批次还开着' });
  assert.deepEqual(swept.interrupted, [left.batchId]);
  assert.equal(readBatches({ home: f.home, status: 'open' }).batches.length, 0);
  const closed = readBatches({ home: f.home, batchId: left.batchId }).batches[0];
  assert.equal(closed.status, 'interrupted');
  assert.equal(closed.close.reason, 'worker 重启时批次还开着');
  assert.equal(closed.close.eventCount, 1, '被中断的批次照实记事件数，不伪造完成');
  const reopen = await recordFileEvent({ batchId: left.batchId, action: 'add', path: path.join(f.rootA, 'later.md') });
  assert.equal(reopen.error.code, 'BATCH_CLOSED');
  const twice = await sweepInterruptedBatches({ home: f.home });
  assert.deepEqual(twice.interrupted, [], '已经终局的批次不再动');
  assert.equal(readBatches({ home: f.home }).stats.rows, 4, 'open×2 + completed close×1 + interrupted close×1');
});

test('beginBatch 幂等键：同 key 重放返回同一批次且只留一条 open', async (t) => {
  const f = fx(t);
  const one = await opened(f, { idempotencyKey: 'batch-key-1' });
  const two = await opened(f, { idempotencyKey: 'batch-key-1' });
  assert.equal(two.idempotent, true);
  assert.equal(two.batchId, one.batchId);
  assert.equal(two.batch.seq, one.batch.seq);
  const three = await opened(f, { idempotencyKey: 'batch-key-2' });
  assert.notEqual(three.batchId, one.batchId);
  const noKey1 = await opened(f);
  const noKey2 = await opened(f);
  assert.notEqual(noKey1.batchId, noKey2.batchId, '不给幂等键就是新批次');
  assert.equal(readLines(batchesPath(f.home)).length, 4);
  assert.equal(readBatches({ home: f.home }).stats.open, 4);
  assert.ok(Number(one.batchId.slice(1, 7)) < Number(three.batchId.slice(1, 7)), 'batchId 内嵌 seq 单调');
  await endBatch({ batchId: one.batchId, status: 'completed', evidenceRef: 'ev-1', home: f.home });
  const afterClose = await open(f, { idempotencyKey: 'batch-key-1' });
  assert.equal(afterClose.idempotent, true);
  assert.equal(afterClose.batchId, one.batchId);
  assert.equal(afterClose.status, 'completed');
  assert.equal(afterClose.closed, true, '幂等重放要摆出「已关闭」，不能让调用方以为拿到活批次');
  const badKey = await open(f, { idempotencyKey: 'anonymous' });
  assert.equal(badKey.error.code, 'IDEMPOTENCY_KEY_INVALID');
});

test('只读查询：不开锁、不建目录、能过滤、限量返回并如实标截断', async (t) => {
  const f = fx(t);
  const nowhere = path.join(f.base, 'never-created');
  const empty = readEvents({ home: nowhere });
  assert.equal(empty.ok, true);
  assert.equal(empty.missing, true);
  assert.equal(readBatches({ home: nowhere }).missing, true);
  assert.equal(fs.existsSync(nowhere), false, '只读查询不凭空建 TREE_HOME');

  const b = await opened(f);
  await recordFileEvent({ batchId: b.batchId, eventId: 'e-1', action: 'add', path: path.join(f.rootA, 'a.md') });
  await recordFileEvent({ batchId: b.batchId, eventId: 'e-2', action: 'delete', path: path.join(f.rootA, 'a.md'), tombstone: '清理' });
  const capped = readEvents({ home: f.home, batchId: b.batchId, limit: 1 });
  assert.equal(capped.stats.matched, 2);
  assert.equal(capped.events.length, 1);
  assert.equal(capped.truncated, true);
  assert.equal(readEvents({ home: f.home, action: 'delete' }).events.length, 1);
  assert.equal(readEvents({ home: f.home, afterSeq: 1 }).events.length, 1);
  assert.equal(readEvents({ home: f.home, eventId: 'e-1' }).events[0].action, 'add');
  assert.equal(readEvents({ home: f.home, batchId: 'b000009-nope' }).events.length, 0);
  const batches = readBatches({ home: f.home });
  assert.equal(batches.corrupt.length, 0);
  assert.equal(batches.batches[0].agentRef.agentId, AGENT.agentId);
  assert.equal(batches.batches[0].taskId, 't:p0');
  assert.equal(batches.batches[0].eventCount, null, '未关闭时事件数不编造');
});

test('不扫真实根：清单解析零 fs 调用，记账期间也没碰过任何一个真实根', async (t) => {
  const names = ['lstatSync', 'statSync', 'realpathSync', 'readdirSync', 'openSync', 'existsSync'];
  const calls = [];
  const orig = {};
  for (const name of names) {
    orig[name] = fs[name];
    fs[name] = (...args) => { calls.push(String(args[0])); return orig[name].apply(fs, args); };
  }
  t.after(() => { for (const name of names) fs[name] = orig[name]; });

  const real = loadAgentRoots({ rootsConfig: DEFAULT_AGENT_ROOTS_CONFIG });
  assert.equal(real.ok, true, err(real));
  assert.equal(calls.length, 0, '读声明根清单不 stat 任何目录，也不扫盘');

  const f = fx(t);
  const b = await opened(f);
  await recordFileEvent({ batchId: b.batchId, action: 'add', path: path.join(f.rootA, 'a.md'), bytes: 4 });
  await endBatch({ batchId: b.batchId, status: 'completed', home: f.home });
  assert.ok(calls.length > 0, '探针确实在拦（否则上一条断言是假的）');
  const key = (p) => p.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
  const realKeys = real.roots.map((r) => key(r.path));
  const touched = calls.map(key).filter((p) => realKeys.some((r) => p === r || p.startsWith(`${r}/`)));
  assert.deepEqual(touched, [], `记账期间碰过真实声明根：${touched.join(' , ')}`);
});

test('别名根：manifest 记 realpath 归一后的真实路径，不记调用方拼的链接前缀', async (t) => {
  const f = fx(t);
  const alias = path.join(f.base, 'alias-to-root-a');
  let kind = null;
  for (const candidate of ['junction', 'dir']) {
    try { fs.symlinkSync(f.rootA, alias, candidate); kind = candidate; break; } catch { /* 换下一种 */ }
  }
  if (!kind) { t.skip('本机建不出根以上的链接别名，别名面无法构造'); return; }
  const aliasConfig = path.join(f.base, 'alias-roots.json');
  fs.writeFileSync(aliasConfig, JSON.stringify({ version: 1, roots: [{ id: 'via-alias', path: alias, policy: 'material' }] }));
  const b = await beginBatch({ agentRef: AGENT, sessionRef: SESSION, roots: ['via-alias'], rootsConfig: aliasConfig, home: f.home });
  assert.equal(b.ok, true, err(b));
  const viaAlias = await recordFileEvent({ batchId: b.batchId, eventId: 'e-alias', action: 'add', path: path.join(alias, 'a.md'), bytes: 4 });
  assert.equal(viaAlias.ok, true, err(viaAlias));
  const sameFile = path.join(f.rootA, 'a.md').replace(/\\/g, '/').toLowerCase();
  assert.equal(viaAlias.event.path.replace(/\\/g, '/').toLowerCase(), sameFile, `记的应是真实路径，收到 ${viaAlias.event.path}`);
  assert.ok(!viaAlias.event.path.replace(/\\/g, '/').toLowerCase().includes('alias-to-root-a'), '别名前缀不留在账本上');
  const replay = await recordFileEvent({ batchId: b.batchId, eventId: 'e-alias', action: 'add', path: path.join(alias, 'a.md'), bytes: 4 });
  assert.equal(replay.deduped, true, '同一文件的别名写法收敛成同一载荷');
});

test('交付物 config/agent-roots.json：8 个显式根、id 唯一、policy 合法、锚点与本机映射一致', (t) => {
  const prev = process.env.AGENT_LINK_AGENT_ROOTS;
  delete process.env.AGENT_LINK_AGENT_ROOTS;
  t.after(() => { if (prev !== undefined) process.env.AGENT_LINK_AGENT_ROOTS = prev; });
  assert.equal(agentRootsConfigPath({}), path.resolve(DEFAULT_AGENT_ROOTS_CONFIG), 'env 未设时回落到仓库内清单');
  process.env.AGENT_LINK_AGENT_ROOTS = path.join(os.tmpdir(), 'elsewhere.json');
  assert.equal(agentRootsConfigPath({}), path.resolve(path.join(os.tmpdir(), 'elsewhere.json')), 'env 可指向别的清单（测试夹具用）');
  assert.equal(agentRootsConfigPath({ rootsConfig: DEFAULT_AGENT_ROOTS_CONFIG }), path.resolve(DEFAULT_AGENT_ROOTS_CONFIG), '显式参数优先于 env');
  delete process.env.AGENT_LINK_AGENT_ROOTS;

  const r = loadAgentRoots({ rootsConfig: DEFAULT_AGENT_ROOTS_CONFIG });
  assert.equal(r.ok, true, err(r));
  assert.equal(r.roots.length, 8, 'P0 只声明派单点名的 8 个根，不多不少');
  assert.equal(new Set(r.roots.map((x) => x.id)).size, 8, '根 id 唯一');
  assert.equal(new Set(r.roots.map((x) => x.path.toLowerCase())).size, 8, '根目录不重复');

  const ccWork = path.resolve(DEFAULT_AGENT_ROOTS_CONFIG, '..', '..', '..');
  const wanted = ['agent-link', 'handover', 'tmp', 'reverse-20261101'].map((rel) => path.resolve(ccWork, rel).toLowerCase().replace(/\\/g, '/'));
  const resolved = r.roots.map((x) => x.path.toLowerCase().replace(/\\/g, '/'));
  for (const w of wanted) assert.ok(resolved.includes(w), `锚点解析要覆盖 ${w}`);

  const byBase = new Map(r.roots.map((x) => [path.basename(String(x.declaredPath)).toLowerCase(), x]));
  for (const name of ['qoderwake', 'd-temp-archive-20261120', 'd-archive-20261120', '.agent-link']) {
    assert.ok(byBase.has(name), `清单里要有 ${name}`);
    assert.ok(ROOT_POLICIES.includes(byBase.get(name).policy));
    assert.ok(path.isAbsolute(byBase.get(name).declaredPath));
  }
  const homeRoot = byBase.get('.agent-link');
  const agentHome = path.resolve(process.env.AGENT_LINK_HOME || path.join(os.homedir(), '.agent-link')).toLowerCase().replace(/\\/g, '/');
  assert.equal(homeRoot.path.toLowerCase().replace(/\\/g, '/'), agentHome, 'agent-home 根按 env/默认家目录解析，不写死用户名');
  for (const root of r.roots) {
    assert.ok(ROOT_POLICIES.includes(root.policy), `${root.id} 的 policy 非法`);
    assert.ok(path.isAbsolute(root.path), `${root.id} 解析后必须是绝对路径`);
  }
  assert.deepEqual(r.roots.filter((x) => x.pathDrift && x.id !== 'agent-home').map((x) => x.id), [], '锚点与本机 path 一致，漂移只在 agent-home 允许');
});

test('授权目录：重叠根取最长前缀，不依赖声明顺序', async () => {
  const { pickRoot } = await import('#tree/file-events.mjs');
  const root = path.parse(process.cwd()).root;   // Windows: D:/
  const parent = path.join(root, 'w');
  const child = path.join(parent, 'tmp');
  const roots = [
    { id: 'parent', path: parent, policy: 'material' },
    { id: 'child', path: child, policy: 'scratch' },
  ];
  const inChild = path.join(child, 'a.txt');
  const inParent = path.join(parent, 'b.txt');
  const outside = path.join(root, 'other', 'c.txt');

  assert.equal(pickRoot(inChild, roots).id, 'child', '子根赢：父根排在前面也不能吞');
  assert.equal(pickRoot(inChild, roots).policy, 'scratch', '拿到的是细根的策略');
  assert.equal(pickRoot(inParent, roots).id, 'parent');
  assert.equal(pickRoot(outside, roots), null, '都不在就 null，不就近猜');

  const reversed = [...roots].reverse();
  assert.equal(pickRoot(inChild, reversed).id, 'child', '调换顺序结果不变');
});
