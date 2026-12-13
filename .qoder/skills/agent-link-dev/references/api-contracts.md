# agent-link 数据契约与 API

所有路径基于 `HOME = process.env.AGENT_LINK_HOME || ~/.agent-link`。

## registry.json（`$HOME/registry.json`）

```json
{
  "instances": {
    "linux": {
      "kind": "agent",
      "displayName": "Linux",
      "capabilities": ["coding"],
      "reach": "qoder-session:ed96c5ca-...",
      "session": "ed96c5ca-...",
      "port": null,
      "reportedAt": "2026-11-10T05:00:00.000Z",
      "source": "mcp-register"
    }
  }
}
```

- `name` 键即身份，须过 `badName`（字母/数字/汉字/连字符）。
- `source:'mcp-register'` = Agent 自己报的名。`online` 只是"有 reportedAt"，非心跳。

## mailbox（`$HOME/mailbox/<name>.jsonl`）

每行一条 JSON：

```json
{"from":"panel","to":"linux","text":"你好","at":"2026-11-10T05:01:00.000Z","meta":null}
```

- append-only；投递即写进 `to` 的文件。
- `inbox` 的 `id`：行号（只数成功解析的非空行，从 1 起）；面板聚合的 `id`：`"<文件名>:<行号>"`。

## 项目（`$HOME/projects/<id>.json`）

```json
{
  "id": "demo",
  "name": "演示项目",
  "createdAt": "2026-11-10T04:00:00.000Z",
  "gitPath": "D:\\path\\to\\repo",
  "tasks": [
    {
      "id": 1,
      "title": "实现 X",
      "assignee": "linux",
      "status": "running",
      "artifact": "D:\\out\\result.txt",
      "createdBy": "alpha",
      "createdAt": "2026-11-10T04:05:00.000Z",
      "updatedAt": "2026-11-10T04:20:00.000Z",
      "updatedBy": "beta",
      "history": [
        {"who":"alpha","when":"2026-11-10T04:05:00.000Z","what":"创建任务"},
        {"who":"beta","when":"2026-11-10T04:20:00.000Z","what":"状态 pending→running"}
      ]
    }
  ]
}
```

- `status ∈ {pending, running, blocked, done}`。
- `history` append-only，是溯源的事实来源。
- `gitPath` 是项目绑定的代码目录（面板新建项目时填，可留空）。`listProjects/getProject` 不落盘、只读探测出
  `gitStatus`：可用时 `{available:true,gitPath,branch,detached,empty,commit:{short,subject,time}|null}`，
  不可用时 `{available:false,reason}`，`reason ∈ {no-git-path,path-not-found,not-a-directory,not-a-git-repo,git-not-found,git-timeout,git-error,unreadable}`。

## 项目树（`TREE_HOME` = `$AGENT_LINK_TREE_HOME`，默认 `$AGENT_LINK_HOME/project-tree`）

`tree.mjs build` 生成并提交三个文件：`tree.json`（结构化整棵树）、`README.md`（自动生成的缩进大纲）、
`entries.jsonl`（**活实录**，Agent 每写一笔追加一行）。每次 build 一次 commit，**历史即版本树**；本代码仓库只读，绝不提交。

三源合并：registry.md 基线（有则用）+ `entries.jsonl`（活实录）+ 内置 21 条自举；按 id 折叠（同 id 取最后状态，之前每条进 history）。

