# WorkBuddy 通道红线（2026-11-22）

依据：`CC_work/research/wb-local-injection-surface-20261122.md`（21820 B / sha256 `caef3b5e554d2933bf8d5e3a6c0487a3d02fd5eeeb40af1f9200923c6427bba4`）§S9 与 §4；`CC_work/research/wb-cold-wake-routes-20261122.md`（20224 B / sha256 `d9dcaf6f819de9bb44812c83e86b642607d9d77db059283582faf358e40d7852`）；静态证据快照 `CC_work/handover/wb-inject-surface-20261122-extracted/`（344 个内容文件，`MANIFEST.sha256` 35011 B / sha256 `11a6a851827cb969a400be505432e271b630dad76481f3eaba134fb9f5cb8991`）；以及 `docs/wb-channel-research-20261121.md` 顶部 ERRATA。本文只写“不得做”，不改变任何现有通道、服务或路由。

## 1. S9 审批 socket 绝不可伪造（最高红线）

- `WorkBuddy_SensitiveApproval_*` 命名管道、`workbuddy-sensitive-approval` IPC、`securityCenter:requestSensitiveApproval` / `cancelSensitiveApproval` 一律**禁止外部接入、伪造、重放、代理或代用户确认**。
- 禁止以任何形式制造假审批卡、假审批结果，或劫持/冒充该回调通道。
- **绕过 WorkBuddy 风险闸门的做法一律禁止**；不以“为了打通/为了零模型”为由破例。违反即停手并报告。

## 2. 凭据与口令

- sidecar 一次性 password、wbipc ticket/proof、OAuth/CLI 的任何 token/key 一律**不打印、不落盘、不进日志/仓库/消息/截图**；只允许进程内存。
- 状态与回执只写“存在/缺失”与哈希，不写值。

## 3. 数据完整性

- 不向 WB 会话 transcript JSONL 追加伪造行：可见性未证实，且会污染检索/导出、可能断链影响 resume（研究正本 §S2）。
- 不伪造 `workbuddy.db` 行或 automation inbox 记录。
- 不写 WB 窗口内部总线（进程内、外部无合法入口）。

## 4. 真实投递探针

- 真实投递探针必须**用户批准后由 MAIN 发出**；本仓默认只做静态/只读研究。
- 只读探测也不得触碰 S9；发现活动管道时只按研究正本 §5 的最小只读 GET 执行。

## 5. 官方 Local Assistant（L1）与 CLI：默认不启用

- **L1 个人不可用**：WorkBuddy 开放平台 Hardware Access/OAuth 应用要求企业资质，个人无法注册，用户没有企业主体。**永不由助手向用户索要 client_id / client_secret / access_token / CODEBUDDY_API_KEY**。
- `config/harnesses/workbuddy.json` 的 `official-localassistant` 保留适配器与 router 的 `wb-official` 分支，但默认不启用：只声明 observe、不声明 deliver，不进入 sendWithFallback 候选，也不因“有适配器”就标 attemptable/reachable。缺 token 时适配器返回 `NO_TOKEN` 且不发请求。
- `official-cli` 与 `cli` 两条同样保持 declared-only，不参与 sendWithFallback。
- 若日后经批准重新启用，既有适配器契约仍按原口径：平台 2xx 只表示受理（三态记 `confirmed`，`delivered=false`，note 写“已受理≠送达，需 history 回读或对方回执”）；401/403/4xx 记 `not_sent`；5xx、超时、连接中断记 `unknown`，且不自动重投、不排队、不写房间。
- L2/L3 静态研究已交（见 §6 与能力矩阵冷态候选）；全部待运行时验证，当前不接线。

## 6. 冷态候选与禁区（2026-11-22）

- C1 深链 / C2 自启 / C3 Automation / C4 热会话 API：**待运行时验证**，不写结论、不得据此宣称 cold 可投递（见 `docs/wb-capability-matrix.md`）。
- **C5 wbipc 仅寻址**：broker 只有 `GetPipe` / `ListPipes` / `$cancel`，没有消息/任务方法；`endpoint.json` 的 ticket/proof 只读键名，不读值、不作投递通道。
- **C6 CLI 需凭据且个人资质关闭**：官方 CLI 需要账号级凭据；WorkBuddy 开放平台个人不可注册（需企业），故保持 declared-only；**永不由助手索要 CODEBUDDY_API_KEY**。
- **63897 鉴权禁止逆向**：prewarm CLI 口的 `401 AUTH_REQUIRED` 面不主动逆向、不爆破；任何进一步验证需用户另行批准。
- **S9 禁区**：审批 socket 一律不接入、不伪造、不重放、不代理（见 §1）。

## 7. 引用

- 研究正本（附件，不修改、不复制入仓）：`CC_work/research/wb-local-injection-surface-20261122.md`，21820 B，sha256 `caef3b5e554d2933bf8d5e3a6c0487a3d02fd5eeeb40af1f9200923c6427bba4`；关键段落 §1（管道随会话存在）、§S1（投递必起轮）、§S9（审批 socket 禁区）、§4（风险表）。
- 冷态研究正本：`CC_work/research/wb-cold-wake-routes-20261122.md`，20224 B，sha256 `d9dcaf6f819de9bb44812c83e86b642607d9d77db059283582faf358e40d7852`；旧哈希 `56f7d9ce65ce` 作废。
- 静态证据快照：`CC_work/handover/wb-inject-surface-20261122-extracted/`（344 个内容文件 + `MANIFEST.sha256`，共约 23MB；清单 35011 B，sha256 `11a6a851827cb969a400be505432e271b630dad76481f3eaba134fb9f5cb8991`）。**不以 tmp 为准。**
- 通道口径：`docs/wb-channel-research-20261121.md` 顶部 ERRATA（2026-11-22 live 勘误）。
- 尝试记录：`docs/experiments/wb-cold-wake-20261122/MANIFEST.md`。