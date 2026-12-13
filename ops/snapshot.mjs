// 单文件只读快照：把 index/tree 数据与前端资源内联进一个 HTML。
//
// 为什么要有它：面板服务活不过 agent 会话（进程树会被回收），而「看树」这件事
// 不该依赖某个进程还在。生成时需要有面板在跑（ensurePanel 保证），生成后完全离线：
// 双击即看，也可按时间留档，比较「昨天树长什么样」。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensurePanel } from './ensure-panel.mjs';

// 本模块在 ops/ 下：前端资源与 .snapshots 都在仓库根
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const PUBLIC = path.join(REPO_ROOT, 'panel', 'public');
const read = (f) => fs.readFileSync(path.join(PUBLIC, f), 'utf8');

async function getJson(url, timeoutMs = 20000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
  return r.json();
}

// 塞进 <script> 的 JSON 必须转义 <，否则数据里出现 </script> 会截断整个文档
function inlineJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

export async function buildSnapshot({ port = Number(process.env.PANEL_PORT || 18890), outPath = null, now = new Date() } = {}) {
  const ensured = await ensurePanel({ port });
  if (!ensured.ok) throw new Error(`取数失败：面板起不来（${ensured.error || 'unknown'}）`);

  const base = `http://127.0.0.1:${port}`;
  const [index, tree] = await Promise.all([getJson(`${base}/api/index`), getJson(`${base}/api/tree`)]);

  const css = read('style.css');
  const treeJs = read('tree-of-life.js');
  const treeTech = read('tree-tech.js');
  // 快照把 mentions + app 拼进同一个 module，函数同作用域，去掉 export/import 即可
  const mentionsCode = read('mentions.js').replace(/^export\s+/gm, '');
  const appCode = read('app.js').replace(/^import\s+\{[^}]*\}\s+from\s+'\.\/mentions\.js';\s*$/m, '');

  const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const out = outPath || path.join(REPO_ROOT, '.snapshots', `panel-${stamp}.html`);

  let html = read('index.html');
  const pairs = [
    ['<link rel="stylesheet" href="/style.css">', `<style>\n${css}\n</style>`],
    ['<script type="module" src="/tree-of-life.js"></script>', `<script type="module">\n${treeJs}\n</script>`],
    ['<script type="module" src="/tree-tech.js"></script>', `<script type="module">\n${treeTech}\n</script>`],
    ['<script type="module" src="/app.js"></script>', `<script type="module">\n${mentionsCode}\n${appCode}\n</script>`],
    ['</head>', `<script>window.__SNAPSHOT__ = ${inlineJson({ at: now.toISOString(), index, tree })};</script>\n</head>`],
  ];
  for (const [from, to] of pairs) {
    if (!html.includes(from)) throw new Error(`index.html 里找不到替换锚点：${from.slice(0, 60)}`);
    html = html.replace(from, to);
  }

  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, html, 'utf8');
  return { ok: true, path: out, at: now.toISOString(), bytes: Buffer.byteLength(html) };
}

const isMain = (() => {
  try {
    if (!process.argv[1]) return false;
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  buildSnapshot()
    .then((r) => console.log(`快照已生成\n${r.path}\n${(r.bytes / 1024 / 1024).toFixed(2)} MB · ${r.at}`))
    .catch((e) => { console.error(`快照失败：${String((e && e.message) || e)}`); process.exit(1); });
}
