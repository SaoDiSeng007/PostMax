"""旧 JSON 存档 → SQLite 数据库的一次性迁移脚本。

用法（在仓库根目录，或打包版的数据目录上用 --data-dir 指定）：

    python -m backend.migrate_sqlite --dry-run      # 只检查、打印报告，不写任何文件
    python -m backend.migrate_sqlite                # 备份 → 导入 → 校验 → 转正
    python -m backend.migrate_sqlite --data-dir "D:\\PostMaxData"
    python -m backend.migrate_sqlite --force        # 已有库时：旧库挪进 backups/pre-reimport-*，按旧 JSON 重建

流程：预检 → 读取并清洗四份旧文件 → 全量备份到 data/backups/pre-sqlite-<时间戳>/
→ 在临时库 data/postmax.db.migrating 里单事务写入 → 逐条回读深比较校验
→ 源文件二次指纹比对（防迁移期间还有旧实例在写）→ os.replace 转正
→ 写 migration-report.json、删除已导入的旧 JSON（备份里仍有一份）。

桌面版启动时（db.ensure_ready）若发现「库不存在但旧 JSON 在」，会自动调用这里的 migrate()，
所以普通用户不需要敲命令。

退出码：0 成功（含幂等跳过 / dry-run 成功）；1 迁移失败（源文件未动）；
        2 环境不满足（磁盘不足、源文件在迁移期间变化、目标库版本更高、参数错误）。
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import os
import shutil
import sys
import time
import uuid

from . import capture_store, config, db, history, plan_runs, storage

LEGACY_FILES = ('data.json', 'history.json', 'plan-runs.json', 'capture.json')

# 版本 1 的 data.json 里还挂着的两个键：独立文件不存在时用它们兜底
EMBEDDED_KEYS = ('history', 'planRuns')

_MARKER_TEXT = """PostMax 数据已迁移到 SQLite 数据库：postmax.db

- 迁移前的原始 JSON 文件已完整备份在 data/backups/pre-sqlite-<时间戳>/ 里；
- 迁移报告见 data/migration-report.json；
- 旧 JSON 文件在导入校验通过后已删除，不再被新版本读写；
- 回滚到旧版本：退出程序，删除 postmax.db（以及旁边的 -wal / -shm），
  把备份目录里的 JSON 拷回 data/ 目录，再换回旧版本程序。
"""

_README_TEXT = """这是 PostMax 切换到 SQLite 存储之前的原始数据全量备份。

文件：
  data.json / history.json / plan-runs.json / capture.json —— 迁移前的原样拷贝
  manifest.json —— 文件清单（字节数、sha256）与导入条数

恢复/回滚：
  1. 退出 PostMax；
  2. 删除数据目录下的 postmax.db、postmax.db-wal、postmax.db-shm；
  3. 把本目录里的 JSON 文件拷回数据目录（data/）；
  4. 换回旧版本程序启动。

