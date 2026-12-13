# WorkBuddy 能力矩阵（三态口径 · 2026-11-22）

本文只写“现在能证明什么”，不写实现、不改通道。证据来自 `docs/wb-channel-research-20261121.md` 顶部 ERRATA、研究正本 `CC_work/research/wb-local-injection-surface-20261122.md`（21820 B / sha256 `caef3b5e554d2933bf8d5e3a6c0487a3d02fd5eeeb40af1f9200923c6427bba4`）、`docs/wb-api-paths-20261122.txt`（167 条，4075 B / sha256 `5c6ab07d0fb8eb267b28750783f5d773a469a009df4cc97017aa32cf0b4c4b9b`；2026-11-22 从 tmp 字节级转存，复制前后哈希一致）与 MAIN 2026-11-22 的 live/冷态实测记录。冷态候选另见 `CC_work/research/wb-cold-wake-routes-20261122.md`（20224 B / sha256 `d9dcaf6f819de9bb44812c83e86b642607d9d77db059283582faf358e40d7852`）与静态证据快照 `CC_work/handover/wb-inject-surface-20261122-extracted/`（344 个内容文件 + `MANIFEST.sha256` 35011 B / sha256 `11a6a851827cb969a400be505432e271b630dad76481f3eaba134fb9f5cb8991`）；不以 tmp 为准。**候选不是结论。**

> 宗旨与留痕口径见 [`docs/PROJECT-GOAL.md`](PROJECT-GOAL.md) 与 [`docs/work-discipline.md`](work-discipline.md)。

| 状态 | 发现口径 | 可投递性 | 代价 / 证据 | 能不能当通道用 |
|---|---|---|---|---|
| **hot**：WB 有活动会话 | sidecar 数据管道存在（会话作用域，管道名含会话 ID）。2026-11-21T20:27Z live 现读：`discoverGateway({force:true})` 成功，`host=127.0.0.1`、`port=50252`（更早一次现读 `53026` 已属历史，端口随会话变化）；一次性 password 存在（不打印、不落盘）。同次只读 GET：`/api/v1/health` → 200、`/health` → 200、`/api/v1/sessions/live` → 200（sessionId + writerOccupied） | **可投递（已由 2026-11-22 MAIN live 实投证实）**：`sendViaGateway('[probe] 回复 OK')` → `deliveryState=confirmed`，sessionId=`0373cc72…`，26 ms | 投递=让 WB 干活=**一轮模型**；用户已接受该成本模型 | 是（内部通道），但**不是**零模型入口 |
| **cold-session**：应用在、无活跃会话 | 2026-11-22 MAIN 冷态实测：无活跃会话时 sidecar 数据管道/API 不可达（`discoverGateway` 报 `NO_CHANNEL / pipe_missing`）。本机 WB 自有监听口 `18488`、`59878`、`59879`、`51039` 对 `/openapi.json` 与 `/api/v1/*` **全部 404**，不是该 sidecar API | **sidecar API 无可用通道（实测）**；CDP UI 驱动冷投已实测可用（见下行 CDP 行）。冷态候选：**C1 深链**、**C2 自启**、**C3 Automation**、**C4 热会话 API**——全部 **待运行时验证**，不写结论、不得写成可用（见下节“冷态候选”）。`docs/wb-api-paths-20261122.txt` 167 条仍是静态名单，四个自有监听口均不提供该 API | MAIN 2026-11-22 冷态实测；另发现 prewarm CLI 口 `63897` 对所有请求返回 `401 AUTH_REQUIRED`，属**另一套鉴权面** | **sidecar 暂不能；CDP 可以（见下行）**。`63897` 的 401 面只列“未来候选/未验证”，不主动逆向，需用户另行批准 |
| **cdp**：WB 以 `--remote-debugging-port=9223` 运行 | `127.0.0.1:9223/json`；按标题/URL 严格匹配 WorkBuddy 页面；多页/无页 fail-closed | **可投递（已实测 2026-11-22）**：新建任务→`Input.insertText`→Enter，22s、3.77 积分；零凭据；可等到“已完成”。**定向会话（MAIN 手工实测 2026-11-23 00:11）**：侧栏 `.conversation-item` 按标题唯一匹配后点击→注入→Enter，目标「验收 agent-link 冷投回复」30s 回复 **SES-OK**，3.94 积分；适配器/CLI 已接线，仅 mock 验收，真实适配器验收待 MAIN | 9223 仅回环；本机进程可驱动 UI；每投=一轮模型 | 是（冷/热通吃），内部通道；详见 `docs/wb-cdp.md` |
| **app-closed**：WB 未运行 | 无命名管道、无本地 HTTP 面 | **无接口** | 兜底=开机自启（HKCU Run 现读已核：`WorkBuddy.WorkBuddy = F:\Workbuddy\WorkBuddy.exe`） | 不能；只能等 WB 启动且有活动会话 |

