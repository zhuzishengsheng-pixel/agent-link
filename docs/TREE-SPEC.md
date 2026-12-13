# 活树契约（N3 · TREE-SPEC）

状态：N3 规格 · 2026-12-08 S4 收口。当前代码基线：S4 实现 `2cb7234` + 测试隔离修复 `974f0fa`（无 remote 未 push）；P0/P1 API/工具层已部署，真实 baseline 已成功一次，部署总裁定以 `deploy-final-adjudication-r4.json` 为准：**PASS**，13/13；G-TREE-01 已用真实树临时副本闭合。S4 真实树只读 ownership plan 为 47 候选、3 冲突，**真实树未 apply**；UI 改版未闭合。
T1（P1 局部收口，2026-11-23，历史批次）：G-TREE-03 先做 orphan **报告**、G-TREE-05 加 **字段+校验**；标「T1」的行号按 T1 工作树现读（父提交 `def8fb7`）。
T2a（G-TREE-01 局部收口，2026-11-23，历史批次）：file-events **已完成批次 → 树** 的只读投影（`fe:<batchId>` artifact 节点）；标「T2a」的行号按 T2a 工作树现读（父提交 `55dee77`）。
T2b（G-TREE-02 收口，2026-11-23，历史批次）：树增量事件流——`tree.json` 的 `seq/rev`、`TREE_HOME/tree-events.jsonl`、面板 `GET /api/tree/events?since=<seq>[&node=<id>]`；标「T2b」的行号按 T2b 工作树现读（父提交 `8dda22d`）。
P0/P1（已部署版本）：文件批次 begin/record/end/query、根 realpath/身份冻结、严格 schema、身份注入、L0 审计、baseline watermark、self-check 与 orphan **派生视图 quarantine** 已实现并部署；本文标「P0/P1」的行号是部署捕获时的静态代码指针，本轮不重算。未标批次的行号仍是 `3593543` 历史基线，只作检索线索。
范围：生长树的节点类型、字段、写入路径 `entries → tree → git`、file-events 投影、实时订阅、orphan/剪枝、细粒度控制字段。
留痕哲学与 K4 七条以 `docs/work-discipline.md:22` 为准，本文只写代码如何落实/未落实，不重复原文。

## 1. 存储与写入路径

```text
TREE_HOME（默认 $AGENT_LINK_HOME/project-tree，可 AGENT_LINK_TREE_HOME 覆盖）
├── entries.jsonl      append-only 真源：一条事件一行
├── tree.json          派生视图（每次写入整棵重写；T2b 起带 seq/rev/delta；P0/P1 起带 quarantine）
├── tree-events.jsonl  增量事件流（T2b，append-only 派生流、不入 git；节点级 add/update/remove/snapshot）
├── README.md          派生大纲
├── audit.jsonl        行动分级审计（approval 等；TREE_HOME 已初始化后普通 L0 读也记，self-check 明确例外）
├── .lock              跨进程写锁
├── .git/              每次写入后 add -A + commit
└── agent-file-events/ file-events 账本（batches.jsonl / events.jsonl / 批次 manifest）；T2a 起被树**只读投影**（不写回）
```

| 现状 | 证据（文件:行） | 缺口 | 归属/优先级 |
|---|---|---|---|
| TREE_HOME 解析：env 优先，否则 `$AGENT_LINK_HOME/project-tree` | `tree.mjs:39` | — | — |
| 真源 `entries.jsonl`；读侧坏行不静默丢，返回 `bad/badCount` | `tree.mjs:52`、`tree-store.mjs:76` | — | — |
| 追加一行：先数行号、`appendFileSync`、返回 `{line,bytes}`；序列化含换行直接拒 | `tree-store.mjs:92` | — | — |
| 写入事务：`append → buildTree → writeTree(commit) `；树重建失败不回滚条目，标 `treeError` | `tree-store.mjs:244`、`tree-store.mjs:290`、`tree-store.mjs:437` | — | — |
| `writeTree`：写 tree.json/README（tmp+rename）、必要时 `git init`、`git add -A`、`git -c user.name=agent-link commit` | `tree.mjs:1339`、`tree.mjs:1363`、`tree.mjs:1371` | G-TREE-07、G-TREE-08 | SEC / P2 |
| 跨进程串行：`TREE_HOME/.lock`，与 file-events 共用同一把锁；抢不到锁不写盘 | `tree-lock.mjs:17`、`tree-lock.mjs:73`、`tree.mjs:1331` | — | — |
| git 失败只标 `git.error`/`gitError`，不把已写条目判失败 | `tree.mjs:1377`、`tree-store.mjs:437` | — | — |
| 写入会先探测源指纹（entries/registry/文件批次账本/全部产物内容/代码仓 Git ref）；源未变且树文件完整、树文件与 `.gitignore` 已提交时零写盘、零提交，仅 entries 变化时补明确节点，其余变化回全量 | `tree-incremental.mjs:61`、`tree.mjs:1347` | G-TREE-07（已闭合，2026-12-07） | SEC / P2 |
| 每次写都是**全树重建**，没有增量更新/去抖 | `tree-store.mjs:244`、`tree.mjs:692` | 已由 G-TREE-07 的源指纹跳过与节点补丁取代；不引入定时去抖 | SEC / P2 |
| **T2b 增量事件**：`writeTree` 在锁内对着上一份 tree.json 按节点 id diff → 追加 `tree-events.jsonl` → 写 `tree.seq/tree.rev/tree.delta`；无节点变化不追加、不推进 seq/rev | `tree.mjs:1926`、`tree.mjs:1695`（T2b） | —（全树重建本身仍是 G-TREE-07） | SEC / P1 |
| **T2b 写序与容错**：先 append 日志、再 tmp+rename 写 tree.json/README；日志 append 失败 → 结构化 `TREE_DELTA_LOG_FAILED`（tree.json 一个字节都不动）；Windows rename 瞬时 EPERM/EBUSY 短退避重试；seq 基线 = max(tree.seq, 日志尾 seq) | `tree.mjs:1968`、`tree.mjs:1936`、`tree.mjs:1818`（T2b） | 日志已写、tree.json 写失败的窗口见 §5.4 | SEC / P1 |
| **T2b 不入库**：`TREE_HOME/.gitignore` 固定排除 `.lock` / `*.tmp` / `tree-events.jsonl`（派生事件流，提交里没有它） | `tree.mjs:1862`（T2b） | — | SEC / P1 |

## 2. 节点类型（按实现）

条目层只允许三种 `type`（`project/iteration/task`），节点层多出 `root/group/artifact/skill`（由构建器派生）。**没有 activity 节点类型。**

