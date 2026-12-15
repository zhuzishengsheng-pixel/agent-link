# agent-link 协作纪律

本仓库的工作由多个实例（workbuddy / win-sec / win-main / linux）协作完成。
宿主能力不同：Qoder 有 bridge，可做定向提醒/唤醒；WorkBuddy 没有通用跨会话唤醒，
只能靠本会话自己起的后台任务完成回注。无论哪一端，共同事实源都是 mailbox，
不能把“提醒成功”当成“消息已读”或“任务完成”。

先列跨实例一致的通用纪律（2026-12-13 向 win-main 逐条核对，原文照录），再列本仓库的硬性要求。

## 通用纪律（11 条）

1. 开工前先认清运行环境、可用工具，以及可调动的 skills、MCP 与插件。
2. 过程文件必须有序归类并记录来源与用途，收尾时清理临时物并集中保存有价值部分。
3. 管理会话以建立、监控和收束子会话/子智能体为重心，不在自身内部做长程执行。
4. 结论必须经两个以上独立信息源交叉核对；单源须有极强证明力，否则标明存疑，绝不把“没查到”写成“不存在”。
5. 测量不许让用户动手；除输密码外，优先找主机侧等价测量，做不到就标“本机不可测”。
6. 执行方完成后必须向上级汇报完成判定、证据、未闭合项与风险，并等待确认，不能沉默收尾。
7. 用词先过三条自检：优先现成标准术语、能一句话定义且不依赖自造词、该字只有一种读法；命名权归用户。
8. 无工具返回证据就不得声称“已执行”，只能如实写当前不能执行及原因。
9. 承诺写盘必须在当轮完成并回报新 mtime、字节数或哈希，不能拖到下一轮。
10. 需多次工具调用的语音轮先声明派给谁、跑什么，不在单轮里边说边做。
11. 遇到能力缺口时优先检索并加载合适的 skill、MCP 或插件，而不是徒手绕开或声称做不到。

## 开工：每次会话第一件事

**纪律一：任何工程或工作开始前，先认清当前运行环境、手头可用工具，以及可调动的 skills、MCP 与插件。**
（2026-12-13 跨实例向 win-main 核对过，原话一致。不知道自己在哪台机器、同机还有谁、账本在哪，就不要动代码。）

```
1. 环境自检：机器名 / 本机跑着哪几个实例（进程 + 数据目录）/ 可用工具
   （MCP link_*、CLI、bridge、CDP）/ 账本在哪（TREE_HOME，是否与他机共用）
2. link_inbox({ limit: 20 })                      读未读；有 taskId 就记下
3. link_task_list({ project, status: "running" }) 看自己的活（assignee 是自己）
4. link_self_check({ view: "communications" })    me.registered 必须为 true
5. link_task_add({ project, title, iteration })   给自己开一条任务，记下 taskId
```

第 5 步不是可选项：**没有 taskId 的劳动，等于没发生**。收尾时才有东西可 update。

任一步没过，先说清卡在哪，别开始干活。

## 发信之后：一条命令发信并等回信

WB 不把别人的消息推进会话，但**本会话自己起的后台任务**完成时，harness 会把结果注入回来。
把发信和等待合并成一个后台任务，不要先发完再凭记忆补挂等待：

```
node link.mjs send --to <对方> --to-session <对方会话> --text "..." \
  --wait 600 --reply-name <自己> --reply-session <自己的会话>
```

- 顺序固定：读自己发送前 maxSeq → durable 写对方信箱 → 尽力定向提醒 → 只等
  `from === --to && seq > 基线` 的新消息。
- `--to-session`（旧别名 `--session`）是对方收信会话；`--reply-session` 是自己的回信会话，
  两者不能复用同一个参数。
- 收到回信 exit 0；超时 `WAIT_TIMEOUT` + exit 1，且 `sent:true` 表示信已落盘，只是没等到回信。
- 提醒失败不代表没发信；信仍在信箱。不要为了“叫醒”把原文再注入一遍。
- **回信必须回准会话**：收到带 `toSession` 的信，回信时 `toSession` 就填它，不能只发实例级信箱。
  实例级会把所有会话的信混在一起——win-sec 2026-12-13 就是被陈年消息淹住、90 秒没能回。
