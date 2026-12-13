# Window helper for vendor viewer apps (server/viewer.js). Reads one JSON request on stdin, writes JSON on stdout.
#   { action: 'state',  process: 'TIGERSECU CMS*' }  -> [{ pid, path, title, hwnd, minimized, full }] (windows only;
#        full: the window is at least as big as its screen)
#   { action: 'show',   hwnd }                       -> restore a minimized window without taking the focus
#   { action: 'close',  pid, process }               -> stop the viewer process (it showed no picture; the app restarts it)
#   { action: 'fill',   hwnd }                     -> grow the window to its screen (top left corner on the screen's,
#        as big as Windows lets it get: a little over the screen) without taking the focus or changing its z-order
#   { action: 'login',  hwnd, host, port, user, password, alias, dryRun }
#        fills the viewer's login screen and presses Connect (dryRun: fills all but the password, no Connect).
#        The password arrives on stdin only, never on a command line.
#   { action: 'signature', path, signer }            -> { ok, status, subject }
$ErrorActionPreference = 'Stop'
$req = [Console]::In.ReadToEnd() | ConvertFrom-Json

Add-Type -Namespace DfsViewer -Name Win -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h);
[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int cmd);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern System.IntPtr SendMessage(System.IntPtr h, int msg, System.IntPtr w, string l);
[DllImport("user32.dll")] public static extern bool PostMessage(System.IntPtr h, int msg, System.IntPtr w, System.IntPtr l);
[DllImport("user32.dll")] public static extern bool GetWindowRect(System.IntPtr h, out RECT r);
[DllImport("user32.dll")] public static extern bool SetWindowPos(System.IntPtr h, System.IntPtr after, int x, int y, int cx, int cy, uint flags);
public struct RECT { public int Left, Top, Right, Bottom; }
'@
Add-Type -AssemblyName System.Windows.Forms

# Does the window cover at least its whole screen's size?
function Test-Full([IntPtr]$h) {
  $r = New-Object DfsViewer.Win+RECT
  [void][DfsViewer.Win]::GetWindowRect($h, [ref]$r)
  $s = [System.Windows.Forms.Screen]::FromHandle($h).Bounds
  ($r.Right - $r.Left) -ge $s.Width -and ($r.Bottom - $r.Top) -ge $s.Height
}

function Out-Json($o) { [Console]::Out.Write((ConvertTo-Json -InputObject $o -Depth 4 -Compress)) }

switch ($req.action) {
  'state' {
    $list = @(Get-Process -Name $req.process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object {
      [pscustomobject]@{ pid = $_.Id; path = $_.Path; title = $_.MainWindowTitle; hwnd = [int64]$_.MainWindowHandle; minimized = [DfsViewer.Win]::IsIconic($_.MainWindowHandle); full = (Test-Full $_.MainWindowHandle) }
    })
    Out-Json $list
  }
  'show' {
    # 4 = SW_SHOWNOACTIVATE: restored in place, the window the user is working in keeps the focus.
    [void][DfsViewer.Win]::ShowWindow([IntPtr][int64]$req.hwnd, 4)
    Out-Json @{ ok = $true }
  }
  'close' {
    # Only a process of the viewer itself (its name matches the viewer's pattern) is ever stopped.
    Get-Process -Id $req.pid -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like $req.process } | Stop-Process -Force
    Out-Json @{ ok = $true }
  }
  'fill' {
    # 0x0014 = SWP_NOZORDER | SWP_NOACTIVATE. Asking for twice the screen gets the largest size the window allows.
    $h = [IntPtr][int64]$req.hwnd; $s = [System.Windows.Forms.Screen]::FromHandle($h).Bounds
    [void][DfsViewer.Win]::SetWindowPos($h, [IntPtr]::Zero, $s.X, $s.Y, $s.Width * 2, $s.Height * 2, 0x0014)
    Out-Json @{ ok = $true; full = (Test-Full $h) }
  }
  'login' {
    # The viewer's controls are classic Win32 ones (UI Automation shows them only as panes): the five Edit boxes top
    # to bottom are host (inside the combo box), port, user, password, alias. Text goes in by WM_SETTEXT, Connect
    # is pressed by BM_CLICK.
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $A = [System.Windows.Automation.AutomationElement]
    $root = $A::FromHandle([IntPtr][int64]$req.hwnd)
    $all = @($root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition))
    $edits = @($all | Where-Object { $_.Current.ClassName -eq 'Edit' } | Sort-Object { $_.Current.BoundingRectangle.Y })
    if ($edits.Count -ne 5) { throw "Unexpected login screen ($($edits.Count) text fields, expected 5)" }
    $set = { param($el, $v) [void][DfsViewer.Win]::SendMessage([IntPtr]$el.Current.NativeWindowHandle, 0x000C, [IntPtr]::Zero, [string]$v) }
    & $set $edits[0] $req.host
    & $set $edits[1] $req.port
    & $set $edits[2] $req.user
    & $set $edits[4] $req.alias
    if (-not $req.dryRun) {
      & $set $edits[3] $req.password
      $connect = @($all | Where-Object { $_.Current.ClassName -eq 'Button' -and $_.Current.Name -eq 'Connect' })[0]
      if (-not $connect) { throw 'Connect button not found' }
      [void][DfsViewer.Win]::PostMessage([IntPtr]$connect.Current.NativeWindowHandle, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
    }
    Out-Json @{ ok = $true }
  }
  'signature' {
    $s = Get-AuthenticodeSignature -FilePath $req.path
    $subject = if ($s.SignerCertificate) { $s.SignerCertificate.Subject } else { '' }
    Out-Json @{ ok = ($s.Status -eq 'Valid' -and $subject -like "*$($req.signer)*"); status = "$($s.Status)"; subject = $subject }
  }
  default { throw "Unknown action $($req.action)" }
}
