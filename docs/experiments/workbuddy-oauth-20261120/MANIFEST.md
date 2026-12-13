# MANIFEST · workbuddy-localassistant-oauth-20261120

按 `docs/experiment-records.md` 与 SEC-AUDIT ⑤ 字段补记。本文件只记录事实，不实现通道、不持票。

## 1. 尝试标识

| 字段 | 值 |
|---|---|
| taskId | `workbuddy-localassistant-oauth-20261120` |
| attemptId | `workbuddy-oauth-20261120`（本目录名） |
| 关联 msgId | **无**：11-20 尝试由委派会话直接发起，信箱无对应 msgId。关联的审计来信是 `wb-official-account-20261122-r1`（win-main → win-sec，seq 43，2026-11-21T19:05:21Z），只用于追记，不是本尝试的派单 |
| at（本地 +08） | 2026-11-20 23:38:59 → 23:52:59（UTC 15:38:59Z → 15:52:59Z） |
| operator / session | 委派会话 `43e199d0`「WorkBuddy OAuth 授权助手」；审计由 SEC 会话 `2d699a87` 补记 |
| HEAD（实验时） | `c5b009d`（`feat(agent-link): agent roots + batch file-event manifest (P0)`，2026-11-20 20:00:13 +0800）。`status.json` 未记录 HEAD，此值由 `git log --before='2026-11-20 23:52:59 +0800' -1` 现读推断；工作区当时有 18 项未提交改动（见 `git-status-after.txt`） |
| committed | **false** |
| deployed | **false**（servicesRestarted/bridgeConfigModified/p1aFilesModified 均 false） |
| liveStatus | **PENDING_CREDENTIALS**：只验证到缺凭据路径与退出码 2，未发起任何真实授权 |

## 2. 命令（env 只记名称，不记值）

| 步骤 | 命令 | env（名称） |
|---|---|---|
| baseline-firstrun | `cd CC_work/agent-link && (unset AGENT_LINK_* WORKBUDDY_*) && TEMP=TMP=CC_work/tmp/oauth-20261120/temp-base && node --test --test-concurrency=2 test/*.test.mjs` | `AGENT_LINK_*`、`WORKBUDDY_*`（unset） |
| targeted | `... TEMP=TMP=D:\Temp\oauth-20261120-target && node --test --test-concurrency=2 test/wb-official.test.mjs test/oauth-login.test.mjs` | 同上 |
| full | `... TEMP=TMP=D:\Temp\oauth-20261120-final && node --test --test-concurrency=2 test/*.test.mjs` | 同上 |
| live-missing-creds | `... node examples/workbuddy/oauth-login.mjs` | 需要但**全部缺失**：`WORKBUDDY_CLIENT_ID` / `WORKBUDDY_CLIENT_SECRET` / `WORKBUDDY_REDIRECT_URI`；`WORKBUDDY_ACCESS_TOKEN` 也不存在 |
| treeHash | `git ls-files -co --exclude-standard \| sort \| xargs sha256sum \| sha256sum` | — |

## 3. 预期 vs 实际

- 预期：按官方 OAuth 2.1（authorization code + PKCE）完成一次真实授权，token 只在进程内存，不落盘、不打印、不进仓库。
- 实际：`PENDING_CREDENTIALS`，缺 3 个 OAuth env；exit **2**；未发任何真实授权网络请求。`oauth-login.mjs` 与 `test/oauth-login.test.mjs` 落地，Local Assistant 的 status/send/history 只经 mock 测试。
- 关联结论（SEC-AUDIT）：**从未收到任何实际用户凭据**；当前也不持有。

## 4. 退出码与测试计数

| 步骤 | 结果 | 计数 | exit |
|---|---|---|---|
| baseline-firstrun | 6 fail（首次基线在并发跑定向期间采集，且 TEMP 放在声明根 `CC_work/tmp` 下；file-events 的“不扫真实根”按设计拦截，bridge 类超时与并发负载相关） | 590 tests / 584 pass / 6 fail | 未记录 |
| targeted | 全过 | 42 / 42 pass | 0 |
| full（隔离 TEMP、不并发后） | 全过 | 608 / 608 pass | 0 |
| live-missing-creds | PENDING_CREDENTIALS | — | 2 |

