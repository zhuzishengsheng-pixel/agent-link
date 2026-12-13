# CodeBuddy CLI（无头模式）接入

官方文档：

- IAM / API Key：https://www.codebuddy.cn/docs/cli/iam
- 无头模式：https://www.codebuddy.cn/docs/cli/headless

适配器函数：`officialCliSend(text, { resume? })`，底层等价于：

```bash
codebuddy -p "<正文>" --output-format json -y [--resume <sessionId>]
```

## 1. 申请与配置

1. 打开 https://copilot.tencent.com/profile/ 获取个人 API Key（IAM 说明见上面的官方文档）。
2. 设置环境变量：

```bash
export CODEBUDDY_API_KEY="..."                 # 必填；只放环境变量
export CODEBUDDY_INTERNET_ENVIRONMENT=internal # 中国版（官方文档 IAM 页）
```

3. 安装官方 CLI 并验证：

```bash
codebuddy --version
```

> 本机已装官方完整 CLI `2.185.0` 到 F:：
> `F:\tools\codebuddy-cli\node_modules\@tencent-ai\codebuddy-code\dist\codebuddy.js`
>
> `F:\Workbuddy\resources\app.asar.unpacked\cli\dist\codebuddy-lite-wb.mjs` 是 **lite bundle，不能登录**，`bin/codebuddy` 指向不存在的 `dist/codebuddy`。不要拿它当本通道的 `bin`。

4. 登录（交互式，一次性；凭据由官方 CLI 自己保管）：

```powershell
$env:CODEBUDDY_INTERNET_ENVIRONMENT="internal"
node "F:\tools\codebuddy-cli\node_modules\@tencent-ai\codebuddy-code\dist\codebuddy.js"
# 进入 TUI 后执行 /login
```

登录后，适配器可用 `allowStoredAuth: true` + 原生 `cliEntry`，不需要把 key 放进环境，也不需要经过 `.cmd` shim。

## 2. 手动验证

```bash
codebuddy -p "回复 OK" --output-format json -y
```

预期输出是一个 JSON 对象，至少含 `session_id` 与 `result`（不同版本可能带 `type` / `subtype` / `is_error`）。继续同一会话：

```bash
codebuddy -p "继续" --output-format json -y --resume <上一次的 session_id>
```

## 3. 适配器调用

```js
import { officialCliSend } from '../../adapters/wb-official.mjs';

const r = await officialCliSend('把今天的构建日志总结成三条', {
  cliEntry: 'F:/tools/codebuddy-cli/node_modules/@tencent-ai/codebuddy-code/dist/codebuddy.js',
  allowStoredAuth: true,
  env: { ...process.env, CODEBUDDY_INTERNET_ENVIRONMENT: 'internal' },
  resume: null,
});
if (r.ok) {
  console.log(r.sessionId, r.reply);   // deliveryState === 'confirmed'
} else {
  console.error(r.code, r.deliveryState, r.message);
  // TIMEOUT / 非零退出 → unknown：先核对，不要自动重投
}
```

- 参数形状固定：`['-p', text, '--output-format', 'json', '-y']`，`resume` 追加 `['--resume', id]`。
- `cliEntry` 走 `node <entry>`，不经过 Windows `.cmd` shim；`allowStoredAuth: true` 表示使用官方 CLI 自己保存的登录态，不需要 `CODEBUDDY_API_KEY`。
- 无登录态且无 key 时返回 `NO_TOKEN`；适配器**不调用** `/login`，也不写凭据文件。

## 4. 退出与失败判定

| 场景 | code | deliveryState | 说明 |
|---|---|---|---|
| 退出 0 + JSON | `OK` | confirmed | 一轮完成；解析 `session_id` / `result` |
| 退出 0 + 非 JSON | `OK` + `warning` | confirmed | 原文当回复 |
| 输出含 `Authentication required` / `Please use /login` | `AUTH_REQUIRED` | not_sent | 由用户自行在终端登录，或换有效 key |
| 起不来（ENOENT / EINVAL / 同步 throw） | `NO_CHANNEL` | not_sent | 装官方 CLI / 改 `bin` |
| 超时被杀 | `TIMEOUT` | unknown | 可能已起轮：先核对，不要自动重投 |
| 退出非 0 | `BLOCKED` | unknown | 保守按结果未知 |
| JSON `is_error: true` | `BLOCKED` | unknown | 提示词进去了但本轮失败 |
| 未设 `CODEBUDDY_API_KEY` | `NO_TOKEN` | not_sent | 配好 key 再试（不会起进程） |

## 5. Windows 注意

- npm 安装的 `codebuddy` 通常是 `.cmd` shim。Node 在无 shell 时不能直接执行 `.cmd`，而带 shell 拼接用户正文会引入命令注入面。
- 本适配器**不做 shell 拼接**：优先传 `cliEntry` 走 `node <entry>`；没有原生入口时才退回 `bin`，起不来返回 `NO_CHANNEL`。
- 每次运行都会消耗 WorkBuddy 额度；`--resume` 不新建会话，但仍是一轮调用。

## 6. 实机状态

2026-11-20 已实测通过：

- 官方完整 CLI `2.185.0` 安装在 F:，用户在终端完成一次 `/login`；适配器不读 key、不写凭据。
- `回复 OK` → `reply=OK`，`session_id=01a1f984-41d0-719f-b6fe-e694c46b9063`，`deliveryState=confirmed`。
- `--resume` 同一 session → `reply=RESUMED`，`session_id` 不变。
- 适配器定向 24/24 通过；实机暴露并修复了“JSON 输出是消息数组、需取最终 result 消息”的解析问题。