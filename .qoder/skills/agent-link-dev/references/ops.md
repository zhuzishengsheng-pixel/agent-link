# agent-link 运维 / 部署（Linux · Windows 通用）

本文件是 `service.mjs` / `deploy.mjs` 的操作手册。**所有命令与环境变量名与实际代码逐字一致**；
任何机器（Linux 或 Windows）照此可完成：安装自启 → 看状态 → 启停 → 卸载 → 设远程访问。

前置：只要 Node（Linux 实测 v22.22.1 / Windows 实测 v24.19.0），**不需要 npm、不需要任何第三方包**。
所有路径靠推导与 env，不带用户名、盘符、机器名：

| env | 默认 | 说明 |
|---|---|---|
| `AGENT_LINK_HOME` | `~/.agent-link` | 唯一数据目录：`registry.json`、`mailbox/`、`projects/`、`run/`、`log/`、`deploy.json` |
| `AGENT_LINK_MCP_HOST` | `127.0.0.1` | hub 绑定地址。**默认回环，不要改成 0.0.0.0** |
| `AGENT_LINK_MCP_PORT` | `8791` | hub 端口，端点是 `/mcp/`，探活 `GET /health` |
| `PANEL_PORT` | `8790` | 面板端口，探活 `GET /api/index` |
| `CLIENT_PORT` | `8780` | 客户端（实例选择器）端口，探活 `GET /api/health`；Windows 默认随 `service.mjs start` 一起起（POSIX 默认不起，`AGENT_LINK_CLIENT=1` 才起） |
| `AGENT_LINK_CLIENT_AUTOCONNECT` | 未设＝开 | 设 `0` 关掉「页面探测时按需自动连远端」；只影响客户端，不影响面板/hub |
| `AGENT_LINK_REGISTRY_DIR` | 空 | 实例真源目录（含 `instances.json` 或 `registries/*.json`）；不设则用 `app-instances.json` 的 `registrySource`，再退回仓库旁的 `reverse-20261101` |

端口优先级：**env > `$AGENT_LINK_HOME/deploy.json`（install 写的记录）> 内置默认**。
（Windows 计划任务只跑 `start.vbs --tray`→`service.mjs start`，没有端口参数，所以自定义端口必须靠 deploy.json 落地。）

## 0. 一条命令验收：`verify.mjs`

改完先跑这一条（零 npm、只读，不改任何状态）：

```bash
node verify.mjs            # 人可读：每项 PASS/FAIL/SKIP + 关键数字；全绿退出码 0
node verify.mjs --json     # 机读（CI / 巡检）
```

四块：

1. **单测**：`node --test test/*.test.mjs`，收集 tests/pass/fail 与退出码（fail>0 即 FAIL）。
2. **本机**：`service.statusAll()` —— hub `/health`、panel `/api/index`（Windows 还有 client `/api/health`），
   报 HTTP 码、pid、managedBy、home 是否一致。
3. **远端**：从 `$AGENT_LINK_HOME/app-instances.json` 选实例（默认 `default` 的远端项，再退回第一个 ssh/远端条目）：
   - `transport:"ssh"`：本机临时起 `ssh -N -L 127.0.0.1:<空闲口>:127.0.0.1:<远端口>`，从回环探 hub `/health` + panel `/api/tree`，
     探完就杀——**不要求远端装 curl，也不做公网暴露**；
   - `transport:"local"` / 有 `panel.host`：直接探 `panel.host:panel.port`。
4. **拓扑**：有远端时 `default` 必须指向远端（Linux 权威）；`default` 指本机 dev 实例标 FAIL。

退出码：全绿 0；任何 FAIL 非 0；**SKIP 不算失败**（本机没配远端、env 只给了 panel 地址所以 hub 项 SKIP）。
「本机没配远端」= SKIP，「配了但连不上」= FAIL——两者分开，不把没配说成挂了。

env：

| env | 默认 | 说明 |
|---|---|---|
| `AGENT_LINK_VERIFY_REMOTE` | 空（自动选） | 实例名 / `http(s)://host:panelPort` / `off|none|skip|0`（跳过远端块） |
| `AGENT_LINK_VERIFY_REMOTE_HUB_PORT` | 空 | env 直接给 URL 时补 hub 端口；不给则 hub 项标 SKIP |
| `AGENT_LINK_VERIFY_REMOTE_TIMEOUT_MS` | `15000` | 远端块预算（ssh 起转发 + 两次 HTTP） |


## 1. 进程生命周期：`service.mjs`

```bash
node service.mjs start      # 幂等：已在跑就只报告；否则 detached 起 hub+panel
node service.mjs stop       # 按 run/<name>.pid 停（POSIX 先 SIGTERM，10s 后 SIGKILL）
node service.mjs restart    # stop + start
node service.mjs status     # 人可读；加 --json 出机读 JSON（脚本/巡检用）
```

行为要点（都与代码一一对应）：

- **启动方式**：`spawn(node, [script], { detached, windowsHide, stdio: 日志 fd })`，cwd = 仓库根，
  env 显式注入 `AGENT_LINK_HOME` 与该服务的端口。PID 与端口、home、execPath 一并写进
  `$AGENT_LINK_HOME/run/{hub,panel}.pid`（JSON），日志追加到 `$AGENT_LINK_HOME/log/{hub,panel}.log`。
- **起完立刻验收**：hub 打 `GET /health`、panel 打 `GET /api/index`（最多等 12s）。失败会打印原因 +
  日志尾部最后 5 行，退出码 1。**没有常驻定时器、没有后台巡检**——探测只在 start/status 当下做一次。
