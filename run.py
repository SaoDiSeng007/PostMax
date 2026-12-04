"""PostMax 启动入口。

开发时 `python run.py`；打包成 exe 之后双击即可 ——
会自动挑一个空闲端口、打开浏览器，然后把界面地址和数据文件位置打在控制台上。

桌面版（Tauri 外壳）带参数启动：`--port <n> --no-browser --parent-pid <pid>`。
端口由外壳挑好传进来（它还要拿这个端口去加载页面），浏览器不用开 ——
界面就在外壳自己的窗口里；父进程 pid 用来在外壳被强杀时自尽，别当孤儿。
"""
from __future__ import annotations

import os
import socket
import sys
import threading
import time
import webbrowser

from backend import storage
from backend.app import create_app

PORT_START = 59721
PORT_TRIES = 10

USAGE = """用法：python run.py [选项]

  --port <n>        指定端口（默认从 59721 开始找一个空闲的）
  --no-browser      启动后不打开浏览器（桌面版外壳用）
  --parent-pid <n>  盯着这个进程，它没了就自动退出（桌面版外壳用）
  -h, --help        显示这段说明
"""


def pick_port() -> int:
    """从 59721 往后找一个没被占用的端口。

    固定端口看着简单，但同一台机器上开了第二个实例就起不来了，
    而「再开一个」恰恰是调试后端时最常干的事。
    """
    for port in range(PORT_START, PORT_START + PORT_TRIES):
        with socket.socket() as sock:
            try:
                sock.bind(('127.0.0.1', port))
                return port
            except OSError:
                continue
    raise SystemExit(
        f'{PORT_START} ~ {PORT_START + PORT_TRIES - 1} 这些端口都被占用了，先关掉其他实例再启动。'
    )


def ensure_stdio() -> None:
    """没有控制台时的兜底。

    万一 exe 是没有控制台的形态（PyInstaller 的 --windowed），sys.stdout / stderr
    会是 None，这时候任何一句 print 都会当场抛异常 —— 而这个文件里到处是 print。
    现在统一打成控制台子系统（见 packaging/build-backend.mjs），桌面版那份由外壳带
    CREATE_NO_WINDOW 拉起来、输出走管道，所以这里一般用不上；留着是防「换个打法就
    一启动崩」，顺带让出问题时至少还有一份日志可看，而不是「双击没反应」。
    """
    if sys.stdout is not None and sys.stderr is not None:
        return

    try:
        directory = storage.base_dir()
        os.makedirs(directory, exist_ok=True)
        path = os.path.join(directory, 'postmax.log')
        # 只留上一份，免得日志长到几 MB 还没人管
        if os.path.exists(path) and os.path.getsize(path) > 1024 * 1024:
            os.replace(path, path + '.1')
        stream = open(path, 'a', encoding='utf-8', buffering=1)
    except OSError:
        stream = open(os.devnull, 'w', encoding='utf-8')

    if sys.stdout is None:
        sys.stdout = stream
    if sys.stderr is None:
        sys.stderr = stream


def parse_args(argv: list[str]) -> tuple[int, bool, int]:
    """@returns (端口, 是否打开浏览器, 要盯着的父进程 pid)。

    端口为 0 表示让调用方自己挑；父进程 pid 为 0 表示不盯。
    """
    port = 0
    parent_pid = 0
    open_browser = not os.environ.get('POSTMAX_NO_BROWSER')
    index = 0

    while index < len(argv):
        arg = argv[index]
        if arg in ('-h', '--help'):
            print(USAGE)
            raise SystemExit(0)
        elif arg == '--no-browser':
            open_browser = False
            index += 1
        elif arg in ('--port', '-p', '--parent-pid') or arg.startswith(('--port=', '--parent-pid=')):
            name = arg.split('=', 1)[0]
            if '=' in arg:
                raw = arg.split('=', 1)[1]
                index += 1
            else:
                if index + 1 >= len(argv):
                    raise SystemExit(f'{name} 后面要跟一个数字')
                raw = argv[index + 1]
                index += 2
            try:
                value = int(raw)
            except ValueError:
                raise SystemExit(f'{name} 得是数字，收到的是：{raw}') from None
            if name in ('--parent-pid',):
                parent_pid = value
            else:
                port = value
                if not 0 < port < 65536:
                    raise SystemExit(f'端口超出范围（1~65535）：{port}')
        else:
            raise SystemExit(f'不认识的参数：{arg}\n\n{USAGE}')

    return port, open_browser, parent_pid


