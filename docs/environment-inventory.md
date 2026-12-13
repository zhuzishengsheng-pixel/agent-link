# 环境清单（agent-link · 2026-11-22）

> **盘点口径（硬规矩）**：任何工具/运行时都要查三处——① `PATH`；② 用户级目录（如 `F:\tools`、`C:\Users\<用户>\AppData\Local\...`）；③ 仓库构建脚本/配置里的绝对路径引用。**只查 PATH 会误判**。本机 Rust 就是实例：不在 PATH，但 `F:\tools\rust` 可用且被构建脚本引用。

本文件记录 2026-11-22 现读事实；变化时先更新本文件再动手（见 `docs/work-discipline.md` §0）。

## 1. Rust

| 项 | 值 | 证据 | 发现方法 |
|---|---|---|---|
| 根目录 | `F:\tools\rust` | 目录存在（cargo/、rustup/ 两个子目录） | 用户级目录枚举 |
| rustup / cargo home | `F:\tools\rust\rustup` / `F:\tools\rust\cargo` | `tools/build-agent-link-timer.ps1` 的 `$RustHome`、`$cargoHome`、`$rustupHome` | 仓库构建脚本引用 |
| toolchain | `stable-x86_64-pc-windows-gnu` | `F:\tools\rust\rustup\toolchains\stable-x86_64-pc-windows-gnu` 存在 | 目录枚举 |
| rustc | `1.100.0 (0ef1bc386 2026-11-09)`，host `x86_64-pc-windows-gnu`，LLVM 23.1.5 | `RUSTUP_HOME=F:\tools\rust\rustup CARGO_HOME=F:\tools\rust\cargo F:\tools\rust\cargo\bin\rustc.exe -vV` | 直接执行 |
| PATH | **不在 PATH**（`rustc`、`cargo` 均 `command -v` 无结果） | `command -v rustc` / `command -v cargo` | PATH 检查 |
| 链接器 | `rust-lld.exe`（toolchain 自带） | `...\x86_64-pc-windows-gnu\lib\rustlib\x86_64-pc-windows-gnu\bin\rust-lld.exe` 存在；构建脚本设 `RUSTFLAGS=-C linker=<rust-lld>` | 构建脚本 + 文件枚举 |
| 构建产物 | `bin/agent-link-timer.exe` 285184 B，mtime 2026-11-21 22:06 | `ls -la bin/agent-link-timer.exe` | 文件元数据 |
| 构建入口 | `tools/build-agent-link-timer.ps1`：`cargo build --release --manifest-path native/agent-link-timer/Cargo.toml`，再复制到 `bin/` | 脚本第 2、9–19、23–24 行 | 读构建脚本 |

## 2. MSVC / Visual Studio 构建工具

| 项 | 值 | 证据 | 发现方法 |
|---|---|---|---|
| `cl` | **无** | `command -v cl` 无结果 | PATH 检查 |
| `link` | 仅 Git 自带 `/usr/bin/link`（33822 B，2025-11-18），**不是 MSVC linker** | `command -v link` + 文件元数据 | PATH 检查 |
| `vswhere` | **无** | PATH 无；`C:\Program Files (x86)\Microsoft Visual Studio\Installer\vswhere.exe` 不存在 | PATH + 固定路径检查 |
| Visual Studio 目录 | **无** | `C:\Program Files\Microsoft Visual Studio`、`C:\Program Files (x86)\Microsoft Visual Studio` 均不存在 | 固定路径检查 |

结论：本机没有 MSVC 工具链；Rust 构建依赖 GNU toolchain 自带的 `rust-lld`。

## 3. WebView2 Runtime

| 项 | 值 | 证据 | 发现方法 |
|---|---|---|---|
| 版本 | **159.0.4402.13** | `HKLM\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}` 的 `pv` = `159.0.4402.13` | `reg query` |
| 安装目录 | `C:\Program Files (x86)\Microsoft\EdgeWebView\Application\159.0.4402.13` | 目录存在（同级另有 SetupMetrics） | 目录枚举 |

## 4. Node.js

| 项 | 值 | 证据 | 发现方法 |
|---|---|---|---|
| 版本 | **v24.19.0** | `node -v` | 直接执行 |
| 可执行文件 | `C:\Program Files\nodejs\node.exe` | `node -p "process.execPath"` | 直接执行 |

## 5. Python

| 项 | 值 | 证据 | 发现方法 |
|---|---|---|---|
| 版本 | **3.14.4** | `python --version` | 直接执行 |
| 可执行文件 | `<USERPROFILE>\AppData\Local\Python\pythoncore-3.14-64\python.exe` | `python -c "import sys; print(sys.executable)"` | 直接执行 |

## 6. Java / Android SDK

| 项 | 值 | 证据 | 发现方法 |
|---|---|---|---|
| Java | **无** | `java` 不在 PATH；`JAVA_HOME` 未设置；`C:\Program Files\Java` 不存在 | PATH + env + 固定路径 |
| Android SDK | **无** | `adb` 不在 PATH；`ANDROID_HOME` / `ANDROID_SDK_ROOT` 未设置；`C:\Program Files\Android`、`%LOCALAPPDATA%\Android\Sdk` 不存在 | PATH + env + 固定路径 |

## 7. 复核办法

1. 先列 `PATH` 命中。
2. 再查用户级工具根（`F:\tools`、`%LOCALAPPDATA%` 等）。
3. 最后读仓库构建脚本/配置里的绝对路径。
4. 三项任一命中即不能写“未安装”；只有三处都没有证据时才写“本机未发现”，并注明检查范围与时刻。
5. 版本与路径一律现读；不引用旧快照当现状。