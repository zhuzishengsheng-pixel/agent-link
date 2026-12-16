# 版本与 Tag 历史

规则（2026-12-15 起，写在 AGENTS.md 发布验收第 5 条）：整体发布版本唯一来源是 `package.json` 的 `version`；
tag 一律 `v<version>`（纯版本号，不带后缀）；线下/线上同一版本号；快照目录同名。

## 2026-12-15 · 版本线统一 + 旧 tag 格式统一

- 版本线：`0.2.0`（package 旧值）→ 临时 `0.1.10`（已撤，GitHub tag 已删）→ **`0.5.2`**（接线下 v0.5.1）。
- 旧版本 tag 去后缀：同一 commit 只改名，slug 含义保留在对应 commit 主题里（不改历史、不改指向）。
- 动作人：workbuddy；原因：用户令「线上线下版本管理统一，不出现各自为政」。

| 旧 tag | 新 tag | commit | 日期 |
|---|---|---|---|
| v0.2-tree-20261111 | v0.2.0 | 82915b6 | 2026-11-12 |
| v0.2.1-verify-lock | v0.2.1 | b87c778 | 2026-11-12 |
| v0.3.0-action-tier | v0.3.0 | 5e5dc96 | 2026-11-12 |
| v0.3.1-cascade | v0.3.1 | 1f7a82a | 2026-11-12 |
| v0.3.2-client-counts | v0.3.2 | 26fc926 | 2026-11-12 |
| v0.3.3-autoconnect | v0.3.3 | f409713 | 2026-11-12 |
| v0.3.4-labels | v0.3.4 | c3790ed | 2026-11-12 |
| v0.4.0-mcp-autoreg | v0.4.0 | 1159139 | 2026-11-12 |
| v0.5.0-usability | v0.5.0 | 865d4fd | 2026-11-12 |
| v0.5.1-mcp-parentmap | v0.5.1 | 8245c2f | 2026-11-12 |
| （不变） | v0.5.2 | fdfffd2 | 2026-12-15 |

说明：`route-a-*` 是 route-a 实验快照 tag，不是版本 tag，保留原名未动。

## v0.5.3（2026-12-16）

- 修复自愈断链：`statusAll()` 补 `fileEventsScan` → `status/ensure` 能看到并自动拉起（`ensure-start ok:true`）。
- 30 天保留期：`pruneLedger()`（events/batches 按 `at`、manifests 按 mtime；`AGENT_LINK_FILE_EVENTS_RETENTION_DAYS` 默认 30）。
- 口径对齐：`wbNotifyEnabled` / `mailWakerEnabled` 改为显式 `=1` 才算 enabled（默认 disabled）；`doctor` 跳过 disabled，不再误报。
- 从本版起版本 tag 一律纯 `vX.Y.Z`（旧 slug 名已按上表统一）。
