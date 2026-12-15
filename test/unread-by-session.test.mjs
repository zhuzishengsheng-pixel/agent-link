// 按会话未读：面板与守护共用同一套口径。
// 2026-12-14：GitHub 回执躺 21 小时的教训——fyi 不打断，但必须在未读里看得见。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTempDir } from './helpers/temp-dir.mjs';
import { deliver, unreadBySession, recordReadCursor } from '#delivery/mailbox.mjs';
import { registerAgent } from '#core/registry.mjs';

test('按会话未读：action 计 pending，fyi 只计未读，读后清零', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-unread-'));
  const prev = process.env.AGENT_LINK_HOME;
  process.env.AGENT_LINK_HOME = home;
  t.after(() => {
    if (prev === undefined) delete process.env.AGENT_LINK_HOME;
    else process.env.AGENT_LINK_HOME = prev;
    removeTempDir(home);
  });

  const SID = 's-unread-1';
  registerAgent({ name: 'workbuddy', sessionId: SID });

  // 一封回执（fyi）+ 一封要动手的任务（action）
  await deliver({ from: 'win-main', to: 'workbuddy', toSession: SID, text: '回执', meta: { tag: 'STATUS' } });
  await deliver({
    from: 'win-main', to: 'workbuddy', toSession: SID, text: '任务',
    meta: { intent: 'action', expectedAction: '处理', doneWhen: '回过信' },
  });

  const u = unreadBySession('workbuddy');
  assert.equal(u.ok, true, JSON.stringify(u.error || {}));
  assert.equal(u.unread, 2, '未读是两封都算');
  assert.equal(u.pending, 1, '待办只算 action');
  assert.equal(u.fyiUnread, 1, '回执只计未读、不打断');
  const s = u.sessions.find((x) => x.sessionId === SID);
  assert.equal(s.unread, 2);
  assert.equal(s.pending, 1);

  // 推进该会话游标 → 清零（面板下次索引即变 0）
  await recordReadCursor('workbuddy', 2, { sessionId: SID });
  const after = unreadBySession('workbuddy');
  assert.equal(after.unread, 0, '读过之后未读要归零');
  assert.equal(after.pending, 0);

  // 任务回执（REPORT）不同于 STATUS：执行结果要读、不能漏，算待办（会提醒）
  await deliver({
    from: 'win-main', to: 'workbuddy', toSession: SID,
    text: '[任务回执] 完成', meta: { tag: 'REPORT' },
  });
  const rep = unreadBySession('workbuddy');
  assert.equal(rep.pending, 1, 'REPORT 回执要算待办，不能只当告知');
  assert.equal(rep.fyiUnread, 0);
});
