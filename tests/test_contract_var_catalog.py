"""前后端双实现契约测试（脚本静态扫描 / 步骤产出）。

fixture（tests/fixtures/contract-var-catalog.json）由 JS 端
tests/contract-var-catalog.test.js 共用同一份：两边各跑一遍，结果必须逐条一致。
JS 端算出的结果写到临时 JSON（环境变量 CONTRACT_JS_VARCAT_OUT），
本测试找不到时跳过；用 tests/run_contract.py 可一键生成并比对。
"""
from __future__ import annotations

import json
import os
import unittest
from pathlib import Path

from backend.engine import var_catalog as vc

FIXTURE = Path(__file__).resolve().parent / 'fixtures' / 'contract-var-catalog.json'


class ContractVarCatalogTest(unittest.TestCase):
    def setUp(self):
        self.cases = json.loads(FIXTURE.read_text(encoding='utf-8'))['scriptCases']

    def test_js_result_available(self):
        out = os.environ.get('CONTRACT_JS_VARCAT_OUT', '')
        if not out or not Path(out).exists():
            self.skipTest('未提供 JS 端结果（CONTRACT_JS_VARCAT_OUT），由 tests/run_contract.py 生成')
        js = json.loads(Path(out).read_text(encoding='utf-8'))
        for i, case in enumerate(self.cases):
            with self.subTest(index=i, name=case['name']):
                self.assertEqual(vc.var_names_of_script(case['text']), js['varNames'][i])
                self.assertEqual(vc.has_dynamic_script_writes(case['text']), js['hasDynamic'][i])

    def test_baseline_sanity(self):
        """不依赖 JS 端也能自证：fixture 覆盖了静态 / 动态 / 空三类。"""
        names = [vc.var_names_of_script(c['text']) for c in self.cases]
        dynamic = [vc.has_dynamic_script_writes(c['text']) for c in self.cases]
        self.assertTrue(any(names))
        self.assertTrue(any(not n for n in names))
        self.assertIn(True, dynamic)
        self.assertIn(False, dynamic)


if __name__ == '__main__':
    unittest.main()
