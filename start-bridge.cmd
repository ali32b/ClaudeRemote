@echo off
rem Starts the ClaudeRemote bridge. Double-click to run; a second copy of this
rem window refuses to start (one instance only). Extra arguments are passed on:
rem   start-bridge.cmd --lan --tunnel --warp --ntfy --duckdns myname
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-bridge.ps1" %*