- **端口冲突**：先试绑端口；被占就查占用者（Linux `ss`，Windows `Get-NetTCPConnection`），报告
  `port X in use by <pid> (<cmd>)` 并退出非零。若占用者是**同一 home 的同类服务**则认领（adopted）而不是报错；
  若是别的 home 的面板，会明确写 `占用者的数据目录是 <其它>，与本次 <本 home> 不一致`。
- **同一 home 断言**：hub 的 `/health` 与面板的 `/api/index` 都返回 `home` 字段，service 会比对；
  不一致 → `homeMismatch`，退出码 1（面板不共目录就看不到真数据）。
- **PID 复用防护**：stop 前核对命令行（Linux `/proc/<pid>/cmdline`，Windows `Get-CimInstance Win32_Process`）；
  对不上就 `REFUSED` 并保留 PID 文件，绝不盲杀。Windows 没有 SIGTERM 语义，stop 是终止进程
  （状态全在文件里，不会丢数据）。
- **systemd 已装时**：`start/stop/restart` 一律走 `systemctl`（system 或 user，自动识别），
  不会另起一套不受管的进程；`status` 里 `managed` 会显示 `systemd-system` / `systemd-user`。
  例外：当前 env 的 home/端口与单元里声明的不一致（比如用临时 home 跑测试），就不交给 systemd，
  改按本地进程处理，避免误操作真实单元。
- **SSH 隧道**：端口上如果是 `ssh` 转发，`status` 会标 `[SSH 隧道→远端]`，远端 home 与本机不同属正常，
  不计入 `homeMismatch`。
- **status 输出包含**：home / repo / node 绝对路径、managed 方式、每个服务的 pid、地址、HTTP 码、
  health JSON 关键字段（hub: server/sessions/endpoint；panel: peers/projects/tasks/messages）、
  数据目录统计、自启是否已装、日志路径与「最近错误」行。

常见状态字段（`--json`）：

```json
{ "ok": true, "home": "...", "managedBy": "pidfile|systemd-system|systemd-user",
  "services": [{ "name": "hub", "alive": true, "http": 200, "pid": 1234,
                 "health": { "home": "...", "sessions": 0 }, "log": { "lastError": null } }],
  "autostart": { "method": "systemd-system|systemd-user|schtasks|run-key|none", "installed": true },
  "homeMismatch": false }
```

## 2. 自启安装：`deploy.mjs`

```bash
node deploy.mjs install      [--home <dir>] [--hub-port N] [--panel-port N] [--method auto|systemd-system|systemd-user|schtasks|run-key]
node deploy.mjs install      [--home <dir>] [--hub-port N] [--panel-port N] [--client-port N] [--method auto|systemd-system|systemd-user|schtasks|run-key]
node deploy.mjs uninstall
node deploy.mjs status       [--json]
node deploy.mjs access --ssh user@host [--panel-port N] [--hub-port N] [--local-panel-port N] [--local-hub-port N] [--json]
```

`install` 幂等（重复装不报错、不产生重复单元/任务）；`uninstall` 也幂等；**卸载一律保留数据目录**。

### Linux（systemd）

- 范围自动选择，并把理由打出来：
  - `sudo -n true` 通过 → **system 级** `/etc/systemd/system/agent-link-{hub,panel}.service`
    （开机即起，不需要用户登录）；
  - 否则 → **user 级** `~/.config/systemd/user/…` + `loginctl enable-linger <user>`
    （未登录也能起；需可用的 user bus，SSH 里没有会话时可能不可用，那就改用有免密 sudo 的账户装 system 级）。
- unit 内容：`WorkingDirectory=<仓库根>`、`ExecStart=<探测到的 node 绝对路径> <仓库>/mcp-http.mjs`
  （panel 单元指向 `panel/server.mjs`）、`Environment=AGENT_LINK_HOME=…`、
  `Environment=AGENT_LINK_MCP_PORT=…`（panel 用 `PANEL_PORT`）、`Restart=on-failure`、`RestartSec=2`、
  `StandardOutput/StandardError=append:<home>/log/<kind>.log`（日志位置与 `service.mjs` 一致，
  `service.mjs status` 才能统一读尾巴；也可 `journalctl -u agent-link-hub`）。
  **非 root 安装 system 单元时会写 `User=<安装者>` / `Group=<安装者组>`**（服务不跑 root），
  并把 `<home>/log`、`<home>/run` `chown` 回安装者——否则数据目录里会混进 root 文件，卸载都不好吃力。
- 安装序列：写单元 → `daemon-reload` → `enable` → `start` → 健康验收（不通过再 `restart` 一次）。
  非 root 时这些**写操作全部走 `sudo -n systemctl …`**（免密的 polkit 会拒掉裸 `systemctl daemon-reload`），
  只读查询（`is-enabled`/`is-active`/`show`）仍走裸 `systemctl`，所以 `status` 不依赖 sudo。
- 自启证据：`systemctl is-enabled agent-link-hub.service agent-link-panel.service` → `enabled`。
- 卸载：`stop` → `disable` → 删单元 → `daemon-reload`（数据保留）。

### Windows（计划任务；无管理员权限时 HKCU Run）

