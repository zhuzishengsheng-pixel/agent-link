// WorkBuddy 扩展服务探针：只记录宿主给了什么，不碰凭据内容。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dir = path.join(os.homedir(), '.agent-link');
fs.mkdirSync(dir, { recursive: true });

const env = process.env;
const SECRET = /(token|secret|key|pass|ticket|credential)/i;
const envPreview = {};
for (const [k, v] of Object.entries(env)) {
  const looksSecret = SECRET.test(k);
  envPreview[k] = looksSecret ? `<redacted len=${String(v).length}>` : String(v).slice(0, 160);
}

const report = {
  at: new Date().toISOString(),
  pid: process.pid,
  argv: process.argv,
  cwd: process.cwd(),
  node: process.version,
  envKeys: Object.keys(env).sort(),
  wbKeys: Object.fromEntries(Object.entries(envPreview).filter(([k]) => /^WB_|WORKBUDDY/i.test(k))),
  pipeLike: Object.entries(envPreview).filter(([, v]) => /\\\\\.\\pipe\\|\\\\.\\pipe\\|\\\\\.\\pipe/i.test(v)).map(([k]) => k),
};

const out = path.join(dir, 'wb-ext-report.json');
fs.writeFileSync(out, JSON.stringify(report, null, 2));
process.stdout.write(`[agent-link] extension started pid=${process.pid} report=${out}\n`);

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
process.stdin.resume();
