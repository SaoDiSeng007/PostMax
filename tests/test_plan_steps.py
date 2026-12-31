"""方案步骤的纯判断（backend/engine/plan_steps.py）。

和 frontend/js/planSteps.js 是双写关系，这组用例与 tests/plan-scope.test.js、
plan-data-scope.test.js 的判定场景对齐：哪些步骤逐行跑、哪些整轮跑、失败重跑挑哪些格子。
"""
from __future__ import annotations

import unittest

from backend.engine import plan_steps as ps


def step(name, request=None, **extra):
    return {
        'id': name,
        'enabled': True,
        'request': {'name': name, 'method': 'GET', **(request or {})},
        **extra,
    }


def rec(name, status):
    return {'stepId': name, 'no': 1, 'name': name, 'method': 'GET', 'status': status}


class RequestVarTextsTest(unittest.TestCase):
    def test_collects_all_fields_in_order(self):
        req = {
            'url': 'http://x/{{a}}',
            'pathParams': [{'key': 'p', 'value': '{{b}}'}, {'key': 'off', 'value': '{{c}}', 'enabled': False}],
            'params': [{'key': 'q', 'value': '{{d}}', 'enabled': True}],
            'headers': [
                {'key': 'h', 'value': '{{e}}', 'enabled': True},
                {'key': 'h2', 'value': '{{f}}', 'enabled': False},
            ],
            'body': '{{g}}',
            'bodyForm': [{'key': 'k', 'value': '{{h}}', 'enabled': True}],
            'script': '{{i}}',
            'afterScript': '{{j}}',
        }
        self.assertEqual(
            ps.request_var_texts(req),
            [
                'http://x/{{a}}',
                'p', '{{b}}', 'off', '{{c}}',
                'q', '{{d}}',
                'h', '{{e}}', 'h2', '{{f}}',
                '{{g}}',
                'k', '{{h}}',
                '{{i}}', '{{j}}',
            ],
        )

    def test_enabled_only_skips_disabled_and_malformed_rows(self):
        req = {
            'url': '/u',
            'params': [
                {'key': 'q', 'value': '{{d}}', 'enabled': True},
                {'key': 'q2', 'value': '{{x}}', 'enabled': False},
                {'key': 'q3', 'value': '{{y}}'},  # 没写 enabled 的按停用算
                None,
            ],
            'headers': [{'key': 'h', 'value': None, 'enabled': True}],
            'script': None,
            'afterScript': '{{tail}}',
        }
        # script 为 None 时前置脚本那段固定产出空串（script_text_of 永远返回字符串），
        # headers 行 value 为 None 则被过滤掉，只剩 key 'h'。
        self.assertEqual(
            ps.request_var_texts(req, enabled_only=True),
            ['/u', 'q', '{{d}}', 'h', '', '{{tail}}'],
        )
        # 默认口径不看 enabled
        self.assertIn('q2', ps.request_var_texts(req))
        self.assertIn('q3', ps.request_var_texts(req))

    def test_public_script_reference_uses_draft(self):
        req = {
            'url': '/x',
            'script': 'inline',
            'preScriptId': 'ps-1',
            'postScriptId': 'ps-2',
            'scriptDrafts': {'ps-1': 'draft-pre {{df}}', 'ps-2': 'draft-post'},
        }
        texts = ps.request_var_texts(req)
        self.assertIn('draft-pre {{df}}', texts)
        self.assertIn('draft-post', texts)
        self.assertNotIn('inline', texts)

    def test_empty_and_none_request(self):
        self.assertEqual(ps.request_var_texts(None), ['', ''])
        self.assertEqual(ps.request_var_names(None), [])


class RequestVarNamesTest(unittest.TestCase):
    def test_dedupes_keeps_order_and_skips_literals(self):
        req = {
            'url': '{{b}}/{{a}}?x={{b}}',
            'body': '{{中文列}} {"k":"{{b}}"}',
            'script': "env.set('s', '{{a}}')",
        }
        self.assertEqual(ps.request_var_names(req), ['b', 'a', '中文列'])

    def test_literal_and_filter_tokens_keep_the_name_only(self):
        req = {'body': "{{'abc'}} {{base|sha256}} {{'x'|sha('sha256')}}"}
        self.assertEqual(ps.request_var_names(req), ['base'])