- 计划任务名 **`AgentLink`**，登录触发（延迟 5s），动作 `wscript.exe "<仓库>\start.vbs" --tray`，
  `LeastPrivilege` / `InteractiveToken` / `MultipleInstancesPolicy=IgnoreNew` / `ExecutionTimeLimit=PT0S`。
  `start.vbs` 无黑窗，**只调用 `service.mjs start`**（启动逻辑只有一份，重复跑不会起第二套），
  `--tray` 只是再多起一个 `tray.ps1` 托盘（`powershell -WindowStyle Hidden`，单实例互斥体 `Local\agent-link-tray`）。
- 任务由 XML 创建（`schtasks /Create /TN AgentLink /XML <home>\run\agent-link-task.xml /F`）：
  这样**普通用户也能建登录任务**（直接 `schtasks /SC ONLOGON` 要管理员，实测 `拒绝访问`）。
- 若 XML 方式也被策略拒绝，自动退到 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\AgentLink`
  （同一件事的等价物，不是第二套服务），并打印实际用了哪条路。`--method schtasks` 可禁止回退。
- 安装后立刻 `schtasks /Run`（或 `wscript start.vbs --tray`）起一次，再按健康端点验收。
  自启证据：`schtasks /Query /TN AgentLink`（`Get-ScheduledTask -TaskName AgentLink` 也能看 State/Actions）。
- **数据目录里的安装副作用**：`install` 会写 `$AGENT_LINK_HOME/deploy.json`（端口/方法/任务 XML 路径），
  并在没有 `$AGENT_LINK_HOME/app-instances.json` 时按本次端口生成一份客户端实例清单（已有就**绝不覆盖**）。
- **自定义 home 的限制**：任务在登录会话里跑，读的是用户持久环境变量。若 `AGENT_LINK_HOME` 与你
  本次 `--home` 不一致，install 直接报错并给修法（`setx AGENT_LINK_HOME "…"` 后重开终端），
  绝不装出一个"起在别的目录"的自启。
- 卸载：先按命令行核过脚本路径杀掉 `tray.ps1` 托盘 · `schtasks /End` → `/Delete` → 删 HKCU Run 值 →
  按 PID 文件停进程（数据保留）。卸载**只停自己拉起的东西**（`stopAll({adopt:false})`）；
  端口上别人手起的进程报 `未受管` 不动手，`app-instances.json` / `client-state.json` 也原样保留。

## 3. 远程访问（默认安全）

默认只绑 `127.0.0.1`，跨机一律走 SSH 本地转发：

```bash
node deploy.mjs access --ssh user@host
# 输出（在自己电脑上执行）：
#   ssh -N -L 8790:127.0.0.1:8790 -L 8791:127.0.0.1:8791 user@host
# 然后浏览器打开 http://127.0.0.1:8790/ ，MCP 客户端填 http://127.0.0.1:8791/mcp/
```

非默认端口可以分开指定**远端**与**本机**两端：
- `--panel-port` / `--hub-port`：远端服务端口（默认 8790 / 8791）。
- `--local-panel-port` / `--local-hub-port`：本机监听端口（默认同上）。本机 8790/8791 被别的程序占了，就只换本机口、远端不用动，例如
  `access --ssh user@host --local-panel-port 28790 --local-hub-port 28791` → `ssh -N -L 28790:127.0.0.1:8790 -L 28791:127.0.0.1:8791 …`，浏览器开 `http://127.0.0.1:28790/`。
网络抖动可加 `-o ServerAliveInterval=60 -o ExitOnForwardFailure=yes`（`access` 会一并打印）。
**不要把 `AGENT_LINK_MCP_HOST` 改成 `0.0.0.0`，也不要做公网端口映射。**

## 4. 排障对照表

| 现象 | 含义 / 处理 |
|---|---|
| `PORT-CONFLICT 端口 X 已被 pid N (cmd) 占用` | 别人占着。无关进程就换端口（`AGENT_LINK_MCP_PORT=…` / `PANEL_PORT=…` 或 `install --hub-port …`）；是我们自己的遗留就先 `node service.mjs stop` |
| `占用者的数据目录是 …，与本次 … 不一致` | 同端口上有另一个 home 的面板。停掉它（`service.mjs stop` 会按端口+脚本身份回收），或统一 home |
| `UNHEALTHY pid N 有进程但健康探测失败` | 看 `$AGENT_LINK_HOME/log/<name>.log` 尾部；常见是端口被抢或 home 不可写 |
| `REFUSED pid N: …命令行里没有 …` | PID 被复用，stop 拒绝盲杀；确认后删 `$AGENT_LINK_HOME/run/<name>.pid` 再 stop |
| `status` 里 `stalePidFile: true` | 文件残留、进程已死；`start` 会自动清，或直接删该 pid 文件 |
| `homeMismatch: true` | hub 与 panel 不在同一 `AGENT_LINK_HOME`；停掉二者后带同一个 home 重启 |
| panel 起来但 UI 空 | 面板只读 `<home>`；确认 hub 与 panel 的 home 一致（status 里两行都打印 home） |
| Linux user 级 `daemon-reload` 失败 | 没有 user bus；换有免密 sudo 的账户装 system 级 |
| 日志在哪 | `$AGENT_LINK_HOME/log/{hub,panel}.log`；systemd 单元把 stdout/stderr 也追加到这里 |

### 4.1 项目绑 git 目录（只读）

面板「新建项目」先问项目名、再问代码目录（可留空）；填了就把绝对路径存进
`$AGENT_LINK_HOME/projects/<id>.json` 的 `gitPath`（普通文件夹会顺手 `git init`）。之后任务板项目头、
索引卡片、`/api/index` 的 `projects[].gitStatus`、`/api/provenance` 的 `project.gitStatus` 都显示
**项目可绑 git 目录，面板/API 显示分支与最近提交**（`分支 · 短提交 标题`，外加提交时间）：