```json
{
  "version": 1, "generatedAt": "...", "treeHome": "...",
  "registry": { "path":"...registry.md", "available":true, "bytes":78805, "reason":null,
    "stats": { "lines":183,"tableRows":17,"bullets":111,"plainBullets":85,"nestedMerged":3,"undone":1,"skipped":[] } },
  "repo": { "path":"...agent-link", "git": { "repo":"...","branch":"master","head":"<40 hex>","commit":{"short":"6956904","subject":"...","time":"..."} } },
  "counts": { "total":260,"projects":19,"iterations":43,"tasks":149,"done":143,"artifacts":45,"skills":3,"links":64,"crossArtifactLinks":14,
              "byStatus":{"pending":1,"running":5,"blocked":0,"done":143} },
  "roots": ["root"],
  "nodes": [
    { "id":"root","parentId":null,"type":"root","title":"全部工作（registry.md + agent-link 自举）","status":null,
      "assignee":null,"createdBy":null,"createdAt":null,"updatedAt":null,"git":null,"artifacts":[],"links":[],
      "provenance":{"source":"registry.md","line":1,"text":"...","at":"..."},"children":["p:..."] },
    { "id":"p:agent-link-agent-的微信","parentId":"root","type":"project","title":"agent-link（Agent 的微信）",
      "status":"done","statusDerived":true,
      "git":{"repo":"...","branch":"master","head":"<40 hex>","commit":{"short":"6956904","subject":"...","time":"..."}},
      "artifacts":[],"links":[{"type":"skill","to":"p:agent-link-agent-的微信/s:agent-link-dev"}],
      "counts":{"iterations":7,"tasks":21,"pending":0,"running":0,"blocked":0,"done":21},"children":[".../i:平台"] },
    { "id":".../i:平台","parentId":"...","type":"iteration","title":"平台","status":"done","statusDerived":true,"children":[".../t:1"] },
    { "id":".../t:1","parentId":"...","type":"task","title":"动态网关发现","status":"done","assignee":"win-sec",
      "artifacts":[{ "path":"...mesh.mjs","exists":true,"missing":false,"bytes":6486,"sha256":"...","mtime":"..." }],
      "links":[{"type":"shares-artifact","to":"<另一条引用同文件的任务 id>"}],
      "provenance":{"source":"agent-link 自举回填｜...","line":null,"text":"...","at":"..."},"children":[".../a:0"] },
    { "id":".../a:0","parentId":"...","type":"artifact","title":"mesh.mjs","artifacts":[{ "path":"...","bytes":6486,"sha256":"..." }],
      "links":[{"type":"artifact-of","to":".../t:1"}],"children":[] }
  ]
}
```

- `type ∈ {root, project, iteration, task, artifact, skill}`；`status ∈ {pending, running, blocked, done, null}`。
- 项目/轮次的 `status` 是子任务汇总（`statusDerived:true`），不是原始事实；任务的 `status` 才是原文推导值。
- 产物证据：存在且 ≤4 MiB 给 `bytes+sha256`；过大只给 `bytes` 并标 `skipped:"too-large"`；目录标 `directory:true`；
  找不到是 `{path,exists:false,missing:true,reason:"not-found"|"unresolved-relative"|"url-not-file"|"unreadable"}`。
- `links[].type ∈ {artifact-of, skill-of, skill, binds-repo, shares-artifact}`；`shares-artifact` 只连真存在的同一文件。
- `registry.available=false` 时（registry.md 不在本机）树里只有 agent-link 自举那一支，`reason` 说明原因。

### 活实录 `entries.jsonl`（append-only，Agent 写 → 树自己长）

一行一条 JSON，**只追加、不改写**；同 `id` 的 add/update 在建树时折叠成"最后状态 + 全量事件"：

```json
{"id":"p:agent-link-agent-的微信/i:平台/e:20261111T023020-6d62","parentId":"p:agent-link-agent-的微信/i:平台",
 "type":"task","title":"活树验证","status":"pending","assignee":"win-sec","createdBy":"win-sec",
 "at":"2026-11-10T18:30:20.380Z","artifacts":["D:\\...\\out.txt"],"action":"add",
 "provenance":{"source":"agent","who":"win-sec","text":"link_task_add：活树验证"},
 "project":"agent-link（Agent 的微信）","iteration":"平台"}
```

- `type ∈ {project, iteration, task}`；`action ∈ {add, update}`；`id` 就是树节点 id（`parentId` 指向父节点）。
- `at` ISO 时间；`artifacts` 是路径字符串数组，建树时现读算 `bytes/sha256`（≤4 MiB，超限只报 bytes）。
- 坏行跳过并计入 `tree.entries.bad`（带原始行号），绝不拖垮整棵树。
- `tree.json` 顶层多一块 `entries`：`{path,available,reason,bytes,lines,records,folded,bad,badCount}`；
  `counts` 里多 `liveEntries`（折叠后条数）/`liveApplied`（并进树的条数）。
- 活实录节点带 `live:true`、`entryId`、`history:[{action,at,who,status,artifacts,text,line}]`（面板详情里显示「改动历史」）。

