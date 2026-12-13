# WorkBuddy 通道研究备忘（2026-11-21）

## ERRATA（2026-11-22 live 勘误；旧文原样保留，以下为准）

依据：信箱 `seq46`（2026-11-21T19:25:25.085Z，win-main → win-sec，msgId `wb-gateway-live-20261122-r1`）+ 研究正本 `CC_work/research/wb-local-injection-surface-20261122.md`（21820 B / sha256 `caef3b5e554d2933bf8d5e3a6c0487a3d02fd5eeeb40af1f9200923c6427bba4`，MAIN 已验收）。2026-11-22 live 现读推翻/收窄下列旧结论：

1. **§①「现版 WB asar 无 sidecar 数据管道」→ 已推翻（运行时口径）**：管道此刻活着：
   `\\.\pipe\workbuddy-d1312229c5dc-sidecar-data-0373cc72-a752-4a7a-a067-a3bdbca14b34-fdcbfc9f`
   （对应活会话 `0373cc72-…`；其 transcript 78,837,616 B，2026-11-22 03:12 仍在追加）。11-21 枚举时 WB/sidecar 未运行，把“当时没查到”当成了“不存在”；gateway 的发现谓词 `/workbuddy-.*-sidecar-data-/` 本身没问题。
2. **§②「discoverGateway 报 NO_CHANNEL / pipe_missing」→ 状态依赖，不是永久不可用**：数据管道**只在 WB 有活动会话时存在**。2026-11-22 live 现读 `discoverGateway({ force: true })` **成功**：`host=127.0.0.1`、`port=53026`；一次性口令（password）存在，但**绝不打印、不落盘**。更晚一次 live 探针（`2026-11-21T20:27Z`，`CC_work/handover/wb-live-probe-20261122/probe.json`）现读为 `port=50252`，故 `53026` 只代表那次现读、现属历史；管道与端口随会话变化。
3. **§③「health 报 ENDPOINT_UNRESOLVED」→ 不代表死**：unresolved 只说明当前没有可发现的活管道（即没有活动会话），不是通道坏了。探测与判定逻辑不改。
4. **§④「gateway 投递语义」→ 明确为成本模型**：gateway 投递 = 让 WB 干活 = 起一轮模型；**用户已接受该成本模型**。它仍不是零模型入口；“零模型入口 = NO”的结论不变（研究正本 §S1）。
5. 阅读顺序：本节 > 下文旧文。旧文保留用于追溯 11-21 当时的观测口径；其中“不符/零处/不可用”等表述均按本节收窄为“会话活跃时存在，缺席是状态依赖”。

---

结论先行（**已被上方 ERRATA 收窄，保留原文**）：**现行 gateway 发现谓词与现版 WB 不符；要么重定协议，要么改走 official。** 本文件只记录证据，不实现、不改路由、不接投递。

- 范围：agent-link 对 WorkBuddy 的现有内部通道（gateway/cli/mailbox）与 official 声明通道。
- 来源：MAIN 于 2026-11-21 的现读证据 + 本单（C 包）只读复核。
- 红线：不打印、不落盘任何 token/key/ticket；本文所有凭据只写变量名或 `(redacted)`。

## 证据（MAIN 现读六条 + 本单复核）

### ① 现版 WB asar 无 sidecar 数据管道；活管道是 control

- MAIN 口径：现版 WB asar **零处 sidecar-data**；运行时活管道为 `workbuddy-<id>-sidecar-control-<id>`，`2.5s` 内无数据管道 banner。
- 本单复核（2026-11-21）：
  - 在 `F:/Workbuddy/resources/app.asar` 中检索字符串 `sidecar-data`：**字面出现 1 处**（offset 16154958），上下文是管道名前缀常量 `D=\`sidecar-control\`, O=\`sidecar-data\``；同处 `sidecar-control` 亦 1 处。**不是**活数据管道实例/注册标志。
  - 同一时刻枚举 Windows 命名管道（`\\.\pipe\`，过滤 `*workbuddy*`/`*sidecar*`）：未见任何 workbuddy/sidecar 管道（WB 当前可能未启动或管道不可枚举）。
- 解读：MAIN 的“零处”应按“**没有可用的 sidecar-data 数据管道/发现标志**”理解；逐字对照 asar 时存在 1 处常量。两者结论方向一致：现版 WB 不提供可被 gateway 发现的 sidecar 数据面。MAIN 的 control 管道与 2.5s 无 banner 属其运行时观测，本单未复现。

### ② discoverGateway 报 NO_CHANNEL / pipe_missing

- 本单复核（live）：调用 `adapters/wb-gateway.mjs#discoverGateway({ force: true })` 返回
  `{"code":"NO_CHANNEL","reason":"pipe_missing","message":"未找到 WorkBuddy sidecar 数据管道（gateway 需要活跃 sidecar；wbipc endpoint 不是投递通道）"}`