| 节点 | 现状 | 创建/证据（文件:行） | 缺口 |
|---|---|---|---|
| root | 唯一根，`parentId:null` | `tree.mjs:728` | — |
| group | 展示分组：主线/已收束/资料杂项；任务数为 0 或标题命中备注词的进 archive | `tree.mjs:1132`、`tree.mjs:1120` | — |
| project | 来自 registry.md / 自举 / entries；挂 root | `tree.mjs:755`、`tree.mjs:899` | — |
| iteration | 挂 project；entries 未指定轮次时落「活实录」 | `tree.mjs:773`、`tree-store.mjs:406` | — |
| task | 挂 iteration；状态聚合到 iteration/project | `tree.mjs:798`、`tree.mjs:829` | — |
| artifact | 任务产物节点（`task.id/a:...`），带路径证据 | `tree.mjs:953` | — |
| skill | 产物是 `SKILL.md` 时标 skill（同一分支判定） | `tree.mjs:953`、`tree.mjs:628` | — |
| activity | **当前没有**：活动台账在 `TREE_HOME/ledger/activity.jsonl`，不是树节点 | `ledger.mjs:18`、`ledger.mjs:115` | G-TREE-04 |

条目类型与动作的准入口：

| 现状 | 证据（文件:行） | 缺口 |
|---|---|---|
| `ENTRY_TYPES=['project','iteration','task']`；`ENTRY_ACTIONS=['add','update']` | `tree.mjs:411`、`tree.mjs:412` | G-TREE-04 |
| 合并不改写历史：`foldEntries` 按 id 折叠，后一条覆盖字段、前一条留在文件里 | `tree.mjs:455` | — |
| 任务状态集固定 `pending/running/blocked/done` | `projects.mjs:9`、`tree.mjs:132` | — |

## 3. 字段：现有哪些、哪些没有

节点公共字段（`makeNode`）：

| 字段 | 现状 | 证据（文件:行） |
|---|---|---|
| `id,parentId,type,title` | 必有；`parentId` 单父 | `tree.mjs:660` |
| `status,assignee,createdBy,createdAt,updatedAt` | 有；`status` 可为派生（`statusDerived`） | `tree.mjs:666`、`tree.mjs:1086` |
| `git` | 项目级 branch/head/最近提交（只读探测） | `tree.mjs:671`、`panel/server.mjs:245` |
| `artifacts[]` | 产物证据：`path/bytes/sha256/exists`，≤4MiB 才哈希 | `tree.mjs:91`、`tree.mjs:35` |
| `links[]` | `artifact-of / skill-of / shares-artifact / binds-repo` 等有向边 | `tree.mjs:957`、`tree.mjs:1075` |
| `provenance` | `source,line,text,at[,who,entryId,entryLine]` | `tree.mjs:674`、`tree.mjs:872` |
| `extra` | 任务额外字段：`delivery/acceptance/evidence/stage/role（registry 表角色，与 SuperAgent 无关）/sessionId/verifier/contract/...` | `tree.mjs:841`、`tree-store.mjs:522` |
| `children,counts,statusDerived` | 构建期附加（非条目字段） | `tree.mjs:758`、`tree.mjs:1086`、`tree.mjs:1087` |
| `owner` | 可选一等字段（string\|null），与 `assignee` 并存、互不覆盖；**G-TREE-05 起新写入只接受真实注册实例**（`mcp-register`/`link-report` 且有 `reportedAt`），stale 仍算已注册，省略保留旧值、显式 null 清空；老 owner 不强制回填，审计报告未注册/非法项 | `tree.mjs:671`、`tree-store.mjs:409`、`:436`、`:483`、`:593`、`mcp-core.mjs:243` |
| `retention` | 可选对象（形状 `{policy?, expiresAt?}`）；新写入校验 policy 为字符串/null、expiresAt 为合法 ISO 8601 日期/时间；`show --audit` 只读区分 active/expired/no-expiry/invalid，**不执行**清理/迁移/隔离 | `tree.mjs:671`、`tree-store.mjs:366`、`:425`、`:1309` |
| `evidenceRef`（节点级证据引用） | **T1 字段 + T2a 投影互链**：可选字符串（外部证据指针），与 `artifacts[]`（文件字节证据）分开；`fe:<batchId>` 投影节点已用它指向批次 manifest，普通任务手工填写的 `evidenceRef` 仍没有自动互链语义 | `tree.mjs:671`、`tree-store.mjs:300`（T1）、`tree.mjs:1506` 起（P0/P1 部署快照） |

条目字段（`baseEntry`）：`id,parentId,type,title,status,assignee,createdBy,at,artifacts,action,who,text,project,iteration,provenance,extra`，外加 T1 可选 `owner,evidenceRef,retention`（只在本次显式提供时才写进条目；省略=不写，折叠时保留旧值）（`tree-store.mjs:300`）。

## 4. `file-events → tree` 投影：**T2a 局部收口 + P0/P1 已部署版本**

T2a（G-TREE-01 局部，2026-11-23）：`buildTree` 把「已完成且 manifest 可核验」的批次读成树里的 **一个 `artifact` 节点**（id `fe:<batchId>`；不新增节点类型、不建逐文件节点）。详情留在账本，树里只放指针：`evidenceRef` = 批次 manifest 路径（T1 字段），节点顶层 `fileEvents` = 批次摘要指针。T2b（增量 SSE）不在 T2a 批次内，但已包含在 P0/P1 部署快照。P0/P1 另补批次写入/查询、根身份冻结与 self-check，见 §4.1。

