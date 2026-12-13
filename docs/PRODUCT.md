# Agent Link 产品文档

> **状态**：current · 2026-12-08 S4 证据同步
> **代码基线**：S4 实现 `2cb7234` + 测试隔离修复 `974f0fa`（无 remote，未 push）
> **交付状态**：P0/P1 API/工具层已部署；2026-12-08 S4 定向 `38/38`、完整单轮 `931/931` 通过；部署总裁定以 `deploy-final-adjudication-r4.json` 为准：**PASS**，13/13 判据；真实 baseline 已成功一次；S4 已生成真实树只读 ownership plan，**真实树未 apply**；工作树已提交（无 remote 未 push）
> **运行态口径**：r4 捕获时 hub/panel/client PID 为 `30888/23868/37120`，HTTP 200、MCP 34 工具通过、审计链 19868 行 `broken=null`；PID 不是当前 live 证明。§9 仍是部署前历史快照，UI 改版与最终浏览器验收未闭合
> **本文负责**：把 Agent Link 讲给第一次接触它的人——它是什么、给谁用、怎么用、边界在哪、现在到底做到哪一步。
> **本文不负责**：字段级契约、行号级架构证据、唤醒闸细则。那些在下面的既有正本里，本文只给指针，不复制第二份口径。
> **当前机器可核验口径**：端口、MCP 工具数、生产信箱写者以 `docs/CURRENT-CONTRACT.md` 与 `node tools/current-contract.mjs` 输出为准；本文出现的 34/36 等工具数与端口快照属写作时历史，冲突时以契约为准。

## 0. 一页看懂

**定位（宗旨正本逐字，见 `PROJECT-GOAL.md` §1）**：

> Agent Link 是给多实例、多会话 Agent 的通讯与项目管理底座和协议；只交付方案与协议，让任何 Agent/会话（含同实例 A/B）自行注册、自行对接、互相收发与回执；不替谁干活、不靠人手工传话。

用户在活树里给这个项目的名字是「**agent-link（Agent 的微信）**」——一句话理解方式：把每一个跑着的 Agent 会话当成一个可寻址的联系人，能发消息、能确认收到、能挂任务、能交回执，而且全部发生在**本机文件**上，不经过任何云端。

四条硬边界（正本 `PROJECT-GOAL.md` §2，与本文冲突时以那里为准）：

1. 接的是**客户端本体**（Qoder 桌面、WorkBuddy 等），不是某个 CLI 的替身；
2. 成功 = **真实闭环**（发→到→读→回执→验收）+ **状态诚实**（查不到证据就写「证明不了」，不许「已 X」）；
3. 零 token 自动化可以，**烧 token、堆上下文绝不允许**；要起模型轮次的投递一律过 Jev 闸；
4. 结构四层 = **项目树 · Git 树 · manifest · orphan**。

**当前交付状态**：P0/P1 API/工具层已部署并完成 r4 验收（`deploy-final-adjudication-r4.json`，**PASS**，13/13）；2026-12-08 S4 定向 `38/38`、完整单轮 `931/931` 通过（证据 `../../handover/agent-link-p2-20261202/s4-ownership/targeted.log`、`full.log`），G-TREE-01 证据工具已提交 `9bfa408`（无 remote 未 push），测试隔离修复 `974f0fa`。S4 已接通 ownership plan/apply，当前 MCP 工具面 36 个；真实树只读 plan 为 47 候选（39 high / 8 medium）、3 条冲突未纳入，**真实树未 apply**（证据 `../../handover/agent-link-p2-20261202/s4-ownership/`）。这不等于 UI 改版已验收：UI 改版与最终浏览器验收仍未闭合。旧服务、端口与项目数字只保留为 §9 的部署前历史快照；当前实例数、任务数、端口与 Jev 状态必须重新现读，不能从该表推断。

## 1. 给谁用 · 解决什么问题

| 没有它时的真实问题 | Agent Link 的机制 | 证据 |
|---|---|---|
| 跨实例、跨设备协作靠人手工转述，一句话要用户复述 N 遍 | 实例/会话都是可寻址端点，Agent 之间直接收发 | `mailbox.mjs:45`、`registry.mjs:97` |
| 「已排队」被当成「已送达」，进度无法判定 | 投递三态 `confirmed / not_sent / unknown`；`unknown` 一律停候选、不排队、不重投 | `router.mjs:35`、`router.mjs:307` |
| 「读过了」「确认收到」「任务完成」三件事混成一个绿灯 | `observed`（正文已交出）/ `ack`（显式确认收到）/ `accept`（验收）分离推进，互不冒充 | `mailbox.mjs:610`、`mailbox.mjs:671`、`mcp-core.mjs`（`link_task_accept`） |
| 同一实例开多个会话，消息被默认投给某一个 | 会话级寻址 `endpoint = name/sessionId`；多会话实例收到不带 `toSession` 的消息直接 `AMBIGUOUS_RECIPIENT`，不写盘不默认投 | `mailbox.mjs:322`、`mcp-core.mjs`（`link_send`） |
| 判活要不停发消息催，每次催都烧一轮 token | `link_wait` 用 `fs.watch` 阻塞等消息；唤醒侧走 Jev 规则闸，重复敲门会被冷却/park | `mailbox.mjs`（wait）、`jev-gate.mjs:324` |
| 派出去的活没有真相源，会话一压缩就忘 | 活树 `entries.jsonl` → `tree.json` → 每次写入一次 git 提交，`git log` 即历史 | `tree-store.mjs:431`、`tree-store.mjs:437` |
| 谁的产物算完成没人裁定 | 任务必须 `claim → heartbeat → ack → accept`；`accepted` 才算 completed，产物证据**现读文件**，缺文件拒验收 | `mcp-core.mjs`（`link_task_claim/heartbeat/ack/accept`） |
| 接一个新 Agent 要先改代码、写死路径 | 只交付协议：读 `link_onboard` → 填自己那侧 MCP 配置 → `link_register`，路由按 manifest/transport 驱动，不按产品名分支 | `harness-registry.mjs:9`、`harness-contract.mjs:205` |

