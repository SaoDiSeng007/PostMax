/**
 * 后端 exe 的唯一定位逻辑（make-portable / make-browser-package 共用）。
 *
 * 为什么要「挑最新」而不是按固定顺序取第一个：
 *   build-backend.mjs 的产物落在 src-tauri\binaries\postmax-backend-<triple>.exe；
 *   src-tauri\target\release\postmax-backend.exe 是 tauri build 顺手拷过去的副本。
 *   只出浏览器版时根本不跑 tauri build，release 里那份还停在上一次 ——
 *   按固定顺序取它，就会把「昨天的后端 + 今天的前端」打进包里：新加的功能
 *   在包里看不见，排查起来像功能压根没做。
 */
import fs from 'node:fs';
import path from 'node:path';

export const TARGET = process.env.POSTMAX_TARGET || 'x86_64-pc-windows-msvc';
const SUFFIX = process.platform === 'win32' ? '.exe' : '';

const stamp = (ms) => {
  // 自己拼时间：toLocaleString 跟着系统区域变，日志里出现过 2026/11/3 上午9:05 这种
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

export function backendCandidates(here, version) {
  return [
    // 真正的构建产物
    path.join(here, 'src-tauri', 'binaries', `postmax-backend-${TARGET}${SUFFIX}`),
    // tauri build 拷过来的副本
    path.join(here, 'src-tauri', 'target', 'release', `postmax-backend${SUFFIX}`),
    // 之前组装好的便携版（改打包脚本时不必为了一个 exe 重编）
    path.join(here, 'dist', `PostMax-${version}-portable`, `postmax-backend${SUFFIX}`),
  ];
}

/**
 * @returns {string|null} 最新的那份后端 exe；一份都没有时返回 null
 */
export function findBackend(here, version) {
  const found = backendCandidates(here, version)
    .filter((file) => fs.existsSync(file))
    .map((file) => ({ file, mtime: fs.statSync(file).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);

  if (!found.length) return null;

  const pick = found[0];
  console.log(`[backend] 用 ${path.relative(here, pick.file)}（${stamp(pick.mtime)}）`);
  found.slice(1).forEach((other) => {
    if (pick.mtime - other.mtime > 60 * 1000) {
      console.log(`[backend] 跳过更旧的 ${path.relative(here, other.file)}（${stamp(other.mtime)}）`);
    }
  });
  return pick.file;
}

/**
 * 后端 exe 比 frontend\ 里最新的改动还旧时提醒一句。
 *
 * 这条检查是为上面那个坑兜底的：exe 是「打包那一刻的前端」，前端改了却没重编，
 * 包里就少东西，而打包过程本身一切正常 —— 只有把两个时间摆在一起才看得出来。
 */
export function warnIfStale(exe, frontendDir, rootDir) {
  const root = rootDir || path.resolve(frontendDir, '..');
  const candidates = [
    { label: '前端', found: newestFile(frontendDir) },
    { label: '后端', found: newestFile(path.join(root, 'backend'), /\.(py|js)$/i) },
  ];
  const runPy = path.join(root, 'run.py');
  if (fs.existsSync(runPy)) {
    candidates.push({ label: '入口', found: { file: 'run.py', mtime: fs.statSync(runPy).mtimeMs } });
  }
  let newest = null;
  let label = '源码';
  for (const item of candidates) {
    if (item.found && (!newest || item.found.mtime > newest.mtime)) {
      newest = item.found;
      label = item.label;
    }
  }
  if (!newest) return;
  const exeTime = fs.statSync(exe).mtimeMs;
  if (exeTime >= newest.mtime) return;

  console.warn('');
  console.warn(`[backend] 注意：这个后端 exe 比${label}源码还旧，包里不会有最新的改动`);
  console.warn(`          exe    ${stamp(exeTime)}  ${path.basename(exe)}`);
  console.warn(`          ${label}   ${stamp(newest.mtime)}  ${newest.file}`);
  console.warn('          先跑一次 `npm run backend`（或 打包.bat 1）再组装。');
  console.warn('');
}

function newestFile(dir, pattern = /\.(js|mjs|css|html|svg)$/i) {
  let best = null;
  const walk = (current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (pattern.test(entry.name)) {
        const mtime = fs.statSync(full).mtimeMs;
        if (!best || mtime > best.mtime) best = { file: path.relative(path.resolve(dir, '..'), full), mtime };
      }
    }
  };
  walk(dir);
  return best;
}
