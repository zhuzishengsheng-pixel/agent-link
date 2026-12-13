# Local Assistant（WorkBuddy Open API）接入

官方文档：https://open.workbuddy.cn/en/docs/openapi （中文：https://open.workbuddy.cn/zh/docs/openapi）

这条通道走 WorkBuddy 开放平台的 OAuth 2.1 授权。适配器只用三个官方接口：

| 函数 | 请求 | 用途 |
|---|---|---|
| `localAssistantStatus(opts)` | `GET /openapi/v2/localassistant` | 确认 token 可用、助手可达 |
| `localAssistantSend(text, opts)` | `POST /openapi/v2/localassistant/message`，body `{content, msg_type:'text'}` | 发一条文本 |
| `localAssistantHistory(opts)` | `GET /openapi/v2/localassistant/message[?message_id=...]` | 读消息，`message_id` 做增量游标 |

授权脚本：`examples/workbuddy/oauth-login.mjs`（OAuth 2.1 authorization code + PKCE，token 只在进程内存持有）。

## 1. 申请应用与授权

1. 登录 https://open.workbuddy.cn/ ，注册开发者账号，创建一个 **Hardware Access（硬件接入）** 应用（Buddy 应用同样可用）。
2. 在应用里配置 **OAuth 回调地址（OAuth callback URL）**，例如 `http://127.0.0.1:8788/callback`；本地登录脚本只监听 `127.0.0.1`，回调主机必须是 `127.0.0.1`，端口必须显式写出。
3. 在应用的 **授权列表** 里加入这两个 scope：
   `user.localassistant.invokable user.localassistant.readable`
4. 取应用的 `client_id` / `client_secret`。`client_secret` 只放当前终端环境变量，不进脚本、不进仓库、不贴聊天。

## 2. OAuth 2.1 端点与参数（2026-11-20 按官方文档核对）

基址默认 `https://www.workbuddy.cn`，可用 `WORKBUDDY_BASE_URL` 覆盖。

| 步骤 | 请求 |
|---|---|
| 授权页 | `GET {base}/openapi/v2/authorize`（用户在浏览器手动打开） |
| 换 token | `POST {base}/openapi/v2/token`，`content-type: application/x-www-form-urlencoded` |
| 刷新 token | 同上端点，`grant_type=refresh_token` |

授权页查询参数（官方列表）：`response_type=code`、`client_id`、`redirect_uri`、`scope`（空格分隔，可省略则用应用完整授权列表）、`state`（建议，回调原样返回）。
本地脚本额外按 OAuth 2.1 发送 PKCE：`code_challenge` + `code_challenge_method=S256`，换 token 时回传 `code_verifier`。**官方公开页的参数表没有列 PKCE 参数**，如果平台拒绝 `code_verifier`，脚本会明确报错，不会静默降级。

回调：平台重定向到 `redirect_uri`，携带 `code` 与 `state`。`code` **一次性、有效期 10 分钟**；`state` 必须逐字节比对，不符即拒绝。

换 token 请求体：`grant_type=authorization_code`、`code`、`redirect_uri`（必须与授权阶段**字节级一致**）、`client_id`、`client_secret`、`code_verifier`。

token 响应字段：`access_token`、`token_type`（`Bearer`）、`expires_in`（秒）、`refresh_token`（**仅 authorization_code 模式返回**）、`scope`（实际授予）、`open_id`。

> 有效期口径：官方中英文页均只给出 `expires_in` 示例值 **3600 秒**，未写 refresh_token 时长；任务单里“access 24h / refresh 60d”在公开页未出现，属单源存疑。脚本不写死时长，以响应 `expires_in` 为准。

## 3. 配置

登录脚本（必填三项，缺一即报 `PENDING_CREDENTIALS`，不猜缺省值）：

```bash
export WORKBUDDY_CLIENT_ID="..."             # 开放平台应用 ID
export WORKBUDDY_CLIENT_SECRET="..."         # 应用密钥；只在当前终端
export WORKBUDDY_REDIRECT_URI="http://127.0.0.1:8788/callback"   # 必须与应用里配置的回调一致
# export WORKBUDDY_BASE_URL="https://www.workbuddy.cn"          # 可选
```

适配器调用（发消息/查历史）只读 `WORKBUDDY_ACCESS_TOKEN` + 可选 `WORKBUDDY_BASE_URL`。适配器不代登录、不写凭据文件；返回值、错误、日志都不回显 token。

## 4. 运行本地登录脚本

在仓库根目录：

```bash
node examples/workbuddy/oauth-login.mjs                # 只做 status 探活
node examples/workbuddy/oauth-login.mjs --send "你好"   # 额外发一条消息
node examples/workbuddy/oauth-login.mjs --history       # 额外读一页历史
```

流程与输出：

1. `[1/4]` 打印授权 URL。**脚本不会自动打开浏览器**，请手动打开并登录授权。同时本地已在 `WORKBUDDY_REDIRECT_URI` 的 127.0.0.1 端口上等待回调（默认 5 分钟超时）。
2. `[2/4]` 收到回调：校验 `state`；`code` 只用于本次换 token，不回显。
3. `[3/4]` 换到 token：只打印 `token_type` / `expires_in` / `scope`，token 本身只在进程内存里，不打印、不落盘。
4. `[4/4]` 调用 `localAssistantStatus`；有 `--send` / `--history` 时继续调用对应适配器，并打印脱敏后的摘要。

