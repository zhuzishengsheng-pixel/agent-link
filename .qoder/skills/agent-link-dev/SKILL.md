---
name: agent-link-dev
description: Develop, fix, extend, test, deploy and operate the agent-link repo — a zero-npm Node.js MCP hub plus a WeChat-style panel where heterogeneous agent harnesses self-register, dock bidirectionally over a file-backed mailbox, and share projects/tasks. Use when writing or reviewing agent-link code, adding or changing MCP tools, changing the panel UI or HTTP API, touching registry.mjs/mailbox.mjs/mcp-core.mjs/projects.mjs/panel, running its tests, or deploying/operating it: install autostart, start/stop/restart/status, systemd units, schtasks logon task, uninstall, SSH port-forward access (incl. the Linux/Qoder session-bridge). Also covers the Windows desktop shell: client.mjs instance picker, tray.ps1 tray, app-instances.json (实例清单), connecting local/remote instances over client-managed SSH forwards, and the no-console launcher. Triggers: agent-link, 智能体联络站, link_send, link_inbox, mailbox 聚合, 溯源树, 动态索引, 面板 8790, 部署, 运维, 自启, 开机自启, systemd, 计划任务, schtasks, 卸载, 远程访问, SSH 隧道, service.mjs, deploy.mjs, 客户端, 实例列表, 实例选择, 托盘, 连接远端, oldzhusheng, client.mjs, tray.ps1.
---

# agent-link 开发手册

## 这是什么

agent-link（内部叫「Agent 的微信」）是一个纯 Node.js、零 npm 的本地服务：通用发现各类 agent-harness 实例，用 MCP（stdio + Streamable HTTP）互联，让每个 Agent 自己注册、自己发现同伴、双向收发；另有一个微信风格面板（默认 8790）给人看，底下是机器可读 API。仓库本身是一个 git 树，本 skill 绑定它。Windows 上还有一层桌面壳：`client.mjs` 实例选择器 + `tray.ps1` 托盘 + `deploy.mjs` 自启（一个目录、无黑窗、开机常驻），远端实例的 SSH 通道由客户端自己接好。

## 不可违反的不变量（动手前先读）

1. **零 npm 依赖**：只用 Node 内置模块。没有 package.json，不要引入第三方包。
2. **事件驱动，绝不轮询**：实时性用 `fs.watch` + SSE。禁止 `setInterval`、禁止定时器巡检、禁止客户端轮询拉取。
3. **面板零 token 只读**：panel 只读文件 + SSE 推送，**绝不调用任何 LLM**。业务数据无副作用（写入只经 `deliver` 或显式 POST）；
   唯一的写盘是审计/审批：`TREE_HOME/audit.jsonl`（append-only）与 `approvals.json`，不写业务树、不碰代码仓。
4. **客户端不常驻轮询**：`client.mjs` 的在线状态只在请求当下探测（页面打开/可见/手点、托盘菜单展开），
   同一实例 1.5s 内复用结果；没有定时器、没有后台巡检、不调 LLM、不烧 token。
5. **单写者**：同一文件同一时间只允许一个会话写；改别人可能同时在改的文件前先确认。
6. **通用优先**：不写死产品名或路径。不同 harness 靠同一套 MCP 协议 + 文件信箱对接，Agent 本身就是适配器——不要为单个产品写专用桥。
7. **两层渲染**：给人看的（UI）要简单直白；给 Agent 看的（API/JSON）要字段齐全、可机读。同一个事实两个口径，别把详细堆到人眼前，也别让 API 只能拿到摘要。

## 架构地图（文件 → 职责）

