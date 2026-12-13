# Agent Link 架构现状（N1）

状态：N1 规格 · 2026-12-08 S4 收口。P0/P1 API/工具层已部署，并已完成一次真实 baseline；部署总裁定以 `deploy-final-adjudication-r4.json` 为准：**PASS**，13/13。S4 实现基线 `2cb7234`，测试隔离修复 `974f0fa`（无 remote 未 push）；S4 收口时为 36 个 MCP 工具，**当前工具面数量以 `node tools/current-contract.mjs` 输出为准**（不要引用本文数字），真实树只读 plan 已生成 47 条候选，**真实树未 apply**。G-TREE-01 已闭合，UI 改版与最终浏览器验收未闭合。
历史 `3593543` / T1 / T2a / T2b 行号按各自批次工作树保留；本文标「P0/P1」或「部署快照」的行号沿用部署捕获时未提交工作树的静态指针，本轮不重算。R 轨 `b071f57` 落地 role 后 `registry.mjs`/`mcp-core.mjs` 行号已漂移，现行 role 指针以 `docs/INSTANCE-ONBOARDING.md` §4.2 为准。
本文只写**当前实现**与**可定位的缺口**，不写目标蓝图。目标态一律标「目标（未实现）」并挂缺口号。
配套口径：`docs/PROJECT-GOAL.md`（宗旨与四条硬边界）、`docs/work-discipline.md`（留痕与 K4）、`docs/jev-wake-policy.md`（唤醒闸细则，本文不重复）。**当前机器可核验口径（端口 / 工具数 / 生产写者）以 `docs/CURRENT-CONTRACT.md` 为准**；本文出现的数字属写作时快照，冲突时以契约文件与 `node tools/current-contract.mjs` 输出为准。

**读表约定**
- 证据一栏是 `path:line`；未标批次的是历史基线检索线索，标「P0/P1 / 部署快照」的是部署捕获时未提交工作树的静态指针，起始行即所引代码/配置的第一行，不等于当前 live 行号。
- 「缺口」列为空＝该层已实现且有代码为证；有编号＝见文末缺口索引。
- 「N 范围」统一为「本文档负责登记」；P0/P1 已由部署批次加载，本轮 DOCS-ONLY 只同步证据与状态，不实现缺口、不重启服务、不重跑 baseline。

**运行与存储约束**：零 npm 依赖、无第三方运行时包；文件总线与活树使用 JSONL/JSON 文件 + Git，`TREE_HOME` 是专用 git 仓库，Agent Link 自身不建数据库。事件面采用 `fs.watch` / SSE，查询采用 keyset 分页；P0/P1 没有新增轮询守护。

**快照边界（B2）**：`TREE_HOME` 的 Git 只冻结结构——`entries.jsonl`、`tree.json`、`README.md`、`human-tree.json`、`.gitignore`。审计（`audit.jsonl`）、文件证据（`agent-file-events/`）、台账（`ledger/`）、审批（`approvals*`）是 append-only 旁账，既写进 `.gitignore`，也在每次写入前从索引摘除（`.gitignore` 对已跟踪文件无效）；写盘路径固定为「先摘旁账、再按白名单 `git add`、最后 commit」，不再使用 `add -A`。

**投影边界（同上一条的读侧）**：文件事件批次只有 `taskId` 能命中真实任务节点时才成 `fe:<batchId>` 节点。无归属批次（典型是 `file-events-scan` 周期扫描，天然没有任务上下文）**不建节点、不建兜底轮次**，只在 `tree.fileEvents.unmounted` 留指针（上限 200 条）并计入 `counts.fileEventBatchesUnmounted`；账本 `agent-file-events/batches.jsonl` 原样保留，回查走 `link_file_query` / `/api/file-events`。`file-events-scan` 周期扫描自 2026-12-13 起**默认关闭**（定时扫描没有任务上下文，批次 `taskId` 恒为空，只会产生无归属垃圾）；需要时显式 `AGENT_LINK_FILE_EVENTS_SCAN=1` 开启。

**读侧新鲜度（T4）**：`link_project_list` / `link_task_list` 返回 `snapshotAt` / `snapshotAgeMs`；每个项目带 `freshness{recordedHead,currentHead,state}`，`state` 为 `fresh / stale / unknown`——`stale` 的唯一判据是「树里记录的 HEAD ≠ 仓库当前 HEAD」，取不到 HEAD 就是 `unknown`，不按时间猜。`readOnlySelfCheck` 另有 `recording` 块：代码仓 HEAD 前进而 `entries.jsonl` 行数未增 → `unrecorded=true`，整体 `ok=false`；只报告，不自动补写。

## 1. 分层总览

