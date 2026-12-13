# Agent Link 文档索引

> **用途**：本仓 `docs/` 的唯一入口。一行一篇，给出用途、状态、`sha256-12` 与指针规范化说明。
> **基线**：P0/P1 API/工具层已部署；S4 定向 ownership/action-tier `38/38`、完整单轮 `931/931` 通过（0 fail）；部署总裁定以 `deploy-final-adjudication-r4.json` 为准：**PASS**，13/13；代码基线为 S4 实现 `2cb7234` + 测试隔离修复 `974f0fa`，工作树已提交（无 remote 未 push）。真实 baseline 已成功一次：`bl-1-baseline-20261125-222146`，7706 files / 617463477 bytes / 19142ms，`pending=false`，self-check `operationalOk=true` / `selfCheckBaselineState=ready`；G-TREE-01 已用真实树临时副本闭合，G-TREE-03 B 工具与合成回滚演练完成、真实树 0 候选未搬迁，G-TREE-05/07 已闭合。S4 已接通 36 工具面，真实树只读 ownership plan 为 47 候选（39 high / 8 medium）、3 冲突，**真实树未 apply**；UI 改版未闭合。S4 四篇文档的 size、完整 SHA-256 与 mtime 见各行备注；哈希为本索引落盘前现读值。N1/N3 未标批次的旧行号仍是 `3593543` / T1 / T2a / T2b 历史基线；P0/P1 行号是部署捕获时的静态指针，本轮不重算。
> **状态口径**：`current` = 现行规格/事实；`legacy` = 历史文档，保留但以新文为准；`experiment` = 单次实验记录；`support` = 非 .md 的支持性数据。
> **链接约定**：本索引位于 `docs/`，链接目标一律相对 `docs/`（同目录写 `NAME.md`，实验写 `experiments/<id>/MANIFEST.md`，仓库证据写 `../evidence/<dir>/`，交接包写 `../../handover/<path>`）。不写绝对路径，不写 `docs/` 前缀的链接目标。
> **本索引自身（docs/INDEX.md）不入表。**