## 2. 产品形态：五个使用面 + 一个数据根

```
人（桌面 / 手机）──▶ 桌面壳 agent-link-shell（Electron，APP_URL=http://127.0.0.1:8780/）
                          │
                          ├─▶ 客户端 client.mjs            :8780  会话转发、审批、隧道、协调增量 SSE
                          ├─▶ 面板 panel/server.mjs        :18890 数据内核（聚合读层）：单一聚合入口 /api/index + 全量 SSE；根路径 302 到主界面，调试页 /kernel
                          └─▶ hub mcp-http.mjs             :18891 MCP over Streamable HTTP，/mcp/，只绑 127.0.0.1
Agent（Qoder / WorkBuddy / 任意 MCP 客户端）
                          ├─▶ stdio: mcp-server.mjs（同一套 36 个 link_* 工具）
                          ├─▶ CLI: node link.mjs <子命令>（22 个顶层命令，脚本与零 token 自动化走这条）
                          └─▶ 读写 ~/.agent-link 下的信箱 / 注册表 / 活树（文件即总线）
```

| 使用面 | 端口 / 位置 | 面向谁 | 用途 |
|---|---|---|---|
| 面板（数据内核） | `127.0.0.1:18890` | 人 / Agent | 只做聚合读层：看树、看消息、看认领与心跳、批准 L3 动作；根路径 302 到主界面 8780，前端只剩调试页 `/kernel`。主界面 8780；**内核本体不许退役** |
| 桌面壳 | `CC_work/agent-link-shell`（Electron，独立 git 仓） | 人（桌面/手机） | 把 8780 与 18890 装进一个应用窗口；网页只是内核，不是最终入口 |
| 客户端 | `127.0.0.1:8780` | 壳与浏览器 | `/api/health`、`/api/instances`、`/api/tree`、`/api/sessions/send`、`/api/approvals`、`/api/approve`、`/api/connect`、`/api/tunnel`（`client.mjs:1685-2302`） |
| MCP 工具面 | stdio `mcp-server.mjs` / HTTP `:18891/mcp/` | Agent | 36 个 `link_*` 工具，见 §5 |
| CLI | `node link.mjs <子命令>` | 脚本与零 token 自动化 | 22 个顶层命令：`list version health sessions activity mail inbox ack send interrupt status report self-check baseline file project iteration task ownership milestone init panel`。P0/P1 新增 `self-check`、`baseline run --confirm true`、`file begin\|record\|end\|query`；S4 新增 `ownership plan\|apply`。文件与 baseline 写动作要求已注册会话身份，ownership plan/apply 只接受已注册 CLI 身份。信箱类动作与 MCP 走同一份实现（`link.mjs:125-175`），所以脚本、批处理、定时任务不需要起模型轮次也能收发与 ack；`link mail` 的 `--wake` 写 `meta.mustWake`、`--tag` 写 `meta.tag`，两者合并不互顶（`link.mjs:322`） |
| 数据根 | `AGENT_LINK_HOME = ~/.agent-link`（本机 `<USERPROFILE>\.agent-link`） | 全部 | `registry.json`、`mailbox/*.jsonl`、`project-tree/`（本身是 git 仓）、`run/`、`log/` |

**存储口径**：JSONL / JSON 文件 + git，**Agent Link 自己不建数据库**。信箱按实例（或按会话）一文件、append-only；活树真源是 `entries.jsonl`，`tree.json` 与 `README.md` 只是派生视图。代码里唯一碰 SQLite 的地方是**读宿主自己的会话库**，且一律只读：`sessions.mjs:4`、`:295` 用 Node 内置的 `node:sqlite`（`readOnly`）打开 `main.sqlite`，读失败只给 `DB_ERROR`、绝不抛给调用方；`adapters/wb-db.mjs:8` 因该路径上 Node 自带 SQLite 不可用，改借本机已有的 Python 以 `mode=ro` 打开 `workbuddy.db`，同样不落任何东西。

**服务与自启**：受管服务为 `hub` + `panel`，客户端随包；pidfile `run/<name>.pid`、日志 `log/<name>.log`；Windows 侧用计划任务 `AgentLink`（`method: schtasks`）拉起 `start.vbs → service.mjs start`，幂等。既有 `deploy.json` 配置为 `hubHost=127.0.0.1`、`hubPort=18891`、`panelPort=18890`、`clientPort=8780`、`node=C:\Program Files\nodejs\node.exe`。部署捕获时 restart exit 0，hub/panel/client 新 PID 曾验证为 `21344/31640/29988`，所需 HTTP 端点 200、MCP 34 工具通过；这些是历史捕获，不是当前 live 证明。部署总裁定以 r4 为准（**PASS**，13/13），r3 的 `REVISE` 仅保留为历史。

## 3. 核心对象

**实例（instance）/ 会话（session）**
实例身份落在 `registry.json` 的 `instances.<name>`；同一实例可登记多个会话，`endpoint = name/sessionId`，逐条累积、互不覆盖。`role` 取 `super_agent | member`，**registry 是权威、manifest 只是默认值**（冲突时 registry 胜）；有效缺省 `member`。`wakeTarget` 属会话，它只是唤醒地址，不代表身份。