```text
宿主 harness（Qoder / WorkBuddy / 任意 MCP 客户端）
   │  stdio: mcp-server.mjs        Streamable HTTP: mcp-http.mjs（只绑 127.0.0.1）
   ▼
协议核心 mcp-core.mjs（`link_*` 工具，数量以 `docs/CURRENT-CONTRACT.md` 为准；身份按连接隔离；runtime-schema 先校验）
   ├── registry.mjs        实例登记 + 会话登记 + wakeTarget + 注册身份解析
   ├── mailbox.mjs         信箱 append-only + cursor/ack + wait(fs.watch)
   ├── router.mjs  ← harness-router.mjs ← harness-registry.mjs ← config/harnesses/*.json
   │        └── adapters/ qoder-bridge · wb-gateway · wb-cdp · wb-cli · wb-official · room
   ├── mail-waker.mjs + jev-gate.mjs       唤醒消费面与规则闸
   ├── tree.mjs / tree-store.mjs / tree-lock.mjs   entries.jsonl → tree.json → TREE_HOME git
   ├── file-events.mjs      P0 批次/manifest + 根身份冻结 + keyset 查询；树只读投影
   ├── index-baseline.mjs / self-check.mjs       一次性基线 watermark + 只读自检
   ├── git-tool.mjs / runtime-schema.mjs / action-tier.mjs  可移植 Git / 严格 schema / 分级审计
   ├── delivery-ledger.mjs / ledger.mjs / coord.mjs / sources.mjs
   └── panel/server.mjs → client.mjs → 浏览器（全量索引 SSE + 树增量 SSE）
```

## 2. 总线 / 信箱与寻址

| 现状 | 证据（文件:行） | 缺口 | 归属/优先级 |
|---|---|---|---|
| 实例身份落在 `~/.agent-link/registry.json` 的 `{instances:{name:{...}}}`；读-改-写整体加锁，原子替换 | `registry.mjs:12`、`registry.mjs:83`、`registry.mjs:38` | G-ARCH-07 | SEC / P2 |
| 自注册入口 `registerAgent`：写 `kind/displayName/capabilities/reach/session/port/sessions/reportedAt/source` | `registry.mjs:97`、`registry.mjs:120` | — | — |
| 会话级 endpoint=`(name, sessionId)`；文件名 `<name>~<tag>.jsonl`，tag=安全前缀+sha256 前 10 位 | `mailbox.mjs:45`、`mailbox.mjs:51` | — | — |
| 多会话实例收到无 `toSession` 的消息 → `AMBIGUOUS_RECIPIENT`，不写盘、不默认投给任一会话 | `mailbox.mjs:322` | — | — |
| 幂等：同 `msgId` 同语义去重；同 ID 换正文/meta/scope → `MSGID_CONFLICT` 且不写盘 | `mailbox.mjs:333`、`mailbox.mjs:128` | — | — |
| 消息写盘带 `v:2,msgId,seq,from,to[,fromSession,toSession],text,at,meta,scope`，`fsync` 后返回 | `mailbox.mjs:354`、`mailbox.mjs:367` | — | — |
| 读游标 `run/inbox-cursor-<base>.json`、ack 游标 `run/inbox-ack-<base>.json`；锁内只增不退，超前只报 anomaly | `mailbox.mjs:457`、`mailbox.mjs:580`、`mailbox.mjs:490` | — | — |
| `observed`（正文已交出）与 `ack`（显式确认）分开推进；ack 蕴含 observed | `mailbox.mjs:610`、`mailbox.mjs:637`、`mailbox.mjs:671` | — | — |
| `wakeTarget` 属会话：缺省=sessionId，`''`/null 清自定义；它只是唤醒地址 | `registry.mjs:109`、`registry.mjs:145` | — | — |
| 送达三态 `confirmed / not_sent / unknown`；`unknown` 停候选、不排队、不重投 | `router.mjs:35`、`router.mjs:307` | — | — |
| 投递台账 `~/.agent-link/log/delivery.jsonl`，事件 `seeded/observed/woke/deduped/stalled/reopened/ack` | `delivery-ledger.mjs:10`、`delivery-ledger.mjs:43` | — | — |
| 每 surface 的尝试预算：`MAX_ATTEMPTS=8`、`MAX_ACCEPTED_ATTEMPTS=2`、退避 30s→10min | `delivery-ledger.mjs:114`、`delivery-ledger.mjs:119` | — | — |
| 对外状态标签 `queued/woken/observed/acknowledged/stalled` | `delivery-ledger.mjs:124`、`delivery-ledger.mjs:133` | — | — |
| registry `listPeers` 提供只读 liveness（`lastSeenAt/ageMs/stale`，默认 7 天、env 可覆盖）；不删条目、不改写 | `registry.mjs`（PEER_STALE_MS/listPeers） | G-ARCH-07（已关闭） | — |
| 协议自注册面：`role` 已落地（registry 权威、manifest 仅默认值）；`managementSession` 仍无：`link_register` 的 schema `additionalProperties:false`，只到 `session` | `mcp-core.mjs:71`、`mcp-core.mjs:85`、`mcp-core.mjs:68`、`registry.mjs:114` | G-ONB-01（部分闭合）、G-ONB-02 | SEC / P1 |
| **P0/P1 身份边界**：MCP 连接身份注入后，树写动作要求已注册实例，传入 sessionId 时还校验该会话；`link_file_begin/record/end` 与 `link_baseline_run` 要求已注册会话身份（含 sessionId）。调用方传入的 `createdBy/updatedBy/by/instance` 不覆盖注入身份 | `mcp-core.mjs:555`、`:580`、`:861-869`；`registry.mjs:54` | — | SEC / P0/P1 |
| CLI 写动作走 `resolveCliActor`，必须解析到真实注册身份；面板写动作固定以 `panel` 为 `who`，不接受调用方自报身份。普通 `link_send` 仍按消息协议校验 `from`，不属于上述统一注入范围 | `registry.mjs:71`；`panel/server.mjs:68`、`:1196-1203`；`mcp-core.mjs:623-636` | — | SEC / P0/P1 |
| P0/P1 部署快照的 MCP 工具面从 `TOOLS` 静态解析为 **34**：在既有工具面上新增 `link_file_begin/record/end/query`、`link_self_check`、`link_baseline_run`；S4 追加 ownership plan/apply 后当前为 **36** | `mcp-core.mjs:75-490`（P0/P1 部署快照）、`mcp-core.mjs:488`、`:504`（S4） | — | — |
| 所有 MCP `tools/call` 先递归校验 schema 定义与输入，再处理自检例外或进入 gate/audit；false/unsupported/循环 schema 返回 `BAD_SCHEMA`，输入错误返回 `BAD_INPUT` | `runtime-schema.mjs:38`、`:119`、`:173`；`mcp-core.mjs:843-859` | — | SEC / P0/P1 |

