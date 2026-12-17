# PostMax 打包（桌面版）
#
# 双击 打包.bat 就行，它只是转到这里；命令行也可以：
#   打包.bat all | installer | portable | browser | check | clean [/np]
#   all = 安装包 + 免安装版 + 浏览器版，三种一次出齐
#
# 为什么逻辑放在 .ps1 而不是 .bat：
#   bat 里的中文只能存成 GBK，编辑器按 UTF-8 打开就是乱码；存成 UTF-8 又会让
#   cmd 按偏移读行时错位（半行被当成命令执行）。PowerShell 没这个毛病。
#
# 本文件是 UTF-8（带 BOM）：Windows PowerShell 5.1 读不带 BOM 的 UTF-8 会按
# ANSI 解码，中文全乱。用编辑器改的时候保持 UTF-8 with BOM。

# Node 脚本按 UTF-8 输出中文，PowerShell 5.1 默认拿 OEM 代码页（936）去解
# 子进程 stdout —— build.log 里就变成「[backend] 鐢?src-tauri...」这种乱码，
# 而且字节已经丢了、事后没法还原。让控制台和子进程统一走 UTF-8。
# 只影响这个 PowerShell 进程，不动系统的区域设置。
$null = & "$env:SystemRoot\System32\chcp.com" 65001
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$Here = $PSScriptRoot
$Root = Split-Path -Parent $Here
$Venv = Join-Path $Here '.venv'
$Py = Join-Path $Venv 'Scripts\python.exe'
$Release = Join-Path $Here 'src-tauri\target\release'
$Nsis = Join-Path $Release 'bundle\nsis'
$Dist = Join-Path $Here 'dist'

# 工具链不在 PATH 里时也能找到（装完没重开窗口的情况很常见）
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"

$script:Missing = $false
$script:ExitCode = 0
$script:LogPath = Join-Path $Here 'build.log'
$script:LastOutput = @()
$noPause = $false

# 所有命令都在 packaging 目录下跑：npm / npx 认得这里的 package.json
Set-Location $Here

# 脚本自身炸了（不是某个打包步骤返回失败）也要说清楚，别让窗口一闪就没
trap {
    Write-Host ''
    Write-Host '  脚本自己出错了（不是打包步骤返回失败）：'
    Write-Host "    $($_.Exception.Message)"
    Write-Host "    位置：第 $($_.InvocationInfo.ScriptLineNumber) 行"
    Write-Host "  日志：$script:LogPath"
    Write-Host ''
    if (-not $noPause) {
        Write-Host '按任意键关闭窗口。'
        [void](Read-Host)
    }
    exit 1
}

function Write-Missing($name, $use, $install, $url, $note) {
    $script:Missing = $true
    Write-Host "    [缺]  $name"
    Write-Host "          用途：$use"
    Write-Host "          安装：$install"
    Write-Host "          下载：$url"
    if ($note) { Write-Host "          注意：$note" }
    Write-Host ''
}

# ------------------------------------------------------------ MSVC 工具链
#
# 为什么要自己挑一遍，而不是「有 VC.Tools 就算过」：
#   rustc 会去注册表里找「最新」的 Visual Studio 拿 link.exe。这台机器上装了
#   VS2026，但它只装了 OneCore 版的 CRT —— VC\Tools\MSVC\<ver>\lib 下面只有
#   onecore，桌面版要用的 lib\x64 整个不存在。于是链接阶段报：
#     LINK : fatal error LNK1104: 无法打开文件“libcmt.lib”
#   所以必须验证 libcmt.lib 真的在，光看 vswhere 说有 C++ 工具不够。

function Get-MsvcToolsets {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (-not (Test-Path $vswhere)) { return @() }
    $installs = & $vswhere -all -products * `
        -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 `
        -property installationPath 2>$null
    $list = @()
    foreach ($install in @($installs)) {
        if (-not $install) { continue }
        $toolsRoot = Join-Path $install 'VC\Tools\MSVC'
        if (-not (Test-Path $toolsRoot)) { continue }
        foreach ($dir in @(Get-ChildItem $toolsRoot -Directory -ErrorAction SilentlyContinue)) {
            $link = Join-Path $dir.FullName 'bin\HostX64\x64\link.exe'
            $list += [pscustomobject]@{
                Install = $install
                Version = $dir.Name
                Root    = $dir.FullName
                Link    = $link
                HasLink = (Test-Path $link)
                HasCrt  = (Test-Path (Join-Path $dir.FullName 'lib\x64\libcmt.lib'))
            }
        }
    }
    # 版本号高的排前面：正常情况下优先用新工具链
    return @($list | Sort-Object -Property @{
            Expression = { $v = $null; if ([version]::TryParse($_.Version, [ref]$v)) { $v } else { [version]'0.0' } }
        } -Descending)
}