| 现状 | 证据（文件:行） | 缺口 | 归属/优先级 |
|---|---|---|---|
| 投影入口：活实录折叠之后调用 `projectFileEvents(...)`；内部动态 `import('./file-events.mjs')`，避开 `tree.mjs ⇄ file-events.mjs` 的 ESM 静态初始化环（file-events 静态 import 了 `treeHome`） | `tree.mjs:1094`、`tree.mjs:1458`（T2a） | —（T2b 的增量订阅见 §5，与投影互不依赖） | — |
| 一个批次 = 一个节点：id `fe:<batchId>`、`type:'artifact'`（复用既有类型）、标题「文件批次 <batchId>」；起止时间取批次 open/close 行；`owner=batch.agentKey`；`retention=null` | `tree.mjs:1397`（T2a） | — | — |
| 节点只放指针：`evidenceRef`=manifest 绝对路径；顶层 `fileEvents={batchId,manifestPath,manifestSha256,eventCount,tombstoneCount}`（builder 的 `extra` 包由 `makeNode` 摊平到节点顶层，与其它 extra 字段同规矩）；`links=[{type:'file-events-batch',to:父节点}]` | `tree.mjs:1397`、`tree.mjs:662`（T2a） | — | — |
| `artifacts[0]` 是批次摘要：`path/exists/bytes/sha256/mtime` 仍按既有语义描述 manifest 文件本身（与其它产物证据一致），另加 `kind:'file-events-batch'` 与 `count/eventCount/tombstoneCount/totalBytes/roots` | `tree.mjs:1397`（T2a） | — | — |
| 「manifest 已验证」判定：① `status==='completed'` 且有关闭行；② `close.eventCount` = 现读该批 `file_event` 行数；③ 现读 `events.jsonl` 坏行数 ≤ 关闭行记录的 `corruptEvents`；④ `evidenceRef` 非空：绝对路径直用、相对路径按 `treeHomeDir` → `repo` 解析，必须是存在且可读的普通文件，其 sha256 即 `manifestSha256` | `tree.mjs:1317`、`tree.mjs:1346`（T2a） | — | — |
| 跳过只报告不建节点，原因：`batches_ledger_corrupt` / `not_completed` / `event_count_mismatch` / `events_corrupt` / `manifest_missing` / `manifest_unreadable` / `id_taken`；落进 `tree.fileEvents.skipped[{batchId,status,reason,detail}]` | `tree.mjs:1298`、`tree.mjs:1491`（T2a） | — | — |
| 落点：批次 `taskId` 能命中真实 task 节点才投影，挂到该任务下；**不命中就不投影**（`taskId` 为空 → `no_task`，指向不存在任务 → `task_missing`），记 `unmounted[{batchId,taskId,reason}]` 并计入 `counts.fileEventBatchesUnmounted`；不再建合成兜底轮次 `fe:fallback-iteration`（周期扫描无任务上下文，建了会让树随扫描次数线性膨胀） | `tree.mjs`（resolveFileEventMount / projectFileEventBatch，T2a） | — | — |
| 幂等：同 batchId 命中同 id 节点就原地更新（并纠正父 children），不追加副本；整树重建不累积 | `tree.mjs:1397`（T2a） | — | — |
| 报告外露：`tree.fileEvents={batchesRead,projected,skipped[],unmounted[],unmountedCount,unmountedTruncated,items[],missing,error}` + `tree.counts.fileEventBatches / fileEventBatchesRead / fileEventBatchesSkipped / fileEventBatchesUnmounted`（`unmounted` 只留前 200 条指针，全量看账本）；`tree.json`、`node tree.mjs show --json`、`GET /api/tree`（整份 spread）都带；README 大纲在读到过批次时多一行 | `tree.mjs`（projectFileEvents / counts）、`tree.mjs`（bridge） | — | — |
| 轮次 `counts.tasks/status` 只数 `type==='task'` 子节点：轮次下挂的 artifact 不算任务、也不会把轮次状态从 done 拉回 pending（历史兜底轮次已取消，本条约束对普通产物的挂载同样成立） | `tree.mjs`（iteration counts，T2a） | — | — |
| **边界**：投影全程只读——不写 `batches.jsonl`/`events.jsonl`/`entries.jsonl`、不做 git 提交、不建目录、不加服务/守护；file-events 写边界原样（`file-events.mjs:5`、`file-events.mjs:6`） | `tree.mjs:1290` 起（T2a） | — | — |
| **T2a 明确不做**：逐文件节点、未完成/无 manifest 批次的节点、按批次剪枝；增量 SSE/事件流当时未做，**T2b（2026-11-23）已另批实现**（见 §5） | `tree.mjs:1298`（T2a） | G-TREE-02（T2b 已收口） | SEC / P1 |

结论：file-events 到树的边在 T2a 起是「只读投影」——一个可核验批次长一个 `fe:` 产物节点；半开、坏账、坏 manifest 批次只进 `skipped` 报告，不伪造节点与哈希。T2b 起树的变化另有节点级增量事件流（§5）；整份索引重推保留为默认视图信号。

### 4.1 P0/P1 批次写入、查询与自检边界（已部署版本）

| 现状 | 证据（P0/P1 部署快照文件:行） | 明确边界 |
|---|---|---|
| `link_file_begin` 开启批次；MCP 连接注入已注册会话身份，`agentRef/sessionRef` 由该身份写入，不由调用方伪造 | `mcp-core.mjs:555`、`:580`、`:865`；`file-events.mjs:463` | 匿名、占位或未注册会话拒绝；schema 失败先于身份与闸 |
| begin 冻结每个声明根的 `realPath`、声明项 `lstatIdentity` 与真实目标 `lstatIdentity` | `file-events.mjs:347`、`:382` | 稳定字段不可用时标 `degraded` / `realpath-only`，仍比较冻结的 realPath |
| record 写事件前调用 `verifyFrozenRoots`，再校验目标在根内；逐段 lstat 挡 symlink/junction | `file-events.mjs:398`、`:421`、`:543` | 根漂移 `ROOT_IDENTITY_CHANGED`、重解析点 `PATH_REPARSE_SEGMENT`、realpath 逃逸 `PATH_REALPATH_ESCAPE`；拒绝时不追加事件 |
| 事件只记元数据：action/path/oldPath/bytes/mtime/sha256 等，不读正文、不保存密钥 | `file-events.mjs:543` | delete 必须 tombstone；rename 必须 oldPath；同 eventId 同载荷幂等、异载荷冲突 |
| end 写 completed/interrupted 关闭行与 manifest；重复同口径关闭幂等 | `file-events.mjs:629` | 已关闭批次不可重开；历史批次不补写根身份基准 |
| query 支持 batchId/action/eventId/afterSeq，`limit` 1–10000，返回 `nextCursor.afterSeq` | `file-events.mjs:38`、`:742` | 响应有界；MCP/面板 `link_file_query` / `/api/file-events` 是 L0，TREE_HOME 已初始化时追加既有审计链 |
| self-check 只读核对 declaredRoots、baseline、batches/events、投影、quarantine、Git 与 unknowns | `self-check.mjs:72-149` | 不扫描、不修复、不建目录、不写审计；MCP 入口明确绕过 gate/audit（`mcp-core.mjs:859`） |
| baseline 记录扫描前后 manifest watermark；变化标 `pending=true`，continuation 指向 P0 manifest 增量 | `index-baseline.mjs:340`、`:459`、`:474`、`:502` | 真实 baseline 已成功一次：`bl-1-baseline-20261125-222146`，7706 files / 617463477 bytes / 19142ms，`pending=false`，self-check `operationalOk=true`、`selfCheckBaselineState=ready`；watermark 是增量续接口径，不等于完整在线索引物化器已存在或已验证 |

## 5. 实时订阅 / 增量推送：**T2b 收口**（树有自己的增量事件流；`/api/events` 不变）

T2b（G-TREE-02，2026-11-23）：树有了**单调事件序号**与**增量订阅**。新订阅是**附加**的：
`/api/events`（整份索引快照 + 内容哈希去重）行为与载荷**不变**；不新增守护、不轮询、不做 per-client
文件监视——所有推送都骑在现有的 TREE_HOME `fs.watch` 上。

### 5.1 数据模型：`seq` / `rev` / `tree-events.jsonl`

