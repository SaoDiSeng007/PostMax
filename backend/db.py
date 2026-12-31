"""SQLite 访问薄封装：连接、事务、初始化、meta 读写。

全部数据落在 data/postmax.db（单文件、WAL）。每次操作开一个短连接、用完即关：

- 测试通过 mock.patch.object(config, 'base_dir', ...) 在运行中换目录，不缓存连接就不会连到旧路径；
- Windows 上不长期占着库文件句柄，迁移脚本替换库文件、用户拷走数据目录都不会被挡。

连接是 autocommit 模式（isolation_level=None），事务一律显式写：
读用 reading()，写用 tx()（BEGIN IMMEDIATE，一开始就拿写锁，避免「先读后升级写锁」的死锁）。
"""
from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from contextlib import contextmanager

from . import config

# 物理表结构版本（PRAGMA user_version）。改表结构时 +1，并在 _upgrade() 里补逐级升级。
DB_SCHEMA_VERSION = 2

# 旧 JSON 存档文件名（迁移用）。存在其中任何一个而库不存在，启动时自动导入。
LEGACY_FILES = ('data.json', 'history.json', 'plan-runs.json', 'capture.json')

# v2：主数据按实体分行，叶子文档（一个接口 / 一个环境 / 一个方案配置）存 JSON 列。
DDL = """
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
) WITHOUT ROWID;

-- 全局偏好：activeEnvId / activeUserId / settings(JSON)
CREATE TABLE IF NOT EXISTS prefs (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS projects (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    sort        INTEGER NOT NULL DEFAULT 0,
    rev         INTEGER NOT NULL DEFAULT 1,
    created_at  INTEGER NOT NULL DEFAULT 0,
    updated_at  INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS dirs (
    id         TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    parent_id  TEXT REFERENCES dirs(id) ON DELETE SET NULL,
    name       TEXT NOT NULL DEFAULT '',
    sort       INTEGER NOT NULL DEFAULT 0,
    rev        INTEGER NOT NULL DEFAULT 1
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_dirs_project ON dirs(project_id, parent_id, sort);

CREATE TABLE IF NOT EXISTS requests (
    id         TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    dir_id     TEXT REFERENCES dirs(id) ON DELETE SET NULL,
    sort       INTEGER NOT NULL DEFAULT 0,
    name       TEXT NOT NULL DEFAULT '',
    method     TEXT NOT NULL DEFAULT '',
    url        TEXT NOT NULL DEFAULT '',
    doc_json   TEXT NOT NULL,
    rev        INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_requests_project_dir  ON requests(project_id, dir_id, sort);
CREATE INDEX IF NOT EXISTS idx_requests_project_name ON requests(project_id, name);

CREATE TABLE IF NOT EXISTS plan_groups (
    id         TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name       TEXT NOT NULL DEFAULT '',
    sort       INTEGER NOT NULL DEFAULT 0,
    rev        INTEGER NOT NULL DEFAULT 1
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_plan_groups_project ON plan_groups(project_id, sort);

CREATE TABLE IF NOT EXISTS plans (
    id          TEXT PRIMARY KEY,
    project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    group_id    TEXT REFERENCES plan_groups(id) ON DELETE SET NULL,
    sort        INTEGER NOT NULL DEFAULT 0,
    name        TEXT NOT NULL DEFAULT '',
    config_json TEXT NOT NULL,
    data_json   TEXT,
    rev         INTEGER NOT NULL DEFAULT 1,
    created_at  INTEGER NOT NULL DEFAULT 0,
    updated_at  INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_plans_project ON plans(project_id, group_id, sort);

CREATE TABLE IF NOT EXISTS plan_steps (
    plan_id   TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
    id        TEXT NOT NULL,
    sort      INTEGER NOT NULL DEFAULT 0,
    step_json TEXT NOT NULL,
    PRIMARY KEY (plan_id, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_plan_steps_plan ON plan_steps(plan_id, sort);

CREATE TABLE IF NOT EXISTS public_scripts (
    id         TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name       TEXT NOT NULL DEFAULT '',
    scope      TEXT NOT NULL DEFAULT 'both',
    script     TEXT NOT NULL DEFAULT '',
    sort       INTEGER NOT NULL DEFAULT 0,
    rev        INTEGER NOT NULL DEFAULT 1
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_public_scripts_project ON public_scripts(project_id, sort);

CREATE TABLE IF NOT EXISTS environments (
    id         TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name       TEXT NOT NULL DEFAULT '',
    doc_json   TEXT NOT NULL,
    rev        INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_environments_project ON environments(project_id);

CREATE TABLE IF NOT EXISTS history (
    id           TEXT PRIMARY KEY,
    project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    at           INTEGER NOT NULL DEFAULT 0,
    request_id   TEXT NOT NULL DEFAULT '',
    name         TEXT NOT NULL DEFAULT '',
    method       TEXT NOT NULL DEFAULT '',
    url          TEXT NOT NULL DEFAULT '',
    status       INTEGER,
    time_ms      REAL,
    body_clipped INTEGER NOT NULL DEFAULT 0,
    entry_json   TEXT NOT NULL,
    detail_z     BLOB
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_history_at         ON history(at DESC);
CREATE INDEX IF NOT EXISTS idx_history_project_at ON history(project_id, at DESC);

CREATE TABLE IF NOT EXISTS plan_runs (
    plan_id    TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
    at         INTEGER NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    job_id     TEXT NOT NULL DEFAULT '',
    run_json   TEXT NOT NULL,
    PRIMARY KEY (plan_id, at)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_plan_runs_project ON plan_runs(project_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_plan_runs_job     ON plan_runs(job_id);

CREATE TABLE IF NOT EXISTS capture_records (
    project_id     TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    id             TEXT NOT NULL,
    saved_at       INTEGER NOT NULL DEFAULT 0,
    updated_at     INTEGER NOT NULL DEFAULT 0,
    source_item_id TEXT NOT NULL DEFAULT '',
    name           TEXT NOT NULL DEFAULT '',
    record_json    TEXT NOT NULL,
    PRIMARY KEY (project_id, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_capture_project_saved ON capture_records(project_id, saved_at DESC);
CREATE INDEX IF NOT EXISTS idx_capture_id            ON capture_records(id);

-- 变更流：写实体时同一事务追加一行，给多窗口增量同步用
CREATE TABLE IF NOT EXISTS changes (
    seq        INTEGER PRIMARY KEY AUTOINCREMENT,
    entity     TEXT NOT NULL,
    entity_id  TEXT NOT NULL,
    project_id TEXT NOT NULL DEFAULT '',
    op         TEXT NOT NULL,
    at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_changes_project ON changes(project_id, seq);
"""