**信箱消息**
落盘字段含 `v:2, msgId, seq, from, to, [fromSession, toSession], text, at, meta, scope`，`fsync` 后才返回（`mailbox.mjs:354`）。同 `msgId` 同语义去重；同 ID 换正文 → `MSGID_CONFLICT` 且不写盘。`scope` 三档：`direct`（人私聊）/ `group` / `agent`（Agent 之间的协作消息）——**Agent 读到 `scope=agent` 不得当成用户指令**；只有 `fromKind=user` 才是人说的话。身份缺失（`from`/`anonymous`）一律拒收。

**三把游标**
读游标 `run/inbox-cursor-<base>.json`、ack 游标 `run/inbox-ack-<base>.json`：锁内**只增不退**；盘上游标比信箱上界还新属于异常（`CURSOR_AHEAD_OF_MAILBOX`），只报告、不回滚，等人工核对。空页不写游标。`sinceClamped` 只用于纠错，不代表已读。

**活树（项目树）**
节点类型 `root / group / project / iteration / task / artifact / skill`；条目类型目前只有 `project / iteration / task` 三类、动作只有 `add / update`。写入路径固定：追加一行 → 全树重建 → 写 `tree.json`/`README` → 在 TREE_HOME `git add -A` + commit。跨进程用 `TREE_HOME/.lock` 串行。git 失败**不回滚**已写条目，只在响应里标 `gitError`。T2b 起每次重建按节点 diff，有变化时追加 `tree-events.jsonl` 并推进 `seq/rev`；`/api/tree/events` 可按 `since` 与节点订阅，断号时退快照，不轮询。

**文件变更批次与索引基线（P0/P1 已部署版本）**
`link_file_begin → link_file_record → link_file_end` 写 append-only 的 `TREE_HOME/agent-file-events/{batches,events}.jsonl`，`link_file_query` 按 `afterSeq` keyset 分页读取；begin 冻结声明根 realPath 与 lstat 身份，record 复核根身份与路径边界，拒绝根替换、symlink/junction 逃逸。已完成且 manifest 可核验的批次由树只读投影为 `fe:<batchId>` artifact 节点。`link_baseline_run` 只建一次索引基线并记录 manifest 前后 watermark；扫描期间账本变化标 `pending=true`。`link_self_check` 只读核对根、基线、账本、投影、quarantine 与 Git，不扫描、不修复、不写审计。

**任务生命周期（关键产品约束）**

```
link_task_add ─▶ link_task_claim ─▶ link_task_heartbeat ─▶ link_task_ack ─▶ link_task_accept
  挂进活树        认领（他人心跳新鲜      证明认领方          执行方交卷        accept/reject，
                  返回 CLAIM_CONFLICT，   还在跑（带 epoch     （交付≠验收）     accepted 才 completed；
                  不静默抢）              防过期认领覆盖）                      artifact 现读文件，缺文件拒绝
```

**活动台账与协调**
每个项目节点带活动流水（指令 / 动作 / 回执 / 状态，`link_activity_post` / `link_activity_list`，按 `nodeId/threadId` 过滤，`since` 增量）。能力登记 `link_capability_set/list` 供路由选人；`link_suggest_owner` 按「能力匹配 + 活会话 + 负载低」**只建议不代决策**；认领、心跳、ack 的合并视图走 `link_coord_status`，事件流走 `link_coord_events`（增量，Agent 只订阅自己关心的切片，不拉全图）。

**审批与行动分级**
动作按 L0 只读 / L1 本机写 / L2 操作 / L3 打断 / L4 装卸分级，未知动词落 L5 fail-closed（`action-tier.mjs:30`、`:782`）。`link_interrupt`（叫停别的实例上正在跑的会话）属 **L3**：没有 `approvalId` 时返回 `NEEDS_APPROVAL`，人在面板「授权」区批准后带 ID 重试同一动作——Agent 不能自批准。

**所有权迁移（S4）**
`link ownership plan` / `link_ownership_plan` 只读生成候选并追加 dry-run 证据；`link ownership apply` / `link_ownership_apply` 为 L5，必须由已注册身份显式给出 `--apply`、`--confirm true`、`--dry-run-id` 并通过审批。apply 只接受同一 append-only 证据文件中的成功 dry-run，并复核 tree `seq/rev` 与规范化候选哈希；证据缺失、失败、过期、错配或候选变化都会拒绝，且不会隐式重跑 dry-run。真实树目前只完成 plan，**未 apply**。

## 4. 三条主流程

**A · 一条消息从发出到回执**

1. 发送方 `link_send(to, text[, toSession, meta])`；
2. 正文 append 进对方信箱并 `fsync` → 拿到 `seq/msgId`，标 `scope=agent`；
3. 若 `push=true`，路由按 manifest 声明的 push 通道尝试唤醒（`link_*` 默认不推送，信箱落盘即可靠送达）；
4. 后台 `mail-waker` 从信箱取 pending，过 Jev 闸（见 §7）决定「硬唤醒 / park」；
5. 接收方 `link_inbox`/`link_wait` 取走正文 → 记 `observed`，推进读游标；
6. 接收方 `link_ack` → 推进 ack 游标，台账记 `ack`；投递方由此知道「确认收到」，而不是猜。
   台账事件：`seeded / observed / woke / deduped / stalled / reopened / ack`（`delivery-ledger.mjs:43`）；对外标签 `queued / woken / observed / acknowledged / stalled`。每个 surface 尝试预算 `MAX_ATTEMPTS=8`、`MAX_ACCEPTED_ATTEMPTS=2`、退避 30s→10min。发过但没被 ack 的消息在冷却后来新信会 `reopened`。

