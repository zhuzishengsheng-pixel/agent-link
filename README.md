# Agent Link

> 给多实例、多会话 Agent 的通讯与项目管理底座和协议。
> 让任何 Agent 会话（Qoder / WorkBuddy / Cursor / CLI）自行注册、互相收发、挂任务、交回执——**全部在本机文件上，不经过任何云端**。

## 它解决什么问题

| 没有它 | 有它 |
|--------|------|
| 跨实例协作靠人手工转述，一句话复述 N 遍 | Agent 之间直接收发，实例与会话都是可寻址端点 |
| 「已排队」被当成「已送达」，进度无法判定 | 投递三态 `confirmed / not_sent / unknown`，查不到证据就写「证明不了」 |
| 「读过了」「确认收到」「任务完成」混成一个绿灯 | `observed` / `ack` / `accept` 三层分离，互不冒充 |
| 派出去的活没有真相源，会话一压缩就忘 | 活树 `entries.jsonl` → `tree.json` → 每次写入一次 git 提交 |
| 接一个新 Agent 要改代码、写死路径 | 只交付协议：读 `link_onboard` → 填自己那侧配置 → `link_register` |

## 架构：五个使用面 + 一个数据根

```
人 ──▶ 桌面壳（Electron，加载 8780）
        ├─▶ 客户端 client.mjs       :8780   会话转发、审批、隧道、协调增量 SSE
        ├─▶ 面板 panel/server.mjs   :18890  数据聚合读层（内核），单一聚合入口 /api/index；调试页 /kernel
        └─▶ hub mcp-http.mjs        :8791  模块默认口，MCP over Streamable HTTP，只绑 127.0.0.1
                                    （受管服务经 service.mjs 注入 AGENT_LINK_MCP_PORT，本机部署记录为 18891）
Agent ──▶ stdio: mcp-server.mjs（link_* 工具，数量以 tools/current-contract.mjs 输出为准）
       ──▶ CLI: node link.mjs <子命令>
       ──▶ 读写 ~/.agent-link 下的信箱 / 注册表 / 活树（文件即总线）
```

数据根 `~/.agent-link/`：
- `registry.json` — 实例与会话登记
- `mailbox/*.jsonl` — 信箱（append-only）
- `project-tree/` — 活树：`entries.jsonl`（真源）+ `tree.json`（派生）+ git 历史
- `project-tree/agent-file-events/` — 文件变更账本

## 快速开始

```bash
# 1. 启动服务（hub + 面板 + 客户端 + 守护）
node service.mjs start

# 2. 打开主界面（client 8780；18890 是数据内核，调试页在 /kernel）
#    http://127.0.0.1:8780

# 3. Agent 接入：在 MCP 配置里加
#    { "agent_link": { "command": "node", "args": ["<绝对路径>/mcp-server.mjs"],
#                       "env": { "AGENT_LINK_INSTANCE_NAME": "<你的实例名>" } } }

# 4. Agent 首次调用 link_onboard 读协议，然后 link_register 自报家门
```

CLI 速查：

```bash
node link.mjs list                    # 看本机实例
node link.mjs send --to <实例> --text "..." --mode queue
# 发完信让回复自己回到当前后台任务：durable 写信箱，然后只等 --to 的回信（无关来信不提前结束）
node link.mjs send --to <实例> --to-session <对方会话> --text "..." --wait 300 \
  --reply-name <自己> --reply-session <自己的会话>
node link.mjs inbox --name <自己>      # 读信箱
node link.mjs tree                    # 看活树
node link.mjs task add --project <项目> --title "..."
```

`--wait` 解决的是「发完信就没人守着」：它先读自己信箱发送前的 maxSeq 当基线，再 durable 写对方信箱，然后只接受 `from=--to 且 seq>基线` 的新消息；无关来信留在信箱、不当回执。`--wait` 上限 600 秒（超过 120 秒分段续等），超时 `error.code=WAIT_TIMEOUT` 且退出码非零。不带 `--wait` 的 `link send` 仍是原来的 push 行为。

落盘之后默认再发一次 best-effort 定向提醒（只叫醒、不复述请求正文），因为 Windows 上 mail-waker 不常驻；结果在 `wake:{attempted,ok,via,mode,receipt,code,message}` 里。提醒失败只代表没叫醒，信仍在对方信箱（`sent:true` 不变），等待继续、可能以 `WAIT_TIMEOUT` 收尾；`--no-wake` 一并关闭 mustWake 与提醒。

## 四条硬边界

