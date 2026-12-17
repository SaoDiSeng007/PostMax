/**
 * 组装脚本共用的输出目录工具：清目录、处理「目录被占用」、暂存 / 恢复存档。
 *
 * 为什么单独拎出来：
 *   打包失败最常见的原因不是脚本 bug，而是输出目录里那份程序还在跑
 *   （dist\PostMax-...-browser-x64\postmax-backend.exe 双击 bat 启动后就是就地运行的），
 *   Windows 不允许删正在执行的 exe，Node 的 rmSync 直接抛 EPERM，满屏栈还看不出为什么。
 *   这里统一做三件事：
 *     1. 删之前 / 删不动时，查出并结束从该目录启动的进程（数据已落盘，存档会先挪走）；
 *     2. 清目录重试几次，仍删不掉就给一句能看懂的说明；
 *     3. 上次打包中断留下的暂存数据（.build\parked-data）在数据目录缺失时自动放回，
 *        而不是当垃圾删掉。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY', 'EEXIST']);

/** 同步等待（脚本是纯同步流程，不引异步） */
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function rmOnce(target) {
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
}

/** 删除文件 / 目录，遇到短暂占用重试；不存在时安静返回 */
export function removePath(target) {
  if (!fs.existsSync(target)) return;
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    try {
      rmOnce(target);
      return;
    } catch (e) {
      lastErr = e;
      if (!BUSY.has(e.code)) throw e;
      sleep(250);
    }
  }
  throw lastErr;
}

const LIST_PS = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$dir = $env:POSTMAX_LOCK_DIR.TrimEnd('\\') + '\\'
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
  Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($dir, [System.StringComparison]::OrdinalIgnoreCase) } |
  ForEach-Object { "$($_.ProcessId)\`t$($_.Name)\`t$($_.ExecutablePath)" }
`;

/** 找出所有「可执行文件位于 dir 之下」的进程 */
export function runningUnder(dir) {
  const root = path.resolve(dir);
  let out = '';
  try {
    out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', LIST_PS], {
      env: { ...process.env, POSTMAX_LOCK_DIR: root },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return [];
  }
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [pid, name, exe] = line.split('\t');
      return { pid: Number(pid), name, exe };
    })
    .filter((p) => Number.isInteger(p.pid) && p.pid > 0 && p.pid !== process.pid);
}

function killProcess(pid) {
  try {
    // /T 连子进程一起收（PyInstaller 单文件 exe 有引导进程 + 真正的 Python 进程两个）
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {
    /* 已经退出了就算了 */
  }
}

/** 结束列表里的进程，并等到句柄真正放开 */
function stopAndWait(dir, procs, label) {
  for (const p of procs) {
    console.log(`[打包] 结束仍在运行的旧版程序：${p.name} (PID ${p.pid})`);
    console.log(`        ${p.exe}`);
    killProcess(p.pid);
  }
  console.log(`[打包] ${label}：已停止旧进程，继续重建输出目录（存档已先挪出，不会丢）`);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    sleep(200);
    const left = runningUnder(dir);
    if (!left.length) return;
    for (const p of left) killProcess(p.pid);
  }
}

/**
 * 清空并重建输出目录。
 * 目录被占用时先结束「从该目录启动的进程」，仍删不掉就抛出可读的说明。
 */
export function resetOutputDir(dir, label = '输出目录') {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    return;
  }

  const killed = new Set();
  let lastErr = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      rmOnce(dir);
      return;
    } catch (e) {
      lastErr = e;
      if (!BUSY.has(e.code)) break;

      const fresh = runningUnder(dir).filter((p) => !killed.has(p.pid));
      if (fresh.length) {
        fresh.forEach((p) => killed.add(p.pid));
        stopAndWait(dir, fresh, label);
      }
      sleep(350);
    }
  }

  const procs = runningUnder(dir);
  const lines = [
    `${label}删不掉（被占用）：${dir}`,
    `  Windows 报错：${lastErr ? lastErr.message : '未知'}`,
  ];
  if (procs.length) {
    lines.push('  还在运行的进程：');
    procs.forEach((p) => lines.push(`    ${p.name} (PID ${p.pid})  ${p.exe}`));
  }
  lines.push('  办法：关掉还在运行的 PostMax / 停在这个文件夹里的资源管理器窗口 / 杀毒软件扫描，然后重跑打包。');
  throw new Error(lines.join('\n'));
}

/**
 * 把 src 目录挪到一边暂存（优先 rename；跨盘或被占用时退回复制）。
 * 用于清输出目录前保护里面的 data\（就地运行的存档不能删）。
 */
export function stashDir(src, parked) {
  if (!fs.existsSync(src)) return false;
  removePath(parked);
  fs.mkdirSync(path.dirname(parked), { recursive: true });
  try {
    fs.renameSync(src, parked);
  } catch {
    fs.cpSync(src, parked, { recursive: true });
    removePath(src);
  }
  return true;
}

/** 把暂存目录放回 dest（覆盖），放回成功后才删暂存 */
export function restoreDir(parked, dest) {
  if (!fs.existsSync(parked)) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  removePath(dest);
  fs.cpSync(parked, dest, { recursive: true });
  removePath(parked);
}

/**
 * 上次打包中途失败会在 .build 留下 parked-data，而输出目录的 data\ 可能已被删掉。
 * 这时先把暂存放回 data\，绝不能再把它当垃圾清掉。
 */
export function recoverParked(dataDir, parked, label = '输出目录') {
  if (fs.existsSync(parked) && !fs.existsSync(dataDir)) {
    console.log(`[打包] 发现上次打包残留的存档暂存，先放回 ${label}的 data\\`);
    restoreDir(parked, dataDir);
  }
}