| 概念 | 语义 | 证据（文件:行） |
|---|---|---|
| `tree.seq` | 全局事件序号（单调、唯一），= 日志最后一条事件的 `seq`；**只有写者推进** | `tree.mjs:1981`、`tree.mjs:1626`（T2b） |
| `tree.rev` | 写批次修订号：一次「产生了 delta 的写入」只加一；同批多条事件共享同一 `rev` | `tree.mjs:1926`（T2b） |
| 事件行 | `{v:"tree-delta-v0",seq,rev,at,op:"add"\|"update"\|"remove"\|"snapshot",nodeId,type,parentId,changed:[顶层字段名],reason?}`，一行一条，append-only | `tree.mjs:42`、`tree.mjs:1968`（T2b） |
| `tree.delta` | 本批写入指针：`{log,mode:"snapshot"\|"delta"\|"none",reason,appended,seq,rev,counts,at}`；`none` = 无节点变化 | `tree.mjs:1983`（T2b） |
| 唯一写者 | `writeTree` / `writeTreeInner`（tree-store 的串行写事务与 `node tree.mjs build` 都走它）；读者（面板 GET、加载器）只读 | `tree.mjs:1898`、`tree.mjs:1926`（T2b） |
| 无节点变化 | 不追加日志、seq/rev 不前移；tree.json/README 照常重写（`generatedAt` 会变） | `tree.mjs:1926`、`test/tree-delta-stream.test.mjs`（T2b） |
| 旧数据兼容 | T2b 之前的 tree.json 没有 seq/rev → 按 0/0 起算；有旧树就按 diff 出 delta（首写才发 snapshot） | `tree.mjs:1626`、`tree.mjs:1926`（T2b） |
| 净增量信息外露 | tree-store 响应新增 `seq/rev/delta`（`rebuilt` 分支），日志写失败走 `TREE_DELTA_LOG_FAILED` 结构化错误 | `tree-store.mjs:250`、`tree-store.mjs:314`（T2b） |

### 5.2 什么算一条 delta

- 按节点 **id** 对上一份 tree.json 做 diff：**add** = 新 id；**remove** = 旧 id 缺失（`parentId` 取旧节点，供子树过滤）；**update** = 公共 id 且有顶层字段变化（`parentId` 算一个字段）。事件顺序固定 = nodeId 升序。
- 比较前剔除 `provenance.at`（每次重建的构建时刻，不是节点内容）；`provenance` 的其它键照常算。add/remove 的 `changed` 为 `[]`，update 列出变化的顶层字段名。
- 单批变更 **> 500**（`TREE_DELTA_MAX_CHANGES`）：只写一条 `op:"snapshot"` 标记（**不把全树写进日志**）；客户端改用当前 tree.json 做快照。
- 首次写入（没有旧 tree.json）：同样只写一条 `op:"snapshot"` 标记（`reason:"initial"`），seq=1、rev=1。

### 5.3 订阅：`GET /api/tree/events?since=<seq>[&node=<id>]`

| 现状 | 证据（文件:行） | 缺口 | 归属/优先级 |
|---|---|---|---|
| 连接：`text/event-stream`，先 `retry: 2000`；事件名统一 `tree-delta`（快照与 delta 同一条流） | `panel/server.mjs:754`、`panel/server.mjs:776`（T2b） | — | — |
| 无 `since` → 先发快照（`op:"snapshot"`，`tree` 为全树），游标 = 当前 `tree.seq` | `panel/server.mjs:530`（T2b） | — | — |
| 有 `since` → 发 `seq > since` 的历史事件；连续就补 delta，不连续就发快照 | `panel/server.mjs:754`、`tree.mjs:1785`（T2b） | — | — |
| 快照兜底原因：`since` 超前 / 日志缺 / 日志太旧（只读尾部 2 MiB）/ 日志落后于树 / 遇到 snapshot 标记 / 断号 | `tree.mjs:1785`（T2b） | — | — |
| 快照载荷：`{v,op:"snapshot",seq,rev,at,nodeId,tree}`；给了 `node` 就是子树（`node` + `nodes` + 覆盖后的 `counts`），否则整树 | `panel/server.mjs:530`（T2b） | — | — |
| `node=<id>` 过滤：add/update 看 `nodeId`、remove 看 `parentId` 是否在子树（含自身）；快照同为子树；**连接时节点不存在 → 404 JSON `NO_NODE`**；订阅期间节点消失 → 发一次带 `NO_NODE` 的快照（`tree:null`），节点回来再发新子树快照 | `panel/server.mjs:530`、`panel/server.mjs:559`、`panel/server.mjs:574`（T2b） | — | — |
| 推送时机：只在 TREE_HOME `fs.watch` 回调 + 建立连接时；nextTick 合并同 tick；无 setInterval、无轮询、无新守护、无 per-client watcher | `panel/server.mjs:488`、`panel/server.mjs:495`、`panel/server.mjs:659`（T2b） | — | — |
| 游标：只有事件**真的写进连接**才前进（`cursor`）；被 `node` 过滤或读失败的不冒充已投递（内部 `scanned` 只防重复扫描） | `panel/server.mjs:559`（T2b） | — | — |
| 慢消费者：`writableLength > 1 MiB` 直接断开，由 EventSource 重连拿快照 | `panel/server.mjs:485`（T2b） | — | — |
| 读者边界：面板只读 tree.json / tree-events.jsonl，**绝不推进 seq/rev** | `panel/server.mjs:574`、`tree.mjs:1898`（T2b） | — | — |
| 入参校验：`since` 必须非负整数（否则 400 `BAD_INPUT`，不切 SSE） | `panel/server.mjs:754`（T2b） | — | — |

### 5.4 写序、失败窗口与已知风险

- 顺序（都在 TREE_HOME 写锁里）：① 读上一份 tree.json + 日志尾巴 → ② diff → ③ **append 日志** → ④ tmp+rename 写 tree.json / README → ⑤ git。日志 append 失败 → `TREE_DELTA_LOG_FAILED`，tree.json **一个字节都不动**，不宣称成功。
- seq 基线取 `max(tree.seq, 日志尾 seq)`：上一次「日志写成了、tree.json 没写成」时也不会复用 seq。
- 已知风险（未闭合）：③ 成功而 ④ 失败时，日志里会多出一段 tree.json 未采纳的 delta；下一次写从日志尾巴续 seq，不会重号。窗口内连上的订阅者会收到这些「已追加但树没重建」的事件；下一次成功写入后 tree.json 自愈。本文只如实记录，不假装原子。
- 日志不轮转：读侧最多读尾部 2 MiB，更早的 `since` 一律走快照（不会静默丢事件）。

### 5.5 旧的全量索引 SSE（**未改**，仍是默认视图信号）

