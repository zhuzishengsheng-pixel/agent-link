# Jev 唤醒策略 v1（jev-rules-v1）

状态：**代码 + 单元/集成测试已合入（commit 3593543）；2026-11-23 03:15 +08 已按用户令切 `on`，只重启 mail-waker（pid 34256 → 5612）；用户级 `AGENT_LINK_JEV_GATE=on` 已持久化**。v1 尚无真实闭包消息触发验证。
适用范围：`jev-gate.mjs`（规则判定）、`mail-waker.mjs`（消费判定结果）、`link.mjs`（`--wake` 显式担保）。
本文描述 v1 的判定口径与回滚方式；切换/回滚步骤见 `CC_work/handover/jev-shadow-eval-20261122/SWITCH-RUNBOOK.md`，本次执行人为 SEC（用户令）。

## 0. 为什么有 v1：seq73 ACCEPT 静默滞留

- 2026-11-22T16:40:36Z，MAIN 向 win-sec 发出 `[ACCEPT-L6]`（mailbox seq73）。
- 该消息直到 18:12 仍未读。它不是丢了：v0 的 `REPLY_SEGMENTS` 里含 `ACCEPT`，`classifyTag('ACCEPT-L6')` 判成
  `reply`；`evaluateRules` 返回 `park` 且 `nextDue:null`，本地 waker 再也不会重试——一条已闭环的事实被“回执噪音”规则永久压住。
- 这不是一次性事故，而是规则本身会稳定复现的静默滞留；v1 针对它做四件事：闭包标签硬唤醒、整批聚合、`mustWake` 显式担保、
  纯回执 park 的有界老化升级。

## 0.1 切换记录（2026-11-23 03:15 +08）

- 用户令持久化 `on`；Windows 用户级 `AGENT_LINK_JEV_GATE` 现读为 `on`。
- 只重启 `mail-waker`：旧 pid `34256` → 新 pid `5612`；审计有 `start` 与 `timer-start`，hub/panel/client 未动。
- 截至本记录，v1 尚无真实 `[ACCEPT]/[CLOSE]/[DONE]` 触发；下一封闭环消息用于验收，不能把 mock 测试当成线上已验证。

## 1. 标签分类（v1）

标签按“段”匹配：用 `-` / `_` 切开后逐段查表（`ACCEPT-L6` → `ACCEPT` + `L6`）。

| 类别 | 段 | 判定 | 例子 |
| --- | --- | --- | --- |
| 硬唤醒 | `SUMMON PING URGENT ALERT ORDER INSTRUCTION TAKEOVER ACCEPT CLOSE DONE` | 直接 `wake`，不受冷却 / 小时上限 / 冷降级 / 暂停之外的任何门约束 | `ACCEPT-L6`、`RESTART-DONE`、`X-CLOSE`、`PING` |
| action | `ACTION TASK REQUEST ASSIGN WAKE REMEDIATE DEPLOY EXECUTE FOLLOWUP DELIVER HANDOVER SIGN` + 上面全部硬段 | 内容判别 `wake` | `TASK`、`C-FOLLOWUP` |
| reply | `ACK REPLY RECEIPT STATUS SELFTEST ETA OK INFO NOTICE NOTIFY` | 内容判别 `park`（纯回执才可老化升级） | `ACK-C`、`BUILD-RECEIPT`、`EXCHANGE-REPLY` |
| other / untagged | 其余 / 无标签 | fail-open `wake` | `OBSERVE` |

判定顺序不变：硬 wake → 硬 ignore（30 分钟同正文、自持回声）→ 降级门（paused → cold → 小时上限 → 批内冷却）→
内容判别 → fail-open。**闸内异常依旧一律 wake**（`fail_open`），绝不阻断投递。

`ACCEPT` / `CLOSE` / `DONE` 已从 `REPLY_SEGMENTS` 移到 `ACTION_SEGMENTS`；`HARD_WAKE_TAGS` 仍保留
`SUMMON PING URGENT ALERT ORDER INSTRUCTION TAKEOVER` 这份精确名单（兼容旧调用与文档），
新的 `HARD_WAKE_SEGMENTS` 在它基础上加入三个闭包段。

## 2. 整批聚合（v1 关键）

判定不再只看最新一条记录，而是扫 **全部 pendingRecords**：

- 任一条命中以下任一硬信号，整批 `wake`：
  - 标签是硬唤醒段（`hard:tag:<TAG>`）；
  - 记录 `scope=direct`（`hard:direct`）；
  - 发件人是人（`hard:human:<from>`）；
  - 正文点名称呼本端且带问句（`hard:mention+question`）；
  - `meta.mustWake === true`（`hard:mustWake`）。
- 后到的 `[ACK]` 不能把先到的 `[ACCEPT]/[TASK]/[PING]` 盖住。代表标签按顺序取：
  **首个硬标签 → 首个 action 标签 → 最后一条记录的标签**，再用它做内容分类。
- 判定日志 `features` 里带 `batchSize`、`batchTags`、`hardSignals`，可直接回放这一批为什么 wake。

## 3. 显式担保：`meta.mustWake` / `--wake`

