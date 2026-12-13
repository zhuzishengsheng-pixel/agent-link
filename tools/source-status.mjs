#!/usr/bin/env node
// source-status.mjs —— 只读诊断现有事件源与唯一消费者；不修复、不写文件。
import { sourceStatus } from '#tree/sources.mjs';

const json = process.argv.includes('--json');
const r = sourceStatus({
  home: process.env.AGENT_LINK_HOME,
  treeHome: process.env.AGENT_LINK_TREE_HOME,
});
if (json) {
  process.stdout.write(JSON.stringify(r, null, 2) + '\n');
} else {
  const pad = (s, n) => String(s).padEnd(n);
  process.stdout.write(`sources ${r.ok ? 'OK' : 'ATTENTION'} @ ${r.generatedAt}\n`);
  process.stdout.write(`${pad('source', 16)}${pad('status', 20)}${pad('consumer', 16)}${pad('alive', 7)}${pad('files', 8)}last-write\n`);
  for (const s of r.sources) {
    const f = s.file || {};
    const bits = s.sourceId === 'mailbox' ? `files=${f.files || 0}` : `lines=${f.lines == null ? '?' : f.lines}`;
    process.stdout.write(`${pad(s.sourceId, 16)}${pad(s.status, 20)}${pad(s.consumer.name, 16)}${pad(String(s.consumer.alive), 7)}${pad(bits, 8)}${f.mtime || '-'}${s.reason ? `  (${s.reason})` : ''}\n`);
  }
}
process.exit(r.ok ? 0 : 1);