## 面板 API（`http://127.0.0.1:<PANEL_PORT>`）

### GET /api/index
```json
{
  "ok": true, "updatedAt": "...", "home": "...",
  "peers": [{ "name":"linux","displayName":"Linux","capabilities":["coding"],"reach":"...","session":"...","port":null,"reportedAt":"...","source":"mcp-register","online":true }],
  "peerCount": 1,
  "projects": [{ "id":"demo","name":"演示项目","createdAt":"...","gitPath":"...","gitStatus":{"available":true,"branch":"main","detached":false,"empty":false,"commit":{"short":"3f2a1b9","subject":"实现 X","time":"..."}},"taskCount":1,"byStatus":{"pending":0,"running":1,"blocked":0,"done":0},
    "tasks":[{ "id":1,"title":"实现 X","assignee":"linux","status":"running","artifact":"...","createdBy":"alpha","createdAt":"...","updatedAt":"...","updatedBy":"beta","history":[...],"provenance":"/api/provenance?project=demo&task=1" }] }],
  "projectCount": 1, "taskCount": 1,
  "taskTotals": {"pending":0,"running":1,"blocked":0,"done":0},
  "messages": [ /* 最近 MSG_CAP=300 条 */ ],
  "recentMessages": [ /* 最近 15 条 */ ],
  "messageCount": 3,
  "tree": { "available":true,"path":"...project-tree/tree.json","home":"...project-tree","version":"388548:1794333158719","counts":{...},"generatedAt":"..." },
  "pointers": { "index":"/api/index","tree":"/api/tree（?node=<id> 取子树）","treeGit":"/api/tree/git?node=<id>（该节点 repo 的 branch/head/log，只读）","messages":"/api/messages","provenance":"/api/provenance?project=<id>&task=<n>","events":"/api/events" }
}
```
- `tree.available=false` 时带 `reason:"not-built"|"unreadable"` 与 `next`（提示跑 `node tree.mjs build`）。
- `tree.version` 是 `tree.json` 的 `size:mtime`，前端只在它变化时重取树（不轮询）。

### GET /api/tree
整棵树：`{ok:true,version,generatedAt,treeHome,registry,repo,counts,roots,nodes,meta?,warning?}`。
`tree.json` 不存在时**现算一份**（不写盘），`meta.source="built-in-memory"` 且带 `warning`。

### GET /api/tree?node=<id>
```json
{ "ok":true,"nodeId":"p:...","node":{...},"nodes":[ /* 该节点 + 全部后代，按 tree.json 顺序 */ ],
  "counts":{ "...":"同整树计数，但 total 换成子树节点数" },"treeHome":"...","registry":{...},"repo":{...} }
```
未知 id：`404 {ok:false,error:{code:"NO_NODE",message,next}}`。

### GET /api/tree/git?node=<id>&limit=<1..200>
```json
{ "ok":true,"node":{"id":"...","title":"...","type":"project","git":{...}},"repo":"...","branch":"master","head":"<40 hex>",
  "log":["6956904 (HEAD -> master) S9: ...","7be84b9 S8: ..."] }
```
- 节点没绑 git：`200 {ok:false,node:{...},error:{code:"NO_GIT",message,next}}`（registry.md 的记录本机没有对应仓库，不硬编）。
- 目录不是仓库/读不动：`ok:false,error.code="GIT_UNAVAILABLE"` 带 `reason`。
- 只跑 `rev-parse` / `log --oneline`，**不写仓库**。

### GET /api/messages?limit=<1..1000>&peer=<name>
```json
{ "ok": true, "messages": [ { "id":"linux.jsonl:1","file":"linux.jsonl","line":1,"from":"panel","to":"linux","text":"你好","at":"...","meta":null } ], "total": 3 }
```
- 带 `peer` 即过滤 `from==peer || to==peer`。

