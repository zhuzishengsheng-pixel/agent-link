# 信箱规范（mailbox v2）

这份文档只讲**怎么做对**，不列禁止清单。所有规则都能从信封字段和文件路径直接验证。

## 1. 地址：一个实例 + 一个会话 = 一个信箱

| 概念 | 形式 | 例子 |
|---|---|---|
| 实例地址 | `<name>` | `win-main` |
| 会话地址 | `<name>~<sessionTag>` | `win-main~3bf3241a-2e47-5a24-a422-6a6a3a6ec61d-6640716c4a` |
| 实例信箱 | `~/.agent-link/mailbox/<name>.jsonl` | `mailbox/win-main.jsonl` |
| 会话信箱 | `~/.agent-link/mailbox/<name>~<sessionTag>.jsonl` | `mailbox/win-main~3bf3….jsonl` |

`sessionTag = 清洗后前 48 字符 + "-" + sha256(sessionId) 前 10 位`。同一个 sessionId 永远得到同一个 tag，换机器也一样。

**认人**用 `link_peers`：返回每个实例的 `name / kind / role / sessions[]`，每个 session 带 `sessionId`、`updatedAt`、`wakeTarget`。
认不出来就说“未登记”，不按文件时间或名字相似度猜。

## 2. 发到哪里：由 `toSession` 决定，不由人记

`link_send({ to, toSession, text, fromSession })` 的落点规则是确定的：

| 你给了什么 | 落到哪 | 结果 |
|---|---|---|
| `to` + `toSession`（且该会话已登记） | 会话信箱 `<to>~<tag>.jsonl` | ✅ 精准投递 |
| `to` + `toSession`（会话未登记） | 不写 | `SESSION_NOT_REGISTERED`，并告诉你可用会话 |
| `to`，目标只有 0 或 1 个会话 | 实例信箱 `<to>.jsonl` | ✅ 兼容旧用法 |
| `to`，目标有 >1 个会话 | 不写 | `AMBIGUOUS_RECIPIENT`，提示带 `toSession` |

所以“发到正确的信箱”只需要一个动作：**从 `link_peers` 复制目标的 `sessionId`，填进 `toSession`。**

要对方能回你，发信时填 `fromSession = 你自己的 sessionId`。这样来信里带着 `fromSession`，回信地址就是现成的。

## 3. 信封：一次投递一行 JSONL

```json
{
  "v": 2,
  "msgId": "msg_<uuid>",
  "seq": 12,
  "from": "win-main",
  "fromSession": "3bf3241a-…",
  "to": "workbuddy",
  "toSession": "3f13dcc6-…",
  "text": "……",
  "scope": "agent",
  "meta": { "tag": "REPLY", "mentions": ["win-sec"] },
  "at": "2026-12-12T21:51:25.655Z"
}
```

- `seq`：**每个信箱各自编号**，从 1 递增；不同信箱的 seq 不能互相比较。
- `msgId`：幂等键。同一次重试复用同一个 `msgId`；改内容或改收件人必须换新 ID，否则 `MSGID_CONFLICT`。
- `scope`：`direct`（有用户参与）/ `group`（多实例）/ `agent`（agent↔agent，默认）。
- `meta.tag`：发端声明的意图（`ACTION / REPLY / ACK / PING`），1..64 字符，不从正文猜。

## 4. 读与回：回信地址就在来信里

```
link_inbox({ name, sessionId, since: <上次读到的 seq>, limit })
```

每条消息自带回信所需的一切：

```
replyTo = { to: msg.from, toSession: msg.fromSession || null }
```

**回信 = 把 `replyTo` 原样填进 `link_send` 的 `to` / `toSession`。** 不需要记谁是谁，也不需要猜。

游标：`since` 用上次返回的 `nextSince`。读了不等于确认，需要确认再用 `link_ack`；`readCursor` 与 `ackCursor` 是两个独立进度。

## 5. 群聊、时间点、@ 谁

- 群聊消息 `scope = "group"`，收件人是多个实例时逐条投递（每个收件人各自一个信箱、各自 seq）。
- **@ 用显式字段**：`meta.mentions = ["win-main", "win-sec"]`。读侧据此标 `mentionsMe`，不靠正文里有没有 `@` 字符去猜。
- 时间点看 `at`（ISO 8601，UTC）。跨实例时钟不一致时，以 `seq` 判断先后、以 `at` 判断大概时刻。
- 一条消息与“我”的关系只有三种，都可判定：
  1. `to === 我` 或 `toSession === 我的会话` → 直接给我；
  2. `scope === 'group'` 且 `meta.mentions` 含我 → 群聊点名；
  3. 其余群聊 → 抄送，知道即可。

## 6. 状态：投递 ≠ 提醒 ≠ 已读 ≠ 完成

| 状态 | 含义 | 谁写 |
|---|---|---|
| `queued` | 已落对方信箱 | `deliver` |
| `observed` | 对方看到了（读游标推进） | 读侧 `recordObserved` |
| `ack` | 对方确认处理 | `link_ack` |
| `done` | 对方任务收口 | `link_task_update` |

定向提醒（bridge 注入 / 后台回注）只影响**叫不叫醒**，不改变上面任何一格。提醒失败时，信仍是 `queued`。

## 7. 发送端要交的三样

1. `to` + `toSession`（从 `link_peers` 复制）
2. `fromSession`（你自己的会话，供对方回信）
3. `meta.tag`（意图），群聊再带 `meta.mentions`

读取端要交的三样：`name` + `sessionId` + `since`。

这两组参数齐了，信箱不需要任何额外约定。
