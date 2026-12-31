"""Python 测试造数辅助：替代已下线的 storage.save 整包写接口。

通过 v2 实体表的正式写入函数在单个 db.tx() 事务里插入项目树、环境与偏好；
同名/同 id 项目会先清掉旧项目行（仅用于测试 setUp 重铺夹具），不碰其它项目的数据。
"""
from __future__ import annotations

from backend import db
from backend.repo import common as repo_common


def seed_state(payload: dict) -> int:
    payload = payload or {}
    last_seq = 0
    with db.tx() as conn:
        if 'projects' in payload:
            projects = payload.get('projects')
            projects = projects if isinstance(projects, list) else []
            child_tables = (
                ('dirs', 'dirs'),
                ('requests', 'requests'),
                ('plans', 'plans'),
                ('planGroups', 'plan_groups'),
                ('publicScripts', 'public_scripts'),
            )
            for project in projects:
                if isinstance(project, dict) and project.get('id'):
                    pid = str(project['id'])
                    conn.execute(
                        'DELETE FROM plan_steps WHERE plan_id IN (SELECT id FROM plans WHERE project_id = ?)',
                        (pid,),
                    )
                    for table in ('plans', 'requests', 'dirs', 'plan_groups', 'public_scripts', 'environments'):
                        conn.execute(f'DELETE FROM {table} WHERE project_id = ?', (pid,))
                    # 传入子实体 id 可能从别的项目挪来（外键主键全局唯一），按 id 再清一遍
                    for key, table in child_tables:
                        for item in project.get(key) or []:
                            if not isinstance(item, dict) or not item.get('id'):
                                continue
                            if table == 'plans':
                                conn.execute('DELETE FROM plan_steps WHERE plan_id = ?', (str(item['id']),))
                            conn.execute(f'DELETE FROM {table} WHERE id = ?', (str(item['id']),))
                    conn.execute('DELETE FROM projects WHERE id = ?', (pid,))
            for i, project in enumerate(projects):
                if isinstance(project, dict) and project.get('id'):
                    p = dict(project)
                    p.setdefault('sort', i)
                    repo_common.insert_project_tree(conn, p)
        if 'environments' in payload:
            envs = payload.get('environments')
            envs = envs if isinstance(envs, list) else []
            for env in envs:
                if isinstance(env, dict) and env.get('id') and env.get('projectId'):
                    conn.execute('DELETE FROM environments WHERE id = ?', (str(env['id']),))
            for env in envs:
                if isinstance(env, dict) and env.get('id') and env.get('projectId'):
                    repo_common.insert_environment(conn, env)
        now = db.now_ms()
        for key in ('activeEnvId', 'activeUserId', 'settings'):
            if key not in payload:
                continue
            value = payload[key]
            if key == 'settings' and not isinstance(value, dict):
                value = {}
            if key != 'settings' and not isinstance(value, str):
                value = ''
            conn.execute(
                'INSERT INTO prefs(key, value, updated_at) VALUES(?, ?, ?) '
                'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
                (key, db.dumps(value), now),
            )
        last_seq = repo_common.log_change(conn, 'project', 'seed', '', 'upsert')
    return last_seq