- 只读探测：`git rev-parse --abbrev-ref HEAD` + `git log -1 --format=%h %s` / `--format=%ci`，**绝不 commit/checkout/改仓库**。
- 单次超时 3s；git 不在 PATH、目录不存在、不是文件夹、不是仓库、命令失败、超时都降级成
  `{available:false,reason}`（`no-git-path` / `path-not-found` / `not-a-directory` / `not-a-git-repo` /
  `git-not-found` / `git-timeout` / `git-error`），面板照原因显示，绝不崩面板。
- 空仓库（init 后没提交）算可用：`available:true, empty:true, commit:null`；分离 HEAD 给 `detached:true`。
- 代码目录填错不阻断建项目：`POST /api/task {action:"create-project"}` 仍 `ok:true`，只在 `warnings[]` 里提醒。

## 5. 客户端（桌面壳：实例选择 / 托盘 / 远端连接）

一句话：**`client.mjs` 是给人用的入口**——列实例、选一个、打开那个实例的面板；远端通道由它自己建 SSH 本地转发。
它不改 hub/panel 的读数据逻辑，只是一层壳 + 一个通道管理器。

```bash
node client.mjs                  # 起客户端（默认 127.0.0.1:8780；env CLIENT_PORT / deploy.json clientPort 可改）
# Windows 上 service.mjs start 会顺带把它拉起来（AGENT_LINK_CLIENT=0 可关；POSIX 默认不起）
```

### 5.1 实例清单从哪来

1. **`$AGENT_LINK_HOME/app-instances.json`（权威，人可编辑）**：写在里面的实例才「有面板可开」。
   首次启动/安装时若文件不存在，会从仓库的 `config/app-instances.example.json` 复制一份，
   并把 `local` 实例的面板/hub 端口换成本次安装端口；**文件已存在就绝不覆盖**。
2. **实例真源（只用来补登记信息）**：`AGENT_LINK_REGISTRY_DIR` → `app-instances.json` 的 `registrySource`
   → 仓库旁的 `reverse-20261101`（含 `instances.json` 或 `registries/*.json`）→ 最后退到
   `$AGENT_LINK_HOME/registry.json`（Agent 自注册表）。
   - 真源里的 `port` 是 **session-bridge 端口**，不是面板端口：客户端只对它做 TCP 轻探测，标「桥口在线/离线」。
   - 真源里多出来、但 `app-instances.json` 没配的实例，会以「登记项」列出并标「未配置面板」——
     **不会**假装能打开。要让它能开，就在 `app-instances.json` 里补一段（名字对齐即可）。

配置形状（与 `config/app-instances.example.json` 一致，`instances` 也可写成数组）：

```json
{
  "registrySource": "",
  "default": "linux",
  "instances": {
    "local": { "label": "本机 agent-link", "transport": "local",
               "panel": { "host": "127.0.0.1", "port": 8790 },
               "hub":   { "host": "127.0.0.1", "port": 8791 },
               "note":  "本机 dev 实例（非权威，仅供本机开发）" },
    "linux": { "label": "Linux 远端", "transport": "ssh", "autoConnect": true,
               "ssh": { "bin": "ssh", "target": "user@host" },
               "remote": { "panelPort": 8790, "hubPort": 8791 },
               "local":  { "panelPort": 28790, "hubPort": 28791 },
               "note":   "权威 hub + 项目树（agents 注册处）" }
  }
}
```

- `default`：没有历史选择时的默认实例；历史选择存在 `$AGENT_LINK_HOME/client-state.json` 的 `current`，
  点过「打开」就记住（下次页面会标「上次选的」）。**默认应指向远端权威实例**（示例是 `linux`）：
  权威 hub + 活树在 Linux（agents 注册处）；Windows 本机条目是客户端视图 + 可选 dev 实例，只读为主。
- `note`：人写的备注，客户端实例卡片原样显示（用来标「权威」/「本机 dev 实例（非权威）」），只走 textContent。
- `transport: "local"`：直接探测 `panel.host:panel.port` 的 `/api/index`，hub 再探一次 `/health`。
- `transport: "ssh"`：客户端自己起转发，见下。
- `ssh.args` 可选（数组模板，整体替换默认参数），可用占位符
  `{target}`、`{localPanelPort}`、`{remotePanelPort}`、`{localHubPort}`、`{remoteHubPort}`、`{fwdPanel}`、`{fwdHub}`；
  `ssh.extraArgs` 追加参数；`ssh.bin` 换 ssh 可执行文件（默认 `ssh`）。
- `autoConnect: true`：页面打开/菜单展开时如通道没连，按退避自动重连一次；不设则只在点「打开/重连」时连。

### 5.2 SSH 通道（远端实例）

默认参数（代码里逐字）：

```
ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=accept-new \
    -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ConnectTimeout=8 \
    -L 127.0.0.1:<local.panelPort>:127.0.0.1:<remote.panelPort> \
    -L 127.0.0.1:<local.hubPort>:127.0.0.1:<remote.hubPort> <ssh.target>
```

- **只绑 127.0.0.1**，不做公网映射；远端的 hub/panel 仍然是回环。
- 本机端口优先用配置/上次用过的；被占就临时挑一个空闲口（会写回 `client-state.json`）。
- 通道就绪判据：本地端口上 **HTTP 有响应**（哪怕 404）或 **TCP 能连上**——说明转发已建立；
  远端面板自身坏掉只会显示「不可达」，不会把通道误杀。