function Get-WindowsSdk {
    $root = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10'
    $libRoot = Join-Path $root 'Lib'
    if (-not (Test-Path $libRoot)) { return $null }
    $ver = Get-ChildItem $libRoot -Directory -ErrorAction SilentlyContinue |
        Where-Object { Test-Path (Join-Path $_.FullName 'ucrt\x64\ucrt.lib') } |
        Sort-Object -Property @{
            Expression = { $v = $null; if ([version]::TryParse($_.Name, [ref]$v)) { $v } else { [version]'0.0' } }
        } -Descending |
        Select-Object -First 1
    if (-not $ver) { return $null }
    return [pscustomobject]@{ Root = $root; Version = $ver.Name }
}

# 把这套工具链的 INCLUDE / LIB / PATH 摆好，并把 cl.exe、link.exe 直接点名。
# 不点名的后果就是 rustc / cc-rs 各自去注册表里挑「最新 VS」，挑中缺库的那个。
function Use-MsvcEnv($ts, $sdk) {
    $inc = @((Join-Path $ts.Root 'include'))
    $lib = @((Join-Path $ts.Root 'lib\x64'))
    if ($sdk) {
        foreach ($name in @('ucrt', 'shared', 'um', 'winrt', 'cppwinrt')) {
            $d = Join-Path $sdk.Root "Include\$($sdk.Version)\$name"
            if (Test-Path $d) { $inc += $d }
        }
        $lib += (Join-Path $sdk.Root "Lib\$($sdk.Version)\ucrt\x64")
        $lib += (Join-Path $sdk.Root "Lib\$($sdk.Version)\um\x64")
    }
    $env:INCLUDE = ($inc -join ';')
    $env:LIB = ($lib -join ';')
    $env:PATH = (Join-Path $ts.Root 'bin\HostX64\x64') + ';' + $env:PATH
    $env:CC = Join-Path $ts.Root 'bin\HostX64\x64\cl.exe'
    $env:CXX = $env:CC
    $env:CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER = $ts.Link
}