## 3. 传输适配器与路由

选择链是「实例 → manifest → probe → 候选链」，路由只按 manifest/transport 驱动，不按产品名分支。

| 现状 | 证据（文件:行） | 缺口 | 归属/优先级 |
|---|---|---|---|
| manifest 目录与加载：`config/harnesses/*.json`，非法即整份拒绝并报错 | `harness-registry.mjs:9`、`harness-registry.mjs:11` | — | — |
| 契约：capabilities 8 种、transport type 7 种、顶层/transport 键白名单（未知键报错） | `harness-contract.mjs:5`、`harness-contract.mjs:16`、`harness-contract.mjs:28` | — | — |
| 实例匹配：name(100) > kind(50) > env/command(20) > 通配 `*`(5)；无匹配回落 `generic-pull` | `harness-contract.mjs:205`、`harness-registry.mjs:33` | — | — |
| probe：http/file/command/none；硬失败集 `missing/unresolved/blocked/error/http-error`；默认只探回环、不执行 args、不发投递 | `harness-probe.mjs:11`、`harness-probe.mjs:119` | — | — |
| 只读状态视图 `route-status.mjs`：CLI/MCP/client 同口径；WorkBuddy 除 gateway（动态 sidecar）外，还对 cdp 调 `probeCdp`（`/json/version`+`/json`+严格页面匹配，不启动 WB）；证实后 `verifiedVia` 点名通道，`selected` 仍是主通道 gateway | `route-status.mjs`（`routeStatus`/`probeWorkbuddyCdp`）、`adapters/wb-cdp.mjs:422` | — | — |
| 主推送只取「声明 deliver 且 type∈push」的 transport，按 priority 排候选；主通道被 probe 阻断才走下一候选 | `harness-router.mjs:6`、`harness-router.mjs:98`、`router.mjs:197` | — | — |
| `onlyTransport` 定向钉死单通道；未声明/不可推送时报 `TRANSPORT_NOT_FOUND` 并列可用 id，不静默换道 | `harness-router.mjs:108` | — | — |
| adapter 绑定来自 `transport.metadata.adapter`，缺失即 `NO_ADAPTER` | `harness-router.mjs:168`、`router.mjs:90` | — | — |
| 投递分发：qoder-bridge / wb-gateway / wb-cli / wb-cdp / wb-official / mailbox / room 七个分支 | `router.mjs:88` | — | — |
| `conversation` 定向只允许 wb-cdp，落到别的 adapter 直接 `BLOCKED`；定向失败不排队 | `router.mjs:95`、`router.mjs:265` | — | — |
| 候选失败后按「信箱 fallback → 房间亮红」降级；房间写入恒 `delivered:false` | `router.mjs:320`、`router.mjs:336` | — | — |

适配器实际能力（「声明」指 manifest 写了 capability，「接活」指 router 真会调用它）：

| adapter | 入口（文件:行） | discover | wake | deliver | observe | cancel | 备注 |
|---|---|---|---|---|---|---|---|
| qoder-bridge | `adapters/qoder-bridge.mjs:88` | `/health`、`listInstances` | 同 deliver（注入即唤醒） | `/inject` | 无 | `interrupt` `adapters/qoder-bridge.mjs:115` | 端口/会话来自 bridge-config；缺 `sessionId` 时用 `managementSession`（`:94`） |
| wb-gateway | `adapters/wb-gateway.mjs:143` | 运行期枚举 sidecar 管道（`:35`） | 同 deliver | `/api/message` | 无 | 无 | 管道只在 WB 有活会话时存在；缺失≠通道坏 |
| wb-cdp | `adapters/wb-cdp.mjs:446` | `/json/version`、`/json` | 同 deliver（冷启动 WB） | CDP 注入 | 无 | 无 | 仅 127.0.0.1:9223；已有进程但无 9223 → fail-closed（`:504`）；自动启动是适配器特例（`:528`） |
| wb-cli | `adapters/wb-cli.mjs:36` | manifest 声明 | 未声明 | **declared-only** | 声明 `observe`，无路由入口 | 无 | `config/harnesses/workbuddy.json:35` 起，`wiring:declared-only` |
| wb-official | `adapters/wb-official.mjs:212` | 无 | 未声明 | 仅 localassistant 分支 | 声明 `observe` | 无 | `config/harnesses/workbuddy.json:55`、`:66` 两条 declared-only |
| mailbox | `mailbox.mjs:305` | 无 | 无（由 mail-waker 另做） | append | 读端自己读 | 无 | `file-pull`，不参与主推送 |
| room | `adapters/room.mjs:28` | 无 | 无 | 发帖 | 无 | 无 | 没有任何 manifest 声明 `room-pull`；房间写入在 fallback 里直接调用（`router.mjs:340`） |

