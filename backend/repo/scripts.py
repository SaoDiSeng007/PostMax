"""公共脚本：增删改；删除时同一事务清掉请求 / 方案步骤里的引用。"""
from __future__ import annotations

import uuid

from .. import db
from . import common
from .common import ApiError


def _new_id(prefix: str) -> str:
    return f'{prefix}-{uuid.uuid4().hex[:10]}'


def _script_out(conn, sid: str) -> dict:
    row = conn.execute('SELECT * FROM public_scripts WHERE id = ?', (sid,)).fetchone()
    if row is None:
        raise common.NotFound('公共脚本不存在，可能已被删除')
    return common.script_from_row(row)


def create_script(pid: str, payload: dict) -> dict:
    payload = payload if isinstance(payload, dict) else {}
    sid = str(payload.get('id') or '').strip() or _new_id('ps')
    name = str(payload.get('name') or '').strip() or '未命名公共脚本'
    scope = str(payload.get('scope') or 'both')
    script = str(payload.get('script') or '')
    with db.tx() as conn:
        common.require_project(conn, pid)
        row = conn.execute(
            'SELECT COALESCE(MAX(sort), -1) + 1 AS s FROM public_scripts WHERE project_id = ?', (pid,)
        ).fetchone()
        conn.execute(
            'INSERT INTO public_scripts(id, project_id, name, scope, script, sort, rev) VALUES(?, ?, ?, ?, ?, ?, 1)',
            (sid, pid, name, scope, script, int(row['s'] or 0)),
        )
        seq = common.log_change(conn, 'script', sid, pid, 'upsert')
        out = _script_out(conn, sid)
    return {'script': out, 'publicScript': out, 'seq': seq}


def update_script(sid: str, payload: dict) -> dict:
    payload = payload if isinstance(payload, dict) else {}
    with db.tx() as conn:
        row = common.require_row(conn, 'public_scripts', sid, '公共脚本不存在，可能已被删除')
        pid = row['project_id']
        common.check_rev(row, common.rev_arg(payload), 'script', common.script_from_row(row))
        name = row['name']
        scope = row['scope']
        script = row['script']
        if 'name' in payload:
            trimmed = str(payload.get('name') or '').strip()
            if trimmed:
                name = trimmed
        if 'scope' in payload:
            scope = str(payload.get('scope') or row['scope'])
        if 'script' in payload:
            script = str(payload.get('script') or '')
        conn.execute(
            'UPDATE public_scripts SET name = ?, scope = ?, script = ?, rev = rev + 1 WHERE id = ? AND rev = ?',
            (name, scope, script, sid, row['rev']),
        )
        seq = common.log_change(conn, 'script', sid, pid, 'upsert')
        updated_requests = []
        updated_plans = []
        if payload.get('syncDrafts'):
            # 与「保存到公共脚本」同一事务：把引用本脚本的所有请求草稿和方案步骤副本草稿
            # 一并写为新的脚本体，绝不出现「库改了、部分请求草稿没跟上」的半截状态。
            for r in conn.execute('SELECT * FROM requests WHERE project_id = ?', (pid,)).fetchall():
                doc = db.loads(r['doc_json'], {})
                if not isinstance(doc, dict):
                    continue
                if doc.get('preScriptId') != sid and doc.get('postScriptId') != sid:
                    continue
                drafts = doc.get('scriptDrafts')
                if not isinstance(drafts, dict):
                    drafts = {}
                    doc['scriptDrafts'] = drafts
                drafts[sid] = script
                conn.execute(
                    'UPDATE requests SET doc_json = ?, rev = rev + 1, updated_at = ? WHERE id = ?',
                    (db.dumps(doc), common.now_ms(), r['id']),
                )
                rseq = common.log_change(conn, 'request', r['id'], pid, 'upsert')
                seq = max(seq, rseq)
                fresh = conn.execute('SELECT * FROM requests WHERE id = ?', (r['id'],)).fetchone()
                updated_requests.append(common.request_from_row(fresh))
            affected_plan_ids = set()
            for s in conn.execute(
                'SELECT ps.plan_id, ps.id, ps.step_json FROM plan_steps ps '
                'JOIN plans p ON p.id = ps.plan_id WHERE p.project_id = ?',
                (pid,),
            ).fetchall():
                step = db.loads(s['step_json'], {})
                req = step.get('request') if isinstance(step, dict) else None
                if not isinstance(req, dict):
                    continue
                if req.get('preScriptId') != sid and req.get('postScriptId') != sid:
                    continue
                drafts = req.get('scriptDrafts')
                if not isinstance(drafts, dict):
                    drafts = {}
                    req['scriptDrafts'] = drafts
                drafts[sid] = script
                conn.execute(
                    'UPDATE plan_steps SET step_json = ? WHERE plan_id = ? AND id = ?',
                    (db.dumps(step), s['plan_id'], s['id']),
                )
                affected_plan_ids.add(s['plan_id'])
            for plan_id in sorted(affected_plan_ids):
                conn.execute(
                    'UPDATE plans SET rev = rev + 1, updated_at = ? WHERE id = ?',
                    (common.now_ms(), plan_id),
                )
                pseq = common.log_change(conn, 'plan', plan_id, pid, 'upsert')
                seq = max(seq, pseq)
                rev_row = conn.execute('SELECT rev FROM plans WHERE id = ?', (plan_id,)).fetchone()
                updated_plans.append({'id': plan_id, 'rev': int(rev_row['rev'] or 1)})
        out = _script_out(conn, sid)
    result = {'script': out, 'publicScript': out, 'seq': seq}
    if payload.get('syncDrafts'):
        result['requests'] = updated_requests
        result['plans'] = updated_plans
    return result


