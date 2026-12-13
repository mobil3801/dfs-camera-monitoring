# Window capture for 'window' camera sources (server/wincap.js). Captures the client area of the window with this
# exact title through PrintWindow, so the window may be covered by other windows (not minimized), and writes each
# frame to stdout as a 4-byte little-endian length and a JPEG.
#   stdin, first line: { "title": "...", "fps": 6 }; later lines: "fps <n>" changes the rate.
#   stderr: one line per state change: "ok", "missing" (no window with that title) or "minimized".
param()
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;

public static class DfsWindowCapture {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindow(string cls, string title);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
  const uint PW_CLIENTONLY = 1, PW_RENDERFULLCONTENT = 2; // full content: also video drawn with DirectX

  static volatile int fps = 6;

  public static void Run(string title, int startFps, int quality) {
    SetProcessDPIAware(); // window sizes in real pixels on a scaled display
    fps = Math.Max(1, Math.Min(15, startFps));
    var reader = new Thread(() => {
      string line;
      while ((line = Console.In.ReadLine()) != null) {
        int n; if (line.StartsWith("fps ") && int.TryParse(line.Substring(4), out n)) fps = Math.Max(1, Math.Min(15, n));
      }
      Environment.Exit(0); // the server closed stdin: stop
    });
    reader.IsBackground = true; reader.Start();

    var codec = ImageCodecInfo.GetImageEncoders().First(c => c.MimeType == "image/jpeg");
    var prm = new EncoderParameters(1); prm.Param[0] = new EncoderParameter(Encoder.Quality, (long)quality);
    var stdout = Console.OpenStandardOutput();
    var ms = new MemoryStream();
    IntPtr hwnd = IntPtr.Zero; Bitmap bmp = null; string state = "";
    Action<string> report = s => { if (s != state) { state = s; Console.Error.WriteLine(s); Console.Error.Flush(); } };

    while (true) {
      var started = DateTime.UtcNow;
      if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) hwnd = FindWindow(null, title);
      RECT r;
      if (hwnd == IntPtr.Zero) report("missing");
      else if (IsIconic(hwnd)) report("minimized");
      else if (GetClientRect(hwnd, out r) && r.Right > 0 && r.Bottom > 0) {
        if (bmp == null || bmp.Width != r.Right || bmp.Height != r.Bottom) {
          if (bmp != null) bmp.Dispose();
          bmp = new Bitmap(r.Right, r.Bottom, PixelFormat.Format24bppRgb);
        }
        bool ok;
        using (var g = Graphics.FromImage(bmp)) { var dc = g.GetHdc(); ok = PrintWindow(hwnd, dc, PW_CLIENTONLY | PW_RENDERFULLCONTENT); g.ReleaseHdc(dc); }
        if (ok) {
          ms.SetLength(0);
          bmp.Save(ms, codec, prm);
          stdout.Write(BitConverter.GetBytes((int)ms.Length), 0, 4);
          stdout.Write(ms.GetBuffer(), 0, (int)ms.Length);
          stdout.Flush();
          report("ok");
        } else hwnd = IntPtr.Zero;
      }
      var wait = (state == "ok" ? 1000 / fps : 1000) - (int)(DateTime.UtcNow - started).TotalMilliseconds;
      if (wait > 0) Thread.Sleep(wait);
    }
  }
}
'@
$req = [Console]::In.ReadLine() | ConvertFrom-Json
[DfsWindowCapture]::Run([string]$req.title, [int]$req.fps, 90)
