# 测试说明（agent-link）

## 硬规矩：测试用的 TEMP/TMP 必须位于所有已声明 agent roots 之外

跑测试时，`TEMP` / `TMP`（跨平台再加 `TMPDIR`）指向的目录**不得落在** `config/agent-roots.json` 声明的任何一个根之内，**包括 `ccwork-tmp`（`CC_work/tmp`）**。

本机当前 8 个声明根（以 `config/agent-roots.json` 为准）：

- `agent-link-repo`：`CC_work/agent-link`
- `ccwork-handover`：`CC_work/handover`
- `ccwork-tmp`：`CC_work/tmp` ← 最容易被误用成 TEMP 的一个
- `ccwork-reverse-20261101`：`CC_work/reverse-20261101`
- `agent-home`：`$AGENT_LINK_HOME`，未设置时 `~/.agent-link`
- `f-qoderwake`：`F:\QoderWake`
- `f-d-temp-archive-20261120`：`F:\D-Temp-archive-20261120`
- `g-d-archive-20261120`：`G:\D-archive-20261120`

## 为什么

`test/file-events.test.mjs` 的「不扫真实根」用例（[test/file-events.test.mjs:484](../test/file-events.test.mjs#L484)）会给 `fs` 的 `lstatSync/statSync/realpathSync/readdirSync/openSync/existsSync` 挂探针，断言记账期间**没有碰过任何一个真实声明根**。

测试夹具用 `os.tmpdir()` 建临时 home / 临时 roots 清单。如果 `TEMP/TMP` 在某个声明根之内（尤其是 `CC_work/tmp`），夹具本身就会落进真实根，探针会**正确地**拦下并报：

```
记账期间碰过真实声明根：<路径>
```

这时是环境口径问题，**不是** file-events 扫描逻辑坏了。**不要**据此改模块、放宽断言或把 `ccwork-tmp` 从清单里删掉。

## 怎么跑

先确认临时目录不在任何声明根内，再跑测试。

PowerShell（本机默认 TEMP 即符合）：

```powershell
$env:TEMP = "$env:LOCALAPPDATA\Temp"
$env:TMP  = $env:TEMP
node --test test/*.test.mjs
```

Git Bash / Linux：

```bash
TEMP=/tmp TMP=/tmp TMPDIR=/tmp node --test test/*.test.mjs
```

只想跑 file-events 时同样适用：

```bash
node --test test/file-events.test.mjs
```

## 排查顺序

1. 先打印 `node -e "console.log(os.tmpdir())"`，与 `config/agent-roots.json` 的解析结果逐项比对（含 `ccwork-tmp`）。
2. 若落在根内：改 `TEMP/TMP(/TMPDIR)` 后重跑，不要动测试与被测模块。
3. 只有确认临时目录已在所有声明根之外、问题仍复现，才按真实缺陷排查。