- 代码口径：发现谓词为 `/workbuddy-.*-sidecar-data-/`；找不到即 `NO_CHANNEL`/`pipe_missing`，并提示走 CLI/信箱 fallback。

### ③ health 报 ENDPOINT_UNRESOLVED

- 本单复核（live）：`route-status.mjs#routeStatus('workbuddy')` 主通道 `gateway` 探测状态 `unresolved`，提示`没有可用的 port/url：给 --port/--url，或在环境中设置 endpoint.portEnv`（对应 harness-probe 的 `ENDPOINT_UNRESOLVED`）。
- 后果：health 无法证明 gateway 可用；`pushable=false`，最多算 `attemptable`。

### ④ 11-20 三次投递降级到 mailbox

- 本单复核（`<USERPROFILE>/.agent-link/project-tree/audit.jsonl`）：

| seq | at | verb | decision | result.path |
|---|---|---|---|---|
| 12730 | 2026-11-20T12:02:00.887Z | link_send | allow | `<USERPROFILE>\.agent-link\mailbox\workbuddy.jsonl` |
| 12733 | 2026-11-20T12:25:35.295Z | link_send | allow | 同上 |
| 12737 | 2026-11-20T12:38:16.137Z | link_send | allow | 同上 |

- 解读：三次投递全部落在信箱 `workbuddy.jsonl`，没有 gateway 成功投递记录；与 ②③ 一致。

### ⑤ official 路由需要 WORKBUDDY_ACCESS_TOKEN / CODEBUDDY_API_KEY，当前环境两者都不存在

- 本单复核（2026-11-21）：
  - 进程环境：`WORKBUDDY_ACCESS_TOKEN` absent、`CODEBUDDY_API_KEY` absent；`WORKBUDDY_CLIENT_ID` / `WORKBUDDY_CLIENT_SECRET` 也 absent。
  - 用户级环境：`WORKBUDDY_ACCESS_TOKEN` absent、`CODEBUDDY_API_KEY` absent。
- 后果：official-localassistant / official-cli 均无法 live 验证；manifest 中两条均已声明为 `wiring: declared-only`，不参与 `sendWithFallback`。

### ⑥ wbipc endpoint.json 在 21:55 刷新，但属 guest handshake，不是投递通道

- 本单复核（2026-11-21）：`<USERPROFILE>/.workbuddy/wbipc/endpoint.json` 存在，**105 B，mtime 2026-11-21 21:55**。
- 内容：`endpoint` + `ticket` 两个字段；`ticket` 为凭据，**本文不复制、不入仓**（内容已 redacted）。
- 解读：该文件是 guest handshake 端点，不是消息投递管道；gateway 代码注释与 ② 的错误文案均明确“wbipc endpoint 不是投递通道”。

## 结论

1. 旧 gateway 发现谓词（找 `workbuddy-*-sidecar-data-*`）与现版 WB 不符：数据管道不存在，control/wbipc 都不是投递面。要么按现版 WB 重定协议（先拿到可验证的数据面证据），要么改走 official。
2. 改走 official 的前提是凭据（`WORKBUDDY_ACCESS_TOKEN` 或 `CODEBUDDY_API_KEY`）到位；当前环境没有，live 验证只能停在 mock/声明层。
3. **本批不实现打通、不改路由**；路线待用户拍板。相关声明（official-localassistant/official-cli）保持 declared-only，不进入自动投递链。

## 未闭合 / 待拍板

- 现版 WB 是否还有别的可发现数据面（需要 WB 侧协议或运行时证据）。
- official 路线所需凭据的获取与授权方式（个人 Hardware Access 曾被拒，走 official 需按平台要求）。
- 是否接受“WorkBuddy 只走 CLI/信箱 fallback”的长期口径。