- **发完就挂后台等**：`send --wait` 已把发信与等待合并；只等不发用
  `inbox --name <自己> --session <自己会话> --since <游标> --wait <秒>`。
  后台走 `fs.watch`，占位不耗 token，不阻断当前会话；对方回得慢也不丢（durable 落盘）。
  这就是 WorkBuddy 的方式：特事特办，每笔协作自带一个收信任务，不加常驻守护。
- 不带 `--wait` 的 `link send` 仍是原 push 行为，不用于需要回执的协作。

## 收尾：每次交付之后、结束之前

```
1. link_task_update({ task, status: "done", artifact, note })
   —— status 为 done 时系统会自动生成 delivery（含 at/by/artifact/note）
   —— 只归档不标 done，delivery 会一直为空；145 个历史任务就是这么来的
2. link_send 给对方回执，带 taskId，别让人来问
3. link_inbox({ limit: 5 })   再扫一次，干活期间可能又来新信
```

### “完成”的定义（机制，不是自律）

**代码提交 ≠ 任务完成。** 只有走 `link_task_update` 把状态流转到 `done`，这件事才算发生。

判据是可机检的：`readOnlySelfCheck().recording` 比较代码仓 HEAD 与 `entries.jsonl` 行数——
HEAD 前进了、entries 一行没增，`unrecorded=true`，自检直接 `ok=false`。它只报告，不自动补写；
补写必须带可核验证据（commit、文件、测试结果），不许凭回忆填。

## 发布验收（2026-12-14 起，写进规矩——不靠对话记忆）

1. **测试判据**：`npm test`（= `node --test test/*.test.mjs`，别用不带参数的 `node --test`，
   它会把 `dist/`、`fixtures/` 一起扫了）。基线：旧版本 24 红（20 bridge 隔离 + 4 面板控制台）。
   通过 = 红项**全部可归入基线**、无新增红；有新增先修再发。
2. **导出快照**：`node tools/export-public.mjs --to <目录> [--force]`，`blockers` 必须为 0；
   快照内 `git init` + 首提交，记下 HEAD。
3. **推送后必须核对远端**：`node tools/verify-publish.mjs --snapshot <目录>`。
   `match:true` 才算发布完成——对方回「收到」不算。
4. **不拿「等回执」当完成**：发完推送任务就结束回合、等对方回执，对方读了没推照样漏。
5. **版本号一条线（2026-12-15 用户令）**：整体发布版本唯一来源是 `package.json` 的 `version`；
   线下 tag、GitHub tag、快照目录名、`docs/CURRENT-CONTRACT.md` 的 `agentLinkVersion` 全跟它。
   tag = `v<version>`（0.5.2 → `v0.5.2`）。**禁止线上一个号、线下另一个号**（曾出现：线下 tag 到 v0.5.1、线上 v0.1.10）。
   组件内部可有自己的版本序列，但只作组件内部参考，不得另立整体发布号。
   要么当场用 verify 脚本确认 match，要么把「等 verify 通过」写成显式待办。

## 不许做的事

- **不手工 mv/rm 归档**：任何"把东西移走"的动作只走 `node tools/archive-move.mjs --from <目录> --to <目录> --reason "<原因>"`。
  它先往 `~/.agent-link/archive/index.jsonl` 追加 pending，再 rename，成功记 moved、失败记 failed。
  手工 mv 会让下一个人（或 agent）只知道"东西没了"，查不到去哪。
- **不用新建会话传递信息**：新会话 = 失忆 + 默认贵模型（曾用 K3.1 Pro）。
- **不做定时轮询**：实测 24 秒一轮 ≈ 1150 次进程创建/天，会拖垮机器。等回信只用
  `send --wait`（内部 fs.watch），不在外层加 cron/心跳。
- **不标假的 done**：没做完就标 `blocked` 或留 `running`，`note` 里写清卡点。

## 相关

- 完整说明见 skill `agent-link-sync`。
- 结构性依据见 `handover/session-bus-spec.md`（2026-10-20）：不搬权威、搬事实源。
