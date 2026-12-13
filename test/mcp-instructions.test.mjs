// MCP 接入纪律契约：任何客户端 initialize 时必须拿到 instructions，
// 否则"接上 MCP 就自动知道规矩"只是口头承诺，换个新会话/新电脑就断。
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRpc, MCP_INSTRUCTIONS, SERVER } from '#protocol/mcp-core.mjs';

test('initialize 必须返回 instructions，且与常量一致', () => {
  const resp = handleRpc({}, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  assert.equal(resp.result.serverInfo.name, SERVER.name);
  assert.equal(typeof resp.result.instructions, 'string');
  assert.equal(resp.result.instructions, MCP_INSTRUCTIONS);
  assert.ok(resp.result.instructions.length > 300, '不能只有一句空话');
});

test('纪律必须写清因果顺序：机器 → 实例 → 会话', () => {
  assert.match(MCP_INSTRUCTIONS, /机器 → 实例 → 会话/, '顺序不能跳环');
  // 按句内动词顺序验，不能拿首次出现的词位置比——开头“多实例协作总线”会抢在“机器”前面。
  const a = MCP_INSTRUCTIONS.indexOf('先认机器');
  const b = MCP_INSTRUCTIONS.indexOf('再认这台机器');
  const c = MCP_INSTRUCTIONS.indexOf('最后才认');
  assert.ok(a >= 0 && b > a && c > b, '必须按「先认机器 → 再认实例 → 最后认会话」写');
});

test('纪律必须覆盖接入、记账、寻址、等待、事实边界', () => {
  for (const k of ['link_bootstrap', 'link_register', 'link_task_add', 'link_task_update', 'toSession', 'fs.watch', 'null/unknown', 'link_onboard']) {
    assert.ok(MCP_INSTRUCTIONS.includes(k), `缺关键词：${k}`);
  }
  assert.ok(MCP_INSTRUCTIONS.includes('没有 taskId 的劳动等于没发生'));
  assert.ok(MCP_INSTRUCTIONS.includes('代码提交不等于任务完成'));
  // 寻址写成正向可执行句：从 peers 取 sessionId、回信原样回填，而不是列禁止事项。
  assert.ok(MCP_INSTRUCTIONS.includes('fromSession'));
  assert.ok(MCP_INSTRUCTIONS.includes('MAILBOX-SPEC'));
});

test('instructions 长度可控（客户端会注入上下文）', () => {
  assert.ok(MCP_INSTRUCTIONS.length < 2000, `当前 ${MCP_INSTRUCTIONS.length} 字符，太长会被截断`);
});