**成功判定**：`[4/4] localAssistantStatus` 的 `ok=true`（HTTP 2xx + 合法 JSON）即授权闭环成立。`data.online=false` 表示 token 有效但 PC 端本地助理不在线，不是授权失败。`--send` 成功只代表平台受理（`deliveryState=queued`），不代表对方已处理。

**退出码**：

| 退出码 | 含义 |
|---|---|
| 0 | status（以及可选的 send/history）全部成功 |
| 2 | 缺环境变量（`PENDING_CREDENTIALS`）或 redirect_uri 非法/参数用法错误 |
| 3 | 授权回调阶段失败：state 不符、用户拒绝、回调超时、端口绑定失败 |
| 4 | 换 token 失败：401/403/400、网络或响应格式问题 |
| 5 | token 拿到后 status/send/history 失败（看打印的 code，如 401 `AUTH_REQUIRED`、403 `FORBIDDEN`） |

脚本不做的事：不写 token 文件、不写任何文件、不读浏览器 cookie、不代理、不自动重试换 token（授权码单次有效，重试只会失败）。

> 边界：因为 token 不回显，这个脚本**不能**用来给 `WORKBUDDY_ACCESS_TOKEN` 取值；它是授权闭环与探活工具，token 在脚本进程内用完即弃。集成方若要长期调用适配器，需要在**自己的进程**里完成同样的授权流程并在内存中持有 token（本仓库不提供 token 导出或存储）。

## 5. 适配器调用

```js
import {
  localAssistantStatus, localAssistantSend, localAssistantHistory,
} from '../../adapters/wb-official.mjs';

const st = await localAssistantStatus();
if (!st.ok) throw new Error(`${st.code}: ${st.message}`);

const sent = await localAssistantSend('来自 Agent Link 的消息');
// sent.deliveryState === 'queued'：平台已受理，不是送达

let cursor = null;
const page = await localAssistantHistory({ messageId: cursor });
cursor = page.nextMessageId;
```

命令行快速探活（已有 token 时）：

```bash
node -e "import('./adapters/wb-official.mjs').then(async (m) => console.log(JSON.stringify(await m.localAssistantStatus())))"
```

## 6. 历史增量

- 首次不带 `messageId`，拿 `messages` 与 `nextMessageId`。
- 之后每次带上一页的 `nextMessageId`，只取新消息。
- `nextMessageId` 优先取平台返回的 `next_message_id` / `last_message_id`；平台没给时回落最后一条消息的 `message_id`。

## 7. 失败判定

| 结果 | code | 含义 | 动作 |
|---|---|---|---|
| 未设 token | `NO_TOKEN` | 肯定没发 | 配好凭据 |
| 401 | `AUTH_REQUIRED` | token 无效/过期 | 重新走授权换 token |
| 403 | `FORBIDDEN` | scope 不足 | 补 `user.localassistant.*` 授权 |
| 404 | `NOT_FOUND` | 路径或资源不存在 | 查 base URL / 路径 / message_id |
| 2xx 坏 JSON | `BAD_JSON` | POST=结果未知，GET=可重试 | 先核对，不自动重投 |
| 超时 | `TIMEOUT` | POST=结果未知 | 先核对，不自动重投 |
| 5xx / 其他 4xx | `HTTP_ERROR` | 5xx=未知，4xx=确定未送达 | 按返回体定位 |

**不要**把 2xx 当送达：需要 history 读回或对方回执，才允许在 Agent Link 里记 `confirmed`。

## 8. token 过期与 refresh 的边界

- `access_token` 到期时间以 token 响应的 `expires_in` 为准。适配器遇到 401 返回 `AUTH_REQUIRED`（`deliveryState=not_sent`），此时只能重新授权。
- 平台支持 `grant_type=refresh_token` 刷新（`refresh_token` 只在 authorization_code 模式返回）。但本仓库的登录脚本**不持久化 refresh_token**，进程退出即丢弃；因此跨进程无法 refresh，下一次只能重新授权。
- 需要无人值守刷新，属于“凭据存储”范畴，本批未实现。实现前必须先定存储方案（系统凭据管理器/独立密钥库），且仍然不允许把 token 写进日志、消息、仓库或聊天记录。
- refresh_token 的有效期官方公开页未给出明确数字（单源存疑），不要假定 60 天；失效后同样只能重新授权。

## 9. 安全

- token 只进进程内存或环境变量；不写脚本、不进 URL、不贴聊天、不入消息正文。
- 登录脚本的所有输出统一走脱敏（`access_token` / `refresh_token` / `client_secret` / `code_verifier` 一律不出现）；错误信息只带 HTTP 状态与平台错误码。
- 回调只绑 `127.0.0.1`；`state` + PKCE(S256) 双重校验；不自动打开浏览器。
- 适配器不调用 `/login`、不写任何凭据文件；日志/回报只写“存在与否”，不写值。

## 10. 实机状态

2026-11-20：本机未提供 `WORKBUDDY_CLIENT_ID` / `WORKBUDDY_CLIENT_SECRET` / `WORKBUDDY_REDIRECT_URI`，也未提供 `WORKBUDDY_ACCESS_TOKEN`，live 验证标 **PENDING_CREDENTIALS**。mock 测试全过不代表真实通道已验证；拿到凭据后按第 4 节运行脚本，`[4/4]` 成功即升级为实测。