// 接入对齐：把"现在有什么"补成"你错过了什么"。
//
// 一个实例可能几周没醒。它启动后只看当前状态，会拿旧记忆当事实（win-sec 2026-12-13 就是这样
// 去核对已完成的迁移）。这三个纯函数分别回答：
//   snapshotFreshness —— 这份投影是哪一次、旧了多久
//   sinceSummary      —— 自你上次登记以来，账本和代码各前进了多少
//   attentionOf       —— 现在有哪些事必须你处理（未收口、未读、过期项目）
// 全部只读入参，不写盘、不猜：取不到就是 null，不编。
const HOUR = 3600000;

/** 快照年龄：generatedAt 是投影时间，不是"现在"。读的人必须知道差多少。 */
export function snapshotFreshness(tree, { now = Date.now() } = {}) {
  const at = tree && tree.generatedAt ? String(tree.generatedAt) : null;
  const t = at ? Date.parse(at) : NaN;
  return {
    generatedAt: at,
    ageMs: Number.isNaN(t) ? null : Math.max(0, now - t),
    seq: tree && Number.isInteger(tree.seq) ? tree.seq : null,
    rev: tree && Number.isInteger(tree.rev) ? tree.rev : null,
    gitHead: tree && tree.repo && tree.repo.git && tree.repo.git.head ? tree.repo.git.head : null,
  };
}

/**
 * 自上次登记以来的增量。
 * sinceAt 来自 registry 里该会话的 updatedAt（它自己最后上报的时间），是事实不是推断；
 * 取不到 sinceAt 就返回 { at: null }，由调用方明说"不知道你上次是什么时候"。
 */
export function sinceSummary({ sinceAt = null, entries = [], commits = null, commitsError = null } = {}) {
  if (!sinceAt) return { at: null, entriesAdded: null, entriesTotal: Array.isArray(entries) ? entries.length : null, commits: null, firstAt: null, lastAt: null };
  const since = Date.parse(sinceAt);
  if (Number.isNaN(since)) return { at: null, reason: 'since-invalid', entriesAdded: null, entriesTotal: null, commits: null };
  const rows = Array.isArray(entries) ? entries : [];
  const newer = rows.filter((e) => e && e.at && Date.parse(e.at) > since);
  const byType = {};
  for (const e of newer) byType[e.type || '?'] = (byType[e.type || '?'] || 0) + 1;
  return {
    at: new Date(since).toISOString(),
    entriesAdded: newer.length,
    entriesTotal: rows.length,
    byType,
    firstAt: newer.length ? newer[0].at : null,
    lastAt: newer.length ? newer[newer.length - 1].at : null,
    commits: Array.isArray(commits) ? commits.slice(0, 20) : null,
    // 读不到提交时给出原因，不静默留 null：调用方与人都能判断是"没提交"还是"取不到"。
    ...(Array.isArray(commits) ? {} : (commitsError ? { commitsError } : {})),
  };
}

/**
 * 现在必须处理的事。这里只列事实：
 * - running 超期：开了任务没收口（72h 提醒 / 720h 严重）
 * - unread：没读的信
 * - staleProjects：项目记录的 HEAD ≠ 仓库当前 HEAD（由调用方算好传入）
 */
export function attentionOf(tree, { now = Date.now(), staleHours = 72, criticalHours = 720, unread = 0, staleProjects = [] } = {}) {
  const nodes = (tree && Array.isArray(tree.nodes)) ? tree.nodes : [];
  const running = nodes.filter((n) => n.type === 'task' && n.status === 'running');
  const ageH = (n) => {
    const t = n.updatedAt ? Date.parse(n.updatedAt) : NaN;
    return Number.isFinite(t) ? (now - t) / HOUR : null;
  };
  const overdue = running
    .map((n) => ({ id: n.id, title: n.title, updatedAt: n.updatedAt || null, hours: ageH(n) === null ? null : Math.round(ageH(n)) }))
    .filter((n) => n.hours !== null && n.hours >= staleHours)
    .sort((a, b) => b.hours - a.hours);
  const critical = overdue.filter((n) => n.hours !== null && n.hours >= criticalHours);
  return {
    runningCount: running.length,
    overdue,
    criticalCount: critical.length,
    unread: Number.isInteger(unread) ? unread : 0,
    staleProjects: Array.isArray(staleProjects) ? staleProjects : [],
    summary: [
      critical.length ? `${critical.length} 个任务挂满 ${Math.round(criticalHours / 24)} 天未收口` : null,
      overdue.length && !critical.length ? `${overdue.length} 个 running 超过 ${staleHours}h，确认是否还在跑` : null,
      unread ? `${unread} 封未读` : null,
      (staleProjects || []).length ? `${staleProjects.length} 个项目的 HEAD 与仓库不一致` : null,
    ].filter(Boolean),
  };
}
