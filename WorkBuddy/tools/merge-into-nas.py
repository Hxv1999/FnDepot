#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
把 Windows 桌面版 WorkBuddy 的数据合并进 NAS 上的 WorkBuddy（fnOS 版）。

和「整目录覆盖」的区别：
  * 不覆盖 NAS 上已有的登录态、设备身份、配置
  * 只增量补齐「会话正文 / 任务步骤 / 索引 / 记忆」，会话 id 不重复
  * 桌面端的 Windows 路径会被改写成 NAS 的工作区路径，避免会话打开即报路径不存在

数据结构对应关系（两端同构）：
  workbuddy.db                      会话台账（sessions / session_usage / workspaces）
  projects/<cwd-slug>/<session>.jsonl   会话正文（消息流）
  tasks/<session>/N.json            任务与计划步骤
  changes-index/ artifact-index/    会话产物索引
  memory/<uid>_memory.md            记忆

用法（在 NAS 上执行）：
  python3 merge-into-nas.py --source /tmp/wb-desktop --dry-run     # 先看会写什么
  python3 merge-into-nas.py --source /tmp/wb-desktop               # 只合并文件（默认）
  python3 merge-into-nas.py --source /tmp/wb-desktop --mode db     # 只补数据库台账
  python3 merge-into-nas.py --source /tmp/wb-desktop --mode all    # 两者都做

  --target      默认 /var/apps/workbuddy/var/.workbuddy
  --workspace   默认 /var/apps/workbuddy/workspace（会话 cwd 重写到这里）
  --user-id     目标账号 id；不填则自动取目标库里出现最多的 user_id
  --overwrite   已存在的同名文件也覆盖（默认跳过）