| 现状 | 证据（文件:行） | 缺口 | 归属/优先级 |
|---|---|---|---|
| 面板 `GET /api/events`：连接先推一份 `buildIndex()` 快照，之后事件驱动重推整份索引；载荷/行为未变 | `panel/server.mjs:971`（T2b）、`panel/server.mjs:454`（3593543 基线） | —（G-TREE-02 由 §5.3 的附加订阅收口） | SEC / P1 |
| `fs.watch` 覆盖 HOME/mailbox/projects/TREE_HOME/ledgerDir；同 tick 合并，无定时器 | `panel/server.mjs:506`、`panel/server.mjs:463` | — | — |
| 去重靠 `sourceRevision`（内容哈希）；相同快照不重复广播 | `panel/server.mjs:383`、`panel/server.mjs:456` | — | — |
| 客户端只有转发：`/api/client-events`（本地变化信号）与 `/api/events`（所选联络站透传） | `client.mjs:1723`、`client.mjs:1736` | 部署捕获时客户端面板尚未消费 `/api/tree/events`（不在 T2b 范围）；并行 UI 改版中，未验收 | G-TREE-02 余项 |
| 按节点增量查询：HTTP 拉取 `GET /api/tree?node=<id>`（保留），另有 §5.3 的订阅 | `panel/server.mjs:695`（T2b） | — | — |
| 协调层有真正的增量 SSE（`/api/coord-events`，带游标与批量），但它不是树事件 | `client.mjs:1878`、`coord.mjs:218` | — | — |

结论：树在 T2b 起有「变更事件流」——写者把每批节点级 delta 追加进 `tree-events.jsonl` 并推进 `seq/rev`，订阅者可按 `since` 断点续推、必要时自动退回快照；整份索引 SSE 仍并存且未改。

## 6. Orphan 检测 / 派生视图 quarantine / 可回滚物理隔离 / 剪枝

| 现状 | 证据（文件:行） | 缺口 | 归属/优先级 |
|---|---|---|---|
| 未知父/未指定项目的活条目**仍**会自动新建项目并挂 root；同一批次把「父引用找不到」记进 `parent_missing` | `tree.mjs:904`、`:938`（P0/P1 部署快照）；T1 历史入口见旧工作树 | G-TREE-03（部分闭合） | SEC / P1 |
| 父引用找不到时的兜底（建「活实录（未指定项目）」项目）原样保留；报告与 quarantine 都不阻止兜底 | `tree.mjs:904` 起（P0/P1 部署快照） | G-TREE-03 | SEC / P1 |
| DFS 后计算「从 root 到不了」的节点并记 `unreachable`；这些节点**仍**被原样追加到结果尾部（不删不移） | `tree.mjs:1254-1265`（P0/P1 部署快照） | G-TREE-03 | SEC / P1 |
| 报告结构：`tree.orphans={count,byReason,items,truncated,cap}` + `tree.counts.orphans`；items 上限 200（`ORPHAN_ITEM_CAP`），按 reason+id 去重 | `tree.mjs:1267-1277`（P0/P1 部署快照） | — | SEC / P1 |
| **P0/P1 派生 quarantine**：新增 `tree.quarantine={count,items,truncated,cap,note}`；每个受影响节点带 `node.quarantine={reason,originalParentId,entryId,quarantineId}`，报告项带 `originalParentId` 与 `quarantineId` | `tree.mjs:1279-1299`（P0/P1 部署快照） | G-TREE-03（仅派生视图隔离） | SEC / P1 |
| 派生 quarantine **不物理移动/删除用户文件，不改写历史 `entries.jsonl` 或 `parentId`**；所有节点保留，unreachable 仍按既有顺序追加到尾部 | `tree.mjs:1254-1265`、`:1279-1299`（P0/P1 部署快照） | 自动修复/剪枝未做 | G-TREE-03、G-TREE-06 |
| **G-TREE-03 B 物理隔离工具**：`plan` 只读扫描 orphan 节点直接 artifacts，只列 material 普通文件；排除代码仓、roots 配置、账本、TREE_HOME、符号链接/联接点与重复路径 | `tree-quarantine.mjs`（collectCandidates/validateMaterialFile）、`tools/tree-quarantine-files.mjs` | 真实树清单待用户过目；当前 0 候选 | G-TREE-03 |
| `apply` 必须真实注册身份、`--confirm true`、单个 `--candidate` 与 L5 `approvalId`；锁内重验 plan/树/根/size/mtime/SHA-256，copy 校验后才移除源文件；每项独立 manifest 与 append-only 操作日志 | `tree-quarantine.mjs`（applyQuarantine/moveOne）、`action-tier.mjs`（tree.quarantine_apply） | — | G-TREE-03 |
| `restore` 按 manifest 校验隔离副本，原路径不存在才恢复；原路径已有同内容直接标记 restored，已有不同内容拒绝覆盖；支持 prepared 崩溃残留恢复；恢复后仍保留隔离副本，首轮不删除、不自动剪枝 | `tree-quarantine.mjs`（restoreQuarantine/restoreOne）、`test/tree-quarantine.test.mjs` | — | G-TREE-03、G-TREE-06 |
| 全部条目处理完后按最终节点表复核 `parent_missing`；父后来出现时从报告移除，下一次重建解除 quarantine | `tree.mjs:1103-1112`、`:1279-1299`（P0/P1 部署快照） | 自动修复未做；父恢复是解除条件 | G-TREE-03 |
| tree-store 只在「显式 `p:` 前缀或含路径分隔符」的未知项目上报 `NO_PROJECT`；项目名会静默新建（行为未改） | `tree-store.mjs:376`（历史基线） | G-TREE-03 | SEC / P1 |
| 报告与 quarantine 随树外露：`tree.json`、`node tree.mjs show --json`、`GET /api/tree`；self-check 的 `quarantine` 段只读汇总 | `tree.mjs:1302-1310`、`self-check.mjs:132-137`（P0/P1 部署快照） | — | — |
| **明确不做**：自动修复与剪枝；未知父与未指定项目的自动建项目、折叠、排序行为一律未改。物理隔离仅限上述逐项审批工具，首轮不删除隔离副本 | `tree.mjs:1254-1299`（P0/P1 部署快照）、`tree-quarantine.mjs` | G-TREE-03 余项、G-TREE-06 | SEC / P1/P2 |
| 剪枝：树没有删除/archive 动词；`archiveLegacyTasks` 只处理「旧版 done 且无 delivery/acceptance」的历史账 | `tree-store.mjs:756`（历史基线） | G-TREE-06 | SEC / P2 |
| 墓碑：只存在于 file-events——delete/rename 必须带 `tombstone` 字符串，否则拒收 | `file-events.mjs:543`（P0/P1 部署快照）；旧指针 `:475`/`:513` 属历史基线 | G-TREE-06 | SEC / P2 |
| 历史账复核只把 `archived → reviewed`，不是验收 | `tree-store.mjs:806`（历史基线） | — | — |

## 7. 细粒度控制字段：现状 vs 目标