三条能力只声明、没有路由实现：

| 现状 | 证据（文件:行） | 缺口 | 归属/优先级 |
|---|---|---|---|
| `observe` 仍由适配器在 sessions/wb-db 完成，router 无通用观察分发；`harness-registry.observeRoute` 只解析归属，sessions 返回 `observe` 标注来源 | `harness-registry.mjs`（observeRoute）、`sessions.mjs`（observeOf）、`adapters/wb-db.mjs:43` | G-ARCH-02（已关闭：观察走专用适配器） | — |
| 没有 `launch` 动词或字段：schema 只有 endpoint/command/probe；冷启动分别是 wb-cdp 的 autoStart 与 bridge-health 的 launchRestart | `config/harness-manifest.schema.json:81`、`adapters/wb-cdp.mjs:520`、`bridge-health.mjs:494` | G-ARCH-03 | SEC / P1 |
| `stream` 在契约里存在，adapters/router 无实现；真正的流只有 panel/client 的 SSE | `harness-contract.mjs:12`、`panel/server.mjs:428` | G-ARCH-04 | SEC / P2 |
| `cancel` 只有 qoder-bridge 实现（`link_interrupt` 直接调 adapter，不经 router 候选链） | `mcp-core.mjs:539`、`adapters/qoder-bridge.mjs:115` | — | — |

## 4. 唤醒 / 闸

策略细则以 `docs/jev-wake-policy.md` 为准（状态、规则表、回滚、未闭合项都在那里）；本节只列代码落点与架构关系。

| 现状 | 证据（文件:行） | 缺口 | 归属/优先级 |
|---|---|---|---|
| 唤醒消费者只从 bridge-config 取：`kind!=='room-only' && port>0` 的实例才会被唤醒 | `mail-waker.mjs:61` | G-ARCH-01 | SEC / P1 |
| 每个 peer 只选一个消费面：实例级旧信箱，或逐会话面（registry 认得 sessionId） | `mail-waker.mjs:84` | — | — |
| 首见只记 `seeded` 基线，不补敲历史；存量未读在台账里可见 | `mail-waker.mjs:156` | — | — |
| 发送前最终复核：消费方已读/已 ack 则记 `already-read` 并抑制；复核失败 fail-open | `mail-waker.mjs:247` | — | — |
| 闸模式 `0 / shadow / on`，默认 `shadow`（只记不改）；异常一律 `fail_open` | `jev-gate.mjs:31`、`jev-gate.mjs:678` | — | — |
| 判定顺序：硬信号 → 硬 ignore（同正文 30min、自持回声）→ 降级门（paused/cold/hour cap/cooldown）→ 内容判别 → fail-open | `jev-gate.mjs:324` | — | — |
| 整批聚合：扫全部 pendingRecords，后到的 `[ACK]` 不能盖住先到的 `[ACCEPT]` | `jev-gate.mjs:210`、`jev-gate.mjs:524` | — | — |
| `meta.mustWake===true` 视为硬信号；`link mail --wake` 与 `--tag` 合并不互顶 | `jev-gate.mjs:221`、`link.mjs:117` | — | — |
| 纯回执 park 有界老化：默认 1h，升级一次后同批不再升级；升级未落地则 `resetPark` | `jev-gate.mjs:542`、`jev-gate.mjs:555`、`mail-waker.mjs:292` | — | — |
| 唤醒主通道仍是 qoder-bridge；manifest 的 `wake` 已作为候选被 waker 消费（只审计 `wake_unsupported`，不自动拉起） | `mail-waker.mjs`（manifestWakeDecision/peerHasPending） | G-ARCH-01（已追认关闭） | — |
| `wb-notify` 已在 workbuddy manifest 的 `metadata.guardians` 声明（ownsWake=true），运行方式不变；WorkBuddy 唤醒所有权归它 | `service.mjs:733`、`wb-notify.mjs:86`、`config/harnesses/workbuddy.json` | G-ARCH-05（已关闭） | — |

## 5. 项目树 / 活树

