import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { actionsForNode, runAction } from '#ops/node-actions.mjs';

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-actions-'));
  const prev = process.env.AGENT_LINK_WSINDEX_HOME;
  process.env.AGENT_LINK_WSINDEX_HOME = home;
  t.after(() => {
    if (prev === undefined) delete process.env.AGENT_LINK_WSINDEX_HOME;
    else process.env.AGENT_LINK_WSINDEX_HOME = prev;
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return home;
}

function writeStatus(home, patch = {}) {
  const receipt = {
    status: 'ok', started: '2026-11-13 09:00:02', finished: '2026-11-13 09:04:48',
    files: 100, bytes: 2048, dupe_groups: 3, refs_rows: 9, readonly: true,
  };
  const runDir = path.join(home, 'runs', 'auto-test');
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'receipt.json'), JSON.stringify(receipt));
  const status = {
    status: 'ok', ts: '2026-11-13 09:04:48', run_id: 'auto-test',
    files: 100, bytes: 2048, dupe_groups: 3, refs_rows: 9, readonly: true,
    receipt: path.join(runDir, 'receipt.json'), ...patch,
  };
  fs.writeFileSync(path.join(home, 'last_status.json'), JSON.stringify(status));
  return { runDir, receipt };
}

test('磁盘卫生节点能列出只读动作', () => {
  const acts = actionsForNode({ id: 'p:磁盘卫生-disk-wsindex', title: '磁盘卫生（DISK / wsindex）' });
  assert.ok(acts.some((a) => a.id === 'wsindex.status'), JSON.stringify(acts));
  assert.equal(actionsForNode({ id: 'p:other', title: '别的项目' }).some((a) => a.id === 'wsindex.status'), false);
});

test('wsindex.status：读 last_status + receipt + D 盘容量，返回摘要', async (t) => {
  const home = tempHome(t);
  writeStatus(home);
  const r = await runAction('wsindex.status', { node: { id: 'p:磁盘卫生-disk-wsindex', title: '磁盘卫生' } });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(r.summary, /wsindex ok/);
  assert.equal(r.data.status.files, 100);
  assert.equal(r.data.receipt.dupe_groups, 3);
  assert.ok(r.data.disk, '带 D 盘容量');
  if (!r.data.disk.error) {
    assert.ok(r.data.disk.totalBytes > 0);
    assert.ok(r.data.disk.freeBytes >= 0);
  }
});

test('缺 last_status 时如实失败，不伪造', async (t) => {
  tempHome(t);
  const r = await runAction('wsindex.status', { node: { id: 'p:磁盘卫生-disk-wsindex', title: '磁盘卫生' } });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'NO_STATUS');
});

test('receipt 指向 home 外 → 忽略并回退 runs 最新', async (t) => {
  const home = tempHome(t);
  writeStatus(home, { receipt: 'C:/outside/secret.json' });
  const r = await runAction('wsindex.status', { node: { id: 'p:磁盘卫生-disk-wsindex', title: '磁盘卫生' } });
  assert.equal(r.ok, true);
  assert.ok(r.data.receipt);
  assert.equal(r.data.receipt.dupe_groups, 3);
});

test('未知动作 / 不属于该节点的动作 → 结构化拒绝', async (t) => {
  tempHome(t);
  assert.equal((await runAction('nope')).error.code, 'UNKNOWN_ACTION');
  const r = await runAction('wsindex.status', { node: { id: 'p:other', title: '别的' } });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'ACTION_NOT_FOR_NODE');
});