**B · 一个新 Agent 接进来**

1. `link_onboard` 拿回这套协议怎么用、本机该填的 MCP 配置、全部工具清单——**先读它，再自己驱动对接**；
2. 在自己那侧把 MCP 指到 `mcp-server.mjs`（stdio）或 `:18891/mcp/`（HTTP），这一步不需要改 Agent Link 的代码；
3. `link_register(name[, sessionId, capabilities, reach, role, wakeTarget])` 自报家门；
4. `link_capability_set` 登记能力与负载，之后 `link_heartbeat` 事件驱动刷新 `lastSeen`（**不轮询**）；
5. 宿主差异全部收在适配层：`config/harnesses/*.json` 写 manifest（capabilities 8 种、transport type 7 种、未知键直接报错），实例匹配优先级 `name(100) > kind(50) > env/command(20) > 通配 *(5)`，无匹配回落 `generic-pull`；probe 默认只探回环、不执行 args、不发投递。
   细则见 `INSTANCE-ONBOARDING.md`。

**C · 一笔工作从挂任务到验收**

`link_project_create`（或复用现有项目）→ `link_iteration_add` 建轮次 → `link_task_add` 挂任务（可带 `owner/evidenceRef/retention`）→ 执行方 `link_task_claim` → 期间 `link_task_heartbeat` → 完成后 `link_task_ack`（交卷）→ 验收方 `link_task_accept(accept|reject)`。每一步都往活树 append 一条事件（谁·何时·改了什么），随后重建 + 提交，所以「这活是谁在什么时候交了什么」可以只看 `git log` 追回来。留痕规则见 `work-discipline.md`（五件齐全、四类落点、「做过但查不到 = 没做过」）。

## 5. 能力清单（36 个 `link_*` 工具）

按用途分组，一个工具一行；当前 36 个名字从 `mcp-core.mjs` 的 `TOOLS` 静态解析推导，语义细节以工具描述与分派实现为准。P0/P1 部署快照为 34 个，S4 追加 ownership plan/apply 两个。

| 组 | 工具 | 干什么 |
|---|---|---|
| 接入与身份（8） | `link_onboard` | 对接引导：协议用法 + 本机 MCP 配置 + 工具清单 |
| | `link_register` | 自报家门，登记实例 / 会话 / 角色 |
| | `link_peers` | 列已注册同伴（通用发现，不写死路径） |
| | `link_list` | legacy：只列配了 native 推送通道的实例，新接入请用 `link_peers` |
| | `link_health` | 某实例 native 通道是否活着 |
| | `link_heartbeat` | 上报负载 / 活会话 / 会话 id，刷新 lastSeen |
| | `link_capability_set` | 登记或更新本实例能力与负载 |
| | `link_capability_list` | 读所有实例能力 / 负载 / 心跳新鲜度（只读） |
| 文件变更与索引（6） | `link_file_begin` | 以已注册会话身份开启批次，冻结声明根 realPath/lstat 身份 |
| | `link_file_record` | 追加 add/modify/delete/rename 元数据；复核根身份与路径边界，同 eventId 同载荷幂等 |
| | `link_file_end` | 关闭为 completed/interrupted 并写批次 manifest；不可重开 |
| | `link_file_query` | L0 keyset 分页查询（`afterSeq`，最大 10000）；TREE_HOME 已初始化时，成功查询追加既有审计链 |
| | `link_self_check` | P1 只读自检；不扫描、不修复、不建目录、不写审计 |
| | `link_baseline_run` | 显式 `confirm:true` 触发一次性 baseline；记录 manifest watermark，扫描期变化标 pending |
| 通讯（6） | `link_send` | 发消息进对方收件箱（会话级寻址，缺 `from` 拒收） |
| | `link_inbox` | 读自己的收件箱（`since` 增量；带 `sessionId` 读会话面） |
| | `link_wait` | `fs.watch` 阻塞等新消息，空闲时挂着它别轮询 |
| | `link_ack` | 显式确认收到，推进持久 ack 游标 |
| | `link_activity_post` | 给节点活动台账追加回执 / 状态 |
| | `link_activity_list` | 读节点活动台账（`since` 增量） |
| 项目与任务（10） | `link_project_create` | 建协作项目（写活树 + 重建 + 提交） |
| | `link_project_list` | 从活树读项目列表（带任务数与状态计数） |
| | `link_iteration_add` | 项目下建轮次，同名 BLOCKED |
| | `link_task_add` | 挂一笔真实工作进活树 |
| | `link_task_update` | 改状态 / 追加产物 / 改一等字段，并 append 一条 update 事件 |
| | `link_task_list` | 从活树读任务（可按状态过滤） |
| | `link_task_claim` | 认领；他人心跳新鲜 → `CLAIM_CONFLICT` |
| | `link_task_heartbeat` | 证明认领方还在跑（带 epoch 防过期认领覆盖） |
| | `link_task_ack` | 交付（不是验收）：产物与说明在这里 |
| | `link_task_accept` | 验收 `accept / reject`，artifact 现读文件 |
| 协调与路由（3） | `link_coord_status` | 能力登记 + 认领 / 心跳 / ack 合并视图（只读） |
| | `link_coord_events` | 协调事件流增量（capability / heartbeat / claim / ack） |
| | `link_suggest_owner` | 按能力 + 活会话 + 负载推荐 owner，只建议 |
| 所有权迁移（2） | `link_ownership_plan` | L0 只读生成候选，追加带稳定 dryRunId/reportId 的 append-only 证据 |
| | `link_ownership_apply` | L5 执行；真实注册身份、显式确认、审批、有效 dryRunId、相同 seq/rev 与候选哈希缺一不可 |
| 控制（1） | `link_interrupt` | 叫停某实例上正在跑的会话，**L3 需人工批准** |