| 文件 | 职责 |
|---|---|
| `registry.mjs` | 通用注册表 `~/.agent-link/registry.json`，Agent 自报家门。导出 `homeDir/listPeers/registerAgent/badName`。 |
| `mailbox.mjs` | 文件信箱 `~/.agent-link/mailbox/<name>.jsonl`，append-only。导出 `mailboxDir/deliver/inbox/wait`（wait 用 fs.watch）。 |
| `mcp-core.mjs` | MCP 协议核心：工具注册 + `createSession`（按会话身份）+ `handleRpc`。stdio 与 HTTP 共用。 |
| `mcp-http.mjs` | Streamable HTTP 传输口：`/mcp/`（`mcp-session-id` 头、SSE 响应、通知 202）+ `/health`。 |
| `mcp-server.mjs` | stdio 入口，读 JSON-RPC 行，调 `mcp-core`。 |
| `projects.mjs` | 项目/任务层 `~/.agent-link/projects/<id>.json`；含 `addTask/updateTask/listTasks/taskProvenance`（溯源+产物证据）+ `gitStatus`（只读分支/最近提交，3s 超时、失败降级）。**这是"手动项目"的底座，不是「项目」tab 的数据源。** |
| `tree.mjs` | **「项目」tab 的真数据源（活树）**：把唯一事实来源 `registry.md` 基线 + `TREE_HOME/entries.jsonl` 活实录 + 内置 21 条自举合并成 root → 项目 → 轮次 → 任务/产物/技能 一棵树（按 id 折叠），写进 `TREE_HOME`（默认 `$AGENT_LINK_HOME/project-tree`）的 **专用 git 仓库**（`tree.json` + 自动生成的 `README.md` 大纲），每次 build 一个 commit。`loadTree/findNode/subtreeOf/gitLogOf/parseEntries/foldEntries` 给面板与写入口。**绝不提交本代码仓库。** |
| `tree-store.mjs` | **活树的写入口**：`link_task_add/link_task_update/link_project_create/link_iteration_add` 落成 append 一行 `entries.jsonl` → 重建 `tree.json`+`README.md` → 在 TREE_HOME `git commit -m "work: <who> <action> <title>"`。`link_project_list/link_task_list` 也从树读。进程内 Promise 串行 + 跨进程文件锁（单写者）；写失败结构化返回不抛；`link.mjs` 同名子命令复用这一份。 |
| `tree-lock.mjs` | **TREE_HOME 跨进程写锁**：`TREE_HOME/.lock` 用 `fs.openSync(p,'wx')` 独占创建（内容 `{pid,host,at}`），本机死 pid / 超 30s 无心跳的残锁自动接管，重试仍抢不到返回 `TREE_LOCKED`；持锁 10s 心跳、`try/finally` 必释放、只删自己的锁。`tree-store` 的写事务、`tree.mjs build`、审计/审批写共用这一把。 |
| `action-tier.mjs` | **行动分级闸门 + 人工授权 + append-only 哈希链审计**：`TIERS`/`classify(verb,args)`/`gate({verb,args,who,approvalId,exec})`/`gatePayload()`；审批存储 `TREE_HOME/approvals.json`、审计 `TREE_HOME/audit.jsonl`；`verifyAuditChain()` 校验逐行 prevHash+hash。L≥3 无批准绝不执行；分级/审批/审计异常 fail-closed。 |
| `verify.mjs` | **一条命令验收**：单测（`node --test`）+ 本机 hub/panel/client 健康 + 远端（`app-instances.json` 的 default 项）hub `/health` 与 panel `/api/tree`；全绿退出码 0，`--json` 机读。ssh 实例由本机临时 `-L` 转发探测，不要求远端装 curl。 |
| `panel/server.mjs` | 面板服务：联系人=registry peers，聊天=mailbox 聚合，项目=树（`/api/tree`），手动项目=projects；`/api/*` + SSE。 |
| `panel/public/` | 前端 `index.html` / `app.js` / `style.css`。四顶 tab：对话 / 项目（可折叠树）/ 索引 / 授权（L≥3 待批准 + 最近审计，tier 徽标）。 |
| `client.mjs` | 桌面壳/启动器（默认 8780）：`app-instances.json` 实例清单 + 实例真源补登记；本机/远端实例在线探测；**自己维护 SSH 本地转发**（只绑 127.0.0.1，退出/崩溃可认领重连）。`/api/instances`、`/api/connect`、`/api/tunnel`、`/open`。 |
| `client/public/` | 客户端实例列表页（选一个实例→打开它的面板）；零轮询，只在请求/页面可见时探测。 |
| `config/app-instances.example.json` | 实例清单模板（首次启动/安装复制到 `$AGENT_LINK_HOME/app-instances.json`，已存在不覆盖）。 |
| `router.mjs` | **旧线**：native 桥/房间兜底 `sendWithFallback`。面板已不走它，别往面板里引回。 |
| `mesh.mjs` | **旧线**：写 `state.json`。面板已改读 registry，不再依赖 state.json 做联系人。 |
| `link.mjs` | 命令行客户端（供人/脚本用）。 |
| `service.mjs` | 进程生命周期：`start/stop/restart/status` 管 hub+panel（Windows 上再加客户端 client；PID 文件 + 健康探测 + 端口冲突检测 + 同一 home 断言）。导出 `homeDir/pidPath/httpGet/portOwner/autostartStatus/systemctl/stopAll/statusAll` 等给 deploy 复用。 |
| `deploy.mjs` | 自启安装：Linux systemd（system/user 自动选）、Windows 计划任务（schtasks XML，非管理员退 HKCU Run，动作 `wscript start.vbs --tray`）；`uninstall/status/access`。 |
| `start.vbs` / `install.cmd` / `tray.ps1` | Windows 薄封装：无黑窗启动器（只调 `service.mjs start`，`--tray` 再起托盘）、`deploy.mjs` 转发壳、托盘（打开客户端/当前实例面板/状态/退出）。**不含启停或通道逻辑**。 |
| `adapters/`、`wb-gateway/`、`wb-extension/`、`uia/` | WorkBuddy 相关适配，**边界外，别碰**。 |
| `test/` | `node --test` 用例（s1…s13 + panel + projects + client）。 |

