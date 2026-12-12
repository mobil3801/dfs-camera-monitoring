# Runs the Cloudflare tunnel to the app and records its public address in data\tunnel-url.txt (shown in
# Settings > Install on a store PC) and on the Desktop. Started at logon by the "DFS Camera Tunnel" task.
# Named tunnel (permanent address): when data\tunnel.json holds a token and hostname (saved from that Settings page,
# server/tunnel.js), it runs that tunnel. If it stops before connecting (wrong or deleted token), the reason goes
# to data\tunnel-error.txt and a quick tunnel runs instead, so remote access is not lost.
# Quick tunnel (default): a free https://….trycloudflare.com address that changes on every start.
# It loops: the app stops cloudflared (PID in data\cloudflared.pid) after a change, and the next round reads the new setup.
# Its own PID is in data\tunnel-runner.pid.
param([int]$Port = 8080)
$root = Split-Path $PSScriptRoot -Parent
$exe = (Get-Command cloudflared -ErrorAction SilentlyContinue).Source
if (-not $exe) { $exe = 'C:\Program Files (x86)\cloudflared\cloudflared.exe' }
$data = Join-Path $root 'data'
New-Item -ItemType Directory -Force $data | Out-Null
$log = Join-Path $data 'tunnel.log'
$urlFile = Join-Path $data 'tunnel-url.txt'
$errFile = Join-Path $data 'tunnel-error.txt'
$pidFile = Join-Path $data 'cloudflared.pid'
Set-Content (Join-Path $data 'tunnel-runner.pid') $PID # lets the app tell this loop runs, even between two cloudflared runs

function Start-Cloudflared($runArgs) {
  Remove-Item $log -ErrorAction SilentlyContinue
  $p = Start-Process $exe -ArgumentList "tunnel --no-autoupdate --logfile `"$log`" $runArgs" -WindowStyle Hidden -PassThru
  Set-Content $pidFile $p.Id
  $p
}
function Find-InLog($pattern) { if (Test-Path $log) { (Select-String -Path $log -Pattern $pattern | Select-Object -First 1).Matches.Value } }
function Save-Url($url, $note) {
  Set-Content $urlFile $url
  Set-Content (Join-Path ([Environment]::GetFolderPath('Desktop')) 'DFS camera link.txt') "Open your cameras from anywhere ($note):`r`n$url"
}

while ($true) {
  Remove-Item $urlFile -ErrorAction SilentlyContinue
  $cfg = $null
  try { $cfg = Get-Content (Join-Path $data 'tunnel.json') -Raw -ErrorAction Stop | ConvertFrom-Json } catch { }
  $p = $null
  if ($cfg.token -and $cfg.hostname) {
    # The token goes in the environment, not the command line, so other programs cannot read it from the process list.
    $env:TUNNEL_TOKEN = $cfg.token
    $p = Start-Cloudflared 'run'
    $env:TUNNEL_TOKEN = $null
    $ok = $false
    while (-not $ok -and -not $p.HasExited) { Start-Sleep 1; $ok = [bool](Find-InLog 'Registered tunnel connection') }
    if ($ok) {
      Remove-Item $errFile -ErrorAction SilentlyContinue
      Save-Url "https://$($cfg.hostname)" 'permanent address'
    } else {
      # The log is JSON lines: keep the distinct error texts, e.g. "Failed to get tunnel".
      $errors = @(if (Test-Path $log) { Get-Content $log | ForEach-Object { try { $_ | ConvertFrom-Json } catch { } } | Where-Object { $_.level -in 'error', 'fatal' } | ForEach-Object { if ($_.error) { $_.error } else { $_.message } } } ) | Select-Object -Unique
      $reason = if ($errors) { $errors -join '; ' } else { "cloudflared exited with code $($p.ExitCode)" }
      Set-Content $errFile "$(Get-Date -Format s) The permanent address did not connect, so a temporary address is used. cloudflared said: $reason"
      $p = $null
    }
  }
  if (-not $p) {
    $p = Start-Cloudflared "--url http://localhost:$Port"
    $url = $null
    for ($i = 0; $i -lt 90 -and -not $url -and -not $p.HasExited; $i++) { Start-Sleep 1; $url = Find-InLog 'https://[a-z0-9-]+\.trycloudflare\.com' }
    if ($url) { Save-Url $url 'changes when this PC restarts' }
  }
  $p.WaitForExit()
  Start-Sleep 3 # stopped by the app after a change, or crashed: start again with the current setup
}
