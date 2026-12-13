# MANIFEST · wb-cold-wake-20261122

按 `docs/experiment-records.md` 规则补记。本文件只记录事实与指针；不实现通道、不持票、不执行。

## 1. 尝试标识

| 字段 | 值 |
|---|---|
| taskId | `wb-cold-wake-20261122` |
| attemptId | `wb-cold-wake-20261122`（本目录名） |
| 关联 msgId | **无**：研究正本写明由 MAIN（`a5ea97ba`）委派，未记录信箱 msgId |
| at（本地 +08） | **2026-11-22T05:14:11+08:00**（UTC `2026-11-21T21:14:11Z`），取研究文件 mtime；精确起止未记录，不编造 |
| operator / session | 派单：MAIN `a5ea97ba`（研究正本自述）；执行会话未在研究正本记录；本 MANIFEST 由 win-sec 补记会话 `c90027aa` 落盘 |
| HEAD（实验时） | **未记录**；按 `git log --before='2026-11-22 05:14:00 +0800' -1` 现读推断为 `4e82243`（2026-11-22T05:13:58+08:00） |
| committed | **false**（研究正本与证据快照未入 git；本 MANIFEST 随 docs 批入仓） |
| deployed | **false** |
| liveStatus | **静态只读研究**：未启动/未杀任何 WB 进程、未发协议帧、未联网、未改配置 |

## 2. 命令（env 只记名称，不记值）

> 研究正本未逐字保留实际命令；以下为**研究正本自述的方法**，不作为命令原文，避免伪造。

| 步骤 | 方法（研究正本 §1 自述） | env（名称） |
|---|---|---|
| 只读检索 | 内联 Python 直接对 `app.asar` 与已解包件做字节偏移检索 | 无 |
| 运行时状态 | `tasklist` 现读（判断 hot / cold-session / app-closed） | 无 |
| 版本/路径 | 现读 `~/.workbuddy/last-launch.json`、`F:\Workbuddy\version`、`app.asar` 元数据 | 无 |

- 退出码：**未记录**（静态研究，无执行步骤）。
- 未新增落盘产物；证据以 `CC_work/handover/wb-inject-surface-20261122-extracted/` 为准（见 §5）。

## 3. 预期 vs 实际

- **预期**：只读静态研究，交付冷态唤醒候选路线与最小验证方案；不讨论“可行性口号”，只给候选 + 证据锚点 + 待批准验证项。
- **实际**：完成 8 条候选（C1 深链 / C2 自启 / C3 Automation / C4 热会话 API / C5 wbipc / C6 CLI / C7 通知面 / C8 UI 自动化）；推荐组合链为 C2+C3+C1 → 会话转热后走 C4；所有运行时验证（V1–V5）均**待用户批准、本单零执行**。详见研究正本 §0、§2、§4、§5。

## 4. 退出码与测试计数

| 步骤 | 结果 | 计数 | exit |
|---|---|---|---|
| 静态只读研究 | 完成（8 候选 + 验证方案） | **不适用**（未跑测试） | 未记录 |

## 5. Artifact 列表

| 文件/目录 | bytes | sha256 | 说明 |
|---|---|---|---|
| `CC_work/research/wb-cold-wake-routes-20261122.md` | 20224 | `d9dcaf6f819de9bb44812c83e86b642607d9d77db059283582faf358e40d7852` | 研究正本（唯一证据正本）。**新哈希**；旧哈希 `56f7d9ce65ce` 作废 |
| `CC_work/handover/wb-inject-surface-20261122-extracted/MANIFEST.sha256` | 35011 | `11a6a851827cb969a400be505432e271b630dad76481f3eaba134fb9f5cb8991` | 静态证据快照清单：**344 个内容文件 + 本清单**（共 345 项），目录约 23MB |
| `CC_work/handover/wb-inject-surface-20261122-extracted/` | — | 逐文件哈希见上清单 | 证据以本目录为准；**不以 tmp 为准** |

## 6. Redaction

- `endpoint.json` 只读**键名**（`endpoint` / `ticket`），值未打印、未落盘。
- 任何 ticket / gatewayPassword / sidecar password / token / key 一律未读取、未复述。
- S9 审批 socket（`WorkBuddy_SensitiveApproval_*`）**未触碰**。
- 本尝试未持有、未转发任何凭据。

## 7. 指针与边界

- 研究正本：`CC_work/research/wb-cold-wake-routes-20261122.md`（20224 B / sha256 见 §5）。
- 证据快照：`CC_work/handover/wb-inject-surface-20261122-extracted/`（344 文件；清单 35011 B / sha256 见 §5）。
- 冷态候选 C1–C4 全部为**待运行时验证**，不写结论；C5/C6/63897/S9 的禁区见 `docs/wb-channel-redlines.md` 与 `docs/wb-capability-matrix.md`。