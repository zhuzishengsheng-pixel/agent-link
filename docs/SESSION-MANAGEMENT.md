# 会话管理规范

来源：2026-12-11 消息轰炸事故后的设计修正。用户裁定。

## 1. 铁律：先注册，再工作

任何会话（含子会话）在开始工作之前，必须先完成 Agent Link 注册：

```
registerAgent({
  name: '<实例名>',
  sessionId: '<宿主真实会话ID>',
  capabilities: [...],
  appInstall: '<宿主应用>',
})
```

未注册的会话不投递、不派单、不写树。匿名一律拒绝。

## 2. 会话即责任单元

WorkBuddy 的组织方式：一个项目一个会话负责。

- 每个会话注册时声明自己负责的项目和能力
- 消息定向投递到负责会话，不新建空白会话
- 子会话由父会话创建时一并注册，明确其职责与项目归属

## 3. CDP 能力边界

Agent Link 通过 CDP 通道（Electron 调试口）获得了在 WB 内的操作能力。这是一把双刃剑：

### 允许
- **定向投递**：向已注册的负责会话注入消息（`--conversation` 模式）
- **新建子会话**：为执行具体任务而创建，创建后立即注册身份

### 子会话完整流程（2026-12-11 实测通过）
1. **注入完整任务交代**（不是模糊提醒）：职责 + 具体步骤 + 约束 + 完成标准
2. **从 sidebar-list-snapshot.json 读出新会话 sessionId**
3. **立即注册身份**：`registerAgent` 带 sessionId + displayName + capabilities + note(parent/task)
4. **定向投递后续指令**：用侧栏实际标题匹配

### 关键坑：WB 会改写会话标题
注入的原文不等于侧栏标题，WB 会自动摘要（如注入长任务文本 → 侧栏显示"汇总 workbuddy 信箱未读消息简报"）。
定向投递必须用**侧栏实际标题**（从 CDP 查 `.conversation-item` 的 innerText），不能用注入原文。
匹配规则：唯一精确优先，其次唯一前缀，0/多命中 fail-closed。

### 禁止
- **新建空白会话来发提醒**——新会话没有上下文，只会浪费模型轮次
- **未经防重闸的注入**——任何注入前必须先过防重检查

### 防重闸（wb-notify）
- 指纹 = `${total}:${cursor}`，同一批未读只提醒一次
- 冷却期默认 10 分钟，冷却期内即使新消息也不重复注入
- 防重状态持久化到 `run/wb-notify-state.json`，进程重启不丢
- DRY_RUN 模式下绝不真实注入（2026-12-11 事故根因）

## 4. 消息路由

```
会话启动 → link_bootstrap 自感知（身份/项目/待办/未读）
会话在跑 + 紧急消息 → 定向投递到该会话（CDP --conversation）
会话未开 → 信箱排队，等下次会话启动时自感知
```

永远不新建会话来传递消息。

## 5. 决策与执行分离

- WorkBuddy（贵模型）= 决策层：思考、判断、项目管理
- 执行可通过两条路：
  - 跨实例：link_send 派单到 Qoder 会话
  - WB 内部：CDP 新建子会话（注册身份后执行）
- 子会话模型选择是 WB 产品层能力，Agent 通过 CDP 可间接驱动

## 6. 事故记录

2026-12-11 消息轰炸事件：
- 根因 1：CDP fallback 的重试机制在修复前每次重试都真实注入
- 根因 2：tryCdp 未检查 DRY_RUN，测试时真实注入了 WB
- 根因 3：防重状态只在内存，且判断逻辑把 CDP 的 submitted 误判为失败
- 修复：持久化防重闸 + DRY_RUN 铁律 + 注入前必过闸

## 7. 事故记录 2：update entry 写 null 字段会清掉原值（2026-12-11）

**经过**：修正 14 个项目 gitPath 时，update entry 误写 `title: null`。foldEntries 的 `{...prev, ...entry}` 把 title 覆盖成 null，重建后 13 个项目从树中消失（42→29）。

**根因**：append-only update 的语义是"带什么改什么"，`null` 是一个值，不是"不改"。想保留的字段必须**整个省略**。

**规则**：
- update entry 只带要改的字段；不想改的字段一律省略，禁止写 `null` 占位。
- 树字段改动必须成对检查：`gitPath` 改了，`git` 快照也要同步刷新（probe 真实状态），否则显示层读旧值。
- 重建后必须核对 `counts.total` / `data.projects` 是否与改前一致，掉了就是覆盖事故。

