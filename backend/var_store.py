"""变量写回归档：单次发送 / 单独运行脚本产生的变量改动，由后端负责计算落点并落库。

数据归属是「环境 → 用户认证 → 用户自己的运行时数据」。
读取生效优先级（见 vars_of_state）：env.groups → user.vars → user.runtime.groups（后者覆盖前者）。
因此写回顺序按生效优先级从高到低找同名项，保证「写后读一致」：

   1. 当前用户 runtime.groups 里的同名变量：就地改（同 key 换来源时按原规则搬到自己的分区）；
   2. 当前用户认证信息里的同名变量：就地改（前面 runtime 已无同名遮蔽项）；
   3. 环境级手配分组里的同名变量：共享配置（baseUrl 之类），就地改；
   4. 都没有同名项：新写入当前用户的 runtime.groups，
      脚本 → g-script「脚本变量」，提取 → g-extract「提取的变量」。

环境里一个用户都没有时不写运行时数据；一个环境都没有时按需建「默认环境」。
这里只算「改哪些数据、落到哪儿」，真正的读-改-写事务由 repo/envs.py 的 apply_var_ops 在 db.tx() 内完成。
"""
from __future__ import annotations

import uuid

RESERVED_GROUPS = {
    'script': {'id': 'g-script', 'name': '脚本变量'},
    'extract': {'id': 'g-extract', 'name': '提取的变量'},
}
AUTO_GROUP_IDS = {'g-script', 'g-extract'}


def _new_id(prefix: str) -> str:
    return f'{prefix}-{uuid.uuid4().hex[:10]}'


def _default_env(project_id: str) -> dict:
    return {
        'id': _new_id('env'),
        'projectId': project_id,
        'name': '默认环境',
        'groups': [
            {
                'id': 'g-base',
                'name': '基础配置',
                'vars': [{'enabled': True, 'key': 'baseUrl', 'value': ''}],
            }
        ],
        'users': [],
    }


def _ensure_runtime(user: dict) -> tuple:
    """把用户运行时分区修齐；返回 (分组列表, 是否动了东西)。"""
    changed = False
    if not isinstance(user.get('runtime'), dict):
        user['runtime'] = {'groups': []}
        changed = True
    if not isinstance(user['runtime'].get('groups'), list):
        user['runtime']['groups'] = []
        changed = True
    for group in user['runtime']['groups']:
        if isinstance(group, dict) and not isinstance(group.get('vars'), list):
            group['vars'] = []
            changed = True
    return user['runtime']['groups'], changed


def _reserved_group(groups: list, spec: dict) -> dict:
    group = next((g for g in groups if isinstance(g, dict) and g.get('id') == spec['id']), None)
    if group is None:
        group = {'id': spec['id'], 'name': spec['name'], 'vars': []}
        groups.append(group)
    if not isinstance(group.get('vars'), list):
        group['vars'] = []
    return group


def _scope_of(group_id) -> str:
    if group_id == RESERVED_GROUPS['script']['id']:
        return 'script'
    if group_id == RESERVED_GROUPS['extract']['id']:
        return 'extract'
    return 'group'


def _resolve_env(envs: list, state: dict, project_id: str):
    """ensureActiveEnvValid + writableEnv：找当前项目的生效环境，没有就建默认环境。

    返回 (环境, 是否新建)。新建的默认环境也会被算进「改过的环境」。
    """
    env = next(
        (
            e
            for e in envs
            if isinstance(e, dict) and e.get('id') == state.get('activeEnvId') and e.get('projectId') == project_id
        ),
        None,
    )
    if env is not None:
        return env, False
    if state.get('_explicit_env'):
        # 调用方显式指定了非空 envId 但它已不存在：宁可不写，也不能写到别的环境上
        return None, False
    first = next(
        (e for e in envs if isinstance(e, dict) and e.get('projectId') == project_id),
        None,
    )
    if first is not None:
        state['activeEnvId'] = first.get('id') or ''
        users = first.get('users') or []
        state['activeUserId'] = (users[0].get('id') or '') if users and isinstance(users[0], dict) else ''
        return first, False
    if not project_id:
        return None, False
    env = _default_env(project_id)
    envs.append(env)
    state['activeEnvId'] = env['id']
    state['activeUserId'] = ''
    return env, True


