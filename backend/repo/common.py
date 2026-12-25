"""数据访问公共层：错误类型、行↔对象转换、乐观锁、变更日志。

所有写操作都在调用方的 db.tx() 事务里执行；本模块不自己开事务（除非注明）。
"""
from __future__ import annotations

import math

from .. import db


def finite_sort(value):
    """把有限数值转成 int；NaN / Infinity / 1e400(inf) / 布尔 / 字符串一律返回 None。"""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return int(value)


class ApiError(Exception):
    def __init__(self, status: int, message: str, *, code: str = '', payload: dict | None = None):
        super().__init__(message)
        self.status = status
        self.message = message
        self.code = code
        self.payload = payload or {}

    def body(self) -> dict:
        out = {'error': self.message}
        if self.code:
            out['code'] = self.code
        out.update(self.payload)
        return out


class NotFound(ApiError):
    def __init__(self, message: str):
        super().__init__(404, message, code='not-found')


class Conflict(ApiError):
    """实体级版本冲突：current 带上磁盘上的当前实体，前端据此决定载入还是覆盖。"""

    def __init__(self, entity: str, current: dict | None = None, message: str = ''):
        super().__init__(
            409,
            message or '这份数据在别处被改过',
            code='conflict',
            payload={'conflict': True, 'entity': entity, 'current': current or {}},
        )


def now_ms() -> int:
    return db.now_ms()


def _int(value, default: int = 0) -> int:
    if isinstance(value, bool):
        return default
    if isinstance(value, (int, float)):
        s = finite_sort(value)
        return default if s is None else s
    try:
        return int(str(value))
    except (TypeError, ValueError):
        return default


def _str(value, default: str = '') -> str:
    return value if isinstance(value, str) else (default if value is None else str(value))


# ---------------------------------------------------------------------------
# 变更日志 / 全局序号
# ---------------------------------------------------------------------------

# 变更表只留最近这么多行。变更流是「增量」用的：客户端按 seq 往前读，
# 读过的旧行没人再读，留着只是白占空间（历史每发一次请求就多一行）。
# 留得够宽（客户端落后几千行也不受影响），超出的部分整段删掉。
CHANGES_KEEP = 50000


def log_change(conn, entity: str, entity_id: str, project_id: str = '', op: str = 'upsert') -> int:
    """同一事务里追加一条变更，并推进 meta.revision / state_updated_at。

    meta.revision 是旧的全局版本号，现在等于最近一条 changes.seq；前端轮询
    /api/state/meta 仍读它。
    """
    at = now_ms()
    cur = conn.execute(
        'INSERT INTO changes(entity, entity_id, project_id, op, at) VALUES(?, ?, ?, ?, ?)',
        (str(entity), str(entity_id), str(project_id or ''), str(op), at),
    )
    seq = int(cur.lastrowid or 0)
    db.meta_set(conn, 'revision', seq)
    db.meta_set(conn, 'change_seq', seq)
    db.meta_set(conn, 'state_updated_at', at)
    _trim_changes(conn, seq)
    return seq


def _trim_changes(conn, seq: int) -> None:
    """把变更表裁到最近 CHANGES_KEEP 行。

    用 meta 记住「已经裁到哪里」：不必每次都 COUNT(*)（那是全表扫描）。
    裁掉的是最老的行，客户端如果落后到被裁掉的那一段，会在 /api/changes 里
    看到 seq 跳号（前端据此整包重拉，见 frontend/js/store/persist.js）。
    """
    trimmed = db.meta_get_int(conn, 'change_trim_seq', 0)
    if seq - trimmed <= CHANGES_KEEP:
        return
    cutoff = seq - CHANGES_KEEP
    conn.execute('DELETE FROM changes WHERE seq <= ?', (cutoff,))
    db.meta_set(conn, 'change_trim_seq', cutoff)


def log_changes(conn, items, project_id: str = '') -> int:
    """批量记变更（同一事务）；返回最后一个 seq。items: [(entity, id, op, project_id?)]"""
    seq = 0
    for item in items or []:
        entity, entity_id, op = item[0], item[1], item[2]
        pid = item[3] if len(item) > 3 else project_id
        seq = log_change(conn, entity, entity_id, pid, op)
    return seq


# ---------------------------------------------------------------------------
# 行 → 前端对象
# ---------------------------------------------------------------------------

def project_row(row) -> dict:
    return {
        'id': row['id'],
        'name': row['name'],
        'description': row['description'] or '',
        'sort': int(row['sort'] or 0),
        'rev': int(row['rev'] or 0),
        'createdAt': int(row['created_at'] or 0),
        'updatedAt': int(row['updated_at'] or 0),
    }