**恢复**：从 entries.jsonl 历史 `action=add` 记录找回原 title，重写 update（title 正确值 + gitPath + 真实 git 探测），42/42 项目全部恢复。

## 8. 同实例多会话：owner 判到会话级，冲突排队（2026-12-11）

一个实例下可以并存多个管理会话、各自承接不同项目。约束如下：

### 身份：先自定位，再声明
- `~/.workbuddy/mcp.json` **不写死** `AGENT_LINK_SESSION_ID`。写死会让所有没主动注册的会话冒用同一个身份，这就是身份冲突的来源。
- 会话开工第一件事：`link_bootstrap`。它在 identity 缺 sessionId 时**自动定位**，依据按可靠性降级：

  | 依据 | 判定 |
  |---|---|
  | `transcriptPath` | 转录文件名就是 sessionId；宿主按会话注入，不会串 |
  | `workspace` | `~/.workbuddy/projects` 下同名目录里**恰好一个** `.jsonl`，目录与会话一对一 |
  | 都失败 | 返回 `ok:false` + 候选 + 原因，**不猜、不推断** |

- **不做时间推断**：不看文件修改时间、不看"最近使用"、不按目录相近去凑。身份是整条链的根，猜错就是冒充别人，代价远高于"不知道"。
- 返回的 `self.source` 就是判定依据（`identity` / `transcript` / `workspace`）。**有 source 就是确定的，没有就是不知道**，没有第三种状态。
- 定位到之后再 `link_register` 带 `name` + 真实 sessionId。只有实例名、没有会话的状态叫**半身份**，能读不能写。
- 判据：`link_self_check view=communications` 的 `me.sessionId` 非空且 `me.registered=true`。半身份时 unknowns 会明说「未声明会话」。

### 归属：一个会话承接一个项目
- 开工四步：`link_bootstrap`（自定位，我是谁）→ `link_register`（声明身份）→ `link_project_claim`（占住项目，我在哪）→ `link_capability_set`（手里有什么）。
- 会话粒度＝项目粒度。一个会话混装多个项目，上下文会串，成本会涨，这是实测过的。

### 冲突：排队，不抢占
- `claimTask` 的 owner 判到**会话级**：`实例 + sessionId` 相同才算同一个人。同实例的另一个会话认领同一任务，返回 `CLAIM_CONFLICT`，不静默抢。
- `heartbeatTask` 同样判会话：同实例的另一个会话不能替别人保活，返回 `NOT_OWNER`。
- 释放靠三条：交付（`deliver`）、租约到期（`leaseUntil`）、人改派。没有强制抢占。
- 管理会话用排队不用抢占：抢占等于同一身份有两个决策人格，判断会自相矛盾。
- **项目级也有同样的闸**：`link_project_claim` 认领项目节点（`release:true` 释放）。认领期间别的会话往里 `link_task_add` 会拿到 `NODE_BUSY`。租约 5 分钟、靠 `link_task_heartbeat` 续；**过期即视为空闲**，避免僵尸占用挡住别人。
- 认领记录与任务认领共用同一张 claims 表，`kind` 字段区分（`project` / 任务认领无此字段）；`link_coord_status` 的 `owned` 段能看到谁占着哪个节点。

### 寻址：project → owner → session
- 要找人：先按项目节点 id 查 `link_coord_status` 的 `owned` 段（只列租约有效的认领），拿到 `instance` 与 `sessionId`，再 `link_send` 带 `toSession` 投递。
- 不要让人记 UUID，让协议查。

## 9. 面板生命周期：实时靠会话，离线靠快照（2026-12-11）

- **事实**：agent 拉起的进程树随会话被回收，面板进程活不过会话。不掩盖，也不靠反复重启续命。
- **实时层**：任何会话启动时 `ensure-panel.mjs` 探测面板端口，不通就拉起。**会话在，面板就在**；幂等，已存在不重复起。失败只记一行，不拖慢 stdio。
- **离线层**：`node snapshot.mjs` 生成单文件 HTML（`index`/`tree` 与 css/js 全部内联），**不需要任何进程**，双击即看。徽章显示「快照 <时间>」，明确这是哪一刻的切片。
- 快照里不连 SSE、不做写操作：读的人看到的是确定的历史时刻，而不是「假装在线」。
- 分工原则：**看**是静态的、可存档的、不依赖进程；**操作**才需要常驻服务。混在一起就会得出「服务必须永生」这种做不到的要求。
