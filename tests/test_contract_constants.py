"""跨端重复常量的契约测试：前端写死的上限必须和后端同名常量一致。

有些数字两边各写一份（前后端口径要一致，但语言不同没法共享常量）：
前端那份一旦有人改漏，界面上的限制和实际执行/落盘的限制就会对不上，
而且不会有任何报错。这里直接读前端源码里的声明值，和后端常量逐个比对。
"""
from __future__ import annotations

import re
import unittest
from pathlib import Path

from backend import history, plan_runs, proxy
from backend.engine import plan_runner

FRONTEND = Path(__file__).resolve().parent.parent / 'frontend' / 'js'


def _read(rel: str) -> str:
    return (FRONTEND / rel).read_text(encoding='utf-8')


def _one(pattern: str, text: str, label: str) -> int:
    m = re.search(pattern, text)
    if not m:
        raise AssertionError(f'前端源码里找不到 {label}（正则 {pattern}）')
    return int(m.group(1))


def _product(pattern: str, text: str, label: str) -> int:
    m = re.search(pattern, text)
    if not m:
        raise AssertionError(f'前端源码里找不到 {label}（正则 {pattern}）')
    value = 1
    for part in m.group(1).split('*'):
        value *= int(part.strip())
    return value


class ContractConstantsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.store_plan = _read('store/plan.js')
        cls.store_history = _read('store/history.js')
        cls.store_send = _read('store/send.js')
        cls.plan_runner_js = _read('store/planRunner.js')
        cls.capture = _read('store/capture.js')
        cls.transfer = _read('store/projectTransfer.js')
        cls.base = _read('store/base.js')

    def test_plan_limits(self):
        self.assertEqual(
            _one(r'export const MAX_CONCURRENCY = (\d+);', self.store_plan, 'MAX_CONCURRENCY'),
            plan_runner.MAX_CONCURRENCY,
        )
        self.assertEqual(
            _one(r'export const MAX_RETRY = (\d+);', self.store_plan, 'MAX_RETRY'),
            plan_runner.MAX_RETRY,
        )
        self.assertEqual(
            _one(r'export const BIG_RUN_ROWS = (\d+);', self.plan_runner_js, 'BIG_RUN_ROWS'),
            plan_runner.BIG_RUN_ROWS,
        )

    def test_history_limits(self):
        body_limit = _product(
            r'const HISTORY_BODY_LIMIT = ([0-9* ]+);', self.store_history, 'HISTORY_BODY_LIMIT'
        )
        self.assertEqual(body_limit, history.HISTORY_BODY_LIMIT)

        store_slices = [int(n) for n in re.findall(r'state\.history = state\.history\.slice\(0, (\d+)\)', self.store_send)]
        self.assertTrue(store_slices, 'store/send.js 里找不到历史条数截断')
        for n in store_slices:
            self.assertEqual(n, history.MAX_HISTORY)

        capture_slices = [int(n) for n in re.findall(r'state\.history = state\.history\.slice\(0, (\d+)\)', self.capture)]
        self.assertTrue(capture_slices, 'capture.js 里找不到历史条数截断')
        for n in capture_slices:
            self.assertEqual(n, history.MAX_HISTORY)

        self.assertEqual(
            _one(r'const HISTORY_LIMIT = (\d+);', self.transfer, 'HISTORY_LIMIT'),
            history.MAX_HISTORY,
        )

    def test_plan_runs_keep(self):
        self.assertEqual(
            _one(r'const PLAN_RUNS_KEEP = (\d+);', self.transfer, 'PLAN_RUNS_KEEP'),
            plan_runs.MAX_PLAN_RUNS,
        )

    def test_default_timeout(self):
        self.assertEqual(
            _one(r'\btimeout: (\d+),', self.base, 'settings.timeout'),
            proxy.DEFAULT_TIMEOUT_MS,
        )


if __name__ == '__main__':
    unittest.main()