数据流：Agent 接 MCP → `link_register` 写 registry.json → `link_send` 写对方 mailbox/<to>.jsonl → 对方 `link_inbox/link_wait` 取走；面板聚合 registry + mailbox + projects 供给人类，SSE 推变更。

## 数据契约（简版，详见 `references/api-contracts.md`）

- **registry.json**：`{instances:{<name>:{kind,displayName,capabilities,reach,session,port,reportedAt,source}}}`。`source:'mcp-register'` 表示 Agent 自注册。
- **mailbox 消息**：`{from,to,text,at,meta}`，一行一条，append-only；`inbox` 的 id=行号，面板聚合 id=`<文件>:<行号>`。
- **项目**：`{id,name,createdAt,gitPath,tasks:[...]}`；`listProjects/getProject` 额外返回只读 `gitStatus`——
  项目可绑 git 目录（面板新建项目时填），面板任务板/索引与 `/api/index`、`/api/provenance` 显示分支与最近提交
  （`{available,branch,detached,empty,commit:{short,subject,time}}`，失败为 `{available:false,reason}`）。
- **任务**：`{id,title,assignee,status(pending|running|blocked|done),artifact,createdBy,createdAt,updatedAt,updatedBy,history:[{who,when,what}]}`。`history` 是 append-only 溯源。
- **树节点**（`tree.json`）：`{id,parentId,type(root|project|iteration|task|artifact|skill),title,status,assignee,createdBy,createdAt,updatedAt,git:{repo,branch,head,commit}|null,artifacts:[{path,bytes?,sha256?,missing?}],links:[{type,to}],provenance:{source,line?,text,at}}`。
  `id` 由"项目 + 轮次 + registry.md 行号"决定（如 `p:管理面板-panel/i:主轮-2026-10-26/t:L17`），重建幂等；项目/轮次的 `status` 是子任务汇总（带 `statusDerived:true`）。

## 项目树（`tree.mjs` + `tree-store.mjs`：Agent 看的就是这棵 git 树，而且是活的）

- 真源：`AGENT_LINK_REGISTRY_MD`，默认 `~/Documents/Qoder/trust-mechanism-20261025/registry.md`（"唯一事实来源"）。
  主任务表每行 + 各日期分节的 `- **加粗**…` 记录各成一条任务；缩进子条目并入父条目的 provenance（不另立任务）；
  规则/拓扑类分节（状态规则、三实例拓扑、当前层级）不生成任务。