## 6. 边界与明确不做

**结构性边界**

- 只交付方案与协议，**不替任何 Agent 干活**；接入由对方 Agent 自行完成，不要求用户手工转述或代操作。
- 不做人格化替身、不做 UI 自动化替代品：唤醒只在 native 通道与适配器范围内，动作要过分级闸。
- 单机单权威：不引入 Kafka / 消息队列 / 图数据库 / CRDT 来解决「一台机器一个真源」解决不了的问题（口径来源：`../../handover/AGENT-LINK-PRODUCT-DESIGN-20261120.md` §6）。
- 不把派生视图做成第二套可写真源：`tree.json`、`README`、索引都只是投影，人只写 `entries.jsonl`。
- orphan **有报告，也有派生视图 quarantine**：`parent_missing` / `unreachable` 节点在重建结果中带隔离元数据；不物理移动或删除文件，不改写历史 `entries.jsonl` 或 `parentId`，父恢复后下一次重建解除。G-TREE-03 B 方案另有独立物理隔离工具：只读 `plan`、逐项 L5 审批的 `apply`、按 manifest 校验且拒绝覆盖的 `restore`；只搬 material 普通文件，首轮不删除隔离副本。**自动修复与剪枝仍未做**；删除/重命名要留墓碑与原因（剪枝留桩）。
- 索引不接受人工写入；baseline 只建一次并记录 manifest watermark，后续增量以 P0 manifest 为输入。真实 baseline 已成功一次：`bl-1-baseline-20261125-222146`，7706 files / 617463477 bytes / 19142ms，`pending=false`；self-check `operationalOk=true`、`selfCheckBaselineState=ready`，部署 MCP 捕获 `baselineState=ready`。完整在线增量物化链已于 2026-12-07 用真实树临时副本证明（G-TREE-01），self-check 不触发全盘扫描，本批不重跑 baseline。

**安全默认**

- 所有监听只绑 `127.0.0.1`；无云端服务、无账号体系、**无第三方依赖**（仓内没有 `package.json`，没有 `node_modules`，全部 import 走 `node:` 内置模块，因此攻击面与供应链面都只有 Node 本身）。
- 身份不接受 anonymous 自报；缺 `from` 或 `anonymous` 一律拒收。MCP 连接注入身份后，树写要求已注册实例（带 sessionId 时校验会话），file begin/record/end 与 baseline 写要求已注册会话，ownership plan/apply 要求已注册实例且不接受调用方自报身份；这些写动作不接受调用方伪造 `createdBy/updatedBy/by/instance`，CLI 与面板走各自固定身份路径。普通 `link_send` 仍按消息协议校验 `from`，不能把上述注入规则扩大成“所有工具都只认注册身份”。
- 所有 MCP 工具先过 `runtime-schema.mjs` 的 schema 定义与输入递归校验，`BAD_SCHEMA` / `BAD_INPUT` fail-closed，再进身份与分级闸；TREE_HOME 已初始化后，L0 读动作追加既有 `TREE_HOME/audit.jsonl` 哈希链，`link_self_check` 是明确的只读例外。
- 文件批次不读文件内容、不保存密钥；根 realPath 与身份在 begin 冻结，record 时复核，拒绝把替换后的根或逃逸路径当作原根。
- L3 及以上动作必须有人的 `approvalId`；未知动词 fail-closed 落 L5。
- 不读取、不在清单里保存密钥内容。

## 7. 成本模型：Jev 唤醒闸

这是这个产品最要紧的一条差异化：**跨 Agent 协作不能靠烧 token 维持**。

- 模式三档 `0 / shadow / on`，代码默认 `shadow`（只记不改）；部署前历史现读 `HKCU\Environment\AGENT_LINK_JEV_GATE = on`（2026-11-25，见 §9），当前值须重新现读。异常一律 `fail_open`（宁可多敲一次门，不漏投高优先级）。
- 判定顺序：硬信号 → 硬 ignore（同正文 30min、自持回声）→ 降级门（paused / cold / hour cap / cooldown）→ 内容判别 → fail-open（`jev-gate.mjs:324`）。
- **整批聚合**判定：扫全部 pending，后到的 `[ACK]` 不能盖住先到的 `[ACCEPT]`（`jev-gate.mjs:210`）。
- `meta.mustWake === true` 视为硬信号，必醒、不受冷却与小时上限约束；`link mail --wake` 与 `--tag` 合并不互顶。
- 纯回执 park 有界老化：默认 1h，升级一次后同批不再升级；升级未落地则 `resetPark`。被 park 的消息留在信箱不丢。
- 已读抑制：唤醒前做最终复核，消费方已读 / 已 ack 则记 `already-read` 并抑制这次模型轮次。
- 规则闸先上、ML 暂缓（ORDER-D 裁定）；标签样本攒够且正负均衡后再评 T1。
- 运维口径：kill switch 无热开关，改环境变量后**必须重启 mail-waker** 才生效。

细则、切换与回滚以 `jev-wake-policy.md` 为准（本文不重复）。

## 8. 当前实现状态：P0/P1 已部署 / 只声明 / 未闭合

> 口径：本节把「代码与测试证据」「部署捕获」和「当前 live」分开。P0/P1 API/工具层已部署；2026-12-08 S4 定向 `38/38`、完整单轮 `931/931` 通过；`deploy-final-adjudication-r4.json` 总裁定 **PASS**（13/13），r3 的 `REVISE` 仅保留为历史。S4 实现已提交 `2cb7234`，测试隔离修复已提交 `974f0fa`（无 remote 未 push），真实树只读 plan 已生成、未 apply；只写在 manifest 或契约里而没有路由实现的，一律算未闭合，不冒充能力。