- 断开：ssh 退出的 `exit` 事件会把状态置 down、记录 `lastError`，按指数退避（5s→10s→…≤60s）等下次探测；
  点「重连」或再点「打开」会**强制**重连（不看退避）。
- 上一轮客户端被硬杀留下的 ssh：`client-state.json` 里记了 pid + 本机端口，下次连该实例时先核命令行
  （含 `-L 127.0.0.1:<port>:` 与 target）再认领/清理，**绝不盲杀陌生 ssh**。
  `service.mjs stop` 也会按同一份台账收拾自己那份隧道（`tunnels` 段会打印在 stop 输出里）。
- 日志：`$AGENT_LINK_HOME/log/tunnel-<实例名>.log`（ssh 的 stderr 都在这）。

### 5.3 HTTP 接口（客户端本地，只读 + 两个动作）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 客户端自身健康（`home`/`port`/`current`/`instanceCount`），`service.mjs` 用它做同一 home 断言 |
| GET | `/api/instances[?fresh=1]` | 实例列表 + 每个实例的在线/离线/不可达/未配置面板 + 面板地址 + 通道状态 + 面板里的 peers/messages 计数 |
| GET | `/api/status` | 给托盘/脚本的紧凑状态（`current` + 每实例 status/tunnel/panelUrl） |
| POST | `/api/connect` | `{"name":"linux"}`：按需建通道、探测，成功返回 `panelUrl` 并记住当前实例 |
| POST | `/api/tunnel` | `{"name":"linux","action":"restart"\|"stop"}`：手动重连/断开通道 |
| GET | `/open[?name=…]` | 302 到当前（或指定）实例的面板；失败 302 回 `/?notice=…` |
| GET | `/` `/app.js` `/style.css` | 实例列表页 |

`POST /api/connect` 与 `POST /api/tunnel` 属 L2：放行但写一条 `allow` 审计（`who:"client"`，`TREE_HOME/audit.jsonl`）。
探测语义（不做常驻轮询）：
- 每次请求当下探一次，同一实例 1.5s 内结果复用（`probeCache`）；`?fresh=1` 清缓存。
- 页面：打开/切回可见时刷新；可见时每 30s 轻刷一次；有「连接中」时 1.5s 补一次；页面隐藏即停。
- 托盘：不轮询；只在菜单展开、「状态」点击时查一次 `/api/status`。
- 结论口径：`online`=面板 `/api/index` 200 且 `ok:true`；`unreachable`=有 HTTP 响应但不是可用面板
  （或远端面板坏）；`offline`=连不上（ECONNREFUSED/超时）；`no-panel`=只在真源登记、没有面板地址。

### 5.4 托盘（`tray.ps1`）

- 启动方式：`powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File tray.ps1`
  （`start.vbs --tray` 用 `WshShell.Run(..., 0, False)` 拉起，无控制台窗口）。
- 菜单：**打开客户端（实例列表）** / **打开当前实例面板** / **状态** / **退出（停止服务）**；双击=打开客户端。
- 端口发现顺序：`-ClientPort` 参数 → `$AGENT_LINK_HOME/deploy.json` 的 `clientPort` →
  `client-state.json` 的 `port` → env `CLIENT_PORT` → 8780。
- 「状态」/菜单展开时才 `GET /api/status`，气泡里列每个实例的在线状态与通道状态。
- 「退出」= 托盘消失 + `wscript` 方式隐藏执行 `node service.mjs stop`（shutdown 语义：hub+panel+client+隧道一起停；
  下次登录计划任务会再拉起来）。
- 单实例：命名互斥体 `Local\agent-link-tray`，计划任务重复触发不会起第二个托盘。
- 托盘只核对自己这一份：`deploy.mjs uninstall` 按命令行里的 `<仓库>\tray.ps1` 绝对路径杀进程，不动别人的 PowerShell。

### 5.5 装上/卸掉（Windows）

```bash
node deploy.mjs install --hub-port 18891 --panel-port 18890 --client-port 8780
# 计划任务 AgentLink（登录 5s 后）→ wscript.exe "<仓库>\start.vbs" --tray
# 立即起一次并验收 hub /health、panel /api/index、client /api/health

node service.mjs status          # client 那行会显示 instances N / current X / 端点
node deploy.mjs status

node deploy.mjs uninstall        # 托盘退出 → 任务删除 → HKCU Run 清理 → 只停自己拉起的进程；数据保留
```

**端口被占时先换端口、别杀进程**：`install --hub-port … --panel-port … --client-port …`
（写进 `deploy.json`，`start.vbs`/托盘/`service.mjs` 都从那里读）。本机若已有别的面板/hub 占着
默认 8790/8791，装上时用非默认端口即可并存（两份数据目录可以相同，端口必须不同）。

### 5.6 客户端排障