"""

import argparse
import os
import shutil
import sqlite3
import sys
import time

DEFAULT_TARGET = '/var/apps/workbuddy/var/.workbuddy'
DEFAULT_WORKSPACE = '/var/apps/workbuddy/workspace'

# (表名, 主键列)
DB_TABLES = [
    ('sessions', 'id'),
    ('session_usage', 'session_id'),
    ('workspaces', 'path'),
]

FILE_DIRS = ['projects', 'tasks', 'changes-index', 'artifact-index']


def log(msg=''):
    print(msg, flush=True)


def is_windows_path(p):
    if not p:
        return False
    return (len(p) > 1 and p[1] == ':') or p.startswith('\\\\') or '\\' in p


def table_cols(conn, schema, table):
    rows = conn.execute(f'PRAGMA {schema}.table_info("{table}")').fetchall()
    return [r[1] for r in rows]


def detect_user_id(conn):
    try:
        row = conn.execute(
            'SELECT user_id, COUNT(*) n FROM sessions WHERE user_id IS NOT NULL GROUP BY 1 ORDER BY n DESC LIMIT 1'
        ).fetchone()
        return row[0] if row else None
    except sqlite3.Error:
        return None


def merge_db(source_db, target_db, workspace_root, user_id, dry_run):
    if not os.path.isfile(source_db):
        log(f'   ! 源库不存在：{source_db}')
        return
    if not os.path.isfile(target_db):
        log(f'   ! 目标库不存在：{target_db}')
        return

    if not dry_run:
        backup = f'{target_db}.bak.{time.strftime("%Y%m%d-%H%M%S")}'
        shutil.copy2(target_db, backup)
        log(f'   备份目标库 → {backup}')

    conn = sqlite3.connect(target_db)
    conn.execute(f"ATTACH DATABASE ? AS src", (source_db,))
    try:
        for table, pk in DB_TABLES:
            src_cols = table_cols(conn, 'src', table)
            dst_cols = table_cols(conn, 'main', table)
            cols = [c for c in src_cols if c in dst_cols]
            if not cols or pk not in cols:
                log(f'   - {table}: 结构不匹配，跳过')
                continue

            col_sql = ', '.join(f'"{c}"' for c in cols)
            placeholders = ', '.join('?' * len(cols))
            total = conn.execute(f'SELECT COUNT(*) FROM src."{table}"').fetchone()[0]
            rows = conn.execute(
                f'SELECT {col_sql} FROM src."{table}" s '
                f'WHERE s."{pk}" IS NOT NULL AND s."{pk}" NOT IN (SELECT "{pk}" FROM main."{table}")'
            ).fetchall()

            log(f'   - {table}: 源 {len(rows)} 行待写入（共 {total} 行）')
            if dry_run or not rows:
                continue

            # 先取全再插，避免 INSERT..SELECT 边插边读同表
            conn.executemany(
                f'INSERT INTO main."{table}" ({col_sql}) VALUES ({placeholders})', rows
            )

        # 归属账号：桌面端的 user_id 在 NAS 上不存在，统一改成目标账号
        if user_id and not dry_run:
            n = conn.execute('UPDATE sessions SET user_id = ? WHERE user_id IS NULL OR user_id != ?', (user_id, user_id)).rowcount
            log(f'   - sessions.user_id → {user_id}（涉及 {n} 行）')

        # 路径：C:\... / C:/... → NAS 工作区
        if not dry_run:
            rows = conn.execute('SELECT id, cwd FROM sessions').fetchall()
            fixed = 0
            for sid, cwd in rows:
                if is_windows_path(cwd):
                    conn.execute('UPDATE sessions SET cwd = ? WHERE id = ?', (workspace_root, sid))
                    fixed += 1
            log(f'   - 会话 cwd 重写到 {workspace_root}（{fixed} 行）')

        if not dry_run:
            conn.commit()
        else:
            conn.rollback()
    finally:
        conn.close()


def copy_tree(src_root, dst_root, dry_run, overwrite, stats):
    for dirpath, dirnames, filenames in os.walk(src_root):
        rel = os.path.relpath(dirpath, src_root)
        dst_dir = dst_root if rel == '.' else os.path.join(dst_root, rel)
        # 备份快照/日志/依赖目录一律不搬
        dirnames[:] = [d for d in dirnames if d not in ('modify_backup', '.modify_backup_meta', 'logs', 'cache', 'node_modules')]
        if not filenames:
            continue
        if not dry_run:
            os.makedirs(dst_dir, exist_ok=True)
        for name in filenames:
            src = os.path.join(dirpath, name)
            dst = os.path.join(dst_dir, name)
            if os.path.exists(dst) and not overwrite:
                stats['skip'] += 1
                continue
            stats['copy'] += 1
            stats['bytes'] += os.path.getsize(src)
            if not dry_run:
                shutil.copy2(src, dst)


def merge_memory(src_mem, dst_mem, user_id, dry_run, stats):
    if not os.path.isdir(src_mem):
        return
    os.makedirs(dst_mem, exist_ok=True) if not dry_run else None
    for name in os.listdir(src_mem):
        if not name.endswith('_memory.md'):
            continue
        src = os.path.join(src_mem, name)
        dst_name = f'{user_id}_memory.md' if user_id else name
        dst = os.path.join(dst_mem, dst_name)
        text = open(src, encoding='utf-8', errors='ignore').read().strip()
        if not text:
            continue
        if not os.path.exists(dst):
            stats['copy'] += 1
            stats['bytes'] += len(text.encode('utf-8'))
            if not dry_run:
                shutil.copy2(src, dst)
            continue
        old = open(dst, encoding='utf-8', errors='ignore').read()
        if text in old:
            stats['skip'] += 1
            continue
        stats['copy'] += 1
        if not dry_run:
            with open(dst, 'a', encoding='utf-8') as f:
                f.write(f'\n\n<!-- imported from desktop {time.strftime("%Y-%m-%d %H:%M")} -->\n')
                f.write(text + '\n')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--source', required=True, help='桌面端数据目录（解压后的 .workbuddy 内容）')
    ap.add_argument('--target', default=DEFAULT_TARGET)
    ap.add_argument('--workspace', default=DEFAULT_WORKSPACE)
    ap.add_argument('--mode', choices=['files', 'db', 'all'], default='files')
    ap.add_argument('--user-id', dest='user_id', default=None)
    ap.add_argument('--overwrite', action='store_true')
    ap.add_argument('--dry-run', action='store_true')
    args = ap.parse_args()

    src = os.path.abspath(args.source)
    dst = os.path.abspath(args.target)
    if not os.path.isdir(src):
        sys.exit(f'源目录不存在：{src}')
    if not os.path.isdir(dst):
        sys.exit(f'目标目录不存在：{dst}（NAS 上应先安装并启动过一次 WorkBuddy）')

    log(f'源   : {src}')
    log(f'目标 : {dst}')
    log(f'模式 : {args.mode}{"（dry-run，不写入）" if args.dry_run else ""}')

    user_id = args.user_id
    target_db = os.path.join(dst, 'workbuddy.db')
    if not user_id and os.path.isfile(target_db):
        try:
            c = sqlite3.connect(target_db)
            user_id = detect_user_id(c)
            c.close()
        except sqlite3.Error:
            pass
    if user_id:
        log(f'账号 : {user_id}')
    else:
        log('账号 : 未检测到（目标库还没有会话），user_id 保持原值')

    stats = {'copy': 0, 'skip': 0, 'bytes': 0}

    if args.mode in ('db', 'all'):
        log('\n[1/2] 合并数据库台账')
        merge_db(os.path.join(src, 'workbuddy.db'), target_db, args.workspace, user_id, args.dry_run)
    else:
        log('\n[1/2] 跳过数据库（mode=files）')

    if args.mode in ('files', 'all'):
        log('\n[2/2] 合并文件')
        for d in FILE_DIRS:
            s = os.path.join(src, d)
            if not os.path.isdir(s):
                log(f'   - {d}: 源里没有，跳过')
                continue
            before = stats['copy']
            copy_tree(s, os.path.join(dst, d), args.dry_run, args.overwrite, stats)
            log(f'   - {d}: 新增 {stats["copy"] - before} 个文件')
        merge_memory(os.path.join(src, 'memory'), os.path.join(dst, 'memory'), user_id, args.dry_run, stats)

    log('')
    log(f'完成：待写入 {stats["copy"]} 个文件（{stats["bytes"] / 1048576:.1f} MB），跳过已存在 {stats["skip"]} 个')
    if args.dry_run:
        log('这是 dry-run，没有改动任何文件。去掉 --dry-run 再跑一次。')
    else:
        log('接着：chown -R workbuddy:workbuddy ' + dst + '，然后在应用中心启动 WorkBuddy。')
        log('如果启动后会话列表里看不到，再跑一次 --mode db（文件先到、台账后补，顺序不能反）。')


if __name__ == '__main__':
    main()
