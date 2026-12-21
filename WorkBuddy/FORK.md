# 本 Fork 说明（Hxv1999/FnDepot）

上游是 [Kasbuky-sudo/FnDepot](https://github.com/Kasbuky-sudo/FnDepot)。这里记录**本 fork 相对上游的改动**，方便对自己这版打包负责。

## 目录

```
WorkBuddy/
├── README.md          上游文档（安装、登录、令牌、限制）——保留原样
├── FORK.md            本文件：fork 改了什么、怎么自行出包
├── icons/             应用图标
├── build/             可复现的打包套件（适配层 + fpk 外壳 + 脚本）
│   ├── adapter/       server.mjs / shim.js / daemon-entry.cjs（已打补丁的版本）
│   ├── fpk/           manifest、cmd/、wizard/、config/、ICON*.PNG
│   ├── make-fpk.sh    组装脚本
│   ├── CHANGELOG.md   每处修复的根因与改法
│   └── tools/         unpack-asar.mjs（asar 解包器）
└── tools/             桌面版数据迁移（pack-desktop-data.ps1）
```

## 相对上游 5.11.8 的差异（对应 v5.11.8.1 → v5.11.8.3）

1. **appname 改为 `workbuddy`**（上游为带点的 `icu.anlanas.workbuddy`）。带点包在应用中心实测被判「应用包不符合系统要求」，装不上；改单段名后通过。安装路径、网关前缀、`ui/config` 键名同步修改。
2. **修正界面版本号**：`shim.js` 的 `APP_VERSION` 由 5.6.2 改为 5.11.8，避免「关于」与实际内核不符。
3. **修复「设置 → 模型」崩溃**：`localModels.getDeploymentPlan()` 返回结构完整的空计划，渲染层守卫补 `!t.engine`。
4. **移除「设置 → 数据导入」入口**：`edge-sync` 扩展的 `ui.settings.taskImport` 依赖端到端设备配对，浏览器模式下只会显示网络异常。
5. **manifest 字段集与官方 5.6.2.4 对齐**（补 `install_dep_apps`），外层 tar 条目顺序按官方（`app.tgz` 打头）。

细节和「下次升级内核要核对什么」见 [`build/CHANGELOG.md`](build/CHANGELOG.md)。

## 自己出包

见 [`build/README.md`](build/README.md)：从官方 deb 解出 payload（约 700 MB，不入库）→ `make-fpk.sh` 组装 → 冒烟测试 → 装机。

## 桌面版数据迁移

见 [`tools/README.md`](tools/README.md)：两边数据目录同构，整目录搬即可。

## 已知限制（与上游一致 + 本 fork 新增）

- 依赖桌面 Chromium / 本机推理引擎的功能（浏览器自动化、本地模型）在纯 NAS 环境不可用；本地模型界面已隐藏。
- 数据导入（跨设备）不可用，入口已隐藏。
- 日志可能出现 `wb-net not initialized`，不影响主流程。