- 另加一个项目 `agent-link（Agent 的微信）`：21 条本轮真实自举迭代（平台 6 / 面板 5 / 客户端 3 / 基础设施 3 / 跨实例 3 / 技能 1），
  时间戳是**回填**刻度，`history/provenance` 里明写；能对上本仓库 git 的节点挂 commit。
- **活实录（把树做活）**：`TREE_HOME/entries.jsonl` append-only，一行一条 Agent 工作记录
  `{id,parentId,type(project|iteration|task),title,status,assignee,createdBy,at,artifacts,action(update|add),provenance:{source:'agent',who,text}}`。
  写入口就是 MCP 的 `link_task_add` / `link_task_update` / `link_project_create` / `link_iteration_add`（CLI 为 `link task/project/iteration …`）：
  1) 追加一行（旧行不改）；2) 重建 `tree.json`+`README.md`（三源合并 + 按 id 折叠 + 坏行跳过计数）；3) 在 TREE_HOME `git add -A && git commit -m "work: <who> <action> <title>"`。
  于是：人看面板上的树随工作长出来；Agent 看 `git -C TREE_HOME log --oneline` 就是真实迭代史。
  写失败返回结构化错误（`TREE_WRITE_FAILED`/`TREE_UNAVAILABLE`/`TREE_LOCKED`），条目录入成功而 git 失败则 `rebuilt:false`/`gitError` 如实标——都不拖垮 hub（`mcp-core.mjs` 惰性加载 `tree-store.mjs`）。
  **跨进程单写者**：写事务外层有 `TREE_HOME/.lock`（`tree-lock.mjs`）——两个 hub / 手工 CLI / 两台机器的同一个 TREE_HOME 也不会同时 append；`git add/commit` 撞 `index.lock` 会短退避重试一次。锁与 `*.tmp` 由 TREE_HOME 的 `.gitignore` 排除，不进历史。
- 树仓库：`TREE_HOME = $AGENT_LINK_TREE_HOME`，默认 `$AGENT_LINK_HOME/project-tree`。只有它被 `git add/commit`；
  **代码仓库一律只读**（只 `rev-parse`/`log`）。
- 不编造：字段只从原文/现读文件/真实 git 取；取不到是 `null` 或 `missing:<reason>`；坏行跳过并在 `stats.skipped`/`tree.entries.bad` 计数，绝不崩。

```bash
node tree.mjs build            # 重建 → 写 tree.json + README.md → git add -A && git commit
node tree.mjs build --json     # 机器可读结果（节点数、sha256、commit）
node tree.mjs show             # 只打印缩进大纲，不写盘
node tree.mjs build --no-git   # 无 git 环境
```

Agent 直接读树（只读；`TREE_HOME` 是普通 git 仓库）：

```bash
TREE_HOME=${AGENT_LINK_TREE_HOME:-$HOME/.agent-link/project-tree}
git -C "$TREE_HOME" log --oneline            # 历史即版本树
git -C "$TREE_HOME" ls-tree -r HEAD          # README.md / tree.json
git -C "$TREE_HOME" show HEAD:tree.json      # 结构化整棵树
```

**拓扑与权威（已定）**：权威 hub + 活树在 **Linux**（agents 注册处，systemd system 级）；Windows 那套（hub 18891 / panel 18890 / client 8780）是**客户端视图 + 可选 dev 实例**，只读为主，写入只落本机 TREE_HOME、属非权威开发数据。客户端默认连远端：`app-instances.json` 的 `default` 指向远端实例（`linux`），本机 `local` 条目带 `note` 标注「本机 dev 实例（非权威）」，客户端实例卡片会把 note 原样显示。两边不自动同步活树，避免各自增长分叉。

注意：registry.md 在 Windows 正本上；Linux 放一份**只读副本**（`/home/zhusheng/agent-link/registry.md`，chmod 444），
systemd 单元用 `Environment=AGENT_LINK_REGISTRY_MD=/home/zhusheng/agent-link/registry.md` 指过去——这样 Linux 活树也有全量历史基线，
不是只有内置 21 条。**registry.md 单一真源在 Windows，副本只读**；两台机器各有自己的 `TREE_HOME`（各 append、各提交，互不覆盖），
但**活树的权威那棵在 Linux**，Windows 本地树是 dev-only 视图。所以「同一笔工作」不会自动出现在两侧——要跨机同步就同步 `registry.md` 副本；活树以 Linux 那棵为准，不要把 Windows dev 树当权威往上长。

