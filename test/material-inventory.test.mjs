// material-inventory 的判定逻辑：纯函数（提词 / 中间目录识别 / 交付判定 / 工作区根推导 / 规则加载）。
// 这些结论会直接进"能不能删"的建议，所以边界写死在测试里；调判据时改坏了自己会先红。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tokenize, isRawLike, judgeDelivery, deriveWorkspaceRoot, loadDeliveryConfig } from '#tree/material-inventory.mjs';

const DAY = 86400000;
const iso = (daysAfterEpoch) => new Date(daysAfterEpoch * DAY).toISOString();
// 成品条目：buildOutputIndex 的产出形状
const out = (name, { bytes = 100, mtime = iso(100) } = {}) => ({ path: path.join('X:', 'out', name), name: name.toLowerCase(), bytes, mtime });
const mat = (dir, extra = {}) => ({ id: 'p:x', title: '', path: path.join('X:', 'ws', dir), ...extra });

test('tokenize：目录名+标题提词、小写；短于阈值的词与四位以上纯数字丢弃；阈值可调', () => {
  const m = { path: path.join('X:', 'ws', 'V15-Final'), title: '视频 v15（2026）' };
  // 已知局限（如实记录，不代表这样是对的）：阈值按字符数算，两个汉字的词（"视频"）长度 2 会被丢。
  // 中文双字词最常见；本机"视频 v15"靠 v15 仍能匹配，但纯中文短名的素材会一个成品都关联不上。
  // 要修就连同这条断言一起改，别让它悄悄变。
  assert.deepEqual(tokenize(m), ['v15', 'final']);
  assert.deepEqual(tokenize(m, { minTokenLength: 4 }), ['final']);
});

test('isRawLike：路径含中间/原始关键词即命中，大小写无关；关键词表可换', () => {
  assert.equal(isRawLike({ path: path.join('X:', 'ws', 'Clips', 'a') }), true);
  assert.equal(isRawLike({ path: path.join('X:', 'ws', 'mg', 'v15') }), false);
  assert.equal(isRawLike({ path: path.join('X:', 'ws', 'mg', 'v15') }, { rawDirHints: ['mg'] }), true);
});

test('judgeDelivery：成品目录里没有同名文件 → no-output-found，并说明不代表没产出', () => {
  const r = judgeDelivery(mat('docu-v12'), [out('v15a.mp4'), out(' unrelated.md')]);
  assert.equal(r.level, 'no-output-found');
  assert.match(r.reason, /不代表没产出/);
});

test('judgeDelivery：有同名成品但不比素材新 → output-coexists', () => {
  const r = judgeDelivery(mat('v15', { newest: iso(100) }), [out('v15a.mp4', { mtime: iso(100) })]);
  assert.equal(r.level, 'output-coexists');
  assert.equal(r.outputs.length, 1);
});

test('judgeDelivery：成品晚于素材 → material-with-later-output；中间目录再升为 raw-with-output', () => {
  const outputs = [out('v15a.mp4', { mtime: iso(110) })];
  assert.equal(judgeDelivery(mat('v15', { newest: iso(100) }), outputs).level, 'material-with-later-output');
  assert.equal(judgeDelivery(mat('raw-v15', { newest: iso(100) }), outputs).level, 'raw-with-output');
  // 中间目录但没有更晚的成品：不给最高优先级
  assert.equal(judgeDelivery(mat('raw-v15', { newest: iso(100) }), [out('v15a.mp4', { mtime: iso(100) })]).level, 'output-coexists');
});

test('judgeDelivery：时间阈值 deliveredAfterDays 是硬边界；cfg 只传这一个字段也行，其余用默认', () => {
  const outputs = [out('v15a.mp4', { mtime: iso(102) })]; // 晚 2 天
  const m = mat('v15', { newest: iso(100) });
  assert.equal(judgeDelivery(m, outputs).level, 'material-with-later-output');                  // 默认 1 天 → 算更晚
  assert.equal(judgeDelivery(m, outputs, { cfg: { deliveredAfterDays: 3 } }).level, 'output-coexists'); // 3 天 → 不算
});