| 现状 | 证据（文件:行） | 缺口 | 归属/优先级 |
|---|---|---|---|
| 真源 `TREE_HOME/entries.jsonl`（append-only）；`tree.json`/`README.md` 是派生视图 | `tree.mjs:52`、`tree-store.mjs:92`、`tree.mjs:1328` | — | — |
| 条目类型只有 `project/iteration/task`；`action` 只有 `add/update` | `tree.mjs:411`、`tree.mjs:412` | G-TREE-04 | SEC / P1 |
| 节点类型：`root/group/project/iteration/task/artifact/skill`（group 是展示分组，artifact/skill 挂在任务下） | `tree.mjs:728`、`tree.mjs:1132`、`tree.mjs:953` | — | — |
| 写入会先探测源指纹；源未变且树文件完整、树文件与 `.gitignore` 已提交时零写盘/零提交，仅 entries 变化按节点 id 补丁，其他源变化回全量；直接调用在写锁内复核源，迟到构建返回 `TREE_SOURCE_STALE` | `tree-incremental.mjs`、`tree.mjs:1347`、`:2303`、`tree-store.mjs:244` | G-TREE-07（已闭合，2026-12-07） | SEC / P2 |
| 跨进程串行：`TREE_HOME/.lock`；条目/树的写事务共用同一把锁 | `tree-lock.mjs:73`、`tree.mjs:1331` | — | — |
| git 失败不回滚已写条目，只在响应里标 `gitError` | `tree-store.mjs:292`、`tree-store.mjs:437` | — | — |
| `file-events.mjs` 只写 `TREE_HOME/agent-file-events/{batches,events}.jsonl` 与批次 manifest，不写 `tree.json` / `entries.jsonl`、不做 git 提交；P0 提供 begin/record/end/query | `file-events.mjs:463`、`:543`、`:629`、`:742`（P0/P1 部署快照） | G-TREE-01（投影已实现，见下） | SEC / P0/P1 |
| begin 冻结根 realPath 与声明项/真实目标 lstat 身份；record 复核根身份、逐段挡 symlink/junction，拒绝根替换与 realpath 逃逸 | `file-events.mjs:347`、`:382`、`:398`、`:421`、`:543`（P0/P1 部署快照） | — | SEC / P0/P1 |
| **file-events → tree 只读投影已存在并在临时副本闭合在线证据**：`buildTree` 调 `projectFileEvents`，已完成且 manifest 可核验的批次生成 `fe:<batchId>` artifact；无效批次进 `skipped`，不建逐文件节点。`tools/tree-online-evidence.mjs` 验证追加→投影→delta 重建→幂等复建，真实树只读 | `tools/tree-online-evidence.mjs`；`tree.mjs:1654`、`:2228`（现行） | G-TREE-01（已关闭，2026-12-07） | SEC / P1 |
| **树增量事件流已存在**：`writeTree` diff 上一份 tree.json，追加 `tree-events.jsonl` 并推进 `seq/rev`；面板 `/api/tree/events?since=&node=` 支持 delta/快照兜底、子树过滤、事件驱动推送 | `tree.mjs:1916`、`:1944`；`panel/server.mjs:786`（P0/P1 部署快照；T2b 历史实现） | G-TREE-02（部署捕获时客户端尚未消费；并行 UI 改版中，未验收） | SEC / P1 |
| orphan 有 `parent_missing` / `unreachable` 报告，并在派生视图加 `tree.quarantine` / `node.quarantine`；不移动/删除文件、不改历史 entries/parentId，父恢复后重建解除 | `tree.mjs:904`、`:1103`、`:1254`、`:1281`（P0/P1 部署快照） | G-TREE-03（派生视图隔离已部署） | SEC / P1 |
| G-TREE-03 B 方案工具已落地：`plan` 只读生成候选；`apply` 必须真实注册身份、显式确认、单个候选与 L5 审批，copy+size/SHA-256 校验后才移除源文件；`restore` 按 manifest 校验且拒绝覆盖。只处理 material 普通文件，排除代码仓/配置/账本/TREE_HOME；首轮不删除隔离副本、不自动剪枝 | `tree-quarantine.mjs`、`tools/tree-quarantine-files.mjs`、`test/tree-quarantine.test.mjs` | 真实树只读清单为 0 候选，尚未搬迁；自动修复/剪枝未做 | SEC / P1 |
| G-TREE-05 字段治理：owner 新写入与 ownership migration 只接受真实注册实例（stale 仍有效）；retention 校验 policy/ISO expiresAt；`tree.mjs show --audit` 只读审计 owner/retention，findings 非零 exit 1，不改树数据、不清理 | `tree-store.mjs:377`、`:409`、`:1309`、`tree.mjs:2478`、`test/tree-owner-retention.test.mjs` | 历史 owner 不强制回填；retention 到期执行与普通任务 evidenceRef 自动互链未做 | SEC / P1 |
| **S4 ownership migration 已接线**：CLI `link ownership plan\|apply` 与 MCP `link_ownership_plan/apply` 共用可复用模块；plan 为 L0，apply 为 L5，必须真实注册身份、`--apply`、`--confirm true`、`--dry-run-id` 与有效审批。证据绑定同一 append-only 文件中的成功 dry-run、tree `seq/rev` 和规范化候选哈希；缺失、失败、过期、错配或候选变化均拒绝，apply 不隐式重跑 plan | `link.mjs:447`、`mcp-core.mjs:488`、`:504`、`:625`、`:919`、`tools/migrate-ownership.mjs:351`、`:426`、`action-tier.mjs:78`、`:140` | 真实树只读 plan 为 47 候选（39 high / 8 medium），3 冲突未纳入；**真实树未 apply** | SEC / P2 |
| 树没有删除/剪枝动词；墓碑只存在于 file-events（delete/rename 必须带 tombstone）与历史账 `archived/reviewed` | `file-events.mjs:543`（P0/P1 部署快照）、`tree-store.mjs:756`（历史基线） | G-TREE-06 | SEC / P2 |

细节与字段矩阵见 `docs/TREE-SPEC.md`。

### 5.1 P0/P1 文件批次、索引基线与自检（P0/P1 部署快照）