# v1 旧表结构：只给 migrate_sqlite（旧 JSON → 库）与 v1→v2 升级读取用。
LEGACY_V1_DDL = """
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS state (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    rev        INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS history (
    id           TEXT PRIMARY KEY,
    project_id   TEXT NOT NULL DEFAULT '',
    at           INTEGER NOT NULL DEFAULT 0,
    request_id   TEXT NOT NULL DEFAULT '',
    name         TEXT NOT NULL DEFAULT '',
    method       TEXT NOT NULL DEFAULT '',
    url          TEXT NOT NULL DEFAULT '',
    status       INTEGER,
    time_ms      REAL,
    body_clipped INTEGER NOT NULL DEFAULT 0,
    entry_json   TEXT NOT NULL,
    detail_z     BLOB
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_history_at         ON history(at DESC);
CREATE INDEX IF NOT EXISTS idx_history_project_at ON history(project_id, at DESC);

CREATE TABLE IF NOT EXISTS plan_runs (
    plan_id    TEXT NOT NULL,
    at         INTEGER NOT NULL,
    project_id TEXT NOT NULL DEFAULT '',
    job_id     TEXT NOT NULL DEFAULT '',
    run_json   TEXT NOT NULL,
    PRIMARY KEY (plan_id, at)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_plan_runs_project ON plan_runs(project_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_plan_runs_job     ON plan_runs(job_id);

CREATE TABLE IF NOT EXISTS capture_records (
    project_id     TEXT NOT NULL,
    id             TEXT NOT NULL,
    saved_at       INTEGER NOT NULL DEFAULT 0,
    updated_at     INTEGER NOT NULL DEFAULT 0,
    source_item_id TEXT NOT NULL DEFAULT '',
    name           TEXT NOT NULL DEFAULT '',
    record_json    TEXT NOT NULL,
    PRIMARY KEY (project_id, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_capture_project_saved ON capture_records(project_id, saved_at DESC);
CREATE INDEX IF NOT EXISTS idx_capture_id            ON capture_records(id);
"""