| 现象 | 含义 / 处理 |
|---|---|
| 页面所有实例都「离线」，本机也不在线 | 本机服务没起：`node service.mjs status`；或面板端口与 `local.panel.port` 不一致（改配置或重装） |
| 远端「离线」且 tunnel `down` | 看 `log/tunnel-<name>.log`；确认 ssh 免密（`ssh -o BatchMode=yes user@host true`）、远端 agent-link 在跑 |
| 远端「不可达」（通道 up） | 转发通了、远端面板没响应：去远端 `node service.mjs status` / 看远端 `log/panel.log` |
| 「桥口在线」但没有「打开」按钮 | 这是真源登记项，只登记了 session-bridge 端口；在 `app-instances.json` 给它补 `panel` 才能看对话 |
| 装了但托盘不出现 | 看是否已有托盘（`Get-Process powershell` 里应有 `tray.ps1`）；单实例互斥体让第二个自动退出 |
| 退出托盘后服务还在 | 正常不会；检查 `node service.mjs status` 与 `service.mjs stop` 输出里的 `tunnel` 段 |
| 改了 `app-instances.json` 页面没变 | 点「刷新状态」（配置只在请求时读，不常驻监视） |

## 6. 跨机副本

Windows 正本在仓库里；Linux `~/agent-link` 是**独立部署副本**，改完正本要显式同步
（`scp service.mjs deploy.mjs mcp-http.mjs mcp-core.mjs tree.mjs tree-store.mjs link.mjs start.vbs install.cmd client.mjs tray.ps1` + `panel/`、`client/`、`config/`、skill 文档），
然后用 `sha12` 对表确认一致。不要在 Linux 上等它自己变。客户端（`client.mjs`）是 Windows 首发件，
Linux 副本不需要它（`AGENT_LINK_CLIENT` 默认关）。`tree.mjs` / `tree-store.mjs` / `mcp-core.mjs` 是活树三件套，
漏同步就只剩旧行为（`link_task_*` 不再写树）；同步完必须 `sudo systemctl restart agent-link-hub.service agent-link-panel.service`。

`start.vbs`（无黑窗启动器，`--tray` 时带托盘）、`install.cmd`（`deploy.mjs` 的转发壳，`--remove` 等价 `uninstall`）、
`tray.ps1`（托盘，菜单见 §5.4）都只是薄封装，**真正的启停/自启逻辑只在
`service.mjs` / `deploy.mjs` 里，实例选择/通道逻辑只在 `client.mjs` 里**——别在脚本里再写一套。

## 7. 项目树仓库（`TREE_HOME`，活树）

- 位置：`$AGENT_LINK_TREE_HOME`，默认 `$AGENT_LINK_HOME/project-tree`；`git init` 由第一次建树自己做，不需要预建。
- 内容三件：`tree.json`（结构化整棵树）+ `README.md`（自动生成缩进大纲）+ `entries.jsonl`（**活实录**，append-only）。
  每次建树一次 commit；**历史即版本树**；提交身份用 `-c user.name=agent-link -c user.email=agent-link@localhost`，不改全局 git 配置。
- 边界：这个仓库是唯一会被 `git add/commit` 的地方；agent-link 代码仓库只读（只 `rev-parse` / `log`）。
- **权威拓扑**：权威 hub + 活树在 **Linux**（agents 注册处）；Windows 那套（hub 18891 / panel 18890 / client 8780）
  是客户端视图 + 可选 dev 实例，写入只落本机 TREE_HOME、**非权威、仅供本机开发**。两边不自动同步，避免各自增长分叉。

### 7.1 活树：Agent 干一笔 → 树自己长 + git 提交

`link_task_add` / `link_task_update` / `link_project_create` / `link_iteration_add`（MCP 工具，`link.mjs` 同名子命令）是活树的写入口：

1. 往 `TREE_HOME/entries.jsonl` **追加一行**（`{id,parentId,type,title,status,assignee,createdBy,at,artifacts,action,provenance:{source:'agent',who,text}}`）；
   老行一个字节都不改，同 `id` 的 add/update 由建树折叠成"最后状态 + 全量事件"。
2. 重建 `tree.json` + `README.md`：三源合并 = registry.md 基线 + entries 活实录 + 内置 21 条自举；按 id 折叠，坏行跳过并计数（`tree.entries.bad`）。
3. `git -C TREE_HOME add -A && commit -m "work: <who> <action> <title>"` —— `git log --oneline` 就是真实迭代史。

- 写失败（TREE_HOME 不可写）：返回 `{ok:false,error:{code:"TREE_WRITE_FAILED",...}}`，**不抛、不拖垮 hub**。
- 重建/提交失败（目录只读、没装 git）：条目已写成功，响应里 `rebuilt:false` / `gitError` 如实标，不回滚。
- 单写者：hub 进程内 Promise 串行 + **跨进程文件锁** `TREE_HOME/.lock`（`tree-lock.mjs`）：
  `fs.openSync(p,"wx")` 独占创建，内容 `{pid,host,at}`；被占时读 pid 判活，本机死 pid 或超 30s 无心跳的残锁自动接管，
  默认重试 10 次（200ms×次数，预算约 11s）仍抢不到返回 `{ok:false,error:{code:"TREE_LOCKED"}}`（不抛）；
  持锁每 10s 心跳、`try/finally` 必释放、只删自己的锁。
  `git add/commit` 撞 `index.lock` 时短退避重试一次，仍失败按 `gitError` 如实返回。`.lock`/`*.tmp` 由 TREE_HOME 的 `.gitignore` 排除。
  两个 hub / 手工 CLI / 两台机器的同一个 TREE_HOME 不会同时 append。
- 面板：panel 用 `fs.watch` 盯 TREE_HOME，`tree.json` 一变就经 SSE 推新索引（`/api/index` 的 `tree.version`=size:mtime），
  前端按版本戳重取 `/api/tree`——新节点不用手动刷新。**事件驱动，无轮询。**

### 7.2 手动重建 / 只读核对

