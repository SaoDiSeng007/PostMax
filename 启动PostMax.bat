@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title PostMax

call :find_python
if errorlevel 1 goto no_python

:check_deps
"%PY%" %PYARGS% -c "import importlib.util as u, sys; sys.exit(0 if all(u.find_spec(m) for m in ('flask', 'requests', 'urllib3', 'quickjs')) else 1)" >nul 2>&1
if not errorlevel 1 goto run

echo.
echo 缺少运行依赖（见 requirements.txt：Flask / requests / urllib3 / quickjs-ng）。
echo   [1] 现在自动安装依赖（pip install -r requirements.txt）
echo   [2] 不安装，直接尝试启动
echo   [3] 退出
choice /c 123 /n /m "请选择 [1/2/3]: "
if errorlevel 3 goto quit
if errorlevel 2 goto run
goto install_deps

:install_deps
echo.
echo 正在安装依赖...
"%PY%" %PYARGS% -m pip --version >nul 2>&1
if errorlevel 1 (
    echo 未检测到 pip，尝试用 ensurepip 启用...
    "%PY%" %PYARGS% -m ensurepip --upgrade
)
"%PY%" %PYARGS% -m pip install -r requirements.txt
if errorlevel 1 (
    echo.
    echo 依赖安装失败，请检查网络或 pip 配置后重试。
    pause
    goto check_deps
)
echo 依赖安装完成。
goto check_deps

:run
echo 正在启动 PostMax...
"%PY%" %PYARGS% run.py %*
set "CODE=%ERRORLEVEL%"
if "%CODE%"=="0" exit /b 0
echo.
echo 启动失败（退出码 %CODE%）。
echo 可以先按提示安装依赖，或手动执行：pip install -r requirements.txt
pause
exit /b %CODE%

:no_python
echo.
echo 未检测到 Python 3（python 命令也不可用，或只是 Microsoft Store 的占位提示）。
echo   [1] 自动安装 Python（优先 winget，没有则打开 Microsoft Store）
echo   [2] 打开 Python 官网下载页，手动安装
echo   [3] 退出
choice /c 123 /n /m "请选择 [1/2/3]: "
if errorlevel 3 goto quit
if errorlevel 2 goto open_download
goto install_python

:install_python
where winget >nul 2>&1
if errorlevel 1 goto open_store
echo.
echo 正在通过 winget 安装 Python 3.12...
winget install -e --id Python.Python.3.12 --accept-package-agreements --accept-source-agreements
if errorlevel 1 (
    echo winget 安装失败，改为打开 Microsoft Store...
    goto open_store
)
call :find_python
if errorlevel 1 (
    echo.
    echo Python 已安装，但当前窗口还读不到它。
    echo 请关闭本窗口，重新双击「启动PostMax.bat」。
    pause
    exit /b 0
)
echo Python 安装完成。
goto check_deps

:open_store
start "" "ms-windows-store://search/?query=Python"
echo.
echo 已打开 Microsoft Store 的 Python 搜索页，请点击「获取 / 安装」。
echo 安装完成后重新双击「启动PostMax.bat」。
pause
exit /b 0

:open_download
start "" "https://www.python.org/downloads/windows/"
echo.
echo 已打开 Python 官网下载页。
echo 安装时请勾选「Add python.exe to PATH」，装好后重新双击「启动PostMax.bat」。
pause
exit /b 0

:quit
echo 已退出。
exit /b 1

:find_python
set "PY="
set "PYARGS="
"py" -3 -c "import sys" >nul 2>&1
if not errorlevel 1 (
    set "PY=py"
    set "PYARGS=-3"
    exit /b 0
)
"python" -c "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)" >nul 2>&1
if not errorlevel 1 (
    set "PY=python"
    exit /b 0
)
"python3" -c "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)" >nul 2>&1
if not errorlevel 1 (
    set "PY=python3"
    exit /b 0
)
for /d %%D in ("%LocalAppData%\Programs\Python\Python3*") do (
    if exist "%%~D\python.exe" (
        "%%~D\python.exe" -c "import sys" >nul 2>&1
        if not errorlevel 1 (
            set "PY=%%~D\python.exe"
            exit /b 0
        )
    )
)
for /d %%D in ("%ProgramFiles%\Python3*") do (
    if exist "%%~D\python.exe" (
        "%%~D\python.exe" -c "import sys" >nul 2>&1
        if not errorlevel 1 (
            set "PY=%%~D\python.exe"
            exit /b 0
        )
    )
)
exit /b 1