class ReadOnlyError(Exception):
    """库由更新版本的程序写入（user_version 更高），当前版本只能读不能写。"""


def now_ms() -> int:
    return int(time.time() * 1000)


def dumps(value) -> str:
    """紧凑 JSON 文本（存库用，省体积）。"""
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))


def loads(text, default=None):
    try:
        return json.loads(text)
    except (TypeError, ValueError):
        return default


# ---------------------------------------------------------------------------
# 路径
# ---------------------------------------------------------------------------

def base_data_dir() -> str:
    """数据目录（base_dir()/data）。每次现问 config.base_dir()，不缓存 —— 测试会 patch 它。"""
    return config.data_dir()


def db_file() -> str:
    return config.db_file()


# ---------------------------------------------------------------------------
# 连接 / 事务
# ---------------------------------------------------------------------------

def raw_connect(path: str) -> sqlite3.Connection:
    """按路径开一个连接（不触发自动初始化；迁移脚本建临时库时用）。"""
    conn = sqlite3.connect(path, timeout=10.0, isolation_level=None)
    try:
        conn.row_factory = sqlite3.Row
        conn.execute('PRAGMA busy_timeout = 10000')
        conn.execute('PRAGMA foreign_keys = ON')
        conn.execute('PRAGMA synchronous = NORMAL')
    except BaseException:
        # 打不开（比如文件不是数据库）也要把连接关掉，否则 Windows 上句柄占着，
        # 后面想把这个坏文件改名都改不动
        conn.close()
        raise
    return conn


def _open(path: str) -> sqlite3.Connection:
    os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
    return raw_connect(path)


# 已经确认就绪的库路径 → (mtime_ns, size)。只用于跳过重复的启动检查；
# 文件被删掉、或运行中被外部替换成另一个库（大小/修改时间变了）时会重新走 ensure_ready，
# 避免换成 v1 旧库后因为跳过升级检查直接报 no such table: requests。
_ready_paths: dict[str, tuple[int, int]] = {}
_ready_lock = threading.Lock()


def _file_sig(path: str) -> tuple[int, int] | None:
    try:
        st = os.stat(path)
    except OSError:
        return None
    return (int(st.st_mtime_ns), int(st.st_size))


def reset_ready_cache() -> None:
    """忘掉「已就绪」记录（测试里删库 / 换坏库文件后调用）。"""
    with _ready_lock:
        _ready_paths.clear()


def _auto_init(path: str) -> None:
    sig = _file_sig(path)
    if sig is not None and _ready_paths.get(path) == sig:
        return
    with _ready_lock:
        sig = _file_sig(path)
        if sig is not None and _ready_paths.get(path) == sig:
            return
        ensure_ready(path)
        _ready_paths[path] = _file_sig(path) or (0, 0)


def connect() -> sqlite3.Connection:
    """打开一个已就绪库的连接（库不存在会先建库建表；旧 JSON 在的话先迁移）。"""
    path = db_file()
    _auto_init(path)
    return _open(path)


@contextmanager
def reading():
    """只读事务：多语句查询共享同一个 WAL 快照，且禁止在只读上下文里误写。

    autocommit 模式下原本每条 SELECT 各自拿快照，并发写入夹在两次查询之间时，
    前半段读到旧版、后半段读到新版（如 bootstrap 的项目列表与最后读的 change_seq 不一致）。
    """
    conn = connect()
    try:
        conn.execute('PRAGMA query_only = ON')
        conn.execute('BEGIN')
        yield conn
    finally:
        try:
            if conn.in_transaction:
                conn.execute('ROLLBACK')
        except sqlite3.Error:
            pass
        conn.close()


def _transient(e: sqlite3.OperationalError) -> bool:
    """并发打开 / 切换 WAL 时的暂时性错误，重试即可恢复。

    SQLITE_READONLY(8)：WAL 库的 -shm 文件恰好被另一个进程关连接时删掉，
    新连接会以只读方式打开；SQLITE_BUSY(5) / SQLITE_LOCKED(6)：锁没抢到。
    """
    code = getattr(e, 'sqlite_errorcode', None)
    if code in (5, 6, 8):
        return True
    text = str(e).lower()
    return 'locked' in text or 'readonly' in text or 'read-only' in text or 'busy' in text