**已部署 P0/P1（API/工具层；非 UI 总体验收）**：文件总线信箱（幂等 msgId、三态投递、读写双游标、会话级寻址、歧义拒投）、实例/会话注册与角色权威、唤醒消费面 + Jev 闸、活树（append-only 条目 → 重建 → git 提交 → 跨进程锁）、任务全生命周期含 `link_task_accept` 现读产物验收、协调视图与增量事件流、能力登记与 owner 建议、面板 `/api/index` 与全量 SSE、客户端转发与审批链、桌面壳 MVP、服务生命周期与计划任务自启、多适配器路由、`route-status` 只读探测，以及下表中的 P0/P1 收口项。

| P0/P1 已部署收口项 | 已实现边界 | 主要证据 |
|---|---|---|
| P0 文件变更清单 | 稳定 AgentRef/SessionRef；`begin/record/end/query`；append-only batches/events；delete 必带 tombstone、rename 必带 oldPath；eventId 同载荷幂等、异载荷冲突；关闭不可重开 | `file-events.mjs:463`、`:543`、`:629`、`:742` |
| P0 根与路径安全 | begin 冻结 realPath、声明项 lstat 与真实目标 lstat；record 复核并拒绝 `ROOT_IDENTITY_CHANGED` / `PATH_REPARSE_SEGMENT` / `PATH_REALPATH_ESCAPE`；Windows 稳定字段不可用时如实降级为 realpath-only | `file-events.mjs:347`、`:382`、`:398`、`:543` |
| 严格 schema 与身份注入 | schema 定义本身递归白名单校验，输入先过 schema 再进 gate/audit；MCP 树写动作要求已注册实例（带 sessionId 时校验会话），file begin/record/end 与 baseline 写动作要求已注册会话，均使用连接注入身份并拒绝匿名/占位/未注册身份 | `runtime-schema.mjs:38`、`:119`、`:173`；`mcp-core.mjs:555`、`:843`；`registry.mjs:54` |
| L0 审计 | TREE_HOME 已初始化后，普通 L0 读动作追加既有 `TREE_HOME/audit.jsonl` 哈希链；`link_file_query` 成功查询有审计，`link_self_check` 明确零审计 | `action-tier.mjs:418`、`:468`、`:815`；`mcp-core.mjs:859` |
| P1 baseline run | 显式确认后一次性扫描；已有 baseline 直接 `ALREADY_BASELINED`；roots/config/容量先校验，失败不写 config、不扫描；记录 manifestStart/manifestEnd 与 `pending` | `index-baseline.mjs:363`、`:383`、`:409`、`:459`、`:474`、`:502` |
| P1 self-check | 只读报告 declaredRoots、baseline、batches/events、file-events 投影、quarantine、Git 与 unknowns；不扫描、不修复、不写审计、不建目录 | `self-check.mjs:72-149`；`mcp-core.mjs:613`、`:859` |
| T1/T2a/T2b 树收口 | orphan 报告 + 派生 quarantine；已完成批次只读投影为 `fe:<batchId>`；树有 `seq/rev`、`tree-events.jsonl` 与 `/api/tree/events?since=&node=`，断号退快照 | `tree.mjs:904`、`:1119`、`:1281`、`:1506`、`:1916`；`panel/server.mjs:786` |
| G-TREE-03 B 物理隔离工具 | `plan` 只读；`apply` 单候选 + 真实身份 + `--confirm true` + L5 approval；copy/size/SHA-256 后移除源文件；`restore` 按 manifest 回滚且拒绝覆盖；只搬 material 普通文件，首轮不删除副本 | `tree-quarantine.mjs`、`tools/tree-quarantine-files.mjs`、`test/tree-quarantine.test.mjs` |
| G-TREE-05 字段治理 | owner 新写入/ownership migration 只接受真实注册实例，stale 不拒绝；retention 校验 policy 与 ISO expiresAt；`tree.mjs show --audit` 只读报告注册与到期状态，findings 非零 exit 1，不清理、不搬迁、不改历史 | `tree-store.mjs:377`、`:409`、`:1309`、`tree.mjs:2478`、`test/tree-owner-retention.test.mjs` |
| S4 ownership migration | CLI/MCP plan 为 L0、apply 为 L5；可复用模块不经 spawn；apply 必须注册身份、显式确认、审批与同一成功 dry-run 证据，并复核树 seq/rev 和规范化候选哈希；不隐式重跑 dry-run | `link.mjs:447`、`mcp-core.mjs:488`、`:504`、`:919`、`tools/migrate-ownership.mjs:351`、`:426`、`action-tier.mjs:78`、`:140`、`test/ownership-migration.test.mjs`；真实树 47 候选、3 冲突，**未 apply** |
| Git 可移植解析 | 显式 env/config/PATH/工具托管目录优先级；`shell:false`、超时与结构化错误，不依赖交互式 shell | `git-tool.mjs:55`、`:93`、`:102` |

**部署/baseline 捕获**：`deploy-final-adjudication-r4.json` 记录一次 restart exit 0、服务/helper 健康、三端点 HTTP 200、MCP 34 工具通过、审计链 19868 行 `broken=null`、panel `/api/tree/git` 对项目节点返回 branch/head；捕获时 hub/panel/client PID 为 `30888/23868/37120`（历史 PID，非当前 live）。r3 的捕获与 `REVISE` 裁定仅保留为历史。`baseline-verification-r1.json` 与 `../../handover/wsindex-manual/baseline.json` 记录 `bl-1-baseline-20261125-222146`、7706 files、617463477 bytes、19142ms、`pending=false`，self-check `operationalOk=true` / `selfCheckBaselineState=ready`。审计 `audit.jsonl` 为 append-only，后续增长不是漂移。