| 现状 | 证据（P0/P1 部署快照文件:行） | 边界 / 未闭合 |
|---|---|---|
| 文件批次生命周期：begin 冻结根与身份；record 只追加元数据并校验幂等/冲突；end 写 completed/interrupted 与 manifest；query keyset 分页 | `file-events.mjs:463`、`:543`、`:629`、`:742` | 不读文件正文、不保存密钥；delete 必带 tombstone、rename 必带 oldPath；关闭不可重开 |
| `link_file_query` 与面板 `/api/file-events` 是 L0 读；TREE_HOME 已初始化时，成功调用追加既有 `TREE_HOME/audit.jsonl` 哈希链，不创建新 TREE_HOME | `action-tier.mjs:418`、`:468`、`:815`；`panel/server.mjs:704-720` | schema/身份拒绝不写审计；self-check 明确例外 |
| baseline 只建一次：已有 `baseline.json` 在扫描/写盘前返回 `ALREADY_BASELINED`；roots/config/容量不过则不写 config、不扫描 | `index-baseline.mjs:363`、`:383-414` | 真实 baseline 已成功一次：`bl-1-baseline-20261125-222146`，7706 files / 617463477 bytes / 19142ms，`pending=false`；self-check `operationalOk=true`、`selfCheckBaselineState=ready`，部署 MCP 捕获 `baselineState=ready`。本批不重跑；完整在线增量物化链已于 2026-12-07 用真实树临时副本证明（G-TREE-01） |
| baseline 在扫描前后取 manifest watermark（batches seq、events maxSeq、文件指纹）；变化标 `pending=true`，记录 `continuation` 为后续只消费 P0 manifest 增量 | `index-baseline.mjs:340-354`、`:459`、`:474-475`、`:502-506` | watermark/续接口径已实现；index-baseline 的独立在线增量消费者仍未接线（不否定 G-TREE-01 的树投影运行证据） |
| self-check 只读核对 declaredRoots、baseline config/latest/receipt 哈希与 watermark、batches/events、树投影、quarantine、Git 与 unknowns | `self-check.mjs:72-149` | 不扫描、不修复、不写审计、不建目录；未知项列 unknowns，不自动修复 |
| Git 解析按显式 env/config/PATH/工具托管目录优先级，调用 `shell:false`、`windowsHide:true`、带超时与结构化错误 | `git-tool.mjs:55`、`:93`、`:102` | 不依赖交互式 shell；只读 Git 失败时树按既有语义结构化降级 |

## 6. 面板 / 客户端 / 记录

| 现状 | 证据（文件:行） | 缺口 | 归属/优先级 |
|---|---|---|---|
| 面板单一聚合入口 `GET /api/index`；树、消息、项目、审批、控制态一次读出 | `panel/server.mjs:260`、`panel/server.mjs:542` | — | — |
| 树只读接口 `GET /api/tree[?node=]`、`/api/tree/git`、`/api/provenance` | `panel/server.mjs:548`、`panel/server.mjs:575`、`panel/server.mjs:761` | — | — |
| P0/P1 附加只读面：`GET /api/file-events?afterSeq=&limit=`（keyset）、`GET /api/self-check`（只读自检）、`GET /api/tree/events?since=&node=`（T2b 增量 SSE） | `panel/server.mjs:699-720`、`:786`（P0/P1 部署快照） | G-TREE-02（部署捕获时客户端尚未消费树增量订阅；并行 UI 改版中，未验收） | SEC / P0/P1 |
| SSE `GET /api/events`：先推当前快照，之后 `fs.watch` 触发 `scheduleBroadcast`；慢消费者 >1MB 断开；与 `/api/tree/events` 并存 | `panel/server.mjs:769`、`panel/server.mjs:463`、`panel/server.mjs:441`（历史基线）、`panel/server.mjs:786`（P0/P1 部署快照） | G-TREE-02（部署捕获时客户端尚未消费；并行 UI 改版中，未验收） | SEC / P1 |
| watcher 覆盖 HOME、mailbox、projects、TREE_HOME、ledgerDir（含原子替换重绑） | `panel/server.mjs:506`、`panel/server.mjs:483` | — | — |
| 客户端同源转发：`/api/client-events` 本地变化信号；`/api/events` 透传所选联络站 SSE | `client.mjs:1723`、`client.mjs:1736` | — | — |
| 协调层增量 SSE `GET /api/coord-events`（Last-Event-ID/?since，批量 200） | `client.mjs:1878`、`coord.mjs:218` | — | — |
| 审计/台账分散但均已登记：`log/delivery.jsonl`、`TREE_HOME/audit.jsonl`、`log/coord-events.jsonl`、`log/mail-waker-audit.jsonl`、`log/bridge-watch-audit.jsonl`、`TREE_HOME/agent-file-events/*.jsonl` | `sources.mjs`（listSources）、`delivery-ledger.mjs:10`、`coord.mjs:16`、`mail-waker.mjs:30` | G-ARCH-06（已关闭） | — |
| `sources.mjs` 登记 9 个源（mailbox/approval/control/task/timer/bridge + delivery/coord/file-events）；库内源未初始化显示 missing，不判失败 | `sources.mjs`（listSources/sourceStatus） | G-ARCH-06（已关闭） | — |
| 行动分级闸：L0 只读 / L1 本机写 / L2 操作 / L3 打断 / L4 装卸，未知动词落 L5 fail-closed；TREE_HOME 已初始化后，普通 L0 读追加既有审计链，`link_self_check` 明确绕过 | `action-tier.mjs:30`、`:782`、`:815`；`mcp-core.mjs:859` | — | — |
| ops-registry（服务/隧道/自启台账）在仓库之外：`CC_work/ops-registry/`，本仓库代码无引用 | [`../../ops-registry/README.md`](../../ops-registry/README.md):1 | G-ARCH-09 | MAIN / P2 |