## MCP 工具（15 个，权威在 `mcp-core.mjs`）

`link_health`、`link_onboard`、`link_register`、`link_list`、`link_peers`、`link_send`、`link_inbox`、`link_wait`、`link_interrupt`、`link_project_create`、`link_iteration_add`、`link_project_list`、`link_task_add`、`link_task_list`、`link_task_update`。

项目/任务 5 件已接到活树（`tree-store.mjs`）：写 `TREE_HOME/entries.jsonl` → 重建 → TREE_HOME git 提交；
`link_project_list` / `link_task_list` 从树读。`link_task_update` 用 `task=<节点id>`；老客户端传整数 `taskId` 按项目内第 n 个任务兼容。
响应里的 `task.id` 就是树节点 id；失败一律 `{ok:false,error:{code,message,next}}`（`TREE_UNAVAILABLE` 只影响这 5 个工具，hub 不挂）。

## 行动分级与人工授权（强制版，`action-tier.mjs`）

**所有动作先分级，再执行；L≥3 没有有效 approvalId 一律不执行。** 不是 warn-only。

| 档 | 含义 | 动作 | 处理 |
|---|---|---|---|
| L0 | 只读 | `link_health/onboard/peers/list/inbox/wait/project_list/task_list`；面板 GET（index/messages/provenance/tree/events/approvals）；`deploy status/access`；`service status`；`verify.mjs` | 放行 + 审计 |
| L1 | 本机写 | `link_register`；`link_task_add/update`；`link_project_create`；`link_iteration_add`；`POST /api/task`（旧接口也纳管）；`tree build` | 放行 + 审计 |
| L2 | 操作/连接 | `link_send`；`POST /api/send`；客户端 `POST /api/connect`、`/api/tunnel`；`service start/stop/restart`；router native send | 放行 + 审计 |
| L3 | 打断 | `link_interrupt` | **必须人工授权** |
| L4 | 装/卸 | `deploy install/uninstall` | **必须人工授权** |
| L5 | 预留 | 当前无暴露动作；未分级动词自动落这一档（fail-closed） | **必须人工授权** |

`service start/stop/restart` 故意放 L2：否则「修面板要先过面板授权」会死锁。真正高危的安装/卸载在 L4。

### Agent 协议（遇 NEEDS_APPROVAL 就这么做）

1. 调 L≥3 → hub 建待批准记录并返回：
   `{"ok":false,"error":{"code":"NEEDS_APPROVAL","approvalId":"apv_…","tier":3,"verb":"link_interrupt","note":"在面板批准后带 approvalId 重试"}}`。
2. **把 approvalId 原样告诉人**，请人到面板「授权」tab 批准（或 `POST /api/approve`）。
3. 人确认批准后，**用完全相同的参数 + `approvalId` 重试同一动作**；成功后该 id 标 `used`，不能再用。
4. 不要自动轮询批准状态、不要伪造 approvalId、不要换参数重试（会 `APPROVAL_MISMATCH`）。
5. 拒绝/过期/重放/参数被改 → `APPROVAL_DENIED / EXPIRED / USED / MISMATCH / UNKNOWN`，动作均未执行。

CLI 的 L4 用法：先跑 `node deploy.mjs install`（会被拦、打印 approvalId）→ 面板批准 → `node deploy.mjs install --approval <id>`。

### 审计（append-only 哈希链）

- 文件：`TREE_HOME/audit.jsonl`（默认 `$AGENT_LINK_HOME/project-tree/audit.jsonl`），只追加。
- 每行：`{seq,prevHash,hash,tier,verb,who,argsHash,decision,approvalId?,at,result?}`；
  `hash = sha256(prevHash + 本行规范串)`，`prevHash` 接上一行 `hash`（首行 64 个 0）。
- `decision ∈ {pending,approved,rejected,allow,executed,error}`；L0–L2 每次动作记 `allow`，L3/L4 走 pending→approved→executed。
- `approvals.json` 在同一个 TREE_HOME 里存待批准/已批准/已用（`approvalId` 状态在 hub，不传 token）。
- 校验：

