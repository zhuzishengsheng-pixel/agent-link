#!/usr/bin/env bash
# 编译 agent-link-core（Windows / MinGW）。
#
# 为什么不在仓库目录里直接编：MinGW 的 ld 打不开中文路径的输出文件
# （仓库路径含「自走棋项目文件-蔚蓝竹生idea」，会变成 \xd7\xd4... 乱码字节）。
# 所以源码复制到 ASCII 路径编译，产物再拷回 bin/。
#
# 依赖（都在 D 盘，不占 C 盘）：
#   gcc     /d/AgentCache/mingw64/bin/gcc.exe
#   cargo   /d/AgentCache/cargo/bin/cargo.exe
#   crates  ~/.cargo/config.toml 配了 rsproxy 镜像
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BUILD="/d/AgentCache/build/agent-link-core"
MINGW="/d/AgentCache/mingw64/bin"
CARGO_BIN="/d/AgentCache/cargo/bin"

export PATH="$MINGW:$CARGO_BIN:$PATH"
export CARGO_HOME="D:\\AgentCache\\cargo"

echo "== 同步源码到 ASCII 构建目录 =="
# 不用 rm -rf：那会触发批量删除审批（build 目录有 400+ 文件）。
# 覆盖式同步即可，target/ 留着还能走增量编译。
mkdir -p "$BUILD"
cp -r "$REPO/native/agent-link-core/." "$BUILD/"

echo "== 编译 =="
cd "$BUILD"
cargo build --release

echo "== 回收产物与锁文件 =="
cp "$BUILD/target/release/agent-link-core.exe" "$REPO/bin/"
cp "$BUILD/Cargo.toml" "$REPO/native/agent-link-core/Cargo.toml"
cp "$BUILD/src/main.rs" "$REPO/native/agent-link-core/src/main.rs"
cp "$BUILD/Cargo.lock" "$REPO/native/agent-link-core/Cargo.lock" 2>/dev/null || true

ls -la "$REPO/bin/agent-link-core.exe" | awk '{print "产物:", $5, "bytes"}'
echo "== 完成后请跑：node usage/collect.mjs 与 bin/agent-link-core.exe usage collect --json 做逐字段比对 =="