```bash
cd <agent-link 仓库>
node tree.mjs build            # 默认读 registry.md + entries.jsonl、写 $AGENT_LINK_HOME/project-tree 并提交
node tree.mjs build --json     # 机器可读（tree.json/README 的 bytes+sha256、commit 结果、解析统计）
node tree.mjs build --registry /path/to/registry.md --home /path/to/project-tree
node tree.mjs show             # 只打印大纲，不写盘
```

```bash
TREE_HOME=${AGENT_LINK_TREE_HOME:-$HOME/.agent-link/project-tree}
git -C "$TREE_HOME" log --oneline | head        # 每笔工作一个 work: 提交
git -C "$TREE_HOME" ls-tree -r HEAD
git -C "$TREE_HOME" show HEAD:tree.json
wc -l "$TREE_HOME/entries.jsonl"                # 活实录行数（append-only）
curl -s http://127.0.0.1:18890/api/tree | head -c 300
curl -s "http://127.0.0.1:18890/api/tree/git?node=<projectId>"
```

### 7.3 跨机：registry.md 只读副本 + 各机自己的活树

- registry.md 正本在 Windows 信任根（`~/Documents/Qoder/trust-mechanism-20261025/registry.md`）。
  Linux 上放一份**只读副本**（`/home/zhusheng/agent-link/registry.md`，`chmod 444`），由 systemd 单元的
  `Environment=AGENT_LINK_REGISTRY_MD=/home/zhusheng/agent-link/registry.md` 指过去——这样 Linux 活树也有全量历史基线，
  不是只有内置 21 条。**只读副本、单一真源在 Windows；不要两边各写真源。**
- 两台机器各有各的 `TREE_HOME`（`$AGENT_LINK_HOME/project-tree`），各自 append、各自提交，互不覆盖。
  **但权威只认 Linux 那棵**；Windows 本地树是 dev-only（本机开发用），不要把它当权威往上长。
- 同步副本：`scp registry.md oldzhusheng:/home/zhusheng/agent-link/registry.md && ssh oldzhusheng 'chmod 444 ~/agent-link/registry.md'`；
  改完副本后跑一次 `node tree.mjs build`（或重启 hub 后写一笔）让 Linux 的树带上基线。
- Linux `tree.json` 不存在时，面板会现算一份（`meta.source=built-in-memory`）；配好 `AGENT_LINK_REGISTRY_MD` 后重建即可看到全量。

### 7.4 排障

| 现象 | 原因 / 处理 |
|---|---|
| `link_task_add` 返回 `TREE_UNAVAILABLE` | 树模块加载失败（tree.mjs/tree-store.mjs 读不动）。hub 其余功能不受影响；看 hub 日志栈 |
| 返回 `TREE_WRITE_FAILED` | TREE_HOME 不可写（只读盘/权限/路径被文件占住）。修目录权限，条目没写进去 |
| 返回 `TREE_LOCKED` | 有另一个进程正在写（看 `.lock` 里的 pid/host；跨机器看 host）。等它写完重试；确认无写者才删 `.lock` |
| 返回 `rebuilt:false` / `gitError` | 条目写成功但重建或 git 失败（没装 git、仓库损坏）。修好后 `node tree.mjs build` 补一次 |
| 树里少了一笔 | 先 `wc -l entries.jsonl` 看行有没有落；再看 `tree.entries.bad`（坏行被跳过，行号可回查） |
| 面板不自动刷新 | 看 panel 是否 watch 到 TREE_HOME（面板启动后才 `mkdir` 的目录，访问一次 `/api/tree` 会补挂） |

## 8. 行动分级与人工授权（强制版）

> 实现在 `action-tier.mjs`。L≥3 **必须人工授权**才执行（不是 warn-only），L0–L2 放行但全部审计。

### 8.1 档位（与 `classification` 一一对应）

| 档 | 动作 | 处理 |
|---|---|---|
| L0 只读 | `link_health/onboard/peers/list/inbox/wait/project_list/task_list`；面板 GET（index/messages/provenance/tree/events/approvals）；`deploy status/access`；`service status`；`verify.mjs` | 放行 + `allow` 审计 |
| L1 本机写 | `link_register`；`link_task_add/update`；`link_project_create`；`link_iteration_add`；`POST /api/task`；`tree build` | 放行 + `allow` 审计 |
| L2 操作/连接 | `link_send`；`POST /api/send`；客户端 `/api/connect`、`/api/tunnel`；`service start/stop/restart`；router native send | 放行 + `allow` 审计 |
| L3 打断 | `link_interrupt` | **人工授权** |
| L4 装/卸 | `deploy install/uninstall` | **人工授权** |
| L5 预留 | 当前无暴露动作；未知/未分级动词自动落这里 | **人工授权（fail-closed）** |

`service start/stop/restart` 故意放 L2：修面板本身要先起服务，若也要求「先过面板授权」会死锁。真正高危的装/卸在 L4。

### 8.2 授权协议（approvalId 状态在 hub，不传 token）

1. Agent 调 L≥3 且没有有效 `approvalId` → hub 建待批准记录
   `{approvalId,verb,tier,argsHash,who,at,exp(默认 10 分钟),status:"pending",summary}`，审计一条 `pending`，
   返回 `{ok:false,error:{code:"NEEDS_APPROVAL",approvalId,tier,verb,note:"在面板批准后带 approvalId 重试"}}`；**动作未执行**。