| 字段 | 现状 | 证据（文件:行） | 目标（未实现） | 缺口 |
|---|---|---|---|---|
| owner | 条目/节点/MCP/CLI 都有可选 `owner`（string\|null），与 `assignee` 分开；新写入经真实注册校验，stale 不拒绝；S4 ownership plan/apply 已接通，apply 另需 dry-run 证据与 L5 审批 | `tree-store.mjs:409`、`:436`、`:741`、`mcp-core.mjs:254`、`tools/migrate-ownership.mjs:426` | 历史 owner 只审计，不强制回填；自动迁移仍须逐项审批；真实树只 plan、未 apply | G-TREE-05（字段校验与 S4 接线已闭合） |
| status | 四态 `pending/running/blocked/done`；交付/验收另存 `delivery/acceptance`；变更者有 `updatedBy/history` | `projects.mjs:9`、`tree-store.mjs:536`、`tree-store.mjs:616` | 状态与验收分离已实现；没有独立的「变更原因」字段（现只在 note/history） | G-TREE-05 |
| evidence | `artifacts[]` 带 `path/bytes/sha256/exists`；缺失标 `missing`。**T1 起另有可选 `evidenceRef`**；T2a/P0/P1 部署快照的 `fe:` 投影节点已与批次 manifest 互链，普通任务字段仍只存指针 | `tree.mjs:91`、`tree.mjs:943`、`tree-store.mjs:300`（T1）、`tree.mjs:1506` 起（P0/P1 部署快照） | 普通任务 `evidenceRef` 的自动 manifest 互链仍未实现 | G-TREE-05、G-TREE-01 |
| retention | 条目/节点有可选 `retention` 对象；新写入校验 policy/expiresAt，`show --audit` 只读报告到期与格式；**没有**自动处理/清理/隔离 | `tree-store.mjs:377`、`:425`、`:1309`、`tree.mjs:2478` | 到期处理规则仍未实现；物理处理走 G-TREE-03 逐项审批 | G-TREE-05（只读审计已闭合）、G-TREE-06 |

T1 只加字段与边界校验，不实现语义：owner 不对齐 registry；普通任务 evidenceRef 不自动互链 manifest；retention 不做到期清理。T2a/P0/P1 部署快照只为 `fe:` 投影节点建立 `evidenceRef`/`fileEvents` 与批次 manifest 的互链，不改变普通任务字段语义。写入边界（`tree-store.mjs:325`，T1）只校验类型：owner/evidenceRef 收字符串（trim 后空按 null），retention 收普通对象；类型不对返回结构化 `BAD_INPUT`，不静默丢。交付/验收/归档路径不写这三个键，折叠时保留旧值，显式 null 才清空（`tree-store.mjs:541`、`tree-store.mjs:571`，T1）。

G-TREE-05（现行）：`addTaskEntry`/`updateTaskEntry` 与 `migrateOwnership` 共用真实注册校验；`source=declared` 不算注册，`reportedAt` 超过存活期的 owner 只标 stale，不拒绝。`auditTreeFields()` 重建当前视图但不物化 tree.json，审计含 `fe:` 投影节点，registry 状态按 owner 缓存；`show --audit` 复用 `tree.show` L0 闸并追加既有 `audit.jsonl` 哈希链，findings = 未注册 + 非法 owner + 到期 + 非法 retention + 坏 entries 行数 + registry 不可用，非零时 exit 1；审计前后核对 entries/registry/文件批次账本的 size+mtime，期间变化则返回 `AUDIT_SOURCE_CHANGED` 作废本次结论。此路径永不移动、删除、清理文件，也不改写历史 entries/parentId。

### 7.1 S4 ownership migration：CLI/MCP 与 dry-run 证据契约

| 现状 | 证据（文件:行） | 明确边界 |
|---|---|---|
| CLI `link ownership plan\|apply`；MCP `link_ownership_plan/apply`；工具面 34 → 36 | `link.mjs:447`、`mcp-core.mjs:488`、`:504`、`:919` | plan 默认 dry-run；apply 必须显式 `--apply` |
| 身份只来自 `resolveCliActor` / `sessionActor(identity)`，进入可复用模块后再校验真实注册身份 | `link.mjs:464`、`mcp-core.mjs:625`、`:956`、`tools/migrate-ownership.mjs:445` | 不接受 `--who` 或 MCP 自报 `who/by/name/instance`；匿名拒绝 |
| `tools/migrate-ownership.mjs` 导出 `runOwnershipMigration`，直接执行才运行 `main`；不经 spawn 包装 | `tools/migrate-ownership.mjs:426`、`:559` | 不修改 `process.env`；tree-store 显式接收 home，避免 MCP 会话串树 |
| plan 为 L0，apply 为 L5 | `action-tier.mjs:78`、`:140` | apply 还需 `--confirm true`、`--dry-run-id` 与有效 approvalId |
| plan 生成稳定 `dryRunId=reportId`；规范化候选按字段排序后计算 SHA-256 candidateHash | `tools/migrate-ownership.mjs:118`、`:122`、`:135`、`:399`、`:406` | 同一树版本、请求与解析结果得到稳定 ID |
| evidence 为 handover 目录下的 append-only JSONL；成功/失败 apply 也追加同一文件 | `tools/migrate-ownership.mjs:310`、`:527` | apply 不创建替代 dry-run、不隐式重跑 plan |
| apply 从 evidence 恢复原请求，现读树/manifest/Git 后复核成功 dry-run、treeHome/contentRepo、tree `seq/rev`、candidateHash | `tools/migrate-ownership.mjs:351`、`:459`、`:495` | 缺失、不可读、非法、失败、错配、过期或候选变化均拒绝 |
| 真实树只读 plan：270 nodes、47 候选（39 high / 8 medium）、3 冲突；entries/tree.json 前后 size/SHA-256/mtime 一致 | `../../handover/agent-link-p2-20261202/s4-ownership/real-tree-plan-20261208T095300Z.json`、`real-tree-candidates.md`、`real-tree-fingerprints-before.json`、`real-tree-fingerprints-after.json` | **真实树未 apply**；未移动文件、未改 entries/tree.json、未重启服务 |

冲突解析保持既有优先级：注册身份/别名、manifest 精确路径与哈希、Git HEAD/log/show；身份冲突、哈希冲突、未知/歧义所有权不自动代判。已注册的 canonical owner 保持 sticky，不因新证据静默改写。

验收语义（现状，防止把 done 当验收）：

| 事实 | 证据（文件:line） |
|---|---|
| `deliverTaskEntry` 写 `delivery`；`acceptTaskEntry` 写 `acceptance{status:accepted/rejected}` | `tree-store.mjs:569`、`tree-store.mjs:636` |
| 面板把 `acceptance.status==='accepted'` 才算 completed；旧版 `done` 无 delivery/acceptance 记为 legacyDone | `panel/server.mjs:276`、`panel/server.mjs:277` |
| 旧账统一 `archived` 时明确「不是验收通过」 | `tree-store.mjs:753` |

## 8. append-only / 墓碑 / K4 的代码落点

`docs/work-discipline.md:22` 起的七条不重复；这里只列与代码的对应关系：