def find_running_instance() -> int:
    """在同一份数据文件上，找一个已经在跑的实例，返回它的端口；没有就返回 0。

    为什么要有这一步：用户双击两次 bat（或者上次的窗口还开着又启了一次），就会起出
    两个后端、两个界面，**两份内存状态同时往一个 data.json 里写**。后写的那次带着
    旧的 baseRevision，后端判定冲突回 409，于是那一边的保存被整片丢弃 —— 界面上变量
    还在（在内存里），一刷新就没了。用户看到的现象是「怎么都写不进去」，而真正的原因
    是「有两个程序在抢同一份数据」。

    所以第二次启动不再开新进程，直接把浏览器指到已经跑着的那个。判据是**数据文件
    路径相同**：不同数据目录（比如自己设置了 POSTMAX_DATA_DIR 做测试）仍然是各自
    独立的实例，互不干扰。
    """
    import json
    import urllib.request

    try:
        mine = os.path.normcase(os.path.normpath(storage.data_file()))
    except OSError:
        return 0

    for port in range(PORT_START, PORT_START + PORT_TRIES):
        try:
            with urllib.request.urlopen(f'http://127.0.0.1:{port}/api/health', timeout=0.4) as resp:
                data = json.loads(resp.read().decode('utf-8'))
        except Exception:
            # 端口没开、或者那个端口上是别的程序：都不是「同一个 PostMax」
            continue
        there = str(data.get('dataFile') or '')
        if not there:
            continue
        if os.path.normcase(os.path.normpath(there)) == mine:
            return port
    return 0


def _parent_alive(pid: int) -> bool:
    """父进程还活着吗。

    Windows 上走 OpenProcess + WaitForSingleObject（0 超时 = 只问不等）；
    OpenProcess 打不开时看错误码：5 是权限不足（进程在，只是不让我问），
    其余一律当已经没了 —— 宁可误杀一个自己，也不要留个孤儿占着端口。
    """
    if os.name == 'nt':
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
        # 句柄是 64 位；不声明 restype 的话 ctypes 默认按 c_int 收，句柄号一大就被截断。
        # 这是「打开成功、后面全用不了」这类怪事最常见的来源，两处都写清楚。
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]

        handle = kernel32.OpenProcess(0x00100000 | 0x1000, False, pid)  # SYNCHRONIZE | QUERY_LIMITED_INFORMATION
        if not handle:
            return kernel32.GetLastError() == 5
        try:
            return kernel32.WaitForSingleObject(handle, 0) == 0x102  # WAIT_TIMEOUT
        finally:
            kernel32.CloseHandle(handle)

    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _process_exe(pid: int) -> str | None:
    """pid 这个进程的可执行文件路径；进程没了 / 问不到就返回 None。"""
    if os.name != 'nt':
        return None

    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
    # 句柄是 64 位，不声明 restype 会被截成 32 位：句柄号小的时候碰巧没事，
    # 大了就是「明明打开成功，CloseHandle / 后续调用全失败」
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


