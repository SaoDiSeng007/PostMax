"""进程探测工具（backend/procutil.py）：pid 存活判断与可执行文件路径。

只测无需真实子进程的部分：非法输入、当前进程、明显不存在的 pid。
"""
from __future__ import annotations

import os
import sys
import unittest

from backend import procutil


class BadPidTest(unittest.TestCase):
    def test_process_alive_rejects_unparsable_or_non_positive_pid(self):
        for pid in (None, '', 'abc', '12abc', 0, -1, [], {}):
            self.assertFalse(procutil.process_alive(pid), repr(pid))

    def test_process_exe_rejects_unparsable_or_non_positive_pid(self):
        for pid in (None, '', 'abc', '12abc', 0, -1, [], {}):
            self.assertIsNone(procutil.process_exe(pid), repr(pid))


class CurrentProcessTest(unittest.TestCase):
    def test_current_process_is_alive(self):
        self.assertTrue(procutil.process_alive(os.getpid()))
        self.assertTrue(procutil.process_alive(str(os.getpid())))

    def test_current_process_exe_on_supported_platforms(self):
        exe = procutil.process_exe(os.getpid())
        if os.name == 'nt' or sys.platform.startswith('linux'):
            self.assertIsInstance(exe, str)
            self.assertTrue(os.path.isabs(exe), exe)
            self.assertTrue(os.path.exists(exe), exe)
            self.assertIn('python', os.path.basename(exe).lower())
        else:
            # macOS 目前不读进程路径，返回 None
            self.assertIsNone(exe)

    def test_missing_pid_is_not_alive(self):
        missing = 2**31 - 1
        self.assertFalse(procutil.process_alive(missing))
        self.assertIsNone(procutil.process_exe(missing))


if __name__ == '__main__':
    unittest.main()
