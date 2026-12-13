import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendBinding, currentBinding, listBindings, appendActivity, listActivity, getThread, LEDGER_PATHS } from '#core/ledger.mjs';

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-ledger-'));
  const prev = process.env.AGENT_LINK_TREE_HOME;
  process.env.AGENT_LINK_TREE_HOME = home;
  t.after(() => {
    if (prev === undefined) delete process.env.AGENT_LINK_TREE_HOME;
    else process.env.AGENT_LINK_TREE_HOME = prev;
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return home;
}

test('绑定 append → 折叠最后一条；unbind 清空；prev 可追溯', async (t) => {
  tempHome(t);
  const a = await appendBinding({ nodeId: 'p:a', instance: 'win-sec', sessionId: 's1', sessionTitle: '会话一', who: 'u' });
  assert.equal(a.ok, true);
  assert.equal(currentBinding('p:a').sessionId, 's1');
  const b = await appendBinding({ nodeId: 'p:a', instance: 'win-main', sessionId: 's2', who: 'u' });
  assert.equal(b.binding.instance, 'win-main');
  assert.equal(currentBinding('p:a').instance, 'win-main');
  assert.deepEqual(listBindings().map((x) => x.nodeId), ['p:a']);
  const rows = fs.readFileSync(LEDGER_PATHS.bindingsPath(), 'utf8').trim().split('\n');
  assert.equal(rows.length, 2);
  assert.equal(JSON.parse(rows[1]).prev.sessionId, 's1');
  await appendBinding({ nodeId: 'p:a', action: 'unbind', who: 'u' });
  assert.equal(currentBinding('p:a'), null);
});

test('绑定参数校验：缺 nodeId/instance 拒绝，不写盘', async (t) => {
  const home = tempHome(t);
  assert.equal((await appendBinding({})).ok, false);
  assert.equal((await appendBinding({ nodeId: 'p:a' })).ok, false);
  assert.equal(fs.existsSync(path.join(home, 'ledger', 'bindings.jsonl')), false);
});

test('活动：线程归并、since 增量、文本截断', async (t) => {
  tempHome(t);
  const ins = await appendActivity({ nodeId: 'p:a', kind: 'instruction', from: 'console', to: { instance: 'win-sec', sessionId: 's1' }, text: 'x'.repeat(5000) });
  assert.equal(ins.ok, true);
  const th = ins.threadId;
  await appendActivity({ threadId: th, nodeId: 'p:a', kind: 'reply', from: 'win-sec', text: '收到' });
  await appendActivity({ nodeId: 'p:b', kind: 'action', actionId: 'wsindex.status', status: 'ok', result: { ok: true, summary: 'D: free 10G' } });

  const thread = getThread(th);
  assert.equal(thread.messages.length, 2);
  assert.equal(thread.messages[1].text, '收到');
  assert.ok(thread.messages[0].text.length <= 4097, '正文被截断');

  const all = listActivity({ nodeId: 'p:a' });
  assert.equal(all.messages.length, 2);
  assert.equal(all.messages[0].kind, 'instruction');
  const since = all.messages[0].seq;
  const inc = listActivity({ nodeId: 'p:a', since });
  assert.equal(inc.messages.length, 1);
  assert.equal(inc.nextSince, all.nextSince);
});

test('坏行跳过；并发 append 不丢行', async (t) => {
  const home = tempHome(t);
  await appendActivity({ nodeId: 'p:a', kind: 'status', text: 'seed' });
  fs.appendFileSync(LEDGER_PATHS.activityPath(), '{bad json\n');
  await Promise.all(Array.from({ length: 12 }, (_, i) => appendActivity({ nodeId: 'p:a', kind: 'status', text: 'n' + i })));
  const r = listActivity({ nodeId: 'p:a', limit: 50 });
  assert.equal(r.messages.length, 13);
  const raw = fs.readFileSync(path.join(home, 'ledger', 'activity.jsonl'), 'utf8').trim().split('\n');
  assert.equal(raw.length, 14, '12 并发 + seed + 坏行');
});

test('非法 kind 拒绝', async (t) => {
  tempHome(t);
  const r = await appendActivity({ nodeId: 'p:a', kind: 'oops' });
  assert.equal(r.ok, false);
});