| K4 条款 | 代码现状 | 证据（文件:行） |
|---|---|---|
| 单根连属 / orphan | 有单根与 parentId；T1 起有 orphan 报告，P0/P1 起另有派生视图 quarantine（见 §6）；不移动/删除、不改历史 entries/parentId，父恢复后解除 | `tree.mjs:904`、`:1103`、`:1254`、`:1281`（P0/P1 部署快照） |
| 生长点在叶端，历史只追加 | entries 追加不改写；fold 在读侧折叠 | `tree-store.mjs:92`、`tree.mjs:455` |
| 分叉留取舍 | 分叉靠 `links[]` 与 `provenance`；没有专门的决策字段 | `tree.mjs:957`、`tree.mjs:674` |
| 年轮 = 哈希 + MANIFEST + commit | 产物 sha256 + 每次写 git commit；T2a 起批次 MANIFEST 经 `evidenceRef`/`fileEvents` 与 `fe:` 节点互链（只读投影，不复制详情） | `tree.mjs:91`、`tree.mjs:1703`、`tree.mjs:1397`（后两条 T2a）、`file-events.mjs:398` |
| 剪枝留桩 | 只有 file-events tombstone 与历史账 archived；树节点不能删 | `file-events.mjs:475`、`tree-store.mjs:756` |
| Jev 闸 = 养分代谢 | 闸在唤醒层，不在树写入层；写树是 L1 本机写，不需审批 | `jev-gate.mjs:324`、`action-tier.mjs:32` |
| 任意叶片可续 | 节点 id 可寻址、HTTP 可取子树；T2b 起可按 `seq` 订阅（`/api/tree/events?since=&node=`）断点续推，缺口自动退快照 | `panel/server.mjs:754`、`tree.mjs:1785`（T2b）、`tree.mjs:1202` |

## 9. 缺口索引（N3）

| ID | 标题 | 优先级 | 归属 | 证据 | N 范围 |
|---|---|---|---|---|---|
| G-TREE-01 | **已关闭（2026-12-07，运行证据）**：`tools/tree-online-evidence.mjs` 在真实 TREE_HOME 的临时副本上完成 begin→record→end→`fe:<batchId>` 投影→delta 重建→无变化幂等重建；证据窗口内真实树前后 148 文件 / 15,304,944 B 的路径、size、mtime、SHA-256 清单一致。证据：`../../handover/agent-link-p2-20261202/s3-tree01/run-20261207-01/results.json`；工具未写真实树、未重启服务 | P1 | SEC | `tools/tree-online-evidence.mjs`；`tree.mjs:1654`、`:2228`；`file-events.mjs:463`、`:543`、`:629` | 是 |
| G-TREE-02 | **T2b 收口**：树有单调 `seq/rev` + `TREE_HOME/tree-events.jsonl` 增量事件流 + `GET /api/tree/events?since=<seq>[&node=<id>]`（delta/快照兜底、子树过滤、事件驱动推送）；`/api/events` 不变，无新守护/轮询；部署捕获时客户端面板尚未消费该订阅，并行 UI 改版中，未验收 | P1 | SEC | `tree.mjs:1916`、`tree.mjs:1944`、`panel/server.mjs:786`（P0/P1 部署快照；T2b 历史指针见 §5） | 是 |
| G-TREE-03 | **B 方案工具已落地（2026-12-07）**：保留 T1 报告与 P0/P1 派生 quarantine；新增只读 `plan`、单候选 L5 审批 `apply`、manifest 校验 `restore`。只搬 material 普通文件，copy+size/SHA-256 后移除源文件，拒绝覆盖，首轮不删除隔离副本；合成树回滚演练通过。真实树只读清单 0 候选、未搬迁；自动修复、剪枝与 orphan live 迁移仍未做 | P1 | SEC | `tree-quarantine.mjs`、`tools/tree-quarantine-files.mjs`、`test/tree-quarantine.test.mjs`；`tree.mjs:904`、`:1103`、`:1254`、`:1281`（P0/P1 部署快照） | 是 |
| G-TREE-04 | 无 activity 节点类型；活动台账在 ledger，不进树 | P1 | SEC | `tree.mjs:411`、`ledger.mjs:18` | 是 |
| G-TREE-05 | **字段与只读审计已闭合（2026-12-07）；S4 迁移接线已闭合（2026-12-08）**：owner 新写入/ownership migration 对齐真实注册（stale 仍有效）；retention 校验 policy/ISO expiresAt；`tree.mjs show --audit` 报告 registered/stale/unregistered/invalid 与 active/expired/no-expiry/invalid，findings 非零 exit 1。S4 CLI/MCP plan/apply 已接通，apply 绑定成功 dry-run、seq/rev 与候选哈希并要求 L5 审批；真实树 47 候选、3 冲突，**未 apply**。审计与 plan 不改 entries/tree.json/README/Git，不清理；普通任务 evidenceRef 自动互链与 retention 执行仍未做 | P1 | SEC | `tree-store.mjs:377`、`:409`、`:1309`、`tree.mjs:2478`、`link.mjs:447`、`mcp-core.mjs:488`、`:504`、`tools/migrate-ownership.mjs:351`、`:426`、`test/ownership-migration.test.mjs`、`test/tree-owner-retention.test.mjs`；证据 `../../handover/agent-link-p2-20261202/s4-ownership/` | 是 |
| G-TREE-06 | 树无删除/剪枝动词；墓碑只在 file-events 与历史账归档 | P2 | SEC | `file-events.mjs:543`（P0/P1 部署快照）、`tree-store.mjs:756`（历史基线） | 是 |
| G-TREE-07 | **增量构建已闭合（2026-12-07）**：源未变跳过构建与写盘；仅 entries 变化按节点 id 补丁，保留未变节点与顺序；registry/产物/Git/账本变化、坏行、旧树、指纹不匹配或超量变更回全量。产物内容哈希不受 4 MiB 展示上限影响；直接调用在写锁内复核源，迟到构建返回 `TREE_SOURCE_STALE`。不引入定时去抖，不改 T2b seq/rev 语义 | P2 | SEC | `tree-incremental.mjs`、`tree.mjs:1347`、`:2303`、`tree-store.mjs:244`、`test/tree-incremental*.test.mjs` | 是 |
| G-TREE-08 | git 提交身份固定 `agent-link`，写者只在 message 里 | P2 | SEC | `tree.mjs:1371` | 是 |

## 10. 指针核验