function Test-Checks {
    $script:Missing = $false

    $node = Get-Command node -ErrorAction SilentlyContinue
    if (-not $node -and (Test-Path (Join-Path $env:ProgramFiles 'nodejs\node.exe'))) {
        $env:Path = (Join-Path $env:ProgramFiles 'nodejs') + ';' + $env:Path
        $node = Get-Command node -ErrorAction SilentlyContinue
    }
    if ($node) {
        Write-Host "    [ok]  Node.js $(& node --version)"
    } else {
        Write-Missing 'Node.js' '前端依赖和 Tauri CLI 都靠它' `
            'winget install OpenJS.NodeJS.LTS' 'https://nodejs.org/zh-cn/download'
    }

    if ($node) {
        if (Get-Command npm -ErrorAction SilentlyContinue) {
            Write-Host '    [ok]  npm 就绪'
        } else {
            Write-Missing 'npm' '装前端依赖用，正常跟 Node.js 一起装' `
                'winget install OpenJS.NodeJS.LTS' 'https://nodejs.org/zh-cn/download'
        }
    }

    $cargo = Get-Command cargo -ErrorAction SilentlyContinue
    if ($cargo) {
        Write-Host "    [ok]  $(& cargo --version)"
    } else {
        Write-Missing 'Rust' '编译桌面外壳，没它 tauri build 直接退出' `
            'winget install Rustlang.Rustup' 'https://rustup.rs/'
    }

    $script:MsvcToolset = $null
    $script:WindowsSdk = Get-WindowsSdk
    $toolsets = @(Get-MsvcToolsets)
    if ($toolsets.Count -eq 0) {
        Write-Missing 'MSVC C++ 生成工具' 'Rust 最后要调 link.exe 链接，缺它报 linker not found' `
            'winget install Microsoft.VisualStudio.2022.BuildTools' `
            'https://visualstudio.microsoft.com/zh-hans/visual-cpp-build-tools/' `
            '装的时候勾上「使用 C++ 的桌面开发」，别只装个空壳'
    } else {
        $good = @($toolsets | Where-Object { $_.HasLink -and $_.HasCrt })
        if ($good.Count -gt 0) {
            $script:MsvcToolset = $good[0]
            Write-Host "    [ok]  MSVC $($good[0].Version)  $($good[0].Install)"
        } else {
            # 只有 onecore 的那种装法：lib\x64 不存在，链接必然挂在 libcmt.lib
            $bad = $toolsets[0]
            Write-Missing "MSVC 的桌面 CRT 库（$($bad.Version) 缺 lib\x64\libcmt.lib）" `
                '链接阶段要用它，缺了报 LNK1104 无法打开文件 libcmt.lib' `
                "在 Visual Studio Installer 里给「$($bad.Install)」补上 C++ x64/x86 生成工具" `
                'https://learn.microsoft.com/visualstudio/install/modify-visual-studio' `
                '只装了 OneCore 版 CRT 就会这样（lib 下面只有 onecore 一个文件夹）；装个 VS2022 BuildTools 也能顶上'
        }
    }

    if (-not $script:WindowsSdk) {
        Write-Missing 'Windows SDK' '链接要 kernel32.lib / ucrt.lib，编 C 代码还要头文件' `
            'winget install Microsoft.WindowsSDK.10.0.26100' `
            'https://developer.microsoft.com/windows/downloads/windows-sdk/'
    } else {
        Write-Host "    [ok]  Windows SDK $($script:WindowsSdk.Version)"
    }

    if (Test-Path $Py) {
        Write-Host '    [ok]  Python 虚拟环境已就绪'
    } elseif (Get-Command python -ErrorAction SilentlyContinue) {
        Write-Host "    [ok]  $(& python --version)"
    } elseif (Get-Command py -ErrorAction SilentlyContinue) {
        Write-Host '    [ok]  py 启动器可用，会自动建虚拟环境'
    } else {
        Write-Missing 'Python 3.10+' '后端要打成 exe，PyInstaller 靠它跑' `
            'winget install Python.Python.3.12' 'https://www.python.org/downloads/windows/'
    }

    $wv = @(
        (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\EdgeWebView\Application'),
        (Join-Path $env:LOCALAPPDATA 'Microsoft\EdgeWebView\Application')
    ) | Where-Object { Test-Path $_ } | ForEach-Object {
        Get-ChildItem $_ -Directory -ErrorAction SilentlyContinue
    } | Select-Object -First 1
    if ($wv) {
        Write-Host "    [ok]  WebView2 $($wv.Name)"
    } else {
        Write-Missing 'WebView2 运行时' '打出来的程序靠它显示界面，Win10/11 一般自带' `
            'winget install Microsoft.EdgeWebView2Runtime' `
            'https://developer.microsoft.com/zh-cn/microsoft-edge/webview2/'
    }

    if (Test-Path (Join-Path $env:LOCALAPPDATA 'tauri\NSIS')) {
        Write-Host '    [ok]  NSIS 已缓存，断网也能打安装包'
    } else {
        Write-Host '    [..]  NSIS 还没缓存，第一次打包会自己下载约 30MB'
    }

    return (-not $script:Missing)
}

function Show-Product($label, $item) {
    if ($item) {
        # 带时间：产物目录里常留着上一次的 zip，只看文件名分不出是不是这次打的
        $when = $item.LastWriteTime.ToString('MM-dd HH:mm')
        Write-Host ("    [有] {0,-6} {1}  ({2}, {3:N1} MB)" -f $label, $item.Name, $when, ($item.Length / 1MB))
    } else {
        Write-Host ("    [无] {0,-6}" -f $label)
    }
}

function Show-Products {
    # 每次都要现算，否则菜单来回切还会显示上一次的结果。
    # 三种产物分开找：以前用 *.zip | Select -First 1，浏览器版排在字母前面，
    # 于是「免安装包」那一行显示的是浏览器版的名字，很容易以为两个都打了
    Write-Host '  当前产物（括号里是生成时间）：'
    Show-Product '安装包' (Get-ChildItem $Nsis -Filter '*-setup.exe' -ErrorAction SilentlyContinue | Select-Object -First 1)
    Show-Product '免安装' (Get-ChildItem $Dist -Filter '*-portable.zip' -ErrorAction SilentlyContinue | Select-Object -First 1)
    Show-Product '浏览器' (Get-ChildItem $Dist -Filter '*-browser-*.zip' -ErrorAction SilentlyContinue | Select-Object -First 1)
}

function Show-Menu {
    Clear-Host
    Write-Host ''
    Write-Host '============================================================'
    Write-Host '  PostMax 打包'
    Write-Host "  项目：$Root"
    Write-Host '============================================================'
    Write-Host ''
    Write-Host '  1  全部           安装包 + 免安装 + 浏览器版（最常用）'
    Write-Host '  2  只出安装包     setup.exe，双击安装'
    Write-Host '  3  只出免安装包   免安装 zip，解压即用'
    Write-Host '  4  只体检         检查工具链，不打包'
    Write-Host '  5  清理           删中间产物，保留 cargo 缓存'
    Write-Host '  6  打开产物目录'
    Write-Host '  7  只出浏览器版     没有 WebView2 的机器用（如 Windows Server），15 MB'
    Write-Host '  0  退出'
    Write-Host ''
    Show-Products
    Write-Host ''
}

# 跑一条构建命令：输出边打边看，同时收进日志和 $script:LastOutput。
# 失败时 Fail 会把它最后几行贴出来 —— 原因就在那几行里，不用往上翻整屏。
function Invoke-Build($label, $exe, [string[]]$cmdArgs) {
    Write-Host "  [..] $label"
    $out = @()
    & $exe @cmdArgs 2>&1 | ForEach-Object {
        # 原生命令的 stderr 在 PowerShell 里是 ErrorRecord；空行会变成
        # 「System.Management.Automation.RemoteException」这种没用的字符串，丢掉
        $line = if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { "$_" }
        if (-not $line) { $line = '' }
        if ($line -eq 'System.Management.Automation.RemoteException') { $line = '' }
        $out += $line
        Write-Host $line
    }
    $code = $LASTEXITCODE
    $script:LastOutput = $out
    Add-Content -Path $script:LogPath -Value @('', "=== $label （退出码 $code）===") -Encoding UTF8
    if ($out.Count -gt 0) { Add-Content -Path $script:LogPath -Value $out -Encoding UTF8 }
    return $code
}

function Fail($message) {
    $script:ExitCode = 1
    Write-Host ''
    Write-Host '============================================================'
    Write-Host '  打包没有完成'
    Write-Host '============================================================'
    Write-Host ''
    Write-Host $message
    if ($script:LastOutput -and $script:LastOutput.Count -gt 0) {
        $lines = @($script:LastOutput)
        # 报错往往在中间（Node 的栈往上翻才有原因），两头都露一点
        $hits = @($lines | Where-Object {
                $_ -match 'error|failed|cannot|not found|拒绝|失败|LNK\d{4}' -and $_.Trim()
            } | Select-Object -First 4)
        if ($hits.Count -gt 0) {
            Write-Host ''
            Write-Host '  报错的行：'
            $hits | ForEach-Object { Write-Host "    $_" }
        }
        Write-Host ''
        Write-Host '  这一步的最后几行：'
        $lines | Select-Object -Last 8 | ForEach-Object { Write-Host "    $_" }
    }
    Write-Host ''
    Write-Host "  完整日志：$script:LogPath"
    Write-Host ''
}

function Invoke-Clean {
    Clear-Host
    Write-Host ''
    Write-Host '============================================================'
    Write-Host '  清理'
    Write-Host '============================================================'
    Write-Host ''
    Write-Host '  会删掉：'
    Write-Host '    packaging\dist                      免安装版 / 浏览器版输出'
    Write-Host '    packaging\.build                    PyInstaller 中间产物'
    Write-Host '    packaging\src-tauri\binaries\*.exe  sidecar 副本'
    Write-Host ''
    Write-Host '  保留 src-tauri\target 里的 cargo 缓存（删了下次要全量重编）'
    Write-Host ''
    $answer = Read-Host '  确认清理？输入 y 确认，其它键回菜单'
    if ($answer -notmatch '^\s*[yY]\s*$') { return }

    Remove-Item $Dist -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item (Join-Path $Here '.build') -Recurse -Force -ErrorAction SilentlyContinue
    Get-ChildItem (Join-Path $Here 'src-tauri\binaries') -Filter *.exe -ErrorAction SilentlyContinue |
        Remove-Item -Force -ErrorAction SilentlyContinue
    Write-Host ''
    Write-Host '  清理完成。'
}

function Invoke-Reveal {
    # 三个产物有两个在 dist，安装包单独在 nsis。以前优先开 nsis，
    # 窗口里只有一个 setup.exe —— 看起来就像「浏览器版没打出来」。
    if (Test-Path $Dist) {
        Start-Process explorer.exe $Dist
        Write-Host "  已打开：$Dist"
        if (Test-Path $Nsis) { Write-Host "  安装包在：$Nsis" }
    } elseif (Test-Path $Nsis) {
        Start-Process explorer.exe $Nsis
        Write-Host "  已打开：$Nsis"
    } else {
        Write-Host ''
        Write-Host '  还没有产物，先打一次包。'
        Write-Host ''
    }
}

function Invoke-Pack($mode, $what) {
    $script:ExitCode = 0
    $script:LastOutput = @()
    # 每次打包都重开一份日志：出问题不用再靠「刚才那屏没看清」
    Set-Content -Path $script:LogPath -Encoding UTF8 -Value @(
        "PostMax 打包  $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  mode=$mode"
    )
    Clear-Host
    Write-Host ''
    Write-Host '============================================================'
    Write-Host '  PostMax 打包'
    Write-Host "  项目：$Root"
    Write-Host "  本次：$what"
    Write-Host '============================================================'
    Write-Host ''
    Write-Host '[1/4] 检查环境'
    Write-Host ''

    if (-not (Test-Checks)) {
        Write-Host '============================================================'
        Write-Host '  环境不齐，没开始打包'
        Write-Host '============================================================'
        Write-Host ''
        Write-Host '  上面每条 [缺] 都给了安装命令，复制到 PowerShell 里执行即可。'
        Write-Host '  winget 用不了的，用后面的下载地址手动装。'
        Write-Host ''
        Write-Host '  装完必须重开一个窗口再运行本脚本，否则 PATH 还是旧的。'
        Write-Host ''
        $script:ExitCode = 1
        return
    }
    if ($mode -eq 'check') {
        Write-Host '============================================================'
        Write-Host '  环境齐全，可以打包'
        Write-Host '============================================================'
        Write-Host ''
        Write-Host '  回菜单选 1，一次打出安装包 + 免安装版 + 浏览器版。'
        Write-Host ''
        return
    }

    Write-Host '============================================================'
    Write-Host '  [2/4] 准备 Python 依赖'
    Write-Host '============================================================'
    Write-Host ''

    if (-not (Test-Path $Py)) {
        if (Get-Command python -ErrorAction SilentlyContinue) {
            $rc = Invoke-Build '创建虚拟环境' 'python' @('-m', 'venv', $Venv)
        } else {
            $rc = Invoke-Build '创建虚拟环境' 'py' @('-3', '-m', 'venv', $Venv)
        }
        if ($rc -ne 0 -or -not (Test-Path $Py)) {
            Fail "  [X] 虚拟环境建不起来（$Venv）"
            return
        }
    }

    # 检查要跟 requirements.txt 的依赖对齐：只查 flask/requests 的话，后来新加的
    # quickjs-ng 没装进 .venv 也照样放行，打出来的 exe 运行时才报 ModuleNotFoundError。
    & $Py -c 'import flask, requests, quickjs, PyInstaller' 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Write-Host '  [..] 安装后端依赖，第一次要一两分钟'
        $null = Invoke-Build '升级 pip' $Py @('-m', 'pip', 'install', '--quiet', '--upgrade', 'pip')
        $rc = Invoke-Build '安装 flask / requests / PyInstaller' $Py @(
            '-m', 'pip', 'install', '--quiet',
            '-r', (Join-Path $Root 'requirements.txt'), 'pyinstaller'
        )
        if ($rc -ne 0) {
            Write-Host '  [X] 依赖装不上，多半是网络问题。换国内源重试：'
            Write-Host "      `"$Py`" -m pip install -r `"$(Join-Path $Root 'requirements.txt')`" pyinstaller -i https://pypi.tuna.tsinghua.edu.cn/simple"
            Fail '  [X] 后端依赖没装上'
            return
        }
    }

    Write-Host ''
    Write-Host '============================================================'
    Write-Host '  [3/4] 准备前端构建依赖'
    Write-Host '============================================================'
    Write-Host ''
    if (-not (Test-Path (Join-Path $Here 'node_modules\@tauri-apps\cli'))) {
        $rc = Invoke-Build 'npm install' 'npm' @('install', '--no-audit', '--no-fund')
        if ($rc -ne 0) {
            Write-Host '  [X] npm install 失败。换源重试：'
            Write-Host "      cd /d `"$Here`" && npm install --registry=https://registry.npmmirror.com"
            Fail '  [X] 前端构建依赖没装上'
            return
        }
    }

    Write-Host ''
    Write-Host '============================================================'
    Write-Host '  [4/4] 开始打包'
    Write-Host '============================================================'
    Write-Host ''
    # 三种产物分别由谁产出。「全部」= 三个都要 —— 以前这里漏了浏览器版，
    # 选 1 之后 dist 里只有便携版 zip，浏览器版还停在上次单独打的那个旧包。
    $builtShell = $mode -notin @('portable', 'browser')
    $builtPortable = $mode -notin @('installer', 'browser')
    $builtBrowser = $mode -in @('all', 'browser')
    $rc = Invoke-Build '打后端 exe（PyInstaller，第一次一两分钟）' 'node' @('build-backend.mjs')
    if ($rc -ne 0) {
        Fail '  [X] 后端 exe 没打出来，上面几行就是 PyInstaller 的报错'
        return
    }

    if ($builtShell) {
        # 编译前先把 MSVC 环境摆正：选中的那套、以及为什么选它，都写进日志
        if ($script:MsvcToolset) {
            Use-MsvcEnv $script:MsvcToolset $script:WindowsSdk
            $line = "  用 MSVC $($script:MsvcToolset.Version)  $($script:MsvcToolset.Root)"
            Write-Host $line
            Add-Content -Path $script:LogPath -Value @('', $line) -Encoding UTF8
        }
        $rc = Invoke-Build '编译 Tauri 外壳（第一次三到六分钟，之后一两分钟）' 'npx' @('--no-install', 'tauri', 'build')
        if ($rc -ne 0) {
            Fail ("  [X] 外壳编译失败。" + [Environment]::NewLine +
                "      看到 LNK1104 / libcmt.lib 就是 MSVC 的桌面库不全（lib\x64 不存在），" + [Environment]::NewLine +
                "      跑一次「4 只体检」，第 1 步会指出是哪个 VS 缺、怎么补。")
            return
        }
    } elseif ($mode -eq 'portable' -and -not (Test-Path (Join-Path $Release 'postmax.exe'))) {
        Fail '  [X] 还没有 postmax.exe，先完整打一次包（选 1）'
        return
    }

    # 先浏览器版再便携版：两个脚本都用 findBackend 挑最新的后端 exe，
    # 而便携版目录里的副本也是候选之一；先跑浏览器版，日志里看到的就一定是
    # 刚由 build-backend.mjs 产出的那份，不会绕到上一次的副本上去。
    if ($builtBrowser) {
        # 浏览器版只有后端，不需要 Tauri 外壳
        $rc = Invoke-Build '组装浏览器版（只有后端，界面走系统浏览器）' 'node' @('make-browser-package.mjs')
        if ($rc -ne 0) {
            Fail '  [X] 浏览器版没组装出来，上面几行就是 make-browser-package 的报错'
            return
        }
    }
    if ($builtPortable) {
        $rc = Invoke-Build '组装免安装版' 'node' @('make-portable.mjs')
        if ($rc -ne 0) {
            Fail '  [X] 免安装版没组装出来，上面几行就是 make-portable 的报错'
            return
        }
    }

    $script:ExitCode = 0
    Write-Host ''
    Write-Host '============================================================'
    Write-Host '  打包完成'
    Write-Host '============================================================'
    if ($builtShell) {
        Write-Host "  安装包：$Nsis\"
        Get-ChildItem $Nsis -Filter '*-setup.exe' -ErrorAction SilentlyContinue |
            ForEach-Object { Write-Host "    $($_.Name)  ($([math]::Round($_.Length / 1MB, 1)) MB)" }
    }
    if ($builtPortable) {
        Write-Host "  免安装：$Dist\"
        Get-ChildItem $Dist -Filter '*-portable.zip' -ErrorAction SilentlyContinue |
            ForEach-Object { Write-Host "    $($_.Name)  ($([math]::Round($_.Length / 1MB, 1)) MB)" }
    }
    if ($builtBrowser) {
        Write-Host "  浏览器版：$Dist\"
        Get-ChildItem $Dist -Filter '*-browser-*.zip' -ErrorAction SilentlyContinue |
            ForEach-Object { Write-Host "    $($_.Name)  ($([math]::Round($_.Length / 1MB, 1)) MB)" }
        Write-Host '    目标机解压后双击「启动PostMax.bat」，界面在浏览器里打开。'
    }
    Write-Host ''
    Write-Host "  dist（两个 zip + 解压目录）：$Dist\  ——菜单 6 打开"
    Write-Host ''
}

# ------------------------------------------------------------ 入口

if (-not (Test-Path (Join-Path $Root 'run.py'))) {
    Write-Host ''
    Write-Host '  [X] 认不出项目目录：上一级里没有 run.py'
    Write-Host '      这个 packaging 文件夹要整个放在 postmax 项目根目录下，'
    Write-Host '      和 backend\ / frontend\ 平级。'
    Write-Host ''
    exit 1
}

$mode = ''
$noPause = $false
foreach ($arg in $args) {
    if ($arg -ieq '/np') { $noPause = $true }
    elseif (-not $mode) { $mode = $arg }
}

# 带参数直接干活，不带参数进菜单
if ($mode) {
    $modes = @{
        'all'       = @('all', '安装包 + 免安装版 + 浏览器版')
        '1'         = @('all', '安装包 + 免安装版 + 浏览器版')
        'installer' = @('installer', '只出安装包（setup.exe）')
        '2'         = @('installer', '只出安装包（setup.exe）')
        'portable'  = @('portable', '只出免安装包（复用上次编好的 exe）')
        '3'         = @('portable', '只出免安装包（复用上次编好的 exe）')
        'check'     = @('check', '只体检，不打包')
        '4'         = @('check', '只体检，不打包')
        'clean'     = @('clean', '清理')
        '5'         = @('clean', '清理')
        'reveal'    = @('reveal', '打开产物目录')
        '6'         = @('reveal', '打开产物目录')
        'browser'   = @('browser', '只出浏览器版（没有 WebView2 的机器用）')
        '7'         = @('browser', '只出浏览器版（没有 WebView2 的机器用）')
    }
    $key = $mode.ToLower()
    if ($key -eq '0' -or $key -eq 'q') { exit 0 }
    if ($modes.ContainsKey($key)) {
        $target, $what = $modes[$key]
        switch ($target) {
            'clean' { Invoke-Clean }
            'reveal' { Invoke-Reveal }
            default { Invoke-Pack $target $what }
        }
        if (-not $noPause) {
            Write-Host '按任意键关闭窗口。'
            [void](Read-Host)
        }
        exit $script:ExitCode
    }
    Write-Host ''
    Write-Host "  [X] 没有 $mode 这个序号，只能是 0 到 7"
    Write-Host ''
    exit 1
}

$empty = 0
while ($true) {
    Show-Menu
    $answer = Read-Host '  请输入序号（0-7），回车确认'
    $answer = ("$answer").Trim()
    if (-not $answer) {
        $empty++
        if ($empty -ge 3) { exit 0 }
        Write-Host ''
        Write-Host '    没有输入任何内容，请按 0-7 的数字再回车。'
        continue
    }
    $empty = 0

    switch ($answer.ToLower()) {
        '0' { exit 0 }
        'q' { exit 0 }
        '1' { Invoke-Pack 'all' '安装包 + 免安装版 + 浏览器版' }
        '2' { Invoke-Pack 'installer' '只出安装包（setup.exe）' }
        '3' { Invoke-Pack 'portable' '只出免安装包（复用上次编好的 exe）' }
        '4' { Invoke-Pack 'check' '只体检，不打包' }
        '5' { Invoke-Clean }
        '6' { Invoke-Reveal }
        '7' { Invoke-Pack 'browser' '只出浏览器版（没有 WebView2 的机器用）' }
        default {
            Write-Host ''
            Write-Host "  [X] 没有 $answer 这个序号，只能是 0 到 7"
        }
    }
    Write-Host '按任意键回菜单。'
    [void](Read-Host)
}