2. 人：面板「授权」tab（`GET /api/approvals` 列 pending）→ `POST /api/approve {approvalId,decision:"approve"|"reject"}`；
   批准记 `by/at`，审计 `approved`；拒绝记 `rejected`。
3. Agent 带 `approvalId` 用**完全相同的参数**重试 → hub 校验：存在、approved、未过期、未用过、`argsHash` 一致 →
   **先标 used 再执行**（防并发重放）→ 审计 `executed`。
4. 拒绝/过期/重放/参数被改/未知 id → 结构化拒绝 `APPROVAL_DENIED / APPROVAL_EXPIRED / APPROVAL_USED / APPROVAL_MISMATCH / APPROVAL_UNKNOWN`，均不执行。

CLI L4：

```bash
node deploy.mjs install                 # 被拦：打印 approvalId + 10 分钟有效
# 人在面板批准
node deploy.mjs install --approval apv_xxx
```

`TREE_HOME/approvals.json` 存审批状态（原子写，同一把 `.lock`）；不存在/不可写时 L≥3 一律拒绝。

### 8.3 审计文件与哈希链校验

- 位置：`TREE_HOME/audit.jsonl`（默认 `$AGENT_LINK_HOME/project-tree/audit.jsonl`），append-only。
- 每行 `{seq,prevHash,hash,tier,verb,who,argsHash,decision,approvalId?,at,result?}`；
  `hash=sha256(prevHash+本行规范串)`；首行 `prevHash` 为 64 个 0；`decision ∈ pending|approved|rejected|allow|executed|error`。
- 校验（只读；被篡改/断链会给出 `line/reason`）：

```bash
TREE_HOME=${AGENT_LINK_TREE_HOME:-$HOME/.agent-link/project-tree}
node --input-type=module -e "
import { verifyAuditChain } from './action-tier.mjs';
console.log(JSON.stringify(verifyAuditChain({ home: process.argv[1] }), null, 2));
" "$TREE_HOME"
# 或 curl -s http://127.0.0.1:8790/api/approvals | jq .chain
```

- 与 tree 提交共用 `TREE_HOME/.lock`；`audit.jsonl` / `approvals.json` 在 TREE_HOME 的 git 历史里可查。
- 树内容（tree.json / README.md / entries.jsonl）不塞审计；写操作响应只挂 `tier` + `auditRef`。
- L0 只读在 TREE_HOME 还没建立时不会凭空造目录（保持「GET /api/tree 不写盘」契约），审计标 `AUDIT_NOT_INITIALIZED`；
  第一次 L1/L2/授权动作建立 TREE_HOME 后，只读也逐条入链。

### 8.4 故障语义（fail-closed）

| 故障 | L≥3 | L0–L2 |
|---|---|---|
| 分级/审批存储不可读/不可写 | 拒绝（`APPROVAL_STORE_*`），不执行 | 不受影响 |
| 审计写不进去 / 链断 / 末行哈希不符 | 拒绝（`AUDIT_*`），不执行 | 放行，响应里 `audit.ok=false` 如实报 |
| `exec` 抛错 | 审批已标 used，审计 `error`（不留下可重放的批准） | 返回结构化 `EXEC_FAILED`，审计 `allow` + `result.ok=false` |

### 8.5 诚实边界

授权闸防：误操作、无授权高危、留痕可查。
**不防**：恶意 Agent 直接脚本化调 `/api/approve`（这是协作模型，不是安全沙箱；真隔离需 harness/独立账号/网络隔离）。
**不覆盖**：raw shell —— 模型自带的 shell 工具不走 agent-link。所谓「强制」限定在 agent-link 暴露的 MCP 工具 / 面板 / CLI 入口；
绕过这些入口直接改文件或跑系统命令的，不在这道闸门范围内。

### 8.6 级联风险（发送类动词提档 + origin 追溯 + 防环）

一条"发消息"本身是 L2，但它会驱动对方 Agent 行动。对发送类动词（`link_send`、`panel.send`）做三件事：

1. **高危指令提档到 L3**：正文同时满足「明确指令信号」与「高危动作词」才提档——
   - 指令信号：`intent:"directive"`、或机器头 `[TASK]/[WAKE]/[REVIEW]/[ACCEPT]/[DELIVER]/[COORD]`、或高危词紧邻祈使词（请/帮我/去/执行/立即/马上/把…）、或高危词在句首。
   - 高危动作词：卸载/uninstall、删除、rm、格式化、推送/push、重启/restart、安装/install、提权/sudo、改配置、drop/truncate、清空、覆盖、remove、erase。
   - 普通聊天（如 `event push`、`你好`、`[TASK] 写个测试`）**不提档**，保持 L2；误判只多一次点击，不打断正常派单。
2. **origin 追溯**：Agent 发高危指令或触发 L≥3 时，参数里带 `origin`/`becauseOf`/`via`（如 `"msg #42 from linux"`）；该值进审批记录与 `NEEDS_APPROVAL` 响应，面板「授权」区显示「触发自 …」，人批准前能看到级联链。
3. **防环**：同一实例 10 分钟内发送超过阈值（默认 40，`AGENT_LINK_SEND_LIMIT` 可调）→ 拒绝并返回 `CASCADE_LOOP_SUSPECT`，提示核对是否 A→B→A 回环。

Agent 约定：发"让对方去做高危动作"的消息务必带 `intent:"directive"` 与 `origin`；收到 `NEEDS_APPROVAL` 把 `approvalId` 告诉人，批准后原参数 + `approvalId` 重试；不伪造、不自动轮询。