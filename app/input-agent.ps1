# RelayDesk input agent (Windows).
# Reads one command per line on stdin and injects mouse/keyboard input.
#   m <x> <y>          move cursor to physical screen pixel
#   b <flags>          mouse button event (mouse_event flags)
#   w <delta>          vertical wheel (120 = one notch)
#   h <delta>          horizontal wheel
#   k <vk> <flags>     key event (bit 1 = extended key, bit 2 = key up)
#   q                  quit
$ErrorActionPreference = 'Continue'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class RDInput {
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  // powershell.exe's manifest already fixes the process DPI mode, so make
  // this thread per-monitor aware; coordinates are then physical pixels.
  public static void MoveTo(int x, int y) {
    try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch {}
    SetCursorPos(x, y);
  }
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint mapType);
  public static void InitDpi() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch {}
    try { SetProcessDPIAware(); } catch {}
  }
  public static void Key(int vk, int flags) {
    uint f = 0;
    if ((flags & 1) != 0) f |= 0x1;
    if ((flags & 2) != 0) f |= 0x2;
    keybd_event((byte)vk, (byte)MapVirtualKey((uint)vk, 0), f, UIntPtr.Zero);
  }
}
"@
[RDInput]::InitDpi()
[Console]::Out.WriteLine('ready')
[Console]::Out.Flush()

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $p = $line.Split(' ')
  try {
    switch ($p[0]) {
      'm' { [RDInput]::MoveTo([int]$p[1], [int]$p[2]) }
      'b' { [RDInput]::mouse_event([uint32]$p[1], 0, 0, 0, [UIntPtr]::Zero) }
      'w' { [RDInput]::mouse_event(0x0800, 0, 0, [int]$p[1], [UIntPtr]::Zero) }
      'h' { [RDInput]::mouse_event(0x1000, 0, 0, [int]$p[1], [UIntPtr]::Zero) }
      'k' { [RDInput]::Key([int]$p[1], [int]$p[2]) }
      'q' { exit 0 }
    }
  } catch {
    [Console]::Error.WriteLine($_.Exception.Message)
  }
}