```bash
TREE_HOME=${AGENT_LINK_TREE_HOME:-$HOME/.agent-link/project-tree}
node -e "import('./action-tier.mjs').then(m=>console.log(JSON.stringify(m.verifyAuditChain({home:process.argv[1]}),null,2)))" "$TREE_HOME"
# 或面板 GET /api/approvals 的 chain 字段（ok/lines/lastSeq/broken）
```

- 与 tree 提交共用 `TREE_HOME/.lock`；审批/审计写失败 → **L≥3 fail-closed**（拒绝、结构化报错），L0–L2 只报告不阻断。
- 树节点内容（tree.json / entries.jsonl）不夹审计；写操作的响应里只挂 `tier` + `auditRef`。
- 边界：L0 只读在 TREE_HOME 尚未建立时不会凭空造目录（保持「GET /api/tree 不写盘」契约），响应标 `AUDIT_NOT_INITIALIZED`；
  第一次 L1/L2/授权动作会把 TREE_HOME 建起来，之后只读也逐条入链。

### 诚实边界（必须知道）

这道闸**防**：误操作、无授权的高危动作、事后留痕。
**不防**：恶意 Agent 直接脚本化调用 `/api/approve`（协作模型，不是安全沙箱；真要隔离得上 harness/独立账号/网络隔离）。
**不覆盖**：raw shell（模型自带的 shell 工具不走 agent-link）。所谓「强制」指 agent-link 暴露的 MCP 工具 / 面板 / CLI 入口全部收口；
凡绕过这些入口直接改文件或调系统命令的，不在本闸门范围内。

内部调用者核查：仓库里没有自动化/内部代码直调 L≥3；`link.mjs` CLI 的 `interrupt`、`send` 与写树命令都走同一个 `gate()`。
`router.mjs` 的 native send 是 `link_send` 的实现细节，随父动作按 L2 审计一次，不重复记。

## 面板 HTTP API

- `GET /api/index` — 整个面板的单一聚合入口（peers/projects/tasks/recentMessages/totals/tree/pointers；`projects[].gitStatus` 带分支与最近提交；`tree.version` = tree.json 的 `size:mtime`，变了前端才重取树）。
- `GET /api/tree` — 整棵树 JSON（`nodes` 扁平数组 + `roots` + `counts` + `registry.stats` + `repo.git`）。
- `GET /api/tree?node=<id>` — 该节点的子树（`node` + 全部后代）；未知 id 返回 `404 {error:{code:"NO_NODE"}}`。
- `GET /api/tree/git?node=<id>[&limit=20]` — 该节点绑定 repo 的 `branch/head/git log --oneline`（只读）；节点无 git 时 `ok:false,error.code=NO_GIT`。
- `GET /api/messages?limit=&peer=` — mailbox 聚合聊天。
- `GET /api/provenance?project=&task=` — 任务结构化溯源 + 产物文件证据（存在给 real bytes/sha256/mtime，缺失标 `missing:true`，绝不谎报）+ `project.gitStatus`。
- `GET /api/events` — SSE（首帧 `event:index`，之后文件改动推新索引）。
- `POST /api/send` — `{to,text,meta}`；`to:"__group__"` 群发（`@名字` 只投被 @ 的）。走 `mailbox.deliver({from:'panel',...})`。
- `POST /api/task` — `{action:"add|update|create-project",...}`（**legacy**：只写平铺 `~/.agent-link/projects`，不进活树；Agent 请走 MCP `link_task_*`）。
- `GET /api/approvals` — 待批准列表 + 审批存储 + 审计尾 + 哈希链校验（`chain.ok/lines/broken`）。
- `POST /api/approve` — `{approvalId, decision:"approve"|"reject"}`；人侧操作，不套「需要审批」，approved/rejected 会写进哈希链。

## 客户端 HTTP API（`client.mjs`，默认 8780）

