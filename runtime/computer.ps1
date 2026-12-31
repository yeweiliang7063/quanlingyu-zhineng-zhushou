# 全领域智能助手 · 电脑操控后端（由 runtime/computer.mjs 以 pwsh -STA -File 调用）
# 从 stdin 读 JSON 请求，向 stdout 写一行 JSON 结果；坐标均为屏幕物理像素。
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$src = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class TyWin {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION U; }
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);

  public class WinInfo {
    public long handle; public string title; public uint pid;
    public int x; public int y; public int width; public int height; public bool minimized;
  }

  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr hWnd);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int nWidth, int nHeight, bool bRepaint);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern short VkKeyScan(char ch);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();

  public static List<WinInfo> ListWindows() {
    var list = new List<WinInfo>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      int len = GetWindowTextLength(h);
      if (len <= 0) return true;
      var sb = new StringBuilder(len + 2);
      GetWindowText(h, sb, sb.Capacity);
      string title = sb.ToString();
      if (string.IsNullOrWhiteSpace(title)) return true;
      RECT r; GetWindowRect(h, out r);
      uint pid; GetWindowThreadProcessId(h, out pid);
      list.Add(new WinInfo { handle = h.ToInt64(), title = title, pid = pid, x = r.Left, y = r.Top, width = r.Right - r.Left, height = r.Bottom - r.Top, minimized = IsIconic(h) });
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static bool ForceForeground(IntPtr hWnd) {
    if (IsIconic(hWnd)) ShowWindow(hWnd, 9);
    IntPtr fg = GetForegroundWindow();
    uint tidCur = GetCurrentThreadId();
    uint pid;
    uint tidFg = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out pid) : 0;
    uint tidTgt = GetWindowThreadProcessId(hWnd, out pid);
    if (tidFg != 0) AttachThreadInput(tidCur, tidFg, true);
    if (tidTgt != 0) AttachThreadInput(tidCur, tidTgt, true);
    try {
      BringWindowToTop(hWnd);
      SetForegroundWindow(hWnd);
      SetFocus(hWnd);
      Thread.Sleep(60);
    } finally {
      if (tidTgt != 0) AttachThreadInput(tidCur, tidTgt, false);
      if (tidFg != 0) AttachThreadInput(tidCur, tidFg, false);
    }
    return GetForegroundWindow() == hWnd;
  }

  public static void Tap(byte vk, bool extended) {
    uint ext = extended ? 1u : 0u;
    keybd_event(vk, 0, ext, UIntPtr.Zero);
    Thread.Sleep(25);
    keybd_event(vk, 0, ext | 2u, UIntPtr.Zero);
  }

  static int Vk(string token) {
    string t = token.Trim();
    if (t.Length == 0) return 0;
    string u = t.ToUpperInvariant();
    switch (u) {
      case "CTRL": case "CONTROL": return 0x11;
      case "ALT": return 0x12;
      case "SHIFT": return 0x10;
      case "WIN": case "LWIN": case "WINDOWS": return 0x5B;
      case "ENTER": case "RETURN": return 0x0D;
      case "TAB": return 0x09;
      case "ESC": case "ESCAPE": return 0x1B;
      case "SPACE": return 0x20;
      case "BACKSPACE": case "BACK": return 0x08;
      case "DELETE": case "DEL": return 0x2E;
      case "INSERT": case "INS": return 0x2D;
      case "UP": return 0x26; case "DOWN": return 0x28; case "LEFT": return 0x25; case "RIGHT": return 0x27;
      case "HOME": return 0x24; case "END": return 0x23;
      case "PAGEUP": case "PGUP": return 0x21; case "PAGEDOWN": case "PGDN": return 0x22;
      case "CAPSLOCK": return 0x14; case "PRINTSCREEN": return 0x2C; case "PAUSE": return 0x13;
      case "APPS": return 0x5D;
    }
    if (u.Length >= 2 && u[0] == 'F') {
      int n;
      if (int.TryParse(u.Substring(1), out n) && n >= 1 && n <= 24) return 0x70 + n - 1;
    }
    if (t.Length == 1) {
      char c = char.ToUpperInvariant(t[0]);
      if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return (int)c;
      short v = VkKeyScan(c);
      if (v != -1) return v & 0xFF;
    }
    return 0;
  }

  static bool IsExtended(string token) {
    string u = token.Trim().ToUpperInvariant();
    return u == "UP" || u == "DOWN" || u == "LEFT" || u == "RIGHT" || u == "HOME" || u == "END" || u == "PAGEUP" || u == "PGUP" || u == "PAGEDOWN" || u == "PGDN" || u == "INSERT" || u == "INS" || u == "DELETE" || u == "DEL";
  }

  public static bool PressCombo(string combo) {
    string[] parts = combo.Split(new char[] { '+' }, StringSplitOptions.RemoveEmptyEntries);
    if (parts.Length == 0) return false;
    var mods = new List<int>();
    for (int i = 0; i < parts.Length - 1; i++) {
      int v = Vk(parts[i]);
      if (v == 0) return false;
      mods.Add(v);
    }
    string last = parts[parts.Length - 1];
    int key = Vk(last);
    if (key == 0) return false;
    for (int i = 0; i < mods.Count; i++) keybd_event((byte)mods[i], 0, 0, UIntPtr.Zero);
    if (mods.Count > 0) Thread.Sleep(30);
    Tap((byte)key, IsExtended(last));
    for (int i = mods.Count - 1; i >= 0; i--) keybd_event((byte)mods[i], 0, 2, UIntPtr.Zero);
    return true;
  }

  public static void TypeText(string s) {
    int size = Marshal.SizeOf(typeof(INPUT));
    foreach (char ch in s) {
      if (ch == '\r') continue;
      if (ch == '\n') { Tap(0x0D, false); Thread.Sleep(15); continue; }
      if (ch == '\t') { Tap(0x09, false); Thread.Sleep(15); continue; }
      INPUT[] a = new INPUT[2];
      a[0].type = 1; a[0].U.ki.wVk = 0; a[0].U.ki.wScan = ch; a[0].U.ki.dwFlags = 0x0004;
      a[1].type = 1; a[1].U.ki.wVk = 0; a[1].U.ki.wScan = ch; a[1].U.ki.dwFlags = 0x0004 | 0x0002;
      SendInput(2, a, size);
      Thread.Sleep(3);
    }
  }
}
'@

