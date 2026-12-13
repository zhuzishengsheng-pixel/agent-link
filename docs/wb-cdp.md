# WorkBuddy CDP 冷投（2026-11-22）

依据：`CC_work/handover/wb-cold-wake-v1-20261122/V1-TIMELINE.md`（V1 实测，2026-11-22 21:28）。本文只描述已接入的 CDP 投递面与边界；不改变 S9 红线。

## 1. 机制

- WB 以 Electron 远程调试口运行：`F:\Workbuddy\WorkBuddy.exe --remote-debugging-port=9223`。
- 适配器连 `127.0.0.1:9223`：
  1. `GET /json/version` 确认是真 CDP（响应对但非 CDP = `PORT_OCCUPIED`）；
  2. `GET /json` 列页面，按**标题/URL**严格识别 WorkBuddy 页面；无页面 / 多页面一律 fail-closed；
  3. 连页面 WebSocket，`Runtime.evaluate` 点击“新建任务”（或按标题点击侧栏目标会话，见 §6），定位可见 `contenteditable` 并聚焦；
  4. **文本只走 `Input.insertText`**；不逐字符注入、不依赖键盘布局；
  5. `Input.dispatchKeyEvent` 发 Enter（keyDown + keyUp）提交；
  6. 可选等待完成：轮询 DOM 是否出现“已完成”，或超时。

## 2. 启用与启动边界

- **冷/热通吃**：WB 已在跑（无论有没有活动会话）可直接投；应用未开时，适配器按 V1 固化参数启动一次。
- **已在跑但没有 9223**：fail-closed（`CDP_UNAVAILABLE / running_without_debug_port`），**绝不杀进程、绝不重启**。需人工按 V1 参数重启（用户批准）。
- **已开机固化**（V1 实测）：HKCU Run `WorkBuddy.WorkBuddy` = `F:\Workbuddy\WorkBuddy.exe --remote-debugging-port=9223`。
  - 回滚：把该值改回 PRE=`F:\Workbuddy\WorkBuddy.exe`。
- **9223 仅本机**：适配器只接受回环 host（`127.0.0.1` / `localhost` / `::1`），拒绝非回环目标；不做端口转发、不做局域网暴露。本机任意进程都能借 9223 驱动 WB 界面，属本机单用户环境的已知风险。
- **零凭据**：不用 OAuth、不用 CLI、不读不写任何 token/key/ticket。

## 3. 实测（V1）

- 注入 `[probe] CDP 冷启动投递：请只回复一行 OK` → WB “已处理 22s” → 回复 **“OK”**；消耗 **3.77 积分**。
- 无人工点击、无凭据、无 OAuth、无 CLI；证明「冷启动 + 任意 ad-hoc 文本 + 零凭据」成立。
- 每投一次 = 一轮 WB 模型；`waitForCompletion` 只等待界面完成标记，不改变模型成本。

## 4. 错误码与三态

| 错误码 | 触发 | deliveryState | 是否换通道 |
|---|---|---|---|
| `BLOCKED` | 空正文 / 非回环 host / 非本机 ws | not_sent | 可（未发任何内容） |
| `CDP_UNAVAILABLE` | 9223 连不上、未运行且未允许自启、已在跑但无 9223、启动超时、页面列表不可读 | not_sent | 可；不自动重试 |
| `PORT_OCCUPIED` | 9223 有 HTTP 响应但不是 CDP | not_sent | 可；不杀占用进程 |
| `NO_PAGE` | 无 WorkBuddy 页面 / 页面缺 ws 地址 | not_sent | 可 |
| `AMBIGUOUS_PAGE` | 匹配到多个 WorkBuddy 页面 | not_sent | 可；不自动挑一个 |
| `NO_INPUT` | 新建任务后 / 切换到目标会话后没有可见 contenteditable | not_sent | 可；未注入文本 |
| `SEND_FAILED` | 找不到新建任务、聚焦/insertText/Enter 失败 | not_sent | 可；未提交或确定没发出 |
| `BLOCKED / bad_conversation` | `conversation` 给了但不是非空字符串（含空白串） | not_sent | 可；连调试口都不碰 |
| `CONVERSATION_NOT_FOUND` | 有界等待（`conversationTimeoutMs`）内没有标题匹配的 `.conversation-item` | not_sent | 可；未点击、未注入、不新建 |
| `CONVERSATION_AMBIGUOUS` | 精确或前缀命中多个会话 | not_sent | 可；不自动挑一个 |
| `CONVERSATION_NOT_CLICKABLE` | 命中目标会话但点击失败 | not_sent | 可；未注入 |
| `TIMEOUT` | 命令超时（提交前）；或等待“已完成”超时（提交后） | 提交前 not_sent；提交后 **unknown** | 提交后**不再投**，先核对 |
| `PAGE_LOST` | 提交后页面/CDP 失联 | **unknown** | 不再投，先核对 |

