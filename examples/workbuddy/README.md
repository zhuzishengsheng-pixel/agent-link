# WorkBuddy 官方接入（reference adapter）

本目录说明 WorkBuddy 两条**官方**通道怎么申请、怎么配置、怎么调用，以及与 Agent Link 的注册/回执怎么对齐。

- 参考适配器：`adapters/wb-official.mjs`
- 定向测试：`test/wb-official.test.mjs`（全部 mock fetch/spawn，不发真实网络、不读真实密钥）
- 运行：`node --test test/wb-official.test.mjs`

## 边界

- 只用 WorkBuddy / CodeBuddy 官方公开的 API 与 CLI：不做反向代理、不抓包、不逆向、不复制凭据文件。
- 凭据只从进程环境读：`WORKBUDDY_ACCESS_TOKEN`（Local Assistant）、`CODEBUDDY_API_KEY`（CLI）。
- 适配器不代跑 `/login`，不把 token/key 写进任何文件、日志、消息或返回值。

## 两条通道

| | Local Assistant（Open API） | CodeBuddy CLI（无头） |
|---|---|---|
| 官方文档 | https://open.workbuddy.cn/en/docs/openapi | https://www.codebuddy.cn/docs/cli/headless |
| 认证 | OAuth 2.1 access token | API Key（IAM） |
| scope / 环境 | `user.localassistant.invokable` `user.localassistant.readable` | 中国版需 `CODEBUDDY_INTERNET_ENVIRONMENT=internal` |
| 能做什么 | status / send / history（`message_id` 增量） | 一次性起一轮（可 `--resume`） |
| 前置 | 开放平台应用 + 用户授权 | 安装官方 CLI + 个人 key |
| 适配函数 | `localAssistantStatus` / `localAssistantSend` / `localAssistantHistory` | `officialCliSend` |
| 手册 | [local-assistant.md](./local-assistant.md) | [cli.md](./cli.md) |

## 成功 / 失败怎么判

**关键口径：平台 2xx 只是“受理”，不是送达。** `confirmed` 只在收到对端 ack / 明确回执后才允许写。

Local Assistant：

| 场景 | code | deliveryState | 能不能重试 |
|---|---|---|---|
| 未设 `WORKBUDDY_ACCESS_TOKEN` | `NO_TOKEN` | not_sent | 配好凭据再试 |
| 401 | `AUTH_REQUIRED` | not_sent | 换新 token 再试 |
| 403 | `FORBIDDEN` | not_sent | 补 scope 再试 |
| 404 | `NOT_FOUND` | not_sent | 核对 base URL / 路径 / message_id |
| 2xx 但正文不是 JSON | `BAD_JSON` | POST=unknown / GET=not_sent | unknown 不自动重投 |
| 超时 | `TIMEOUT` | POST=unknown | 先核对，不自动重投 |
| 5xx | `HTTP_ERROR` | unknown | 先核对 |
| 其他 4xx | `HTTP_ERROR` | not_sent | 按返回体改请求后重试 |
| 2xx（send） | `OK` | **queued** | 已受理；用 history 读回或等对方回执 |

CLI：

| 场景 | code | deliveryState | 说明 |
|---|---|---|---|
| 退出 0 + JSON | `OK` | confirmed | 本机 CLI 完成了一轮；`session_id`/`result` 被解析 |
| 退出 0 + 非 JSON | `OK`（`warning: non_json_output`） | confirmed | 原文当回复 |
| 输出含 `Authentication required` / `/login` | `AUTH_REQUIRED` | not_sent | 由用户自行登录，适配器不代跑 |
| 起不来（ENOENT/EINVAL 等） | `NO_CHANNEL` | not_sent | 装官方 CLI 或改 `bin` |
| 超时被杀 | `TIMEOUT` | unknown | CLI 可能已起轮，先核对 |
| 退出非 0 | `BLOCKED` | unknown | 看输出定位，不自动重投 |
| JSON 里 `is_error: true` | `BLOCKED` | unknown | 提示词进去了但本轮失败 |

## Agent Link 自注册握手（endpoint = instanceId/sessionId）

协议 v0 见 `CC_work/handover/AGENT-LINK-PROTOCOL-V0-20261120.md`。本仓库实现里 **instanceId 就是 `link_register` 的 `name`**，endpoint 写作 `name/sessionId`。

1) 发现：

```jsonc
{ "tool": "link_onboard" }
```

2) 自注册（等价于协议里的 register + capability_set）：

```jsonc
{
  "tool": "link_register",
  "name": "workbuddy",
  "kind": "workbuddy",
  "displayName": "WorkBuddy",
  "sessionId": "wb-20261120-01",
  "sessionEpoch": "1",
  "wakeTarget": "wb-20261120-01",
  "capabilities": ["localassistant", "cli"]
}
```

- `wakeTarget` 只是“被叫醒时用哪个目标”，缺省等于 `sessionId`；**不代表任务或投递完成**。
- 同一 instance 可登记多个会话，逐条累积；新 `sessionId` 不继承旧会话游标。
- 注册成功 ≠ online；要以能否收发为准。

3) 对方投递与读取：

```jsonc
{ "tool": "link_send", "to": "workbuddy", "toSession": "wb-20261120-01", "text": "正文", "msgId": "msg-20261120-001" }
{ "tool": "link_inbox", "sessionId": "wb-20261120-01", "since": 0 }
```

- 多会话实例不带 `toSession` 会返回 `AMBIGUOUS_RECIPIENT`，不会默认投给某个会话。
- 投递重试复用同一个 `msgId`；同 ID 不同语义返回 `MSGID_CONFLICT`。

4) 回执分层：

```jsonc
{ "tool": "link_inbox", "sessionId": "wb-20261120-01", "since": 42, "autoAck": true }
{ "tool": "link_ack", "sessionId": "wb-20261120-01", "upTo": 45 }
```

- `link_inbox` 真读到正文 → 记 **observed**（已读回执）；`link_wait` 等到消息也只算 observed。
- `link_ack`（或 `autoAck` 读回）→ **ack**。ack 表示“我确认收到”，**不等于任务完成**；任务验收用 `link_task_accept`。
- 发送方只有拿到对方 ack 才能记 `confirmed`；**写进信箱 = queued/not_sent，不等于送达**。

## 与现有内部通道的关系

- `gateway` / `cli` / `mailbox` 三条是现有内部通道，行为未动。
- `config/harnesses/workbuddy.json` 里的 `official-localassistant` / `official-cli` 是**声明**（`wiring: declared-only`），本批不参与 `sendWithFallback` 的自动推送；启用自动投递需要在下一单给 router 接 `wb-official` 分支。
- 本适配器当前由调用方直接 import 使用（示例见两份手册），或作为后续接线的参考实现。

## 实机状态

没有用户提供的 `WORKBUDDY_ACCESS_TOKEN` 或 `CODEBUDDY_API_KEY` 时，live 验证一律标 **PENDING_CREDENTIALS**；mock 测试全过不代表真实通道已验证。