def _unlink_doc(doc: dict, sid: str) -> bool:
    changed = False
    for key in ('preScriptId', 'postScriptId'):
        if doc.get(key) == sid:
            doc[key] = ''
            changed = True
    drafts = doc.get('scriptDrafts')
    if isinstance(drafts, dict) and sid in drafts:
        drafts.pop(sid, None)
        changed = True
    return changed


def delete_script(sid: str, base_rev=None) -> dict:
    with db.tx() as conn:
        row = common.require_row(conn, 'public_scripts', sid, '公共脚本不存在，可能已被删除')
        pid = row['project_id']
        common.check_rev(row, base_rev, 'script', common.script_from_row(row))
        affected_requests = []
        for r in conn.execute('SELECT id, doc_json FROM requests WHERE project_id = ?', (pid,)):
            doc = db.loads(r['doc_json'], {})
            if isinstance(doc, dict) and _unlink_doc(doc, sid):
                conn.execute(
                    'UPDATE requests SET doc_json = ?, rev = rev + 1 WHERE id = ?',
                    (db.dumps(doc), r['id']),
                )
                common.log_change(conn, 'request', r['id'], pid, 'upsert')
                affected_requests.append(r['id'])
        affected_plans = []
        for s in conn.execute(
            'SELECT ps.plan_id, ps.id, ps.step_json FROM plan_steps ps '
            'JOIN plans p ON p.id = ps.plan_id WHERE p.project_id = ?',
            (pid,),
        ):
            step = db.loads(s['step_json'], {})
            req = step.get('request') if isinstance(step, dict) else None
            if isinstance(req, dict) and _unlink_doc(req, sid):
                conn.execute(
                    'UPDATE plan_steps SET step_json = ? WHERE plan_id = ? AND id = ?',
                    (db.dumps(step), s['plan_id'], s['id']),
                )
                affected_plans.append(s['plan_id'])
        for plan_id in sorted(set(affected_plans)):
            conn.execute('UPDATE plans SET rev = rev + 1, updated_at = ? WHERE id = ?', (common.now_ms(), plan_id))
            common.log_change(conn, 'plan', plan_id, pid, 'upsert')
        conn.execute('DELETE FROM public_scripts WHERE id = ?', (sid,))
        seq = common.log_change(conn, 'script', sid, pid, 'delete')
        remaining = [
            common.script_from_row(r)
            for r in conn.execute('SELECT * FROM public_scripts WHERE project_id = ? ORDER BY sort, id', (pid,))
        ]
    return {
        'ok': True,
        'seq': seq,
        'affectedRequests': affected_requests,
        'affectedPlans': sorted(set(affected_plans)),
        'publicScripts': remaining,
    }