## 冷态候选（C1–C4，全部待运行时验证）

| 编号 | 候选 | 状态 | 口径 |
|---|---|---|---|
| C1 | 深链（`workbuddy://` / 进程启动） | **待运行时验证** | 只证明可拉起/导航；是否执行任务需 V1/V2 实测，当前不写结论 |
| C2 | 自启（HKCU Run） | **待运行时验证** | 只保证 app 在场；本身不是任务入口 |
| C3 | Automation（定时任务自跑） | **待运行时验证** | 产品自带；外部 ad-hoc 触发是否可行待实测 |
| C4 | 热会话 API（per-session sidecar `/api/v1/*`） | **待运行时验证** | cold 直连存在 chicken-and-egg + 口令；只有会话起来后才可能转热 |

- 依据：`CC_work/research/wb-cold-wake-routes-20261122.md`（20224 B / sha256 `d9dcaf6f819de9bb44812c83e86b642607d9d77db059283582faf358e40d7852`）；静态证据快照 `CC_work/handover/wb-inject-surface-20261122-extracted/`（344 个内容文件 + `MANIFEST.sha256` 35011 B / sha256 `11a6a851827cb969a400be505432e271b630dad76481f3eaba134fb9f5cb8991`，共约 23MB）。**不以 tmp 为准。**
- C5 wbipc 仅寻址、C6 CLI 需凭据且个人资质关闭、63897 鉴权禁止逆向、S9 禁区：见 `docs/wb-channel-redlines.md`。
- MANIFEST：`docs/experiments/wb-cold-wake-20261122/MANIFEST.md`。

## CDP 冷投（2026-11-22 已实测）

- 机制与边界见 `docs/wb-cdp.md`；实测来源 `CC_work/handover/wb-cold-wake-v1-20261122/V1-TIMELINE.md`。
- 结论：CDP 是**零凭据、冷/热通吃**的投递面（V1：22s / 3.77 积分）；`9223` 仅回环，不暴露局域网。
- 接入状态：manifest `cdp` transport（priority 80）已接入 sendWithFallback；CLI/L1 仍 declared-only。route-status 不主动探测，未探测前不标 verified。
- C1–C4 静态候选仍“待运行时验证”；CDP 不属于这四条，已作为独立投递 transport 落地。

## CDP 定向会话（2026-11-23 手工实测；适配器 mock 验收）

- **手工实测**：2026-11-23 00:11，MAIN 在 WB 侧栏 `.conversation-item` 按标题点击目标会话「验收 agent-link 冷投回复」→ 注入 `[probe] 定向会话投递：请只回复一行 SES-OK` → 30s 回复 **SES-OK**，3.94 积分。证据见 `CC_work/handover/wb-cold-wake-v1-20261122/V1-TIMELINE.md`（只读）。
- **匹配规则（adapter）**：可见元素才算；标题取 title → aria-label → innerText/textContent；唯一精确优先；无精确才唯一前缀；0/多命中一律 fail-closed，不做子串模糊、不按顺序挑。
- **接入状态**：`link send --conversation <标题>` 已接线；定向投递自动 `onlyTransport=cdp` + `fallback:false`，失败不排队信箱、不写房间、不换通道。错误码 `CONVERSATION_NOT_FOUND / CONVERSATION_AMBIGUOUS / CONVERSATION_NOT_CLICKABLE / BLOCKED bad_conversation` 均为 not_sent。
- **证据边界**：上述 SES-OK 是 MAIN 手工 CDP 验证，**不是**本适配器的 live 结果；adapter/CLI 目前只有 mock 测试（不连真实 9223），真实适配器验收由 MAIN 做一次后再改口径。CDP 冷新建任务证据（2026-11-22，22s/3.77）保持不变。

