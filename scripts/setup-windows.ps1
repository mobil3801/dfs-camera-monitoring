# DFS Camera Monitoring: one-click setup for a Windows 10/11 PC on the same network as the DVR/NVR.
# Not run directly: the server (server/installer.js) wraps this script and a zip of the app into
# DFS-Camera-Setup.cmd (Settings > Install on a store PC). Double-clicking that file, or the one-line command
# (scripts/install.ps1), runs this script, which
# installs Node.js and Cloudflare Tunnel, unpacks the app, installs go2rtc, starts the app and the tunnel now
# and at every logon, registers automatic updates (scripts/update.js), and stops the PC from sleeping. Running a newer installer updates the app and keeps data\.
param(
  [Parameter(Mandatory = $true)][string]$Installer,
  [string]$Dir = 'C:\dfs-camera-monitoring',
  [int]$Port = 8080
)
$ErrorActionPreference = 'Continue' # native tools (winget, npm) write progress to stderr; failures are checked explicitly
$Log = Join-Path $env:TEMP 'dfs-setup.log'
Start-Transcript -Path $Log -Force | Out-Null
$script:step = 0
$Steps = 7
function Step($m) {
  $script:step++
  Write-Host "`n[$script:step/$Steps] $m" -ForegroundColor Cyan
  Write-Progress -Activity 'DFS Camera Monitoring setup' -Status "Step $script:step of ${Steps}: $m" -PercentComplete (($script:step - 1) * 100 / $Steps)
}
function Have($c) { [bool](Get-Command $c -ErrorAction SilentlyContinue) }
function Stop-Setup($m) {
  Write-Progress -Activity 'DFS Camera Monitoring setup' -Completed
  Write-Host "`nSetup stopped: $m" -ForegroundColor Red
  Write-Host "Full log: $Log" -ForegroundColor Yellow
  Stop-Transcript | Out-Null
  Read-Host 'Press Enter to close'
  exit 1
}
# Any error that would end the script still gets the plain message, the log and a non-zero exit code.
trap { Stop-Setup "unexpected error: $($_.Exception.Message)" }
function Update-PathVar { $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User') + ';C:\Program Files (x86)\cloudflared' }
function Install-Tool($cmd, $id, $name) {
  if (Have $cmd) { Write-Host "$name is already installed."; return }
  Write-Host "Installing $name..."
  winget install --id $id -e --silent --accept-source-agreements --accept-package-agreements
  Update-PathVar
  if (-not (Have $cmd)) { Stop-Setup "$name did not install. Install it by hand, then run the installer again." }
}

if (-not (Have winget)) { Stop-Setup 'winget is missing. Install "App Installer" from the Microsoft Store, then run the installer again.' }
Update-PathVar

Step 'Installing tools'
Install-Tool node 'OpenJS.NodeJS.LTS' 'Node.js'
Install-Tool cloudflared 'Cloudflare.cloudflared' 'Cloudflare Tunnel'

Step "Unpacking the app to $Dir"
# Stop a running copy first so its files can be replaced.
Stop-ScheduledTask -TaskName 'DFS Camera Monitoring' -ErrorAction SilentlyContinue
Stop-ScheduledTask -TaskName 'DFS Camera Tunnel' -ErrorAction SilentlyContinue
Stop-ScheduledTask -TaskName 'DFS Camera Update' -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*server\index.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Get-Process cloudflared, go2rtc -ErrorAction SilentlyContinue | Stop-Process -Force
# The app is a base64 zip in a comment block at the end of the installer file.
$text = [IO.File]::ReadAllText($Installer)
$m = [regex]::Match($text, '<#APP-ZIP\s+([A-Za-z0-9+/=\s]+?)\s*#>')
if (-not $m.Success) { Stop-Setup 'The installer is incomplete. Download it again from Settings > Install on a store PC.' }
$zip = Join-Path $env:TEMP 'dfs-camera-app.zip'
[IO.File]::WriteAllBytes($zip, [Convert]::FromBase64String(($m.Groups[1].Value -replace '\s', '')))
New-Item -ItemType Directory -Force $Dir | Out-Null
# .NET extraction (overwrites, for updates): Expand-Archive fails when PowerShell 7's Archive module is loaded.
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::OpenRead($zip)
try {
  foreach ($e in $archive.Entries) {
    $dest = Join-Path $Dir $e.FullName
    New-Item -ItemType Directory -Force (Split-Path $dest -Parent) | Out-Null
    if ($e.Name) { [IO.Compression.ZipFileExtensions]::ExtractToFile($e, $dest, $true) }
  }
} finally { $archive.Dispose() }
Remove-Item $zip -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force (Join-Path $Dir 'data') | Out-Null

Step 'Installing app packages'
Push-Location $Dir
npm install --no-fund --no-audit
$npmOk = $LASTEXITCODE -eq 0
$ffmpeg = node -p "require('ffmpeg-static')"
if (-not (Test-Path $ffmpeg)) { npm install-scripts approve ffmpeg-static; npm rebuild ffmpeg-static }
Pop-Location
if (-not $npmOk -or -not (Test-Path (Join-Path $Dir 'node_modules\express'))) { Stop-Setup 'App packages did not install. Check the internet connection, then run the installer again.' }

Step 'Installing go2rtc (smooth live video)'
powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Dir 'scripts\get-go2rtc.ps1')
if ($LASTEXITCODE -ne 0) { Write-Host 'go2rtc could not be installed; live view will use JPEG frames.' -ForegroundColor Yellow }

