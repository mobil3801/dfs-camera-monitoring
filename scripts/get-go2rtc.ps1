# Downloads go2rtc (https://github.com/AlexxIT/go2rtc, MIT) into bin\go2rtc.exe for smooth live video.
# The app finds it there on its next start (server/relay.js). Run again to update.
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$root = Split-Path $PSScriptRoot -Parent
$bin = Join-Path $root 'bin'
New-Item -ItemType Directory -Force $bin | Out-Null
$file = if (-not [Environment]::Is64BitOperatingSystem) { 'go2rtc_win32.zip' } elseif ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'go2rtc_win_arm64.zip' } else { 'go2rtc_win64.zip' }
$release = Invoke-RestMethod 'https://api.github.com/repos/AlexxIT/go2rtc/releases/latest' -Headers @{ 'User-Agent' = 'dfs-camera-monitoring' }
$asset = $release.assets | Where-Object { $_.name -eq $file } | Select-Object -First 1
if (-not $asset) { throw "No $file in go2rtc release $($release.tag_name)." }
$zip = Join-Path $env:TEMP $asset.name
Invoke-WebRequest $asset.browser_download_url -OutFile $zip -UseBasicParsing
$tmp = Join-Path $env:TEMP 'go2rtc-extract'
Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
# .NET extractor, not Expand-Archive: Windows PowerShell started from PowerShell 7 can load 7's Archive module and fail.
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::ExtractToDirectory($zip, $tmp)
$exe = Get-ChildItem $tmp -Recurse -Filter 'go2rtc*.exe' | Select-Object -First 1
if (-not $exe) { throw 'No go2rtc program in the download.' }
Get-Process go2rtc -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq (Join-Path $bin 'go2rtc.exe') } | Stop-Process -Force
Copy-Item $exe.FullName (Join-Path $bin 'go2rtc.exe') -Force
Remove-Item $zip, $tmp -Recurse -Force -ErrorAction SilentlyContinue
Write-Host "go2rtc $($release.tag_name) installed in $bin. Restart the app to use it."