## 5. Artifact 列表（8 件，位于 `agent-link/evidence/workbuddy-oauth-20261120/`，该目录被 `/evidence/` 忽略，不入 git）

| 文件 | bytes | sha256 |
|---|---|---|
| full-suite-baseline-firstrun.log | 66163 | `58167130f03ee0628ccb702166d9e04d621dcc2b0a50437cb6acd23725c95b5b` |
| full-suite.log | 57769 | `117994314b67d47db40c4970ab5b341f2085b9643aa7e4ccbb6570f81c574e09` |
| git-status-after.txt | 445 | `eb88c3fe65c5baeb6517d9920ea50b73570f49aaa0c12f307ee1b29e5c3237b5` |
| local-assistant.md.pre-edit.reconstructed | 3739 | `6bc0f3b23e8fca4be5fa8a2b81761796d919d6a7dc4058c87a4f63b0c53420b2` |
| pending-credentials.log | 955 | `21348e19343a8b06b094b3ae666bcd11354ecd8822f1312d86828e5f4ad5fd44` |
| status.json | 6996 | `b74a1c3b35219629ae3b0213111988a6c3d61799f5f24102d6728a66301951c1` |
| targeted.log | 3403 | `22601ce551d19853fa4c4b701cff8a8328ef61e3f1519f45c009f4597da9a87a` |
| treehash-after.txt | 68 | `229b3743c2a3d029a39a4d8a10ef876da95214784f8bb9e18144e1f5f1ee6fbf` |

源 `status.json` 另列本次改动的 3 个文件（已随 `bd0e447` 入仓）：

| 文件 | bytes | sha256 |
|---|---|---|
| examples/workbuddy/oauth-login.mjs | 21995 | `7df1295358623558b99aab1f2fa81016919318b526c342fcb52747f3a34c6571` |
| examples/workbuddy/local-assistant.md | 9523 | `63c433735064d07eff6a6c23049a73c7ca8fca1ccde2251135d4e040252c7c1e` |
| test/oauth-login.test.mjs | 17350 | `33e049c109b3fd33ca7200186b186e6402b9af4beee779fb2f728a25a44ad1cf` |

树哈希：before `29bb8b8e2aff18eb0e4e123688002193242190350d978b60bf759eeb4175e767`；after `4b7d74144eef1d51066c81280601ed0e8b033fcdd8d89bc874c69dc430657fad`。

## 6. Redaction

- 本文只出现 env **名称**；没有任何 `client_id` / `client_secret` / `access_token` / `refresh_token` / `CODEBUDDY_API_KEY` 的实际值。
- 测试中的 `client-secret-shh-999` 等是合成值，不是真实凭据；官方文档占位符不引用。
- CLI 实机证据（已转存 `CC_work/handover/wb-official-account-20261122/CLI-LIVE-VERIFICATION.json`）记 `apiKeyInChat:false`、`credentialWrittenByAdapter:false`。
- 入库前已做凭据模式扫描（见 `docs/experiment-records.md` §4），命中即拒绝。

## 7. 未闭合（引自 status.json）

- LIVE-CREDENTIALS：真实 OAuth 授权未执行（缺 3 个 env）。
- PKCE-PLATFORM-ACCEPTANCE：官方参数表未列 PKCE，平台是否接受未实测。
- REFRESH-BOUNDARY：refresh_token 不落盘、不跨进程复用；refresh grant 未实现。
- TOKEN-LIFETIME-DISCREPANCY：任务单称 24h/60d 与官方公开页只见 3600s 不一致（单源冲突）。

## 8. 持票边界（F4）

**待用户选择凭据边界，不实现持票。** 可选边界只有两条：①不允许明文文件（可用 OS 凭据库保存 refresh_token，access_token 只在内存）；②任何磁盘字节都不行（只能内存 broker，重启即重新授权）。本记录与相关代码均未实现任何持票方案。