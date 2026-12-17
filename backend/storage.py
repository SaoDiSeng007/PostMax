"""数据持久化：整个应用的状态落在单个 JSON 文件里。

用 JSON 而不是 SQLite 的理由：单机自用、数据量小，而 JSON 能直接打开看、
能复制、能备份、也能拿 git 管；万一写坏了，肉眼就能改回来。
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import threading
import time

# 存档格式版本。前端 store.js 有一份同名的，改格式时两边一起动。
#
# 它真正的用处是认出「这份存档比本程序新」：新版本写过之后又回退到旧版本跑，
# 旧版本读不懂新字段，随手一保存就把它们抹了。所以前端一旦发现存档版本更高，
# 会直接停用自动保存（只读），而不是冒险覆盖。
SCHEMA_VERSION = 2

# 自动备份：每次真正要改盘之前，先把旧档留一份；只保留最近这么多份
BACKUP_KEEP = 10

# 两份备份之间至少隔这么久。自动保存是 400ms 一次，不设门槛会刷出一屋子备份，
# 而恢复点要的是「隔一段时间的 n 份」，不是「刚才那 200 次编辑」。
# 按 5 分钟一份、留 10 份算，能回看到最近约 50 分钟的改动。
BACKUP_MIN_GAP_SECONDS = 300

# 只有这些字段落盘。必须和前端 store.js 的 PERSISTED_KEYS 一致。
# 侧栏宽度、当前视图、拖拽出来的高度这些是会话状态 —— 刷新就该重置，不存。
PERSISTED_KEYS = (
    'projects',
    'environments',
    'activeEnvId',
    'activeUserId',
    'settings',
)

# 版本 1 时还挂在这份存档里、版本 2 起搬到独立文件的两个键
# （data/plan-runs.json / data/history.json，由后端独占写入）。
LEGACY_SPLIT_KEYS = ('history', 'planRuns')

# 后端自己维护的元字段：前端只管 version（它知道自己是哪个版本写的），
# revision 由后端每次写入自增，用来发现「另一个实例也改过这份数据」。
#
# keyRevisions 是**按字段**的版本号（{'environments': 3, ...}）。只有全局
# revision 的话，两个窗口改不同字段也会撞 409 —— 可它们根本没碰同一个东西。
# 有了它，保存时只比这次要写的那几个字段，各写各的互不打扰。
META_KEYS = ('version', 'revision', 'keyRevisions')

# 读写锁：Flask 是多线程的，两个请求同时写会互相踩
_lock = threading.Lock()

# 便携模式的标记文件：只要 exe 旁边有这个文件，存档就写在这个目录里。
# 内容是给人看的说明，程序不看内容。
PORTABLE_MARKER = 'portable.flag'


class Conflict(Exception):
    """这次写被挡住了，而且说得出原因。调用方回 409。

    和 save() 返回 None 的区别：None 是「全局版本对不上」这条老契约（老前端
    只认它）；这里说的是两种新情况 ——
      'keys'     这几个字段被别的窗口改过（字段级版本对不上）
      'external' 文件在程序背后被改过（手工编辑 / 备份恢复 / 别的程序写的）
    """

    def __init__(self, reason: str, keys=None):
        super().__init__(reason)
        self.reason = reason
        self.keys = list(keys or [])


# 上次读 / 写之后这份文件的指纹：(路径, mtime_ns, size)。
#
# 只有一个用途：认出「文件在我们眼皮底下被换掉了」。手工编辑和备份恢复都**不改
# revision**，光比 revision 看不出来 —— 而那种情况下一次自动保存会把改过的内容
# 整份盖掉，是最容易丢数据的一条路。
#
# 带上路径：POSTMAX_DATA_DIR 换了、或者测试里换了临时目录，指纹不该跨目录比较。
_last_seen = None


def _fingerprint(path: str):
    """文件的 (mtime_ns, size)。不存在就是 None。"""
    try:
        st = os.stat(path)
    except OSError:
        return None
    return (st.st_mtime_ns, st.st_size)



def _warn(message: str) -> None:
    """打警告。打包成无控制台的 exe（PyInstaller windowed）后 sys.stdout / stderr
    是 None，直接 print 会先把自己崩了 —— 容错路径反倒成了新的崩溃点。"""
    try:
        print(f'[warn] {message}', file=sys.stderr)
    except Exception:
        pass

_EMPTY = {
    'projects': [],
    'environments': [],
    'activeEnvId': '',
    'activeUserId': '',
    'settings': {},
    'version': SCHEMA_VERSION,
    'revision': 0,
    # 按字段的版本号，见 META_KEYS 的说明
    'keyRevisions': {},
}


def _blank() -> dict:
    """返回一份全新的空结构。

    必须深拷贝：直接把 _EMPTY 交出去，调用方一改就把模板污染了。
    """
    return json.loads(json.dumps(_EMPTY))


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


def atomic_write_json(path: str, data, indent: int = 2) -> None:
    """原子写一个 JSON 文件：同目录临时文件 → fsync → 替换。"""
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


def _read_raw(path: str):
    """读原始 JSON 文件；不存在 / 坏了返回 None。"""
    try:
        with open(path, 'r', encoding='utf-8-sig') as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError):
        return None


def migrate() -> bool:
    """一次性迁移：把旧 data.json 里的 history / planRuns 搬到各自文件，版本升到 2。

    幂等：没有需要搬的键就直接返回 False。迁移前先复制一份 data.json.bak-v1。
    """
    path = data_file()
    raw = _read_raw(path)
    if not isinstance(raw, dict):
        return False

    legacy = {key: raw.get(key) for key in LEGACY_SPLIT_KEYS if key in raw}
    version = raw.get('version')
    if not legacy and (version is None or (isinstance(version, int) and version >= SCHEMA_VERSION)):
        return False

    directory = os.path.dirname(path)
    backup = os.path.join(directory, 'data.json.bak-v1')
    try:
        os.makedirs(directory, exist_ok=True)
        if legacy and not os.path.exists(backup):
            shutil.copyfile(path, backup)
    except OSError as e:
        _warn(f'迁移前备份失败：{e}')

    if legacy.get('planRuns') and isinstance(legacy.get('planRuns'), dict):
        from . import plan_runs as plan_runs_store  # 延迟导入：避免循环依赖

        plan_runs_store.merge_import(legacy['planRuns'])

    if legacy.get('history') and isinstance(legacy.get('history'), list):
        from . import history as history_store

        history_store.merge_import(legacy['history'])

    with _lock:
        raw2 = _read_raw(path)
        if not isinstance(raw2, dict):
            return False
        for key in LEGACY_SPLIT_KEYS:
            raw2.pop(key, None)
        raw2['version'] = SCHEMA_VERSION
        raw2.setdefault('revision', 0)
        atomic_write_json(path, raw2)
        written = _fingerprint(path) or (0, 0)
        global _last_seen
        _last_seen = (path,) + written
    return True


def data_file() -> str:
    return os.path.join(base_dir(), 'data', 'data.json')


def backup_dir() -> str:
    return os.path.join(base_dir(), 'data', 'backups')


def load() -> dict:
    """读数据。

    文件不存在、内容损坏、又不是个对象 —— 一律退回空结构，
    不让一份坏存档把整个工具卡在打不开的状态。
    """
    with _lock:
        return _read_unlocked()


def _read_unlocked(track: bool = True) -> dict:
    """真正读文件。**调用方必须已经持有 _lock。**

    单独拆出来是给 save() 用的：那边要「读 → 改 → 写」一气呵成，中途不能放锁。

    `track` 决定要不要把这个版本记成「已经确认过的基准」（见 _last_seen）。
    读档要记：数据真的交到界面上了，那之后的变化才算「外部改的」。
    **save() 里的那次读不能记** —— 它只是拿盘上的内容当底稿去改，用户并没有
    看到这份内容；记了的话，被拒绝的那一次保存会把基准顺手刷新掉，第二次重试
    就直接写进去了，等于这道防线只拦第一下。
    """
    global _last_seen

    path = data_file()
    seen = _fingerprint(path)
    if seen is None:
        return _blank()
    try:
        with open(path, 'r', encoding='utf-8-sig') as f:
            raw = json.load(f)
    except (OSError, json.JSONDecodeError) as e:
        _warn(f'数据文件读不出来（{e}），本次以空数据启动。原文件保留在：{path}')
        return _blank()

    if track:
        _last_seen = (path,) + seen

    if not isinstance(raw, dict):
        return _blank()

    data = _blank()
    for key in PERSISTED_KEYS + META_KEYS:
        value = raw.get(key)
        # 逐个校验类型：手改坏的字段（注释里说「肉眼就能改回来」，说明手改是预期场景）
        # 不退回默认的话，会原样透传给前端，前端的 .map / .length 直接崩
        if value is not None and isinstance(value, type(data[key])):
            data[key] = value

    # 不认识的顶层键原样留着：可能是更新的版本写的，也可能是手工加的。
    # 丢了它们就等于「老版本打开一次，新字段全没了」—— 只覆盖自己认识的 key
    # 才是这个文件该有的行为。
    for key, value in raw.items():
        if key not in data:
            data[key] = value
    return data


def _backup_unlocked() -> None:
    """把当前磁盘上的存档留一份。**调用方必须已经持有 _lock。**

    整个工具的全部价值就是那个 JSON 文件，而「误删一个项目」紧接着自动保存是
    不可逆的（项目 JSON 导出是手动挡）。所以在真正改盘之前先留一份。

    两条克制的规则，免得刷出一屋子备份：隔不到 BACKUP_MIN_GAP_SECONDS 就跳过；
    只保留最近 BACKUP_KEEP 份。
    """
    path = data_file()
    if not os.path.exists(path):
        return  # 还没有存档，没什么可备的

    directory = backup_dir()
    try:
        os.makedirs(directory, exist_ok=True)
        existing = sorted(
            name
            for name in os.listdir(directory)
            if name.startswith('data-') and name.endswith('.json')
        )
        if existing:
            newest = os.path.join(directory, existing[-1])
            if time.time() - os.path.getmtime(newest) < BACKUP_MIN_GAP_SECONDS:
                return

        target = os.path.join(directory, f'data-{time.strftime("%Y%m%d-%H%M%S")}.json')
        shutil.copyfile(path, target)

        # 文件名是 data-YYYYMMDD-HHMMSS.json，字典序就是时间序
        for name in sorted(os.listdir(directory))[:-BACKUP_KEEP]:
            if name.startswith('data-') and name.endswith('.json'):
                try:
                    os.unlink(os.path.join(directory, name))
                except OSError:
                    pass
    except OSError as e:
        # 备份失败不能连累保存 —— 主流程照走
        _warn(f'自动备份失败（不影响保存）：{e}')


def save(payload: dict):
    """整份覆盖写 —— 但只覆盖**这次提交上来的字段**。

    @returns 成功时 `{'revision': n, 'keyRevisions': {...}, 'mtime': '...'}`；
        **全局版本对不上时返回 None**（老契约，调用方回 409）。
    @raises Conflict 具体说得出「哪几个字段被别处改过」或「文件被绕过接口改过」。

    先写同目录的临时文件再原子替换 —— 万一写到一半断电，坏的是临时文件，
    原存档还是完整的。单机工具，这种小成本换「数据不会莫名没了」很划算。
    """
    global _last_seen

    path = data_file()
    directory = os.path.dirname(path)

    # 读-改-写整段持锁，而不是只锁住写文件那一步。
    # 只锁写的话，两个并发 PUT 会各自读到同一份旧数据，各自改一处，
    # 后写的那个把先写的修改悄悄盖掉（丢失更新）。
    with _lock:
        # 文件在我们上次看它之后被动过吗？**必须在读之前取**：
        # _read_unlocked 会把基准刷新成「刚读到的这一版」，之后再比就永远相等
        before = _fingerprint(path)
        touched_outside = (
            _last_seen is not None
            and _last_seen[0] == path
            and before is not None
            and _last_seen[1:] != before
        )
        # 以磁盘上的现有内容为底，只覆盖这次提交上来的字段，
        # 避免前端只想改一个字段却把别的字段清空。
        # track=False：这次读不算「确认过这一版」，被拒之后重试还得接着拒
        data = _read_unlocked(track=False)

        payload = payload if isinstance(payload, dict) else {}
        force = bool(payload.get('force'))
        # 这次要写的字段：**只认 payload 里带上来的**。前端只发变过的字段，
        # 两个窗口改不同字段时各写各的，不会互相覆盖
        keys = [key for key in PERSISTED_KEYS if key in payload]
        bases = payload.get('baseKeyRevisions')
        base = payload.get('baseRevision')
        key_revisions = _clean_key_revisions(data.get('keyRevisions'))

        if not force:
            if isinstance(bases, dict) and keys:
                # 字段级冲突：只比这次要写的那几个。别的字段被别人改过不关这次的事
                stale = [
                    key for key in keys
                    if isinstance(bases.get(key), int)
                    and bases[key] != key_revisions.get(key, 0)
                ]
                if stale:
                    raise Conflict('keys', stale)
                # 指纹变了、全局 revision 却没往前走 —— 没有人通过接口写过它，
                # 那就是手工编辑 / 备份恢复 / 别的程序。字段版本解释不了这种改动，
                # 只能拦下来让人选「载入磁盘」还是「用我的覆盖」
                if touched_outside and (not isinstance(base, int) or base == data.get('revision')):
                    raise Conflict('external')
            else:
                # 老客户端（或手工 curl）不带字段版本：退回全局版本检查
                if isinstance(base, int) and base != data.get('revision'):
                    return None
                if touched_outside:
                    raise Conflict('external')

        for key in keys:
            data[key] = payload[key]
        if isinstance(payload.get('version'), int):
            data['version'] = payload['version']

        # 写过的字段各自 +1；没写的原样留着 —— 别人拿旧基线来改这些字段时，
        # 才会知道「这个字段在他看过之后被推进过」
        for key in keys:
            key_revisions[key] = key_revisions.get(key, 0) + 1
        data['keyRevisions'] = key_revisions
        data['revision'] = int(data.get('revision') or 0) + 1

        _backup_unlocked()

        os.makedirs(directory, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=directory, suffix='.tmp')
        try:
            with os.fdopen(fd, 'w', encoding='utf-8') as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
                # 没有这一步，断电时 tmp 的内容可能还在页缓存里没落盘，
                # replace 过去的就是空壳 —— 「坏的是临时文件」的前提就没了
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

        # 自己写完的这份就是新基准，否则下一次保存会把自己写的那次当成「外部改动」
        written = _fingerprint(path) or (0, 0)
        _last_seen = (path,) + written

        return {
            'revision': data['revision'],
            'keyRevisions': key_revisions,
            'mtime': str(written[0]),
        }


def _clean_key_revisions(value) -> dict:
    """把存档里的 keyRevisions 收成 {字段: 整数}。

    手改文件是预期场景：值可能是字符串、null、甚至整份都不是字典。
    坏的那个按 0 处理，不让它把保存卡死。
    """
    if not isinstance(value, dict):
        return {}
    return {
        key: (val if isinstance(val, int) else 0)
        for key, val in value.items()
        if isinstance(key, str)
    }


def meta() -> dict:
    """给前端轮询用的轻量快照：现在是第几版、文件指纹是多少。

    **故意不走 _read_unlocked**：那条路会把 _last_seen 刷新成当前版本，
    轮询就变成了「替用户确认他已经看到最新数据了」，外部改动反而再也发现不了。

    revision 读不出来（文件坏了 / 不存在）时给 -1：前端拿它和手里的比，
    对不上就会提示「磁盘上的不一样」，比假装同步着强。
    """
    path = data_file()
    fp = _fingerprint(path)
    revision = -1
    if fp is not None:
        try:
            # utf-8-sig：Windows 上的编辑器存 UTF-8 常常带 BOM，带 BOM 的 JSON
            # 按 utf-8 读会直接解析失败 —— 文件明明是好的，却被判成「坏了」
            with open(path, 'r', encoding='utf-8-sig') as f:
                raw = json.load(f)
            revision = int(raw.get('revision') or 0) if isinstance(raw, dict) else -1
        except (OSError, ValueError):
            revision = -1
    return {
        'revision': revision,
        'mtime': str(fp[0]) if fp else '',
        'size': fp[1] if fp else 0,
    }