| 路径 | 用途（一行） | 状态 | sha256-12 | 备注 / 指针规范化 |
|---|---|---|---|---|
| [docs/ARCHITECTURE.md](ARCHITECTURE.md) | 现状架构（N1）：36 工具面、组件、边界、P0/P1 已部署身份/schema/审计、S4 ownership CLI/MCP 与 dry-run 证据门禁、Git 工具、真实 baseline/自检与可定位缺口表 | current | `a7af3988abcd` | size `33929` B；SHA-256 `a7af3988abcd8bc431b129e7fb185c3880be03b1e3b064a46cb21c6c6af13d30`；mtime `2026-12-08T10:19:12.442Z`。代码基线 S4 实现 `2cb7234` + 测试隔离修复 `974f0fa`；S4 定向 `38/38`、完整单轮 `931/931`；P0/P1 行号按部署快照静态指针，本轮不重算；r4 部署裁定 PASS（13/13）、UI 未验收；G-ARCH-01/02/05/06/07/08/09 已关闭（08 为 B 方案 + Rust ensure）；G-TREE-01 已用真实树临时副本闭合；G-TREE-03 B 工具已落地、真实树 0 候选未搬迁；G-TREE-05/07 已闭合；S4 真实树 47 候选、3 冲突，**未 apply**；ops-registry 链接为 `../../ops-registry/README.md` |
| [docs/INSTANCE-ONBOARDING.md](INSTANCE-ONBOARDING.md) | 实例接入规格（N2）：发现→唤醒→建链→注册 + SuperAgent 绑定与适配器契约 | current | `8a211029cc45` | R 已提交 `b071f57`；N2a role 实现与行号现读 |
| [docs/PROJECT-GOAL.md](PROJECT-GOAL.md) | 项目宗旨 v1 与四条硬边界（冲突时以本文为准） | current | `7276942248e8` | 权威口径；改动须进修订记录 |
| [docs/PRODUCT.md](PRODUCT.md) | 产品文档：定位、四层结构、36 工具、S4 ownership plan/apply、P0/P1 已部署与真实 baseline、边界及未闭合项；§9 为部署前历史快照 | current | `d10f77af0019` | size `39825` B；SHA-256 `d10f77af00199393673717266379eefc2d4c997888cc66fe2e83b7824f26b48b`；mtime `2026-12-11T08:51:01.032Z`。2026-12-11 端口收口 + panel 降级为内核读层（§2 两行改写），哈希/大小按改写后现读。代码基线 S4 实现 `2cb7234` + 测试隔离修复 `974f0fa`；S4 定向 `38/38`、完整单轮 `931/931`；P0/P1 行号按部署快照静态指针；工具数从 `mcp-core.mjs` `TOOLS` 静态推导（当前 36，部署快照 34）；r4 部署裁定 PASS、UI 未验收；G-TREE-03 B 工具已落地、真实树未搬迁；G-TREE-05/07 已闭合；S4 真实树 47 候选、3 冲突，**未 apply** |
| [docs/TREE-SPEC.md](TREE-SPEC.md) | 活树契约（N3）：节点/字段、写入路径、P0/P1 文件批次、T2a 投影、T2b 增量订阅、源指纹与保守增量构建、orphan/quarantine、S4 ownership dry-run 证据契约、真实 baseline/self-check 与未闭合剪枝项 | current | `29315542e6f3` | size `46716` B；SHA-256 `29315542e6f3acf4316ef8d7ad323788aea3b4b154f5435e2f543a96ffd75ef7`；mtime `2026-12-08T10:19:13.030Z`。代码基线 S4 实现 `2cb7234` + 测试隔离修复 `974f0fa`；S4 定向 `38/38`、完整单轮 `931/931`；T1/T2a/T2b 行号按历史批次，P0/P1 行号按部署快照静态指针；G-TREE-01 已关闭；G-TREE-03 B 工具与合成演练完成、真实树 0 候选未搬迁；G-TREE-05/07 已闭合；S4 真实树 47 候选、3 冲突，**未 apply**；自动修复/剪枝与 orphan live 迁移仍未做 |
| [docs/environment-inventory.md](environment-inventory.md) | 本机环境事实清单（PATH / 用户级目录 / 构建脚本三处口径） | current | `8110f4488560` | 开工第 0 步先读；有变化先改本文再动手 |
| [docs/experiment-records.md](experiment-records.md) | 实验/尝试记录规则：每次尝试一个 MANIFEST、必填字段、失败也记 | current | `5654732bd348` | 规则来源 → [`../../handover/wb-official-account-20261122/SEC-AUDIT.md`](../../handover/wb-official-account-20261122/SEC-AUDIT.md) ⑤ |
| [docs/jev-wake-policy.md](jev-wake-policy.md) | Jev 唤醒闸 v1（jev-rules-v1）：判定口径、切换状态、回滚 | current | `8d261ae98f5b` | 切换/回滚步骤 → [`../../handover/jev-shadow-eval-20261122/SWITCH-RUNBOOK.md`](../../handover/jev-shadow-eval-20261122/SWITCH-RUNBOOK.md) |
| [docs/legacy-wb-index.md](legacy-wb-index.md) | WorkBuddy 历史文档只读索引（14 件：10 文件名命中 + 4 审计/指针件） | **legacy** | `a8cb00298a20` | 索引不是原件；文中 `handover/…` 统一按 `../../handover/…` 解析；不复制不搬移 |
| [docs/testing-notes.md](testing-notes.md) | 测试说明：`TEMP/TMP` 必须在已声明 agent roots 之外 | current | `385f5852d54a` | 根清单以 `config/agent-roots.json` 为准（当前 8 根） |
| [docs/wb-api-paths-20261122.txt](wb-api-paths-20261122.txt) | WorkBuddy 本地 API 路径清单（167 条，含 `/api/v1/*`） | support | `5c6ab07d0fb8` | 非 .md；2026-11-22 从 tmp 字节级转存；权威性以 `wb-capability-matrix.md` 引用为准 |
| [docs/wb-capability-matrix.md](wb-capability-matrix.md) | WB 能力三态矩阵：现在能证明什么（可证/候选/不可证） | current | `f181fe30f005` | 外部证据 → [`../../handover/wb-inject-surface-20261122-extracted/MANIFEST.sha256`](../../handover/wb-inject-surface-20261122-extracted/MANIFEST.sha256)、[`../../handover/wb-live-probe-20261122/probe.json`](../../handover/wb-live-probe-20261122/probe.json) |
| [docs/wb-cdp.md](wb-cdp.md) | WorkBuddy CDP 冷投：机制、定向会话、边界（V1 实测） | current | `4efc7190f185` | 依据 → [`../../handover/wb-cold-wake-v1-20261122/V1-TIMELINE.md`](../../handover/wb-cold-wake-v1-20261122/V1-TIMELINE.md)；§5 已改为 cdp 只读状态探测（2026-11-23） |
| [docs/wb-channel-redlines.md](wb-channel-redlines.md) | WB 通道红线（S9 审批 socket 不可伪造等「不得做」清单） | current | `28329cf23766` | 静态证据 → [`../../handover/wb-inject-surface-20261122-extracted/MANIFEST.sha256`](../../handover/wb-inject-surface-20261122-extracted/MANIFEST.sha256) |
| [docs/wb-channel-research-20261121.md](wb-channel-research-20261121.md) | 2026-11-21 WB 通道研究备忘（顶部 ERRATA 收窄旧结论） | **legacy** | `a8ba11c31386` | 以 `wb-capability-matrix.md` / `wb-channel-redlines.md` 为准；原文保留不改写 |
| [docs/work-discipline.md](work-discipline.md) | 工作纪律：树状留痕、五件齐全、四类落点、K4 | current | `163887105029` | 与 `PROJECT-GOAL.md` 配套；只定工作流，不改代码/通道 |
| [docs/experiments/wb-cold-wake-20261122/MANIFEST.md](experiments/wb-cold-wake-20261122/MANIFEST.md) | 冷唤醒尝试记录（事实与指针，不实现通道） | experiment | `6ba1956008af` | 证据指针统一为 `../../handover/wb-inject-surface-20261122-extracted/…` |
| [docs/experiments/workbuddy-oauth-20261120/MANIFEST.md](experiments/workbuddy-oauth-20261120/MANIFEST.md) | WorkBuddy OAuth 尝试记录（失败也记；8 件 artifact） | experiment | `bb0be36ecf19` | artifact → `../evidence/workbuddy-oauth-20261120/`（repo 内、被 `/evidence/` 忽略）；审计 → `../../handover/wb-official-account-20261122/CLI-LIVE-VERIFICATION.json` |

