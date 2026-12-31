"""运行时路径、存档格式常量与文件工具。

这一层不 import 项目内任何其它模块：storage / db / browser / run.py 都从这里取
可写目录与存档版本，避免「storage 依赖 db、db 又回头依赖 storage」的循环依赖。
测试通过 mock.patch.object(config, 'base_dir', ...) 换数据目录 —— 所以所有调用方
都必须走 `config.base_dir()`（模块属性），不要 `from .config import base_dir`。
"""
from __future__ import annotations

import json
import os
import sys
import tempfile

# 存档格式版本（state 表里的 version 字段）。前端 store/base.js 有一份同名的，改格式时两边一起动。
# 它真正的用处是认出「这份存档比本程序新」：新版本写过之后又回退到旧版本跑，
# 旧版本读不懂新字段，随手一保存就把它们抹了。所以前端一旦发现存档版本更高，
# 会直接停用自动保存（只读），而不是冒险覆盖。
SCHEMA_VERSION = 2

# 便携模式的标记文件：只要 exe 旁边有这个文件，存档就写在这个目录里。
# 内容是给人看的说明，程序不看内容。
PORTABLE_MARKER = 'portable.flag'


def warn(message: str) -> None:
    """打警告。打包成无控制台的 exe（PyInstaller windowed）后 sys.stdout / stderr
    是 None，直接 print 会先把自己崩了 —— 容错路径反倒成了新的崩溃点。"""
    try:
        print(f'[warn] {message}', file=sys.stderr)
    except Exception:
        pass


def exe_dir() -> str | None:
    """exe 所在目录。开发时（没打包）返回 None。"""
    if getattr(sys, 'frozen', False):
        return os.path.dirname(os.path.abspath(sys.executable))
    return None


def is_portable() -> bool:
    """是不是便携版：exe 旁边有 PORTABLE_MARKER 这个文件。

    用「标记文件」而不是「目录可写就便携」：装到 %LOCALAPPDATA% 的那份目录也是可写的，
    按可写判断会让安装版把存档写进安装目录，卸载时一起消失。
    显式放个文件，行为可预测 —— 拷走整个文件夹，数据跟着走。
    """
    directory = exe_dir()
    return bool(directory) and os.path.exists(os.path.join(directory, PORTABLE_MARKER))


def base_dir() -> str:
    """可写目录。四条优先级，从上往下：

    1. `POSTMAX_DATA_DIR` 环境变量 —— 外壳 / 测试用，能指定任何位置；
    2. 便携模式（exe 旁边有 portable.flag）：exe 所在目录，数据跟着文件夹走；
    3. 打包成 exe 后：%APPDATA%\\PostMax —— 桌面版装在 %LOCALAPPDATA%\\ 下面，
       那个目录普通用户写不进去，存档必须挪到用户目录，
       否则「装完第一次保存就失败」；
    4. 开发时：项目根目录。

    不能用 PyInstaller 的 _MEIPASS —— 那是每次启动都会重建的临时解包目录，写进去会丢。
    """
    override = os.environ.get('POSTMAX_DATA_DIR')
    if override:
        return override
    directory = exe_dir()
    if directory:
        return directory if is_portable() else os.path.join(
            os.environ.get('APPDATA') or os.path.expanduser('~'), 'PostMax'
        )
    return os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def data_dir() -> str:
    """数据目录（base_dir()/data）。每次现问 base_dir()，不缓存 —— 测试会 patch 它。"""
    return os.path.join(base_dir(), 'data')


def db_file() -> str:
    """SQLite 主库路径（/api/health 的 dataFile 与单实例判据都看它）。"""
    return os.path.join(data_dir(), 'postmax.db')


def backup_dir() -> str:
    """整库快照备份目录。"""
    return os.path.join(base_dir(), 'data', 'backups')


def atomic_write_json(path: str, data, indent: int = 2) -> None:
    """原子写一个 JSON 文件：同目录临时文件 → fsync → 替换。

    主存档已经不走这里了（在 SQLite 里）；还留着给抓包浏览器会话文件这类
    进程状态用，以及迁移脚本写报告。
    """
    directory = os.path.dirname(path)
    os.makedirs(directory, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=directory, suffix='.tmp')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False, indent=indent)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def atomic_write_text(path: str, text: str) -> None:
    directory = os.path.dirname(path)
    os.makedirs(directory, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=directory, suffix='.tmp')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.write(text)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def read_json_file(path: str):
    """读原始 JSON 文件；不存在 / 坏了返回 None。迁移脚本与浏览器会话文件用。"""
    try:
        with open(path, 'r', encoding='utf-8-sig') as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError):
        return None
