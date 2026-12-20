#requires -version 5
<#
  AK Live Capture（纯旁路被动抓包提权入口）
  --------------------------------------
  一次 UAC 里仅起内置轻量抓包器 bin\ak-cap.exe（直接调 Npcap，无需安装 Wireshark；
  仅在未编译内置抓包器时回退到 dumpcap.exe），被动嗅探房间服（6000-6009）与战斗服（6100-6109）
  并边抓边写 battle.pcapng：不修改 hosts、不装根证书、不拦截 HTTPS、不插进游戏链路。
  对局开局/结束由主进程直接从战斗服 TCP 协议判定，收尾靠会话目录里的 live.stop 文件。

  用法（由 arknights-live 以管理员身份拉起）：
    powershell -ExecutionPolicy Bypass -File scripts\live-capture.ps1 `
        -Tag <会话标签> -Out <会话目录> -IfIndex <网卡序号> [-InterfaceName <NPF设备名>] `
        [-Ports "6000-6009,6100-6109"] [-Capturer <ak-cap.exe|dumpcap.exe>]
#>
param(
    [Parameter(Mandatory = $true)][string]$Tag,
    [Parameter(Mandatory = $true)][string]$Out,
    [int]$IfIndex = 0,
    [string]$InterfaceName = '',
    [string]$Ports = '6000-6009,6100-6109',
    [string]$Capturer = '',
    [string]$Dumpcap = ''
)

$ErrorActionPreference = 'Stop'

New-Item -ItemType Directory -Force -Path $Out | Out-Null
$StopFile = Join-Path $Out 'live.stop'
$StatusFile = Join-Path $Out 'live-status.json'
$LogFile = Join-Path $Out 'live-capture.log'
$Pcap = Join-Path $Out 'battle.pcapng'
$HotkeysFile = Join-Path $Out 'hotkeys.jsonl'
$EscFlagFile = Join-Path $Out 'esc-capture.flag'

function Write-Log([string]$msg) {
    $line = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $msg
    Write-Host $line
    Add-Content -Path $LogFile -Value $line -Encoding UTF8
}

function Write-Status([string]$status, [string]$detail = '') {
    $payload = [pscustomobject]@{
        schemaVersion = 1
        tag           = $Tag
        status        = $status
        detail        = $detail
        pcap          = $Pcap
        updatedAt     = (Get-Date).ToString('o')
        supervisorPid = $PID
    }
    $json = $payload | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($StatusFile, $json, (New-Object System.Text.UTF8Encoding($false)))
}

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Status 'error' '抓包脚本未获得管理员权限'
    Write-Log '[X] Administrator required.'
    exit 1
}

# 若主进程已提前取消（如 UAC 超时后用户才点「是」），立即退出避免残留后台抓包进程
if (Test-Path $StopFile) {
    Write-Log 'stop already requested before start'
    Remove-Item $StopFile -Force -ErrorAction SilentlyContinue
    Write-Status 'stopped' 'cancelled before start'
    exit 0
}

Remove-Item $HotkeysFile -Force -ErrorAction SilentlyContinue
Remove-Item $EscFlagFile -Force -ErrorAction SilentlyContinue
# 尽早落盘初始状态与日志，便于主进程区分「UAC 未通过/脚本未启动」与「Add-Type 初始化较慢」
Write-Status 'starting' '提权脚本已启动，正在初始化'
Write-Log ("live-capture started (pid={0}, out={1})" -f $PID, $Out)