test('judgeDelivery：一个成品命中多个词只算一次；maxOutputs 截断；base 决定输出路径是否相对', () => {
  const later = { mtime: iso(110) };
  const outputs = [
    out('v15-final-a.mp4', { bytes: 50, ...later }),
    out('v15-final-b.mp4', { bytes: 90, ...later }),
    out('v15-final-c.mp4', { bytes: 70, ...later }),
  ];
  const r = judgeDelivery(mat('v15-final', { newest: iso(100) }), outputs, { base: path.join('X:', 'ws'), cfg: { maxOutputs: 2 } });
  assert.equal(r.level, 'material-with-later-output');
  // 三个文件各命中 'v15' 和 'final' 两个词，但每个只出现一次；按大小排、截到 2
  assert.deepEqual(r.outputs.map((o) => o.name), ['v15-final-b.mp4', 'v15-final-c.mp4']);
  assert.equal(r.outputs[0].path, '../out/v15-final-b.mp4');   // 相对 base，统一成正斜杠
  // 不给 base：不转相对路径，但斜杠仍统一成正斜杠
  assert.equal(judgeDelivery(mat('v15-final'), outputs).outputs[0].path, 'X:/out/v15-final-b.mp4');
});

test('deriveWorkspaceRoot：取全部素材的公共父目录', () => {
  const r = deriveWorkspaceRoot([path.join('X:', 'p', 'CC_work', 'mg', 'v15'), path.join('X:', 'p', 'CC_work', 'tools', 'ruic')]);
  assert.equal(r.ok, true);
  assert.equal(r.root, path.join('X:', 'p', 'CC_work'));
  assert.equal(r.depth, 2);
});

test('deriveWorkspaceRoot：素材分散在不同顶层目录 → 公共父是盘符根，拒绝而不是扫整块盘', () => {
  const r = deriveWorkspaceRoot([path.join('X:', 'a', 'x'), path.join('X:', 'b', 'y')]);
  assert.equal(r.ok, false);
  assert.match(r.error, /盘符根/);
  assert.match(r.next, /CCWORK_ROOT/);
});

test('deriveWorkspaceRoot：根下顶层目录过多 → 判为推得太宽，拒绝；空输入也拒绝', () => {
  const many = { readdirSync: () => Array.from({ length: 200 }, (_, i) => ({ isDirectory: () => true, name: 'd' + i })) };
  assert.equal(deriveWorkspaceRoot([path.join('X:', 'p', 'CC_work', 'a')], { maxTopDirs: 150, fsImpl: many }).ok, false);
  assert.equal(deriveWorkspaceRoot([]).ok, false);
  assert.equal(deriveWorkspaceRoot(null).ok, false);
});

test('loadDeliveryConfig：规则文件不存在或不是对象 → 用内置默认并标明来源', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-rules-'));
  try {
    const missing = loadDeliveryConfig(path.join(dir, 'nope.json'));
    assert.equal(missing.source, 'built-in');
    assert.equal(missing.minTokenLength, 3);

    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '[1,2,3]');
    assert.equal(loadDeliveryConfig(bad).source, 'built-in');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('loadDeliveryConfig：合法覆盖生效；未知键、类型不符的键都不悄悄生效；数组整体替换不拼接', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-rules-'));
  try {
    const p = path.join(dir, 'rules.json');
    fs.writeFileSync(p, JSON.stringify({
      minTokenLength: 5,
      outputDirs: ['export'],
      rawDirHints: 'not-an-array',     // 类型不符 → 忽略
      nope: 1,                         // 未知键 → 忽略
    }));
    const cfg = loadDeliveryConfig(p);
    assert.equal(cfg.source, p);
    assert.equal(cfg.minTokenLength, 5);
    assert.deepEqual(cfg.outputDirs, ['export']);                          // 没和默认的其余目录拼在一起
    assert.ok(Array.isArray(cfg.rawDirHints) && cfg.rawDirHints.includes('clips')); // 保持默认
    assert.equal(Object.hasOwn(cfg, 'nope'), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
