"""进程探测工具：判断 pid 是否存活、取可执行文件路径。

原先 run.py（盯父进程）与 browser.py（抓包浏览器清理）各写了一份几乎相同的
Win32 ctypes 代码，合并到这里只留一份实现。

Windows 用 OpenProcess + WaitForSingleObject / QueryFullProcessImageNameW；
POSIX 用 os.kill(pid, 0) 与 /proc/<pid>/exe。
"""
from __future__ import annotations

import os
import sys


def process_alive(pid) -> bool:
    """pid 还活着吗。

    Windows：OpenProcess 打不开时看错误码 —— 5 是权限不足（进程在，只是不让我问），
    其余一律当已经没了。POSIX：PermissionError 说明进程在（只是不是我的）。
    """
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return False
    if pid <= 0:
        return False
    if os.name == 'nt':
        try:
            import ctypes
            from ctypes import wintypes

            kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
            # 句柄是 64 位；不声明 restype 的话 ctypes 默认按 c_int 收，句柄号一大就被截断。
            kernel32.OpenProcess.restype = wintypes.HANDLE
            kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
            kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
            # SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
            handle = kernel32.OpenProcess(0x00100000 | 0x1000, False, pid)
            if not handle:
                return kernel32.GetLastError() == 5
            try:
                return kernel32.WaitForSingleObject(handle, 0) == 0x102  # WAIT_TIMEOUT
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            return False
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def process_exe(pid) -> str | None:
    """pid 这个进程的可执行文件路径；进程没了 / 问不到返回 None。"""
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return None
    if pid <= 0:
        return None
    if os.name == 'nt':
        try:
            import ctypes
            from ctypes import wintypes

            kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
            kernel32.OpenProcess.restype = wintypes.HANDLE
            kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL
            kernel32.QueryFullProcessImageNameW.argtypes = [
                wintypes.HANDLE,
                wintypes.DWORD,
                wintypes.LPWSTR,
                ctypes.POINTER(wintypes.DWORD),
            ]
            kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
            handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
            if not handle:
                return None
            try:
                size = wintypes.DWORD(32768)  # 路径上限，任何 exe 都够
                buffer = ctypes.create_unicode_buffer(size.value)
                if not kernel32.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(size)):
                    return None
                return buffer.value
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            return None
    if sys.platform.startswith('linux'):
        try:
            return os.readlink(f'/proc/{pid}/exe')
        except OSError:
            return None
    return None
