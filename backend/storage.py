"""整库读取、版本元信息与运行期自动备份。

主数据的读写已经全部由实体接口（backend/repo/*）与 db.tx() 承担；
旧版「整份 state 写回」save / mutate / load_key 与整包覆盖接口均已下线。
这里只保留：
- load()：只读整库快照（供旧版 JSON 迁移校验与排查工具读取，失败直接抛错，不拿空库顶替）；
- meta()：/api/state/meta 轮询用的轻量版本号 / 更新时间；
- backup_if_due()：SQLite 在线快照备份（由后端写请求触发，带频次门槛与份数保留）。
  备份在后台线程里跑，请求不等它（见 backup_if_due）。
"""
from __future__ import annotations

import os
import sqlite3
import tempfile
import threading
import time

from . import config, db
from .config import SCHEMA_VERSION  # noqa: F401

BACKUP_KEEP = 10
BACKUP_MIN_GAP_SECONDS = 300


def data_file() -> str:
    return db.db_file()


def backup_dir() -> str:
    return config.backup_dir()


def load() -> dict:
    """只读整库快照。读取失败抛异常 —— 绝不返回空库让调用方误以为数据丢了。"""
    from .repo import projects as projects_repo

    data = {
        'projects': [],
        'environments': [],
        'activeEnvId': '',
        'activeUserId': '',
        'settings': {},
        'version': SCHEMA_VERSION,
        'revision': 0,
    }
    try:
        with db.reading() as conn:
            data['revision'] = db.meta_get_int(conn, 'revision', 0)
            data['version'] = db.meta_get_int(conn, 'store_version', SCHEMA_VERSION)
            extra = db.loads(db.meta_get(conn, 'legacy_extra'), {})
            if isinstance(extra, dict):
                for key, value in extra.items():
                    if key not in data:
                        data[key] = value
            rows = conn.execute(
                'SELECT id, project_id, name, doc_json, rev FROM environments ORDER BY project_id, id'
            ).fetchall()
            from .repo.common import env_from_row
            data['environments'] = [env_from_row(r) for r in rows]
            pids = [r['id'] for r in conn.execute('SELECT id FROM projects ORDER BY sort, created_at, id')]
        for pid in pids:
            bundle = projects_repo.get_project_bundle(pid)['project']
            bundle.pop('rev', None)
            data['projects'].append(bundle)
        prefs = projects_repo.get_prefs()
        data['activeEnvId'] = prefs.get('activeEnvId', '')
        data['activeUserId'] = prefs.get('activeUserId', '')
        data['settings'] = prefs.get('settings', {})
    except Exception:
        config.warn('读取数据库失败，未以空数据顶替')
        raise
    return data


def meta() -> dict:
    try:
        with db.reading() as conn:
            revision = db.meta_get_int(conn, 'revision', -1)
            updated = db.meta_get_int(conn, 'state_updated_at', 0)
            # 注意：不要再为 size 全表扫描 SUM(LENGTH(doc_json))——前端 checkRemote 只读 revision，
            # 每次 focus / 30s 轮询都全表扫一遍 requests 纯浪费 IO 与 CPU。
            size = 0
    except Exception:  # noqa: BLE001
        return {'revision': -1, 'mtime': '', 'size': 0}
    return {'revision': revision, 'mtime': str(updated) if updated else '', 'size': size}


# ---------------------------------------------------------------------------
# 运行期备份：整库在线快照
# ---------------------------------------------------------------------------

_BACKUP_LOCK = threading.Lock()

# 最近一次后台备份的线程：测试要等它跑完（正常流程不等它）
_BACKUP_THREAD = None

# 备份目录里残留的临时文件多久算「上次没备完」：进程被杀 / 断电会留下半成品，
# 超过这个时间就清掉，免得越攒越多。
STALE_TMP_SECONDS = 3600


