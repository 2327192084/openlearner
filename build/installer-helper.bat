@echo off
setlocal
title Open Learner 安装助手

rem ============================================================
rem  这个文件只做一件事：把安装包从「当前文件夹」复制到一个干净的
rem  临时目录再启动它。
rem
rem  为什么需要它：有些电脑上（尤其是装过 AI 沙箱类软件的机器），
rem  桌面等文件夹会被打上「低完整性」标签，放在里面的 exe 一运行就
rem  只有很低权限，安装器连临时目录都建不了，于是报
rem  「Setup was unable to create the directory ... Error 5: 拒绝访问」。
rem  复制到 %TEMP% 之后再运行就没有这个限制。
rem
rem  如果把本文件和 setup.exe 放在同一个文件夹里双击，会直接用本地这份；
rem  单独双击（旁边没有 setup.exe）会尝试从 GitHub 下载。
rem ============================================================

set "SRC=%~dp0"
set "SETUP="
for %%F in ("%SRC%OpenLeaner-*-setup.exe") do set "SETUP=%%~fF"
set "WORK=%TEMP%\OpenLeaner-Setup"

if not exist "%WORK%" mkdir "%WORK%" >nul 2>&1
if not exist "%WORK%" (
  echo.
  echo  无法创建临时目录：%WORK%
  echo  请把安装包复制到「下载」文件夹后直接双击安装。
  echo.
  pause
  exit /b 1
)

if defined SETUP goto :copy

echo.
echo  旁边没有找到安装包，正在从 GitHub 下载（需要联网）...
echo.
curl -L --fail --retry 2 -o "%WORK%\OpenLeaner-Setup.exe" "https://github.com/2327192084/openlearner/releases/download/v0.42.2/OpenLeaner-0.42.2-setup.exe"
if errorlevel 1 (
  echo.
  echo  下载失败。请手动下载安装包，和本文件放在同一个文件夹里再双击。
  echo.
  pause
  exit /b 1
)
goto :run

:copy
echo.
echo  正在复制安装包到临时目录...
copy /y "%SETUP%" "%WORK%\OpenLeaner-Setup.exe" >nul
if errorlevel 1 (
  echo.
  echo  复制失败：%SETUP%
  echo  请把安装包复制到「下载」文件夹后直接双击安装。
  echo.
  pause
  exit /b 1
)

:run
echo  启动安装程序...
rem 附带的参数（例如 /VERYSILENT /DIR=...）原样传给安装包，方便批量部署。
start "" /wait "%WORK%\OpenLeaner-Setup.exe" %*
set "RC=%ERRORLEVEL%"
echo.
if "%RC%"=="0" (
  echo  安装程序已结束。
) else (
  echo  安装程序退出码：%RC%
)
del /q "%WORK%\OpenLeaner-Setup.exe" >nul 2>&1
echo.
pause
exit /b %RC%
