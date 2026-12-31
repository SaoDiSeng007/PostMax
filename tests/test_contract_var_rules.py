"""前后端双实现契约测试（内置变量 / 过滤器 / 变量表合成）。

fixture（tests/fixtures/contract-var-rules.json）由 JS 端
tests/contract-var-rules.test.js 共用同一份：两边各跑一遍，结果必须逐条一致。
JS 端算出的结果写到临时 JSON（环境变量 CONTRACT_JS_VARRULES_OUT），
本测试找不到时跳过；用 tests/run_contract.py 可一键生成并比对。
"""
from __future__ import annotations

import json
import os
import unittest
from pathlib import Path

from backend.engine import vars as engine_vars

FIXTURE = Path(__file__).resolve().parent / 'fixtures' / 'contract-var-rules.json'


class ContractVarRulesTest(unittest.TestCase):
    def setUp(self):
        self.fixture = json.loads(FIXTURE.read_text(encoding='utf-8'))

    def _js(self):
        out = os.environ.get('CONTRACT_JS_VARRULES_OUT', '')
        if not out or not Path(out).exists():
            self.skipTest('未提供 JS 端结果（CONTRACT_JS_VARRULES_OUT），由 tests/run_contract.py 生成')
        return json.loads(Path(out).read_text(encoding='utf-8'))

    def test_builtin_names_match(self):
        js = self._js()
        names = self.fixture['builtinNames']
        self.assertEqual(js['builtinNames'], names)
        for i, name in enumerate(names):
            with self.subTest(name=name):
                self.assertEqual(engine_vars.is_builtin_var(name), js['hasBuiltin'][i])

    def test_js_builtin_list_are_all_builtin_here(self):
        js = self._js()
        self.assertTrue(js['builtinList'])
        for name in js['builtinList']:
            with self.subTest(name=name):
                self.assertTrue(engine_vars.is_builtin_var(name))

    def test_filter_names_and_outputs_match(self):
        js = self._js()
        self.assertEqual(sorted(engine_vars.VAR_FILTERS), sorted(js['filterNames']))
        values = self.fixture['filters']['values']
        for filter_name in self.fixture['filters']['names']:
            expected = js['filterOutputs'][filter_name]
            fn = engine_vars.VAR_FILTERS[filter_name]
            self.assertEqual([fn(v) for v in values], expected)

    def test_vars_table_matches(self):
        js = self._js()
        cases = self.fixture['varCases']
        self.assertEqual(len(js['vars']), len(cases))
        for i, case in enumerate(cases):
            with self.subTest(index=i, name=case['name']):
                py = engine_vars.vars_of_state(
                    {'environments': case['environments']},
                    case['projectId'],
                    case['envId'],
                    case['userId'],
                )
                self.assertEqual(py, js['vars'][i])

    def test_baseline_sanity(self):
        """不依赖 JS 端也能自证：fixture 覆盖了正反两类。"""
        names = self.fixture['builtinNames']
        self.assertIn('$datetime-8h', names)
        self.assertIn('token', names)
        self.assertTrue(engine_vars.is_builtin_var('$datetime-8h'))
        self.assertFalse(engine_vars.is_builtin_var('token'))
        has_false = any(not engine_vars.is_builtin_var(n) for n in names)
        has_true = any(engine_vars.is_builtin_var(n) for n in names)
        self.assertTrue(has_true and has_false)

    def test_baseline_vars_table_sanity(self):
        cases = self.fixture['varCases']
        got = [
            engine_vars.vars_of_state(
                {'environments': c['environments']}, c['projectId'], c['envId'], c['userId']
            )
            for c in cases
        ]
        self.assertTrue(any(got), '至少有一种情况合成出变量')
        self.assertTrue(any(not g for g in got), '至少有一种情况是空表')
        self.assertEqual(got[0].get('token'), 'rt-token', '运行时覆盖用户认证与环境级')


if __name__ == '__main__':
    unittest.main()
