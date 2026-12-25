"""抓包浏览器：探测、启动参数、DevToolsActivePort / /json/version 等待、窗口清理。

只支持 Chromium 内核（Chrome / Edge / Chromium）。进程清理只针对 session.json
记录的 pid 且 exe 路径匹配的进程，绝不按进程名批量结束浏览器。
"""
from __future__ import annotations

import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import time
import urllib.request

from . import config
from .procutil import process_alive, process_exe


class BrowserError(Exception):
    pass


class BrowserNotFound(BrowserError):
    pass


class BrowserLaunchError(BrowserError):
    pass


def capture_dir() -> str:
    return os.path.join(config.base_dir(), 'capture')


def profile_dir() -> str:
    return os.path.join(capture_dir(), 'profile')


def session_file() -> str:
    return os.path.join(capture_dir(), 'session.json')


# ---------------------------------------------------------------------------
# 浏览器探测
# ---------------------------------------------------------------------------

def name_from_path(path: str) -> str:
    base = os.path.basename(path or '').lower()
    if base.startswith('msedge') or 'edge' in base:
        return 'Edge'
    if base.startswith('chrome'):
        return 'Chrome'
    if base.startswith('chromium'):
        return 'Chromium'
    return 'Chromium'


def _windows_candidates() -> list:
    candidates = []

    def add(name, path):
        if path and path not in [c['path'] for c in candidates]:
            candidates.append({'name': name, 'path': path})

    pf = os.environ.get('ProgramFiles') or r'C:\Program Files'
    pf86 = os.environ.get('ProgramFiles(x86)') or r'C:\Program Files (x86)'
    local = os.environ.get('LocalAppData') or os.path.expanduser(r'~\AppData\Local')

    add('Chrome', os.path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    add('Chrome', os.path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    add('Chrome', os.path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    add('Edge', os.path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    add('Edge', os.path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))

    for value in _registry_browser_paths():
        add(name_from_path(value), value)
    return candidates


def _registry_browser_paths() -> list:
    if os.name != 'nt':
        return []
    paths = []
    try:
        import winreg
    except Exception:
        return paths
    views = [0]
    if hasattr(winreg, 'KEY_WOW64_64KEY'):
        views = [winreg.KEY_WOW64_64KEY, winreg.KEY_WOW64_32KEY]
    for exe_name in ('chrome.exe',):
        for view in views:
            try:
                with winreg.OpenKey(
                    winreg.HKEY_LOCAL_MACHINE,
                    rf'SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{exe_name}',
                    0,
                    winreg.KEY_READ | view,
                ) as key:
                    value, _ = winreg.QueryValueEx(key, '')
                    value = str(value or '').strip().strip('"')
                    if value and value not in paths:
                        paths.append(value)
            except OSError:
                continue
    return paths


def _mac_candidates() -> list:
    return [
        {'name': 'Chrome', 'path': '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'},
        {'name': 'Edge', 'path': '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'},
    ]


_LINUX_COMMANDS = (
    ('google-chrome', 'Chrome'),
    ('google-chrome-stable', 'Chrome'),
    ('chromium', 'Chromium'),
    ('chromium-browser', 'Chromium'),
    ('microsoft-edge', 'Edge'),
)


def _linux_candidates() -> list:
    out = []
    for command, name in _LINUX_COMMANDS:
        found = shutil.which(command)
        out.append({'name': name, 'path': found or command})
    return out


def _candidate_paths() -> list:
    if os.name == 'nt':
        return _windows_candidates()
    if sys.platform == 'darwin':
        return _mac_candidates()
    return _linux_candidates()


def detect_browsers() -> list:
    """列出探测表里的全部候选与是否存在（不启动任何进程）。"""
    result = []
    seen = set()
    for entry in _candidate_paths():
        path = entry['path']
        norm = os.path.normcase(os.path.normpath(path))
        if norm in seen:
            continue
        seen.add(norm)
        exists = False
        try:
            exists = os.path.isfile(path)
        except OSError:
            exists = False
        result.append({'name': entry['name'], 'path': path, 'exists': exists})
    return result


_BROWSER_NAME_PREFIXES = (
    'chrome', 'chromium', 'googlechrome', 'msedge', 'microsoftedge',
    'brave', 'vivaldi', 'opera',
)


def _looks_like_browser_exe(path: str) -> bool:
    """文件名像不像 Chromium 内核浏览器（chrome.exe / msedge / Google Chrome / chromium …）。"""
    base = os.path.basename(path or '').lower()
    stem = os.path.splitext(base)[0]
    norm = ''.join(ch for ch in stem if ch.isalnum())
    return any(norm.startswith(prefix) for prefix in _BROWSER_NAME_PREFIXES)


def _in_candidate_dir(path: str) -> bool:
    """路径是不是落在探测表里那些浏览器安装目录下（非标准文件名也放行）。"""
    try:
        parent = os.path.normcase(os.path.dirname(os.path.normpath(path)))
    except (TypeError, ValueError):
        return False
    if not parent:
        return False
    for entry in _candidate_paths():
        candidate = entry.get('path') or ''
        if not candidate:
            continue
        try:
            if os.path.normcase(os.path.dirname(os.path.normpath(candidate))) == parent:
                return True
        except (TypeError, ValueError):
            continue
    return False


_VERSION_BRAND_TOKENS = ('chrome', 'chromium', 'msedge', 'microsoft edge', 'brave', 'vivaldi', 'opera')
_VERSION_KEYS = ('FileDescription', 'ProductName', 'OriginalFilename')


def _windows_version_strings(path: str) -> dict:
    """读取 Windows PE 版本信息里的产品/描述/原始文件名（读不到返回 {}）。"""
    if os.name != 'nt':
        return {}
    try:
        import ctypes
        from ctypes import wintypes

        ver = ctypes.WinDLL('version')
        ver.GetFileVersionInfoSizeW.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(wintypes.DWORD)]
        ver.GetFileVersionInfoSizeW.restype = wintypes.DWORD
        ver.GetFileVersionInfoW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p]
        ver.GetFileVersionInfoW.restype = wintypes.BOOL
        ver.VerQueryValueW.argtypes = [
            ctypes.c_void_p, wintypes.LPCWSTR, ctypes.POINTER(ctypes.c_void_p), ctypes.POINTER(wintypes.UINT)
        ]
        ver.VerQueryValueW.restype = wintypes.BOOL

        handle = wintypes.DWORD(0)
        size = ver.GetFileVersionInfoSizeW(str(path), ctypes.byref(handle))
        if not size:
            return {}
        buf = ctypes.create_string_buffer(int(size))
        if not ver.GetFileVersionInfoW(str(path), 0, int(size), buf):
            return {}
        trans_ptr = ctypes.c_void_p()
        trans_len = wintypes.UINT(0)
        if not ver.VerQueryValueW(
            buf, r'\VarFileInfo\Translation', ctypes.byref(trans_ptr), ctypes.byref(trans_len)
        ) or not trans_ptr or trans_len.value < 4:
            return {}
        pairs = []
        raw = ctypes.string_at(trans_ptr, trans_len.value)
        import struct
        for off in range(0, len(raw) - 3, 4):
            lang, codepage = struct.unpack_from('<HH', raw, off)
            pairs.append(f'{lang:04x}{codepage:04x}')
        out = {}
        for lang_cp in pairs:
            for key in _VERSION_KEYS:
                if key in out:
                    continue
                sub = f'\\StringFileInfo\\{lang_cp}\\{key}'
                val_ptr = ctypes.c_void_p()
                val_len = wintypes.UINT(0)
                if ver.VerQueryValueW(
                    buf, sub, ctypes.byref(val_ptr), ctypes.byref(val_len)
                ) and val_ptr and val_len.value:
                    text = ctypes.wstring_at(val_ptr.value, max(0, val_len.value - 1))
                    if text:
                        out[key] = text
        return out
    except Exception:
        return {}


def _trusted_browser_exe(path: str) -> bool:
    """手动指定的可执行文件是否可信是 Chromium 浏览器。

    - 落在探测到的浏览器安装目录内：放行（允许 launcher 等非标准文件名）；
    - Windows：校验 PE 版本信息中的产品名/描述/原始文件名含 Chromium 品牌标识，
      防止把 cmd.exe / 任意程序改名为 chrome.exe 绕过；
    - 非 Windows：沿用文件名匹配。
    """
    if _in_candidate_dir(path):
        return True
    if os.name != 'nt':
        return _looks_like_browser_exe(path)
    strings = _windows_version_strings(path)
    if not strings:
        return False
    haystack = ' '.join(str(v) for v in strings.values()).lower()
    return any(token in haystack for token in _VERSION_BRAND_TOKENS)


def resolve_browser(configured: str = '') -> dict:
    """返回 {name, path}；找不到抛 BrowserNotFound（带上给用户看的文案）。

    手动指定的路径必须是可信 Chromium 内核浏览器（版本信息品牌校验 /
    非 Windows 文件名匹配，或位于探测到的安装目录下），不能拿任意可执行文件当浏览器启动。
    """
    configured = (configured or '').strip().strip('"')
    if configured:
        try:
            ok = os.path.isfile(configured)
        except OSError:
            ok = False
        if not ok:
            raise BrowserNotFound(
                f'找不到浏览器：{configured}。请到「设置 → 抓包」里改路径，或留空自动检测'
            )
        if not _trusted_browser_exe(configured):
            raise BrowserNotFound(
                f'只能指定 Chrome / Edge / Chromium 等 Chromium 内核浏览器：{configured}'
            )
        return {'name': name_from_path(configured), 'path': configured}
    for entry in _candidate_paths():
        path = entry['path']
        try:
            if os.path.isfile(path):
                return {'name': entry['name'], 'path': path}
        except OSError:
            continue
    raise BrowserNotFound('没找到 Chrome 或 Edge，请到「设置 → 抓包」里指定浏览器路径')


# ---------------------------------------------------------------------------
# 端口、启动参数、等待
# ---------------------------------------------------------------------------

def pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(('127.0.0.1', 0))
        return int(sock.getsockname()[1])


def build_launch_args(exe: str, port: int, profile_directory: str) -> list:
    return [
        exe,
        f'--remote-debugging-port={int(port)}',
        f'--remote-allow-origins=http://127.0.0.1:{int(port)}',
        f'--user-data-dir={profile_directory}',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-session-crashed-bubble',
        '--disable-features=msEdgeFRE,msEdgeSidebarV2,msUndersideButton',
        'about:blank',
    ]


def http_get_json(port: int, path: str = '/json/version', timeout: float = 1.0):
    url = f'http://127.0.0.1:{int(port)}{path}'
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(url, timeout=timeout) as resp:
            raw = resp.read().decode('utf-8', errors='replace')
        data = json.loads(raw)
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def probe_version(port: int, timeout: float = 1.0):
    if not port:
        return None
    data = http_get_json(port, '/json/version', timeout=timeout)
    if isinstance(data, dict) and data.get('webSocketDebuggerUrl'):
        return data
    return None


def devtools_active_port_file(profile_directory: str) -> str:
    return os.path.join(profile_directory, 'DevToolsActivePort')


def read_devtools_active_port(profile_directory: str):
    path = devtools_active_port_file(profile_directory)
    try:
        with open(path, 'r', encoding='utf-8', errors='replace') as f:
            first = f.readline().strip()
        port = int(first)
        if 0 < port < 65536:
            return port
    except (OSError, ValueError):
        return None
    return None


def _proc_exit_reason(proc) -> str:
    code = proc.poll()
    return f'进程已退出（退出码 {code}）'


def _terminate_proc(proc) -> None:
    if proc is None:
        return
    try:
        if proc.poll() is not None:
            return
    except Exception:
        pass
    try:
        proc.terminate()
    except Exception:
        pass
    try:
        proc.wait(timeout=2.0)
        return
    except Exception:
        pass
    try:
        proc.kill()
        proc.wait(timeout=1.0)
    except Exception:
        pass


def terminate_process(proc) -> None:
    """终止本进程启动的浏览器（Popen 句柄）。"""
    _terminate_proc(proc)


def wait_devtools_active_port(
    profile_directory: str,
    proc=None,
    timeout: float = 15.0,
    poll_interval: float = 0.1,
    port_reader=None,
):
    reader = port_reader or read_devtools_active_port
    deadline = time.monotonic() + max(0.0, timeout)
    while True:
        if proc is not None:
            try:
                if proc.poll() is not None:
                    raise BrowserLaunchError(_proc_exit_reason(proc))
            except BrowserLaunchError:
                raise
            except Exception:
                pass
        port = reader(profile_directory)
        if port:
            return port
        if time.monotonic() >= deadline:
            raise BrowserLaunchError('等待调试端口超时')
        time.sleep(poll_interval)


def wait_version(port: int, proc=None, timeout: float = 15.0, poll_interval: float = 0.1, version_getter=None):
    getter = version_getter or (lambda p: http_get_json(p, '/json/version', timeout=1.0))
    deadline = time.monotonic() + max(0.0, timeout)
    while True:
        if proc is not None:
            try:
                if proc.poll() is not None:
                    raise BrowserLaunchError(_proc_exit_reason(proc))
            except BrowserLaunchError:
                raise
            except Exception:
                pass
        data = getter(port)
        if isinstance(data, dict) and data.get('webSocketDebuggerUrl'):
            return data
        if time.monotonic() >= deadline:
            raise BrowserLaunchError('等待调试端口超时')
        time.sleep(poll_interval)


def _popen_kwargs() -> dict:
    kwargs = {
        'stdin': subprocess.DEVNULL,
        'stdout': subprocess.DEVNULL,
        'stderr': subprocess.DEVNULL,
    }
    if os.name == 'nt':
        kwargs['creationflags'] = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
    return kwargs


def launch(
    browser_path: str,
    profile_directory: str,
    startup_timeout: float = 15.0,
    popen=None,
    version_getter=None,
    port_reader=None,
    poll_interval: float = 0.1,
    port_picker=None,
) -> dict:
    """启动独立抓包浏览器；返回 {proc, port, ws_url, pid, exe}；失败抛 BrowserLaunchError。"""
    if not browser_path or not os.path.isfile(browser_path):
        raise BrowserLaunchError(f'找不到浏览器：{browser_path}')
    try:
        os.makedirs(profile_directory, exist_ok=True)
    except OSError as e:
        raise BrowserLaunchError(f'创建抓包浏览器目录失败：{e}') from e
    stale = devtools_active_port_file(profile_directory)
    try:
        if os.path.exists(stale):
            os.remove(stale)
    except OSError:
        pass

    popen_fn = popen or subprocess.Popen
    picker = port_picker or pick_free_port

    def start_once(port: int):
        args = build_launch_args(browser_path, port, profile_directory)
        try:
            proc = popen_fn(args, **_popen_kwargs())
        except Exception as e:  # noqa: BLE001
            raise BrowserLaunchError(f'启动浏览器进程失败：{e}') from e
        try:
            actual_port = port
            if port == 0:
                actual_port = wait_devtools_active_port(
                    profile_directory, proc, timeout=startup_timeout,
                    poll_interval=poll_interval, port_reader=port_reader,
                )
            version = wait_version(
                actual_port, proc, timeout=startup_timeout,
                poll_interval=poll_interval, version_getter=version_getter,
            )
            ws_url = version.get('webSocketDebuggerUrl') or ''
            if not ws_url:
                raise BrowserLaunchError('调试端口没有返回 WebSocket 地址')
            return proc, actual_port, ws_url
        except BrowserLaunchError:
            _terminate_proc(proc)
            raise
        except Exception as e:  # noqa: BLE001
            _terminate_proc(proc)
            raise BrowserLaunchError(str(e) or '启动浏览器失败') from e

    first_error = None
    try:
        proc, actual_port, ws_url = start_once(0)
        return {
            'proc': proc,
            'port': actual_port,
            'ws_url': ws_url,
            'pid': getattr(proc, 'pid', 0),
            'exe': browser_path,
        }
    except BrowserLaunchError as e:
        first_error = e
        if '进程已退出' in str(e):
            raise

    # 回落到固定空闲端口再启动一次（有的环境 --remote-debugging-port=0 不写 DevToolsActivePort）。
    # pick_free_port 关掉监听 socket 到浏览器真正绑定之间有窗口期，端口可能被别的进程抢走
    # （进程随即退出）；这种情况换一个端口再试，最多 3 次。
    last_error = None
    for _ in range(3):
        try:
            if os.path.exists(stale):
                os.remove(stale)
        except OSError:
            pass
        try:
            port = picker()
            proc, actual_port, ws_url = start_once(port)
            return {
                'proc': proc,
                'port': actual_port,
                'ws_url': ws_url,
                'pid': getattr(proc, 'pid', 0),
                'exe': browser_path,
            }
        except BrowserLaunchError as e:
            last_error = e
            if '进程已退出' not in str(e):
                break
    message = str(last_error) or str(first_error) or '启动浏览器失败'
    raise BrowserLaunchError(message) from last_error


# ---------------------------------------------------------------------------
# session.json（窗口复用 / 退出清理依据）
# ---------------------------------------------------------------------------

def read_session():
    data = config.read_json_file(session_file())
    return data if isinstance(data, dict) else None


def write_session(data: dict) -> None:
    config.atomic_write_json(session_file(), data)


def clear_session() -> None:
    try:
        os.remove(session_file())
    except OSError:
        pass


# ---------------------------------------------------------------------------
# 进程存活 / exe 校验 / 终止
# ---------------------------------------------------------------------------

def same_exe(a: str, b: str) -> bool:
    if not a or not b:
        return False
    return os.path.normcase(os.path.normpath(a)) == os.path.normcase(os.path.normpath(b))


def _process_cmdline_text(pid) -> str:
    """尽力取进程的完整命令行（用于核对 --user-data-dir，防 PID 复用误杀）。

    取不到（权限不足 / 平台不支持 / 命令失败）返回空串。
    """
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return ''
    if pid <= 0:
        return ''
    if sys.platform.startswith('linux'):
        try:
            with open(f'/proc/{pid}/cmdline', 'rb') as f:
                return f.read(65536).replace(b'\x00', b' ').decode('utf-8', errors='replace')
        except OSError:
            return ''
    if os.name == 'nt':
        cmd = (
            '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;'
            f'(Get-CimInstance Win32_Process -Filter "ProcessId={pid}").CommandLine'
        )
        try:
            out = subprocess.run(
                ['powershell', '-NoProfile', '-NonInteractive', '-Command', cmd],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
                timeout=5.0,
            )
            return out.stdout.decode('utf-8', errors='replace') if out.stdout else ''
        except Exception:
            return ''
    if sys.platform == 'darwin':
        try:
            out = subprocess.run(
                ['ps', '-o', 'command=', '-p', str(pid)],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                timeout=5.0,
            )
            return out.stdout.decode('utf-8', errors='replace') if out.stdout else ''
        except Exception:
            return ''
    return ''


def _cmdline_matches_profile(pid, profile_dir: str) -> bool:
    """核对进程命令行里的 --user-data-dir 是否与目标 profile 目录一致。

    只有「查到了命令行且明确带匹配的 --user-data-dir」才返回 True；
    查不到命令行或参数不符（PID 已被其它进程复用）一律返回 False，宁可不杀也不错杀。
    """
    if not profile_dir:
        return True
    text = _process_cmdline_text(pid)
    if not text or '--user-data-dir' not in text:
        return False
    import re

    want = os.path.normcase(os.path.normpath(os.path.abspath(profile_dir)))
    for m in re.finditer(r'--user-data-dir(?:=|\s+)(?:"([^"]+)"|\'([^\']+)\'|(\S+))', text):
        raw = next((g for g in m.groups() if g), '')
        try:
            got = os.path.normcase(os.path.normpath(os.path.abspath(raw)))
        except OSError:
            continue
        if got == want:
            return True
    return False


def terminate_recorded_pid(pid, exe: str, profile_dir=None) -> bool:
    """只结束「pid 存活且 exe（及可选 profile 目录）与记录一致」的进程；否则不碰并返回 False。"""
    if not process_alive(pid):
        return False
    current = process_exe(pid)
    if not current or not same_exe(current, exe or ''):
        return False
    if profile_dir and not _cmdline_matches_profile(pid, profile_dir):
        return False
    if os.name == 'nt':
        try:
            subprocess.run(
                ['taskkill', '/PID', str(int(pid)), '/T', '/F'],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
                timeout=5.0,
            )
        except Exception:
            pass
        deadline = time.monotonic() + 1.5
        while time.monotonic() < deadline and process_alive(pid):
            time.sleep(0.1)
        return not process_alive(pid)
    try:
        os.kill(int(pid), signal.SIGTERM)
    except OSError:
        return False
    deadline = time.monotonic() + 1.5
    while time.monotonic() < deadline and process_alive(pid):
        time.sleep(0.1)
    if process_alive(pid):
        try:
            os.kill(int(pid), signal.SIGKILL)
        except OSError:
            pass
        time.sleep(0.2)
    return not process_alive(pid)


def close_browser_gracefully(cdp, pid, exe: str, wait: float = 2.0, profile_dir=None) -> bool:
    """先发 Browser.close，等 wait 秒未退再按 pid+exe（及可选 profile）校验终止，最后清 session.json。"""
    if cdp is not None:
        try:
            if not getattr(cdp, 'closed', False):
                cdp.call(None, 'Browser.close', {}, timeout=2.0)
        except Exception:
            pass
    deadline = time.monotonic() + max(0.0, wait)
    while time.monotonic() < deadline:
        if not process_alive(pid):
            break
        time.sleep(0.1)
    if process_alive(pid):
        terminate_recorded_pid(pid, exe or '', profile_dir=profile_dir)
    clear_session()
    return not process_alive(pid)