# 提权热键桥：复用本次合法 UAC 管理员会话监听 F8 / F9 / F10 / ` / Esc，
# 解决提权游戏（如明日方舟 PC 端）全屏前台时 Windows UIPI 拦截普通进程 globalShortcut 与 GetAsyncKeyState 的问题。
$script:hotkeyBridgeReady = $false
try {
    Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class AkElevatedHotkeys {
    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    public struct MSG {
        public IntPtr hwnd;
        public uint message;
        public UIntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public POINT pt;
    }

    [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
    [DllImport("user32.dll")] public static extern bool UnregisterHotKey(IntPtr hWnd, int id);
    [DllImport("user32.dll")] public static extern bool PeekMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax, uint wRemoveMsg);

    private const uint WM_HOTKEY = 0x0312;
    private const uint PM_REMOVE = 0x0001;
    private const uint MOD_NOREPEAT = 0x4000;
    private const int HOTKEY_ID_ESC = 0x414B;

    private static readonly DateTime EPOCH = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
    private static readonly int[] VKEYS = new int[] { 0x77, 0x78, 0x79, 0xC0, 0x1B };
    private static readonly string[] NAMES = new string[] { "F8", "F9", "F10", "`", "Escape" };
    private static readonly bool[] lastDown = new bool[5];
    private static bool escRegistered = false;

    public static void Init() {
        for (int i = 0; i < VKEYS.Length; i++) {
            GetAsyncKeyState(VKEYS[i]);
            lastDown[i] = false;
        }
        escRegistered = false;
    }

    public static void Poll(string outFile, string escFlagFile) {
        bool wantEsc = !string.IsNullOrEmpty(escFlagFile) && File.Exists(escFlagFile);
        if (wantEsc && !escRegistered) {
            escRegistered = RegisterHotKey(IntPtr.Zero, HOTKEY_ID_ESC, MOD_NOREPEAT, 0x1B);
        } else if (!wantEsc && escRegistered) {
            UnregisterHotKey(IntPtr.Zero, HOTKEY_ID_ESC);
            escRegistered = false;
        }

        bool escFromHotkey = false;
        MSG msg;
        while (PeekMessage(out msg, IntPtr.Zero, WM_HOTKEY, WM_HOTKEY, PM_REMOVE)) {
            if ((int)msg.wParam == HOTKEY_ID_ESC) {
                escFromHotkey = true;
            }
        }

        long fg = GetForegroundWindow().ToInt64();
        long nowMs = (long)(DateTime.UtcNow - EPOCH).TotalMilliseconds;
        StringBuilder sb = null;

        for (int i = 0; i < VKEYS.Length; i++) {
            short st = GetAsyncKeyState(VKEYS[i]);
            bool down = (st & 0x8000) != 0;
            bool tap = (st & 0x0001) != 0;
            bool pressed = (down && !lastDown[i]) || (!lastDown[i] && tap);
            if (i == 4 && escFromHotkey) {
                pressed = true;
                lastDown[i] = true;
            } else {
                lastDown[i] = down;
            }
            if (pressed) {
                if (sb == null) sb = new StringBuilder(128);
                sb.Append("{\"k\":\"");
                sb.Append(NAMES[i]);
                sb.Append("\",\"fg\":\"");
                sb.Append(fg);
                sb.Append("\",\"t\":");
                sb.Append(nowMs);
                sb.Append("}\n");
            }
        }

        if (sb != null && sb.Length > 0) {
            try {
                using (var fs = new FileStream(outFile, FileMode.Append, FileAccess.Write, FileShare.ReadWrite))
                using (var sw = new StreamWriter(fs, new UTF8Encoding(false))) {
                    sw.Write(sb.ToString());
                }
            } catch {
                // ignore transient lock
            }
        }
    }

    public static void Cleanup() {
        if (escRegistered) {
            UnregisterHotKey(IntPtr.Zero, HOTKEY_ID_ESC);
            escRegistered = false;
        }
    }
}
'@
    [AkElevatedHotkeys]::Init()
    $script:hotkeyBridgeReady = $true
} catch {
    # 热键桥编译异常不阻断主抓包流程
    Write-Log ("hotkey bridge init skipped: {0}" -f $_.Exception.Message)
}

function Invoke-Native([string]$exe, [string[]]$PArgs) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $out = & $exe @PArgs 2>&1
        $code = $LASTEXITCODE
    } catch {
        $out = $_.Exception.Message
        $code = -1
    } finally {
        $ErrorActionPreference = $prev
    }
    return [pscustomobject]@{ code = $code; out = (($out | Out-String).Trim()) }
}

function Find-CapturerExe([string]$explicit, [string]$legacyDumpcap) {
    $runtimeRoot = Split-Path -Parent $PSScriptRoot
    $cands = New-Object System.Collections.Generic.List[string]
    if ($explicit) { $cands.Add($explicit) }
    if ($legacyDumpcap) { $cands.Add($legacyDumpcap) }
    $cands.Add((Join-Path $runtimeRoot 'bin\ak-cap.exe'))
    $cands.Add('C:\Program Files\Wireshark\dumpcap.exe')
    $cands.Add('C:\Program Files (x86)\Wireshark\dumpcap.exe')
    $cmd = Get-Command 'dumpcap' -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { $cands.Add($cmd.Source) }
    foreach ($c in $cands) {
        if ($c -and (Test-Path $c)) { return $c }
    }
    return $null
}