@contextmanager
def tx():
    """写事务：BEGIN IMMEDIATE 一开始就拿写锁；出错回滚；结束关连接。

    开始事务时如果撞上并发初始化 / WAL 伴随文件被别的进程删掉的瞬间，换条连接重试几次。
    """
    path = db_file()
    _auto_init(path)
    conn = None
    for attempt in range(8):
        conn = _open(path)
        try:
            conn.execute('BEGIN IMMEDIATE')
            break
        except sqlite3.OperationalError as e:
            conn.close()
            conn = None
            if attempt == 7 or not _transient(e):
                raise
            time.sleep(0.02 * (attempt + 1))
            _auto_init(path)
    try:
        try:
            if _user_version(conn) > DB_SCHEMA_VERSION:
                raise ReadOnlyError('数据由更新版本的 PostMax 写入，当前版本只读')
            yield conn
        except BaseException:
            try:
                conn.execute('ROLLBACK')
            except sqlite3.Error:
                pass
            raise
        conn.execute('COMMIT')
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# meta 键值
# ---------------------------------------------------------------------------

def meta_get(conn, key: str, default=None):
    row = conn.execute('SELECT value FROM meta WHERE key = ?', (key,)).fetchone()
    return row['value'] if row is not None else default


def meta_get_int(conn, key: str, default: int = 0) -> int:
    raw = meta_get(conn, key)
    try:
        return int(raw)
    except (TypeError, ValueError):
        return default


def meta_set(conn, key: str, value) -> None:
    conn.execute(
        'INSERT INTO meta(key, value) VALUES(?, ?) '
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        (key, str(value)),
    )


# ---------------------------------------------------------------------------
# 初始化 / 损坏处理 / 版本
# ---------------------------------------------------------------------------

def _user_version(conn) -> int:
    try:
        return int(conn.execute('PRAGMA user_version').fetchone()[0] or 0)
    except sqlite3.Error:
        return 0


def _warn(message: str) -> None:
    config.warn(message)


def _corrupt_rename(path: str) -> str:
    """库文件坏了：改名 .bad-<时间戳> 留证并返回新路径（改名失败回滚原位并抛错）。"""
    stamp = time.strftime('%Y%m%d-%H%M%S')
    target = f'{path}.bad-{stamp}'
    if os.path.exists(target):
        index = 1
        while os.path.exists(f'{target}-{index}'):
            index += 1
        target = f'{target}-{index}'
    moved: list[tuple[str, str]] = []
    try:
        # 先移 -wal/-shm、最后移主库；一旦中途失败，把已移动的文件反向搬回原位，
        # 避免健康主库被移走而旧 WAL 留在原位（或主库没了 WAL 独留）拆散数据。
        for suffix in ('-wal', '-shm', ''):
            src = path + suffix
            if os.path.exists(src):
                os.replace(src, target + suffix)
                moved.append((src, target + suffix))
        _warn(f'数据库文件损坏，已改名为：{target}')
        return target
    except OSError as e:
        for src, dst in reversed(moved):
            try:
                os.replace(dst, src)
            except OSError:
                pass
        _warn(f'数据库文件损坏，改名失败已回滚原位：{e}')
        raise RuntimeError(f'数据库损坏且无法隔离坏文件（未建新库顶替）：{e}') from e


def _create_schema(conn) -> None:
    """建表并写 meta 默认值。调用方负责事务。"""
    for statement in DDL.split(';'):
        if statement.strip():
            conn.execute(statement)
    conn.execute(f'PRAGMA user_version = {DB_SCHEMA_VERSION}')
    meta_set(conn, 'revision', 0)
    meta_set(conn, 'store_version', config.SCHEMA_VERSION)
    meta_set(conn, 'state_updated_at', 0)
    meta_set(conn, 'created_at', now_ms())
    meta_set(conn, 'migrated_from', '{}')
    meta_set(conn, 'change_seq', 0)


