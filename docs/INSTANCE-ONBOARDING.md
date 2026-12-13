# Agent Link 实例接入规格（N2）

状态：N2 规格 · 2026-11-23；N2a 增量同日落地（role 字段，见 §4.3）。N2 核验基线：代码 commit `3593543`；N2a 实现指针在落地 commit 上现读核对。
范围：任意 Agent / 会话如何自己接进来（发现 → 唤醒 → 建链 → 注册 + SuperAgent 绑定），以及四动词适配器契约与 manifest 字段的现状。
N2 原文不实现 SuperAgent 绑定；N2a 已实现 `role`（§4.3），其余「目标（未实现）」仍只用于标注缺口落点。本批不发真实消息、不重启服务。

## 1. 通用接入路径

### 1.1 流程总览

```text
发现（我是谁 / 有谁在）
  → 唤醒（信箱拉取 或 native 推送；后者要桥）
  → 建链（msgId 幂等发信 / since 读 / ack 回执）
  → 注册（registry：实例 + 会话 + wakeTarget）
  → SuperAgent 绑定（role 字段已实现：registry 权威，见 §4.3）
```

### 1.2 分步现状

| 步骤 | 现状（可执行） | 证据（文件:行） | 缺口 |
|---|---|---|---|
| 0 环境 | 开工先读环境清单，按 PATH ∪ 用户目录 ∪ 构建脚本三处核对 | `docs/environment-inventory.md:3` | — |
| 1 发现工具面 | MCP：`link_onboard` 返回用法、约定、MCP 配置片段、工具清单 | `mcp-core.mjs:66`、`mcp-core.mjs:424` | — |
| 1 发现在线实例 | MCP `link_peers`；CLI `node link.mjs list`；HTTP `GET /api/index` | `mcp-core.mjs:93`、`link.mjs:74`、`panel/server.mjs:551` | — |
| 2 接入传输口 | stdio：`mcp-server.mjs` 按真实路径现算配置；HTTP：`/mcp/`，默认 8791，只绑回环 | `mcp-server.mjs:16`、`mcp-http.mjs:10`、`mcp-http.mjs:11`、`mcp-http.mjs:12` | — |
| 2 身份来源 | stdio 启动时按 `AGENT_LINK_INSTANCE_NAME` 或父进程名映射自注册（默认表 Qoder CN→win-sec、Qoder→win-main、WorkBuddy→workbuddy） | `mcp-server.mjs:26`、`mcp-server.mjs:57`、`mcp-server.mjs:65` | — |
| 3 注册 | `link_register {name,kind,displayName,capabilities,reach,session,sessionId,sessionEpoch,wakeTarget,role,port}` → `registerAgent` | `mcp-core.mjs:71`、`registry.mjs:114` | G-ONB-01（role 已落地，见 §4.3）、G-ONB-02 |
| 3 会话登记 | 同 name 下多 sessionId 逐条累积；`sessions[sid]` 存 epoch/capabilities/wakeTarget/时间 | `registry.mjs:157` | — |
| 4 宣告唤醒地址 | `wakeTarget` 缺省=sessionId；仅登记地址，不代表任务状态 | `registry.mjs:128`、`registry.mjs:167` | — |
| 4 唤醒 | 默认信箱拉取：`link_wait` 用 `fs.watch` 阻塞，有 `seq>since` 立即返回 | `mailbox.mjs:721` | — |
| 4 native 唤醒 | 只有 bridge-config 里 `kind!=='room-only' && port>0` 的实例会被 mail-waker 敲 | `mail-waker.mjs:61` | G-ARCH-01 |
| 5 发信 | `link_send` 先写对方信箱（hub 送达），`push:true` 才额外尝试 native 唤醒 | `mcp-core.mjs:498`、`mcp-core.mjs:504` | — |
| 5 重试 | 同一次逻辑发送复用 `msgId`；同 ID 同语义去重，换内容报 `MSGID_CONFLICT` | `mailbox.mjs:333`、`mailbox.mjs:338` | — |
| 5 读与回执 | `link_inbox/link_wait` 返回 `nextSince`；`link_ack` 或 `autoAck` 推进 ack 游标 | `mcp-core.mjs:512`、`mcp-core.mjs:518`、`mailbox.mjs:637` | — |
| 5 三态判读 | `delivered=true` 只表示进了 inbox；native 推送是另一件事，失败不算投递失败 | `mcp-core.mjs:442`、`router.mjs:35` | — |
| 6 上树 | `link_project_create` / `link_iteration_add` / `link_task_add` 写 `entries.jsonl` 并自动重建+提交 | `mcp-core.mjs:596`、`mcp-core.mjs:601`、`mcp-core.mjs:611` | — |