- 信箱记录支持 `meta.mustWake === true`：waker 判定时视为硬信号 `hard:mustWake`（在任何分类之前生效）。
- `link mail ... --wake`：与 `--tag` 合并写入 `meta`，例如 `--tag ORDER --wake` → `{ tag:'ORDER', mustWake:true }`，
  不互相顶掉；不带 `--wake` 时 meta 与旧行为一致。
- `link send ... --wake`：向 `sendWithFallback` 传 `meta:{ mustWake:true }`。桥直达时该字段无副作用；
  一旦走信箱兜底（排队），它会原样落盘并在收端触发硬唤醒。
- 适用场景：确定性投递一次关键指令/请求，但不想让收端把它当回执静默；`--wake` 不是“催办”，也不要拿它刷冷却。

## 4. 纯回执 park 的有界老化升级

只针对 **纯 `tag:` reply park**（`paused` / `hour_cap` / `cooldown` / `cold_park_only` 各自已有 `nextDue`，不参与）：

- 环境变量 `AGENT_LINK_JEV_PARK_ESCALATE_MS`，默认 `3600000`（1 小时）；`0` 关闭。
- 首次 park：在 `state.parks[surface][surface|throughSeq|POLICY_VERSION]` 记
  `{ firstParkAt, lastParkAt, count, escalated }`，并返回 `nextDue = firstParkAt + escalateMs`。
  本地 waker 的 `scheduleRetry` 会把重试夹到最多 10 分钟，因此这是**纯本地、零 token** 的定时重评，不是轮询模型。
- 批次仍未被读、年龄达到阈值：返回一次 `wake`，`reasons` 含 `escalate:park_age` 与 `park_age_ms:<年龄>`，
  状态标 `escalated:true`；**同一批次不再重复升级**，后续判定回到普通 `park` 且 `nextDue:null`。
- 成本：被升级的批次最多多花 **一轮模型**；不升级的批次永远不花额外模型。
- 升级唤醒若没落地（桥拒收/通道不通），waker 会清掉该批 `parks` 记账，下一次判定按新批次重新计龄并走正常退避重试——
  避免一次失败的升级变成新的永久 park。
- `AGENT_LINK_JEV_PARK_ESCALATE_MS=0` 时不记 `parks`、不产生 `nextDue`，行为回到 v0 的“纯回执 park 后静默”。
- `parks` 按 surface 分桶并定期剪枝（老化窗口 ≥1 小时、每面最多 200 条）；`shadowParks` 与 `parks` 分开，
  影子模拟不会污染 on 的执行记账。
- `mode=shadow` 不改实际行为：waker 本来就会 wake；升级逻辑只按同一口径写判定/模拟记账，日志 `mode` 仍为 `shadow`。

## 5. 状态与日志

- `POLICY_VERSION = jev-rules-v1`；state 的 `policyVersion` 与每条 gate 日志的 `policyVersion` 均为 v1。
- 去重键与 park 键都带 `POLICY_VERSION`，v0 遗留的 dedupe 条目不会压住 v1 的新判定。
- 日志新增 `escalated` 字段与 `features.batchSize/batchTags/hardSignals/escalateMs/escalated`；
  `model` 从 `rules-v0` 改为 `rules-v1`。其余 schema 字段保持兼容。
- 状态写前断言（`preBytes/preSha12`）与单写者约定不变；冲突时放弃落盘、判定照常返回。

## 6. 回滚

按影响面从轻到重：

1. **只停新行为，保留日志**：`AGENT_LINK_JEV_GATE=shadow`（默认）——闸只记判定，waker 照常唤醒。
2. **完全关闭闸**：`AGENT_LINK_JEV_GATE=0`——不写 gate/state/labels 文件，行为回到“全唤醒”。
3. **回滚代码**：`git revert <本批 commit>`；v1 只改 `jev-gate.mjs` / `link.mjs` / 测试 / 文档，不涉及路由、WB CDP、
   信箱读写语义或投递台账，revert 后即回到 v0 判定。
4. **关闭老化升级但保留 v1 其它规则**：`AGENT_LINK_JEV_PARK_ESCALATE_MS=0`。

环境变量只在 mail-waker 启动时读取；改完需按 runbook 重启 mail-waker 才生效。v1 代码批本身未重启；2026-11-23 03:15 +08 的 on 切换由 SEC 单独执行（见 §0.1）。

## 7. 边界与未闭合项

- v1 代码批只做 mock/unit 与临时 `AGENT_LINK_HOME` 的 waker 集成测试；**没有**对真实信箱、真实会话、真实桥做过验证。
  2026-11-23 03:15 +08 已完成 on 切换并只重启 mail-waker；真实闭包消息尚未触发，不能据此写成“线上已验证”。
- 老化升级只覆盖“未被读”的纯回执批；如果对端读了但不回执，waker 侧的 `accepted-no-read` 停滞判定仍按原逻辑处理。
- `--wake` 是发端自愿声明，不做频率限制；滥用会直接增加收端模型轮次，由派单方自律。
- `scope=direct` 在影子样本里仍缺真实观测；首条用户直发消息按硬规则应 wake，但不能用历史样本替代线上验证。