// 接入对齐契约：久未醒的实例必须能一眼知道「这是哪次快照、我错过了什么、现在必须处理什么」。
// 这三项都从事实文件算出；取不到就是 null，不许用时间或印象补。
import test from 'node:test';
import assert from 'node:assert/strict';
import { snapshotFreshness, sinceSummary, attentionOf } from '#identity/align.mjs';

const now = Date.parse('2026-12-13T00:00:00.000Z');
const at = (h) => new Date(now - h * 3600000).toISOString();

test('asOf：快照年龄可算，缺字段就是 null', () => {
  const f = snapshotFreshness({ generatedAt: '2026-12-12T22:00:00.000Z', seq: 441, rev: 49, repo: { git: { head: 'abc' } } }, { now });
  assert.equal(f.generatedAt, '2026-12-12T22:00:00.000Z');
  assert.equal(f.ageMs, 2 * 3600000);
  assert.equal(f.seq, 441);
  assert.equal(f.gitHead, 'abc');

  assert.deepEqual(snapshotFreshness(null, { now }), { generatedAt: null, ageMs: null, seq: null, rev: null, gitHead: null });
  assert.equal(snapshotFreshness({ generatedAt: 'not-a-date' }, { now }).ageMs, null);
});

test('since：按上次登记时间切出增量，含类型分布与提交数', () => {
  const s = sinceSummary({
    sinceAt: at(10),
    entries: [
      { at: at(20), type: 'task' },            // 上次登记之前
      { at: at(8), type: 'task' },             // 之后
      { at: at(4), type: 'artifact' },         // 之后
    ],
    commits: ['aaa one', 'bbb two'],
  });
  assert.equal(s.at, new Date(now - 10 * 3600000).toISOString());
  assert.equal(s.entriesAdded, 2);
  assert.equal(s.entriesTotal, 3);
  assert.deepEqual(s.byType, { task: 1, artifact: 1 });
  assert.equal(s.commits.length, 2);
});

test('since：没有上次登记时间就明说不知道，不拿"现在"充数', () => {
  const s = sinceSummary({ sinceAt: null, entries: [{ at: at(1) }] });
  assert.equal(s.at, null);
  assert.equal(s.entriesAdded, null);
  assert.equal(s.entriesTotal, 1);
});

test('attention：未收口分 72h/720h 两档，未读与过期项目并列', () => {
  const tree = {
    nodes: [
      { id: 't:1', type: 'task', status: 'running', updatedAt: at(1) },
      { id: 't:2', type: 'task', status: 'running', updatedAt: at(100) },
      { id: 't:3', type: 'task', status: 'running', updatedAt: at(1100) },
      { id: 't:4', type: 'task', status: 'done', updatedAt: at(5000) },
    ],
  };
  const a = attentionOf(tree, { now, unread: 3, staleProjects: ['p:a', 'p:b'] });
  assert.equal(a.runningCount, 3);
  assert.equal(a.overdue.length, 2);
  assert.equal(a.criticalCount, 1);
  assert.equal(a.overdue[0].id, 't:3', '最久的排最前');
  assert.equal(a.unread, 3);
  assert.equal(a.staleProjects.length, 2);
  assert.ok(a.summary.some((s) => /未收口/.test(s)));
  assert.ok(a.summary.some((s) => /未读/.test(s)));
});

test('attention：一切正常时 summary 为空，不制造噪音', () => {
  const a = attentionOf({ nodes: [{ id: 't:1', type: 'task', status: 'running', updatedAt: at(1) }] }, { now });
  assert.equal(a.overdue.length, 0);
  assert.equal(a.criticalCount, 0);
  assert.deepEqual(a.summary, []);
});
