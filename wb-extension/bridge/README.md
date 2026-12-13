# Agent Link WB Bridge（原型）

把 agent-link hub（`http://127.0.0.1:18891/mcp/`）收件箱里的消息注入 WorkBuddy 指定会话，并把 WB 回复回传 hub。
新增扩展 id：`agent-link-wb-bridge`，不覆盖既有 `agent-link-bridge` 探针。

## 消息协议

- 向 bridge 的 agent 名（默认 `workbuddy-wb`）发：`[wb:<conversationId>] <指令正文>`
- 也接受 `meta.conversationId`（此时正文可无前缀）
- 回复格式相同：`[wb:<conversationId>] <WB 助手回复文本>`

## 目录

- `extension.json` / `distribution.json`：扩展清单与权限自声明（dev 目录可读磁盘发行文件）
- `shared/core.js`：桥核心（服务与 UI 共用，零依赖）
- `server/index.cjs`：service 入口（`exports.activate(wb)`）
- `ui/index.html`：扩展面板（启动/停止/测试注入/日志）
- `test/selftest.mjs`：假 hub + 假 wb 的隔离自测
- `tools/launch-wb-unsigned.cmd`：带 `WB_ALLOW_UNSIGNED_EXTENSION_SERVICE=1` 启动 WB（仅当 WB 未运行时）

## 自测

```bash
node test/selftest.mjs
```
结果写到 `CC_work/agent-link/evidence/20261114-wb-extension/selftest-result.json`。

## 安装 / 卸载

```bash
node ../../install-wb-bridge.mjs --apply
node ../../install-wb-bridge.mjs --revert
```
装到 `%USERPROFILE%\.workbuddy\extensions-dev\agent-link-wb-bridge`，只动这个目录。

## 运行前提（重要）

- **service 模式**：WorkBuddy 生产构建对 dev 来源的 service 有闸门，必须用
  `WB_ALLOW_UNSIGNED_EXTENSION_SERVICE=1`（且 `NODE_ENV!=='production'`）启动宿主。
  用 `tools/launch-wb-unsigned.cmd`（先退出 WorkBuddy，再由它拉起）。装/改后需重启 WB 才会重新扫描。
- **UI 模式**：dev UI 不受上述闸门限制，但面板打开期间才存活；且 hub 目前不带 CORS 头，
  iframe 直连 `127.0.0.1:18891` 可能被浏览器拦截（未证实，取决于宿主 iframe origin 策略）。
- 权限：`distribution.json` 已申请 `conversations.sendPrompt/get/list/requests/requestEntries`
  与事件 `wb:conversation:timelineEvent`。若宿主拒绝，日志会写 `PERMISSION_DENIED`。
- 状态：`%USERPROFILE%\.agent-link\wb-bridge-state.json`（游标）；配置：同目录 `wb-bridge-config.json`；
  日志：同目录 `log\wb-bridge.log`。