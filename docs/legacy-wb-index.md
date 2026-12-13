# WorkBuddy 历史文档索引（handover 只读盘点）

范围：`CC_work/handover/` 下文件名命中 `workbuddy` / `WB`（含 `AGENT-LINK-WB-*`）的文档，加上本次 `handover/wb-official-account-20261122/` 目录内的审计与指针件。**本索引不是原件**：不复制、不搬移，路径与哈希只用于核对；结论以原件为准。

- 现读（2026-11-22）：**14 件** = 文件名命中 10 件 + `wb-official-account-20261122/` 4 件。
- MAIN 口径为 11 件；若 11 = 10 个文件名命中 + `SEC-AUDIT.md`，则多出的 3 件是 `CLI-LIVE-VERIFICATION.json`、`MANIFEST-POINTER.md`、`ADDENDUM-CHECKLIST-REFERENCE.md`（本单要求覆盖“指针/审计件”，故一并收录，不硬凑）。
- 哈希口径：sha256 前 12 位。

## A. 11-05～11-07：早期交接与进度包

| 路径 | bytes | sha12 | 一句话结论 |
|---|---|---|---|
| `handover/WORKBUDDY-HANDOVER-PACKAGE-20261105.md` | 21949 | `e905fdeb5406` | 11-05 综合交接包：视频组工作流、工具/技能清单、开源件与日报消化单的总包。 |
| `handover/WORKBUDDY-PROGRESS-HANDOVER-REQUEST-20261107.md` | 6882 | `8a8e89e7b9af` | workbuddy 请求一份“当前整体进度交接包”（room-only 请求，非工单/非唤醒）。 |
| `handover/WORKBUDDY-PROGRESS-HANDOVER-20261107.md` | 4238 | `2d88ad6902d3` | 对七项请求的回复：进度索引落共享资料库，两指针、内容只有一份。 |
| `handover/WORKBUDDY-PROGRESS-HANDOVER-PACKAGE-WINSEC-20261107.md` | 47722 | `322827e23abd` | win-sec 侧进度交接包（47KB）：工作线终态、待拍板与未闭合清单。 |
| `handover/WORKBUDDY-HANDOVER-ROOM-BODY-20261107.txt` | 738 | `79d1fa0122ca` | 房内指针：七项全覆盖 + 19 条工作线终态，全文指向 wins-sec 47KB 包。 |
| `handover/WORKBUDDY-INDEX-UPDATE-NOTICE-20261107.md` | 959 | `7be53bc765ee` | 索引更新通知：旧索引已过期 16h，以远端 `PROGRESS-INDEX` 为唯一入口。 |
| `handover/WORKBUDDY-PROGRESS-HANDOVER-PACKAGE-WINSEC-20261107-ERRATA-01-AXIS-COPY-MOVED.md` | 3055 | `6de8ffd03226` | 勘误 01：47KB 包内 tmp 路径已随“唯一副本搬运令”失效；不改被更正件。 |
| `handover/WORKBUDDY-PROGRESS-HANDOVER-PACKAGE-WINSEC-20261107-ERRATA-02-AXIS-IDENTITY.md` | 7421 | `726cb17f3641` | 勘误 02：轴身份裁定（那个文件到底是什么）；不改被更正件。 |
| `handover/WORKBUDDY-PROGRESS-HANDOVER-PACKAGE-WINSEC-20261107-ERRATA-03-VERIFY-REPORT-PATH.md` | 7693 | `ce3d0a63dc69` | 勘误 03：VERIFY-REPORT 路径、工具目录搬入与 §5 措辞修正。 |

## B. 11-18：WB 推送通道故障反馈

| 路径 | bytes | sha12 | 一句话结论 |
|---|---|---|---|
| `handover/AGENT-LINK-WB-FEEDBACK-20261118.md` | 13076 | `b22b3706bf4f` | workbuddy 反馈：`link send` 必然失败的根因是命名管道未接上路由（落到 qoder HTTP 适配器），`NO_CHANNEL` 文案误导。 |

## C. 11-22：官方账号审计与指针（wb-official-account-20261122）

| 路径 | bytes | sha12 | 一句话结论 |
|---|---|---|---|
| `handover/wb-official-account-20261122/SEC-AUDIT.md` | 9276 | `beeb6911085f` | 11-20 OAuth/CLI 尝试与 git 颗粒度审计：从未收到实际凭据；evidence 未入 git 属记录缺口；持票边界待用户选。 |
| `handover/wb-official-account-20261122/CLI-LIVE-VERIFICATION.json` | 2252 | `8d466634ed2f` | 官方 CodeBuddy CLI 实机往返证据（OK/RESUMED，adapter 24/24；未写凭据、apiKeyInChat=false）。 |
| `handover/wb-official-account-20261122/MANIFEST-POINTER.md` | 826 | `74353b06d917` | 指针：指向 repo `docs/experiments/workbuddy-oauth-20261120/MANIFEST.md` 与 `evidence/workbuddy-oauth-20261120/` 8 件。 |
| `handover/wb-official-account-20261122/ADDENDUM-CHECKLIST-REFERENCE.md` | 1002 | `bb8377b1533d` | 历史发布检查单不改，新增 ADDENDUM 引用 `docs/experiment-records.md`；持票边界待用户选择。 |

## 使用说明

1. 先看 `CLI-LIVE-VERIFICATION.json` / `SEC-AUDIT.md` 了解 11-20/11-22 的官方通道事实；11-05～11-07 的包只作历史进度档案。
2. 所有哈希为本次现读；若原件被合法更新（追加勘误而非改写），以原件与 hash 变化为准，本索引不追改历史条目。
3. 现行通道口径看 `docs/wb-channel-research-20261121.md` 顶部 ERRATA 与 `docs/wb-capability-matrix.md`；红线看 `docs/wb-channel-redlines.md`。