def _init_file(path: str) -> None:
    """在 path 上建一个新库（幂等：已有表 / 已有 user_version 就不动）。"""
    os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
    conn = _open(path)
    try:
        try:
            conn.execute('PRAGMA journal_mode = WAL')
        except sqlite3.Error:
            # 多个进程同时初始化时切换日志模式可能拿不到独占锁；先按默认模式建表，
            # 下一次连接再切（WAL 是性能与并发优化，不是正确性前提）
            pass
        conn.execute('BEGIN IMMEDIATE')
        try:
            if _user_version(conn) < DB_SCHEMA_VERSION:
                _create_schema(conn)
        except BaseException:
            conn.execute('ROLLBACK')
            raise
        conn.execute('COMMIT')
    finally:
        conn.close()


def _legacy_present(data_dir: str) -> bool:
    return any(os.path.exists(os.path.join(data_dir, name)) for name in LEGACY_FILES)


def ensure_ready(path: str | None = None) -> None:
    """保证库可用：不存在就建（有旧 JSON 先迁移）；坏了改名重建；版本更高只读。

    由 create_app() 启动时调用；连接入口 _auto_init() 也会在第一次访问时调它。
    """
    path = path or db_file()
    data_dir = os.path.dirname(path)

    if os.path.exists(path):
        try:
            conn = _open(path)
            try:
                ver = _user_version(conn)
            finally:
                conn.close()
        except sqlite3.DatabaseError as e:
            code = getattr(e, 'sqlite_errorcode', None) or 0
            primary = code & 0xFF
            msg = str(e).lower()
            is_corrupt = (
                primary in (11, 26)  # SQLITE_CORRUPT(11) / SQLITE_NOTADB(26)
                or 'not a database' in msg
                or 'malformed' in msg
            )
            if not is_corrupt:
                # SQLITE_BUSY / 锁冲突 / IO 临时故障 / 权限错误：绝不改名健康库并建空库顶替
                raise RuntimeError(f'数据库暂时打不开（非损坏，未重建）：{e}') from e
            _warn(f'数据库打不开（{e}），按损坏处理')
            _corrupt_rename(path)  # 改名失败会抛错中止，不会继续建空库
            ver = 0
        if ver == 0:
            _init_file(path)
        elif ver > DB_SCHEMA_VERSION:
            _warn(
                f'数据库结构版本 {ver} 高于本程序支持的 {DB_SCHEMA_VERSION}，进入只读模式；'
                '请升级 PostMax'
            )
        elif ver < DB_SCHEMA_VERSION:
            _upgrade(path, ver)
        return

    # 库不存在：有旧 JSON 就先迁移，否则建空库
    if _legacy_present(data_dir) and os.environ.get('POSTMAX_NO_AUTO_MIGRATE', '') not in ('1', 'true', 'yes'):
        from . import migrate_sqlite

        try:
            report = migrate_sqlite.migrate(os.path.dirname(data_dir), backup=True)
        except Exception as e:  # noqa: BLE001
            raise RuntimeError(f'旧数据迁移失败，原数据未改动：{e}') from e
        if not report.get('ok'):
            raise RuntimeError(
                '旧数据迁移失败，原数据未改动。详情见 data/migration-report.json 或命令行输出'
            )
        if not os.path.exists(path):
            raise RuntimeError('旧数据迁移未生成数据库文件')
        # migrate_sqlite 直接生成当前版本（v2）结构
        return

    _init_file(path)


def _upgrade(path: str, from_ver: int) -> None:
    """逐级升级表结构。v1（state 一行 JSON）→ v2（实体分表）。"""
    if from_ver == 1:
        from . import migrate_v2
        migrate_v2.upgrade_db(path)
        return
    raise RuntimeError(f'不支持的数据库结构版本：{from_ver}')


def is_newer(path: str | None = None) -> bool:
    path = path or db_file()
    if not os.path.exists(path):
        return False
    try:
        conn = _open(path)
        try:
            return _user_version(conn) > DB_SCHEMA_VERSION
        finally:
            conn.close()
    except sqlite3.Error:
        return False


def checkpoint() -> None:
    """把 WAL 合并回主库并清空（正常退出时调用：之后整个文件夹只剩一个 postmax.db，拷走即完整）。"""
    path = db_file()
    if not os.path.exists(path):
        return
    try:
        conn = _open(path)
        try:
            conn.execute('PRAGMA wal_checkpoint(TRUNCATE)')
        finally:
            conn.close()
    except sqlite3.Error as e:
        _warn(f'WAL checkpoint 失败（不影响数据，下次打开会自动重放）：{e}')