本目录不会被自动清理。
"""


class MigrationAborted(Exception):
    """环境不满足，迁移在动数据之前就中止了（退出码 2）。"""


def _sha256(path: str) -> str:
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def _stat_sig(path: str):
    try:
        st = os.stat(path)
        return (st.st_size, st.st_mtime_ns)
    except OSError:
        return None


def _int_or(value, default: int = 0) -> int:
    if isinstance(value, bool):
        return default
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return default


def _copy_bad(path: str, data_dir: str) -> None:
    """坏掉的旧文件复制一份留证（原文件不动）。"""
    stamp = time.strftime('%Y%m%d-%H%M%S')
    target = f'{path}.bad-{stamp}'
    if os.path.exists(target):
        index = 1
        while os.path.exists(f'{target}-{index}'):
            index += 1
        target = f'{target}-{index}'
    try:
        shutil.copyfile(path, target)
    except OSError as e:
        config.warn(f'坏文件留证失败（{path}）：{e}')


# ---------------------------------------------------------------------------
# 读取与清洗
# ---------------------------------------------------------------------------

def _read_sources(data_dir: str, report: dict) -> dict:
    """读四份旧文件。返回 {'data': dict, 'history': list, 'planRuns': dict, 'capture': dict}。

    文件缺失按空处理；解析失败 / 结构不对 → 记 warning、复制 .bad 留证、按空处理。
    """
    warnings = report['warnings']
    paths = {name: os.path.join(data_dir, name) for name in LEGACY_FILES}
    files_info = {}

    def _info(name: str, parsed: bool, extra: dict | None = None):
        path = paths[name]
        info = {'exists': os.path.exists(path)}
        if info['exists']:
            info['bytes'] = os.path.getsize(path)
            info['sha256'] = _sha256(path)
            info['parsed'] = parsed
            if extra:
                info.update(extra)
        files_info[name] = info

    def _bad(name: str, message: str):
        warnings.append(message)
        if not report.get('dryRun'):
            _copy_bad(paths[name], data_dir)

    # ---- data.json
    data = {}
    data_path = paths['data.json']
    if os.path.exists(data_path):
        raw = config.read_json_file(data_path)
        if isinstance(raw, dict):
            data = raw
        else:
            _bad('data.json', 'data.json 解析失败或不是对象，按空存档处理（已复制 .bad 留证）')
    embedded_history = data.pop('history', None)
    embedded_runs = data.pop('planRuns', None)
    report['source']['embedded'] = {
        'history': len(embedded_history) if isinstance(embedded_history, list) else 0,
        'planRuns': len(embedded_runs) if isinstance(embedded_runs, dict) else 0,
    }
    _info('data.json', True, {
        'storeVersion': _int_or(data.get('version'), storage.SCHEMA_VERSION),
        'revision': _int_or(data.get('revision'), 0),
    })

    # ---- history.json（独立文件优先，否则用 data.json 里内嵌的）
    history_entries = []
    h_path = paths['history.json']
    if os.path.exists(h_path):
        raw = config.read_json_file(h_path)
        if isinstance(raw, dict) and isinstance(raw.get('entries'), list):
            history_entries = raw['entries']
            _info('history.json', True)
        elif isinstance(raw, list):
            history_entries = raw
            _info('history.json', True)
        else:
            _bad('history.json', 'history.json 解析失败或结构不对，按空历史处理（已复制 .bad 留证）')
            _info('history.json', False)
    else:
        _info('history.json', True)
        if isinstance(embedded_history, list):
            history_entries = embedded_history

    # ---- plan-runs.json
    runs_raw = {}
    r_path = paths['plan-runs.json']
    if os.path.exists(r_path):
        raw = config.read_json_file(r_path)
        if isinstance(raw, dict):
            runs_raw = raw
            _info('plan-runs.json', True)
        else:
            _bad('plan-runs.json', 'plan-runs.json 解析失败或结构不对，按空处理（已复制 .bad 留证）')
            _info('plan-runs.json', False)
    else:
        _info('plan-runs.json', True)
        if isinstance(embedded_runs, dict):
            runs_raw = {'runs': embedded_runs}

    # ---- capture.json
    capture_raw = {}
    c_path = paths['capture.json']
    if os.path.exists(c_path):
        raw = config.read_json_file(c_path)
        if isinstance(raw, dict) and isinstance(raw.get('records'), dict):
            capture_raw = raw
            _info('capture.json', True)
        else:
            _bad('capture.json', 'capture.json 解析失败或结构不对，按空处理（已复制 .bad 留证）')
            _info('capture.json', False)
    else:
        _info('capture.json', True)

    report['source']['files'] = files_info
    return {
        'paths': paths,
        'data': data,
        'history': history_entries,
        'planRuns': runs_raw,
        'capture': capture_raw,
    }


_STATE_SKIP = {'version', 'revision', 'keyRevisions', 'history', 'planRuns'}

_STATE_DEFAULTS = {
    'projects': [],
    'environments': [],
    'activeEnvId': '',
    'activeUserId': '',
    'settings': {},
}


def _known_state_keys(data: dict) -> tuple[dict, dict]:
    """把 data.json 顶层拆成「已知字段」与「未知字段（原样留档）」。"""
    known = {}
    for key in _STATE_DEFAULTS:
        value = data.get(key, _STATE_DEFAULTS[key])
        known[key] = value
    unknown = {k: v for k, v in data.items() if k not in _STATE_SKIP and k not in _STATE_DEFAULTS}
    return known, unknown


def _filter_orphans(state: dict, history_entries: list, run_rows: list, capture_rows: list,
                    report: dict) -> tuple[list, list, list]:
    """丢掉指向不存在项目 / 方案的附属记录（v2 表有外键，留着会写不进去）。"""
    projects = state.get('projects') if isinstance(state.get('projects'), list) else []
    project_ids = set()
    plan_project = {}
    for project in projects:
        if not isinstance(project, dict) or not project.get('id'):
            continue
        pid = str(project['id'])
        project_ids.add(pid)
        for plan in project.get('plans') or []:
            if isinstance(plan, dict) and plan.get('id'):
                plan_project[str(plan['id'])] = pid

    kept_history = []
    for entry in history_entries:
        if str(entry.get('projectId') or '') in project_ids:
            kept_history.append(entry)
        else:
            report['dropped']['history'] += 1

    kept_runs = []
    for row in run_rows:
        plan_id = str(row['plan_id'])
        owner = plan_project.get(plan_id)
        pid = str(row.get('project_id') or '')
        if owner is None:
            report['dropped']['planRuns'] += 1
            continue
        # project_id 为空、指向已删项目或指向其他存在项目时，一律以方案归属为准
        kept_runs.append({**row, 'project_id': owner})

    kept_capture = []
    for row in capture_rows:
        if str(row['project_id']) in project_ids:
            kept_capture.append(row)
        else:
            report['dropped']['captureRecords'] += 1
    return kept_history, kept_runs, kept_capture


def _clean_history(entries, report: dict) -> list:
    """历史条目：补 id、截断正文、按 id 去重（后者覆盖前者）、按 at 倒序留最新 MAX_HISTORY 条。"""
    warnings = report['warnings']
    items = entries if isinstance(entries, list) else []
    by_id = {}
    missing_id = 0
    for raw in items:
        if not isinstance(raw, dict):
            continue
        item = copy.deepcopy(raw)
        if not isinstance(item.get('id'), str) or not item['id']:
            item['id'] = 'h-' + uuid.uuid4().hex[:12]
            missing_id += 1
        if 'detail' in item:
            item['detail'] = history.clip_result(item['detail'])
        by_id[item['id']] = item
    ordered = sorted(
        by_id.values(),
        key=lambda e: (_int_or(e.get('at'), 0), str(e.get('id') or '')),
        reverse=True,
    )
    kept = ordered[:history.MAX_HISTORY]
    dropped = len(ordered) - len(kept)
    if missing_id:
        warnings.append(f'history: {missing_id} 条记录缺少 id，已自动生成')
    if dropped:
        warnings.append(f'history: 原有 {len(ordered)} 条，按上限保留最新 {history.MAX_HISTORY} 条')
    report['dropped']['history'] = dropped
    return kept


def _clean_plan_runs(raw, report: dict) -> list:
    """方案运行记录：两种旧形状都认；按 (plan_id, at) 去重、at 归一、每方案留最新 10 条。"""
    warnings = report['warnings']
    if isinstance(raw, dict) and isinstance(raw.get('runs'), dict):
        runs = raw['runs']
    elif isinstance(raw, dict):
        runs = raw
    else:
        runs = {}
    rows = []
    dropped = 0
    for plan_id, items in runs.items():
        if not isinstance(plan_id, str) or not isinstance(items, list):
            continue
        uniq = []
        seen_at = set()
        for run in items:
            if not isinstance(run, dict):
                continue
            at = _int_or(run.get('at'), 0)
            if at in seen_at:
                warnings.append(f'plan-runs: 方案 {plan_id} 有重复 at={at} 的记录，只保留一条')
                continue
            seen_at.add(at)
            uniq.append((at, run))
        uniq.sort(key=lambda pair: pair[0], reverse=True)
        if len(uniq) > plan_runs.MAX_PLAN_RUNS:
            dropped += len(uniq) - plan_runs.MAX_PLAN_RUNS
            warnings.append(
                f'plan-runs: 方案 {plan_id} 原有 {len(uniq)} 条记录，'
                f'按上限保留最新 {plan_runs.MAX_PLAN_RUNS} 条'
            )
            uniq = uniq[:plan_runs.MAX_PLAN_RUNS]
        for at, run in uniq:
            rows.append({
                'plan_id': plan_id,
                'at': at,
                'project_id': str(run.get('projectId') or ''),
                'job_id': str(run.get('jobId') or ''),
                'run': run,
                'run_json': db.dumps(run),
            })
    report['dropped']['planRuns'] = dropped
    return rows


def _clean_capture(raw, report: dict) -> list:
    """抓包保存记录：按 capture_store.normalize_stored_record 补默认值；同项目同 id 只留一条。"""
    warnings = report['warnings']
    records_by_project = raw.get('records') if isinstance(raw, dict) else None
    if not isinstance(records_by_project, dict):
        return []
    rows = []
    for project_id, records in records_by_project.items():
        if not isinstance(project_id, str) or not isinstance(records, list):
            continue
        seen = set()
        for record in records:
            item = capture_store.normalize_stored_record(project_id, record)
            if item is None:
                continue
            if item['id'] in seen:
                warnings.append(f'capture: 项目 {project_id} 有重复 id={item["id"]} 的记录，只保留一条')
                continue
            seen.add(item['id'])
            rows.append({
                'project_id': project_id,
                'id': item['id'],
                'saved_at': _int_or(item.get('savedAt'), 0),
                'updated_at': _int_or(item.get('updatedAt'), 0),
                'source_item_id': str(item.get('sourceItemId') or ''),
                'name': str(item.get('name') or ''),
                'record': item,
                'record_json': db.dumps(item),
            })
    return rows


# ---------------------------------------------------------------------------
# 备份
# ---------------------------------------------------------------------------

def _backup_sources(paths: dict, data_dir: str, report: dict) -> str:
    """迁移前全量备份：拷四份源文件 + manifest.json + README.txt。失败直接抛。"""
    stamp = time.strftime('%Y%m%d-%H%M%S')
    root = os.path.join(data_dir, 'backups')
    target = os.path.join(root, f'pre-sqlite-{stamp}')
    index = 1
    while os.path.exists(target):
        target = os.path.join(root, f'pre-sqlite-{stamp}-{index}')
        index += 1
    os.makedirs(target)

    files = []
    for name in LEGACY_FILES:
        src = paths[name]
        if not os.path.exists(src):
            continue
        dst = os.path.join(target, name)
        shutil.copy2(src, dst)
        files.append({
            'name': name,
            'bytes': os.path.getsize(dst),
            'sha256': _sha256(dst),
        })

    manifest = {
        'kind': 'pre-sqlite',
        'createdAt': db.now_ms(),
        'createdAtText': time.strftime('%Y-%m-%d %H:%M:%S'),
        'sourceDir': data_dir,
        'storeVersion': report['source']['files'].get('data.json', {}).get('storeVersion'),
        'revision': report['source']['files'].get('data.json', {}).get('revision'),
        'files': files,
        'counts': dict(report['imported']),
    }
    config.atomic_write_json(os.path.join(target, 'manifest.json'), manifest)
    config.atomic_write_text(os.path.join(target, 'README.txt'), _README_TEXT)
    return target


# ---------------------------------------------------------------------------
# 写库与校验
# ---------------------------------------------------------------------------

def _build_schema(conn) -> None:
    for statement in db.DDL.split(';'):
        if statement.strip():
            conn.execute(statement)
    conn.execute(f'PRAGMA user_version = {db.DB_SCHEMA_VERSION}')


def _populate(conn, meta_values: dict, state: dict, history_entries: list,
              run_rows: list, capture_rows: list, now: int) -> None:
    from .repo import common as repo_common

    conn.execute('BEGIN IMMEDIATE')
    try:
        _build_schema(conn)
        for key, value in meta_values.items():
            db.meta_set(conn, key, value)
        # 变更号从旧 revision 接着往上走，别让新 changes.seq 倒退到旧客户端已见过的号
        if _int_or(meta_values.get('revision'), 0) > 0:
            conn.execute(
                "INSERT INTO sqlite_sequence(name, seq) VALUES('changes', ?)",
                (_int_or(meta_values.get('revision'), 0),),
            )

        projects = state.get('projects') if isinstance(state.get('projects'), list) else []
        for project in projects:
            if isinstance(project, dict) and project.get('id'):
                repo_common.insert_project_tree(conn, project)
        envs = state.get('environments') if isinstance(state.get('environments'), list) else []
        for env in envs:
            if isinstance(env, dict) and env.get('id') and env.get('projectId'):
                repo_common.insert_environment(conn, env)
        prefs = {
            'activeEnvId': state.get('activeEnvId') if isinstance(state.get('activeEnvId'), str) else '',
            'activeUserId': state.get('activeUserId') if isinstance(state.get('activeUserId'), str) else '',
            'settings': state.get('settings') if isinstance(state.get('settings'), dict) else {},
        }
        for key, value in prefs.items():
            conn.execute(
                'INSERT INTO prefs(key, value, updated_at) VALUES(?, ?, ?)',
                (key, db.dumps(value), now),
            )

        for entry in history_entries:
            conn.execute(history._INSERT, history._row_of(entry))
        for row in run_rows:
            conn.execute(plan_runs._INSERT, {
                'plan_id': row['plan_id'], 'at': row['at'],
                'project_id': row['project_id'], 'job_id': row['job_id'],
                'run_json': row['run_json'],
            })
        for row in capture_rows:
            conn.execute(capture_store._UPSERT_RECORD, {
                'project_id': row['project_id'], 'id': row['id'],
                'saved_at': row['saved_at'], 'updated_at': row['updated_at'],
                'source_item_id': row['source_item_id'], 'name': row['name'],
                'record_json': row['record_json'],
            })
        conn.execute('COMMIT')
    except BaseException:
        try:
            conn.execute('ROLLBACK')
        except Exception:  # noqa: BLE001
            pass
        raise


def _count(conn, sql: str, args=()) -> int:
    row = conn.execute(sql, args).fetchone()
    return int(row[0] or 0) if row is not None else 0


def _verify(conn, meta_values: dict, state: dict, history_entries: list,
            run_rows: list, capture_rows: list) -> list:
    """回读对账：meta、各表条数、历史/运行/抓包逐条深比较、外键。返回问题列表。"""
    problems: list[str] = []

    if db.meta_get_int(conn, 'revision', -1) != meta_values['revision']:
        problems.append('meta.revision 回读不一致')

    projects = [
        p for p in (state.get('projects') if isinstance(state.get('projects'), list) else [])
        if isinstance(p, dict) and p.get('id')
    ]
    want = {
        'projects': len(projects),
        'dirs': sum(len(p.get('dirs') or []) for p in projects),
        'requests': sum(len(p.get('requests') or []) for p in projects),
        'plans': sum(len(p.get('plans') or []) for p in projects),
        'plan_steps': sum(
            len(plan.get('steps') or [])
            for p in projects for plan in (p.get('plans') or [])
            if isinstance(plan, dict)
        ),
        'plan_groups': sum(len(p.get('planGroups') or []) for p in projects),
        'public_scripts': sum(len(p.get('publicScripts') or []) for p in projects),
        'environments': len([
            e for e in (state.get('environments') if isinstance(state.get('environments'), list) else [])
            if isinstance(e, dict) and e.get('id') and e.get('projectId')
        ]),
    }
    got = {table: _count(conn, f'SELECT COUNT(*) FROM {table}') for table in want}
    for table, count in want.items():
        if got[table] != count:
            problems.append(f'{table} 条数不一致：库 {got[table]}，应 {count}')

    got_history_n = _count(conn, 'SELECT COUNT(*) FROM history')
    if got_history_n != len(history_entries):
        problems.append(f'history 条数不一致：库 {got_history_n}，应 {len(history_entries)}')
    for entry in history_entries:
        row = conn.execute(
            'SELECT entry_json, detail_z FROM history WHERE id = ?', (entry['id'],)
        ).fetchone()
        if row is None:
            problems.append(f'history {entry["id"]} 没写进去')
            continue
        if history._hydrate(row) != entry:
            problems.append(f'history {entry["id"]} 回读不一致')

    got_runs_n = _count(conn, 'SELECT COUNT(*) FROM plan_runs')
    if got_runs_n != len(run_rows):
        problems.append(f'plan_runs 条数不一致：库 {got_runs_n}，应 {len(run_rows)}')
    for row in run_rows:
        got = conn.execute(
            'SELECT run_json FROM plan_runs WHERE plan_id = ? AND at = ?',
            (row['plan_id'], row['at']),
        ).fetchone()
        if got is None or db.loads(got['run_json']) != row['run']:
            problems.append(f'plan_runs {row["plan_id"]}@{row["at"]} 回读不一致')

    got_cap_n = _count(conn, 'SELECT COUNT(*) FROM capture_records')
    if got_cap_n != len(capture_rows):
        problems.append(f'capture_records 条数不一致：库 {got_cap_n}，应 {len(capture_rows)}')
    for row in capture_rows:
        got = conn.execute(
            'SELECT record_json FROM capture_records WHERE project_id = ? AND id = ?',
            (row['project_id'], row['id']),
        ).fetchone()
        if got is None or db.loads(got['record_json']) != row['record']:
            problems.append(f'capture_records {row["project_id"]}/{row["id"]} 回读不一致')

    bad = conn.execute('PRAGMA foreign_key_check').fetchall()
    if bad:
        problems.append(f'外键校验失败：{len(bad)} 条')
    return problems


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------

def migrate(base_dir: str | None = None, *, dry_run: bool = False, force: bool = False,
            backup: bool = True, verbose: bool = False) -> dict:
    """把 base_dir/data/ 下的旧 JSON 导入 base_dir/data/postmax.db。返回迁移报告。"""
    base = base_dir or config.base_dir()
    data_dir = os.path.join(base, 'data')
    db_path = os.path.join(data_dir, 'postmax.db')
    started = db.now_ms()

    report = {
        'ok': False,
        'dryRun': bool(dry_run),
        'skipped': '',
        'startedAt': started,
        'finishedAt': 0,
        'dataDir': data_dir,
        'dbFile': db_path,
        'backupDir': '',
        'source': {'files': {}, 'embedded': {'history': 0, 'planRuns': 0}},
        'imported': {
            'projects': 0, 'requests': 0, 'plans': 0, 'environments': 0,
            'unknownStateKeys': 0,
            'history': 0, 'planRuns': 0, 'planRunPlans': 0,
            'captureRecords': 0, 'captureProjects': 0,
        },
        'dropped': {'history': 0, 'planRuns': 0, 'captureRecords': 0, 'environments': 0},
        'verified': {},
        'warnings': [],
        'removedLegacy': [],
        'error': '',
        'elapsedMs': 0,
    }
    warnings = report['warnings']

    def _finish():
        report['finishedAt'] = db.now_ms()
        report['elapsedMs'] = report['finishedAt'] - started
        return report

    # ---- 0. 预检：目标库
    if os.path.exists(db_path):
        ver = 0
        try:
            conn = db.raw_connect(db_path)
            try:
                ver = int(conn.execute('PRAGMA user_version').fetchone()[0] or 0)
            finally:
                conn.close()
        except Exception as e:  # noqa: BLE001
            raise MigrationAborted(f'已有数据库文件打不开（{e}），请先检查 {db_path}')
        if ver > db.DB_SCHEMA_VERSION:
            raise MigrationAborted('数据库由更新版本的 PostMax 写入，不能用旧 JSON 覆盖它')
        if ver > 0 and not force:
            report['ok'] = True
            report['skipped'] = '已存在数据库，跳过导入（如需重建请加 --force）'
            return _finish()
        # 旧库不在预检阶段移走：先在临时库上完成写入与全量校验，确认新库可用后，
        # 在「转正」阶段再把旧库连同 -wal/-shm 一起移到备份位置，失败还能还原。
        pending_reimport_backup = (ver > 0 and force and not dry_run)

    # ---- 1. 读取与清洗
    src = _read_sources(data_dir, report)
    paths = src['paths']
    data = src['data']

    state, unknown = _known_state_keys(data)
    key_revs = data.get('keyRevisions') if isinstance(data.get('keyRevisions'), dict) else {}
    for key in key_revs:
        if key not in _STATE_DEFAULTS and key not in unknown:
            warnings.append(f'state: keyRevisions 里的 {key} 没有对应字段，已忽略')
    history_entries = _clean_history(src['history'], report)
    run_rows = _clean_plan_runs(src['planRuns'], report)
    capture_rows = _clean_capture(src['capture'], report)
    projects = [
        p for p in (state.get('projects') if isinstance(state.get('projects'), list) else [])
        if isinstance(p, dict) and p.get('id')
    ]
    # 入库前统一清洗（去非 dict/缺 id、去重、断环、悬空引用置空、步骤 id 去重）：
    # 后面 _populate 写库、report['imported'] 统计与 _verify 条数对账全部使用这份清洗后的树
    from .repo import common as repo_common

    projects = [repo_common.sanitize_project_tree(p) for p in projects]
    state['projects'] = projects
    project_ids = {str(p['id']) for p in projects}
    # 老存档里的环境可能没有 projectId（旧版前端读档时归到第一个项目上），迁移时照此归属；
    # 归属不到任何项目的环境写不进 v2（外键），丢弃并计数
    home = str(projects[0]['id']) if projects else ''
    envs = state.get('environments') if isinstance(state.get('environments'), list) else []
    kept_envs = []
    for env in envs:
        if not isinstance(env, dict) or not env.get('id'):
            continue
        pid = str(env.get('projectId') or '')
        if not pid and home:
            env = {**env, 'projectId': home}
            pid = home
        if pid in project_ids:
            kept_envs.append(env)
        else:
            report['dropped']['environments'] += 1
    state['environments'] = kept_envs
    history_entries, run_rows, capture_rows = _filter_orphans(
        state, history_entries, run_rows, capture_rows, report
    )

    report['imported'].update({
        'projects': len(projects),
        'requests': sum(len(p.get('requests') or []) for p in projects),
        'plans': sum(len(p.get('plans') or []) for p in projects),
        'environments': len(kept_envs),
        'unknownStateKeys': len(unknown),
        'history': len(history_entries),
        'planRuns': len(run_rows),
        'planRunPlans': len({r['plan_id'] for r in run_rows}),
        'captureRecords': len(capture_rows),
        'captureProjects': len({r['project_id'] for r in capture_rows}),
    })

    now = db.now_ms()
    revision = _int_or(data.get('revision'), 0)
    store_version = _int_or(data.get('version'), storage.SCHEMA_VERSION)
    data_json_sig = _stat_sig(paths['data.json'])
    state_updated_at = (int(data_json_sig[1] // 1_000_000) if data_json_sig else now) or now
    meta_values = {
        'revision': revision,
        'change_seq': revision,
        'store_version': store_version,
        'state_updated_at': state_updated_at,
        'created_at': now,
        'migrated_from': db.dumps({
            'at': now,
            'sourceDir': data_dir,
            'report': 'migration-report.json',
            'counts': dict(report['imported']),
        }),
    }
    if unknown:
        meta_values['legacy_extra'] = db.dumps(unknown)

    # ---- 磁盘空间检查（旧文件 + 备份 + 新库 + 临时库）
    if not dry_run:
        source_bytes = sum(
            info.get('bytes', 0) for info in report['source']['files'].values() if info.get('exists')
        )
        probe = data_dir if os.path.isdir(data_dir) else base
        free = shutil.disk_usage(probe).free
        need = int(source_bytes * 2.5) + 16 * 1024 * 1024
        if free < need:
            raise MigrationAborted(
                f'磁盘剩余空间不足：需要约 {need // (1024 * 1024)}MB，可用 {free // (1024 * 1024)}MB'
            )

    # ---- 2. 备份
    if backup and not dry_run:
        report['backupDir'] = _backup_sources(paths, data_dir, report)

    # ---- 3. dry-run：内存库跑一遍写入与校验，不落任何文件
    if dry_run:
        conn = db.raw_connect(':memory:')
        try:
            _populate(conn, meta_values, state, history_entries, run_rows, capture_rows, now)
            problems = _verify(conn, meta_values, state, history_entries, run_rows, capture_rows)
        finally:
            conn.close()
        report['verified'] = _verified_summary(problems, report)
        report['ok'] = not problems
        if problems:
            report['error'] = '；'.join(problems[:10])
        return _finish()

    # ---- 4. 临时库 + 写入 + 校验
    os.makedirs(data_dir, exist_ok=True)
    tmp = db_path + '.migrating'
    for suffix in ('', '-wal', '-shm'):
        try:
            os.remove(tmp + suffix)
        except OSError:
            pass
    before = {name: _stat_sig(paths[name]) for name in LEGACY_FILES}

    conn = db.raw_connect(tmp)
    try:
        _populate(conn, meta_values, state, history_entries, run_rows, capture_rows, now)
        problems = _verify(conn, meta_values, state, history_entries, run_rows, capture_rows)
        if problems:
            report['error'] = '校验不通过：' + '；'.join(problems[:10])
            report['verified'] = _verified_summary(problems, report)
            conn.close()
            _remove_quiet(tmp)
            return _finish()

        # ---- 5. 源文件二次指纹比对：迁移期间有实例还在写 JSON 就中止
        after = {name: _stat_sig(paths[name]) for name in LEGACY_FILES}
        if after != before:
            conn.close()
            _remove_quiet(tmp)
            raise MigrationAborted('源文件在迁移期间被修改，请先退出所有 PostMax 后再重跑')

        # ---- 6. 转正：切 WAL、合并日志、关闭、原子替换
        conn.execute('PRAGMA journal_mode = WAL')
        conn.execute('PRAGMA wal_checkpoint(TRUNCATE)')
        conn.close()

        if os.path.exists(db_path) and (pending_reimport_backup or os.path.getsize(db_path) == 0):
            moved = ''
            if pending_reimport_backup:
                backups = os.path.join(data_dir, 'backups')
                os.makedirs(backups, exist_ok=True)
                stamp = time.strftime('%Y%m%d-%H%M%S')
                moved = os.path.join(backups, f'pre-reimport-{stamp}.db')
                index = 1
                while os.path.exists(moved):
                    moved = os.path.join(backups, f'pre-reimport-{stamp}-{index}.db')
                    index += 1
                os.replace(db_path, moved)
                for suffix in ('-wal', '-shm'):
                    if os.path.exists(db_path + suffix):
                        os.replace(db_path + suffix, moved + suffix)
            try:
                os.replace(tmp, db_path)
            except OSError:
                if moved and os.path.exists(moved):
                    os.replace(moved, db_path)
                    for suffix in ('-wal', '-shm'):
                        if os.path.exists(moved + suffix):
                            os.replace(moved + suffix, db_path + suffix)
                raise
            if moved:
                report['replacedDb'] = moved
        else:
            os.replace(tmp, db_path)
    except MigrationAborted:
        raise
    except Exception as e:  # noqa: BLE001
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            pass
        _remove_quiet(tmp)
        report['error'] = f'写入数据库失败：{e}'
        return _finish()

    report['verified'] = _verified_summary([], report)
    report['ok'] = True

    # ---- 7. 收尾：报告、提示文件、删除已导入的旧 JSON（备份里仍有一份）
    config.atomic_write_json(os.path.join(data_dir, 'migration-report.json'), report)
    try:
        config.atomic_write_text(os.path.join(data_dir, 'MIGRATED_TO_SQLITE.txt'), _MARKER_TEXT)
    except OSError as e:
        warnings.append(f'写提示文件失败：{e}')
    for name in LEGACY_FILES:
        path = paths[name]
        if os.path.exists(path):
            try:
                os.remove(path)
                report['removedLegacy'].append(name)
            except OSError as e:
                warnings.append(f'旧文件 {name} 删除失败（不影响使用，可手动删除）：{e}')
    config.atomic_write_json(os.path.join(data_dir, 'migration-report.json'), report)
    return _finish()


def _verified_summary(problems: list, report: dict) -> dict:
    ok = not problems
    n = report['imported']
    if not ok:
        return {'ok': False, 'problems': problems[:20]}
    return {
        'ok': True,
        'projects': f'ok({n["projects"]})',
        'requests': f'ok({n["requests"]})',
        'plans': f'ok({n["plans"]})',
        'environments': f'ok({n["environments"]})',
        'history': f'ok({n["history"]}/{n["history"]})',
        'planRuns': f'ok({n["planRuns"]}/{n["planRuns"]})',
        'captureRecords': f'ok({n["captureRecords"]}/{n["captureRecords"]})',
    }


def _remove_quiet(path: str) -> None:
    for suffix in ('', '-wal', '-shm'):
        try:
            os.remove(path + suffix)
        except OSError:
            pass


# ---------------------------------------------------------------------------
# 命令行
# ---------------------------------------------------------------------------

def _print_report(report: dict, verbose: bool = False) -> None:
    if report.get('skipped'):
        print(report['skipped'])
        return
    prefix = '[dry-run] ' if report.get('dryRun') else ''
    status = '成功' if report.get('ok') else '失败'
    print(f'{prefix}迁移{status}（{report.get("elapsedMs", 0)}ms）')
    print(f'  数据目录  {report["dataDir"]}')
    if report.get('backupDir'):
        print(f'  备份目录  {report["backupDir"]}')
    if report.get('replacedDb'):
        print(f'  旧库已挪  {report["replacedDb"]}')
    imported = report['imported']
    print(
        '  导入  '
        f'项目 {imported["projects"]}｜接口 {imported["requests"]}｜方案 {imported["plans"]}｜'
        f'环境 {imported["environments"]}｜未知字段 {imported["unknownStateKeys"]}｜'
        f'历史 {imported["history"]} 条｜'
        f'运行记录 {imported["planRuns"]} 条（{imported["planRunPlans"]} 个方案）｜'
        f'抓包保存 {imported["captureRecords"]} 条（{imported["captureProjects"]} 个项目）'
    )
    dropped = report['dropped']
    if any(dropped.values()):
        print(
            f'  裁剪/丢弃  history {dropped["history"]}｜planRuns {dropped["planRuns"]}｜'
            f'capture {dropped["captureRecords"]}'
        )
    verified = report.get('verified') or {}
    if verified:
        print(f'  校验  {"通过" if verified.get("ok") else "不通过"}')
    if report.get('error'):
        print(f'  错误  {report["error"]}')
    warnings = report['warnings']
    if warnings:
        print(f'  提醒（{len(warnings)} 条）')
        for message in warnings if verbose else warnings[:10]:
            print(f'    - {message}')
        if not verbose and len(warnings) > 10:
            print(f'    … 其余 {len(warnings) - 10} 条见 migration-report.json')
    if report.get('removedLegacy'):
        print(f'  已删除旧文件  {", ".join(report["removedLegacy"])}')


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog='python -m backend.migrate_sqlite',
        description='把 PostMax 的旧 JSON 存档导入 SQLite 数据库（data/postmax.db）',
    )
    parser.add_argument('--data-dir', default=None,
                        help='数据根目录（其下 data/ 子目录里放旧 JSON；默认按 config.base_dir()）')
    parser.add_argument('--dry-run', action='store_true', help='只检查并打印报告，不写任何文件')
    parser.add_argument('--force', action='store_true', help='已有数据库时先挪进 backups/pre-reimport-* 再重建')
    parser.add_argument('--no-backup', action='store_true', help='跳过迁移前全量备份（不建议）')
    parser.add_argument('--verbose', action='store_true', help='打印全部清洗提醒')
    args = parser.parse_args(argv)

    try:
        report = migrate(
            args.data_dir,
            dry_run=args.dry_run,
            force=args.force,
            backup=not args.no_backup,
            verbose=args.verbose,
        )
    except MigrationAborted as e:
        print(f'迁移中止：{e}', file=sys.stderr)
        return 2
    except Exception as e:  # noqa: BLE001
        print(f'迁移失败：{e}', file=sys.stderr)
        return 1

    _print_report(report, args.verbose)
    if report.get('skipped'):
        return 0
    return 0 if report.get('ok') else 1


if __name__ == '__main__':
    sys.exit(main())
