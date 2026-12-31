"""前后端双实现契约测试（方案步骤纯判断）。

fixture（tests/fixtures/contract-plan-steps.json）由 JS 端
tests/contract-plan-steps.test.js 共用同一份：两边各跑一遍，结果必须逐条一致。
对应后端 backend/engine/plan_steps.py 与前端 frontend/js/planSteps.js。

JS 端算出的结果写到临时 JSON（环境变量 CONTRACT_JS_PLAN_OUT），
本测试找不到时跳过；用 tests/run_contract.py 可一键生成并比对。
"""
from __future__ import annotations

import json
import os
import unittest
from pathlib import Path

from backend.engine import plan_steps as ps

FIXTURE = Path(__file__).resolve().parent / 'fixtures' / 'contract-plan-steps.json'


def rerun_out(case):
    marks = ps.rerun_targets(
        case.get('run'),
        case.get('steps'),
        case.get('columns'),
        case.get('dataScope') or 'step',
    )
    return sorted(([key, kind] for key, kind in marks.items()), key=lambda kv: kv[0])


class ContractPlanStepsTest(unittest.TestCase):
    def setUp(self):
        self.fixture = json.loads(FIXTURE.read_text(encoding='utf-8'))

    def js_result(self):
        out = os.environ.get('CONTRACT_JS_PLAN_OUT', '')
        if not out or not Path(out).exists():
            self.skipTest('未提供 JS 端结果（CONTRACT_JS_PLAN_OUT），由 tests/run_contract.py 生成')
        return json.loads(Path(out).read_text(encoding='utf-8'))

    def test_request_var_texts_and_names_match_js(self):
        js = self.js_result()
        cases = self.fixture['requestVarCases']
        self.assertEqual(js['requestVarTexts'], [
            ps.request_var_texts(c['request'], bool(c.get('enabledOnly'))) for c in cases
        ])
        self.assertEqual(js['requestVarNames'], [
            ps.request_var_names(c['request'], bool(c.get('enabledOnly'))) for c in cases
        ])

    def test_uses_data_match_js(self):
        js = self.js_result()
        cases = self.fixture['usesDataCases']
        self.assertEqual(js['usesData'], [ps.uses_data(c['step'], c['columns']) for c in cases])
        self.assertEqual(js['usesTestData'], [ps.uses_test_data(c['step'], c['columns']) for c in cases])

    def test_step_verdict_match_js(self):
        js = self.js_result()
        mine = [ps.step_verdict(c['result'], c['assertions']) for c in self.fixture['stepVerdictCases']]
        self.assertEqual(js['stepVerdict'], mine)

    def test_step_scopes_match_js(self):
        js = self.js_result()
        mine = [ps.step_scopes(c['steps'], c['columns']) for c in self.fixture['stepScopesCases']]
        self.assertEqual(js['stepScopes'], mine)

    def test_run_schedule_match_js(self):
        js = self.js_result()
        mine = [
            ps.run_schedule(c['steps'], c['columns'], c.get('dataScope') or 'step')
            for c in self.fixture['runScheduleCases']
        ]
        self.assertEqual(js['runSchedule'], mine)

    def test_rerun_targets_match_js(self):
        js = self.js_result()
        mine = [rerun_out(c) for c in self.fixture['rerunTargetsCases']]
        self.assertEqual(js['rerunTargets'], mine)

    def test_step_produces_match_js(self):
        js = self.js_result()
        mine = [sorted(ps.step_produces(c['step'])) for c in self.fixture['stepProducesCases']]
        self.assertEqual(js['stepProduces'], mine)

    def test_baseline_sanity(self):
        """不依赖 JS 端也能自证：fixture 覆盖了 each / once 与通过 / 失败两类。"""
        scopes = [s for c in self.fixture['stepScopesCases'] for s in ps.step_scopes(c['steps'], c['columns'])]
        self.assertIn('each', scopes)
        self.assertIn('once', scopes)
        verdicts = [ps.step_verdict(c['result'], c['assertions']) for c in self.fixture['stepVerdictCases']]
        self.assertTrue(any(v['ok'] for v in verdicts))
        self.assertTrue(any(not v['ok'] for v in verdicts))


if __name__ == '__main__':
    unittest.main()
