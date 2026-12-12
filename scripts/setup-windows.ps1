# DFS Camera Monitoring: one-step setup for a Windows 10/11 PC on the same network as the DVR/NVR.
# Installs Node.js, Git, GitHub CLI and Cloudflare Tunnel, downloads or updates the app and go2rtc, starts the app and the
# tunnel now and at every logon, and stops the PC from sleeping. Safe to run again: it updates and restarts.
#
# Run from the folder you saved it in:
#   powershell -ExecutionPolicy Bypass -File .\dfs-setup.ps1
param(
  [string]$Dir = 'C:\dfs-camera-monitoring',
  [string]$Repo = 'mobil3801/dfs-camera-monitoring',
  [int]$Port = 8080
)
$ErrorActionPreference = 'Continue' # native tools (git, winget) write progress to stderr; failures are checked explicitly
function Step($m) { Write-Host "`n==> $m" -ForegroundColor Cyan }
function Have($c) { [bool](Get-Command $c -ErrorAction SilentlyContinue) }
function Update-PathVar { $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User') + ';C:\Program Files (x86)\cloudflared' }
function Install-Tool($cmd, $id, $name) {
  if (Have $cmd) { Write-Host "$name is already installed."; return }
  Write-Host "Installing $name..."
  winget install --id $id -e --silent --accept-source-agreements --accept-package-agreements
  Update-PathVar
  if (-not (Have $cmd)) { throw "$name did not install. Install it by hand, then run this script again." }
}

if (-not (Have winget)) { throw 'winget is missing. Install "App Installer" from the Microsoft Store, then run this script again.' }
Update-PathVar

Step 'Installing tools'
Install-Tool node 'OpenJS.NodeJS.LTS' 'Node.js'
Install-Tool git 'Git.Git' 'Git'
Install-Tool gh 'GitHub.cli' 'GitHub CLI'
Install-Tool cloudflared 'Cloudflare.cloudflared' 'Cloudflare Tunnel'

Step 'Signing in to GitHub (the app repository is private)'
gh auth status 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) { gh auth login --hostname github.com --git-protocol https --web }
gh auth setup-git

Step "Downloading the app to $Dir"
# Stop a running copy first so its files can be updated.
Stop-ScheduledTask -TaskName 'DFS Camera Monitoring' -ErrorAction SilentlyContinue
Stop-ScheduledTask -TaskName 'DFS Camera Tunnel' -ErrorAction SilentlyContinue
Get-Process cloudflared -ErrorAction SilentlyContinue | Stop-Process -Force
if (Test-Path (Join-Path $Dir '.git')) { git -C $Dir pull --ff-only } else { gh repo clone $Repo $Dir }
if ($LASTEXITCODE -ne 0) { throw 'Could not download the app from GitHub.' }

Step 'Installing app packages'
Push-Location $Dir
npm install --no-fund --no-audit
$ffmpeg = node -p "require('ffmpeg-static')"
if (-not (Test-Path $ffmpeg)) { npm install-scripts approve ffmpeg-static; npm rebuild ffmpeg-static }
Pop-Location
New-Item -ItemType Directory -Force (Join-Path $Dir 'data') | Out-Null

Step 'Installing go2rtc (smooth live video)'
powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Dir 'scripts\get-go2rtc.ps1')
if ($LASTEXITCODE -ne 0) { Write-Host 'go2rtc could not be installed; live view will use JPEG frames.' -ForegroundColor Yellow }

Step 'Starting the app and the tunnel at every logon'
$node = (Get-Command node).Source
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$appAction = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c set PORT=$Port&& `"$node`" server\index.js >> data\app.log 2>&1" -WorkingDirectory $Dir
$tunnelAction = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Dir\scripts\run-tunnel.ps1`" -Port $Port" -WorkingDirectory $Dir
Register-ScheduledTask -TaskName 'DFS Camera Monitoring' -Action $appAction -Trigger $trigger -Settings $settings -Force | Out-Null
Register-ScheduledTask -TaskName 'DFS Camera Tunnel' -Action $tunnelAction -Trigger $trigger -Settings $settings -Force | Out-Null

Step 'Keeping the PC awake while plugged in'
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0

Step 'Starting'
Remove-Item (Join-Path $Dir 'data\tunnel-url.txt') -ErrorAction SilentlyContinue
Start-ScheduledTask -TaskName 'DFS Camera Monitoring'
Start-ScheduledTask -TaskName 'DFS Camera Tunnel'
$up = $false
for ($i = 0; $i -lt 30 -and -not $up; $i++) { Start-Sleep 1; try { Invoke-WebRequest "http://localhost:$Port/api/session" -UseBasicParsing -TimeoutSec 2 | Out-Null; $up = $true } catch { } }
if (-not $up) { Write-Host "The app did not answer yet. Check $Dir\data\app.log" -ForegroundColor Yellow }
$url = $null
for ($i = 0; $i -lt 45 -and -not $url; $i++) { Start-Sleep 1; $f = Join-Path $Dir 'data\tunnel-url.txt'; if (Test-Path $f) { $url = (Get-Content $f -Raw).Trim() } }

Write-Host "`nDone." -ForegroundColor Green
Write-Host "On this PC:     http://localhost:$Port"
if ($url) { Write-Host "From anywhere:  $url  (also saved on the Desktop as 'DFS camera link.txt'; it changes when the PC restarts)" }
else { Write-Host 'The tunnel address is not ready yet; it will appear on the Desktop as "DFS camera link.txt".' -ForegroundColor Yellow }
Write-Host "`nNext: open http://localhost:$Port, set a password in Settings > Security, add the OpenRouter key, then add the DVR/NVR."
Start-Process "http://localhost:$Port"
