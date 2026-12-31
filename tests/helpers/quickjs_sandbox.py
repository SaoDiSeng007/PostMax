"""测试辅助：在 Node 测试里借用后端同一个 Python quickjs 跑沙箱脚本。

前端已没有 Web Worker 版本的脚本沙箱，执行统一走 backend/engine/sandbox.js +
backend/engine/scripts.py。前端测试要验证「补全词表 == 沙箱实际暴露的 API」时，
必须问同一个沙箱，所以这里开一个常驻进程，按行收发 JSON，调用逻辑直接复用
scripts.run_script（字节码缓存、超时、内存上限都和线上一致）。

由 tests/helpers/quickjs-bridge.js 拉起；输入每行 {"code","vars","response","request"}，
输出每行 run_script 的结果（logs / changes / error…）。
"""
from __future__ import annotations

import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from backend.engine import scripts  # noqa: E402


def main() -> None:
    out = sys.stdout
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            if req.get('op') == 'ping':
                result = {'ok': True, 'ready': True}
            else:
                result = scripts.run_script(
                    req.get('code') or '',
                    req.get('vars') or {},
                    req.get('response'),
                    req.get('request'),
                )
        except Exception as e:  # noqa: BLE001
            result = {'ok': False, 'error': f'桥接进程出错：{e}', 'logs': [], 'changes': {}, 'removals': []}
        out.write(json.dumps(result, ensure_ascii=False) + '\n')
        out.flush()


if __name__ == '__main__':
    main()
