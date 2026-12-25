"""一键跑前后端契约测试：先让 JS 端产出结果，再把路径交给 Python 端比对。

用法：Python 解释器（需带 quickjs 以外的依赖其实不需要）：
    packaging/.venv/Scripts/python.exe tests/run_contract.py
"""
from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def main() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / 'js.json'
        env = dict(os.environ, CONTRACT_JSON_OUT=str(out))
        subprocess.run(['node', '--test', 'tests/contract-semantics.test.js'], cwd=ROOT, env=env, check=True)
        interp = Path(tmp) / 'js-interp.json'
        env2 = dict(env, CONTRACT_JS_OUT=str(interp))
        subprocess.run(['node', '--test', 'tests/contract-script-interp.test.js'], cwd=ROOT, env=env2, check=True)

        plan = Path(tmp) / 'js-plan-steps.json'
        subprocess.run(
            ['node', '--test', 'tests/contract-plan-steps.test.js'],
            cwd=ROOT,
            env=dict(env, CONTRACT_JS_PLAN_OUT=str(plan)),
            check=True,
        )
        varcat = Path(tmp) / 'js-var-catalog.json'
        subprocess.run(
            ['node', '--test', 'tests/contract-var-catalog.test.js'],
            cwd=ROOT,
            env=dict(env, CONTRACT_JS_VARCAT_OUT=str(varcat)),
            check=True,
        )
        varrules = Path(tmp) / 'js-var-rules.json'
        subprocess.run(
            ['node', '--test', 'tests/contract-var-rules.test.js'],
            cwd=ROOT,
            env=dict(env, CONTRACT_JS_VARRULES_OUT=str(varrules)),
            check=True,
        )
        url = Path(tmp) / 'js-url.json'
        subprocess.run(
            ['node', '--test', 'tests/contract-url.test.js'],
            cwd=ROOT,
            env=dict(env, CONTRACT_JS_URL_OUT=str(url)),
            check=True,
        )

        env['CONTRACT_JSON_OUT'] = str(out)
        env['CONTRACT_JS_INTERP'] = str(interp)
        env['CONTRACT_JS_PLAN_OUT'] = str(plan)
        env['CONTRACT_JS_VARCAT_OUT'] = str(varcat)
        env['CONTRACT_JS_VARRULES_OUT'] = str(varrules)
        env['CONTRACT_JS_URL_OUT'] = str(url)
        res = subprocess.run(
            [
                sys.executable, '-m', 'unittest',
                'tests.test_contract_semantics',
                'tests.test_contract_plan_steps',
                'tests.test_contract_var_catalog',
                'tests.test_contract_var_rules',
                'tests.test_contract_constants',
                'tests.test_contract_url',
                '-v',
            ],
            cwd=ROOT,
            env=env,
        )
        return res.returncode


if __name__ == '__main__':
    raise SystemExit(main())
