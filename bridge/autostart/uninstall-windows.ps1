# Removes the per-user sign-in task installed by install-windows.ps1.
# A bridge that is running now is left untouched; only the task and the
# generated launcher are removed.

$ErrorActionPreference = 'Stop'

$taskName = 'ClaudeRemoteBridge'
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    Write-Host "Removed the '$taskName' sign-in task." -ForegroundColor Green
} else {
    Write-Host "No '$taskName' sign-in task was installed."
}

$bridgeCmd = Join-Path (Join-Path $env:LOCALAPPDATA 'ClaudeRemote') 'autostart.cmd'
if (Test-Path $bridgeCmd) {
    Remove-Item $bridgeCmd -Force
}
Write-Host 'Done. A bridge that is running now keeps running.'
