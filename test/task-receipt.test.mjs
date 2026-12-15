// 收口回执的内容判定：任务 done/failed 时给派单方一封信。
// 2026-12-14：用户要求「失败/完成要能自动发到我这边」，不再靠人盯面板。
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTaskReceipt } from '#core/task-receipt.mjs';

const actor = { name: 'win-main' };

test('回执：done 发给派单方，带产物与 msgId', () => {
  const r = buildTaskReceipt({
    id: 'p:x/i:1/t:7', title: '上传仓库', status: 'done',
    createdBy: 'workbuddy', assignee: 'win-main', artifacts: ['out/upload.log'],
  }, actor);
  assert.ok(r, '终态应生成回执');
  assert.equal(r.to, 'workbuddy');
  assert.equal(r.msgId, 'receipt-task-p:x/i:1/t:7-done');
  assert.match(r.text, /完成/);
  assert.match(r.text, /out\/upload\.log/);
});

test('回执：failed 必须带原因，原因进正文', () => {
  const r = buildTaskReceipt({
    id: 't:8', title: '部署', status: 'failed', createdBy: 'workbuddy', assignee: 'win-main',
    failure: { note: 'GitHub 2FA 过期', at: '2026-12-14T00:00:00Z', by: 'win-main' },
  }, actor);
  assert.ok(r);
  assert.match(r.text, /失败/);
  assert.match(r.text, /GitHub 2FA 过期/, '失败原因要写进回执，不能只说失败');
});

test('回执：非终态 / 无派单方 / 自己发给自己 → 不发', () => {
  const base = { id: 't:9', title: 'x', createdBy: 'workbuddy', assignee: 'win-main' };
  assert.equal(buildTaskReceipt({ ...base, status: 'running' }, actor), null, '运行中不该回执');
  assert.equal(buildTaskReceipt({ ...base, status: 'pending' }, actor), null);
  assert.equal(buildTaskReceipt({ ...base, status: 'failed', failure: { note: 'x' }, createdBy: '' }, actor), null, '没有派单方就不发');
  assert.equal(buildTaskReceipt({ ...base, status: 'done', createdBy: 'win-main' }, actor), null, '自己发给自己没意义');
});