### 1.3 最小闭环（不依赖第二个 Agent）

以下只验证信箱读写与游标，不验证 native 唤醒，也不验证对端模型真的处理了：

```bash
# 1) 初始化本机目录（幂等）
node link.mjs init

# 2) 自寄一封（from=to 合法；只进信箱）
node link.mjs mail --from <me> --to <me> --tag SELFTEST --text "onboarding loopback"

# 3) 读回（带 since 只取新信；--auto-ack 同时推进 ack 游标）
node link.mjs inbox --name <me> --since 0 --auto-ack

# 4) 核对本机状态（不是投递台账；台账状态看第 3 步返回的 readCursorLedgerState）
node link.mjs status
```

证据：`link.mjs:260`（init）、`link.mjs:110`（mail）、`link.mjs:129`（inbox）、`link.mjs:187`（status）。
能验证：写盘、seq、observed/ack 游标、observed 台账投影（inbox 返回 `readCursorLedgerState`，`link.mjs:116`）。不能验证：桥是否活着、对端是否被叫醒（要用 `link health --to`，`link.mjs:84`）。

## 2. 适配器契约：probe / launch / deliver / observe

契约层只有 probe 是显式的；其余三个动词没有统一接口，差异落在 router 的 adapter 分支里。

| 动词 | 契约现状 | 证据（文件:行） | 覆盖 |
|---|---|---|---|
| probe | 有：`http/file/command/none` 四类，只探回环、不执行 `command.args`、不发投递；硬失败集固定 | `harness-probe.mjs:119`、`harness-probe.mjs:140`、`harness-probe.mjs:11` | 所有 manifest transport |
| launch | **没有**通用动词或字段；两处特例：wb-cdp 冷启动 WB、bridge-health 重启 Qoder | `config/harness-manifest.schema.json:86`、`adapters/wb-cdp.mjs:520`、`bridge-health.mjs:494` | 仅 WB / Qoder |
| deliver | 有：router 按 `metadata.adapter` 分发七个分支；失败按候选链与信箱兜底 | `router.mjs:88`、`router.mjs:189`、`router.mjs:320` | qoder-bridge、wb-gateway、wb-cdp、wb-official(localassistant)、mailbox、room；wb-cli 分支存在但 manifest 未声明 deliver，默认链选不到 |
| observe | **没有** router 入口；`observe` 只在 manifest 里声明，实际观察走 sessions/wb-db/桥健康 | `harness-contract.mjs:9`、`sessions.mjs:331`、`adapters/wb-db.mjs:43` | 无统一面 |
| ack | 只在信箱层：`recordAckFromRead` / `ack`；native 通道没有 ack 语义 | `mailbox.mjs:637`、`mailbox.mjs:671` | mailbox |
| cancel | 只有 qoder-bridge：`link_interrupt` 直接调 adapter，不经候选链 | `mcp-core.mjs:594`、`adapters/qoder-bridge.mjs:115` | Qoder |
| resume | manifest 只声明；wb-cli 分支会透传 `resume/continueRecent`，但 WB manifest 的 cli 不声明 deliver，默认链选不到 | `config/harnesses/workbuddy.json:44`、`router.mjs:116` | wb-cli |

逐适配器（「声明」＝manifest 写了 capability；「接活」＝router 真会调）：

| adapter | probe | launch | deliver | observe | 证据（文件:行） |
|---|---|---|---|---|---|
| qoder-bridge | `/health` | 无（bridge-watch 另管） | `/inject` | 无 | `adapters/qoder-bridge.mjs:75`、`adapters/qoder-bridge.mjs:88` |
| wb-gateway | 运行时枚举 sidecar 管道 | 无 | `/api/message` | 无 | `adapters/wb-gateway.mjs:35`、`adapters/wb-gateway.mjs:143` |
| wb-cdp | `/json/version` + `/json` | 未运行则按固化参数启动 | CDP 注入（可定向 conversation） | 无 | `adapters/wb-cdp.mjs:446`、`adapters/wb-cdp.mjs:520` |
| wb-cli | command probe | 无 | 分支存在；manifest 未声明 deliver，`sendWithFallback`（含 onlyTransport）选不到 | 声明未实现 | `adapters/wb-cli.mjs:36`、`config/harnesses/workbuddy.json:38` |
| wb-official | `none` | 无 | 仅 localassistant | 声明未实现 | `adapters/wb-official.mjs:212`、`config/harnesses/workbuddy.json:58` |
| mailbox | 不适用 | 无 | append | 读端自读 | `mailbox.mjs:305` |
| room | 不适用 | 无 | 发帖 | 无 | `adapters/room.mjs:28` |

