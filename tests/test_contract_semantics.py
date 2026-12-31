"""前后端插值契约测试（JSON body 插值 + 脚本插值）与断言后端基线自检。

断言 / 提取已收归后端唯一实现（frontend/js/assert.js 不再保留执行副本），
不再比对双端 reason 文本；它们的后端语义由 tests/test_assertions.py 覆盖。
插值仍是前后端各跑一份（界面预览 vs 后端发送），必须逐条一致。

JS 端结果写到临时 JSON（环境变量 CONTRACT_JSON_OUT / CONTRACT_JS_INTERP），
本测试找不到时跳过；用 tests/run_contract.py 可一键生成并比对。
"""
from __future__ import annotations

import json
import os
import unittest
from pathlib import Path

from backend.engine import assertions, vars as vars_py

FIXTURE = Path(__file__).resolve().parent / 'fixtures' / 'contract-cases.json'


def load_cases():
    return json.loads(FIXTURE.read_text(encoding='utf-8'))


class ContractSemanticsTest(unittest.TestCase):
    def setUp(self):
        self.cases = load_cases()
        self.response = self.cases['response']

    def test_json_interpolation_matches_js_side(self):
        out = os.environ.get('CONTRACT_JSON_OUT', '')
        if not out or not Path(out).exists():
            self.skipTest('未提供 JS 端结果（CONTRACT_JSON_OUT），由 tests/run_contract.py 生成')
        js = json.loads(Path(out).read_text(encoding='utf-8'))['jsonInterp']
        fixture = json.loads((FIXTURE.parent / 'contract-json-interp.json').read_text(encoding='utf-8'))
        self.assertEqual(len(js), len(fixture['cases']))
        for i, (case, want) in enumerate(zip(fixture['cases'], js)):
            got = vars_py.interpolate_json(vars_py.strip_json_comments(case['body']), fixture['vars'])
            with self.subTest(index=i, name=case['name']):
                self.assertEqual(got, want)
                if '漏配' not in case['name']:
                    json.loads(got)

    def test_script_interpolation_matches_js_side(self):
        out = os.environ.get('CONTRACT_JS_INTERP', '')
        if not out or not Path(out).exists():
            self.skipTest('未提供 JS 端脚本插值结果（CONTRACT_JS_INTERP）')
        js = json.loads(Path(out).read_text(encoding='utf-8'))['scriptInterp']
        fixture = json.loads((FIXTURE.parent / 'contract-script-interp.json').read_text(encoding='utf-8'))
        for i, (case, want) in enumerate(zip(fixture['cases'], js)):
            got = vars_py.interpolate_script(case['code'], fixture['vars'])
            with self.subTest(index=i, name=case['name']):
                self.assertEqual(got['code'], want['code'])
                self.assertEqual(got['missing'], want['missing'])

    def test_baseline_sanity(self):
        """不依赖 JS 端也能自证：fixture 本身覆盖了通过 / 失败 / 提取三类。"""
        res = assertions.run_assertions(self.cases['assertions'], self.response)
        self.assertTrue(any(r['ok'] for r in res))
        self.assertTrue(any(not r['ok'] for r in res))
        ext = assertions.run_extracts(self.cases['extracts'], self.response)
        self.assertTrue(any(r['ok'] for r in ext))
        self.assertTrue(any(not r['ok'] and r.get('reason') for r in ext))


if __name__ == '__main__':
    unittest.main()