- 成功（不等完成）：`deliveryState=confirmed`、`delivered=false`、`submitted=true`；note 写明“已提交，未等待完成”。
- 成功（等到“已完成”）：`delivered=true`、`completed=true`。
- 任何情况都**不自动重试**。

## 5. 路由与状态（2026-11-23 修订：cdp 纳入只读状态探测）

- manifest：`cdp` transport（priority 80），链为 `gateway(100) → cdp(80) → mailbox(10)`；CLI/L1 仍 declared-only。
- **状态探测是只读的**：`route-status.mjs` 对 cdp 调用 `probeCdp`（GET `/json/version` + `/json` + 严格页面识别），**不启动 WorkBuddy、不驱动页面、不调 `sendViaCdp`**。发送路径不变：仍是适配器在投递时才按 V1 参数确保 WB 在跑。
- 判定口径（只影响 cdp 候选与附加字段 `verifiedVia`；`selected` 主通道仍是 gateway，不静默改路由）：
  - 9223 是真 CDP 且页面唯一匹配 WorkBuddy → cdp `status=ok`、`verified=true`、`attemptable=true`；顶层 `pushable=true`、`verifiedVia={id:'cdp',type,adapter}`，note 为 `CDP 9223 已证实`。
  - `PORT_OCCUPIED`（9223 有 HTTP 响应但不是 CDP）→ cdp `blocked`、`attemptable=false`，note 带占用原因。
  - `CDP_UNAVAILABLE` / `NO_PAGE` / `AMBIGUOUS_PAGE`、或探测抛异常 → cdp `unresolved`、`attemptable=true`、`verified=false`，note 原样保留探测给出的真实原因（9223 不可达 / 无 WorkBuddy 页面 / 多页面），**绝不写"已证实"**。
- gateway 的 sidecar 口径与 cdp **分开**：sidecar 数据管道只随 WorkBuddy 活动会话存在，`gateway unresolved` 只说明"当前没有可证实的活通道"，不代表通道坏了；gateway 与 cdp 任一被证实都算"可投递"，`verifiedVia` 点名是哪条。
- 客户端标签（`client.mjs` `registryRouteView`）：verified 时写 `可投递（cdp）` / `可投递（gateway）`；**只有没有任何通道被证实**时才写「有通道·待证实」；gateway sidecar 缺失但 cdp 已证实时会明说 sidecar 缺失，不改口说 gateway。
- 测试开关 `AGENT_LINK_WB_CDP_PROBE=off`：状态探测按"未探测"处理（只会更保守，不制造 verified），供隔离测试使用。
- 发送时才确保 WB 在跑；探测失败一律结构化错误，不猜、不重试。
- `onlyTransport`：`planTransport` 先按 id 过滤 push 列表再探测，候选只剩该 transport；id 未声明/不可推送返回 `TRANSPORT_NOT_FOUND` 并列出 `availablePushIds`，不静默回退。
- 2026-11-23 live（只读）：9223 在听且 WorkBuddy 页面唯一匹配时，`routeStatus('workbuddy')` 返回 `pushable=true`、`verifiedVia.id='cdp'`，`selected` 仍为 gateway（unresolved）；同一状态在修复前显示「有通道·待证实」。

## 6. 定向会话（2026-11-23 接入，mock 验收；真实适配器验收待 MAIN）

### 6.1 实测依据（MAIN 手工验证）

- 证据：`CC_work/handover/wb-cold-wake-v1-20261122/V1-TIMELINE.md` “定向会话投递 · 实测通过（2026-11-23 00:11）”。
- 目标会话标题 `验收 agent-link 冷投回复`；注入 `[probe] 定向会话投递：请只回复一行 SES-OK` → 30s 回复 **SES-OK**，3.94 积分。
- 手工规则：startsWith 匹配；0 命中/多命中即拒绝（fail-closed）。

### 6.2 CLI

```bash
node link.mjs send --to workbuddy --text "正文" --conversation "验收 agent-link 冷投回复"
```

