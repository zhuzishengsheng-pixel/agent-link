# 行动契约（action contract）

这份文档回答一个问题：**一条消息凭什么进入提醒链路、凭什么占用一个 Agent 的一轮模型。**

结论：只有能对应到「谁做、做什么、什么算完」的消息才算行动请求；其余一律不提醒。

## 1. 一条消息从发出到收口

```
发出        必须带：from / to / toSession / intent
            缺 toSession → 拒（不知道该谁处理）
            缺 intent    → 按 fyi 收（记录但不算待办）

提醒        只提醒 intent ∈ {action, ask} 且 toSession 指向活会话
            test / fyi / reply / ack → 只进未读计数，不打断

行动        行动必须落到任务（taskId）：没有 taskId 的劳动等于没发生
            消息与任务绑定：meta.taskId 指向行动单位

收口        回执（ack）证明收到；任务验收（accept）证明做完；产物哈希证明做过
            三者互不冒充
```

## 2. 信封新增字段

```json
{
  "intent": "action | ask | reply | ack | fyi | test",
  "expectedAction": "一句话：要对方做什么",
  "doneWhen": "什么算完成（可判定）",
  "taskId": "绑定到树里的任务"
}
```

- `intent` 是**一等字段**，不是自由标签。现有的 `meta.tag` 保留，但不再承担"要不要行动"的判断。
- `expectedAction` 与 `doneWhen` 只有**显式** `intent=action` 时必填。写不出来，说明这条消息不该发。
  由 `meta.tag=ACTION` 推断出的 action 只标 `actionable`，不强制验收条件——不追溯惩罚历史写法。
- `intent=test` 的信**永远不提醒、不计入待办**。它能不能写，取决于数据目录而不是消息类型：
  - 隔离 `AGENT_LINK_HOME`（测试用临时目录）→ **允许**，测试要真跑「投递→读取→提醒」这条链路；
  - 生产目录 `~/.agent-link` → **拒收**（`TEST_MAIL_REJECTED`），在写盘前就拒，不污染未读计数；
  - 确需在现网自测 → 显式 `AGENT_LINK_ALLOW_TEST_MAIL=1`（默认禁止 + 显式例外）。

  隔离的是**数据**，不是**行为**。一刀切禁止 `test` 等于禁止测试，那不叫隔离，叫取消验证。

## 3. 为什么这么定

2026-12-13 的实例：`win-sec` 发来 `to=workbuddy, toSession=null, text="链路自测…收到即说明通了（可删）"`。
系统把它当"未读"，通过 CDP 填进 WorkBuddy 输入框，换来一次新建任务页 + 潜在一轮模型。

- 对象不明（没有会话）
- 动作不明（不需要对方做任何事）
- 结果不明（无法判定完成）

三者皆缺，却触发了行动入口。这就是"为消息而消息"的架构缺陷。

## 4. 强制点（都在代码里，不靠自觉）

| 位置 | 强制 |
|---|---|
| `deliver` | `intent` 非法 → `BAD_INPUT`；`action` 缺 `expectedAction`/`doneWhen` → 拒 |
| `inbox` / `wait` | 每条消息返回 `intent` 与 `actionable`，让读的人一眼知道要不要动 |
| `wb-notify` / `mail-waker` | 只对 `actionable` 且 `toSession` 可解析到活会话的消息提醒 |
| `task_add / task_update` | 行动与任务绑定；`meta.taskId` 对不上已有任务 → 拒绝绑定 |
| `self_check` | 报告"有行动请求但无任务"的缺口 |

## 5. 项目的度量

不用"消息条数 / entries 条数"衡量进度，只用三条：

1. **有人认领**：`running` 且有 owner 的任务
2. **有验收**：`done` 且有 `doneWhen` 核对结果
3. **有证据**：产物带 `sha256`（路径只是提示，换机器仍可验）

缺哪条，就在面板上标哪条，不合并成一个绿灯。

## 6. 实现状态（2026-12-13 19:20）

| 层 | 状态 | 证据 |
|---|---|---|
| `intent` / `actionable` / `isPendingFor` 纯函数 | ✅ 已实现 | `delivery/mailbox.mjs`，`test/action-contract.test.mjs` |
| `deliver` 强校验（action 缺字段拒 / 非法 intent 拒 / 生产目录拒 test 信） | ✅ 已实现 | 同上 |
| `inbox` 分开报 `unread` 与 `pending` | ✅ 已实现 | 同上 |
| 守护禁止操作界面（无活会话不冷投、gateway 失败不降级 CDP） | ✅ 已实现 | `f654522`，`test/wb-notify.test.mjs` 14/14 |
| 提醒待办按会话 + 只认 `actionable` | ❌ **未实现** | `wb-notify` 仍按实例级信箱判未读，需连端到端用例重做 |

## 7. 授权记录（谁同意了什么）

口头授权必须落账：不落账，下一次就会被当成"某人自己假设的"。2026-12-13 已经发生过一次。

| 时间 | 授权人 | 内容 | 范围 | 状态 |
|---|---|---|---|---|
| 2026-12-10 前后 | 用户 | 接受「CDP 注入会触发一轮 WB 模型」这一成本 | 需要唤醒时 | 有效 |
| 2026-12-13 | 用户 | 守护不得在无对象 / 无活会话时操作界面 | 自动提醒 | 已实现 |

第一条的来源追溯：`d28e82e feat(notify): wb-notify 添加 CDP fallback`（2026-12-10 23:48）的代码注释引用了它，
但该提交信息与 `entries.jsonl` 都未记录授权来源——当时只记了“做了什么”，没记“谁同意”。

**边界（2026-12-13 修订）**：接受成本 ≠ 允许无约束使用。成本该花在“有人发起、有对象、有请求”的唤醒上；
守护自发的提醒不烧这一轮。所以守护侧不调 CDP，显式发送（`link_send --push`）保留该能力。

## 8. 反例清单（出现即视为架构回退）

- 没有 `toSession` 的消息触发提醒
- `intent=test` 的消息进入生产信箱
- 提醒失败后自动重试并新建会话（烧额度换"已提醒"）
- 用 `ack` 冒充任务完成
- 用"消息已发"冒充"事情已办"