class UsesDataTest(unittest.TestCase):
    def test_uses_data_and_test_data_alike(self):
        cols = ['userId', 'name']
        self.assertFalse(ps.uses_data(step('登录', {'url': '/login?u={{user}}'}), cols))
        self.assertTrue(ps.uses_data(step('取用户', {'url': '/u?i={{userId}}'}), cols))
        self.assertTrue(ps.uses_test_data(step('取用户', {'url': '/u?i={{userId}}'}), cols))
        self.assertFalse(ps.uses_test_data(step('下单', {'body': '{"t":"{{token}}"}'}), cols))

    def test_no_columns_or_step_means_false(self):
        s = step('取用户', {'url': '/u?i={{userId}}'})
        for cols in ([], None):
            self.assertFalse(ps.uses_data(s, cols))
            self.assertFalse(ps.uses_test_data(s, cols))
        self.assertFalse(ps.uses_data(None, ['userId']))
        self.assertFalse(ps.uses_test_data(None, ['userId']))

    def test_disabled_rows_still_count_for_dependency(self):
        s = step('查', {'headers': [{'key': 'x', 'value': '{{userId}}', 'enabled': False}]})
        self.assertTrue(ps.uses_data(s, ['userId']))


class StepVerdictTest(unittest.TestCase):
    def test_http_status_at_least_400_fails(self):
        self.assertEqual(ps.step_verdict({'status': 404}, []), {'ok': False, 'error': 'HTTP 404'})
        self.assertEqual(ps.step_verdict({'status': '500'}, []), {'ok': False, 'error': 'HTTP 500'})
        self.assertEqual(ps.step_verdict({'status': 200.0}, []), {'ok': True, 'error': ''})
        self.assertEqual(ps.step_verdict({'status': 200}, []), {'ok': True, 'error': ''})

    def test_missing_or_bogus_status_is_treated_as_zero(self):
        self.assertEqual(ps.step_verdict(None, []), {'ok': True, 'error': ''})
        self.assertEqual(ps.step_verdict({}, []), {'ok': True, 'error': ''})
        self.assertEqual(ps.step_verdict({'status': 'abc'}, []), {'ok': True, 'error': ''})
        self.assertEqual(ps.step_verdict({'status': float('nan')}, []), {'ok': True, 'error': ''})

    def test_failed_assertion_fails(self):
        assertions = [{'ok': True}, {'ok': False}]
        self.assertEqual(ps.step_verdict({'status': 200}, assertions), {'ok': False, 'error': '断言未通过'})
        self.assertTrue(ps.step_verdict({'status': 200}, [{'ok': True}])['ok'])

    def test_http_failure_takes_precedence_over_assertion(self):
        self.assertEqual(
            ps.step_verdict({'status': 500}, [{'ok': False}]),
            {'ok': False, 'error': 'HTTP 500'},
        )


