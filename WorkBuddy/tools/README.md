# tools —— 桌面版数据迁移

## 为什么能直接搬

桌面版 WorkBuddy 和 NAS 版是**同一个应用内核**，数据目录结构完全一致：

| | Windows 桌面版 | fnOS NAS 版 |
|---|---|---|
| 数据根 | `%USERPROFILE%\.workbuddy` | `/var/apps/workbuddy/var/.workbuddy` |
| 台账库 | `workbuddy.db`（SQLite，WAL 模式） | 同 |
| 会话内容 | `workspace/sessions/<id>/` | 同 |
| 记忆 / 任务 / 技能 | `memory/`、`tasks/`、`skills/` | 同 |
| 项目文件 | `projects/`、`blobs/`、`artifact-index/` | 同 |

所以不需要改库、不需要写转换器，**整目录搬过去即可**。要排除的只有：`binaries/`（1.7 GB 的 CLI 二进制，NAS 版自带）、`plugins/`（会自己下载）、`logs/`、`cache/`。

## 一、在 Windows 上打包

```powershell
cd E:\GitHub\FnDepot\WorkBuddy\tools
.\pack-desktop-data.ps1              # 全量：数据库 + 会话 + 项目 + 附件（约 3–4 GB）
.\pack-desktop-data.ps1 -Mode slim   # 精简：数据库 + 记忆 + 任务 + 技能（几十 MB）
```

执行前**先退出桌面版 WorkBuddy**（脚本会提醒），否则 WAL 里正在写的事务可能丢。
脚本只读源目录，产物是桌面上的 `WorkBuddy-desktop-data-<日期>.zip`。

## 二、在 NAS 上落盘

```bash
# 1) 应用中心 → WorkBuddy → 停止
# 2) 备份现有数据（一定做，能回退）
cp -a /var/apps/workbuddy/var/.workbuddy /var/apps/workbuddy/var/.workbuddy.bak.$(date +%Y%m%d)

# 3) 把 zip 传上去（飞牛文件管理器拖进任意目录，或用 scp）
cd /var/apps/workbuddy/var/.workbuddy
unzip -o /path/to/WorkBuddy-desktop-data-20261221.zip

# 4) 属主修正（应用以 workbuddy 用户跑）
chown -R workbuddy:workbuddy /var/apps/workbuddy/var/.workbuddy

# 5) 应用中心 → 启动
```

打开应用后看两处：会话列表里有没有桌面端的对话、`记忆与进化` 里的条目在不在。

## 三、注意事项

- **账号**：桌面端和 NAS 端要登录**同一个账号**，否则 App 里看不到对方的云端会话（本地会话直接读库，不受影响）。
- **会话里引用的绝对路径**：桌面端 `C:\Users\...` 的路径在 NAS 上不存在，文件引用会失效，会话正文本身不受影响。
- **token 与设备身份**：`device-id`、`keyblob`、`edge-sync-mapping-v4.db` 属于设备身份，跨设备搬会冲突，脚本**故意不包含**它们，NAS 端会用自己的。
- **回退**：把 `.workbuddy.bak.<日期>` 换回来即可。
- **升级不冲突**：数据在 `var/`，与应用文件分开，后续升级 fpk 不会动它。
