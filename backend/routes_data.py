"""实体数据接口：项目 / 目录 / 接口 / 方案 / 环境 / 脚本 / 偏好 / 变更流。

所有写接口都走 repo 层（一个事务、行级 rev 乐观锁、同事务写 changes）；
错误统一转成 JSON：{error, code}，冲突额外带 {conflict:true, entity, current}。
"""
from __future__ import annotations

import sqlite3

from flask import jsonify, request

from . import jobs
from .repo import common, envs, imports, plans, projects, scripts, sync, tree
from .repo.common import ApiError


def _body() -> dict:
    raw = request.get_data() or b''
    if not raw.strip():
        return {}
    payload = request.get_json(silent=True)
    if payload is None:
        raise ApiError(400, '请求体不是合法的 JSON')
    if not isinstance(payload, dict):
        raise ApiError(400, '请求体必须是 JSON 对象')
    return payload


def _base_rev(payload: dict | None = None):
    """删除类接口的 baseRev 可以放在查询串，也可以放在 JSON 体里。"""
    if payload is None and request.data:
        body = request.get_json(silent=True)
        if isinstance(body, dict):
            payload = body
    raw = request.args.get('baseRev')
    if raw in (None, '') and isinstance(payload, dict):
        raw = payload.get('baseRev')
    if raw in (None, ''):
        return None
    if isinstance(raw, bool) or not isinstance(raw, (str, int)):
        raise ApiError(400, 'baseRev 必须是整数')
    if isinstance(raw, str) and not raw.strip().lstrip('-').isdigit():
        raise ApiError(400, 'baseRev 必须是整数')
    try:
        return int(raw)
    except (TypeError, ValueError):
        raise ApiError(400, 'baseRev 必须是整数')


