// @ 提及候选菜单（mentions.js）定向测试：纯逻辑层，零依赖、不起服务、不碰生产数据。
// 覆盖：token 触发/邮箱中间 @ 不触发/句中编辑与多个 @/筛选优先级与大小写/插入文本/IME 放行/Enter 不发送/投递范围。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  mentionToken, scopeCandidates, filterMentions, insertMention,
  isImeEvent, moveActive, mentionKeyAction, liveToken, CARET_KEYS, MENTION_LIMIT,
} from '../panel/public/mentions.js';

const here = path.dirname(fileURLToPath(import.meta.url));

test('两份 mentions.js 必须逐字节相同（面板与客户端共用同一套逻辑，禁止分叉）', () => {
  const a = readFileSync(path.join(here, '..', 'panel', 'public', 'mentions.js'));
  const b = readFileSync(path.join(here, '..', 'client', 'public', 'mentions.js'));
  assert.deepEqual(a, b, 'panel/public/mentions.js 与 client/public/mentions.js 内容不一致');
});

test('@ 在串首/串尾/空格后都算提及起点', () => {
  assert.deepEqual(mentionToken('@win', 4), { from: 0, to: 4, query: 'win' });
  assert.deepEqual(mentionToken('发给 win-main @win', 16), { from: 12, to: 16, query: 'win' });
  assert.deepEqual(mentionToken('@', 1), { from: 0, to: 1, query: '' });
});

test('邮箱地址中间的 @ 不触发候选', () => {
  assert.equal(mentionToken('联系 bob@example', 15), null);
  assert.equal(mentionToken('a.b+c-d@dom', 11), null);
  assert.equal(mentionToken('http://x@y', 10), null);
  assert.equal(mentionToken('@@win', 5), null, '连续两个 @ 不算新的提及起点');
  assert.equal(mentionToken('邮箱里 @ 前有字母 a@b', 7), null);
});

test('中文前文与中文查询照常触发', () => {
  const t = mentionToken('你好@win', 6);
  assert.deepEqual(t, { from: 2, to: 6, query: 'win' });
  const zh = mentionToken('叫 @管理 一下', 5);
  assert.deepEqual(zh, { from: 2, to: 5, query: '管理' });
});

test('查询里出现空格或第二个 @ 就不再是提及；光标可用任意位置', () => {
  assert.equal(mentionToken('@win main', 9), null);
  assert.equal(mentionToken('@win@pc', 7), null);
  assert.deepEqual(mentionToken('@winstar', 4), { from: 0, to: 4, query: 'win' });
  assert.equal(mentionToken('', 0), null);
  assert.deepEqual(mentionToken('@x', 99), { from: 0, to: 2, query: 'x' });
});

test('筛选：前缀优先于包含、大小写不敏感、按显示名也能中、同名去重、有上限', () => {
  const items = [
    { name: 'win-main', displayName: 'Windows 主机' },
    { name: 'side-win', displayName: '尾巴带 win' },
    { name: 'manager', displayName: '导演统筹' },
    { name: 'win-main', displayName: '重复项不该出现两次' },
  ];
  const win = filterMentions(items, 'WIN');
  assert.deepEqual(win.map((x) => x.name), ['win-main', 'side-win'], '前缀命中必须排在仅包含命中之前');
  assert.equal(win[0].displayName, 'Windows 主机');
  const zh = filterMentions(items, '统筹');
  assert.deepEqual(zh.map((x) => x.name), ['manager']);
  assert.equal(filterMentions(items, '').length, 3, '空查询列出去重后的全部候选');
  assert.equal(filterMentions(items, 'zzz').length, 0);
  const many = Array.from({ length: 40 }, (_, i) => ({ name: 'node' + i, displayName: '节点' + i }));
  assert.equal(filterMentions(many, 'node').length, MENTION_LIMIT);
  assert.equal(filterMentions(many, 'node', 5).length, 5);
  assert.deepEqual(filterMentions(null, 'x'), []);
});

test('投递范围：客户端只显示当前 hub 的 contacts；没有 hub 时退回全量', () => {
  const contacts = [
    { name: 'win-main', displayName: 'Windows 主机', instances: ['local'] },
    { name: 'linux-agent', displayName: 'Linux 权威', instances: ['linux'] },
    { name: 'both-agent', displayName: '两端都在', instances: ['local', 'linux'] },
    { name: 'broken', displayName: '结构异常' },
  ];
  assert.deepEqual(scopeCandidates(contacts, 'local').map((c) => c.name), ['win-main', 'both-agent']);
  assert.deepEqual(scopeCandidates(contacts, 'linux').map((c) => c.name), ['linux-agent', 'both-agent']);
  assert.equal(scopeCandidates(contacts, '').length, 4);
  assert.deepEqual(scopeCandidates(null, 'local'), []);
  const scoped = filterMentions(scopeCandidates(contacts, 'local'), 'agent');
  assert.deepEqual(scoped.map((c) => c.name), ['both-agent'], '全局并集里不属于该 hub 的 ID 绝不进候选');
});