def wrapper_pid() -> int:
    """PyInstaller 单文件 exe 的外层引导进程 pid；不是这个形态就返回 0。

    单文件是两段：外层负责把 Python 运行时解包到临时目录，再用同一个 exe 把自己
    起一遍跑真正的代码 —— 任务管理器里看到的就是两个同名进程。结束上面那个，下面
    那个还活着，端口也还在占；反过来结束下面那个，上面那个才跟着退。用户「把程序
    关了」之后发现任务管理器里还挂着，还得多点一次结束任务，就是这么来的。
    所以让里层盯着外层：外层没了，自己也走。

    只认「父进程的 exe 路径就是我自己的 exe 路径」这一种情况。开发时（python run.py）
    父进程是终端、onedir 模式父进程是 explorer / cmd，都对不上，不会误伤。
    """
    if os.name != 'nt' or not getattr(sys, 'frozen', False):
        return 0

    parent = os.getppid()
    if parent <= 0:
        return 0
    parent_exe = _process_exe(parent)
    if not parent_exe:
        return 0
    if os.path.normcase(os.path.normpath(parent_exe)) != os.path.normcase(os.path.normpath(sys.executable)):
        return 0
    return parent


def watch_parent(pid: int, interval: float = 2.0) -> None:
    """父进程一死就把自己掐掉。

    盯的对象有两种：桌面版外壳的 pid（`--parent-pid` 传进来），以及单文件 exe 的
    外层引导进程（`wrapper_pid()` 认出来的那个）。两种都是「外面没了就没人来收尸」，
    结果一样：Flask 挂着占端口，下次启动连上的还是这个老进程。

    桌面版外壳被强杀 / 崩掉时，它那句「退出时 kill 子进程」根本没机会跑；而 PyInstaller
    单文件是「引导进程 + 子进程」两段，外面杀父留下子 —— 所以由后端自己盯着。

    用 os._exit 而不是 sys.exit：这活是「发现异常就别拖了」，
    不该等 Flask 那些非守护线程慢慢收尾（它们本来也不会退）。
    """

    def loop() -> None:
        while _parent_alive(pid):
            time.sleep(interval)
        try:
            print('父进程已退出，后端跟着退出')
        except Exception:
            pass
        os._exit(0)

    threading.Thread(target=loop, name='postmax-parent-watch', daemon=True).start()


def main(argv: list[str] | None = None) -> None:
    ensure_stdio()
    port, open_browser, parent_pid = parse_args(sys.argv[1:] if argv is None else argv)

    if not port:
        # 同一份数据上已经有一个在跑：别再起第二个（见 find_running_instance 的说明）
        running = find_running_instance()
        if running:
            url = f'http://127.0.0.1:{running}/index.html'
            print('PostMax 已经开着了，不再启动第二个')
            print(f'  界面  {url}')
            print(f'  数据  {storage.data_file()}')
            print('  （两个实例同时写一份数据会互相覆盖，所以这次直接连过去）')
            if open_browser:
                webbrowser.open(url)
            return
        port = pick_port()
    url = f'http://127.0.0.1:{port}/index.html'

    # 外壳被强杀时没人替后端收尸，只能自己盯着
    if parent_pid and parent_pid != os.getpid():
        watch_parent(parent_pid)
    else:
        # 没有外壳（浏览器版）：盯住单文件 exe 的外层，任务管理器里结束它一个就够
        wrapper = wrapper_pid()
        if wrapper:
            watch_parent(wrapper, interval=1.0)

    # 等服务器真正起来再开浏览器，否则会撞上「无法访问此网站」。
    # 自动化测试时设 POSTMAX_NO_BROWSER=1 可以跳过这一步。
    if open_browser:
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()

    print('PostMax 已启动')
    print(f'  界面  {url}')
    print(f'  数据  {storage.data_file()}')
    print(f'  模式  {"便携（数据在程序目录）" if storage.is_portable() else "安装版"}')
    # 浏览器版的黑窗口就是服务本身：关窗口（Windows 会给控制台里的进程发关闭事件）
    # 和 Ctrl+C 等价，两条路都能干净退出。桌面版没有窗口，这句只会落进日志。
    print('  按 Ctrl+C 或直接关掉这个窗口都会退出\n' if open_browser else '  关闭窗口即退出\n')

    create_app().run(
        host='127.0.0.1',
        port=port,
        debug=False,
        threaded=True,
        use_reloader=False,
    )


if __name__ == '__main__':
    main()