class StepScopesTest(unittest.TestCase):
    def test_plain_step_without_vars_runs_once(self):
        self.assertEqual(ps.step_scopes([step('登录', {'url': '/login'})], ['userId']), ['once'])

    def test_direct_column_reference_runs_each_row(self):
        self.assertEqual(ps.step_scopes([step('取用户', {'url': '/users/{{userId}}'})], ['userId']), ['each'])
        self.assertEqual(ps.step_scopes([step('取设备', {'url': '/dev?n={{摄像头名称}}'})], ['摄像头名称']), ['each'])

    def test_env_var_reference_is_not_per_row(self):
        s = step('探活', {'url': '{{baseUrl}}/ping', 'headers': [{'key': 'x', 'value': '{{tenant}}'}]})
        self.assertEqual(ps.step_scopes([s], ['userId']), ['once'])

    def test_indirect_dependency_follows_upstream_scope(self):
        steps = [
            step('登录', {'url': '/login', 'extracts': [{'to': 'token'}]}),
            step('取用户', {'url': '/users/{{userId}}', 'extracts': [{'to': 'uid'}]}),
            step('下单', {'url': '/orders', 'body': '{"uid":"{{uid}}"}'}),
            step('对账', {'url': '/check', 'headers': [{'key': 'x', 'value': '{{token}}'}]}),
        ]
        self.assertEqual(ps.step_scopes(steps, ['userId']), ['once', 'each', 'each', 'once'])

    def test_chain_propagates_to_the_end(self):
        steps = [
            step('a', {'url': '/a?u={{userId}}', 'extracts': [{'to': 'a1'}]}),
            step('b', {'url': '/b?x={{a1}}', 'extracts': [{'to': 'b1'}]}),
            step('c', {'url': '/c?y={{b1}}'}),
            step('d', {'url': '/d'}),
        ]
        self.assertEqual(ps.step_scopes(steps, ['userId']), ['each', 'each', 'each', 'once'])

    def test_only_earlier_producers_count(self):
        steps = [
            step('下单', {'body': '{"uid":"{{uid}}"}'}),
            step('取用户', {'url': '/users/{{userId}}', 'extracts': [{'to': 'uid'}]}),
        ]
        self.assertEqual(ps.step_scopes(steps, ['userId']), ['once', 'each'])

    def test_env_set_writes_count_as_produces(self):
        fixed = [
            step('签名', {'url': '/sign', 'script': "env.set('signed', 'abc')"}),
            step('下单', {'body': '{"sig":"{{signed}}"}'}),
        ]
        self.assertEqual(ps.step_scopes(fixed, []), ['once', 'once'])

        per_row = [
            step('算价', {'url': '/p', 'body': '{"u":"{{userId}}"}', 'script': "pm.variables.set('price', 1)"}),
            step('下单', {'body': '{"p":"{{price}}"}'}),
        ]
        self.assertEqual(ps.step_scopes(per_row, ['userId']), ['each', 'each'])

    def test_manual_scope_overrides_auto_detection(self):
        steps = [
            step('登录', {'url': '/login'}, scope='each'),
            step('查', {'url': '/x?u={{userId}}'}, scope='once'),
            step('下单', {'url': '/o?u={{userId}}'}),
        ]
        self.assertEqual(ps.step_scopes(steps, ['userId']), ['each', 'once', 'each'])

    def test_no_data_table_or_empty_steps(self):
        self.assertEqual(ps.step_scopes([step('查', {'url': '/x?u={{userId}}'})], []), ['once'])
        self.assertEqual(ps.step_scopes([step('a', {})], None), ['once'])
        self.assertEqual(ps.step_scopes(None, ['a']), [])
        self.assertEqual(ps.step_scopes([], ['a']), [])


class RunScheduleTest(unittest.TestCase):
    def setUp(self):
        self.steps = [
            step('登录', {'url': '/login', 'extracts': [{'to': 'token'}]}),
            step('取用户', {'url': '/u/{{uid}}'}),
            step('探活', {'url': '/ping', 'headers': [{'key': 'x', 'value': '{{token}}'}]}),
        ]

    def test_step_scope_is_default(self):
        expected = {'shared': [0, 2], 'perRow': [1]}
        self.assertEqual(ps.run_schedule(self.steps, ['uid']), expected)
        self.assertEqual(ps.run_schedule(self.steps, ['uid'], 'step'), expected)

    def test_round_scope_runs_auto_once_steps_every_round(self):
        self.assertEqual(ps.run_schedule(self.steps, ['uid'], 'round'), {'shared': [], 'perRow': [0, 1, 2]})

    def test_round_scope_only_pinned_once_is_shared(self):
        steps = [
            step('登录', {'url': '/login', 'extracts': [{'to': 'token'}]}, scope='once'),
            step('创建', {'url': '/c?id={{id}}'}),
            step('查询', {'url': '/q?t={{token}}'}),
        ]
        self.assertEqual(ps.run_schedule(steps, ['id'], 'round'), {'shared': [0], 'perRow': [1, 2]})

    def test_round_scope_pinned_each_is_not_shared(self):
        steps = [
            step('固定', {'url': '/fixed'}, scope='each'),
            step('按行', {'url': '/u?id={{id}}'}),
        ]
        self.assertEqual(ps.run_schedule(steps, ['id'], 'round'), {'shared': [], 'perRow': [0, 1]})


