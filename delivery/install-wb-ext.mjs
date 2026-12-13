#!/usr/bin/env node
// 安装/回滚 WorkBuddy 探针扩展。只新增一个目录，不覆盖任何既有文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 本模块已搬进子目录：HERE 仍表示仓库根（config/、wb-extension/ 都在根）
const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(HERE, 'wb-extension');
// 用户级目录优先：宿主扫描顺序 extensions-dev → ~/.workbuddy/extensions → bundled，
// 前两个都不存在时我们自己建；用户级不会被应用更新清掉。
// 三档扫描根：dev（免签名，目录存在即收）→ installed（需 state.json v5 + 签名）→ bundled（安装目录）。
// 我们没签名，所以走 dev：~/.workbuddy/extensions-dev/<id>
const TARGET = process.env.WB_EXT_TARGET
  || path.join(os.homedir(), '.workbuddy', 'extensions-dev', 'agent-link-bridge');
const MARKER = 'agent-link-bridge';

function fail(msg, next) {
  console.error(`FAIL ${msg}`);
  if (next) console.error(`NEXT ${next}`);
  process.exit(1);
}

const cmd = process.argv[2];

if (cmd === '--apply') {
  if (!fs.existsSync(SRC)) fail('source missing', SRC);
  if (fs.existsSync(TARGET)) fail('target already exists, refusing to overwrite', '先 --revert 或手动确认');
  fs.mkdirSync(path.dirname(TARGET), { recursive: true });
  fs.cpSync(SRC, TARGET, { recursive: true });
  const files = fs.readdirSync(TARGET, { recursive: true }).filter((f) => fs.statSync(path.join(TARGET, f)).isFile());
  console.log(`APPLIED ${TARGET}`);
  console.log(`files=${files.length} ${JSON.stringify(files)}`);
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

console.log('usage: node install-wb-ext.mjs --apply | --revert');
