# 实验与尝试记录规则（agent-link）

来源：SEC 审计 `CC_work/handover/wb-official-account-20261122/SEC-AUDIT.md` ⑤（2026-11-22）。适用于本仓所有“尝试/实验”——包括失败的尝试。规则只约束记录方式，不改变任何通道、服务或路由。

> 宗旨与留痕口径见 [`docs/PROJECT-GOAL.md`](PROJECT-GOAL.md) 与 [`docs/work-discipline.md`](work-discipline.md)。

## 1. 每次尝试一个 MANIFEST

- 每次实验/尝试分配一个 `attemptId`，在 `docs/experiments/<attemptId>/MANIFEST.md` 写一份记录。
- 必填字段：
  - `taskId`、关联 mailbox `msgId`（没有就写“无”并说明由哪个会话发起）；
  - `at`（本地 + 时区与 UTC）、`operator` / `sessionId`；
  - 实际执行的命令（原样）；env **只写名称，不写值**；
  - 预期与实际结果、退出码；
  - 测试计数（baseline / targeted / full，各写 pass/fail/exit）；
  - artifact 列表：path、bytes、sha256（大日志不给正文，只给指针与哈希）；
  - redaction 说明；实验时的 HEAD；`committed` / `deployed` 标志。
- 失败尝试同样保留记录，不删除、不改写成成功。

## 2. 大件放 handover，repo 只放指针

- 小文本 MANIFEST/状态/清单可以入 git（`docs/experiments/...`）。
- 大日志、原始证据、大二进制放 `CC_work/handover/<task>/`；repo 内只放 MANIFEST 与指针（path + bytes + sha256）。
- `agent-link/evidence/` 继续按 `.gitignore` 忽略原始大件，但**必须在 docs 或 handover 留指针**，否则视为记录缺口。
- `CC_work/tmp/` 里的证据先转存 handover、校验哈希一致，再清理 tmp；禁止只留 tmp 指针。

## 3. 密钥与凭据

- 入库前做凭据模式扫描（至少覆盖：`access_token`、`refresh_token`、`client_secret`、`api[_-]?key`、`Bearer <token>`、私钥块、`ticket` 赋值）。
- 命中即拒绝入库；记录只写“存在/缺失”与哈希，不写值、不写截图、不贴聊天。
- env 只记录名称；测试用合成值必须显式标注为合成。
- 凭据本体、长期票与存储边界是**单独决策**，不在实验记录里实现。

## 4. 提交颗粒度与收尾

- 代码/测试/文档按逻辑批次提交，不按单文件碎提交；不改写已入库历史（不 amend/rebase）。
- 批内测试必须绿；全量若受已知并发时序用例影响，单独标出，不靠放宽断言过测试。
- 收尾 `git status` 必须干净，或显式列出 orphan（原因、保留决定）；禁止 `git clean -fdx`、`git add -A`。

## 5. 交接检查单引用

- 新建交接/发布检查单时必须引用本规则（至少 §1–§4）。
- 历史检查单若已 accepted/closed，**不改旧文**；在对应 handover 目录新增 ADDENDUM 指明规则位置，并在新检查单里引用。
- 本仓第一个按此规则补记的实例：`docs/experiments/workbuddy-oauth-20261120/MANIFEST.md`（11-20 OAuth 尝试，committed/deployed=false）。

## 6. 已知约束（后续会话不得重问）

- **个人不能注册 WorkBuddy 开放平台**：Hardware Access / OAuth 应用要求**企业资质**，用户没有企业主体。L1 official-localassistant 对个人不可用，适配器与接线保留但默认不启用（只声明 observe、不参与 sendWithFallback）。
- **永不再向用户索要** `client_id`、`client_secret`、`access_token`、`CODEBUDDY_API_KEY`；助手不得主动索取、代填或落盘这些凭据。相关适配器缺凭据时只返回 `NO_TOKEN`。
- L2/L3 静态研究已交（`CC_work/research/wb-cold-wake-routes-20261122.md`）；全部待运行时验证，当前不接线；不得据此把 WB 冷态写成已有通道。