---

## 指针规范化（legacy / experiments）

1. **同目录**：`NAME.md`；**实验**：`experiments/<attemptId>/MANIFEST.md`。
2. **仓库内证据**：`../evidence/<dir>/`（当前仅 `workbuddy-oauth-20261120` 有文档指针；其余按 `experiment-records.md` 属「记录缺口」，归档时补指针即可）。
3. **交接包**：`../../handover/<path>`。`legacy-wb-index.md` 文中的 `handover/WORKBUDDY-*`、`AGENT-LINK-WB-FEEDBACK-20261118.md` 等，在本索引中一律按此规则解析；**原文件不改写**。
4. **实验 MANIFEST**：`docs/experiments/wb-cold-wake-20261122/MANIFEST.md` 中的 `handover/wb-inject-surface-20261122-extracted/…` → `../../handover/…`；`experiments/workbuddy-oauth-20261120/MANIFEST.md` 中的 `evidence/` → `../evidence/`。
5. **外部指针只改一处**：交接包若日后搬迁，只更新本索引与对应文档的指针行，不动原件。
6. **不写** `D:\…` 绝对路径、不写 `docs/` 前缀的链接目标；链接文字可保留 `docs/…` 便于检索。

## 单一来源 / legacy 说明

- `legacy-wb-index.md` 是**索引**，不是原件；结论以原件与哈希为准（原文已有此声明）。
- `wb-channel-research-20261121.md` 顶部 ERRATA 已收窄旧结论；能力判断以 `wb-capability-matrix.md` 与 `wb-channel-redlines.md` 为准。
- `ARCHITECTURE.md` / `INSTANCE-ONBOARDING.md` / `TREE-SPEC.md` 为 N1–N3 同批规格；`INSTANCE-ONBOARDING.md` 的 N2a role 已在 `b071f57` 落地，当前无 volatile 行。

## 不在本索引范围

- 仓库根 `RECEIPT-S1-S4-20261107.md`、`RECEIPT-S10-20261108.md`、`RECEIPT-S10-20261109.md`（历史回执，非 docs）。
- `.qoder/skills/agent-link-dev/`（开发技能文档）、`examples/workbuddy/*.md`、`wb-extension/bridge/README.md`。
- `CC_work/design/`、`CC_work/research/` 与 `CC_work/handover/`（仓库外材料，经指针引用）。

## 端口表（唯一真相）

| 用途 | 地址 | 说明 |
|---|---|---|
| 主界面 client | `127.0.0.1:8780` | 人看到的一切界面；panel 根路径 `302` 到这里（`AGENT_LINK_CLIENT_URL` 可覆盖） |
| 数据内核 panel | `127.0.0.1:18890` | 只做聚合读层 `/api/*` + SSE；前端只剩调试页 `http://127.0.0.1:18890/kernel` |
| MCP hub | `127.0.0.1:18891` | `mcp-http.mjs`，`/mcp/`，只绑回环。`service.mjs:hubPort` 兜底已收口为 `18891`（与部署记录同口径）；**远端 8791 ≠ 本机 18891** |
| SSH 转发（远端 panel） | 本机 `28790` → 远端 `8790` | **远端 8790 ≠ 本机 18890**；改了会断通道 |
| SSH 转发（远端 hub） | 本机 `28791` → 远端 `8791` | 同上，远端端口不动 |
| WB CDP（WorkBuddy 原生） | `127.0.0.1:9222` | WorkBuddy 自己的远程调试口，不归 agent-link 管 |
| WB CDP（Agent Link 专用） | `127.0.0.1:9223` | 只供 `adapters/wb-cdp.mjs`；只接受回环 host，非回环目标 fail-closed |

口径：默认值唯一来源是 `service.mjs` 的 `hubPort/panelPort/clientPort`（env → `deploy.json` → 默认）。client `8780`、panel `18890`、hub `18891` 三者的代码兜底与部署记录已同口径。`panel/server.mjs`、`doctor.mjs`、`ensure-panel.mjs`、`snapshot.mjs` 与本表对齐。远端 Linux 实例上的 `8790/8791` 是远端机器的服务端口，不在本表默认值口径内。
