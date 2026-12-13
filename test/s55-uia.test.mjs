import test from 'node:test';
import assert from 'node:assert/strict';
import { observe, find } from '../adapters/uia.mjs';

const okPayload = {
  ok: true, action: 'observe', window: { name: 'Qoder CN', pid: 1, offscreen: false },
  readMs: 12, total: 3, named: 2, returned: 3,
  items: [
    { type: 'Button', name: '关闭', invokable: true, editable: false, enabled: true, offscreen: false },
    { type: 'Edit', name: '发送任务消息', invokable: false, editable: true, enabled: true, offscreen: false },
    { type: 'Pane', name: '', invokable: false, editable: false, enabled: true, offscreen: false },
  ],
};

const canned = (obj) => async () => ({ code: 0, killed: false, stdout: Buffer.from('\uFEFF' + JSON.stringify(obj), 'utf8'), stderr: '' });

test('S5.5 UIA 适配器', async (t) => {
  await t.test('observe 返回控件树（带 BOM 也能解析）', async () => {
    const r = await observe({ titleLike: 'Qoder CN' }, { runImpl: canned(okPayload) });
    assert.equal(r.ok, true);
    assert.equal(r.data.named, 2);
    assert.equal(r.data.items[1].name, '发送任务消息');
    assert.equal(r.data.items[1].editable, true);
  });

  await t.test('找不到窗口 → NO_WINDOW，带下一步', async () => {
    const r = await observe({ titleLike: 'NoSuch' }, { runImpl: canned({ ok: false, code: 'NO_WINDOW', message: "no window matching 'NoSuch'" }) });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'NO_WINDOW');
    assert.ok(r.next);
  });

  await t.test('窗口最小化 → WINDOW_NOT_VISIBLE，不假装成功', async () => {
    const r = await observe({ titleLike: 'Qoder CN' }, { runImpl: canned({ ok: false, code: 'WINDOW_NOT_VISIBLE', message: 'window is minimized/offscreen' }) });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'WINDOW_NOT_VISIBLE');
    assert.match(r.next, /最小化/);
  });

  await t.test('超时 → TIMEOUT', async () => {
    const r = await observe({ titleLike: 'X' }, { runImpl: async () => ({ code: null, killed: true, stdout: Buffer.alloc(0), stderr: '' }) });
    assert.equal(r.code, 'TIMEOUT');
  });

  await t.test('输出不是 JSON → BLOCKED，带原文前段', async () => {
    const r = await observe({ titleLike: 'X' }, { runImpl: async () => ({ code: 1, killed: false, stdout: Buffer.from('Parse error'), stderr: 'boom' }) });
    assert.equal(r.code, 'BLOCKED');
    assert.match(r.next, /Parse error/);
  });

  await t.test('find 需要两个参数', async () => {
    const r = await find({ titleLike: 'Qoder CN' });
    assert.equal(r.code, 'BLOCKED');
  });
});
