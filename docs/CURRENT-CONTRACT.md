# 当前契约（机器可核验）

> 这一页不靠人记。所有数字由 `node tools/current-contract.mjs` 从源码现读，测试 `test/current-contract.test.mjs` 守漂移。
> 改代码后先跑这两条命令，再改本页；本页只登记**结论**，不复制架构细节。

```bash
node tools/current-contract.mjs            # 缩进 JSON
node tools/current-contract.mjs --raw      # 单行 JSON
node --test test/current-contract.test.mjs
```

## 契约字段

| 字段 | 当前值 | 来源（现读，不抄） |
|------|--------|--------------------|
| `agentLinkVersion` | 0.1.10 | `package.json` 的 `version` |
| `mcpToolCount` | 41 | 真实 `import { TOOLS } from protocol/mcp-core.mjs` 后取 `.length` |
| `mcpHttpDefaultPort` | 8791 | `protocol/mcp-http.mjs` 的 `AGENT_LINK_MCP_PORT \|\| 8791` |
| `mcpHttpEndpoint` | `/mcp/` | `protocol/mcp-http.mjs` 的 `ENDPOINT` |
| `mcpProtocol` | 2024-11-05 | `protocol/mcp-core.mjs` 的 `PROTOCOL` |
| `mailboxProductionWriter` | `js` | `delivery/mailbox.mjs` 导出 `deliver()`，持 `run/locks/mailbox-<base>.lock` |
| `rustMailboxWriteState` | `experimental-opt-in` | `native/agent-link-core` 有 `mailbox send` 子命令，但生产 JS 路径未调用 |

工具数**不要**在文档里写死：以工具输出为准，`41` 只是本页生成时的快照。判定方式写在 `tools/current-contract.mjs`，改工具面后本页由生成值刷新。

## 端口口径（容易混，明确拆开）

- `mcp-http.mjs` **模块默认**：`127.0.0.1:8791`，端点 `/mcp/`，只绑回环；跨机经 SSH 隧道落到本机回环，不裸暴露。
- `service.mjs` 的 `hubPort()` 兜底：`18891`（env `AGENT_LINK_MCP_PORT` → `deploy.json.hubPort` → 18891），启动 hub 时通过 env 覆盖模块默认。
- 两个数不是同一个东西：`8791` 是单跑 `mcp-http.mjs` 的默认值，`18891` 是受管服务在本机部署记录下的实际监听口。写文档时必须指明是哪一层。

## 生产写者

- 信箱写入：`delivery/mailbox.mjs`（JS）是唯一生产写者，锁在 `~/.agent-link/run/locks/mailbox-<base>.lock`，seq / msgId 幂等 / 尾部换行修补都在这里。
- Rust 核心里已有 `mailbox send`，但**没有接进** `link.mjs` / `core` / `delivery` / `protocol` 的生产路径，只能手工直接跑二进制。状态记为 `experimental-opt-in`；一旦生产 JS 开始调用它，契约值会变成 `wired`，本页与测试要同步更新。

## 配置漂移提醒

- `config/harnesses/workbuddy.json` 声明 cdp 固定 `9223`，而 `adapters/wb-cdp.mjs` 的探测候选是 `[9222, 9223]`：**9222 是 WorkBuddy 产品自身默认口，优先探；9223 是 Agent Link 固化启动口，兜底**。9222 能连上是正常情况，不是配置错误。写文档禁止把 9222 描述成错的。
- 工具面历史数字（34 / 36 / 38 / 39）只作历史记录，不作当前口径。

## CLI send --wait（不是 MCP 工具）

2026-12-12 已完成真实双实例验收，不是模拟：

- 发信：`node link.mjs send ... --wait` 先落对方 `to + toSession` 的信箱，默认再走一次 best-effort 定向提醒；提醒只让对方读信箱，不重复注入原文。
- 回信：只接受 `from === --to` 且 `seq > 发送前基线` 的新消息；无关来信不会提前结束等待。
- 状态：回信 exit 0；超时 `WAIT_TIMEOUT` + exit 1，且明确 `sent:true`（信已落盘、只是没等到回信）。默认不推进 observed、不自动 ack。
- 实测：`workbuddy/3f13dcc6` → `win-main/3bf3241a`，15.4 秒收到 `send-wait roundtrip OK`；`wake.via=qoder-bridge`。
- 双层会话参数：`--to-session/--session` 是对方收信会话；`--reply-session/--reply-name` 是自己的回信身份，不能混用。

## 不在这份契约里的东西

native 核心里新的读/写路径仍可并行开发，但只有真实往返、测试和二进制重建都落盘后才写成已验收。