class RerunTargetsTest(unittest.TestCase):
    def test_failed_cell_is_target_and_upstreams_are_deps(self):
        steps = [
            step('登录', {'url': '/login', 'extracts': [{'to': 'token'}]}),
            step('取用户', {
                'url': '/u?i={{userId}}',
                'headers': [{'key': 'tk', 'value': '{{token}}'}],
                'extracts': [{'to': 'uid'}],
            }),
            step('下单', {'url': '/o', 'body': '{"uid":"{{uid}}"}'}),
        ]
        run = {
            'shared': [rec('登录', 'ok')],
            'rows': [
                {'no': 1, 'status': 'failed', 'steps': [None, rec('取用户', 'ok'), rec('下单', 'failed')]},
                {'no': 2, 'status': 'ok', 'steps': [None, rec('取用户', 'ok'), rec('下单', 'ok')]},
            ],
        }
        marks = ps.rerun_targets(run, steps, ['userId'])
        self.assertEqual(marks, {'0:2': 'target', '0:1': 'dep', '-1:0': 'dep'})

    def test_chain_brings_every_producer(self):
        steps = [
            step('a', {'url': '/a?u={{userId}}', 'extracts': [{'to': 'a1'}]}),
            step('b', {'url': '/b?x={{a1}}', 'extracts': [{'to': 'b1'}]}),
            step('c', {'url': '/c?y={{b1}}'}),
        ]
        run = {'rows': [{'no': 1, 'steps': [rec('a', 'ok'), rec('b', 'ok'), rec('c', 'failed')]}]}
        self.assertEqual(
            ps.rerun_targets(run, steps, ['userId']),
            {'0:0': 'dep', '0:1': 'dep', '0:2': 'target'},
        )

    def test_missing_counts_as_target(self):
        steps = [
            step('取用户', {'url': '/u?i={{userId}}', 'extracts': [{'to': 'uid'}]}),
            step('下单', {'url': '/o', 'body': '{"uid":"{{uid}}"}'}),
        ]
        run = {'rows': [{'no': 1, 'steps': [rec('取用户', 'failed'), rec('下单', 'missing')]}]}
        self.assertEqual(ps.rerun_targets(run, steps, ['userId']), {'0:0': 'target', '0:1': 'target'})

    def test_target_is_not_downgraded_to_dep(self):
        steps = [
            step('a', {'url': '/a?u={{userId}}', 'extracts': [{'to': 'a1'}]}),
            step('b', {'url': '/b?x={{a1}}'}),
        ]
        run = {'rows': [{'no': 1, 'steps': [rec('a', 'failed'), rec('b', 'failed')]}]}
        self.assertEqual(
            ps.rerun_targets(run, steps, ['userId']),
            {'0:0': 'target', '0:1': 'target'},
        )

    def test_nothing_to_rerun(self):
        steps = [step('a', {'url': '/a'})]
        self.assertEqual(ps.rerun_targets({'rows': [{'no': 1, 'steps': [rec('a', 'ok')]}]}, steps, []), {})
        self.assertEqual(ps.rerun_targets(None, steps, []), {})
        self.assertEqual(ps.rerun_targets({}, steps, []), {})

    def test_round_scope_records_auto_once_failure_on_real_row(self):
        steps = [
            step('登录', {'url': '/login'}),
            step('下单', {'url': '/o?id={{id}}'}),
        ]
        run = {
            'shared': [],
            'rows': [
                {'steps': [{'status': 'ok'}, {'status': 'ok'}]},
                {'steps': [{'status': 'failed'}, {'status': 'ok'}]},
            ],
        }
        self.assertIn('-1:0', ps.rerun_targets(run, steps, ['id']))
        marks = ps.rerun_targets(run, steps, ['id'], 'round')
        self.assertIn('1:0', marks)
        self.assertNotIn('-1:0', marks)

    def test_round_scope_pinned_once_failure_stays_on_shared_row(self):
        steps = [
            step('登录', {'url': '/login'}, scope='once'),
            step('下单', {'url': '/o?id={{id}}'}),
        ]
        run = {'shared': [{'status': 'failed'}], 'rows': []}
        self.assertEqual(ps.rerun_targets(run, steps, ['id'], 'round'), {'-1:0': 'target'})