def backup_if_due() -> None:
    """安排一次整库备份，**立即返回**（不占住请求线程）。

    备份是一次整库快照，库大了要跑上好几百毫秒到几秒。原先它跑在写请求的
    线程里：一次备份就把那个请求卡住，用户看着就是「保存转圈」。
    现在丢给后台线程去做，请求不等它。

    非阻塞互斥：并发触发时只允许一个备份真正在跑，其余直接跳过。
    """
    global _BACKUP_THREAD
    if not _BACKUP_LOCK.acquire(blocking=False):
        return
    try:
        thread = threading.Thread(target=_backup_worker, name='postmax-backup', daemon=True)
        _BACKUP_THREAD = thread
        thread.start()
    except Exception:  # noqa: BLE001 - 起线程失败就把锁还回去，别卡住后面的备份
        _BACKUP_LOCK.release()
        raise


def wait_for_backup(timeout: float = 30.0) -> bool:
    """等后台那次备份结束（测试用；正常流程不等它）。返回是否等干净了。"""
    thread = _BACKUP_THREAD
    if thread is None:
        return True
    thread.join(timeout)
    return not thread.is_alive()


def _backup_worker() -> None:
    try:
        _backup_if_due_impl()
    finally:
        _BACKUP_LOCK.release()


def _cleanup_stale_tmp(directory: str) -> None:
    """清掉上次没备完留下的临时文件（只清超过 STALE_TMP_SECONDS 的）。"""
    now = time.time()
    try:
        names = os.listdir(directory)
    except OSError:
        return
    for name in names:
        if not name.startswith('postmax-') or not name.endswith('.tmp'):
            continue
        path = os.path.join(directory, name)
        try:
            if now - os.path.getmtime(path) > STALE_TMP_SECONDS:
                os.unlink(path)
        except OSError:
            pass


def _backup_if_due_impl() -> None:
    """把当前整库留一份快照。失败只告警、不连累主流程。

    用 SQLite 在线备份 API 而不是拷文件：库在 WAL 模式下，直接拷 postmax.db 会漏掉
    -wal 里还没合并的提交；备份出来的快照是自包含的单文件（journal_mode=DELETE）。

    两条克制的规则，免得刷出一屋子备份：隔不到 BACKUP_MIN_GAP_SECONDS 就跳过；
    只保留最近 BACKUP_KEEP 份。pre-sqlite-* 迁移备份不归这里管，永远不清理。
    """
    path = db.db_file()
    if not os.path.exists(path):
        return  # 还没有库，没什么可备的

    directory = backup_dir()
    tmp = ''
    try:
        os.makedirs(directory, exist_ok=True)
        _cleanup_stale_tmp(directory)
        existing = sorted(
            name
            for name in os.listdir(directory)
            if name.startswith('postmax-') and name.endswith('.db')
        )
        if existing:
            newest = os.path.join(directory, existing[-1])
            if time.time() - os.path.getmtime(newest) < BACKUP_MIN_GAP_SECONDS:
                return

        target = os.path.join(directory, f'postmax-{time.strftime("%Y%m%d-%H%M%S")}.db')
        # 临时文件名带随机后缀：两个进程同一秒各备一份时不会互相删掉对方的半成品
        fd, tmp = tempfile.mkstemp(dir=directory, prefix='postmax-', suffix='.tmp')
        os.close(fd)
        src = db.connect()
        try:
            dst = sqlite3.connect(tmp)
            try:
                src.backup(dst)
                dst.execute('PRAGMA journal_mode = DELETE')
            finally:
                dst.close()
        finally:
            src.close()
        try:
            os.replace(tmp, target)
            tmp = ''
        except OSError:
            # 同一秒另一个进程已经生成了同名快照（Windows 上目标正被占用时也会走到这）
            if os.path.exists(target):
                os.unlink(tmp)
                tmp = ''
            else:
                raise

        # 文件名是 postmax-YYYYMMDD-HHMMSS.db，字典序就是时间序
        for name in sorted(
            n for n in os.listdir(directory)
            if n.startswith('postmax-') and n.endswith('.db')
        )[:-BACKUP_KEEP]:
            try:
                os.unlink(os.path.join(directory, name))
            except OSError:
                pass
    except Exception as e:  # noqa: BLE001
        config.warn(f'自动备份失败（不影响保存）：{e}')
        if tmp:
            try:
                os.unlink(tmp)
            except OSError:
                pass