def _resolve_user(env: dict, state: dict):
    """ensureActiveUserValid + activeUser：当前环境里真正生效的用户。

    返回 (用户, 是否动了环境)。动环境的是「users 不是数组」这种脏数据的修补。
    """
    users = env.get('users') if isinstance(env, dict) else None
    if not isinstance(users, list) or not users:
        if isinstance(env, dict) and not isinstance(env.get('users'), list):
            env['users'] = []
            return None, True
        return None, False
    chosen = next(
        (u for u in users if isinstance(u, dict) and u.get('id') == state.get('activeUserId')),
        None,
    )
    if chosen is None:
        if state.get('_explicit_user'):
            # 显式指定的 userId 已失效：不回落到 users[0] 避免写进别人的账号
            state['activeUserId'] = ''
            return None, False
        chosen = users[0] if isinstance(users[0], dict) else None
    state['activeUserId'] = (chosen.get('id') or '') if chosen else ''
    return chosen, False


def _write_item(item: dict, value, now_ms: int) -> bool:
    """就地写一个已有变量行；值和 enabled 都没变就不动（at 也不刷新）。

    脚本里写常量（如 env.set('token', 'xxx')）每次请求都会跑：值没变时不能让环境行
    跟着 UPDATE、rev+1，否则别的窗口会被反复触发环境重拉、编辑更容易撞 409。
    """
    changed = item.get('value') != value or item.get('enabled') is not True
    if changed:
        item['value'] = value
        item['enabled'] = True
        item['at'] = now_ms
    return changed


def _apply_set(env: dict, state: dict, key, value, source: str, now_ms: int, project_id: str):
    """写入一个变量。返回 (落点信息, 是否动了环境)。

    落点信息为 None 表示这次没写进去（没有用户就没有运行时数据的落点）。
    """
    user, env_changed = _resolve_user(env, state)

    # 没有用户就没有运行时数据的落点
    if user is None:
        return None, env_changed

    spec = RESERVED_GROUPS.get(source) or RESERVED_GROUPS['script']
    other_id = (
        RESERVED_GROUPS['extract']['id']
        if spec['id'] == RESERVED_GROUPS['script']['id']
        else RESERVED_GROUPS['script']['id']
    )
    groups, runtime_changed = _ensure_runtime(user)
    env_changed = env_changed or runtime_changed

    # 1a) runtime 分区里已有的同名项（当前 source 分区优先）：就地改。
    # 读取时 runtime 优先级最高，改这里下次请求立即生效，也不污染手配环境组。
    target = None
    target_group = None
    for group in groups:
        if not isinstance(group, dict) or group.get('id') == other_id:
            continue
        for item in group.get('vars') or []:
            if isinstance(item, dict) and item.get('key') == key:
                target = item
                target_group = group
    if target is not None:
        item_changed = _write_item(target, value, now_ms)
        return {
            'key': key,
            'value': value,
            'scope': _scope_of((target_group or {}).get('id')),
            'envName': env.get('name') or '',
            'groupName': (target_group or {}).get('name') or '',
            'updated': True,
        }, (env_changed or item_changed)

    # 1b) 另一个保留分区（g-script / g-extract）里有同名项：搬到当前来源分区并更新值
    other = next((g for g in groups if isinstance(g, dict) and g.get('id') == other_id), None)
    if other is not None:
        stale = next(
            (v for v in (other.get('vars') or []) if isinstance(v, dict) and v.get('key') == key),
            None,
        )
        if stale is not None:
            other['vars'].remove(stale)
            group = _reserved_group(groups, spec)
            group['vars'].append({'enabled': True, 'key': key, 'value': value, 'at': now_ms})
            return {
                'key': key,
                'value': value,
                'scope': _scope_of(group['id']),
                'envName': env.get('name') or '',
                'groupName': group['name'],
                'updated': False,
                'userName': user.get('name') or '',
            }, True

    # 2) runtime 无同名遮蔽项：当前用户认证信息里的同名变量就地改（user.vars 覆盖 env.groups）
    for item in user.get('vars') or []:
        if isinstance(item, dict) and item.get('key') == key:
            item_changed = _write_item(item, value, now_ms)
            return {
                'key': key,
                'value': value,
                'scope': 'user',
                'envName': env.get('name') or '',
                'groupName': user.get('name') or '',
                'updated': True,
            }, (env_changed or item_changed)

    # 3) runtime 与 user.vars 都无同名项：环境级手配分组里的同名变量就地改
    target = None
    target_group = None
    for group in env.get('groups') or []:
        if not isinstance(group, dict) or group.get('id') in AUTO_GROUP_IDS:
            continue
        for item in group.get('vars') or []:
            if isinstance(item, dict) and item.get('key') == key:
                target = item
                target_group = group
    if target is not None:
        item_changed = _write_item(target, value, now_ms)
        return {
            'key': key,
            'value': value,
            'scope': 'group',
            'envName': env.get('name') or '',
            'groupName': (target_group or {}).get('name') or '',
            'updated': True,
        }, (env_changed or item_changed)

    # 4) 都没有同名项：新建进当前来源对应的保留分区
    group = _reserved_group(groups, spec)
    group['vars'].append({'enabled': True, 'key': key, 'value': value, 'at': now_ms})
    return {
        'key': key,
        'value': value,
        'scope': _scope_of(group['id']),
        'envName': env.get('name') or '',
        'groupName': group['name'],
        'updated': False,
        'userName': user.get('name') or '',
    }, True