- `GET /api/health` — 客户端自身健康（`home/port/current/instanceCount`），`service.mjs` 用 `home` 做同一目录断言。
- `GET /api/instances[?fresh=1]` — 实例列表：`name/label/kind/host/transport(online|offline|unreachable|no-panel)/panelUrl/tunnel/detail`；
  1.5s 内复用探测结果，`fresh=1` 清缓存。
- `GET /api/status` — 给托盘的紧凑状态（`current` + 每实例 `status/tunnel/panelUrl`）。
- `POST /api/connect` — `{name}`：按需建通道/探测，成功返回 `panelUrl` 并把该实例记为当前（写 `client-state.json`）。
- `POST /api/tunnel` — `{name, action:"restart"|"stop"}`：手动重连/断开 SSH 通道。
- `GET /open[?name=…]` — 302 到当前/指定实例的面板；失败 302 回 `/?notice=…`。

实例来源：`$AGENT_LINK_HOME/app-instances.json`（权威）；真源（`instances.json` / `registries/*.json` / `AGENT_LINK_HOME/registry.json`）
只补登记信息，真源里的端口是 session-bridge 口，只做 TCP 轻探测并标「桥口在线/离线」。

## 约定与安全

- 写盘用**原子写**：写 `*.tmp` 再 `rename`（registry/projects 已如此，新增写盘照做）。
- 名字进文件名/键前用 `badName`/`badId` 校验：只允许字母/数字/汉字/连字符，挡 `..` 与路径分隔符。
- 前端渲染用户/Agent 文本一律 `textContent`/`createTextNode`，**禁止 innerHTML/eval**（面板 CSP 也会挡）。
- 静态服务挡 `..` 与 `\`；API 带 CSP 头。
- 凭据/密钥**只在本进程内用，绝不打印、绝不落盘**；不读别人的 ticket/凭据文件。
- 加功能先问口径与边界：最小改动，不过度设计；改自己正在跑的脚本用整块替换、改完 `node --check`。

## 常用命令

```bash
# 改完一条命令验收（单测 + 本机 hub/panel/client + 远端 Linux hub/panel；全绿退出码 0）
node verify.mjs
node verify.mjs --json

