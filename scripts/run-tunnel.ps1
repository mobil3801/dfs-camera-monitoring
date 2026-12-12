# Runs a Cloudflare quick tunnel to the app and records its public address in data\tunnel-url.txt (shown in
# Settings > Install on a store PC) and on the Desktop. Started at logon by the "DFS Camera Tunnel" task.
param([int]$Port = 8080)
$root = Split-Path $PSScriptRoot -Parent
$exe = (Get-Command cloudflared -ErrorAction SilentlyContinue).Source
if (-not $exe) { $exe = 'C:\Program Files (x86)\cloudflared\cloudflared.exe' }
$data = Join-Path $root 'data'
New-Item -ItemType Directory -Force $data | Out-Null
$log = Join-Path $data 'tunnel.log'
Remove-Item $log -ErrorAction SilentlyContinue
$p = Start-Process $exe -ArgumentList "tunnel --no-autoupdate --url http://localhost:$Port --logfile `"$log`"" -WindowStyle Hidden -PassThru
$url = $null
for ($i = 0; $i -lt 90 -and -not $url -and -not $p.HasExited; $i++) {
  Start-Sleep 1
  if (Test-Path $log) { $url = (Select-String -Path $log -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' | Select-Object -First 1).Matches.Value }
}
if ($url) {
  Set-Content (Join-Path $data 'tunnel-url.txt') $url
  Set-Content (Join-Path ([Environment]::GetFolderPath('Desktop')) 'DFS camera link.txt') "Open your cameras from anywhere (changes when this PC restarts):`r`n$url"
}
$p.WaitForExit()
exit $p.ExitCode # a non-zero exit lets the scheduled task restart the tunnel
