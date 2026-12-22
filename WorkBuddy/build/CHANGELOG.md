# 打包 / 修复记录

只记「怎么改的、为什么改」，方便下一版官方内核升级时照着复核。

## 5.11.8.8（当前）

| # | 现象 | 根因 | 改法 |
|---|---|---|---|
| 11 | 新会话发消息弹 `t.list is not a function`（老会话正常），诊断面板抓不到（这个错被 catch 后只弹 toast，不进 console） | 需要知道是哪个对象的 `list` 缺失；渲染层 `.list()` 调用点太多，靠猜无解 | `shim.js` 加 **list 探针**：在 `Object.prototype` 上挂非枚举 getter `list`，只有对象自身/原型链都没有 `list` 时才命中，命中即记录当时的调用栈到诊断面板；最多记 40 次后自动 `delete`，不长期污染运行时 |

## 5.11.8.7

| # | 现象 | 根因 | 改法 |
|---|---|---|---|
| 10 | 老会话发消息一律「抱歉，发生未知错误暂无响应」，底部横幅 400；`project:list` 失败；外观/资源接口全挂 | **daemon 的每一个外网请求都要先向宿主问"这条 URL 怎么走代理"**：`desktopHost:getEffectiveProxyMode` / `desktopHost:resolveProxy`。我们原来两个都回 `null`，daemon 抛出 `desktopHost:resolveProxy must return a PAC rule`，于是**所有域名请求全灭**（模型、项目、外观、MCP 全挂），渲染层拿不到模型目录 → 请求参数非法 → 400 | `server.mjs` 的 `onHostRequest`：`resolveProxy` → `'DIRECT'`、`getEffectiveProxyMode` → `'none'`、`applyProxySettings` → `{HTTP_PROXY:'',HTTPS_PROXY:'',NO_PROXY:''}`；日志里 `[PacRpc] request failed` / `[DomainHttp] ... FAIL` 应消失 |

## 5.11.8.6

| # | 现象 | 根因 | 改法 |
|---|---|---|---|
| 9 | 老会话里发消息，助手回「抱歉，发生未知错误暂无响应」，底部横幅「请求无效，请稍后重试 400」 | 400 是**服务端**判定请求参数不合法，前端只拿到了状态码，真实原因在响应体和 daemon 日志里 | `shim.js` 增加 `fetch` / `XMLHttpRequest` 拦截：非 2xx 时把 URL、状态码、响应体前 3KB 打进诊断面板；`server.mjs` 新增 `/_wb/diag?token=` 回吐 `daemon.log` 里的 error/warn/400 行，面板上加「拉日志」按钮一键拉取 |

## 5.11.8.5

| # | 现象 | 根因 | 改法 |
|---|---|---|---|
| 8 | 5.11.8.4 装后对话页发消息仍弹 `t.list is not a function`（页面在会话里、点发送后立即出现） | 静态只能确认这类错误来自某个「对象存在、但 `list` 方法不存在」的调用；渲染层 `.list(` 调用点有 20+ 处，截图无上下文无法唯一定位 | `shim.js` 加**诊断面板**：捕获 `window.onerror` / `unhandledrejection` / `console.error|warn`，左下角悬浮面板显示消息+堆栈，带「复制全部」；用来拿到唯一根因后再定点修 |

## 5.11.8.4

| # | 现象 | 根因 | 改法 |
|---|---|---|---|
| 6 | 界面弹 toast `t.list is not a function` | 渲染层多窗口管理（Office 服务 bootstrap、独立窗口、artifact 开新窗口）会调 `hostApi.windows.getSelf()` / `windows.list()`；`shim.js` 只给了单数 `window.getCurrentWindow`，`windows` 命名空间整体缺失，`list` 不存在即报此错 | `shim.js` 新增 `windows` 命名空间：`getSelf()` / `list()` 返回唯一的 `main-window`，另给 `open/focus/closeById/navigate/postMessage/getInitialPayload/consumeMessages/set|getSessionState/onOpened|onClosed|onMessage|onStateChanged` 等安全空实现 |
| 7 | 同上（预防性） | 渲染层还会碰 `wb.experts.custom.list()` 一类自建专家接口，桌面端 preload 本身也是 `notSupported` 兜底 | `shim.js` 新增 `experts` 命名空间（`custom` / `cloudSync` / `import` / `share` / `requirements`），列表返回空集合，避免整页崩溃 |

## 5.11.8.3（对应内核 5.11.8.45417984）

| # | 现象 | 根因 | 改法 |
|---|---|---|---|
| 1 | 应用中心装不上，提示「应用包不符合系统要求」 | `manifest` 的 `appname` 用了带点的 `icu.anlanas.workbuddy`，应用中心不接受 | 改为 `workbuddy`，同步 `cmd/*` 里的 `APP=`、`/var/apps/...` 路径、`ui/config` 的 `workbuddy.main` |
| 2 | 界面「关于」显示 5.6.2 | `adapter/shim.js` 里 `APP_VERSION` 是 5.6.2 时代留下的硬编码 | 改为 `5.11.8`，由 `/_wb/shim.js` 下发 |
| 3 | 设置 → 模型 打开即报 `Cannot read properties of undefined (reading 'ready')` | `localModels.getDeploymentPlan()` 返回 `{}`，渲染层直接取 `engine.ready` | 返回结构完整的空计划（`hardwareEligible:false` + `models:[]` + 完整 `engine`），另给 `ModelsSettingsPanel` 的渲染守卫加 `!t.engine` 判断 |
| 4 | 设置 → 数据导入 显示「网络异常 / 重新加载」 | 该面板是 `edge-sync` 扩展的 `taskImport`，依赖端到端设备配对（`wb-net` 原生引擎），浏览器模式下永远拿不到设备 | 删除 `resources/extensions/edge-sync/extension.json` 的 `ui.settings`，入口不再出现 |
| 5 | manifest 字段集与官方包不一致 | 少 `install_dep_apps` | 与官方 5.6.2.4 逐字段对齐；外层 tar 条目顺序也按官方（`app.tgz` 打头） |

冒烟结论：`daemon ready`、`/_wb/health` → `ready:true`、`extensions:startupFinished` 正常 dispatch、渲染层登录页正常、设置面板全部可打开。

## 5.11.8（上游基线）

见 `../README.md` 的「本版更新」。与桌面版的关键差异：`better-sqlite3` 被 `node:sqlite` 取代、daemon 输出改分帧协议、启动事件改名。

## 下次内核升级时按这个顺序核对

1. `main/daemon-app-server-entry.js` 是否还在原路径（`install_callback` 会校验）
2. daemon 的 stdio 协议有没有再变（看 `host-power-events.js` 里的 `writeDaemonStdioFrame`）
3. 启动事件名（`extensions:startupFinished` 是否会再改）
4. `preload/index.js` 新增了哪些 `window.workbuddyDesktop` 方法 → `shim.js` 补对应的安全空实现
5. `cli/vendor` 与 `native/` 下有没有新增架构相关的二进制（Windows 包移植时必须换成 linux 版）