def dir_from_row(row) -> dict:
    return {
        'id': row['id'],
        'name': row['name'] or '',
        'parentId': row['parent_id'] or '',
        'sort': int(row['sort'] or 0),
        'rev': int(row['rev'] or 0),
    }


def request_from_row(row) -> dict:
    doc = db.loads(row['doc_json'], {})
    if not isinstance(doc, dict):
        doc = {}
    doc['id'] = row['id']
    doc['name'] = row['name'] or doc.get('name') or ''
    doc['method'] = row['method'] or doc.get('method') or 'GET'
    doc['url'] = row['url'] or doc.get('url') or ''
    doc['dirId'] = row['dir_id'] or ''
    doc['sort'] = int(row['sort'] or 0)
    doc['rev'] = int(row['rev'] or 0)
    return doc


def plan_from_row(conn, row, steps=None) -> dict:
    cfg = db.loads(row['config_json'], {})
    if not isinstance(cfg, dict):
        cfg = {}
    out = dict(cfg)
    out['id'] = row['id']
    out['name'] = row['name'] or ''
    out['groupId'] = row['group_id'] or ''
    out['sort'] = int(row['sort'] or 0)
    if steps is None:
        steps = []
        for step_row in conn.execute(
            'SELECT step_json FROM plan_steps WHERE plan_id = ? ORDER BY sort, id', (row['id'],)
        ):
            step = db.loads(step_row['step_json'], {})
            if isinstance(step, dict):
                steps.append(step)
    out['steps'] = steps
    out['data'] = db.loads(row['data_json'], None) if row['data_json'] is not None else None
    out['rev'] = int(row['rev'] or 0)
    return out


def plans_with_steps(conn, plan_rows) -> list:
    """批量组装方案列表：一次 IN 查询取回全部步骤再按 plan_id 分组，消除逐方案 N+1。"""
    rows = list(plan_rows)
    if not rows:
        return []
    ids = [r['id'] for r in rows]
    marks = ','.join('?' * len(ids))
    grouped: dict[str, list] = {str(pid): [] for pid in ids}
    for sr in conn.execute(
        f'SELECT plan_id, step_json FROM plan_steps WHERE plan_id IN ({marks}) ORDER BY plan_id, sort, id',
        ids,
    ):
        step = db.loads(sr['step_json'], {})
        if isinstance(step, dict):
            grouped.setdefault(sr['plan_id'], []).append(step)
    return [plan_from_row(conn, r, grouped.get(r['id'], [])) for r in rows]


def env_from_row(row) -> dict:
    doc = db.loads(row['doc_json'], {})
    if not isinstance(doc, dict):
        doc = {}
    doc['id'] = row['id']
    doc['projectId'] = row['project_id']
    doc['name'] = row['name'] or ''
    doc['rev'] = int(row['rev'] or 0)
    return doc


def script_from_row(row) -> dict:
    return {
        'id': row['id'],
        'name': row['name'] or '',
        'scope': row['scope'] or 'both',
        'script': row['script'] or '',
        'sort': int(row['sort'] or 0),
        'rev': int(row['rev'] or 0),
    }


def plan_group_from_row(row) -> dict:
    return {
        'id': row['id'],
        'name': row['name'] or '',
        'sort': int(row['sort'] or 0),
        'rev': int(row['rev'] or 0),
    }


# ---------------------------------------------------------------------------
# 查询辅助
# ---------------------------------------------------------------------------

def require_project(conn, pid: str):
    row = conn.execute('SELECT * FROM projects WHERE id = ?', (str(pid),)).fetchone()
    if row is None:
        raise NotFound('项目不存在，可能已被删除')
    return row


def require_row(conn, table: str, rid: str, message: str):
    row = conn.execute(f'SELECT * FROM {table} WHERE id = ?', (str(rid),)).fetchone()
    if row is None:
        raise NotFound(message)
    return row


def rev_arg(payload: dict, entity=None):
    """乐观锁参数：优先 payload.baseRev；没带时回退实体文档自带的整数 rev（有值才校验）。"""
    if isinstance(payload, dict) and 'baseRev' in payload and payload.get('baseRev') is not None:
        return payload.get('baseRev')
    if isinstance(entity, dict):
        rev = entity.get('rev')
        if isinstance(rev, int) and not isinstance(rev, bool):
            return rev
    return None


def check_rev(row, base_rev, entity: str, current: dict | None = None) -> None:
    """base_rev 为 None 时不做冲突检查（兼容内部调用）；给了必须是整数且等于当前 rev。

    字符串数字（如 "3"）、布尔、浮点、列表等一律拒绝为 400，不能静默跳过乐观锁。
    """
    if base_rev is None:
        return
    if isinstance(base_rev, bool) or not isinstance(base_rev, int):
        raise ApiError(400, 'baseRev 必须是整数', code='bad-base-rev')
    if base_rev != int(row['rev'] or 0):
        raise Conflict(entity, current)


