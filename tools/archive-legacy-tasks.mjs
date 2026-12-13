#!/usr/bin/env node
// archive-legacy-tasks.mjs —— 旧账归档工具：默认只预览，--apply 才写。
// 归档 ≠ 验收：只给旧版 status=done 且无 delivery/acceptance 的任务加 archived 标记，
// completed 仍为 false，原记录和 artifacts 全部保留。
import { loadTree } from '#core/tree.mjs';
import { archiveLegacyTasks } from '#core/tree-store.mjs';
import { resolveCliActor } from '#core/registry.mjs';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const json = args.includes('--json');
let by = (() => { const i = args.indexOf('--by'); return i >= 0 && args[i + 1] ? args[i + 1] : null; })();
const note = (() => { const i = args.indexOf('--note'); return i >= 0 && args[i + 1] ? args[i + 1] : '旧账统一归档；保留原记录，不宣称已验证'; })();

async function main() {
  if (apply) {
    const actor = resolveCliActor({ by, requireSession: false });
    if (!actor.ok) {
      const error = actor.error && actor.error.error ? actor.error.error : actor.error;
      process.stdout.write(JSON.stringify({ ok: false, apply: true, error, preview: null }, null, 2) + '\n');
      process.exitCode = 1;
      return;
    }
    by = actor.name;
  }

  const loaded = await loadTree({ withGit: false });
  const nodes = loaded && loaded.tree && Array.isArray(loaded.tree.nodes) ? loaded.tree.nodes : [];
  const legacy = nodes.filter((n) => n.type === 'task' && n.status === 'done' && !n.delivery && !n.acceptance);
  const byProject = new Map();
  for (const n of legacy) {
    const parent = nodes.find((x) => x.id === n.parentId);
    const project = parent ? (parent.type === 'project' ? parent : nodes.find((x) => x.id === parent.parentId)) : null;
    const key = project ? project.title : '(未归类)';
    byProject.set(key, (byProject.get(key) || 0) + 1);
  }
  const preview = {
    legacy: legacy.length,
    byProject: [...byProject.entries()].sort((a, b) => b[1] - a[1]).map(([title, count]) => ({ title, count })),
    samples: legacy.slice(0, 20).map((n) => n.id),
    policy: '归档为历史账，不宣称验收通过；只清除待处理计数',
    by,
    note,
  };
  if (!apply) {
    process.stdout.write(JSON.stringify({ ok: true, apply: false, preview }, null, 2) + '\n');
  } else {
    const r = await archiveLegacyTasks({ by, note });
    process.stdout.write(JSON.stringify({ ok: r.ok, apply: true, result: r, preview }, null, 2) + '\n');
    if (!r.ok) process.exitCode = 1;
  }
}

await main();