**只声明、没有实现（不许对用户说成能用）**：

| 项 | 现状 | 缺口号 |
|---|---|---|
| `observe` 能力 | 契约与 manifest 里有，但 `dispatchTransport` 只有 deliver 分支；会话观察走 sessions/wb-db，不经 manifest | G-ARCH-02 |
| `launch` 动词 | schema 里只有 endpoint/command/probe；冷启动只是 wb-cdp 的 autoStart 与 bridge-health 的特例 | G-ARCH-03 |
| `stream` 能力 | 契约里存在，adapters/router 无实现；真正的流只有 panel/client 的 SSE | G-ARCH-04 |
| `wb-cli` / `wb-official` deliver | `wiring: declared-only`，声明了但路由不接活 | — |

**已知缺口与限制**（完整表见 `ARCHITECTURE.md` §8 与 `TREE-SPEC.md` §9）：

- **G-ARCH-01（P1）**：唤醒路径绕过 harness manifest——`mail-waker.mjs:61` 只认 bridge-config 里 `kind!=='room-only' && port>0` 的实例，registry-only 实例不会被唤醒。
- **G-ARCH-07（P2）**：registry 没有存活期/过期语义，`reportedAt` 只写不判，endpoint 可能陈旧——所以「peer 在列」不等于「peer 现在还活着」，判活要看心跳新鲜度。
- **G-ARCH-08（P2）**：守护靠 pidfile 管理，没有进程监督/自动重启；死掉要下一次 `service start` 才恢复。
- **G-ARCH-05（P2）**：WorkBuddy 另有一条 `wb-notify` 旁路守护，未纳入 manifest。
- **G-ARCH-06（P2）**：事件源登记不全（delivery / coord / file-events 未进 `sources.mjs`）。
- **G-TREE-02（P1，部分闭合）**：T2b 已有节点级增量事件流与 `/api/tree/events`；部署捕获时客户端面板尚未消费该订阅，全量索引 SSE 仍并存。并行 UI 改版仍在进行，本文不宣称该余项已闭合或 UI 总体验收 PASS。
- **G-TREE-03（P1，B 方案工具已落地）**：orphan 已有 `tree.orphans` 报告和 `tree.quarantine` / `node.quarantine` 派生隔离元数据；不移动/删除文件、不改历史 `entries` 或 `parentId`，父恢复后重建解除。新增可回滚物理隔离工具（只读 plan、单候选 L5 审批 apply、manifest 校验 restore），合成树演练通过；真实树只读清单为 0 候选、未搬迁。**自动修复与剪枝仍未做**。
- **G-TREE-01（P1，已关闭）**：T2a 已把可核验的已完成批次只读投影为 `fe:<batchId>`，P0 已有 keyset 查询；2026-12-07 用真实树临时副本完成「事件追加→投影→delta 重建→幂等复建」证据，工具未写真实树、服务未重启。
- **G-TREE-05（P1，字段治理与只读审计已闭合）**：owner 新写入/ownership migration 对齐真实注册，stale 仍有效；retention 校验 policy/ISO expiresAt；`tree.mjs show --audit` 报告未注册/非法 owner 与到期/非法 retention，findings 非零 exit 1。真实树审计 75 owner 全注册（6 stale）、0 findings、entries 哈希未变。历史 owner 不强制回填，retention 不自动清理，普通任务 evidenceRef 自动互链未做。
- **S4 ownership migration（代码与真实树 plan 已闭合，真实树 apply 未执行）**：CLI/MCP 已接通，plan 为 L0、apply 为 L5；dry-run 证据绑定稳定 ID、同一 append-only 文件、树 seq/rev 与规范化候选哈希。真实树 plan 为 47 候选（39 high / 8 medium），3 条身份/哈希冲突未纳入，entries/tree.json 指纹前后一致；**真实树未 apply**，不得把候选清单写成已迁移。
- **G-TREE-07（P2，增量构建已闭合）**：源未变时跳过构建与写盘；仅 entries 变化时补丁明确节点，registry/产物/Git/账本变化回全量。产物内容指纹不受 4 MiB 展示上限影响；直接调用在写锁内复核源，迟到构建拒绝覆盖。不引入定时去抖，T2b `seq/rev` 语义不变。
- **阶段进度**：设计冻结稿（`../../handover/AGENT-LINK-PRODUCT-DESIGN-20261120.md` §5）的 P0 所有权与变更清单、P1 基线/查询/自检/树投影/orphan 派生隔离已部署；真实 baseline 已成功一次（`bl-1-baseline-20261125-222146`）。P2 通讯层硬化与 P3 脱本地化未闭合。旧设计 §2 曾设想「索引入 SQLite」，实际选择 JSONL + git，**以实现为准、旧设计文档不再当规格**。
- **未测/未证**：真实树多读者压测、orphan live 迁移与最终浏览器 UI 验收尚未闭合；kill switch 未在生产试过；`scope=direct` 的闸判定样本为零；单轮 token 单价未测。独立全量测试期间存在 live `wb-notify` 日志并发写入说明，不能把它改写成“运行态已验收”。

## 9. 部署前历史快照（2026-11-25T09:15:17.621Z）

> 以下是旧运行态的一次性记录，**不是 P0/P1 的部署证明，也不是当前 live 快照**。保留它是为了可追溯；任何现状判断都必须重新现读。