Add-Type -TypeDefinition $src
[TyWin]::SetProcessDPIAware() | Out-Null
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

function Out-Result($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 8))
  exit 0
}

$msIn = New-Object System.IO.MemoryStream
[Console]::OpenStandardInput().CopyTo($msIn)
$raw = [System.Text.Encoding]::UTF8.GetString($msIn.ToArray()).TrimStart([char]0xFEFF)
try { $req = $raw | ConvertFrom-Json } catch { Out-Result @{ ok = $false; error = '请求不是合法 JSON' } }
if ($null -eq $req) { Out-Result @{ ok = $false; error = '请求为空' } }

function Cursor-Text() {
  $p = New-Object TyWin+POINT
  [void][TyWin]::GetCursorPos([ref]$p)
  return @{ X = $p.X; Y = $p.Y }
}

try {
  $action = [string]$req.action
  switch ($action) {
    'screen_info' {
      $cp = Cursor-Text
      $mons = @()
      $i = 0
      foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
        $i++
        $b = $s.Bounds
        $w = $s.WorkingArea
        $mons += [ordered]@{ index = $i; primary = [bool]$s.Primary; x = $b.X; y = $b.Y; width = $b.Width; height = $b.Height; workX = $w.X; workY = $w.Y; workWidth = $w.Width; workHeight = $w.Height }
      }
      $lines = @()
      foreach ($m in $mons) {
        $tag = ''
        if ($m.primary) { $tag = '（主屏）' }
        $lines += "- 屏幕$($m.index)$tag：$($m.width)×$($m.height)，位置 ($($m.x), $($m.y))，工作区 $($m.workWidth)×$($m.workHeight)"
      }
      $lines += "- 鼠标当前位置：($($cp.X), $($cp.Y))"
      Out-Result @{ ok = $true; message = ($lines -join "`n"); monitors = $mons; cursor = $cp }
    }

    'screenshot' {
      $screens = [System.Windows.Forms.Screen]::AllScreens
      $target = $null
      if ($req.screen) {
        $idx = [int]$req.screen - 1
        if ($idx -ge 0 -and $idx -lt $screens.Count) { $target = $screens[$idx] }
      }
      if ($null -eq $target) { $target = [System.Windows.Forms.Screen]::PrimaryScreen }
      $b = $target.Bounds
      $rx = $b.X; $ry = $b.Y; $rw = $b.Width; $rh = $b.Height
      if ($null -ne $req.region) {
        $rx = [int]$req.region.x; $ry = [int]$req.region.y; $rw = [int]$req.region.width; $rh = [int]$req.region.height
      }
      if ($rw -le 0 -or $rh -le 0) { Out-Result @{ ok = $false; error = '截屏区域尺寸必须大于 0' } }
      $bmp = New-Object System.Drawing.Bitmap $rw, $rh
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($rx, $ry, 0, 0, $bmp.Size)
      $g.Dispose()
      $savedPath = ''
      if ($req.path) {
        $savedPath = [string]$req.path
        $dir = [System.IO.Path]::GetDirectoryName($savedPath)
        if ($dir -and -not (Test-Path -LiteralPath $dir)) { [void][System.IO.Directory]::CreateDirectory($dir) }
        $bmp.Save($savedPath, [System.Drawing.Imaging.ImageFormat]::Png)
      }
      $maxW = 1280
      $scale = [Math]::Min(1.0, $maxW / [double]$rw)
      $pw = [Math]::Max(1, [int]($rw * $scale)); $ph = [Math]::Max(1, [int]($rh * $scale))
      $small = New-Object System.Drawing.Bitmap $pw, $ph
      $g2 = [System.Drawing.Graphics]::FromImage($small)
      $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g2.DrawImage($bmp, 0, 0, $pw, $ph)
      $g2.Dispose()
      $ms = New-Object System.IO.MemoryStream
      $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
      $ep = New-Object System.Drawing.Imaging.EncoderParameters 1
      $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality, [long]70)
      $small.Save($ms, $codec, $ep)
      $b64 = [Convert]::ToBase64String($ms.ToArray())
      $ms.Dispose(); $small.Dispose(); $bmp.Dispose()
      $cp = Cursor-Text
      $msg = "已截屏：$rw×$rh，区域起点 ($rx, $ry)，鼠标位于 ($($cp.X), $($cp.Y))"
      if ($savedPath) { $msg += "；PNG 已保存：$savedPath" }
      $msg += '。坐标均为屏幕像素，可据此调用 computer 的 move / click / drag / scroll。'
      Out-Result @{ ok = $true; message = $msg; width = $rw; height = $rh; images = @("data:image/jpeg;base64,$b64") }
    }

    'move' {
      $x = [int]$req.x; $y = [int]$req.y
      if (-not [TyWin]::SetCursorPos($x, $y)) { Out-Result @{ ok = $false; error = "鼠标移动失败：($x, $y)" } }
      Start-Sleep -Milliseconds 40
      $cp = Cursor-Text
      Out-Result @{ ok = $true; message = "鼠标已移动到 ($($cp.X), $($cp.Y))" }
    }

    'click' {
      if ($null -ne $req.x -and $null -ne $req.y) {
        [void][TyWin]::SetCursorPos([int]$req.x, [int]$req.y)
        Start-Sleep -Milliseconds 60
      }
      $btn = 'left'
      if ($req.button) { $btn = ([string]$req.button).ToLower() }
      $down = 0x0002; $up = 0x0004
      switch ($btn) {
        'right' { $down = 0x0008; $up = 0x0010 }
        'middle' { $down = 0x0020; $up = 0x0040 }
        'left' { }
        default { Out-Result @{ ok = $false; error = "不支持的鼠标按键：$btn（可用 left / right / middle）" } }
      }
      $cnt = 1
      if ($req.count) { $cnt = [Math]::Max(1, [Math]::Min(3, [int]$req.count)) }
      for ($i = 0; $i -lt $cnt; $i++) {
        [TyWin]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
        Start-Sleep -Milliseconds 35
        [TyWin]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
        if ($i -lt $cnt - 1) { Start-Sleep -Milliseconds 90 }
      }
      $cp = Cursor-Text
      Out-Result @{ ok = $true; message = "已$($btn)键点击 ($($cp.X), $($cp.Y)) ×$cnt" }
    }

    'drag' {
      if ($null -eq $req.x -or $null -eq $req.y -or $null -eq $req.toX -or $null -eq $req.toY) {
        Out-Result @{ ok = $false; error = 'drag 需要起点 x,y 与终点 toX,toY（屏幕像素）' }
      }
      $x1 = [int]$req.x; $y1 = [int]$req.y; $x2 = [int]$req.toX; $y2 = [int]$req.toY
      $btn = 'left'; if ($req.button) { $btn = ([string]$req.button).ToLower() }
      $down = 0x0002; $up = 0x0004
      switch ($btn) {
        'right' { $down = 0x0008; $up = 0x0010 }
        'middle' { $down = 0x0020; $up = 0x0040 }
        'left' { }
        default { Out-Result @{ ok = $false; error = "不支持的鼠标按键：$btn" } }
      }
      $secs = 0.5; if ($req.seconds) { $secs = [Math]::Max(0.05, [Math]::Min(10.0, [double]$req.seconds)) }
      $steps = [Math]::Max(2, [int]($secs * 40))
      [void][TyWin]::SetCursorPos($x1, $y1)
      Start-Sleep -Milliseconds 80
      [TyWin]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 60
      for ($i = 1; $i -le $steps; $i++) {
        $nx = [int]($x1 + ($x2 - $x1) * $i / $steps)
        $ny = [int]($y1 + ($y2 - $y1) * $i / $steps)
        [void][TyWin]::SetCursorPos($nx, $ny)
        Start-Sleep -Milliseconds ([int](1000 * $secs / $steps))
      }
      Start-Sleep -Milliseconds 60
      [TyWin]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero)
      Out-Result @{ ok = $true; message = "已从 ($x1, $y1) 拖到 ($x2, $y2)$($btn)键，用时 $([Math]::Round($secs, 2)) 秒" }
    }

    'scroll' {
      if ($null -ne $req.x -and $null -ne $req.y) {
        [void][TyWin]::SetCursorPos([int]$req.x, [int]$req.y)
        Start-Sleep -Milliseconds 50
      }
      $delta = 0
      if ($null -ne $req.delta) { $delta = [int]$req.delta }
      if ($delta -eq 0) { Out-Result @{ ok = $false; error = 'scroll 需要非零 delta（正数向上、负数向下，单位：滚轮格数）' } }
      $dir = 1; if ($delta -lt 0) { $dir = -1 }
      $n = [Math]::Min(30, [Math]::Abs($delta))
      for ($i = 0; $i -lt $n; $i++) {
        [TyWin]::mouse_event(0x0800, 0, 0, 120 * $dir, [UIntPtr]::Zero)
        Start-Sleep -Milliseconds 40
      }
      $cp = Cursor-Text
      Out-Result @{ ok = $true; message = "已在 ($($cp.X), $($cp.Y)) 滚动 $delta 格（$($dir * $n) 次滚轮）" }
    }

    'type' {
      $text = [string]$req.text
      if (-not $text) { Out-Result @{ ok = $false; error = 'type 需要非空 text' } }
      [TyWin]::TypeText($text)
      Start-Sleep -Milliseconds 60
      Out-Result @{ ok = $true; message = "已输入 $($text.Length) 个字符（含中文与换行）" }
    }

    'key' {
      $keys = [string]$req.keys
      if (-not $keys) { Out-Result @{ ok = $false; error = 'key 需要 keys，如 Enter、Ctrl+A、Alt+Tab 或空格分隔的多个组合' } }
      $combos = $keys.Trim() -split '\s+'
      foreach ($c in $combos) {
        $ok = [TyWin]::PressCombo($c)
        if (-not $ok) { Out-Result @{ ok = $false; error = "无法识别的按键：$c" } }
        Start-Sleep -Milliseconds 70
      }
      Out-Result @{ ok = $true; message = "已按键：$keys" }
    }

    'clipboard_get' {
      $t = ''
      try { $t = [string](Get-Clipboard -Raw -ErrorAction Stop) } catch { $t = '' }
      Out-Result @{ ok = $true; text = $t; message = "已读取剪贴板（$($t.Length) 字符）" }
    }

    'clipboard_set' {
      $t = [string]$req.text
      Set-Clipboard -Value $t
      Out-Result @{ ok = $true; message = "已写入剪贴板（$($t.Length) 字符）" }
    }

    'windows' {
      $wins = [TyWin]::ListWindows()
      $lines = @()
      $limit = [Math]::Min(30, $wins.Count)
      for ($i = 0; $i -lt $limit; $i++) {
        $w = $wins[$i]
        $pname = ''
        try { $p = Get-Process -Id ([int]$w.pid) -ErrorAction Stop | Select-Object -First 1; if ($p) { $pname = $p.ProcessName } } catch { }
        $mintag = ''; if ($w.minimized) { $mintag = ' [最小化]' }
        $lines += "- [$($w.handle)] $($w.title)（进程 $pname PID $($w.pid)；位置 $($w.x),$($w.y)；尺寸 $($w.width)×$($w.height)$mintag）"
      }
      if ($wins.Count -eq 0) { $lines += '（没有可见的顶层窗口）' }
      $msg = "可见窗口共 $($wins.Count) 个（按前台层级排序，最多列 30 个）：`n" + ($lines -join "`n")
      Out-Result @{ ok = $true; message = $msg; count = $wins.Count }
    }

    'window' {
      $act = 'activate'
      if ($req.windowAction) { $act = ([string]$req.windowAction).ToLower() }
      $wins = [TyWin]::ListWindows()
      $hit = $null
      if ($req.handle) {
        $h = [int64]$req.handle
        foreach ($w in $wins) { if ($w.handle -eq $h) { $hit = $w; break } }
      } elseif ($req.title) {
        $needle = ([string]$req.title).ToLower()
        foreach ($w in $wins) { if ($w.title.ToLower().Contains($needle)) { $hit = $w; break } }
      } else {
        Out-Result @{ ok = $false; error = 'window 需要 title（标题片段）或 handle' }
      }
      if ($null -eq $hit) { Out-Result @{ ok = $false; error = "未找到匹配的窗口：$($req.title)$($req.handle)。可先用 windows 列出当前窗口。" } }
      $hwnd = [IntPtr]$hit.handle
      switch ($act) {
        'activate' {
          if (-not [TyWin]::ForceForeground($hwnd)) {
            [TyWin]::Tap(0x12, $false)
            Start-Sleep -Milliseconds 100
            [void][TyWin]::ForceForeground($hwnd)
          }
          Start-Sleep -Milliseconds 120
          $fg = [TyWin]::GetForegroundWindow()
          if ($fg -ne $hwnd) { Out-Result @{ ok = $false; error = "已尝试激活窗口「$($hit.title)」但系统未把它切到前台（可能被前台锁定或窗口已关闭）" } }
          Out-Result @{ ok = $true; message = "已激活窗口：$($hit.title)（句柄 $($hit.handle)）" }
        }
        'close' {
          [void][TyWin]::PostMessage($hwnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
          Out-Result @{ ok = $true; message = "已向窗口发送关闭请求：$($hit.title)（句柄 $($hit.handle)）" }
        }
        'minimize' {
          [void][TyWin]::ShowWindow($hwnd, 6)
          Out-Result @{ ok = $true; message = "已最小化窗口：$($hit.title)" }
        }
        'maximize' {
          [void][TyWin]::ShowWindow($hwnd, 3)
          Out-Result @{ ok = $true; message = "已最大化窗口：$($hit.title)" }
        }
        'restore' {
          [void][TyWin]::ShowWindow($hwnd, 9)
          Out-Result @{ ok = $true; message = "已还原窗口：$($hit.title)" }
        }
        'move' {
          $nx = $hit.x; $ny = $hit.y; $nw = $hit.width; $nh = $hit.height
          if ($null -ne $req.x) { $nx = [int]$req.x }
          if ($null -ne $req.y) { $ny = [int]$req.y }
          if ($null -ne $req.width) { $nw = [int]$req.width }
          if ($null -ne $req.height) { $nh = [int]$req.height }
          if ($nw -lt 120 -or $nh -lt 80) { Out-Result @{ ok = $false; error = '窗口尺寸过小（至少 120×80）' } }
          [void][TyWin]::MoveWindow($hwnd, $nx, $ny, $nw, $nh, $true)
          Out-Result @{ ok = $true; message = "已调整窗口「$($hit.title)」：位置 ($nx, $ny)，尺寸 $($nw)×$($nh)" }
        }
        default { Out-Result @{ ok = $false; error = "不支持的 windowAction：$act（可用 activate / close / minimize / maximize / restore / move）" } }
      }
    }

    'app' {
      $target = [string]$req.target
      if (-not $target) { Out-Result @{ ok = $false; error = 'app 需要 target（程序路径、命令、URL 或文件路径）' } }
      $sp = @{ FilePath = $target; PassThru = $true }
      if ($req.args) {
        if ($req.args -is [System.Array]) { $sp.ArgumentList = @($req.args | ForEach-Object { [string]$_ }) }
        else { $sp.ArgumentList = [string]$req.args }
      }
      if ($req.cwd) { $sp.WorkingDirectory = [string]$req.cwd }
      try { $proc = Start-Process @sp } catch { Out-Result @{ ok = $false; error = "启动失败：$($_.Exception.Message)" } }
      $wait = 0
      if ($req.waitMs) { $wait = [Math]::Max(0, [Math]::Min(10000, [int]$req.waitMs)) }
      if ($wait -gt 0) { Start-Sleep -Milliseconds $wait }
      $pidText = ''
      if ($proc -and $proc.Id) { $pidText = "，PID $($proc.Id)" }
      $pidVal = 0
      if ($proc -and $proc.Id) { $pidVal = $proc.Id }
      Out-Result @{ ok = $true; message = "已启动：$target$pidText"; pid = $pidVal }
    }

    'record' {
      $screens = [System.Windows.Forms.Screen]::AllScreens
      $target = $null
      if ($req.screen) {
        $idx = [int]$req.screen - 1
        if ($idx -ge 0 -and $idx -lt $screens.Count) { $target = $screens[$idx] }
      }
      if ($null -eq $target) { $target = [System.Windows.Forms.Screen]::PrimaryScreen }
      $b = $target.Bounds
      $rx = $b.X; $ry = $b.Y; $rw = $b.Width; $rh = $b.Height
      if ($rw -le 0 -or $rh -le 0) { Out-Result @{ ok = $false; error = '录屏区域尺寸必须大于 0' } }
      $dur = 3.0
      if ($req.durationSec) { $dur = [Math]::Max(1.0, [Math]::Min(15.0, [double]$req.durationSec)) }
      $fps = 2
      if ($req.fps) { $fps = [Math]::Max(1, [Math]::Min(5, [int]$req.fps)) }
      $interval = [int](1000 / $fps)
      $frameCount = [Math]::Max(1, [int]($dur * $fps))
      $gifPath = [string]$req.path
      if (-not $gifPath) { $gifPath = Join-Path $env:TEMP ("ty-rec-" + [DateTime]::Now.ToString('yyyyMMdd-HHmmss') + '.gif') }
      $dir = [System.IO.Path]::GetDirectoryName($gifPath)
      if ($dir -and -not (Test-Path -LiteralPath $dir)) { [void][System.IO.Directory]::CreateDirectory($dir) }
      Add-Type -AssemblyName PresentationCore
      Add-Type -AssemblyName WindowsBase
      $encoder = New-Object System.Windows.Media.Imaging.GifBitmapEncoder
      $maxImages = 4
      $sampleN = [Math]::Min($maxImages, $frameCount)
      $sampleIdx = New-Object System.Collections.Generic.List[int]
      if ($sampleN -le 1) { $sampleIdx.Add(0) }
      else {
        for ($k = 0; $k -lt $sampleN; $k++) {
          $idx = [int][Math]::Round($k * ($frameCount - 1) / [double]($sampleN - 1))
          if (-not $sampleIdx.Contains($idx)) { $sampleIdx.Add($idx) }
        }
      }
      $jpegs = New-Object System.Collections.Generic.List[string]
      $sampleTimes = New-Object System.Collections.Generic.List[double]
      $jpegCodec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
      $started = [DateTime]::UtcNow
      $maxW = 1280
      $scale = [Math]::Min(1.0, $maxW / [double]$rw)
      $pw = [Math]::Max(1, [int]($rw * $scale)); $ph = [Math]::Max(1, [int]($rh * $scale))
      for ($i = 0; $i -lt $frameCount; $i++) {
        $bmp = New-Object System.Drawing.Bitmap $rw, $rh
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $g.CopyFromScreen($rx, $ry, 0, 0, $bmp.Size)
        $g.Dispose()
        $small = New-Object System.Drawing.Bitmap $pw, $ph
        $g2 = [System.Drawing.Graphics]::FromImage($small)
        $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g2.DrawImage($bmp, 0, 0, $pw, $ph)
        $g2.Dispose()
        $ms = New-Object System.IO.MemoryStream
        $small.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        $ms.Position = 0
        $bi = New-Object System.Windows.Media.Imaging.BitmapImage
        $bi.BeginInit()
        $bi.CacheOption = [System.Windows.Media.Imaging.BitmapCacheOption]::OnLoad
        $bi.StreamSource = $ms
        $bi.EndInit()
        $meta = New-Object System.Windows.Media.Imaging.BitmapMetadata('gif')
        $meta.SetQuery('/grctlext/Delay', [ushort][Math]::Max(2, [Math]::Min(100, [int]($interval / 10))))
        $frame = [System.Windows.Media.Imaging.BitmapFrame]::Create($bi, $null, $meta, $null)
        $encoder.Frames.Add($frame)
        $ms.Dispose()
        if ($sampleIdx.Contains($i)) {
          $msJ = New-Object System.IO.MemoryStream
          $ep = New-Object System.Drawing.Imaging.EncoderParameters 1
          $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality, [long]70)
          $small.Save($msJ, $jpegCodec, $ep)
          $jpegs.Add("data:image/jpeg;base64,$([Convert]::ToBase64String($msJ.ToArray()))")
          $sampleTimes.Add([Math]::Round($i / [double]$fps, 2))
          $msJ.Dispose()
        }
        $small.Dispose(); $bmp.Dispose()
        if ($i -lt $frameCount - 1) {
          $elapsed = ([DateTime]::UtcNow - $started).TotalMilliseconds
          $sleep = [int](($i + 1) * $interval - $elapsed)
          if ($sleep -gt 0) { Start-Sleep -Milliseconds $sleep }
        }
      }
      $fs = [System.IO.File]::Create($gifPath)
      $encoder.Save($fs)
      $fs.Close()
      $size = (Get-Item -LiteralPath $gifPath).Length
      $timesText = ($sampleTimes | ForEach-Object { "$_ 秒" }) -join '、'
      Out-Result @{ ok = $true; message = "已录屏：$([Math]::Round($dur, 1)) 秒，$fps 帧/秒，共 $frameCount 帧，GIF 已保存：$gifPath（$([Math]::Round($size / 1024, 1)) KB）。按时间顺序回传 $($jpegs.Count) 帧关键画面（$timesText）供你观察过程。"; path = $gifPath; frames = $frameCount; images = @($jpegs); times = @($sampleTimes) }
    }

    'wait' {
      $ms = 500
      if ($req.ms) { $ms = [Math]::Max(50, [Math]::Min(10000, [int]$req.ms)) }
      Start-Sleep -Milliseconds $ms
      Out-Result @{ ok = $true; message = "已等待 $ms 毫秒" }
    }

    default {
      Out-Result @{ ok = $false; error = "未知 action：$action（可用 screen_info / screenshot / record / move / click / drag / scroll / type / key / clipboard_get / clipboard_set / windows / window / app / wait）" }
    }
  }
} catch {
  Out-Result @{ ok = $false; error = [string]$_.Exception.Message }
}