### GET /api/provenance?project=<id>&task=<n>
```json
{
  "ok": true, "generatedAt": "...",
  "project": { "id":"demo","name":"演示项目","createdAt":"...","gitPath":"...","gitStatus":{"available":true,"branch":"main","detached":false,"empty":false,"commit":{"short":"3f2a1b9","subject":"实现 X","time":"..."}},"path":".../projects/demo.json" },
  "task": { "id":1,"title":"实现 X","assignee":"linux","status":"running","artifact":"...","createdBy":"alpha","createdAt":"...","updatedAt":"...","updatedBy":"beta","history":[...] },
  "artifactEvidence": { "path":"...","exists":true,"missing":false,"bytes":47,"sha256":"ddd1f628...","mtime":"..." },
  "pointers": { "self":"/api/provenance?project=demo&task=1","project":"/api/index","tasks":"/api/index" }
}
```
- 产物缺失时：`artifactEvidence = {path,exists:false,missing:true,reason:"not-found"|"not-a-file"|"unreadable"|"no-artifact"}`。
- 非法 `project`（含 `..`/分隔符）返回 `400` + `{ok:false,error:{code:"BAD_INPUT"}}`。

### GET /api/events（SSE）
- 首帧：`event: index` + 完整 index JSON。
- 之后 `$HOME`、`mailbox/`、`projects/`、`TREE_HOME`（tree.json 重写）任一变动 → 推一帧新 index（`fs.watch` 触发，合并同 tick）。

### POST /api/send
请求：`{"to":"<peer>|__group__","text":"...","meta":null}`
- 私聊（单目标）返回 deliver 原始结果：`{"ok":true,"delivered":true,"via":"mailbox","message":{"id":..,"from":"panel","to":"<peer>","text":"...","at":"...","meta":null},"path":"..."}`
- 群聊 `to:"__group__"`：返回 `{"ok":true,"delivered":true,"via":"mailbox","count":N,"results":[...]}`；`@名字` 只投被 @ 的 peer，无 @ 投全部已注册 peer。
- 非法收件人（如 `../x`）：`200` 且 `{ok:false,error:{code:"BAD_INPUT",...}}`（不 500、不崩）。
- 空正文：`400`。

### POST /api/task
`{"action":"add","project":"demo","title":"...","assignee":"linux","createdBy":"panel"}`
`{"action":"update","project":"demo","taskId":1,"status":"done","artifact":"D:/out/x.txt","updatedBy":"panel"}`
`{"action":"create-project","name":"新项目","gitPath":"D:/repo"}`
- 返回 `projects.*` 的结果对象；异常兜成 `{ok:false,error:{code:"CONFIG",...}}`。
- `create-project` 的 `gitPath` 填错/不存在**不阻断**：仍 `ok:true`，提醒放在 `warnings[]`（git 初始化失败同理）。

## MCP 工具（stdio + HTTP 共用，权威在 mcp-core.mjs）

| 工具 | 作用 |
|---|---|
| `link_health` | hub 健康 |
| `link_onboard` | 返回接入指引/配置片段 |
| `link_register` | 自报家门写 registry |
| `link_list` | 列工具/能力 |
| `link_peers` | 列同伴 |
| `link_send` | `{to,text,meta}` 投对方信箱 |
| `link_inbox` | 读自己信箱（since/limit） |
| `link_wait` | fs.watch 等新消息（长轮询天花板，非轮询） |
| `link_interrupt` | 中断某会话轮次（若 harness 支持）。**L3：需要 approvalId**（先拿 NEEDS_APPROVAL，人工批准后原参数重试） |
| `link_project_create` | 建项目（写活树 entries.jsonl → 重建 → 提交；同名 BLOCKED） |
| `link_iteration_add` | 在项目下建轮次（同上） |
| `link_project_list` | 从树读项目列表（任务数/状态计数/git） |
| `link_task_add` | 加任务并挂到活树（`project`/`title`/`iteration`/`assignee`/`createdBy`/`artifact`/`note`） |
| `link_task_list` | 从树读项目任务（可 `status` 过滤） |
| `link_task_update` | 改状态/追加产物（`task=<节点id>`，`taskId` 整数=项目内第 n 个兼容老客户端），写一条 update 事件 |

`link_task_add` 响应（`link_task_update` 同形，`action:"update"`）：