## 通道分级与启用状态（2026-11-22）

| 级别 | 通道 | 当前状态 | 口径 |
|---|---|---|---|
| **L1** | 官方 Local Assistant（Open API / OAuth 2.1） | **个人不可用**：开放平台应用需**企业资质**，用户没有企业主体。适配器与 router 分支保留，但默认不启用（只声明 observe、不声明 deliver），不进入 sendWithFallback 候选，也不标 attemptable/reachable；缺 token 永远 `NO_TOKEN` | **永不再向用户索要** client_id / client_secret / access_token / CODEBUDDY_API_KEY；状态只写“存在/缺失”，不写值 |
| **L2** | 深链 / 启动参数 / wbipc / daemon 路由 / 401 鉴权来源 | 静态研究已交（见下节 C1–C5）；全部 **待运行时验证**，当前不实现、不接线 | 不得据静态名单推断可投递 |
| **L3** | UI 自动化兜底 | C8 仅登记为最后手段，**待运行时验证**，当前不实现、不接线 | 不得据此把冷态写成已有通道 |

- CLI 两条（`cli` / `official-cli`）同样保持 declared-only，不参与 sendWithFallback；本文件不把它们当可用投递通道。
- 参与 sendWithFallback 的 WorkBuddy 通道：gateway(100) 与 cdp(80)；cold 无 CDP 时兜底=邮箱排队。

## 2026-11-22 MAIN live 探针证据（只读 + 一次已批准投递）

- 证据文件：`CC_work/handover/wb-live-probe-20261122/probe.json`（1078 B，sha256 `1c87ee1b2222b839b3240e28501f66fcf5e2c88b3368173832998aa9751077b0`）、`probe-script.mjs`（3073 B，sha256 `c18919a00905d920ac1281b8decce5e644d080286e69a4a0531ccd74adbec196`）。探针时间 `2026-11-21T20:27:32.790Z`（本地 2026-11-22 04:27）。
- 发现：`host=127.0.0.1`、`port=50252`、password 存在（值不打印、不落盘、不回显）。
- 只读面：

| 路径 | HTTP | 顶层 keys | data keys |
|---|---|---|---|
| `/api/v1/health` | 200 | data | status / uptime / platforms / pid |
| `/health` | 200 | status / components | — |
| `/api/v1/sessions/live` | 200 | data | sessionId / writerOccupied |

- 投递：`sendViaGateway('[probe] 回复 OK')` → `ok=true`、`delivered=true`、`deliveryState=confirmed`、`sessionId=0373cc72…`、`26 ms`（用户已批准，代价=一轮 WB 模型）。
- 端口沿革：`53026` 是更早一次 live 现读（ERRATA ②）；本探针现读为 `50252`。管道名与端口随会话变化，两个值都只代表各自那次现读。

**未闭合（本探针没证明）**：

1. **history 响应形状未知**：`GET /api/v1/sessions/{id}/history` 返回 HTTP 200 / `ok=true`，但 `count=null`、`lastRoles=null`，即顶层与 `data` 下都没有拿到 `messages`/`history` 数组。不能据此说历史可读或可回放，不能据此设计回放逻辑。
2. `writerOccupied` 的取值与语义未记录（探针只记 key 名、没记值）：占用时是否拒收、是否改变投递行为，均未知。
3. 除上面三条只读路径外，其余路径仍只是静态名单（见 cold-session 行）。

## 2026-11-22 MAIN 冷态实测（无活跃会话）

