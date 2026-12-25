"""前后端双实现契约测试（URL 组装）。

fixture（tests/fixtures/contract-url.json）由 JS 端
tests/contract-url.test.js 共用同一份：两边各跑一遍，结果必须逐条一致。

**后端 final_url 是「实际发出去的地址」的唯一实现**（backend/engine/vars.py）。
前端 api.js 的 finalUrl 必须与它逐字一致：两边算出两个地址时，
同一段签名脚本在「单独运行」和「实际发送」时会签出两个值。

JS 端算出的结果写到临时 JSON（环境变量 CONTRACT_JS_URL_OUT），
本测试找不到时跳过；用 tests/run_contract.py 可一键生成并比对。
"""
from __future__ import annotations

import json
import os
import unittest
from pathlib import Path

from backend.engine import vars as engine_vars

FIXTURE = Path(__file__).resolve().parent / 'fixtures' / 'contract-url.json'


class ContractUrlTest(unittest.TestCase):
    def setUp(self):
        self.fixture = json.loads(FIXTURE.read_text(encoding='utf-8'))

    def _js(self):
        out = os.environ.get('CONTRACT_JS_URL_OUT', '')
        if not out or not Path(out).exists():
            self.skipTest('未提供 JS 端结果（CONTRACT_JS_URL_OUT），由 tests/run_contract.py 生成')
        return json.loads(Path(out).read_text(encoding='utf-8'))['url']

    def test_final_url_matches(self):
        js = self._js()
        self.assertEqual(len(js), len(self.fixture['cases']))
        for i, case in enumerate(self.fixture['cases']):
            with self.subTest(name=case['name']):
                self.assertEqual(
                    engine_vars.final_url(case['request'], case['vars']),
                    js[i]['finalUrl'],
                )

    def test_request_info_matches(self):
        js = self._js()
        for i, case in enumerate(self.fixture['cases']):
            with self.subTest(name=case['name']):
                py = engine_vars.request_info(case['request'], case['vars'])
                other = js[i]['requestInfo']
                for key in ('method', 'url', 'host', 'path'):
                    self.assertEqual(py[key], other[key], f'{key} 不一致')
                self.assertEqual(py['query'], other['query'], 'query 不一致')

    def test_baseline_sanity(self):
        """不依赖 JS 端也能自证：fixture 覆盖了正反两类。"""
        cases = self.fixture['cases']
        got = [
            engine_vars.final_url(c['request'], c['vars'])
            for c in cases
        ]
        # 变量值带 & 时必须编码（否则会被读成另一个参数）
        amp = next(i for i, c in enumerate(cases) if '带 &' in c['name'])
        self.assertIn('%26', got[amp])
        # 漏配的变量原样留着
        missing = next(i for i, c in enumerate(cases) if '漏配' in c['name'])
        self.assertIn('{{v}}', got[missing])
        # 字面量 query 不动
        literal = next(i for i, c in enumerate(cases) if '字面量' in c['name'])
        self.assertTrue(got[literal].endswith('?a=1&b=2'))
        # fragment 同样插值、不编码，query 段变量值仍编码
        frag = next(i for i, c in enumerate(cases) if c['name'] == 'fragment 同样插值：不编码')
        self.assertEqual(got[frag], 'https://api.example.com/p?q=x%26y#frag-x&y')
        # fragment 里的 ? 不算 query：相对地址 path 也不含 # 之后的部分
        rel = next(i for i, c in enumerate(cases) if c['name'] == '相对地址：fragment 里的问号不算参数也不进 path')
        info = engine_vars.request_info(cases[rel]['request'], cases[rel]['vars'])
        self.assertEqual(info['path'], '/p')
        self.assertEqual(info['query'], {})


if __name__ == '__main__':
    unittest.main()