# 全量测试（Node 24 需用 glob，目录参数不认）
node --test test/*.test.mjs

# 语法快查
node --check <file>.mjs

# 起面板（隔离临时根，别污染真实 ~/.agent-link）
AGENT_LINK_HOME=<temp-home> PANEL_PORT=<port> node panel/server.mjs

# 起 hub（Streamable HTTP，默认绑 127.0.0.1:8791，端点是 /mcp/）
AGENT_LINK_MCP_PORT=8791 node mcp-http.mjs

# 或起 stdio 传输（给只支持 stdio 的 harness）
node mcp-server.mjs

# 进程生命周期（PID 文件 + 健康探测，幂等；systemd 已装时自动走 systemctl）
node service.mjs start|stop|restart|status [--json]

# 客户端（实例选择器；service start 在 Windows 上会顺带起它）
CLIENT_PORT=8780 node client.mjs

# 自启安装 / 卸载 / 状态 / 远程访问命令
node deploy.mjs install|uninstall|status
node deploy.mjs install --hub-port 18891 --panel-port 18890 --client-port 8780   # 端口被占时换口，别杀进程
node deploy.mjs access --ssh user@host
```

部署到 Linux/Qoder：把仓库复制到 `~/agent-link` 起 hub/panel（detached），session-bridge 是装在 `/opt/Qoder` 的 app-plugin（`reverse-20261101/install.mjs --apply`），装完需重启 Qoder。运行中的 Linux 副本是**独立部署**，改 Windows 正本后要另做同步，别假设自动生效。启停/自启一律走 `service.mjs` / `deploy.mjs`，别手搓（见下节）。

## 运维 / 部署（详版 `references/ops.md`）

一句话：**启停用 `service.mjs`，自启用 `deploy.mjs`，跨机用 SSH 隧道**。全部零 npm，只用 node 内置 + OS 原生（systemd / schtasks / ssh）。

```bash
node service.mjs start|stop|restart|status [--json]      # hub + panel（+ Windows 客户端）一起管（幂等）
node deploy.mjs install|uninstall|status [--json]        # 自启：Linux systemd / Windows 计划任务 + 托盘
node deploy.mjs install --hub-port 8891 --panel-port 8890 --client-port 8780
node deploy.mjs access --ssh user@host                   # 打印 ssh -N -L 8790:127.0.0.1:8790 -L 8791:127.0.0.1:8791 user@host
```

- env（默认值）：`AGENT_LINK_HOME=~/.agent-link`、`AGENT_LINK_MCP_HOST=127.0.0.1`、`AGENT_LINK_MCP_PORT=8791`、`PANEL_PORT=8790`、`CLIENT_PORT=8780`；
  端口优先级 **env > `$AGENT_LINK_HOME/deploy.json` > 内置默认**（Windows 计划任务靠 deploy.json 继承自定义端口）。
- 运行时文件：`$AGENT_LINK_HOME/run/{hub,panel,client}.pid`（JSON：pid/port/home/script/execPath）、
  `$AGENT_LINK_HOME/log/{hub,panel,client}.log`、`$AGENT_LINK_HOME/log/tunnel-<实例>.log`、
  安装记录 `$AGENT_LINK_HOME/deploy.json`、实例清单 `app-instances.json`、选择/通道台账 `client-state.json`。
- 起完必做健康验收（hub `GET /health`、panel `GET /api/index`、client `GET /api/health`，最多 12s）；
  **无常驻定时器、无巡检**，探测只在 start/status 当下一次。
- 客户端：实例清单 `app-instances.json`（权威，人可编辑；首次按 `config/app-instances.example.json` 生成、已存在不覆盖）；
  真源只补登记（session-bridge 口只做 TCP 轻探测）；远端实例的 SSH 转发由 `client.mjs` 自己起/维护
  （只绑 127.0.0.1，断开退避重连，点「重连」强制），入口 `http://127.0.0.1:8780/`。
- 端口被占就报 `PORT-CONFLICT … pid/ cmd` 并退出非零；占用者是同 home 的同类服务则认领，是别的 home 的面板则明确报"home 不一致"。
  hub 与 panel 必须共用一个 `AGENT_LINK_HOME`（`homeMismatch` 会置真、退出码 1）。
- Linux：能 `sudo -n` 就装 system 级 `agent-link-{hub,panel}.service`（打印理由），否则 user 级 + `loginctl enable-linger`；
  `Restart=on-failure`，stdout/stderr 追加到 home 的 log；`systemctl is-enabled` 可查。客户端是 Windows 首发件，Linux 默认不装。
- Windows：计划任务 `AgentLink`（XML 建，登录触发，`wscript start.vbs --tray` 无黑窗，托盘单实例）；建不了就退 HKCU Run（打印实际用哪条）；
  `schtasks /Query /TN AgentLink` / `Get-ScheduledTask -TaskName AgentLink` 可查。自定义 home 必须先落成用户持久环境变量，否则 install 报错。
- `uninstall` 幂等、**保留数据目录**；先按命令行核对路径退掉托盘，只停自己拉起/自己单元管的进程，端口上别人手起的报 `未受管` 不动手。
- 远程访问：默认只绑 127.0.0.1，**不改这个默认**；跨机走客户端自己的 SSH 本地转发（或 `deploy.mjs access` 打印的命令），不做公网映射。

## 边界（别碰）

- `adapters/`、`wb-gateway/`、`wb-extension/`、`uia/` 与 WorkBuddy 相关文件/加密凭据：边界外。
- `router.mjs` 里的桥密钥/token 派生逻辑：不打印、不落盘、不改语义。
- 不重新启用任何定时轮询/唤醒器；不新建 chat session。
- 证据/审计类文件只追加不覆盖。

## Resources

- `references/architecture.md` — 更细的模块职责、数据流与关键函数。
- `references/api-contracts.md` — registry/mailbox/project-task/API 的完整字段与示例。
- `references/ops.md` — 运维/部署：service.mjs 行为逐条、systemd 单元与 schtasks 细节、卸载语义、SSH 远程访问、排障对照表；
  §5 是客户端/实例选择/托盘/自启/远端连接（`app-instances.json` 形状、SSH 参数、`/api/instances|connect|tunnel`、托盘菜单）。