test('插入：保留 @ 前缀（面板群发靠 "@名字" 筛人），只替换 token 区间，保留前后文', () => {
  const t1 = mentionToken('帮我问 @win', 8);
  const r1 = insertMention('帮我问 @win', t1, 'win-main');
  assert.equal(r1.value, '帮我问 @win-main ');
  assert.equal(r1.caret, 14);

  const t2 = mentionToken('先 @wi 再确认', 5);
  const r2 = insertMention('先 @wi 再确认', t2, 'win-sec');
  assert.equal(r2.value, '先 @win-sec 再确认', '后面已经是空格时不再补第二个空格');
  assert.equal(r2.caret, 10);

  const twice = '先 @win 然后 @管理';
  const t3 = mentionToken(twice, twice.length);
  const r3 = insertMention(twice, t3, 'manager');
  assert.equal(r3.value, '先 @win 然后 @manager ', '句中编辑不许弄坏前一个提及');
  assert.equal(insertMention('@a', { from: 0, to: 2 }, 'x').value, '@x ');
  assert.equal(insertMention('尾部插入 @x', mentionToken('尾部插入 @x', 7), 'y').value, '尾部插入 @y ');
});

test('光标在 @ 之前（含 caret 0 与负值）绝不弹候选，也不产生空 token', () => {
  assert.equal(mentionToken('@win z', 0), null, 'MAIN 实证：光标停在 @ 之前必须是 null，不能是 {from:0,to:0,query:""}');
  assert.equal(mentionToken('@win', 0), null);
  assert.equal(mentionToken('先 @win', 0), null);
  assert.equal(mentionToken('先 @win', -5), null, '负光标钳到 0 后同样不得算提及起点');
  assert.equal(mentionToken('先 @win', 2), null, '光标正好停在 @ 上（还没进入提及）不算');
  assert.deepEqual(mentionToken('先 @win', 3), { from: 2, to: 3, query: '' }, '越过 @ 一个字符才恢复候选');
});

test('过期区间不许被消费：liveToken 只在当前光标仍指向同一 token 时放行', () => {
  const cached = mentionToken('先 @win', 6);
  assert.deepEqual(cached, { from: 2, to: 6, query: 'win' });
  assert.deepEqual(liveToken('先 @win', 6, cached), cached, '光标没动 → 仍可插入');
  assert.equal(liveToken('先 @win', 0, cached), null, 'Home 移到提及之前 → 过期，拒绝插入');
  assert.equal(liveToken('先 @win', 3, cached), null, '移回 @ 之后但查询已变 → 区间不一致，拒绝');
  assert.equal(liveToken('先 @wind', 7, cached), null, '文本被改大 → to/query 变了，拒绝');
  assert.equal(liveToken('先 @win 后', 8, cached), null, '移出提及（光标到 token 之后）→ 拒绝');
  assert.equal(liveToken('先 @win', 6, null), null, '没有缓存 token 时不放行');
  assert.deepEqual(CARET_KEYS, ['ArrowLeft', 'ArrowRight', 'Home', 'End'], 'keyup 重算范围只覆盖移光标键');
});

test('IME：组合期间的按键事件与 keyCode 229 都识别为输入法事件', () => {
  assert.equal(isImeEvent({ isComposing: true }), true);
  assert.equal(isImeEvent({ keyCode: 229 }), true);
  assert.equal(isImeEvent({ key: 'Process' }), true);
  assert.equal(isImeEvent({ key: 'a', isComposing: false, keyCode: 65 }), false);
  assert.equal(isImeEvent(undefined), false);
});

test('按键判定：组合中一律放行；菜单开着且有选中项时 Enter/Tab 只插入不发送；空态与关闭时 Enter 照常发送', () => {
  assert.equal(mentionKeyAction('Enter', { composing: true, open: true, active: 0 }), 'pass');
  assert.equal(mentionKeyAction('Enter', { composing: false, open: true, active: 0 }), 'insert');
  assert.equal(mentionKeyAction('Tab', { open: true, active: 2 }), 'insert');
  assert.equal(mentionKeyAction('Enter', { open: true, active: -1 }), 'pass', '无选中项（空态）时 Enter 必须保持原发送');
  assert.equal(mentionKeyAction('Tab', { open: false, active: 0 }), 'pass', '菜单关闭时不许吞普通 Tab');
  assert.equal(mentionKeyAction('Enter', { open: false, active: 0 }), 'pass');
  assert.equal(mentionKeyAction('Escape', { open: true, active: 1 }), 'close');
  assert.equal(mentionKeyAction('ArrowDown', { open: true, active: 0 }), 'next');
  assert.equal(mentionKeyAction('ArrowUp', { open: true, active: 0 }), 'prev');
  assert.equal(mentionKeyAction('a', { open: true, active: 0 }), 'pass');
  assert.equal(mentionKeyAction('Enter', {}), 'pass');
});

test('高亮移动：向下/向上循环，空列表返回 -1', () => {
  assert.equal(moveActive(3, -1, 1), 0);
  assert.equal(moveActive(3, -1, -1), 2);
  assert.equal(moveActive(3, 2, 1), 0);
  assert.equal(moveActive(3, 0, -1), 2);
  assert.equal(moveActive(3, 1, 1), 2);
  assert.equal(moveActive(0, 0, 1), -1);
});