```json
{ "ok": true, "action": "add",
  "project": { "id": "p:测试项目", "title": "测试项目" },
  "iteration": { "id": "p:测试项目/i:活实录", "title": "活实录" },
  "task": { "id": "p:测试项目/i:活实录/e:20261111T023004-9a38", "parentId": "...", "type": "task",
            "title": "第一件事", "status": "pending", "assignee": "win-sec", "createdBy": "win-sec",
            "createdAt": "...", "updatedAt": "...", "artifact": "D:\\...\\out.txt",
            "artifacts": [{ "path": "...", "exists": true, "bytes": 16, "sha256": "..." }], "live": true,
            "history": [{ "action": "add", "at": "...", "who": "win-sec", "status": "pending", "line": 3 }] },
  "entry": { "id": "...", "line": 3, "path": "…/entries.jsonl", "appended": [ ... ] },
  "rebuilt": true, "treeError": null, "gitError": null,
  "tree": { "treeHome": "...", "generatedAt": "...", "counts": { "...": "..." },
            "entries": { "path": "...", "lines": 3, "folded": 2, "badCount": 0 },
            "treeJson": { "path": "...", "bytes": 12345, "sha256": "..." },
            "commit": { "ok": true, "message": "work: win-sec add 第一件事" },
            "head": "<40 hex>", "log": ["<short> work: win-sec add 第一件事"] } }
```

失败一律结构化 `{ok:false,error:{code,message,next}}`，`code ∈ {BAD_INPUT,NO_PROJECT,NO_TASK,BLOCKED,TREE_WRITE_FAILED,TREE_UNAVAILABLE}`；
条目录入成功但重建/git 失败时仍 `ok:true`，用 `rebuilt:false` / `gitError` 如实标（不回滚已写条目）。

## 行动分级 / 人工授权（`action-tier.mjs`）

所有动作先分级；L≥3（`link_interrupt`、`deploy install/uninstall`、未分级动词）**必须带有效 `approvalId` 才执行**。
L0–L2 放行但全部写审计。档位表见 `ops.md` §8 / `SKILL.md`。

### 待批准记录（`TREE_HOME/approvals.json`）

```json
{
  "version": 1,
  "updatedAt": "2026-11-12T06:00:00.000Z",
  "approvals": {
    "apv_m3k9x_1a2b3c4d5e6f": {
      "approvalId": "apv_m3k9x_1a2b3c4d5e6f",
      "verb": "link_interrupt",
      "tier": 3,
      "argsHash": "<sha256(规范 JSON，剔除 approvalId)>",
      "summary": "instance=linux · session=sess-1",
      "who": "robot",
      "at": "2026-11-12T06:00:00.000Z",
      "exp": "2026-11-12T06:10:00.000Z",
      "status": "pending",
      "note": null,
      "approvedBy": null, "approvedAt": null,
      "rejectedBy": null, "rejectedAt": null,
      "usedAt": null
    }
  }
}
```

- `status ∈ pending|approved|rejected|used|expired`；默认 TTL 10 分钟（`AGENT_LINK_APPROVAL_TTL_MS` 仅供测试/特殊场景）。
- 参数比较用 `argsHash`：`approvalId/approval_id/approval` 三个字段不计入（否则重试必然 mismatched）。
- 一次批准只能执行一次：校验通过后**先标 used 再执行**；执行抛错也不恢复。

### NEEDS_APPROVAL 响应（MCP 工具 / 面板同形）

```json
{
  "ok": false,
  "tier": 3,
  "verb": "link_interrupt",
  "approvalId": "apv_m3k9x_1a2b3c4d5e6f",
  "error": {
    "code": "NEEDS_APPROVAL",
    "approvalId": "apv_m3k9x_1a2b3c4d5e6f",
    "tier": 3,
    "verb": "link_interrupt",
    "exp": "2026-11-12T06:10:00.000Z",
    "summary": "instance=linux · session=sess-1",
    "note": "在面板批准后带 approvalId 重试（不要自动轮询/伪造批准）"
  },
  "auditRef": { "seq": 12, "hash": "<64 hex>", "path": ".../audit.jsonl", "at": "..." }
}
```

批准后重试同一动作：请求里加 `approvalId`（MCP 工具参数 / `POST /api/approve` 只用于决定，不执行）。成功响应会带 `tier`、`auditRef`、`approval:{approvalId,status:"used",exp}`。

### 审批错误码