- 前提：WB 应用在、无活动会话；sidecar 数据管道与 sidecar API 均不可达。
- WB 自有监听口 `18488`、`59878`、`59879`、`51039`：对 `/openapi.json` 与 `/api/v1/*` 的结果**全部 404**，说明这些监听口不是 sidecar API 面。
- prewarm CLI 口 `63897`：所有探测请求均返回 `401 AUTH_REQUIRED`，属**另一套鉴权面**，不是已证实的投递通道。
- **结论：cold-session 当前没有可用通道**；`63897` 的 401 面只是“未来候选/未验证”，不得据此推断可投递，也不得主动逆向其鉴权。
- 证据口径：以上来自 MAIN 2026-11-22 实测记录；不写 password/ticket，不写可执行探针步骤。
- 红线：`63897` 不在默认研究范围；任何进一步验证都需用户另行批准，且不得触碰 S9。

## 口径说明

1. **hot 的“可投递”只代表 gateway 通道可用**，不代表可零 token 送达；投递即起一轮模型（ERRATA ④）。零模型入口研究结论仍为 **NO**（研究正本 §0/§S1）。
2. **cold-session 的候选 C1–C4 全部“待运行时验证”**：深链、自启、Automation、热会话 API 在 cold 下的实际应答、是否起轮、鉴权与副作用都未验证；2026-11-22 冷态实测没有发现常驻 sidecar API 面（见上节）。**本文件不把它们当结论。**
3. **app-closed 没有外部入口**；开机自启是唯一兜底，不等于有通道。
4. 管道是**会话作用域**：WB 重启或会话结束，管道名与端口都会变；`53026` 是更早一次现读，`50252` 是 2026-11-21T20:27Z 探针的现读值，都只代表当时。
5. 凭据红线：sidecar password / ticket / token 一律不打印、不落盘、不入日志/仓库/消息。
6. **路由探测口径（2026-11-22 起）**：workbuddy 的 gateway 判定复用 `discoverGateway` 现取 host/port/口令，再只读 GET `/health`；**只有 200 才标 verified**。没管道或 health 探测失败一律 unresolved（需 WorkBuddy 有活动会话），不把“端口在听”当成可送达。
7. **cold-session 已实测为无可用通道（2026-11-22 MAIN）**：sidecar API 不可达，四个自有监听口对相关路径全部 404；`63897` 的 401 只证明存在另一套鉴权面，不证明有通道。“端口在听 / 返回 401”都不等于可送达。

## 红线（必须同时遵守）

- **S9 审批 socket 绝不可伪造**：`WorkBuddy_SensitiveApproval_*` / `workbuddy-sensitive-approval` 是安全审批通道，外部接入、伪造审批卡、重放或代用户确认都属于绕过 WB 风险闸门，**禁止**。详见 `docs/wb-channel-redlines.md`（引用研究正本 §S9 与 §4 风险表）。

## 下一步

- 真实投递探针已于 2026-11-22 在用户批准下由 MAIN 执行一次（`[probe] 回复 OK` → confirmed）；本仓仍默认只读，不新增探针。
- history 的响应形状只能靠 WB 侧协议或另一次获准的只读探针确认；在此之前不把“HTTP 200”当“历史可读”。
- 若要验证 cold-session，按 `CC_work/research/wb-cold-wake-routes-20261122.md` §5 的 V1–V5：只读枚举可继续；任何启动进程、协议交互或写入动作必须先获用户批准，不得触碰 S9。当前冷态 sidecar 无可用通道：四个自有监听口 404，`63897` 是另一套鉴权面（未来候选/未验证）；对其做任何进一步验证都需用户另行批准，不主动逆向。
- CDP 冷投已接入并通过 mock 验收；真实投递需用户批准后再 live（本仓默认不连真实 9223、不启动真实 WB）。
- CDP 定向会话已实现并由 MAIN 手工验证过机制（SES-OK/30s/3.94）；adapter/CLI 只过了 mock，真实适配器验收（一次 `--conversation` 投递）待 MAIN 执行后再更新本矩阵。