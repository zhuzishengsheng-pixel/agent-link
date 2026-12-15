// 任务收口回执：内容判定（纯函数）。
//
// 为什么单独放 core：MCP 与 CLI 必须共用同一判定，否则只在一层生效——
// 2026-12-14 实测：main 走 CLI `task update --status done`，MCP 层回执不触发，用户收不到结果。
// core 不依赖投递层：这里只算「该不该发、发给谁、发什么」，投递由各调用方注入。

/**
 * @returns {null | { to: string, msgId: string, text: string }}
 *   null = 不该发（非终态 / 没派单方 / 自己发给自己）
 */
export function buildTaskReceipt(task, actor) {
  if (!task || task.id == null) return null;
  const to = typeof task.createdBy === 'string' ? task.createdBy.trim() : '';
  if (!to) return null;
  if (task.status !== 'done' && task.status !== 'failed') return null;
  if (to === (actor && actor.name)) return null;

  const verdict = task.status === 'failed' ? '失败' : '完成';
  const reason = task.status === 'failed'
    ? `\n原因：${String((task.failure && task.failure.note) || task.note || '（未写原因）')}`
    : '';
  const artifacts = Array.isArray(task.artifacts) && task.artifacts.length
    ? task.artifacts.join('、') : (task.artifact || '—');
  return {
    to,
    // 派单会话：有就精确投；没有（老任务）由调用方决定是否唯一会话，绝不猜。
    toSession: typeof task.creatorSessionId === 'string' && task.creatorSessionId ? task.creatorSessionId : null,
    msgId: `receipt-task-${task.id}-${task.status}`,
    text: `[任务回执] ${task.id}「${task.title}」${verdict}${reason}\n`
      + `负责人：${task.assignee || (actor && actor.name) || '—'}；产物：${artifacts}\n`
      + `要看细节：link_task_list({ project }) 或面板「待我处理」`,
  };
}
