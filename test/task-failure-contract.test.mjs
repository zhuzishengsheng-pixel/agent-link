// 失败契约：不许沉默失败。
// 2026-12-14 实证：main 那边执行失败，什么都没回、面板也没显示，用户只能自己盯。
// 所以这里钉死两条：标 failed 必须写原因；原因要能读回来。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeTempDir } from './helpers/temp-dir.mjs';
import { createProject, addTask, updateTask, listTasks } from '#tree/projects.mjs';

test('失败契约：failed 必须带 note，且原因落任务可读回', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-link-fail-'));
  const prev = process.env.AGENT_LINK_HOME;
  process.env.AGENT_LINK_HOME = home;
  t.after(() => {
    if (prev === undefined) delete process.env.AGENT_LINK_HOME;
    else process.env.AGENT_LINK_HOME = prev;
    removeTempDir(home);
  });

  const p = await createProject({ name: 'fail-demo', by: 'tester' });
  assert.equal(p.ok, true, JSON.stringify(p.error || {}));
  const projectId = p.project.id;

  const a = await addTask({ project: projectId, title: '上传仓库到 GitHub', assignee: 'win-main', createdBy: 'workbuddy' });
  assert.equal(a.ok, true, JSON.stringify(a.error || {}));
  const taskId = a.task.id;

  // 1) 不写原因就标失败 → 拒
  const noReason = await updateTask({ project: projectId, taskId, status: 'failed', updatedBy: 'win-main' });
  assert.equal(noReason.ok, false, '没有原因不该允许标 failed');
  assert.equal(noReason.error.code, 'FAILED_REASON_REQUIRED');

  // 2) 带原因 → 成功，原因可读回
  const reason = 'GitHub 账号 2FA 过期，等用户重置后再推';
  const ok = await updateTask({ project: projectId, taskId, status: 'failed', note: reason, updatedBy: 'win-main' });
  assert.equal(ok.ok, true, JSON.stringify(ok.error || {}));
  assert.equal(ok.task.status, 'failed');
  assert.equal(String(ok.task.note || ''), reason, '失败原因要落在任务上，不是只写进日志');

  // 3) 列表里状态是 failed（面板 attention 读的就是这个状态）
  const list = await listTasks({ project: projectId });
  assert.equal(list.ok, true, JSON.stringify(list.error || {}));
  const row = list.tasks.find((x) => Number(x.id) === Number(taskId));
  assert.equal(row.status, 'failed');
});