- 方法：历史 `3593543` / T1 / T2a / T2b 行号按各自工作树现读；标「P0/P1」或「P0/P1 部署快照」的行号保留部署捕获时 `HEAD ea9a639` + 未提交工作树的静态指针，本轮不重算。节点类型结论以 `makeNode` 调用点为准，不以注释或 README 为准。
- 「当前没有」的判定方式：先搜关键字（`owner`/`retention`/`orphan`/`activity`/projection），再确认没有对应字段、分支或消费者；最近替代物在表中给出。
- T1 行号核验：标「T1」的行号在 T1 工作树（父提交 `def8fb7`）上现读核对；T1 只动 `tree.mjs` / `tree-store.mjs` / `mcp-core.mjs` / `link.mjs` / `test/tree-orphans-fields.test.mjs` / 本文件 / `docs/INDEX.md`，§1/§4/§5 的 `3593543` 行号未重算。
- T1 验证范围：`node --test test/tree-orphans-fields.test.mjs`（临时 TREE_HOME/AGENT_LINK_HOME）+ 既有 tree/tree-live/tree-task-truth/projects/panel 用例；没有碰真实树、没有重启服务。
- 未验证：没有运行 `tree.mjs build`、没有写 `entries.jsonl`、没有触发面板 SSE；本文不声称任何一次真实写入的效果（T1 用例里的写入都在临时目录）。
- T2a 行号核验：标「T2a」的行号在 T2a 工作树（父提交 `55dee77`）上现读核对；T2a 只在 `tree.mjs` 后半段插入投影代码，`tree.mjs` 里 T1/`3593543` 标注的行号未重算（按各自工作树口径读，不是当前文件行号）。
- T2a 验证范围：`node --test test/tree-file-events-projection.test.mjs`（临时 TREE_HOME + 临时声明根 + 临时账本/manifest）+ 既有 tree / tree-live / tree-task-truth / tree-orphans-fields / tree-tech / tree-lock / tree-of-life / projects 用例；没有碰真实树与真实账本、没有重启服务。
- T2a 未验证：没有用真实 `TREE_HOME/agent-file-events` 账本跑投影（用例全部在临时目录）；没有验证面板在投影后的大规模表现与批次级增量推送（T2b 范畴）。
- T2b 行号核验：标「T2b」的行号在 T2b 工作树（父提交 `8dda22d`）上现读核对；T2b 只动 `tree.mjs`（常量/纯函数/写路径）、`tree-store.mjs`（外露 delta / 结构化错误）、`panel/server.mjs`（新路由 + 增量泵 + watcher 回调）、两个新测试与本文件 / `docs/INDEX.md`；T1/T2a/`3593543` 标注的行号未重算。
- T2b 验证范围（2026-11-23）：`node --test test/tree-delta-stream.test.mjs`（临时 TREE_HOME：diff/add/update/换父/remove/无变化/>500/日志写失败/读者不推进/旧树兼容）+ `node --test test/panel-tree-events.test.mjs`（临时 HOME+TREE_HOME、随机端口、两个并发 SSE 订阅者同一 seq 序列、缺口客户端先快照再续推、`node` 子树过滤、`since` 非法 400、`NO_NODE` 404、`/api/events` 仍推整份索引）+ 既有 tree / tree-live / tree-lock / tree-task-truth / tree-of-life / tree-tech / tree-orphans-fields / tree-file-events-projection / panel / sse-revision / context-facts-api / fleet-facts / file-events / index-baseline / hygiene-policy 用例；没有碰真实树与真实账本、没有重启任何服务。
- T2b 未验证：没有在真实 TREE_HOME 上做多读者压测；没有测跨面板重启的续推（日志持久，但客户端游标由调用方持有，重连时传 `since`）；日志不轮转（读侧只读尾部 2 MiB，更早的 `since` 走快照）；「日志已写、tree.json 写失败」窗口只有代码审读、没有注入实测（§5.4）。
- P0/P1 已部署版本验收与部署边界：`../../handover/agent-link-p1-close-20261125/independent-status-r2.txt` 记录 2026-11-25 历史全量 `tests=762 pass=762 fail=0`、19 个变更 JS 语法检查通过、四个保护目录无 diff，结论 `PASS_WITH_LIVE_LOGGING_NOTE`；`independent-rereview-r1.md` 记录 runtime-schema、根 realpath/身份冻结、self-check env 隔离、身份边界、L0 审计五项代码阻断 PASS。现行部署事实以 `deploy-final-adjudication-r4.json` 为准：restart exit 0、捕获时 hub/panel/client PID `30888/23868/37120`、三端点 HTTP 200、MCP 34 工具通过、审计链 19868 行 `broken=null`、panel `/api/tree/git` 返回 branch/head，总裁定 **PASS**（13/13）；r3 的 `REVISE` 仅保留为历史，PID 不是当前 live 证明。2026-12-02 全量 `878/878` 通过（证据 `../../handover/agent-link-p1-close-20261125/p0-20261202/20-full-test.log`）；工作树已提交 `f3a92bd`（无 remote 未 push）。`baseline-verification-r1.json` 与 `../../handover/wsindex-manual/baseline.json` 记录 `bl-1-baseline-20261125-222146`、7706 files、617463477 bytes、19142ms、`pending=false`，self-check `operationalOk=true` / `selfCheckBaselineState=ready`。
- 2026-12-07 S3：G-TREE-01 用真实树临时副本完成在线物化证据；G-TREE-03 已按用户拍板 B 方案落地工具与合成回滚演练，真实树 0 候选未搬迁。G-TREE-05 已实现 owner 真实注册写入校验、retention 格式校验与 `show --audit` 只读审计；真实树直接调用审计（未走 CLI gate）结果 270 nodes、75 owner 全已注册（6 stale）、0 findings、retention 0 项，entries 前后 SHA-256 一致。证据：`../../handover/agent-link-p2-20261202/s3-tree05/`。G-TREE-07 已实现源指纹跳过、entries-only 节点补丁与全量兜底，并覆盖大产物内容变化及直接调用迟到构建保护；不引入定时去抖，T2b `seq/rev` 语义不变。证据：`../../handover/agent-link-p2-20261202/s3-tree07/`。retention 到期执行、普通任务 evidenceRef 自动互链、自动修复/剪枝仍未做。
- 2026-12-08 S4：ownership migration 的 CLI/MCP 与测试已接通；测试隔离修复提交 `974f0fa`，定向 `38/38`、受影响文件复跑 `8/8`、完整 `node --test` 单轮 `931/931` 通过（0 fail、exit 0，不是分段组合证据）。真实树只读 plan 生成 47 候选（39 high / 8 medium）、3 条冲突未纳入，dryRunId `dry_5415cb26a168c3f6c6870f5c`，candidateHash `884e08f149de047c882625ad66da00e49f38d295451c6c80c1046d01812dc02c`。entries.jsonl 与 tree.json 的 size、SHA-256、mtime 前后完全一致；**真实树未 apply**，未移动文件、未重启服务。证据：`../../handover/agent-link-p2-20261202/s4-ownership/targeted.log`、`affected-with-hygiene.log`、`full.log` 及同目录 plan/指纹文件。
- 本轮（2026-12-02）执行了全量测试与 r4 部署验收：`878/878` 通过；r4 PASS（13/13）。762/762 与真实 baseline 保留为 2026-11-25 历史证据。仍未闭合：真实 TREE_HOME quarantine 运行效果、真实树多读者压测、orphan live 迁移与并行 UI 改版的最终浏览器验收。