def register(app) -> None:
    @app.errorhandler(ApiError)
    def handle_api_error(e: ApiError):
        return jsonify(e.body()), e.status

    @app.errorhandler(sqlite3.IntegrityError)
    def handle_integrity_error(e):
        # 重复自定义 id、外键冲突等不能漏成 HTML 500（前端只认 JSON 错误契约）
        app.logger.warning('实体写入触发数据库约束：%s', e)
        return jsonify({'error': '数据已存在或关联约束不满足', 'code': 'integrity-error'}), 409

    # ------------------------------------------------------------------
    # 启动 / 读取 / 变更流
    # ------------------------------------------------------------------

    @app.get('/api/bootstrap')
    def data_bootstrap():
        return jsonify(projects.bootstrap())

    @app.get('/api/changes')
    def data_changes():
        raw = request.args.get('since')
        try:
            since = int(raw) if raw not in (None, '') else 0
        except (TypeError, ValueError):
            return jsonify({'error': 'since 必须是整数'}), 400
        limit_raw = request.args.get('limit')
        try:
            limit = int(limit_raw) if limit_raw not in (None, '') else 500
        except (TypeError, ValueError):
            return jsonify({'error': 'limit 必须是整数'}), 400
        project_id = request.args.get('projectId') or None
        return jsonify(sync.list_changes(since, project_id, limit))

    # ------------------------------------------------------------------
    # 项目
    # ------------------------------------------------------------------

    @app.get('/api/projects/<pid>')
    def data_get_project(pid):
        return jsonify(projects.get_project_bundle(pid))

    @app.post('/api/projects')
    def data_create_project():
        out = projects.create_project(_body())
        return jsonify(out), 201

    @app.patch('/api/projects/<pid>')
    def data_update_project(pid):
        return jsonify(projects.update_project(pid, _body()))

    @app.delete('/api/projects/<pid>')
    def data_delete_project(pid):
        base_rev = _base_rev(request.get_json(silent=True) if request.data else None)
        # 先校验并事务删库（404 / 409 直接抛，不碰在跑任务）；真删掉了再叫停任务
        out = projects.delete_project(pid, base_rev)
        try:
            jobs.get_manager().cancel_project(pid)
        except Exception:  # noqa: BLE001 - 任务清理失败不挡住删除结果
            pass
        return jsonify(out)

    @app.post('/api/projects/<pid>/duplicate')
    def data_duplicate_project(pid):
        return jsonify(projects.duplicate_project(pid, _body())), 201

    # 批量导入：项目包 / OpenAPI 落库（一个事务，见 repo/imports.py）
    @app.post('/api/projects/import')
    def data_import_project():
        return jsonify(imports.create_project_with_content(_body())), 201

    @app.put('/api/projects/<pid>/content')
    def data_replace_project_content(pid):
        return jsonify(imports.replace_project_content(pid, _body()))

    # ------------------------------------------------------------------
    # 目录 / 接口
    # ------------------------------------------------------------------

    @app.post('/api/projects/<pid>/dirs')
    def data_create_dir(pid):
        out = tree.create_dir(pid, _body())
        return jsonify(out), 201

    @app.patch('/api/dirs/<did>')
    def data_update_dir(did):
        return jsonify(tree.update_dir(did, _body()))

    @app.delete('/api/dirs/<did>')
    def data_delete_dir(did):
        return jsonify(tree.delete_dir(did, _base_rev()))

    @app.post('/api/projects/<pid>/requests')
    def data_create_request(pid):
        out = tree.create_request(pid, _body())
        return jsonify(out), 201

    @app.put('/api/requests/<rid>')
    def data_update_request(rid):
        return jsonify(tree.update_request(rid, _body()))

    @app.delete('/api/requests/<rid>')
    def data_delete_request(rid):
        return jsonify(tree.delete_request(rid, _base_rev()))

    @app.post('/api/projects/<pid>/tree/move')
    def data_move_tree(pid):
        return jsonify(tree.move_nodes(pid, _body()))

    @app.post('/api/projects/<pid>/tree/delete')
    def data_delete_tree(pid):
        return jsonify(tree.delete_tree(pid, _body()))

    # ------------------------------------------------------------------
    # 方案 / 方案目录
    # ------------------------------------------------------------------

    @app.post('/api/projects/<pid>/plans')
    def data_create_plan(pid):
        out = plans.create_plan(pid, _body())
        return jsonify(out), 201

    @app.get('/api/plans/<plan_id>')
    def data_get_plan(plan_id):
        return jsonify({'plan': plans.get_plan(plan_id)})

    @app.put('/api/plans/<plan_id>')
    def data_save_plan(plan_id):
        return jsonify(plans.save_plan(plan_id, _body()))

    @app.patch('/api/plans/<plan_id>')
    def data_update_plan_meta(plan_id):
        return jsonify(plans.update_plan_meta(plan_id, _body()))

    @app.patch('/api/plans/<plan_id>/data')
    def data_save_plan_data(plan_id):
        return jsonify(plans.save_plan_data(plan_id, _body()))

    @app.delete('/api/plans/<plan_id>')
    def data_delete_plan(plan_id):
        base_rev = _base_rev(request.get_json(silent=True) if request.data else None)
        out = plans.delete_plan(plan_id, base_rev)
        try:
            jobs.get_manager().cancel_plan(plan_id)
        except Exception:  # noqa: BLE001
            pass
        return jsonify(out)

    @app.post('/api/projects/<pid>/plan-groups')
    def data_create_plan_group(pid):
        out = plans.create_plan_group(pid, _body())
        return jsonify(out), 201

    @app.patch('/api/plan-groups/<gid>')
    def data_update_plan_group(gid):
        return jsonify(plans.update_plan_group(gid, _body()))

    @app.delete('/api/plan-groups/<gid>')
    def data_delete_plan_group(gid):
        return jsonify(plans.delete_plan_group(gid, _base_rev()))

    # ------------------------------------------------------------------
    # 环境 / 偏好 / 公共脚本
    # ------------------------------------------------------------------

    @app.get('/api/projects/<pid>/environments')
    def data_list_environments(pid):
        return jsonify({'environments': envs.list_environments(pid)})

    @app.post('/api/projects/<pid>/environments')
    def data_create_environment(pid):
        out = envs.create_environment(pid, _body())
        return jsonify(out), 201

    @app.put('/api/environments/<eid>')
    def data_save_environment(eid):
        return jsonify(envs.save_environment(eid, _body()))

    @app.delete('/api/environments/<eid>')
    def data_delete_environment(eid):
        return jsonify(envs.delete_environment(eid, _base_rev()))

    @app.get('/api/prefs')
    def data_get_prefs():
        return jsonify(projects.get_prefs())

    @app.put('/api/prefs')
    def data_save_prefs():
        return jsonify(projects.save_prefs(_body()))

    @app.post('/api/projects/<pid>/scripts')
    def data_create_script(pid):
        out = scripts.create_script(pid, _body())
        return jsonify(out), 201

    @app.put('/api/scripts/<sid>')
    def data_update_script(sid):
        return jsonify(scripts.update_script(sid, _body()))

    @app.delete('/api/scripts/<sid>')
    def data_delete_script(sid):
        return jsonify(scripts.delete_script(sid, _base_rev()))