# ---------------------------------------------------------------------------
# 写入辅助（供 repo 各模块、迁移、旧 storage 适配层共用）
# ---------------------------------------------------------------------------

def _split_plan(plan: dict):
    steps = plan.get('steps')
    if not isinstance(steps, list):
        steps = []
    data = plan.get('data')
    cfg = {}
    for key, value in plan.items():
        if key in ('id', 'name', 'groupId', 'sort', 'steps', 'data', 'rev', 'baseRev'):
            continue
        cfg[key] = value
    return cfg, steps, data


def _dedupe_dicts(items) -> list[dict]:
    """过滤非 dict / 缺 id 项、按 id 去重（保留第一份），返回浅拷贝行。"""
    out = []
    seen = set()
    for raw in items if isinstance(items, list) else []:
        if not isinstance(raw, dict):
            continue
        rid = _str(raw.get('id'))
        if not rid or rid in seen:
            continue
        seen.add(rid)
        row = dict(raw)
        row['id'] = rid
        out.append(row)
    return out


def sanitize_project_tree(project: dict) -> dict:
    """整树入库前的引用与主键清洗，保证满足外键与主键约束。

    处理旧存档 / 手工文件里常见的脏数据：重复 id、悬空 parentId/dirId/groupId、
    目录环、非 dict 或缺 id 的步骤、步骤 id 重复。返回新 dict，不改调用方对象。
    迁移写入与 _verify 条数核对共用这一份结果，避免「写了多少 ≠ 以为写了多少」。
    """
    if not isinstance(project, dict):
        return {}
    dirs = _dedupe_dicts(project.get('dirs'))
    dir_ids = {d['id'] for d in dirs}
    for d in dirs:
        parent = _str(d.get('parentId'))
        d['parentId'] = parent if parent and parent in dir_ids and parent != d['id'] else ''
    parent_map = {d['id']: d['parentId'] for d in dirs}
    for d in dirs:
        seen = {d['id']}
        cur = d['parentId']
        while cur:
            if cur in seen:
                d['parentId'] = ''
                parent_map[d['id']] = ''
                break
            seen.add(cur)
            cur = parent_map.get(cur, '')

    groups = _dedupe_dicts(project.get('planGroups'))
    group_ids = {g['id'] for g in groups}
    requests = _dedupe_dicts(project.get('requests'))
    for r in requests:
        did = _str(r.get('dirId'))
        r['dirId'] = did if did in dir_ids else ''

    plans = _dedupe_dicts(project.get('plans'))
    for plan in plans:
        gid = _str(plan.get('groupId'))
        plan['groupId'] = gid if gid in group_ids else ''
        clean_steps = []
        step_ids = set()
        raw_steps = plan.get('steps')
        for si, step in enumerate(raw_steps if isinstance(raw_steps, list) else []):
            if not isinstance(step, dict):
                continue
            sid = _str(step.get('id')) or f'step-{si}'
            if sid in step_ids:
                base = f'step-{si}'
                sid = base
                suffix = 1
                while sid in step_ids:
                    sid = f'{base}-{suffix}'
                    suffix += 1
            step_ids.add(sid)
            sc = dict(step)
            sc['id'] = sid
            clean_steps.append(sc)
        plan['steps'] = clean_steps

    scripts = _dedupe_dicts(project.get('publicScripts'))
    out = dict(project)
    out['dirs'] = dirs
    out['requests'] = requests
    out['planGroups'] = groups
    out['plans'] = plans
    out['publicScripts'] = scripts
    return out