class StepRepeatTest(unittest.TestCase):
    """步骤循环次数：1~999 的整数，缺失 / 非法按 1（与前端 stepRepeat 同口径）。"""

    def test_default_and_invalid_fall_back_to_one(self):
        self.assertEqual(ps.step_repeat(None), 1)
        self.assertEqual(ps.step_repeat({}), 1)
        for raw in (None, '', 0, -1, 'abc', True, False, float('nan'), float('inf')):
            self.assertEqual(ps.step_repeat({'repeat': raw}), 1, f'repeat={raw!r}')
        self.assertEqual(ps.step_repeat({'repeat': 1.5}), 1, '小数向下取整到 1')

    def test_valid_values_and_upper_bound(self):
        self.assertEqual(ps.step_repeat({'repeat': 1}), 1)
        self.assertEqual(ps.step_repeat({'repeat': '10'}), 10)
        self.assertEqual(ps.step_repeat({'repeat': 2.9}), 2)
        self.assertEqual(ps.step_repeat({'repeat': 999}), 999)
        self.assertEqual(ps.step_repeat({'repeat': 1000}), 999, '超过上限截到 999')


class RerunTargetsLoopTest(unittest.TestCase):
    """循环次数 > 1 的步骤重跑标记带「第几次」（r:s:k）；= 1 保持两段 key。"""

    def test_shared_loop_failure_marks_only_failed_loops(self):
        steps = [step('天气', {'url': '/w'}, repeat=10)]
        recs = [dict(rec('天气', 'ok'), loop=k) for k in range(1, 11)]
        recs[3]['status'] = 'failed'  # 第 4 次
        recs[6]['status'] = 'failed'  # 第 7 次
        marks = ps.rerun_targets({'shared': recs, 'rows': []}, steps, [])
        self.assertEqual(marks, {'-1:0:4': 'target', '-1:0:7': 'target'})

    def test_per_row_loop_and_upstream_expands_all_loops_as_dep(self):
        steps = [
            step('取用户', {'url': '/u?i={{userId}}', 'extracts': [{'to': 'uid'}]}, repeat=2),
            step('下单', {'url': '/o', 'body': '{"uid":"{{uid}}"}'}, repeat=3),
        ]
        recs = [
            dict(rec('取用户', 'ok'), loop=1),
            dict(rec('取用户', 'ok'), loop=2),
            dict(rec('下单', 'ok'), loop=1),
            dict(rec('下单', 'failed'), loop=2),
            dict(rec('下单', 'ok'), loop=3),
        ]
        marks = ps.rerun_targets({'rows': [{'no': 1, 'steps': recs}]}, steps, ['userId'])
        self.assertEqual(marks, {
            '0:1:2': 'target',
            '0:0:1': 'dep',
            '0:0:2': 'dep',
        })

    def test_repeat_one_keeps_two_part_key_even_with_loop_field(self):
        steps = [step('取用户', {'url': '/u?i={{userId}}'}, repeat=1)]
        recs = [dict(rec('取用户', 'failed'), loop=1)]
        marks = ps.rerun_targets({'rows': [{'no': 1, 'steps': recs}]}, steps, ['userId'])
        self.assertEqual(marks, {'0:0': 'target'})

    def test_old_record_without_loop_field_defaults_to_first_loop(self):
        steps = [step('天气', {'url': '/w'}, repeat=3)]
        recs = [rec('天气', 'failed')]  # 老记录：没有 loop 字段
        marks = ps.rerun_targets({'shared': recs, 'rows': []}, steps, [])
        self.assertEqual(marks, {'-1:0:1': 'target'})


if __name__ == '__main__':
    unittest.main()
