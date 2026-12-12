# DFS Camera Monitoring: one-line install for a Windows 10/11 store PC.
# Not run from this folder: the app serves it at /api/setup/install.ps1 (server/installer.js) with its address,
# a 30-minute download token and the installer's SHA-256 filled in. Settings > Install on a store PC shows the command:
#   irm '<app address>/api/setup/install.ps1?t=<token>' | iex
# It downloads DFS-Camera-Setup.cmd, checks it, and runs it as administrator (one Windows prompt); that window
# (scripts/setup-windows.ps1) installs everything, starts the app and opens it at http://localhost:8080.
# Everything runs inside this block and nothing calls exit, so a failure never closes the PowerShell window.
& {
  $ErrorActionPreference = 'Stop'
  $Origin = '__ORIGIN__'
  $Token = '__TOKEN__'
  $Sha256 = '__SHA256__'
  $file = Join-Path $env:TEMP 'DFS-Camera-Setup.cmd'
  function Say($text, $color = 'Cyan') { Write-Host $text -ForegroundColor $color }
  function Fail($text) { Say "`nInstall stopped: $text" 'Red'; Say 'Fix that, then run the same command again (copy a new one if 30 minutes have passed).' 'Yellow' }

  Say "`nDFS Camera Monitoring - one-line install from $Origin"
  if ($env:OS -ne 'Windows_NT') { return Fail 'this installer is for Windows 10/11.' }
  if ([Environment]::OSVersion.Version.Major -lt 10) { return Fail 'Windows 10 or 11 is required.' }

  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    Say '[1/3] Downloading the installer...'
    $ProgressPreference = 'SilentlyContinue' # Windows PowerShell downloads far slower while drawing its progress bar
    Invoke-WebRequest "$Origin/api/setup/installer?t=$Token" -OutFile $file -UseBasicParsing -TimeoutSec 300
    $ProgressPreference = 'Continue'
    Say ('      {0:N1} MB downloaded' -f ((Get-Item $file).Length / 1MB)) 'Gray'
  } catch {
    $code = [int]$_.Exception.Response.StatusCode
    if ($code -eq 401) { return Fail 'the install command has expired. Copy a new one from Settings > Install on a store PC.' }
    return Fail "the download from $Origin failed ($($_.Exception.Message)). Check that the app is running and this PC is online."
  }

  Say '[2/3] Checking the download...'
  $got = (Get-FileHash $file -Algorithm SHA256).Hash
  if ($got -ne $Sha256) {
    Remove-Item $file -ErrorAction SilentlyContinue
    return Fail 'the download is damaged or incomplete (checksum mismatch), or the app was updated meanwhile.'
  }
  Say '      Checksum OK' 'Gray'

  Say '[3/3] Running setup. Answer Yes to the Windows administrator prompt; progress shows in the setup window.'
  try {
    $p = Start-Process cmd.exe -ArgumentList "/c `"$file`"" -Verb RunAs -Wait -PassThru
  } catch {
    if ($_.Exception.NativeErrorCode -eq 1223) { return Fail 'the administrator prompt was declined. Setup needs it to install Node.js and start the app at logon.' }
    return Fail "setup could not start ($($_.Exception.Message))."
  }
  if ($p.ExitCode -ne 0) { return Fail "setup reported a problem (code $($p.ExitCode)). The setup window said why; the full log is $env:TEMP\dfs-setup.log." }
  Remove-Item $file -ErrorAction SilentlyContinue
  Say "`nDone. DFS Camera Monitoring is running at http://localhost:8080 (opened in the browser)." 'Green'
}