| code | 含义 |
|---|---|
| `NEEDS_APPROVAL` | 没有 approvalId；已建 pending，动作未执行 |
| `APPROVAL_UNKNOWN` | approvalId 不存在 |
| `APPROVAL_PENDING` | 还没批准 |
| `APPROVAL_DENIED` | 被拒绝 |
| `APPROVAL_EXPIRED` | 超过 10 分钟 |
| `APPROVAL_USED` | 已用过（防重放） |
| `APPROVAL_MISMATCH` | 本次实参/verb/tier 与批准时不一致 |
| `APPROVAL_STORE_UNREADABLE/UNWRITABLE/CORRUPT/LOCKED` | 审批存储自身故障 → L≥3 fail-closed |
| `AUDIT_UNAVAILABLE/UNWRITABLE/CHAIN_BROKEN/READABLE/NOT_INITIALIZED` | 审计自身故障 → L≥3 拒绝；L0–L2 只报告 |

### 面板 API 增补

`GET /api/approvals`

```json
{
  "ok": true,
  "pending": [ { "approvalId":"apv_…","verb":"link_interrupt","tier":3,"tierLabel":"L3 打断（需授权）",
                 "argsHash":"…","summary":"instance=linux","who":"robot","at":"…","exp":"…","status":"pending","expired":false } ],
  "approvals": [ /* 含已批准/拒绝/使用过的记录 */ ],
  "path": ".../approvals.json",
  "ttlMs": 600000,
  "chain": { "ok": true, "path": ".../audit.jsonl", "lines": 42, "lastSeq": 42, "lastHash": "<64 hex>", "broken": null },
  "auditTail": { "ok": true, "path": "...", "total": 42, "records": [ { "seq": 42, "tier": 0, "verb": "panel.get", "who": "panel", "decision": "allow", "at": "…", "result": {"ok":true} } ] },
  "tier": 0, "auditRef": { "seq": 43, "hash": "…", "path": "…" }
}
```

`POST /api/approve`

```json
{ "approvalId": "apv_…", "decision": "approve" }
```

- 成功：`{ok:true, approval:{...status:"approved"}, audit:{seq,hash,path,at}}`。
- 拒绝：`decision:"reject"` → `{ok:true, approval:{...status:"rejected"}}`。
- 失败：`{ok:false,error:{code:"BAD_INPUT|APPROVAL_UNKNOWN|APPROVAL_EXPIRED|APPROVAL_USED|APPROVAL_DENIED|AUDIT_FAILED",...}}`。
- 这是闸门的人侧操作，**不套「需要审批」**；`approved`/`rejected` 会写进哈希链（`who:"panel"`）。

### 审计行（`TREE_HOME/audit.jsonl`，append-only）

```json
{"seq":1,"prevHash":"0000000000000000000000000000000000000000000000000000000000000000",
 "hash":"<sha256(prevHash+规范串)>","tier":0,"verb":"link_health","who":"robot",
 "argsHash":"<64 hex>","decision":"allow","at":"2026-11-12T06:00:00.000Z","result":{"ok":true}}
{"seq":2,"prevHash":"<上一行 hash>","hash":"…","tier":3,"verb":"link_interrupt","who":"robot",
 "argsHash":"…","decision":"pending","approvalId":"apv_…","at":"…","result":{"ok":false,"code":"NEEDS_APPROVAL"}}
{"seq":3,"prevHash":"…","hash":"…","tier":3,"verb":"link_interrupt","who":"panel",
 "argsHash":"…","decision":"approved","approvalId":"apv_…","at":"…","result":{"ok":true}}
{"seq":4,"prevHash":"…","hash":"…","tier":3,"verb":"link_interrupt","who":"robot",
 "argsHash":"…","decision":"executed","approvalId":"apv_…","at":"…","result":{"ok":true}}
```

- 规范串只含 `seq,prevHash,tier,verb,who,argsHash,decision[,approvalId],at[,result]`；`hash` 不参与自身计算。
- 校验：`verifyAuditChain({home})` → `{ok,path,lines,lastSeq,lastHash,broken:{line,reason}}`；篡改/断链/坏字段都有行号。
- L0 只读在 TREE_HOME 尚未建立时标 `AUDIT_NOT_INITIALIZED`，不创建目录；建立后逐条入链。