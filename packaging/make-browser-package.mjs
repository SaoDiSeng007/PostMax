#!/usr/bin/env node
/**
 * 组装「浏览器版」包 —— 给没有 WebView2 运行时的 Windows Server 用。
 *
 * 包里只有后端：双击 bat 起服务，后端自己把界面在系统浏览器里打开。
 * 不带 Tauri 外壳（postmax.exe，缺运行时就是个打不开的空壳），
 * 也不带运行时安装包、不带启动器、不带一堆入口脚本。
 *
 * 用法：
 *   node make-browser-package.mjs
 * 前置：先跑过 npm run build（要 src-tauri\target\release\postmax-backend.exe）。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBackend, warnIfStale } from './backend-exe.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const version = JSON.parse(fs.readFileSync(path.join(here, 'src-tauri', 'tauri.conf.json'), 'utf8')).version;
const name = `PostMax-${version}-browser-x64`;
const outDir = path.join(here, 'dist', name);
const outZip = path.join(here, 'dist', `${name}.zip`);

// 后端 exe 挑最新的那份（原因见 backend-exe.mjs：release 里的副本浏览器版根本不刷新）
const backend = findBackend(here, version);
if (!backend) {
  console.error('\n[browser] 缺 postmax-backend.exe，先跑 npm run build（或 打包.bat 1）。');
  process.exit(1);
}
warnIfStale(backend, path.resolve(here, '..', 'frontend'));

// bat 必须是纯 ASCII + CRLF：cmd 按 OEM 代码页读文件，写进中文就成乱码。
const BAT = ['@echo off', 'title PostMax', 'cd /d "%~dp0"', 'postmax-backend.exe %*', ''].join('\r\n');

const README = [
  'PostMax 浏览器版',
  '================',
  '',
  '双击「启动PostMax.bat」启动。',
  '会弹一个黑色窗口，等一两秒，浏览器自动打开界面。',
  '',
  '【怎么退出】',
  '  那个黑窗口就是 PostMax 本身。点右上角的 X，或者在窗口里按 Ctrl+C，',
  '  进程就跟着结束了 —— 不用去任务管理器里手动结束 postmax-backend.exe。',
  '',
  '【用的时候】',
  '  黑窗口留着别关，关了服务就停。',
  '  只关浏览器的标签页不会停服务（改动每次都已经存盘）：下次想接着用，',
  '  把窗口里那行 http://127.0.0.1:端口 粘回浏览器就行。',
  '',
  '数据在本目录 data\\ 下，整个目录拷走就是搬家。',
  '端口每次自动挑空闲的，不会跟别的程序冲突。',
  '',
].join('\r\n');

// ---------------------------------------------------------------- 组装

/*
 * data 目录要保住两次：
 *   1. 这个目录常常就是「就地使用」的那一份（双击 bat 就在这里跑），
 *      清目录重建会把正在用的存档一起删了；
 *   2. 但它也**不能进压缩包** —— 里面是 token、账号、请求历史，
 *      发给别人等于把存档一起发出去。
 * 所以先挪到 .build 里存着，重建完搬回来，压包前再挪走。
 */
const dataDir = path.join(outDir, 'data');
const parkedData = path.join(here, '.build', 'parked-data');
const keepData = fs.existsSync(dataDir) && fs.readdirSync(dataDir).length > 0;

fs.rmSync(parkedData, { recursive: true, force: true });
if (keepData) fs.cpSync(dataDir, parkedData, { recursive: true });

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(path.join(outDir, 'data'), { recursive: true });
if (keepData) fs.cpSync(parkedData, path.join(outDir, 'data'), { recursive: true });

fs.copyFileSync(backend, path.join(outDir, 'postmax-backend.exe'));
fs.writeFileSync(path.join(outDir, '启动PostMax.bat'), BAT, 'ascii');

// .txt 带 BOM：记事本靠它认编码
fs.writeFileSync(path.join(outDir, '使用说明.txt'), '\ufeff' + README, 'utf8');

// portable.flag 有 BOM 是历史行为，保持一致
fs.writeFileSync(
  path.join(outDir, 'portable.flag'),
  '\ufeff' +
    '这个文件在，PostMax 就把存档写在本目录的 data\\ 下（便携模式）。\n' +
    '删掉它就是安装版的默认行为：存到 %APPDATA%\\PostMax。\n',
  'utf8',
);

// ---------------------------------------------------------------- 压包

// 带一层目录：解压到 D:\ 就是 D:\PostMax-…-browser-x64\，不会散一地
if (process.env.POSTMAX_NO_ZIP) {
  console.log(`\n[browser] dir : ${outDir}（POSTMAX_NO_ZIP=1，跳过压包）`);
  process.exit(0);
}

fs.rmSync(outZip, { force: true });

// 压缩包里不带 data：那是本机在用的一份，含 token / 账号 / 历史
const movedOut = fs.existsSync(dataDir) && fs.readdirSync(dataDir).length > 0;
if (movedOut) fs.renameSync(dataDir, parkedData + '-zip');
try {
  execFileSync(
    'powershell',
    ['-NoProfile', '-Command', `Compress-Archive -Path '${outDir}' -DestinationPath '${outZip}' -Force`],
    { stdio: 'inherit' },
  );
} finally {
  if (movedOut) fs.renameSync(parkedData + '-zip', dataDir);
}

const mb = (p) => (fs.statSync(p).size / 1024 / 1024).toFixed(1);
console.log(`\n[browser] dir : ${outDir}`);
console.log(`[browser] zip : ${outZip} (${mb(outZip)} MB)`);
console.log('[browser] 目标机解压后双击「启动PostMax.bat」，界面在浏览器里打开。');
