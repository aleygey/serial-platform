# Test both the Windows caption hit map and actual mouse movement on an interactive desktop.
param(
    [Parameter(Mandatory)][long] $WindowHandle,
    [switch] $RequireMouse,
    [switch] $ClientArea
)

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SerialTitleBar {
    [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct MouseInput {
        public int X, Y; public uint Data, Flags, Time; public UIntPtr Extra;
    }
    [StructLayout(LayoutKind.Sequential)] struct Input { public uint Type; public MouseInput Mouse; }
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr hwnd, ref Point point);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] input, int size);
    [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, IntPtr wParam,
        IntPtr lParam, uint flags, uint timeout, out UIntPtr result);
    public static Point At(IntPtr hwnd, int x, int y) {
        var point = new Point { X = x, Y = y };
        if (!ClientToScreen(hwnd, ref point)) throw new InvalidOperationException("Window is unavailable.");
        return point;
    }
    public static bool IsExposed(IntPtr hwnd, Point point) {
        return GetAncestor(WindowFromPoint(point), 2) == hwnd;
    }
    public static int Hit(IntPtr hwnd, Point point) {
        int packed = (point.X & 0xffff) | ((point.Y & 0xffff) << 16);
        UIntPtr result;
        return SendMessageTimeout(hwnd, 0x84, IntPtr.Zero, (IntPtr)packed, 2, 1000, out result) == IntPtr.Zero
            ? -1 : (int)result.ToUInt32();
    }
    public static void LeftButton(bool down) {
        var input = new Input { Mouse = new MouseInput { Flags = down ? 2u : 4u } };
        if (SendInput(1, new Input[] { input }, Marshal.SizeOf(typeof(Input))) != 1)
            throw new InvalidOperationException("Windows did not accept test mouse input.");
    }
}
'@

function Test-WindowDrag([string] $Name, [SerialTitleBar+Point] $Point) {
    if (-not [SerialTitleBar]::IsExposed($WindowHandle, $Point)) { throw "$Name is covered by another window." }
    $before = [SerialTitleBar+Rect]::new()
    $after = [SerialTitleBar+Rect]::new()
    if (-not [SerialTitleBar]::GetWindowRect($WindowHandle, [ref] $before)) { throw 'Cannot read the window bounds.' }
    try {
        if (-not [SerialTitleBar]::SetCursorPos($Point.X, $Point.Y)) { throw 'Cannot position the test cursor.' }
        Start-Sleep -Milliseconds 60
        if (-not [SerialTitleBar]::IsExposed($WindowHandle, $Point)) { throw "$Name lost focus before mouse down." }
        [SerialTitleBar]::LeftButton($true)
        try {
            Start-Sleep -Milliseconds 60
            foreach ($i in 1..8) {
                $null = [SerialTitleBar]::SetCursorPos($Point.X + 7 * $i, $Point.Y + 4 * $i)
                Start-Sleep -Milliseconds 28
            }
        } finally { [SerialTitleBar]::LeftButton($false) }
        Start-Sleep -Milliseconds 200
        if (-not [SerialTitleBar]::GetWindowRect($WindowHandle, [ref] $after)) { throw 'Window disappeared after drag.' }
        $dx = $after.Left - $before.Left
        $dy = $after.Top - $before.Top
        if ($dx -lt 30 -or $dy -lt 14) { throw "$Name drag moved the window by only ($dx, $dy)." }
        Write-Host "$Name drag moved the window by ($dx, $dy) physical pixels."
    } finally {
        $null = [SerialTitleBar]::SetWindowPos($WindowHandle, [IntPtr]::Zero, $before.Left, $before.Top, 0, 0, 0x15)
    }
}

$context = [SerialTitleBar]::SetThreadDpiAwarenessContext([IntPtr](-4))
try {
    $bounds = [SerialTitleBar+Rect]::new()
    if (-not [SerialTitleBar]::GetClientRect($WindowHandle, [ref] $bounds)) { throw 'Cannot read the desktop client area.' }
    $scale = [SerialTitleBar]::GetDpiForWindow($WindowHandle) / 96.0
    $y = [int](28 * $scale)
    $middle = [SerialTitleBar]::At($WindowHandle, [int]($bounds.Right * 0.5), $y)
    $right = [SerialTitleBar]::At($WindowHandle, [int]($bounds.Right * 0.72), $y)
    $tab = [SerialTitleBar]::At($WindowHandle, [int](132 * $scale), $y)
    $close = [SerialTitleBar]::At($WindowHandle, $bounds.Right - [int](22 * $scale), $y)
    $caption = if ($ClientArea) { 1 } else { 2 }
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    do {
        $hits = @($middle, $right, $tab, $close) | ForEach-Object { [SerialTitleBar]::Hit($WindowHandle, $_) }
        if (($hits -join ',') -eq "$caption,$caption,1,1") { break }
        Start-Sleep -Milliseconds 200
    } until ([DateTime]::UtcNow -ge $deadline)
    if (($hits -join ',') -ne "$caption,$caption,1,1") { throw "Unexpected Windows title bar hit tests ($hits)." }

    if (-not [Environment]::UserInteractive -or -not [SerialTitleBar]::IsExposed($WindowHandle, $middle)) {
        if ($RequireMouse) { throw 'A visible interactive Windows desktop is required for the mouse test.' }
        Write-Host 'Native title bar hit tests passed. The runner has no exposed input desktop for a mouse gesture.'
        return
    }
    $cursor = [SerialTitleBar+Point]::new()
    if (-not [SerialTitleBar]::GetCursorPos([ref] $cursor)) { throw 'Cannot read the test cursor.' }
    try {
        Test-WindowDrag 'Middle of title bar' $middle
        Test-WindowDrag 'Right of title bar' $right
        Test-WindowDrag 'Navigation tab' $tab
    } finally { $null = [SerialTitleBar]::SetCursorPos($cursor.X, $cursor.Y) }
} finally { $null = [SerialTitleBar]::SetThreadDpiAwarenessContext($context) }
