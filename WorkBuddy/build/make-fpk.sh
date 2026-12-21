#!/bin/bash
# make-fpk.sh —— 把「官方 Linux 运行时 + 适配层」组装成飞牛 fnOS 的 fpk 安装包
#
# 用法（在 Linux 上执行，需要 bash / tar / md5sum）：
#   ./make-fpk.sh --payload /path/to/payload --version 5.11.8.3
#
# payload 目录结构（由官方 deb 解包得到，见 README.md「第一步」）：
#   payload/
#     runtime/            <- app.asar 解包后的内容（main/ renderer/ cli/ node_modules/ resources/ ...）
#     node/bin/node       <- 官方自带 Node.js（resources/runtime/node，剥掉 include/share/docs）
#     config/             <- 官方 resources/config（若官方包没有可省略）
#     ui/                 <- 适配层自带的桌面入口配置（可选）
#
# 脚本负责：拷入 build/adapter → 打 app.tgz → 计算 md5 → 回填 manifest 的 version/checksum
#           → 按官方条目顺序打外层 fpk。
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
PAYLOAD=""
VERSION=""
OUT=""

while [ $# -gt 0 ]; do
    case "$1" in
        --payload) PAYLOAD="$2"; shift 2 ;;
        --version) VERSION="$2"; shift 2 ;;
        --out)     OUT="$2";     shift 2 ;;
        -h|--help) sed -n '1,20p' "$0"; exit 0 ;;
        *) echo "未知参数: $1" >&2; exit 2 ;;
    esac
done

[ -n "$PAYLOAD" ] || { echo "缺少 --payload" >&2; exit 2; }
[ -d "$PAYLOAD" ] || { echo "payload 不存在: $PAYLOAD" >&2; exit 2; }
[ -n "$VERSION" ] || VERSION="$(awk -F'=' '/^version/{gsub(/[ \t]/,"",$2);print $2}' "$HERE/fpk/manifest")"
[ -n "$OUT" ] || OUT="$PWD/workbuddy-$VERSION-x86.fpk"

# ---------- 1. 完整性检查 ----------
for f in runtime/main/daemon-app-server-entry.js runtime/renderer/index.html runtime/package.json; do
    [ -e "$PAYLOAD/$f" ] || { echo "payload 缺少 $f" >&2; exit 1; }
done
[ -x "$PAYLOAD/node/bin/node" ] || { echo "payload 缺少可执行 node/bin/node" >&2; exit 1; }
[ -f "$HERE/adapter/server.mjs" ] || { echo "缺少 build/adapter/server.mjs" >&2; exit 1; }

# ---------- 2. 装配 app.tgz 的内容 ----------
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

cp -a "$PAYLOAD/." "$STAGE/"
cp -a "$HERE/adapter" "$STAGE/adapter"
chmod 755 "$STAGE/adapter/server.mjs" "$STAGE/adapter/daemon-entry.cjs" 2>/dev/null || true

# daemon 通过 <resourcesPath>/app.asar.unpacked 解析内置资源，保留 Electron 原始布局
mkdir -p "$STAGE/runtime/app.asar.unpacked"
for d in cli resources node_modules main native preload renderer tencent-docs; do
    [ -d "$STAGE/runtime/$d" ] || continue
    link="$STAGE/runtime/app.asar.unpacked/$d"
    { [ -e "$link" ] || [ -L "$link" ]; } || ln -s "../$d" "$link"
done

# 官方源码里被 fnpack 抹掉的执行位
find "$STAGE/runtime/cli" -type f \
    \( -name codebuddy -o -name cbc-prewarm -o -name codebuddy-lowmem -o -name rg \
       -o -name sandbox-center -o -name sandbox-cli -o -name sandbox-cli-gc \
       -o -name betterleaks -o -name wb-bridge -o -name codebuddy-toybox-dispatch \
       -o -path '*/linux-x64' -o -path '*/linux-arm64' \) \
    -exec chmod 755 {} + 2>/dev/null || true

APP_TGZ="$STAGE/../app.tgz"
tar -czf "$APP_TGZ" -C "$STAGE" .
CHECKSUM="$(md5sum "$APP_TGZ" | awk '{print $1}')"

# ---------- 3. 回填 manifest ----------
PKG="$(mktemp -d)"
trap 'rm -rf "$STAGE" "$PKG"' EXIT
cp -a "$HERE/fpk/." "$PKG/"
chmod 755 "$PKG"/cmd/* 2>/dev/null || true
sed -i -E "s/^version([ \t]*)=.*/version\1= $VERSION/; s/^checksum([ \t]*)=.*/checksum\1= $CHECKSUM/" "$PKG/manifest"

# ---------- 4. 按官方条目顺序打外层包 ----------
cp "$APP_TGZ" "$PKG/app.tgz"
( cd "$PKG" && tar -czf "$OUT" app.tgz cmd config ICON.PNG ICON_256.PNG manifest wizard )

echo "OK  $OUT"
echo "    app.tgz md5 = $CHECKSUM"
ls -l "$OUT"
sha256sum "$OUT"
