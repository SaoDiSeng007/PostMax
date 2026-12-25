// ---------------------------------------------------------------------------
// 测试辅助：用后端的 Python quickjs 跑沙箱脚本（见 quickjs_sandbox.py）
//
// 没有可用的 Python 环境时返回 null，调用方跳过依赖沙箱的用例。
// 优先用打包脚本建的 packaging/.venv（带 quickjs），其次回退到 PATH 上的 python。
// ---------------------------------------------------------------------------
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const HELPER = fileURLToPath(new URL('./quickjs_sandbox.py', import.meta.url));
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function findPython() {
  const venv = process.platform === 'win32'
    ? `${ROOT}packaging/.venv/Scripts/python.exe`
    : `${ROOT}packaging/.venv/bin/python`;
  if (existsSync(venv)) return venv;
  if (process.env.PYTHON) return process.env.PYTHON;
  return 'python';
}

export async function startSandbox() {
  const python = findPython();
  try {
    const probe = spawnSync(python, ['-c', 'import quickjs'], { cwd: ROOT, encoding: 'utf8' });
    if (probe.status !== 0) return null;
  } catch {
    return null;
  }

  const child = spawn(python, [HELPER], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  const pending = [];
  const rl = createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    const waiter = pending.shift();
    if (!waiter) return;
    try {
      waiter.resolve(JSON.parse(line));
    } catch (e) {
      waiter.reject(new Error(`桥接进程返回了非 JSON：${line.slice(0, 200)}`));
    }
  });
  child.on('exit', (code) => {
    while (pending.length) pending.shift().reject(new Error(`桥接进程已退出（${code}）：${stderr.slice(0, 500)}`));
  });

  const send = (payload) => new Promise((resolve, reject) => {
    pending.push({ resolve, reject });
    child.stdin.write(JSON.stringify(payload) + '\n');
  });

  try {
    await send({ op: 'ping' });
  } catch {
    child.kill();
    return null;
  }
  return {
    run: (code, { vars = {}, response = null, request = null } = {}) => send({ code, vars, response, request }),
    close: () => {
      rl.close();
      child.stdin.end();
      child.kill();
    },
  };
}