## 3. manifest 字段：现有 vs 目标

### 3.1 现有字段（schema 接受）

| 层 | 字段 | 证据（文件:行） | 说明 |
|---|---|---|---|
| 顶层 | `schema,id,displayName,verification,role,match,transports,notes,metadata` | `harness-contract.mjs:31`、`config/harness-manifest.schema.json:9` | 未知顶层键直接报错；`role` 为可选每 harness 默认值 |
| match | `kinds,names,env,commands,files` | `harness-contract.mjs:32` | 只用于选 manifest，不参与投递 |
| transport | `id,type,priority,capabilities,endpoint,command,probe,auth,notes,metadata` | `harness-contract.mjs:33`、`config/harness-manifest.schema.json:40` | 未知键直接报错 |
| endpoint | `host,port,portEnv,url,path,configPath` | `config/harness-manifest.schema.json:62` | port/portEnv 二选一 |
| probe | `kind,path,target,timeoutMs` | `config/harness-manifest.schema.json:86` | `kind∈http/command/file/none` |
| capabilities | `discover,wake,deliver,observe,ack,cancel,stream,resume` | `harness-contract.mjs:5` | 只是声明；路由只看 `deliver`（`harness-router.mjs:98`） |
| priority | transport 级整数 0..1000，降序排序 | `config/harness-manifest.schema.json:53`、`harness-contract.mjs:174` | — |
| role（N2a） | 顶层可选 `super_agent\|member`；非法值报 `BAD_ROLE` | `harness-contract.mjs:29`、`harness-contract.mjs:137`、`config/harness-manifest.schema.json:23` | registry 有值时只作默认值，被覆盖 |

实例样本：`config/harnesses/qoder.json:9`（bridge，deliver+wake+cancel）、`config/harnesses/workbuddy.json:9`（gateway）、`:24`（cdp）、`:35`（cli，declared-only）、`:55`/`:66`（official，declared-only）、`:48`（mailbox）。现有 manifest 均未声明 `role`，因此不改变任何既有实例的有效角色（缺省 member）。

### 3.2 目标字段（N2a 后仍需区分现状与未实现）

| 字段 | 当前事实 | 最近替代物 / 证据 | 缺口 |
|---|---|---|---|
| `role: super_agent\|member` | **已实现（N2a）**：registry `instances.<name>.role` 为权威，`link_register` 可写；manifest 顶层同名可选字段仅作默认值 | `registry.mjs:114`、`mcp-core.mjs:71`、`harness-contract.mjs:29`、§4.3 | G-ONB-01（部分闭合：字段已落地，授权仍按动词分级） |
| `managementSession`（manifest 级） | 不在 manifest；只存在 registry entry 与 bridge-config | `sessions.mjs:194`、`adapters/qoder-bridge.mjs:70` | G-ONB-02 |
| `conversation`（实例默认会话） | 不是 manifest 字段；只是发送参数 `--conversation` / `opts.conversation`，且只允许 wb-cdp | `router.mjs:69`、`router.mjs:95`、`link.mjs:165` | G-ONB-07 |
| `launch` | schema 无此键 | 仅 wb-cdp autoStart / bridge-health | G-ARCH-03 |

## 4. SuperAgent 绑定：一个登记字段，不是一层架构

### 4.1 字段与权威（N2a 已实现）

- 字段名：`role`；取值：`"super_agent"` / `"member"`；缺省（字段不存在）按 `member` 读，`null` 表示显式清空。
- 权威位置：**registry 的实例 entry**，即 `registry.json` 的 `instances.<name>.role`，与 `managementSession` 同级。理由是可核的事实：manifest 是「一个 harness 一份」的契约（`config/harnesses/qoder.json:6` 用 `names` 列举三个实例），而 `role` 是「一个实例一份」；registry entry 才是每实例字段的落点（`registry.mjs:142`）。manifest 顶层 `role` 是 N2a 新增的**每 harness 默认值**，冲突时 registry 胜。
- 绑定目标：复用已有 `managementSession`，不新造概念。它已由面板绑定写入 registry（`sessions.mjs:447`），并被桥当作默认投递会话（`adapters/qoder-bridge.mjs:94`）。
- 不做的事：不新增服务、不新增进程、不改 action-tier 授权模型；`role` 只是登记事实，不参与授权分级。

### 4.2 N2a 落点与实现指针（当前代码）

