#!/usr/bin/env node
// 安装/回滚 Agent Link WB Bridge（原型，id=agent-link-wb-bridge）。
// 只新增/删除自己的目录，不覆盖既有的 agent-link-bridge 探针。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 本模块已搬进子目录：HERE 仍表示仓库根（config/、wb-extension/ 都在根）
const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(HERE, 'wb-extension', 'bridge');
const TARGET = process.env.WB_EXT_TARGET
  || path.join(os.homedir(), '.workbuddy', 'extensions-dev', 'agent-link-wb-bridge');
const MARKER = 'agent-link-wb-bridge';

function fail(msg, next) {
  console.error(`FAIL ${msg}`);
  if (next) console.error(`NEXT ${next}`);
  process.exit(1);
}

function countFiles(dir) {
  return fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile());
}

const cmd = process.argv[2];

if (cmd === '--apply') {
  if (!fs.existsSync(SRC)) fail('source missing', SRC);
  if (fs.existsSync(TARGET)) fail('target already exists, refusing to overwrite', '先 --revert 或手动确认');
  fs.mkdirSync(path.dirname(TARGET), { recursive: true });
  fs.cpSync(SRC, TARGET, { recursive: true });
  const files = countFiles(TARGET);
  console.log(`APPLIED ${TARGET}`);
  console.log(`files=${files.length} ${JSON.stringify(files)}`);
  console.log('NOTE dev 扩展的 UI 会被加载；service 需要宿主以 WB_ALLOW_UNSIGNED_EXTENSION_SERVICE=1 启动（见 README）。');
  process.exit(0);
}

if (cmd === '--revert') {
  if (!fs.existsSync(TARGET)) { console.log('NOTHING_TO_REVERT'); process.exit(0); }
  const ext = path.join(TARGET, 'extension.json');
  const id = fs.existsSync(ext) ? JSON.parse(fs.readFileSync(ext, 'utf8')).id : null;
  if (id !== MARKER) fail(`refusing to delete: id=${id}`, '目标不是本工具装的');
  fs.rmSync(TARGET, { recursive: true, force: true });
  console.log(`REVERTED removed ${TARGET}`);
  process.exit(0);
}

console.log('usage: node install-wb-bridge.mjs --apply | --revert');