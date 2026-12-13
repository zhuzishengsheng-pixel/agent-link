# agent-link-ensure（Rust）

幂等自愈工具：只把「该在跑却没在跑」的守护补起来。由 Windows 计划任务
`AgentLinkEnsure` 每 5 分钟调用一次，不新增常驻进程，不碰 client。

## 行为

1. 调 `node service.mjs status --tsv` 读现状（进程探测沿用 service.mjs）。
2. 取状态非 `running` 且非 `disabled` 的服务，排除 `client`。
3. 按 `log/service-ensure-audit.jsonl` 统计当日尝试次数；每服务上限默认 5 次
   （`--daily-max` 或 `AGENT_LINK_ENSURE_DAILY_MAX` 可改）。
4. 对未超限的服务执行 `node service.mjs start --only a,b`（启动方式与 pidfile 语义不变）。
5. 每次动作与超限都追加一行 JSON 审计；`--dry-run` 只打印计划、不写审计。
6. Windows 主程序使用 GUI subsystem；拉起的 Node/schtasks 子进程使用
   `CREATE_NO_WINDOW`，计划任务仍以 `--quiet` 每 5 分钟运行，不增加包装层。

## 用法

```
bin/agent-link-ensure.exe                 # 一次自愈
bin/agent-link-ensure.exe --dry-run       # 只看计划
bin/agent-link-ensure.exe --install-task  # 注册 AgentLinkEnsure（每 5 分钟）
bin/agent-link-ensure.exe --uninstall-task
node service.mjs ensure                   # 同一入口的委托形式
```

`--node PATH` / `AGENT_LINK_NODE` 指定 node；否则读 pidfile 里的 `execPath`，最后回落 `node`。

## 构建（可复现）

本机工具链：rustup `1.100.0`，`stable-x86_64-pc-windows-gnu`，位于 `F:\tools\rust`
（不入 PATH）。仓库既有 Rust 件同样用这套工具链与 `rust-lld` 链接。

```
powershell -NoProfile -File tools\build-agent-link-ensure.ps1
```

产物：`bin/agent-link-ensure.exe`（构建物不入库）。零第三方 crate。Windows 产物应以 PE
Optional Header 的 Subsystem 字段验收（GUI = 2）；仅改源码或只看文件大小不算部署完成。