| 位置 | 改动 | 证据（文件:行） |
|---|---|---|
| registry 写入 | `registerAgent` 新增可选 `role`；严格枚举校验，非法值 `BAD_ROLE` 且不写盘；缺省=保留旧值 | `registry.mjs:114`、`registry.mjs:117`、`registry.mjs:155` |
| registry 回读 | `listPeers` 带出 `role`（有效）/`roleSource`/`registryRole`/`manifestRole` | `registry.mjs:270`、`registry.mjs:285` |
| registry 改 entry | `updateRegistryEntry` 未显式改 role 时保留原值 | `registry.mjs:248`、`registry.mjs:256` |
| manifest 默认 | 顶层可选 `role` enum；未知值按 schema 错误 `BAD_ROLE` 拒绝 | `harness-contract.mjs:29`、`harness-contract.mjs:31`、`harness-contract.mjs:137`、`config/harness-manifest.schema.json:23` |
| manifest 选配 | `manifestRoleForInstance` 按 name/kind 取 manifest 默认角色 | `harness-registry.mjs:45` |
| MCP 注册面 | `link_register` 接受 `role`（`additionalProperties:false` 下必须显式声明） | `mcp-core.mjs:71`、`mcp-core.mjs:85` |
| MCP 回读面 | `link_peers`/`link_list`/`link_health` 输出 role 三件套 | `mcp-core.mjs:486`、`mcp-core.mjs:553`、`mcp-core.mjs:570` |
| 面板 | `/api/index` peers 带 `role/roleLabel`；前端联系人、索引卡、会话头显示「Super Agent」 | `panel/server.mjs:84`、`panel/server.mjs:91`、`panel/public/app.js:192`、`panel/public/app.js:206`、`panel/public/app.js:723` |
| 绑定目标（同级） | 面板仍只写 `managementSession/managementSessionTitle`；role 与它同级，绑定目标继续用它 | `sessions.mjs:447` |

当前可用的注册/改角色路径：
- MCP：`link_register {name, role}`（本批新增；非法值拒绝，不落盘）。
- CLI：`node link.mjs report --name <实例> --session <会话id>` 写 `managementSession`，且不会抹掉已登记 role（`link.mjs:205`、`registry.mjs:256`）。
- 面板：`POST /api/console/bind` → `updateRegistryEntry`（`panel/server.mjs:649`、`sessions.mjs:447`）。

### 4.3 N2a 裁决（一行）

role 权威在 registry instances.<name>.role；manifest.role 仅默认值，冲突 registry 胜。

优先级：`instances.<name>.role`（有效非 null）> `manifest.role`（匹配到的 harness）> `member`。
输出口径：`role`=有效角色，`roleSource`=`registry|manifest|default`，`registryRole`=磁盘原值（可为 null）。

## 5. Codex 类新实例接入清单

前提：它是 MCP 客户端（能拉起 stdio server 或连 Streamable HTTP）。若只能跑 CLI、不能挂 MCP，只能走信箱拉取，见第 6 步的「不能做」。

| # | 动作 | 命令 / 协议动词 | 现在能验证什么 | 证据 |
|---|---|---|---|---|
| 1 | 读规格、环境清单与 Harness 工具清单 | 读 `docs/ARCHITECTURE.md`、`docs/TREE-SPEC.md`、`docs/environment-inventory.md`、`CC_work/research/qoder-harness-map-20261106.md` §三 | 只读；确认 RepoWiki/知识卡、MCP、Skills、Computer Use 等真实可用项 | — |
| 2 | 确认 hub 在跑 | `node service.mjs status` / `node link.mjs status` | hub/panel pid、健康、端口归属 | `service.mjs:912`、`link.mjs:187` |
| 3 | 挂 MCP | stdio：用 `link_onboard` 返回的 `mcpConfig`；HTTP：`http://127.0.0.1:8791/mcp/` | 能否 initialize / tools/list | `mcp-core.mjs:451`、`mcp-http.mjs:12` |
| 4 | 自报身份 | `link_register{name,kind,sessionId,wakeTarget,role}` | registry 出现该 name 与 sessions；role 落 `instances.<name>.role` | `mcp-core.mjs:71`、`registry.mjs:157` |
| 5 | 发现同伴 | `link_peers` | 同伴列表、`source/reportedAt`、`role/roleSource` | `registry.mjs:270` |
| 6 | 建链 | `link_send{to,text,tag,msgId}` → 对端 `link_wait{since}` → `link_ack{upTo}` | 信箱 seq、游标、ack 台账 | `mailbox.mjs:305`、`mailbox.mjs:721`、`mailbox.mjs:671` |
| 7 | 声明唤醒地址 | `link_register{sessionId,wakeTarget}`；管理会话另用 `link report --session` | `agentSessionEntries` 回读 | `registry.mjs:189` |
| 8 | 上树留痕 | `link_project_create` / `link_task_add` / `link_task_update` | entries 行号、tree.json、git HEAD | `tree-store.mjs:350`、`tree.mjs:1328` |
| 9 | SuperAgent 绑定 | `link_register{role}`（或 `link report --session` / 面板绑定写 managementSession） | registry 的 `role/roleSource/registryRole`；非法值拒绝 | `mcp-core.mjs:71`、`registry.mjs:114`、`sessions.mjs:447` |

