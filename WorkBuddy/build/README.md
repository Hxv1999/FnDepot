# build —— 自己从官方安装包重打一个 fpk

这个目录只放**可控的小文件**（适配层 + fpk 控制文件 + 打包脚本），不放任何二进制。
运行时（约 700 MB 的 `runtime/`、内置 Node.js）从腾讯官方安装包解出来，不进仓库。

```
build/
├── adapter/                适配层（替代 Electron 主进程的那一层）
│   ├── server.mjs          HTTP + WebSocket 服务、静态资源、daemon 桥
│   ├── shim.js             在浏览器里模拟 Electron preload 的 window.workbuddyDesktop
│   └── daemon-entry.cjs    设置 resourcesPath 后 require 官方 daemon 入口
├── fpk/                    安装包外壳：manifest、cmd/、wizard/、config/、ICON*.PNG
├── make-fpk.sh             组装脚本（Linux）
└── tools/unpack-asar.mjs   最小 asar 解包器（不依赖 npm 包）
```

## 第一步：把官方安装包解成 payload

在 Linux 上（x86_64 用 `linux-x64-deb`，arm64 用 `linux-arm64-deb`）：

```bash
# 1) 查最新版本号与下载地址
curl -s 'https://copilot.tencent.com/v2/update?platform=workbuddy-linux-x64-deb'
#    → {"version":"5.11.8.45417984", "url":"https://download.codebuddy.cn/...", "sha256":"..."}

# 2) 下载并校验
curl -L -o wb.deb '<上一步返回的 url>'
sha256sum wb.deb          # 与接口返回的 sha256 比对

# 3) 解包
dpkg-deb -x wb.deb x

# 4) 定位 resources 目录（不同版本层级可能不同，用 find 兜底）
RES="$(dirname "$(find x -name app.asar | head -1)")"
ls "$RES"                 # app.asar  app.asar.unpacked  runtime/  ...

# 5) 解 asar → payload/runtime
mkdir -p payload
node tools/unpack-asar.mjs "$RES/app.asar" payload/runtime "$RES/app.asar.unpacked"

# 6) 内置 Node.js（剥掉文档和头文件，省 ~60 MB）
mkdir -p payload/node
cp -a "$RES/runtime/node/bin" payload/node/
cp -a "$RES/runtime/node/lib" payload/node/
rm -rf payload/node/lib/node_modules/npm/docs

# 7) 官方 config（有这个目录就带上）
[ -d "$RES/config" ] && cp -a "$RES/config" payload/config
```

## 第二步：出包

```bash
chmod +x make-fpk.sh
./make-fpk.sh --payload ./payload --version 5.11.8.4
# → workbuddy-5.11.8.4-x86.fpk（脚本自动算 app.tgz 的 md5 回填 manifest 的 checksum）
```

产物校验（实际装机前建议做一遍）：

```bash
mkdir /tmp/chk && tar -xzf workbuddy-*.fpk -C /tmp/chk
md5sum /tmp/chk/app.tgz          # 必须等于 manifest 里的 checksum
tar -tzf workbuddy-*.fpk | head  # 首条目应是 app.tgz，与官方包一致
```

## 装机前的冒烟测试（不需要 NAS）

```bash
tar -xzf workbuddy-*.fpk -C /tmp/chk
mkdir -p /tmp/chk/app && tar -xzf /tmp/chk/app.tgz -C /tmp/chk/app
cd /tmp/chk/app/runtime
for d in cli resources node_modules main native preload renderer tencent-docs; do
  mkdir -p app.asar.unpacked && ln -sfn "../$d" "app.asar.unpacked/$d"
done
WB_APP_DIR=$PWD WB_RES_DIR=$PWD WB_DATA_DIR=/tmp/wb-data WB_PORT=28471 WB_TOKEN=tok123 \
  /tmp/chk/app/node/bin/node ../adapter/server.mjs &
sleep 20
curl -s 'http://127.0.0.1:28471/_wb/health?token=tok123'   # → {"ok":true,"ready":true}
```

## 适配层改了什么

| 位置 | 内容 |
|---|---|
| `server.mjs` | 用 HTTP + WS 替代 Electron 窗口；`/<token>/` 下发 cookie、`/_wb/ws` 桥接 daemon 的 MessagePort、`/_wb/shim.js` 注入前置脚本 |
| `shim.js` | 复刻 preload 暴露的 `window.workbuddyDesktop`（account / window / notification / localModels / performance 等），浏览器不支持的能力返回安全的空实现 |
| `daemon-entry.cjs` | 改 `process.resourcesPath` 后 require `<runtime>/main/daemon-app-server-entry.js` |
| 协议 | 5.11.x 起 `rpc-response` 走 `JSON(头)\x1f JSON(result)\n` 分帧，`parseDaemonLine()` 负责拆；其余方向仍是 NDJSON |
| 扩展 | 启动事件用 `extensions:startupFinished`（5.11 起 `extensions:activateByEvent` 已移除） |

## 已知差异 / 取舍

- **appname 用 `workbuddy`**：沿用上游的 `icu.anlanas.workbuddy`（带点）实测会被应用中心判「应用包不符合系统要求」，改为单段名后通过；安装路径因此变成 `/var/apps/workbuddy/`。
- **本地模型（`localModels`）**：桌面端靠本机推理引擎，NAS 上没有，部署计划返回 `hardwareEligible:false` 的空计划，界面自动隐藏该区块。
- **数据导入（从其他电脑导入）**：依赖端到端设备配对通道（`wb-net` 原生引擎 + 桌面主进程），浏览器模式下不可用，扩展 `edge-sync` 的 `ui.settings` 入口已移除。
- **`wb-net` 未初始化**：日志会有 `wb-net not initialized`，不影响对话、终端、文档等主流程。
- **签名**：本包为第三方未签名打包，装机以 SHA-256 为准。