## 7. 服务生命周期

| 现状 | 证据（文件:行） | 缺口 | 归属/优先级 |
|---|---|---|---|
| 受管服务：`hub`(mcp-http) + `panel`；客户端在 Windows 默认随包 | `service.mjs:92`、`service.mjs:116`、`service.mjs:129` | — | — |
| pidfile `run/<name>.pid`；日志 `log/<name>.log` | `service.mjs:42`、`service.mjs:41` | — | — |
| `startAll`：systemd 场景走 systemctl；否则逐服务 `ensureOne`，并启动 bridge-watch/wb-notify/mail-waker/resume-watch/effect-runner | `service.mjs:543` | — | — |
| `stopAll`：先认 pidfile，再按端口归属回收（`adopt`），命令行不匹配即拒绝 | `service.mjs:625`、`service.mjs:596` | — | — |
| `statusAll`：pid 来源 pidfile/systemd/端口三态，健康探测失败不冒充在线 | `service.mjs:912` | — | — |
| 自启：Windows 计划任务/HKCU Run 跑 `start.vbs` → `service.mjs start`（幂等） | `service.mjs:401`、`start.vbs:35` | — | — |
| 守护由 pidfile 管理；自愈＝Rust `bin/agent-link-ensure.exe` + 计划任务 `AgentLinkEnsure`（每 5 分钟）：`status --tsv` 探活 → 只对死掉的非 client 服务跑 `start --only`，每服务每日 5 次上限，审计 `log/service-ensure-audit.jsonl`；无新增常驻进程 | `native/agent-link-ensure/`、`tools/build-agent-link-ensure.ps1`、`service.mjs`（status --tsv / start --only / ensure） | G-ARCH-08（已关闭） | — |

## 8. 缺口索引（N1）

「N 范围」：本文档负责登记缺口；实现不在 DOCS-ONLY 批次内。

| ID | 标题 | 优先级 | 归属 | 证据 | N 范围 |
|---|---|---|---|---|---|
| G-ARCH-01 | **已追认并关闭（2026-12-03）：只审计、不自动拉起**。唤醒候选并入 harness manifest：registry 实例声明 `wake` 即纳入候选；仅 `wake`+`launch` 且 `metadata.autoLaunch===true` 才自动启动，其余审计 `wake_unsupported`、消息留信箱；bridge-config 仍是主通道。替代方案 B（wake 走已声明 endpoint 的语义唤醒）**不在本轮**，归 G-ARCH-05 统一决策 | P1 | SEC | `mail-waker.mjs`（manifestWakeDecision/manifestWakePeers/peerHasPending）、`harness-registry.mjs`、`test/mail-waker-manifest.test.mjs`、`test/mail-waker-pending.test.mjs` | 是 |
| G-ARCH-02 | **已关闭（2026-12-05）：观察走专用适配器**。`harness-registry.observeRoute` 解析 manifest 的 observe 归属（surface=sessions/wb-db、transport、adapter），`sessions` 返回 `observe` 标注；router 不新增通用观察分发 | P1 | SEC | `harness-registry.mjs`（observeRoute）、`sessions.mjs`（observeOf）、`test/harness-observe.test.mjs` | 是 |
| G-ARCH-03 | `launch` 能力：契约与 schema 已加入 `launch`；router 层已实现通用命令启动（`launchTransport`：shell:false、超时、detached/退出码三态）；wb-cdp / bridge-health 仍未迁到统一入口 | P1 | SEC | `router.mjs`（launchTransport）、`harness-contract.mjs`（CAPABILITIES）、`config/harness-manifest.schema.json`、`test/launch-transport.test.mjs`、`adapters/wb-cdp.mjs:520` | 是 |
| G-ARCH-04 | `stream` 能力：router 层已实现通用有界 SSE 订阅（`openTransportStream`：能力/endpoint 校验、超时、坏响应结构化错误）；尚无产品 transport 声明 stream，实时仍在用 panel/client SSE | P2 | SEC | `harness-contract.mjs:12`、`router.mjs`（openTransportStream）、`test/stream-transport.test.mjs`、`panel/server.mjs:428` | 是 |
| G-ARCH-05 | **已关闭（2026-12-05）：唤醒所有权归 wb-notify**。`wb-notify` 已登记为 workbuddy manifest 的 `metadata.guardians`（ownsWake=true），运行方式不变；通用 waker 对该实例只审计 `wake_unsupported`，不双唤醒。方案 B（wake 走已声明 endpoint）仍缓，不并入 | P2 | SEC | `config/harnesses/workbuddy.json`（metadata.guardians）、`test/harness-observe.test.mjs` | 是 |
| G-ARCH-06 | **已关闭（2026-12-05）**：delivery/coord/file-events 已登记进 `sources.mjs`；9 个源统一 descriptor，库内源未初始化显示 missing 不判失败 | P2 | MAIN | `sources.mjs`（listSources/sourceStatus）、`test/sources.test.mjs` | 是 |
| G-ARCH-07 | **已关闭（2026-12-05）**：`listPeers` 返回只读 `liveness{lastSeenAt,ageMs,stale}`，默认 7 天、`AGENT_LINK_PEER_STALE_MS` 可覆盖；不删条目、不改写 | P2 | SEC | `registry.mjs`（PEER_STALE_MS/listPeers）、`test/registry-liveness.test.mjs` | 是 |
| G-ARCH-08 | **已关闭（2026-12-07，B 方案）**：Rust `agent-link-ensure` 读 `service.mjs status --tsv`，只补死掉的守护（`start --only`），每服务每日上限 5（可调）、append-only 审计、不动 client；由计划任务 `AgentLinkEnsure` 每 5 分钟调用，无新增常驻进程 | P2 | SEC | `native/agent-link-ensure/`、`tools/build-agent-link-ensure.ps1`、`service.mjs`（parseOnly/statusLines/startAll only/ensure）、`test/service-ensure.test.mjs` | 是 |
| G-ARCH-09 | **已关闭（2026-12-05）**：ops-registry 在仓库外，本表即仓内可定位指针（无需新增代码） | P2 | MAIN | [`../../ops-registry/README.md`](../../ops-registry/README.md):1 | 是 |

