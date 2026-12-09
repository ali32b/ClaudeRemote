@echo off
rem Build the ClaudeRemote Windows tray with the .NET Framework compiler.
rem No SDK needed: csc ships with Windows. Output:
rem   %LOCALAPPDATA%\ClaudeRemote\ClaudeRemoteTray.exe
rem If the tray is running, quit it first (tray menu - Exit): csc cannot
rem overwrite a locked exe.
setlocal
cd /d "%~dp0"

set CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe
if not exist "%CSC%" set CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe
if not exist "%CSC%" (
  echo Could not find csc.exe. Install .NET Framework 4.x.
  exit /b 1
)

set OUTDIR=%LOCALAPPDATA%\ClaudeRemote
if not exist "%OUTDIR%" mkdir "%OUTDIR%"

"%CSC%" /nologo /target:winexe /out:"%OUTDIR%\ClaudeRemoteTray.exe" ^
  /r:System.Windows.Forms.dll /r:System.Drawing.dll /win32icon:icon.ico ^
  ClaudeRemoteTray.cs MainWindow.cs
if errorlevel 1 exit /b 1
echo Built %OUTDIR%\ClaudeRemoteTray.exe
