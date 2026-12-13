# agent-link 架构细节

## 部署拓扑（三层）

1. **本机 hub**（`mcp-http.mjs`）监听 `127.0.0.1:<port>/mcp/`（Streamable HTTP），并可用 `mcp-server.mjs` 走 stdio。不同 harness 的 Agent 接同一个 hub，靠 MCP 工具自注册/收发。
2. **面板**（`panel/server.mjs`）监听 `PANEL_PORT`（默认 8790），只读聚合 registry + mailbox + projects，SSE 推送。人类看 UI，Agent 打 `/api/*`。
3. **session-bridge**（可选，跨实例唤醒用）：独立的 Qoder app-plugin（`local.session-bridge`），装在 Qoder 安装根 `resources/extensions/` 的 `catalog.v1.json` 里，暴露 `/health`、`/inject`、`/notify`。装在 Linux 时经 SSH 正向隧道落到本机端口；Windows 本地口可能与其它软件（如 Workbuddy 占 47903）冲突，隧道要选空闲本地口。

仓库自身是 Windows 正本；Linux `~/agent-link` 是**独立副本**，改了正本不会自动同步。

## 模块逐一

### registry.mjs
- `homeDir()`：`AGENT_LINK_HOME || ~/.agent-link`。**每次现读 env**，测试才能指向临时根。
- `registerAgent({name,kind,displayName,capabilities,reach,session,port})`：读改写 `registry.json`，带 `reportedAt`、`source:'mcp-register'`；用原子写。
- `listPeers()`：返回 `{ok,peers:[{name,kind,displayName,capabilities,reach,session,port,reportedAt,source}],total,path}`。
- `badName(name)`：合法名 = `^[\p{L}\p{N}-]+$`，不含 `..`、不含 `\` `/`。汉字可用。

### mailbox.mjs
- `mailboxDir()`：`<home>/mailbox`。
- `deliver({from,to,text,meta})`：把 `{from,to,text,at,meta}` 追加到 `<to>.jsonl`；返回 `{ok,delivered:true,via:'mailbox',message:{id,...},path}`。`to`/`from` 过 `badName`；`text` 必须非空字符串。**不要求 to 已注册**（信箱语义如此）。
- `inbox({name,since,limit})`：读自己的文件，id=行号（只数成功解析的非空行），返回 `{ok,name,messages,total,unread,nextSince}`。
- `wait({name,since,timeoutMs})`：先查一次，有消息立即返回；否则 `fs.watch` 目录等自己文件变化，`timeoutMs` 是长轮询天花板不是间隔。

### mcp-core.mjs
- `createSession({configSnippet})`：按会话身份建上下文（每会话独立）。
- `handleRpc(session,msg)`：处理 JSON-RPC（initialize/tools/list/tools/call/notifications）。工具：见 SKILL 的 14 个 `link_*`。
- `link_send` 写对方信箱；`link_inbox/link_wait` 读自己；`link_register` 写 registry；`link_task_update` 会把注册身份当 `updatedBy` 透传，让 Agent 改动可追责。

### mcp-http.mjs
- Streamable HTTP：`POST /mcp/`，initialize 后每个请求带 `mcp-session-id` 头；响应可能 `event: message\ndata:` SSE；通知返回 202 无 body。`GET /health` 给 `{ok,name,version,transport,sessions}`。

### projects.mjs
- 项目文件 `<home>/projects/<id>.json`，id 由 `slugify(name)`（保留汉字）。
- `addTask`：播种 `createdAt/updatedAt/updatedBy` 与一条 `history:{who,when,what:'创建任务'}`。
- `updateTask({project,taskId,status,artifact,updatedBy})`：改状态/产物，`updatedAt` 刷新，`history` 追加 `{who,when,what}`（如 `状态 pending→running`、`产物 无→/path`）。`taskId` 必须是整数（布尔/非整数拒绝，防裸 `--id` 被当 true→1）。
- `taskProvenance({project,taskId})`：返回 `{ok,generatedAt,project:{id,name,createdAt,gitPath,gitStatus,path},task:{...,history},artifactEvidence,pointers}`。`artifactEvidence` 对存在的产物分块算真实 `bytes/sha256/mtime`，不存在/读不动/非文件分别给 `missing:true` + `reason`（`not-found`/`not-a-file`/`unreadable`/`no-artifact`），**绝不谎报存在**。
- `gitStatus(project,{exec,timeoutMs})`（只读）：路径/`.git` 先做同步检查（`no-git-path`/`path-not-found`/`not-a-directory`/`not-a-git-repo`），再 `spawn('git', …, {windowsHide:true})` 并发跑 `rev-parse --abbrev-ref HEAD` + `log -1 --format=%h %s` + `--format=%ci`，单次超时 3s（超时 kill）。空仓库靠 `rev-parse --git-dir` 认成可用（`empty:true`），分离 HEAD 给 `detached:true`；spawn ENOENT/超时/命令失败全部 `{available:false,reason}`，**绝不抛**。
- `listProjects()`/`getProject(id)`/`taskProvenance()` 都是 async，结果里并入 `gitStatus`（`getProject(id,{withGit:false})` 跳过探测，供面板索引复用列表结果，避免重复 spawn）。

### panel/server.mjs
- `getPeers()`：`listPeers()` 加 `online=Boolean(reportedAt)`（只表示"已自报注册"，不是真心跳，别谎报存活）。
- `readMailboxAll()`：读 `mailbox/*.jsonl` 全部条目，id=`<文件>:<行号>`，按 `at` 排序。
- `buildIndex()`（async）：peers + projects（含每任务溯源指针 + `gitStatus`，来自 `listProjects`，不重复 spawn）+ taskTotals + messages(last MSG_CAP) + recentMessages + totals + pointers + updatedAt。
- SSE：`/api/events` 首帧推 index；`ensureWatchers()` watch HOME、mailbox、projects 目录，`scheduleBroadcast()` 用 `process.nextTick` 合并同 tick 事件后广播——**没有定时器**。
- `/api/send`：群聊 `to:"__group__"` 对每个 peer 各 deliver 一条、`@名字` 只投被 @ 的；私聊单目标回 deliver 原始结果；`deliver` 抛错一律兜成结构化 `CONFIG` 失败，**绝不崩面板**。
- `/api/task`：`add|update|create-project`，同样有 CONFIG 兜底。

### panel/public/
- 微信风格暗色三 tab：`对话`（群聊+私聊，气泡按发送者着色）、`任务板`（按项目折叠，任务行可展开"溯源"大白话块）、`索引`（人类总览，点击导航）。
- 全部 `textContent` 渲染；`innerHTML` 出现 0 次；CSP 限制 `default-src 'self'`。
- SSE 连 `EventSource('/api/events')`，收 `index` 事件重渲染。

## 旧线（别再往回接）
- `router.mjs`：`sendWithFallback` 走 native 桥 / ChatNut 房间兜底。面板已不依赖它。
- `mesh.mjs`：写 `state.json`。面板联系人已改读 registry，不再以 state.json 为准。

## 测试
- `node --test test/*.test.mjs`（Node 24：必须用 glob 展开；直接传目录不认）。当前基线 >=109 用例全绿。
- 新功能配隔离测试：`AGENT_LINK_HOME` 指向 temp，起面板用空闲 `PANEL_PORT`，`finally` 必 kill 子进程。