def insert_project_tree(conn, project: dict, *, rev: int = 1, emit_changes: bool = False) -> None:
    """把一个前端形状的 project 对象整份写进 v2 表（迁移 / 旧存档适配 / 复制用）。"""
    project = sanitize_project_tree(project)
    pid = _str(project.get('id'))
    if not pid:
        return
    at = now_ms()
    conn.execute(
        'INSERT INTO projects(id, name, description, sort, rev, created_at, updated_at) '
        'VALUES(?, ?, ?, ?, ?, ?, ?)',
        (
            pid,
            _str(project.get('name'), '未命名项目'),
            _str(project.get('description')),
            _int(project.get('sort'), 0),
            max(1, _int(rev, 1)),
            at,
            at,
        ),
    )
    # 目录：先插全部，再挂 parent（老数据可能父目录排在后面）
    for i, d in enumerate(project.get('dirs') or []):
        if not isinstance(d, dict) or not d.get('id'):
            continue
        conn.execute(
            'INSERT INTO dirs(id, project_id, parent_id, name, sort, rev) VALUES(?, ?, NULL, ?, ?, 1)',
            (str(d['id']), pid, _str(d.get('name')), _int(d.get('sort'), i)),
        )
    for d in project.get('dirs') or []:
        if isinstance(d, dict) and d.get('id') and d.get('parentId'):
            conn.execute(
                'UPDATE dirs SET parent_id = ? WHERE id = ? AND project_id = ?',
                (str(d['parentId']), str(d['id']), pid),
            )
    for i, r in enumerate(project.get('requests') or []):
        if not isinstance(r, dict) or not r.get('id'):
            continue
        doc = {k: v for k, v in r.items() if k not in ('rev',)}
        conn.execute(
            'INSERT INTO requests(id, project_id, dir_id, sort, name, method, url, doc_json, rev, updated_at) '
            'VALUES(?, ?, NULL, ?, ?, ?, ?, ?, 1, ?)',
            (
                str(r['id']),
                pid,
                _int(r.get('sort'), i),
                _str(r.get('name')),
                _str(r.get('method'), 'GET'),
                _str(r.get('url')),
                db.dumps(doc),
                at,
            ),
        )
    for r in project.get('requests') or []:
        if isinstance(r, dict) and r.get('id') and r.get('dirId'):
            conn.execute(
                'UPDATE requests SET dir_id = ? WHERE id = ? AND project_id = ?',
                (str(r['dirId']), str(r['id']), pid),
            )
    for i, g in enumerate(project.get('planGroups') or []):
        if not isinstance(g, dict) or not g.get('id'):
            continue
        conn.execute(
            'INSERT INTO plan_groups(id, project_id, name, sort, rev) VALUES(?, ?, ?, ?, 1)',
            (str(g['id']), pid, _str(g.get('name')), _int(g.get('sort'), i)),
        )
    for i, plan in enumerate(project.get('plans') or []):
        if not isinstance(plan, dict) or not plan.get('id'):
            continue
        cfg, steps, data = _split_plan(plan)
        conn.execute(
            'INSERT INTO plans(id, project_id, group_id, sort, name, config_json, data_json, rev, created_at, updated_at) '
            'VALUES(?, ?, NULL, ?, ?, ?, ?, 1, ?, ?)',
            (
                str(plan['id']),
                pid,
                _int(plan.get('sort'), i),
                _str(plan.get('name'), '未命名方案'),
                db.dumps(cfg),
                None if data is None else db.dumps(data),
                at,
                at,
            ),
        )
        for si, step in enumerate(steps):
            if not isinstance(step, dict):
                continue
            sid = str(step.get('id') or f'step-{si}')
            step_doc = dict(step)
            step_doc['id'] = sid
            conn.execute(
                'INSERT INTO plan_steps(plan_id, id, sort, step_json) VALUES(?, ?, ?, ?)',
                (str(plan['id']), sid, si, db.dumps(step_doc)),
            )
    for plan in project.get('plans') or []:
        if isinstance(plan, dict) and plan.get('id') and plan.get('groupId'):
            conn.execute(
                'UPDATE plans SET group_id = ? WHERE id = ? AND project_id = ?',
                (str(plan['groupId']), str(plan['id']), pid),
            )
    for i, s in enumerate(project.get('publicScripts') or []):
        if not isinstance(s, dict) or not s.get('id'):
            continue
        conn.execute(
            'INSERT INTO public_scripts(id, project_id, name, scope, script, sort, rev) VALUES(?, ?, ?, ?, ?, ?, 1)',
            (
                str(s['id']),
                pid,
                _str(s.get('name'), '未命名公共脚本'),
                _str(s.get('scope'), 'both'),
                _str(s.get('script')),
                _int(s.get('sort'), i),
            ),
        )
    if emit_changes:
        log_change(conn, 'project', pid, pid, 'upsert')


def insert_environment(conn, env: dict, *, rev: int = 1, emit_changes: bool = False) -> None:
    eid = _str(env.get('id'))
    if not eid:
        return
    pid = _str(env.get('projectId'))
    if not pid:
        return
    doc = {k: v for k, v in env.items() if k != 'rev'}
    conn.execute(
        'INSERT INTO environments(id, project_id, name, doc_json, rev, updated_at) VALUES(?, ?, ?, ?, ?, ?)',
        (eid, pid, _str(env.get('name')), db.dumps(doc), max(1, _int(rev, 1)), now_ms()),
    )
    if emit_changes:
        log_change(conn, 'env', eid, pid, 'upsert')
