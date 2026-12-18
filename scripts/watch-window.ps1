param([Parameter(Mandatory=$true)][string]$WindowHandle, [string]$SidebarHandle)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DockWindowProbe {
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT r, int size);
}
'@
if ($WindowHandle -match '^0x[0-9a-fA-F]+$') { $targetHandle = [IntPtr]::new([Convert]::ToInt64($WindowHandle.Substring(2),16)) }
elseif ($WindowHandle -match '^\d+$') { $targetHandle = [IntPtr]::new([long]$WindowHandle) }
else { throw 'Invalid window handle' }
$sidebar = [IntPtr]::Zero
if ($SidebarHandle) { $sidebar = [IntPtr]::new([long]$SidebarHandle) }
function Rect-Value($rect) {
    return @{ x = $rect.Left; y = $rect.Top; width = $rect.Right - $rect.Left; height = $rect.Bottom - $rect.Top }
}
# Emit physical pixels. Electron converts them to the target display's DIP.
[void][DockWindowProbe]::SetThreadDpiAwarenessContext([IntPtr]::new(-4))
# 清空启动前的按键锁存位（LSB 0x0001），避免历史按键误触发
# F8=0x77, F9=0x78, F10=0x79, `=0xC0, Esc=0x1B
[void][DockWindowProbe]::GetAsyncKeyState(0x77)
[void][DockWindowProbe]::GetAsyncKeyState(0x78)
[void][DockWindowProbe]::GetAsyncKeyState(0x79)
[void][DockWindowProbe]::GetAsyncKeyState(0xC0)
[void][DockWindowProbe]::GetAsyncKeyState(0x1B)
$lastF8 = $false
$lastF9 = $false
$lastF10 = $false
$lastBackquote = $false
$lastEsc = $false
$lastCurX = -99999
$lastCurY = -99999
$tick = 0
while ($true) {
    if (-not [DockWindowProbe]::IsWindow($targetHandle)) {
        [Console]::WriteLine('{"exists":false}')
        break
    }

    # 同时检测按住位 (0x8000) 与瞬按位 (0x0001)，避免短按漏检（并兼容提权游戏前台）
    $f8State = [DockWindowProbe]::GetAsyncKeyState(0x77)
    $f8Down = (($f8State -band 0x8000) -ne 0)
    $f8Tap = (($f8State -band 0x0001) -ne 0)
    $f8Pressed = (($f8Down -and (-not $lastF8)) -or ((-not $lastF8) -and $f8Tap))
    $lastF8 = $f8Down

    $f9State = [DockWindowProbe]::GetAsyncKeyState(0x78)
    $f9Down = (($f9State -band 0x8000) -ne 0)
    $f9Tap = (($f9State -band 0x0001) -ne 0)
    $f9Pressed = (($f9Down -and (-not $lastF9)) -or ((-not $lastF9) -and $f9Tap))
    $lastF9 = $f9Down

    $f10State = [DockWindowProbe]::GetAsyncKeyState(0x79)
    $f10Down = (($f10State -band 0x8000) -ne 0)
    $f10Tap = (($f10State -band 0x0001) -ne 0)
    $f10Pressed = (($f10Down -and (-not $lastF10)) -or ((-not $lastF10) -and $f10Tap))
    $lastF10 = $f10Down

    $bqState = [DockWindowProbe]::GetAsyncKeyState(0xC0)
    $bqDown = (($bqState -band 0x8000) -ne 0)
    $bqTap = (($bqState -band 0x0001) -ne 0)
    $waveTogglePressed = (($bqDown -and (-not $lastBackquote)) -or ((-not $lastBackquote) -and $bqTap))
    $lastBackquote = $bqDown

    $escState = [DockWindowProbe]::GetAsyncKeyState(0x1B)
    $escDown = (($escState -band 0x8000) -ne 0)
    $escTap = (($escState -band 0x0001) -ne 0)
    $escPressed = (($escDown -and (-not $lastEsc)) -or ((-not $lastEsc) -and $escTap))
    $lastEsc = $escDown

    $curPt = [DockWindowProbe+POINT]::new()
    $hasCur = [DockWindowProbe]::GetCursorPos([ref]$curPt)
    $curMoved = ($hasCur -and (([Math]::Abs($curPt.X - $lastCurX) -ge 1) -or ([Math]::Abs($curPt.Y - $lastCurY) -ge 1)))

    if ($tick -eq 0 -or $f8Pressed -or $f9Pressed -or $f10Pressed -or $waveTogglePressed -or $escPressed -or $curMoved -or ($tick % 6 -eq 0)) {
        if ($hasCur) { $lastCurX = $curPt.X; $lastCurY = $curPt.Y }
        $targetRect = [DockWindowProbe+RECT]::new()
        if (-not [DockWindowProbe]::GetWindowRect($targetHandle, [ref]$targetRect)) { throw 'GetWindowRect failed' }
        # Use visible frame edges, excluding invisible resize borders.
        $frameRect = [DockWindowProbe+RECT]::new()
        if ([DockWindowProbe]::DwmGetWindowAttribute($targetHandle,9,[ref]$frameRect,16) -eq 0) { $targetRect = $frameRect }

        $clientRect = [DockWindowProbe+RECT]::new()
        $clientObj = $null
        if ([DockWindowProbe]::GetClientRect($targetHandle, [ref]$clientRect) -and ($clientRect.Right - $clientRect.Left) -gt 0 -and ($clientRect.Bottom - $clientRect.Top) -gt 0) {
            $pt = [DockWindowProbe+POINT]::new()
            $pt.X = $clientRect.Left; $pt.Y = $clientRect.Top
            if ([DockWindowProbe]::ClientToScreen($targetHandle, [ref]$pt)) {
                $clientObj = @{ x = $pt.X; y = $pt.Y; width = $clientRect.Right - $clientRect.Left; height = $clientRect.Bottom - $clientRect.Top }
            }
        }

        $sample = @{
            exists = $true
            visible = [DockWindowProbe]::IsWindowVisible($targetHandle)
            minimized = [DockWindowProbe]::IsIconic($targetHandle)
            foreground = [DockWindowProbe]::GetForegroundWindow().ToInt64().ToString()
            x = $targetRect.Left; y = $targetRect.Top
            width = $targetRect.Right - $targetRect.Left; height = $targetRect.Bottom - $targetRect.Top
        }
        if ($f8Pressed) { $sample.f8Pressed = $true }
        if ($f9Pressed) { $sample.f9Pressed = $true }
        if ($f10Pressed) { $sample.f10Pressed = $true }
        if ($waveTogglePressed) { $sample.waveTogglePressed = $true }
        if ($escPressed) { $sample.escPressed = $true }
        if ($clientObj -ne $null) { $sample.client = $clientObj }
        if ($hasCur) { $sample.cursor = @{ x = $curPt.X; y = $curPt.Y } }
        if ($sidebar -ne [IntPtr]::Zero -and [DockWindowProbe]::IsWindow($sidebar) -and -not [DockWindowProbe]::IsIconic($sidebar)) {
            $outerRect = [DockWindowProbe+RECT]::new()
            $visibleRect = [DockWindowProbe+RECT]::new()
            if ([DockWindowProbe]::GetWindowRect($sidebar,[ref]$outerRect) -and
                [DockWindowProbe]::DwmGetWindowAttribute($sidebar,9,[ref]$visibleRect,16) -eq 0) {
                $sample.sidebarFrame = @{ outer = (Rect-Value $outerRect); visible = (Rect-Value $visibleRect) }
            }
        }
        [Console]::WriteLine(($sample | ConvertTo-Json -Compress))
    }
    $tick++
    Start-Sleep -Milliseconds 25
}