def _apply_unset(envs: list, state: dict, key, project_id: str):
    """删掉一个变量。返回被改动的环境 id（没删掉任何东西时返回空串）。"""
    # unsetEnvVar 认的是 activeEnv（按 activeEnvId 精确匹配项目内的环境），不回落、不新建
    env = next(
        (
            e
            for e in envs
            if isinstance(e, dict) and e.get('id') == state.get('activeEnvId') and e.get('projectId') == project_id
        ),
        None,
    )
    if env is None:
        return ''
    users = env.get('users') if isinstance(env.get('users'), list) else []
    user = next(
        (u for u in users if isinstance(u, dict) and u.get('id') == state.get('activeUserId')),
        None,
    )
    if user is None and users and isinstance(users[0], dict) and not state.get('_explicit_user'):
        user = users[0]

    scopes = [g for g in (env.get('groups') or []) if isinstance(g, dict) and g.get('id') not in AUTO_GROUP_IDS]
    if user is not None:
        scopes.append(user)
        runtime = user.get('runtime') if isinstance(user.get('runtime'), dict) else {}
        groups = runtime.get('groups') if isinstance(runtime.get('groups'), list) else []
        scopes.extend(g for g in groups if isinstance(g, dict))

    touched = ''
    for scope in scopes:
        items = scope.get('vars')
        if not isinstance(items, list):
            continue
        index = next((i for i, v in enumerate(items) if isinstance(v, dict) and v.get('key') == key), -1)
        if index >= 0:
            del items[index]
            touched = str(env.get('id') or '')
    return touched


def apply_ops(envs, active_env_id, active_user_id, project_id: str, ops, now_ms: int, *,
              strict_target: bool = False, touched=None):
    """按顺序执行变量操作，返回 (environments, activeEnvId, activeUserId, writes, changed)。

    ops 每项：('set', key, value, source) / ('unset', key)。
    writes 里 set 的落点信息；unset 与写不进（没用户）不产生 write。
    环境列表与其中的对象**原地修改**，便于调用方直接写回事务里读出的结构。

    changed 回答「有没有东西被改动」。以前是把整个环境列表深拷贝一份再逐项比较
    （一次写回要拷两遍整个项目的环境），现在由改动的地方自己报 —— 省掉全量深拷贝。
    touched 是可选的集合：函数把「改了哪些环境 id」填进去，
    调用方据此只写回这几行（见 backend/repo/envs.py 的 apply_var_ops）。
    """
    if not project_id:
        return envs, active_env_id, active_user_id, [], False

    working = envs if isinstance(envs, list) else []
    touched_ids = touched if isinstance(touched, set) else set()
    state = {
        'activeEnvId': active_env_id or '',
        'activeUserId': active_user_id or '',
        '_explicit_env': bool(strict_target and active_env_id),
        '_explicit_user': bool(strict_target and active_user_id),
    }
    writes = []
    envs_before = len(working)

    for op in ops or []:
        if not isinstance(op, (list, tuple)) or not op:
            continue
        kind = op[0]
        if kind == 'set' and len(op) >= 4:
            key, value, source = op[1], op[2], op[3]
            env, created = _resolve_env(working, state, project_id)
            if env is None:
                continue
            if created:
                touched_ids.add(str(env.get('id') or ''))
            landed, env_changed = _apply_set(env, state, key, value, source, now_ms, project_id)
            if env_changed:
                touched_ids.add(str(env.get('id') or ''))
            if landed is not None:
                if len(op) >= 5 and op[4]:
                    landed['stage'] = op[4]
                writes.append(landed)
        elif kind == 'unset' and len(op) >= 2:
            env_id = _apply_unset(working, state, op[1], project_id)
            if env_id:
                touched_ids.add(env_id)

    changed = (
        bool(touched_ids)
        or len(working) != envs_before
        or state['activeEnvId'] != (active_env_id or '')
        or state['activeUserId'] != (active_user_id or '')
    )
    return working, state['activeEnvId'], state['activeUserId'], writes, changed