Step 'Starting the app and the tunnel at every logon, updates every night'
$node = (Get-Command node).Source
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$appAction = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c set PORT=$Port&& `"$node`" server\index.js >> data\app.log 2>&1" -WorkingDirectory $Dir
$tunnelAction = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Dir\scripts\run-tunnel.ps1`" -Port $Port" -WorkingDirectory $Dir
Register-ScheduledTask -TaskName 'DFS Camera Monitoring' -Action $appAction -Trigger $trigger -Settings $settings -Force | Out-Null
Register-ScheduledTask -TaskName 'DFS Camera Tunnel' -Action $tunnelAction -Trigger $trigger -Settings $settings -Force | Out-Null
# Automatic updates from GitHub Releases (server/updater.js): at 03:00, 10 minutes after logon (a PC that was off at
# 03:00 catches up), and when Settings > Updates asks. Administrator rights: it stops and starts the app's task.
$updateAction = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c set PORT=$Port&& `"$node`" scripts\update.js >> data\update.log 2>&1" -WorkingDirectory $Dir
$logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$logonTrigger.Delay = 'PT10M'
$updateTriggers = @((New-ScheduledTaskTrigger -Daily -At 3am), $logonTrigger)
$updateSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 1)
$updatePrincipal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest
Register-ScheduledTask -TaskName 'DFS Camera Update' -Action $updateAction -Trigger $updateTriggers -Settings $updateSettings -Principal $updatePrincipal -Force | Out-Null

Step 'Keeping the PC awake while plugged in'
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0

Step 'Starting'
Remove-Item (Join-Path $Dir 'data\tunnel-url.txt') -ErrorAction SilentlyContinue
Start-ScheduledTask -TaskName 'DFS Camera Monitoring'
Start-ScheduledTask -TaskName 'DFS Camera Tunnel'
$up = $false
for ($i = 0; $i -lt 40 -and -not $up; $i++) { Start-Sleep 1; try { Invoke-WebRequest "http://localhost:$Port/api/session" -UseBasicParsing -TimeoutSec 2 | Out-Null; $up = $true } catch { } }
if (-not $up) { Write-Host "The app did not answer yet. Check $Dir\data\app.log" -ForegroundColor Yellow }
$url = $null
for ($i = 0; $i -lt 60 -and -not $url; $i++) { Start-Sleep 1; $f = Join-Path $Dir 'data\tunnel-url.txt'; if (Test-Path $f) { $url = (Get-Content $f -Raw).Trim() } }

$desktop = [Environment]::GetFolderPath('Desktop')
Set-Content (Join-Path $desktop 'DFS Camera Monitoring.url') "[InternetShortcut]`r`nURL=http://localhost:$Port/"

Write-Progress -Activity 'DFS Camera Monitoring setup' -Completed
Write-Host "`nDone." -ForegroundColor Green
Write-Host "On this PC:     http://localhost:$Port  (shortcut 'DFS Camera Monitoring' on the Desktop)"
if ($url -like '*.trycloudflare.com') { Write-Host "From anywhere:  $url  (also saved on the Desktop as 'DFS camera link.txt'; it changes when the PC restarts. For a permanent address: Settings > Install on a store PC > Remote address)" }
elseif ($url) { Write-Host "From anywhere:  $url  (permanent address)" }
else { Write-Host 'The tunnel address is not ready yet; it will appear on the Desktop as "DFS camera link.txt".' -ForegroundColor Yellow }
Write-Host "`nNext: set a password in Settings > Security, add the OpenRouter key, then add the DVR/NVR by its local IP."
Start-Process "http://localhost:$Port"
Stop-Transcript | Out-Null
Read-Host 'Press Enter to close this window'
