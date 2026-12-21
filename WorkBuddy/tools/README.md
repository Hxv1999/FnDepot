# tools —— 桌面版数据迁移

## 为什么可以合并（不用转换器）

桌面版和 NAS 版是同一个内核，数据目录与表结构完全一致：

| 内容 | 桌面版 `%USERPROFILE%\.workbuddy` | NAS `/var/apps/workbuddy/var/.workbuddy` |
|---|---|---|
| 会话台账 | `workbuddy.db` → `sessions` / `session_usage` / `workspaces` | 同 |
| **对话正文** | `projects/<cwd-slug>/<session-id>.jsonl` | 同 |
| 任务与计划步骤 | `tasks/<session-id>/N.json` | 同 |
| 产物索引 | `changes-index/`、`artifact-index/` | 同 |
| 记忆 | `memory/<uid>_memory.md` | 同 |
| 垃圾（不用搬） | `binaries/`(1.7G)、`plugins/`(316M)、`logs/`、`cache/`、`workspace/sessions/*/modify_backup`(3.2G) | — |

所以迁移＝**把上表内容增量补进 NAS**，而不是整目录覆盖。整目录覆盖会把 NAS 的登录态、设备身份、令牌一起冲掉。

## 流程（三步）

### 1. Windows：打包

```powershell
cd E:\GitHub\FnDepot\WorkBuddy\tools
.\pack-desktop-data.ps1                 # 全量（约 3–4 GB）
.\pack-desktop-data.ps1 -Mode slim      # 只要台账+记忆+任务（几 MB）
```

先退出桌面版 WorkBuddy（脚本会提醒；`-Force` 可跳过）。
脚本只读源目录，产物在桌面：`WorkBuddy-desktop-data-<日期>.zip`。

### 2. NAS：解压

```bash
mkdir -p /tmp/wb-desktop
unzip -o ~/WorkBuddy-desktop-data-20261221.zip -d /tmp/wb-desktop
```

### 3. NAS：合并

```bash
# 先看一眼会写什么
python3 /path/to/tools/merge-into-nas.py --source /tmp/wb-desktop --dry-run

# 先合文件（对话正文、任务、索引、记忆）
python3 /path/to/tools/merge-into-nas.py --source /tmp/wb-desktop

# 如果启动后列表里没有会话，再补台账（会自动备份 db）
python3 /path/to/tools/merge-into-nas.py --source /tmp/wb-desktop --mode db
# 或者一次做完
python3 /path/to/tools/merge-into-nas.py --source /tmp/wb-desktop --mode all

# 属主与重启
chown -R workbuddy:workbuddy /var/apps/workbuddy/var/.workbuddy
# 应用中心 → 启动 WorkBuddy
```

脚本做的事：

- 会话 id 是 UUID，两端天然不冲突，直接沿用原 id 插入；重复跑只补差集（幂等）
- 桌面端的 `user_id` 会被改写成 NAS 上已有会话的账号 id（`--user-id` 可指定）
- 会话 `cwd` 里的 `C:\...`、`C:/...` 会被改写成 `--workspace`（默认 `/var/apps/workbuddy/workspace`）
- 动 db 之前自动把目标库备份成 `workbuddy.db.bak.<时间戳>`
- `--dry-run` 只统计不落盘；`--overwrite` 才覆盖同名文件

## 注意事项

- **账号**：两端要登录**同一个账号**，否则云端会话看不到（本地会话直接读库，不受影响）。
- **会话里的绝对路径**：正文里提到的 `C:\Users\...` 文件引用在 NAS 上不存在，会话能读、附件点不开。
- **设备身份不搬**：`device-id`、`keyblob`、`edge-sync-mapping-v4.db` 属于这台机器的身份，脚本故意不包含，NAS 用自己的。
- **登录态不搬**：`security/`、`local_storage/` 里的 token 是设备+账号绑定的，搬过去也无效，重新登录即可。
- **回退**：db 有 `.bak.<时间戳>`；文件层面的新增都是「原来没有才写」，把新增的 `projects/<slug>/<id>.jsonl` 删掉即可复原。
- **升级不冲突**：数据在 `var/`，与安装包分离，后续升级 fpk 不会动它。

## 备选：整目录覆盖（不推荐）

只有在你确认 NAS 上还没登录、没有任何数据时才考虑：

```bash
# 停应用 → 备份 → 覆盖 → chown → 启动
cp -a /var/apps/workbuddy/var/.workbuddy{,.bak.$(date +%Y%m%d)}
unzip -o xxx.zip -d /var/apps/workbuddy/var/.workbuddy
chown -R workbuddy:workbuddy /var/apps/workbuddy/var/.workbuddy
```