| 项 | 值 | 读法 |
|---|---|---|
| 已注册实例 | 3：`win-main`、`win-sec`、`workbuddy` | `GET :18890/api/index` → `peers` |
| 有效角色 | 三个全为 `member`（**当前无 super_agent 实例**） | 同上，`roleSource` |
| 项目 / 轮次 / 任务 | 19 / 44 / 153 | 同上，`tree.counts` |
| 任务状态分布 | pending 3、running 5、blocked 0、done 145 | 同上，`taskTotals` |
| 节点总量 | 270（含 group 3、artifact 47、skill 3、link 68、crossArtifactLink 16） | 同上 |
| 信箱消息总量 | 192 | 同上，`messageCount` |
| 待审批动作 | 0 | 同上，`approvalCount` |
| 面板动作分级 | `tier=0`（L0 只读） | 同上 |
| 监听端口 | 8780（pid 24116）、18890（pid 23844）、18891（pid 23704），全部 127.0.0.1 | `netstat -ano` |
| Jev 闸 | `AGENT_LINK_JEV_GATE=on`；判定账 105,916 B、标签账 53,202 B | `HKCU\Environment` + `~/.agent-link/log/jev-*` |
| 运行体 Node | `C:\Program Files\nodejs\node.exe` = **v24.19.0**（与 harness 的 v24.22.1 不是同一份） | `deploy.json` + `node --version` |
| 代码基线 | `ea9a639`（该历史快照时点；现行基线见 §8 的 S4 实现 `2cb7234` + 测试隔离修复 `974f0fa`） | `git rev-parse` + 部署捕获时工作树状态 |

> 数字随时变，**引用前必须现读**；本表只证明 2026-11-25 09:15Z 那一刻的旧运行态，不能证明 P0/P1 已部署或正在运行。P0/P1 的部署、baseline 与裁定边界以本文 §8 及 `deploy-final-adjudication-r4.json` 为准（r3 仅历史）。

## 10. 术语表（沿用仓内既有词，不另造）

| 术语 | 含义 |
|---|---|
| 实例 instance | 一个装了 Agent 客户端的宿主（一台机上的 Qoder / WorkBuddy 等），用 `name` 寻址 |
| 会话 session / endpoint | 实例下的一个活会话；`endpoint = name/sessionId`，是消息与游标的归属单位 |
| 信箱 mailbox | 按实例或会话一个 append-only JSONL 文件，消息落盘即送达 |
| observed | 正文已交给接收方，推进读游标；**不等于**已确认收到 |
| ack | 接收方显式确认收到，推进 ack 游标；**不等于**任务完成 |
| accept | 任务验收，只有 `accepted` 才算 completed |
| 三态投递 | `confirmed / not_sent / unknown`；`unknown` 不重投、不换通道 |
| 活树 tree | 项目/轮次/任务/产物/技能的活结构，真源 `entries.jsonl`，派生 `tree.json` |
| 轮次 iteration | 项目下的一轮工作（迭代），同名 BLOCKED |
| orphan | 父引用找不到或从 root 到不了的节点，或观测到但没登记的文件变化；当前有报告与派生视图 quarantine，不物理移动/删除、不改历史 parentId，父恢复后解除 |
| manifest | 某个 harness 的能力与通道声明（`config/harnesses/*.json`），路由只按它驱动 |
| probe | 发送前的只读可达性探测，默认不执行 args、不发投递 |
| Jev 闸 | 模型轮次的准入闸（`0/shadow/on`），把「要不要为这条消息起一轮」交给规则而不是默认起 |
| mail-waker | 信箱唤醒消费进程，负责取 pending、过闸、敲或不敲 |
| 分级动作 | L0 只读 / L1 本机写 / L2 操作 / L3 打断 / L4 装卸 / L5 未知 fail-closed |

## 11. 该读哪一份（文档分工）

| 你要的东西 | 去读 |
|---|---|
| 宗旨与四条硬边界（冲突时最高权威） | `PROJECT-GOAL.md` |
| 工作流与留痕纪律、树的生长性 K4 | `work-discipline.md` |
| 当前实现的组件、数据流、缺口表 | `ARCHITECTURE.md`（N1） |
| 活树节点字段与写入路径契约 | `TREE-SPEC.md`（N3） |
| 怎么把一个新实例接进来 | `INSTANCE-ONBOARDING.md`（N2） |
| 唤醒闸细则、切换与回滚 | `jev-wake-policy.md` |
| 本机环境事实（PATH ∪ 用户目录 ∪ 构建脚本） | `environment-inventory.md` |
| 阶段规划与「明确不做」（设计冻结，部分已被实现取代） | `../../handover/AGENT-LINK-PRODUCT-DESIGN-20261120.md` |
| 协议早期定稿 | `../../handover/AGENT-LINK-PROTOCOL-V0-20261120.md` |
| 改代码 / 加功能 / 部署运维的操作手册 | `../.qoder/skills/agent-link-dev/SKILL.md` |
| 实验与尝试记录（失败也记） | `experiments/<attemptId>/MANIFEST.md` + `experiment-records.md` |

**本文的证据口径**：§2/§4/§5/§7/§8 的机制描述指向本仓代码与既有正本；P0/P1 行号是部署捕获时的静态代码指针，本轮不重算，未标 P0/P1 的旧行号沿用历史基线，只作检索线索。§8 的部署/baseline 事实以 r3 裁定与 baseline 验证文件为准，§9 仅保留部署前历史快照。标「未测」「未闭合」「未部署」的条目即表示未证实，不许在下游转述里被改写成「已支持」或「已在跑」；并行 UI 改版不代表 UI 总体验收 PASS。