function Quote-Arg([string]$v) {
    $escaped = ($v -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1'
    return '"' + $escaped + '"'
}

$capturerExe = Find-CapturerExe $Capturer $Dumpcap
if (-not $capturerExe) {
    Write-Status 'error' '未找到内置抓包器 ak-cap.exe（也未检测到 dumpcap.exe）'
    Write-Log '[X] capturer binary missing'
    exit 1
}

$isBuiltin = ([System.IO.Path]::GetFileName($capturerExe) -ieq 'ak-cap.exe')
$capLabel = if ($isBuiltin) { 'ak-cap' } else { 'dumpcap' }
$cProc = $null
$script:failReason = ''

try {
    Write-Status 'starting' ("正在启动 {0} 被动抓包" -f $capLabel)

    # 解析端口规格为 BPF 过滤器
    $filterParts = @()
    foreach ($raw in $Ports.Split(',')) {
        $token = $raw.Trim()
        if (-not $token) { continue }
        if ($token -match '^(\d+)\s*-\s*(\d+)$') {
            $p1 = [int]$Matches[1]
            $p2 = [int]$Matches[2]
            if ($p1 -lt 1 -or $p2 -gt 65535 -or $p1 -gt $p2) {
                $script:failReason = "非法端口区间：$token"
                Write-Log $script:failReason
                return
            }
            $filterParts += ("tcp portrange {0}-{1}" -f $p1, $p2)
        } elseif ($token -match '^\d+$') {
            $p = [int]$token
            if ($p -lt 1 -or $p -gt 65535) {
                $script:failReason = "非法端口：$token"
                Write-Log $script:failReason
                return
            }
            $filterParts += ("tcp port {0}" -f $p)
        } else {
            $script:failReason = "无法解析端口参数：$token"
            Write-Log $script:failReason
            return
        }
    }
    if (-not $filterParts.Count) {
        $script:failReason = '端口列表不能为空'
        Write-Log $script:failReason
        return
    }
    $filter = ($filterParts -join ' or ')
    $captureInterface = if ($InterfaceName) { $InterfaceName } else { "$IfIndex" }

    # 1) 预检：同步试抓最多 2 秒，校验 Npcap、网卡和 BPF 语法
    Write-Status 'starting' '正在预检抓包（最多 2 秒）'
    $pre = Join-Path $Out 'preflight.pcapng'
    Remove-Item $pre -Force -ErrorAction SilentlyContinue
    $r = Invoke-Native $capturerExe @('-i', $captureInterface, '-f', $filter, '-c', '1', '-a', 'duration:2', '-w', $pre)
    Remove-Item $pre -Force -ErrorAction SilentlyContinue
    if ($r.code -ne 0) {
        $script:failReason = ("{0} 预检失败(exit {1}): {2}" -f $capLabel, $r.code, $r.out)
        Write-Log $script:failReason
        return
    }
    Write-Log ("预检命令成功（capturer={0} filter=[{1}]；不代表已收到战斗包）" -f $capturerExe, $filter)

    # 2) 长跑抓包（-q 压低噪声，-w 增量写 pcapng；ak-cap 原生支持 --stop-file 优雅刷盘退出）
    $cArgs = @('-q', '-i', (Quote-Arg $captureInterface), '-f', (Quote-Arg $filter), '-w', (Quote-Arg $Pcap))
    if ($isBuiltin) {
        $cArgs += @('--stop-file', (Quote-Arg $StopFile))
    }
    $cProc = Start-Process -FilePath $capturerExe -ArgumentList $cArgs -PassThru -WindowStyle Hidden
    Write-Log ("{0} pid={1} if={2} filter=[{3}] -> {4}" -f $capLabel, $cProc.Id, $captureInterface, $filter, $Pcap)
    Write-Status 'running' ("{0} pid={1}" -f $capLabel, $cProc.Id)

    $loopTick = 0
    while ($true) {
        if ($script:hotkeyBridgeReady) {
            [AkElevatedHotkeys]::Poll($HotkeysFile, $EscFlagFile)
        }
        if (($loopTick % 12) -eq 0) {
            if (Test-Path $StopFile) { Write-Log 'stop requested'; break }
            if ($cProc.HasExited) {
                if (Test-Path $StopFile) { Write-Log 'stop requested (clean exit)'; break }
                $script:failReason = ("{0} 提前退出，退出码 {1}" -f $capLabel, $cProc.ExitCode)
                Write-Log $script:failReason
                break
            }
        }
        $loopTick++
        Start-Sleep -Milliseconds 25
    }
}
finally {
    if ($script:hotkeyBridgeReady) {
        try { [AkElevatedHotkeys]::Cleanup() } catch { }
    }
    Remove-Item $EscFlagFile -Force -ErrorAction SilentlyContinue
    Remove-Item $HotkeysFile -Force -ErrorAction SilentlyContinue
    Write-Status 'stopping' 'closing capture'
    if ($cProc -and -not $cProc.HasExited) {
        if ($isBuiltin) {
            # ak-cap 收到 stop file 后会在 100ms 内刷盘退出，先等最多 2 秒再兜底强杀
            for ($i = 0; $i -lt 20; $i++) {
                if ($cProc.HasExited) { break }
                Start-Sleep -Milliseconds 100
            }
        }
        if (-not $cProc.HasExited) {
            Stop-Process -Id $cProc.Id -Force -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 300
        }
    }
    Remove-Item $StopFile -Force -ErrorAction SilentlyContinue
    $mb = 0
    if (Test-Path $Pcap) { $mb = [math]::Round((Get-Item $Pcap).Length / 1MB, 1) }
    if ($script:failReason) {
        Write-Status 'error' ("{0}（battle.pcapng {1} MB）" -f $script:failReason, $mb)
        Write-Log ("failed: {0}" -f $script:failReason)
    } else {
        Write-Status 'stopped' ("battle.pcapng {0} MB" -f $mb)
        Write-Log ("done, battle.pcapng {0} MB" -f $mb)
    }
}
