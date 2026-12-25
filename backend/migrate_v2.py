"""v1（state 表一行 JSON）→ v2（实体分表）升级。

在 db._upgrade(path, 1) 里调用：读旧库 → 建临时 v2 库 → 搬数据 → 校验 → 替换。
旧库文件留一份 ``postmax.db.v1`` 作为回滚点（成功替换后仍保留，下次升级覆盖）。
"""
from __future__ import annotations

import os
import sqlite3
import time

from . import db
from .repo import common


def _table_names(conn) -> set[str]:
    return {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def _prefs_value(value) -> str:
    return db.dumps(value)


def upgrade_db(path: str) -> dict:
    """把 v1 库原地升级到 v2。返回迁移统计（给日志/测试用）。"""
    old_path = path
    tmp = path + '.v2.migrating'
    for suffix in ('', '-wal', '-shm'):
        try:
            os.remove(tmp + suffix)
        except OSError:
            pass

    src = sqlite3.connect(old_path, timeout=10.0)
    src.row_factory = sqlite3.Row
    stats = {'projects': 0, 'requests': 0, 'plans': 0, 'environments': 0,
             'history': 0, 'historyDropped': 0, 'planRuns': 0, 'planRunsDropped': 0,
             'captureRecords': 0, 'captureDropped': 0}
    try:
        old_meta = {}
        if 'meta' in _table_names(src):
            for row in src.execute('SELECT key, value FROM meta'):
                old_meta[row['key']] = row['value']
        state = {}
        if 'state' in _table_names(src):
            for row in src.execute('SELECT key, value FROM state'):
                state[row['key']] = db.loads(row['value'], None)

        dst = sqlite3.connect(tmp)
        dst.row_factory = sqlite3.Row
        try:
            dst.execute('PRAGMA journal_mode = DELETE')
            for statement in db.DDL.split(';'):
                if statement.strip():
                    dst.execute(statement)
            dst.execute('PRAGMA user_version = 2')
            dst.execute('PRAGMA foreign_keys = ON')

            old_rev = 0
            try:
                old_rev = int(old_meta.get('revision') or 0)
            except (TypeError, ValueError):
                old_rev = 0
            created = 0
            try:
                created = int(old_meta.get('created_at') or 0)
            except (TypeError, ValueError):
                created = 0
            db.meta_set(dst, 'revision', old_rev)
            db.meta_set(dst, 'change_seq', old_rev)
            db.meta_set(dst, 'store_version', db.config.SCHEMA_VERSION)
            db.meta_set(dst, 'state_updated_at', old_meta.get('state_updated_at') or 0)
            db.meta_set(dst, 'created_at', created or db.now_ms())
            db.meta_set(dst, 'migrated_from', db.dumps({'from': 'v1', 'at': db.now_ms()}))
            # 让下一条 changes.seq 接着旧 revision 往上走，避免与旧客户端手里的号撞车
            if old_rev > 0:
                dst.execute("INSERT INTO sqlite_sequence(name, seq) VALUES('changes', ?)", (old_rev,))

            # ---- 主数据 ----
            projects = state.get('projects')
            projects = projects if isinstance(projects, list) else []
            for project in projects:
                if isinstance(project, dict) and project.get('id'):
                    clean_p = common.sanitize_project_tree(project)
                    common.insert_project_tree(dst, clean_p)
                    stats['projects'] += 1
                    stats['requests'] += len(clean_p['requests'])
                    stats['plans'] += len(clean_p['plans'])
            envs = state.get('environments')
            envs = envs if isinstance(envs, list) else []
            for env in envs:
                if isinstance(env, dict) and env.get('id') and env.get('projectId'):
                    common.insert_environment(dst, env)
                    stats['environments'] += 1
            prefs = {
                'activeEnvId': state.get('activeEnvId') if isinstance(state.get('activeEnvId'), str) else '',
                'activeUserId': state.get('activeUserId') if isinstance(state.get('activeUserId'), str) else '',
                'settings': state.get('settings') if isinstance(state.get('settings'), dict) else {},
            }
            for key, value in prefs.items():
                dst.execute(
                    'INSERT INTO prefs(key, value, updated_at) VALUES(?, ?, ?)',
                    (key, _prefs_value(value), db.now_ms()),
                )
            unknown = {}
            for key, value in state.items():
                if key not in ('projects', 'environments', 'activeEnvId', 'activeUserId', 'settings'):
                    unknown[key] = value
            if unknown:
                db.meta_set(dst, 'legacy_extra', db.dumps(unknown))

            # ---- 附属表：保留有效行，丢弃孤儿 ----
            project_ids = {r[0] for r in dst.execute('SELECT id FROM projects')}
            plan_ids = {r[0] for r in dst.execute('SELECT id FROM plans')}
            if 'history' in _table_names(src):
                for row in src.execute('SELECT * FROM history'):
                    if row['project_id'] not in project_ids:
                        stats['historyDropped'] += 1
                        continue
                    dst.execute(
                        'INSERT INTO history(id, project_id, at, request_id, name, method, url, status, '
                        'time_ms, body_clipped, entry_json, detail_z) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                        (row['id'], row['project_id'], row['at'], row['request_id'], row['name'],
                         row['method'], row['url'], row['status'], row['time_ms'], row['body_clipped'],
                         row['entry_json'], row['detail_z']),
                    )
                    stats['history'] += 1
            if 'plan_runs' in _table_names(src):
                plan_owner = {
                    r['id']: r['project_id']
                    for r in dst.execute('SELECT id, project_id FROM plans')
                }
                for row in src.execute('SELECT * FROM plan_runs'):
                    owner = plan_owner.get(row['plan_id'])
                    # 老运行记录 project_id 可能为空或指向已删项目：以方案归属为准补齐，不丢弃
                    if owner not in project_ids:
                        stats['planRunsDropped'] += 1
                        continue
                    dst.execute(
                        'INSERT INTO plan_runs(plan_id, at, project_id, job_id, run_json) VALUES(?, ?, ?, ?, ?)',
                        (row['plan_id'], row['at'], owner, row['job_id'], row['run_json']),
                    )
                    stats['planRuns'] += 1
            if 'capture_records' in _table_names(src):
                for row in src.execute('SELECT * FROM capture_records'):
                    if row['project_id'] not in project_ids:
                        stats['captureDropped'] += 1
                        continue
                    dst.execute(
                        'INSERT INTO capture_records(project_id, id, saved_at, updated_at, source_item_id, '
                        'name, record_json) VALUES(?, ?, ?, ?, ?, ?, ?)',
                        (row['project_id'], row['id'], row['saved_at'], row['updated_at'],
                         row['source_item_id'], row['name'], row['record_json']),
                    )
                    stats['captureRecords'] += 1

            bad = dst.execute('PRAGMA foreign_key_check').fetchall()
            if bad:
                raise RuntimeError(f'v1→v2 外键校验失败：{len(bad)} 条')
            dst.commit()
        finally:
            dst.close()
    finally:
        src.close()

    # 替换：旧库留一份 .v1 回滚点，再换上新库
    backup = old_path + '.v1'
    try:
        if os.path.exists(backup):
            os.remove(backup)
        os.replace(old_path, backup)
    except OSError:
        backup = ''
    for suffix in ('-wal', '-shm'):
        try:
            os.remove(old_path + suffix)
        except OSError:
            pass
    os.replace(tmp, old_path)
    stats['backup'] = backup
    stats['at'] = time.strftime('%Y-%m-%d %H:%M:%S')
    return stats