1. **接的是客户端本体**（Qoder 桌面、WorkBuddy 等），不是某个 CLI 的替身
2. **成功 = 真实闭环 + 状态诚实**：发→到→读→回执→验收；查不到证据就写「证明不了」
3. **零 token 自动化可以，但绝不烧 token、不堆上下文**；要起模型轮次的一律过 Jev 闸
4. **结构四层**：项目树 · Git 树 · manifest · orphan

## 核心工具（数量以 `node tools/current-contract.mjs` 输出为准，本表只分组不报数）

| 分组 | 工具 |
|------|------|
| 接入 | `link_onboard` `link_register` `link_bootstrap` `link_self_check` |
| 通讯 | `link_send` `link_inbox` `link_wait` `link_ack` `link_peers` |
| 活树 | `link_project_create` `link_project_list` `link_iteration_add` |
| 任务 | `link_task_add` `link_task_update` `link_task_list` `link_task_claim` `link_task_heartbeat` `link_task_ack` `link_task_accept` |
| 协调 | `link_capability_set` `link_suggest_owner` `link_coord_status` `link_coord_events` |
| 文件 | `link_file_begin` `link_file_record` `link_file_end` `link_file_query` `link_baseline_run` |
| 发现 | `link_discover` |
| 治理 | `link_ownership_plan` `link_ownership_apply` `link_health` `link_list` |

上表只列常用分组，不等同于全集；完整清单与当前数量以 `node tools/current-contract.mjs` 输出（或 MCP `tools/list`）为准。

## 文档

| 文档 | 内容 |
|------|------|
| [`docs/CURRENT-CONTRACT.md`](docs/CURRENT-CONTRACT.md) | **当前契约**：端口、工具数、生产写者、Rust 信箱状态（机器可核验） |
| [`docs/PROJECT-GOAL.md`](docs/PROJECT-GOAL.md) | 宗旨定稿与四条硬边界（正本） |
| [`docs/PRODUCT.md`](docs/PRODUCT.md) | 产品全貌、使用面、交付状态 |
| [`docs/TREE-SPEC.md`](docs/TREE-SPEC.md) | 活树字段级契约、增量事件、缺口索引 |
| [`docs/SESSION-MANAGEMENT.md`](docs/SESSION-MANAGEMENT.md) | 会话注册、子会话管理、CDP 边界、事故教训 |
| [`docs/MODEL-SCORECARD.md`](docs/MODEL-SCORECARD.md) | 模型选型评分（三榜单+实测） |
| [`docs/work-discipline.md`](docs/work-discipline.md) | 工作纪律：树状留痕、五件齐全 |
| [`docs/INSTANCE-ONBOARDING.md`](docs/INSTANCE-ONBOARDING.md) | 实例接入契约 |

## 开发

```bash
npm test                           # 全量测试（内部是串行跑，原因见下）
node doctor.mjs                    # 体检：服务 / 数据 / 进程，红项带修复命令
node clients.mjs                   # 本机 Agent 客户端：注册 / 配置 / 工具三层状态；--wire <id> 写入
node material-inventory.mjs        # 素材台账：体量 / 引用 / 交付 / 缓存；--print-rules 查看与导出判据
node service.mjs status            # 服务状态
node service.mjs stop              # 停止
```

> 全量测试必须串行（`--test-concurrency=1`）：各测试文件共用 `~/.agent-link`、端口和临时目录，并发会互相干扰出假失败。

## 状态（2026-12-13）

- 后端：树写入 / 增量构建（G-TREE-07 闭合）/ 字段审计（G-TREE-05 闭合）/ ownership plan-apply（S4）/ file-events 自动采集
- 覆盖：42 个项目 / 316 节点，其中素材型项目不要求 git，但有台账与引用追踪
- 测试：**1042 项中 1018 项通过**，24 项未过（97.7%）。未过的构成：
  - 20 项 `bridge-*`：单文件跑全绿、全量才红 —— 测试间状态泄漏，不是功能坏
  - 4 项 面板控制台：前端默认视图已改为「全宽工作列表」（`TreeTech.render` 只在科技树模式调用），
    这组用例仍按科技视图路径写，属测试未同步；修它要重写用例，不是补丁
- 授权目录：8 个精确根，不再有整体根；重叠根按**最长前缀**取，不依赖声明顺序
- 待做：G-TREE-04（活动流节点）、G-TREE-06（剪枝 / 墓碑）、打包分发
- 发布后再做：授权目录加 `instance` 字段，同一路径被两个实例声明时报 `ROOT_CONFLICT`
  （用于"目录嵌套但实例独立"的场景，如 qoder 工作区里的 qoder.cn）。发布事宜与 win-main 协商

## 许可

见 [LICENSE](LICENSE)。