## 9. 指针核验

- 方法：历史 `3593543` / T1 / T2a / T2b 行号按各自批次工作树保留；标「P0/P1」或「部署快照」的行号沿用部署捕获时 `HEAD ea9a639` + 未提交工作树的静态指针，本轮不重算。结论以代码分支/函数为准，不以旧注释或旧快照为准。
- 部署事实：`../../handover/agent-link-p1-close-20261125/deploy-final-adjudication-r4.json` 记录一次 restart exit 0、服务与 helper 健康、三端点 HTTP 200、MCP initialize/list 34 工具通过、panel `/api/tree/git` 对项目节点返回 branch/head；捕获时 hub/panel/client PID 为 `30888/23868/37120`。这些 PID 只证明捕获时曾验证，不是当前 live 证明。r4 总裁定为 **PASS**（13/13），范围仅 API/tool-layer，browser UI 未验收；r3 的 `REVISE` 仅保留为历史。
- baseline 事实：`../../handover/agent-link-p1-close-20261125/baseline-verification-r1.json` 与 `../../handover/wsindex-manual/baseline.json` 一致记录 `bl-1-baseline-20261125-222146`、7706 files、617463477 bytes、19142ms、`pending=false`；self-check `operationalOk=true` / `selfCheckBaselineState=ready`，部署 MCP 捕获 `baselineState=ready`。baseline 记录未内嵌 capacity，但核验从 `baseline-run-r1.log` 读到有效容量，结论仍为通过；本批不重跑。
- 审计事实：r4 捕获时核到 `audit.jsonl` 19868 行、`lastSeq=19868`、`broken=null`，响应引用逐行匹配（证据 `../../handover/agent-link-p1-close-20261125/p0-20261202/36-audit-r4.json`）。r3 的 13620 行为历史快照。`audit.jsonl` 是 append-only，后续正常追加导致 size/hash/行数变化不是漂移，也不能用增长后的文件冒充部署捕获快照。
- 未闭合：r4 已关闭「panel/tree repo Git head 返回 `NO_GIT`」这一唯一部署阻断项（`panelTreeRepoGitHead=true`）。G-TREE-01 已于 2026-12-07 用真实树临时副本闭合；G-TREE-03 已按用户拍板的 B 方案完成工具与合成树回滚演练，真实树只读清单为 0 候选、未搬迁。G-TREE-05 的 owner 写入校验、retention 格式校验与只读审计已闭合（真实树 75 owner 全注册、6 stale、0 findings，entries 哈希未变；证据 `../../handover/agent-link-p2-20261202/s3-tree05/`），G-TREE-07 增量构建已闭合。S4 已接通 ownership CLI/MCP 与 dry-run 证据门禁，真实树只读 plan 为 47 候选、3 冲突，entries/tree.json 前后 size/SHA-256/mtime 一致，**真实树未 apply**（证据 `../../handover/agent-link-p2-20261202/s4-ownership/`）。仍未闭合：orphan live 迁移、最终浏览器 UI 验收、retention 到期执行与普通任务 evidenceRef 自动互链；工作树已提交（无 remote 未 push）。
- 2026-12-08 S4 验收：定向 `38/38`、受影响文件复跑 `5/5`、含 hygiene 隔离修复后的受影响文件 `8/8` 均通过；完整 `node --test` 单轮 `931/931` 通过，0 fail、exit 0，不是分段组合证据。环境严格清理 `AGENT_LINK_*` / `WORKBUDDY_*`，不全局设置 `AGENT_LINK_TREE_HOME`，`TEMP/TMP/TMPDIR` 使用声明 roots 外的新目录；测试隔离修复提交 `974f0fa`。原始日志：`../../handover/agent-link-p2-20261202/s4-ownership/targeted.log`、`affected.log`、`affected-with-hygiene.log`、`full.log` 及对应 `*-env.json`。
- 2026-12-07 S3 全量测试：`917/917` 通过，0 fail，exit 0；证据 `../../handover/agent-link-p2-20261202/s3-tree05/full-test-r6.log`。本轮（2026-12-02）执行了全量测试与 r4 部署验收：全量 `878/878` 通过；r4 重启验收 PASS（13/13）。762/762 与独立复审保留为 2026-11-25 历史代码验收证据；部署与 baseline 结论引用 r4 捕获证据，不等于 UI 总体验收 PASS。
- 单源说明：[`../../ops-registry/README.md`](../../ops-registry/README.md) 是仓库外文件，只能核到它自身，不能核到它的运行态。