第 6 步的边界（必须写进交接，否则会把“排队”当“送达”）：
- `link_send` 成功 = 正文进了对方 inbox（`mcp-core.mjs:442`）；`push:false`（默认）不会叫醒任何人。
- 要 native 唤醒，实例必须先在 bridge-config 里有 port；这一步当前没有协议入口，只能由运维侧配置（`mail-waker.mjs:61`、`adapters/qoder-bridge.mjs:15`）。
- 新 harness 若没有 manifest，会回落 `generic-pull`（只有 `file-pull`），不会获得 wake/cancel/stream（`harness-registry.mjs:33`、`config/harnesses/generic-pull.json:9`）。

**当前做不到的（按缺口号）**：native 唤醒非 Qoder 实例（G-ARCH-01）、observe 统一入口（G-ARCH-02）、通用 launch（G-ARCH-03）、通用 CLI 适配器（G-ONB-04）、自注册写 `managementSession`（G-ONB-02）。role 字段已落地（G-ONB-01 部分闭合），但 role 不改变授权分级。

## 6. 缺口索引（N2）

| ID | 标题 | 优先级 | 归属 | 证据 | N 范围 |
|---|---|---|---|---|---|
| G-ONB-01 | SuperAgent 绑定字段：N2a 已实现 `role`（registry 权威、manifest 默认、link_register 可写）；授权仍按动词分级 | P1 | SEC | `registry.mjs:114`、`mcp-core.mjs:71`、`harness-contract.mjs:31` | 是（部分闭合） |
| G-ONB-02 | `managementSession` 不在自注册面：`link_register` 只有 `session`，要另走 CLI/面板 | P1 | SEC | `mcp-core.mjs:81`、`registry.mjs:148`、`link.mjs:212` | 是 |
| G-ONB-03 | 注册后没有可达性回执：`link_peers` 只回登记事实，不回 probe/route | P1 | SEC | `registry.mjs:270`、`route-status.mjs:126` | 是 |
| G-ONB-04 | 没有通用 CLI 适配器：`cli` 类型只有 wb-cli 分支 | P2 | SEC | `router.mjs:116`、`harness-contract.mjs:20` | 是 |
| G-ONB-05 | `link_onboard` 是静态文案，不按当前 home/端口生成可执行步骤 | P2 | SEC | `mcp-core.mjs:424` | 是 |
| G-ONB-06 | 没有协议级自检/验收动词（只有 native `link_health`） | P2 | SEC | `mcp-core.mjs:200`、`mcp-core.mjs:64` | 是 |
| G-ONB-07 | 实例默认会话无法在 manifest 声明；`conversation` 只是发送参数且限 wb-cdp | P2 | SEC | `router.mjs:69`、`router.mjs:95` | 是 |

## 7. 指针核验

- 方法：N2 基线在 `3593543` 工作树上逐条 `rg -n`／`sed -n` 核对；N2a 在本批落地 commit 上重新核对 role 相关指针（`registry.mjs`、`mcp-core.mjs`、`harness-contract.mjs`、`harness-registry.mjs`、`config/harness-manifest.schema.json`、`panel/server.mjs`、`panel/public/app.js`、`sessions.mjs`）。涉及「不在 schema」的结论，用 `harness-contract.mjs` 的键白名单与 `link_register` 的 `additionalProperties:false` 双向确认。
- 已验证（N2a）：`test/role.test.mjs` 覆盖注册 super_agent/member、非法值拒绝且不写盘、缺省/null、manifest 默认、registry 与 manifest 双向冲突、link_peers/link_list/link_health 输出、面板 `/api/index` 的 role 与「Super Agent」标签；全部临时 `AGENT_LINK_HOME`，无真实注册。
- 未验证：没有启动真实 hub/面板服务、没有向任何真实实例发送消息、没有重启服务；第 1.3 节命令仍是代码可推导路径，未在本批执行。
- 单源处：`docs/environment-inventory.md` 的机器事实是单一来源（该文自述现读口径），本文只引用、不复核。