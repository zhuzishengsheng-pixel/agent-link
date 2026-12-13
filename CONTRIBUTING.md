# 贡献指南

## 先跑起来（5 分钟）

```bash
git clone <本仓库>
cd agent-link
npm install          # 没有运行时依赖，这一步主要是准备 npm 脚本
node install.mjs     # 建数据目录、查端口，并列出还缺哪些本机配置（不会拿占位当默认值）
node service.mjs start
node service.mjs status
```

数据目录默认 `~/.agent-link`（可用 `AGENT_LINK_HOME` 覆盖）。**它不在仓库里，也不该进仓库。**

## 本仓库的三条硬规矩

1. **不写本机值**：代码与文档里不出现具体盘符、用户名、家目录。路径用 `os.homedir()`、`process.execPath`、
   环境变量或 `*.example.json` 占位。`node tools/export-public.mjs --to <dir>` 会扫出违规项（blockers 必须为 0）。
2. **不加常驻轮询**：需要"变化时知道"就用 `fs.watch` 或事件；定时扫描必须默认关闭并可显式开启。
3. **代码提交不等于任务完成**：任务要落到 `entries.jsonl` 才算发生。`link_self_check` 会比较仓库 HEAD 与
   `entries` 行数，只提交不记账会直接报 `ok=false`。

## 提交

- 一个提交只做一件事；提交信息写清"为什么"，不写"改了什么文件"。
- 末尾带 `Model: <模型名>`，便于回溯哪个模型做了哪次改动。
- 不要提交 `config/agent-roots.json`、`config/adapters.json`、`config/harnesses/workbuddy.json`、
  `config/mesh-watches.json`、`data/bootstrap.json`——它们都含本机信息，已写在 `.gitignore` 里。

## 测试

```bash
npm test
```

串行执行（`--test-concurrency=1`），因为部分用例会起本地服务占端口，并发会假失败。

部分用例依赖本机宿主（Qoder / WorkBuddy 的安装目录、CDP 端口），在缺少对应环境时会跳过——
这类用例的 `skip` 条件写在文件里，不靠"本机恰好有"通过。

## 新增一个能力时

1. 先写契约测试（行为、拒绝条件、不可测时的返回值），再写实现。
2. 取不到的事实返回 `null` / `unknown` 并给原因，**不要用默认值或时间推测填补**。
3. 改完跑 `npm test` 与 `node tools/export-public.mjs --to <临时目录>`，两者都干净再提。
