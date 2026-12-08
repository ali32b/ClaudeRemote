# Starts the ClaudeRemote bridge, with exactly one instance at a time.
#
# Double-click start-bridge.cmd (or run this file) to bring the bridge up.
# Arguments are passed straight to the bridge, e.g.:
#   .\start-bridge.ps1 --lan --tunnel --warp --ntfy --duckdns myname
# With no arguments, saved options in bridge\run.args are used if that file
# exists (machine-specific, git-ignored); otherwise --lan --tunnel --warp.

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

# A named mutex is the duplicate guard: the second copy sees it already taken
# and leaves. It is released automatically when this process (and the bridge
# it started) ends, so a crash never leaves a stale lock behind.
$createdNew = $false
$mutex = [System.Threading.Mutex]::new($true, 'ClaudeRemoteBridge', [ref]$createdNew)
if (-not $createdNew) {
    Write-Host 'The ClaudeRemote bridge is already running - only one instance is allowed.' -ForegroundColor Yellow
    $mutex.Dispose()
    exit 1
}

$code = 1
try {
    $bridgeArgs = @($args)
    if ($bridgeArgs.Count -eq 0) {
        $saved = Join-Path $root 'bridge\run.args'
        if (Test-Path $saved) {
            $bridgeArgs = @(
                (Get-Content $saved -Raw).Trim() -split '\s+' | Where-Object { $_ }
            )
        } else {
            $bridgeArgs = @('--lan', '--tunnel', '--warp')
        }
    }
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        Write-Host 'Node.js was not found on PATH. Install it from nodejs.org first.' -ForegroundColor Red
        exit 2
    }
    Set-Location $root
    Write-Host ("Starting: node bridge/bin/claude-remote-bridge.mjs " + ($bridgeArgs -join ' ')) -ForegroundColor DarkGray
    & node 'bridge/bin/claude-remote-bridge.mjs' @bridgeArgs
    $code = $LASTEXITCODE
} finally {
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}

if ($code -ne 0) {
    Write-Host "The bridge stopped with exit code $code." -ForegroundColor Red
    if (-not [Console]::IsInputRedirected) {
        Read-Host 'Press Enter to close' | Out-Null
    }
}
exit $code