- `--conversation` 缺值（解析成 `true`）或 trim 后为空 → `BAD_INPUT`，直接退出，不发送。
- 标题会 trim；带 `--conversation` 时自动 `onlyTransport=cdp`、`fallback:false`——定向投递 fail-closed，**不排队进信箱、不写房间、不换通道**。
- 不带 `--conversation` 时行为与之前完全一致：gateway → cdp → mailbox 链，`--no-fallback` 语义不变。

### 6.3 匹配规则（adapter 实现）

1. 只在 WB 页面找 `.conversation-item`，且只算可见元素（`getBoundingClientRect().width/height > 0`）。
2. 标题依次取 `title` 属性 → `aria-label` → `innerText`/`textContent`，trim。
3. 精确相等命中唯一一个 → 用它；精确命中多个 → fail-closed。
4. 没有精确命中时，才用前缀（`title.startsWith(target)`）：唯一前缀 → 用它；多个前缀 → fail-closed。
5. 0 命中不立即判死：在 `conversationTimeoutMs`（默认 3000 ms，复用 `pollIntervalMs`）内轮询，超时后 `CONVERSATION_NOT_FOUND`。
6. 不做模糊/子串匹配，不按位置/序号挑，不因“差不多”就点。
7. 唯一命中后 `click()`；随后在同一期限内等可见 contenteditable，没有则 `NO_INPUT`；之后仍是 `Input.insertText` + Enter。
8. 目标标题经 `JSON.stringify` 嵌入页面脚本，不做字符串拼接；结果只带 `conversation: { requested, match }`，不带页面原始标题/URL/query/fragment。

### 6.4 错误码与三态

| 错误码 | 触发 | deliveryState | 行为 |
|---|---|---|---|
| `BLOCKED / bad_conversation` | conversation 不是非空字符串 | not_sent | 不碰调试口 |
| `CONVERSATION_NOT_FOUND` | 有界等待后 0 命中 | not_sent | 不点击、不注入、不新建任务 |
| `CONVERSATION_AMBIGUOUS` | 精确或前缀多命中 | not_sent | 不自动挑一个 |
| `CONVERSATION_NOT_CLICKABLE` | 命中但点击失败 | not_sent | 不注入 |
| `NO_INPUT` | 点击目标会话后没有可见 contenteditable | not_sent | 不注入 |

- 所有定向失败均为 `not_sent`，且失败路径**一次正文都不注入**；不自动重试。
- 定向投递成功（不等完成）：`deliveryState=confirmed`、`delivered=false`、`submitted=true`，`conversation.match` 标明 exact/prefix。

### 6.5 验证状态（不许夸大）

- adapter/CLI/router 本批只做了 **mock 测试**：不连真实 9223、不启动/不操作真实 WB。`test/wb-cdp.test.mjs` 覆盖精确/唯一前缀/0 命中/多命中/无输入框/坏标题/路由只走 CDP/失败不入信箱。
- 上面 2026-11-23 00:11 的 SES-OK 是 **MAIN 手工验证**（直接 CDP 操作侧栏），**不是本适配器的 live 结果**。
- 本适配器路径的真实验收由 MAIN 做一次；在 MAIN 出结论前，不得写成“适配器已 live 验证”。

## 7. 风险与回滚

- **UI 依赖**：点击“新建任务”、`.conversation-item` 标题、`contenteditable`、完成文案“已完成”都依赖 WB 版本界面；升级后可能失效，会返回结构化错误而不是误报成功。
- **会话标题歧义**：同名/前缀相同的会话会被判 `CONVERSATION_AMBIGUOUS`；这是有意 fail-closed，不做“按排序取第一个”。
- **界面抢占**：CDP 驱动会影响当前 WB 窗口/新建任务/切换会话；不要与人工操作并发。
- **本机端口**：9223 只绑回环，但本机进程可借此驱动 UI；不需要时按 V1 回滚 HKCU Run 并重启。
- **成本**：每次投递 = 一轮模型（V1 实测 3.77 积分/22s；定向实测 3.94 积分/30s）。
- **回滚**：
  1. manifest 去掉 cdp 的 `deliver`（或整条 transport）→ 立即退出 sendWithFallback；
  2. HKCU Run 改回 PRE 并重启 WB → 不再暴露 9223；
  3. 无需清理凭据（本通道不持有）。
- 本批**未 live**：只做 mock 测试，未连接真实 9223、未启动真实 WB。