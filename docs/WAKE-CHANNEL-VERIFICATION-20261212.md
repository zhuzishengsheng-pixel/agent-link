# 唤醒 / 投递通道验证记录（2026-12-12）

目标：让 agent-link 能把消息送到**指定会话**并让它处理，不占用用户界面、不新建 K3.1 Pro 会话。
结论：**WB 现有能力内做不到「跨会话唤醒」。能做的只有两条——发信（可靠）+ 提醒（能定向）。**

---

## 一、已验证的五条通道

| 通道 | 结论 | 证据 |
|---|---|---|
| GUI 注入（CDP） | 能发，但会切会话、占输入框 | 两条测试消息实际落进「网页计算器」；`el.click()` / CDP 真实鼠标均不触发切换，只有派发 `PointerEvent('pointerdown')` 能切（主区内容变化），但目标被分组折叠时不在 DOM |
| wbipc 本地桥 | 协议可用，4 个能力里没有会话投递 | 握手成功，pipes=`wb.entitlement(7), wb.request(1), wb.slidep-telemetry(1), wb.wecom-a2a(1)`；方法分别为 subscription.check / http.fetch / command.finished / authorize |
| wbipc http.fetch | 同域代理，打不到模型也打不到会话 | 绝对 URL → `E_BAD_REQUEST: path must be relative and start with /`；`/plan/v3/models`、`/v2/models` → 404；`/console/as/conversations/` → 200（只能管元数据） |
| 后端 API | 只能管会话，不能发消息 | `/console/as/conversations/` 200；子路径只有 archive / delete / session；无 messages / send / turn / run |
| CLI（codebuddy-lite-wb） | 能无头执行，但独立身份 | `-p --model glm-5.0` 可用；`-r d01d63ed...` → `No conversation found`（两套会话体系不互通）；无 `-r` 时 `Authentication required` |
| 第二 WB 实例 | 不可行 | `--user-data-dir` / `--remote-debugging-port` 均返回 `bad option`，进程数不变 |
| automation | 本地调度，每次新开 thread | `automations.model_id` 可指定模型；`automation_runs.thread_id` 带时间戳；`automation_delivery_outbox.channel` 默认 `wechatmp`（对外推送，非回投会话） |

## 二、深链（task-notification）实测

构造方式（源码：`buildTaskNotificationDeepLink`）：

```
workbuddy://task-notification?sessionId=<目标>&automationId=<id>&notificationType=<artifact|chat>&q.<k>=<v>
```

实测（`sessionId=d01d63ed…`）：

```
进程数      16 → 16（复用现有实例）
目标会话    status = completed，updated_at 未变
automation_runs  5 → 5（带 automationId 也不触发）
delivery_outbox  0 → 0
```

**能力边界**：能定向、能带 `q.*` 参数、能弹通知；**不能注入正文、不能唤醒会话、不能触发自动化**。
它是 UI 通知通道，不接 harness 事件流。

## 三、harness 层为什么关着

`task-notification` 是 harness 往会话注入消息的真实通道（本次会话确实收到过后台任务完成通知）。
但触发条件是「**该任务由这个会话自己启动**」，任务归属不跨会话。

DSH 官方有更低层的入口 `ctx.agents.resume({ resumeSessionId })`（社区插件 `TiFu799/dsh-wake-up` 即靠它实现唤醒），
WB 跑在 `@genie/agent-harness` 上但未暴露该入口。**这是产品边界，不是实现难度。**

## 四、结构性结论（与 2026-10-20 方案一致）

`handover/session-bus-spec.md` 早已写明：

- 「我当中间人转发」拓扑上不成立（委派进来的 turn 必须直接执行，链条断在第二跳）
- 不搬权威，搬事实源；触发靠「接话时先扫」，不靠叫醒
- cron 心跳默认不启用（实测 24 秒一轮 ≈ 1150 次进程创建/天，会拖垮机器）

**所以本项目的唤醒策略固定为**：发信入 mailbox（可靠）+ 深链提醒（可定向）+ 各端开工先扫未读。

## 五、Rust 内核进展（P1）

```
工具链   rustup + stable-x86_64-pc-windows-gnu 已装（cargo/rustc 在 D:\AgentCache\cargo\bin）
代码     native/agent-link-core/{Cargo.toml, src/main.rs}，走 usage collect
阻塞     rusqlite bundled 需要 C 编译器；系统无 MSVC、无 gcc；
         rustup 的 gnu target 只带 rust-lld，不带 gcc；
         系统 SQLite 也不行（libsqlite3-sys 0.30 无 winsqlite3 feature）；
         w64devkit 下载被拦（GitHub 直连与三个镜像均返回 9 字节）
下一步   装 MinGW（gcc.exe）后即可编译；或改用「python 导出 JSON + Rust 读 JSON」绕开 SQLite
```
