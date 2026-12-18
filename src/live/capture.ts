/**
 * 实时抓包的「提权入口」：以管理员身份拉起 scripts/live-capture.ps1。
 *
 * 该脚本一次 UAC 里仅起内置轻量抓包器 ak-cap.exe（直接调 Npcap，无需安装 Wireshark；
 * 仅在未编译内置抓包器时回退到系统 dumpcap.exe），被动嗅探战斗服端口段 6100-6109 写 battle.pcapng，
 * 不修改 hosts、不装根证书、不拦截 HTTPS、不插进游戏链路。收尾靠会话目录里的 live.stop 文件。
 *
 * 网卡选择是个坑：机器上常有 Radmin VPN / VMware / Hyper-V / 加速器 这些虚拟网卡，
 * 按「有默认网关」随便挑会挑到它们上面（抓一堆空包）。所以这里：
 *   1. 排掉名字/描述像虚拟网卡的（vpn / tap / tun / vmware / hyper-v / 加速器 …）和 169.254 地址
 *   2. 用 UDP connect 探出「访问外网时实际用的源 IP」，优先选拥有这个 IP 的网卡
 *   3. 同分时优先 OperationalStatus 为 Up 的
 * 界面上仍然给下拉框，用户能手动改。
 *
 * 性能：所有外部查询都必须**异步**（spawn 而不是 spawnSync）。早期版本在这里用
 * Get-NetIPConfiguration 同步取网卡信息，一次 4~5 秒，主进程被卡住 → 点「监听游戏」界面停住。
 */

import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_BATTLE_PORTS_SPEC } from '../engine/net';

export interface IfInfo {
  index: number;
  name: string;
  desc: string;
  /** 该网卡的 IPv4（拿不到为空） */
  ip: string;
  /** 是否像虚拟 / 不可用的网卡 */
  virtual: boolean;
  /** 推荐用于抓包 */
  recommended: boolean;
}

export interface CaptureStatus {
  status: 'starting' | 'running' | 'stopping' | 'stopped' | 'error' | 'unknown';
  detail: string;
  pcap: string | null;
  updatedAt: string | null;
}

const VIRTUAL_RE =
  /radmin|vpn|\btap\b|tap-?windows|qmtap|\btun\b|wireguard|openvpn|zerotier|tailscale|vmware|virtualbox|hyper-?v|loopback|bluetooth|npcap|wsl|docker|vethernet|网易|加速器|虚拟|回环/i;

export interface CapturerInfo {
  exe: string;
  kind: 'builtin' | 'dumpcap';
}

/** 找 Wireshark 的 dumpcap（作为内置 ak-cap.exe 不可用时的兜底）。 */
export function findDumpcap(): string | null {
  const candidates = [
    'C:\\Program Files\\Wireshark\\dumpcap.exe',
    'C:\\Program Files (x86)\\Wireshark\\dumpcap.exe',
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  const r = spawnSync('where', ['dumpcap'], { encoding: 'utf8', windowsHide: true });
  const line = r.status === 0 ? r.stdout.split(/\r?\n/).find((l) => l.trim()) : null;
  return line ? line.trim() : null;
}

/**
 * 找抓包可执行文件：优先使用内置轻量抓包器 `bin/ak-cap.exe`（免装 Wireshark），
 * 未找到时再回退到系统已安装的 Wireshark `dumpcap.exe`。
 */
export function findCapturer(preferredBuiltinExe?: string): CapturerInfo | null {
  const resPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const builtinCandidates = [
    preferredBuiltinExe,
    resPath ? path.join(resPath, 'bin', 'ak-cap.exe') : '',
    path.resolve(__dirname, '..', '..', 'bin', 'ak-cap.exe'),
  ].filter((p): p is string => Boolean(p));
  for (const c of builtinCandidates) {
    if (fs.existsSync(c)) return { exe: c, kind: 'builtin' };
  }
  const dumpcap = findDumpcap();
  return dumpcap ? { exe: dumpcap, kind: 'dumpcap' } : null;
}

/** Npcap 驱动是否就位（没有它无法在 Windows 上进行底层网卡抓包）。 */
export function npcapPresent(): boolean {
  return ['C:\\Windows\\System32\\Npcap\\wpcap.dll', 'C:\\Windows\\System32\\wpcap.dll'].some((f) => fs.existsSync(f));
}

/** 起子进程收 stdout：**异步**，不阻塞主进程（同步版会把窗口停住几秒）。 */
function run(cmd: string, args: string[], timeoutMs = 8000): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let out = '';
    let done = false;
    const finish = (v: string): void => {
      if (done) return;
      done = true;
      resolve(v);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* 已退出 */
      }
      finish(out);
    }, timeoutMs);
    child.stdout?.on('data', (b: Buffer) => {
      out += b.toString('utf8');
    });
    child.on('error', () => {
      clearTimeout(timer);
      finish('');
    });
    child.on('exit', () => {
      clearTimeout(timer);
      finish(out);
    });
  });
}

/** 跑一段脚本取文本。强制 UTF-8 输出，否则中文网卡名过管道会变乱码。 */
function psText(command: string): Promise<string> {
  return run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${command}`],
    8000,
  );
}

interface NetRow {
  name: string;
  desc: string;
  ip: string | null;
  up: boolean;
}

interface NetInfo {
  egress: string;
  rows: NetRow[];
}

/**
 * 网卡信息走 .NET 的 NetworkInterface（实测 ~90ms）。
 * 不要用 Get-NetIPConfiguration：它要加载 NetTCPIP 模块，一次 4~5 秒，
 * 而启动路径上就跑这个 → 界面「卡一会」。
 * 顺带还能拿到 Description（"Famatech Radmin VPN Ethernet Adapter"），判虚拟网卡更准。
 */
async function readNetInfo(): Promise<NetInfo> {
  const script = [
    "$u = try { $c = New-Object System.Net.Sockets.UdpClient; $c.Connect('223.5.5.5', 53);",
    "$c.Client.LocalEndPoint.Address.ToString() } catch { '' };",
    '$rows = [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | ForEach-Object {',
    '$ip = ($_.GetIPProperties().UnicastAddresses | Where-Object { $_.Address.AddressFamily -eq "InterNetwork" } |',
    ' Select-Object -First 1).Address.IPAddressToString;',
    '[pscustomobject]@{ name = $_.Name; desc = $_.Description; ip = $ip; up = ($_.OperationalStatus -eq "Up") } };',
    '[pscustomobject]@{ egress = $u; rows = @($rows) } | ConvertTo-Json -Depth 4 -Compress',
  ].join(' ');
  try {
    const j = JSON.parse((await psText(script)) || '{}');
    return {
      egress: typeof j.egress === 'string' ? j.egress : '',
      rows: Array.isArray(j.rows) ? j.rows : j.rows ? [j.rows] : [],
    };
  } catch {
    return { egress: '', rows: [] };
  }
}

let ifCache: { at: number; list: IfInfo[] } | null = null;
let ifInflight: Promise<IfInfo[]> | null = null;

/** 列出可抓包网卡（缓存 5 秒 + 并发去重）。整条路径不阻塞事件循环。 */
export function listInterfaces(force = false, preferredBuiltinExe?: string): Promise<IfInfo[]> {
  if (!force && ifCache && Date.now() - ifCache.at < 5000) return Promise.resolve(ifCache.list);
  if (ifInflight) return ifInflight;
  ifInflight = (async (): Promise<IfInfo[]> => {
    const cap = findCapturer(preferredBuiltinExe);
    if (!cap) return [];
    const out = await run(cap.exe, ['-D']);
    // ak-cap -D / dumpcap -D 的一行：`5. \Device\NPF_{GUID} (以太网)`
    const raw: Array<{ index: number; name: string; desc: string }> = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/^\s*(\d+)\.\s+(\S+)\s*(?:\((.*)\))?\s*$/);
      if (!m) continue;
      raw.push({ index: Number(m[1]), name: m[2], desc: (m[3] ?? '').trim() });
    }
    if (!raw.length) return [];

    const net = await readNetInfo();
    const byName = new Map<string, NetRow>();
    for (const r of net.rows) if (r?.name) byName.set(String(r.name), r);

    const list: IfInfo[] = raw.map((it) => {
      const row = byName.get(it.desc);
      const ip = row?.ip ?? '';
      const text = `${it.desc} ${it.name} ${row?.desc ?? ''}`;
      return {
        ...it,
        ip,
        // 169.254.x 是没拿到地址的链路本地地址，等同不可用
        virtual: VIRTUAL_RE.test(text) || ip.startsWith('169.254.'),
        recommended: false,
      };
    });

    const score = (i: IfInfo): number => {
      let s = 0;
      if (i.virtual) s += 1000;
      if (!i.ip) s += 300;
      if (!byName.get(i.desc)?.up) s += 100;
      if (net.egress && i.ip === net.egress) s -= 500;   // 出网口的 IP 最可信
      return s;
    };
    const sorted = list.slice().sort((a, b) => score(a) - score(b));
    if (sorted[0]) sorted[0].recommended = true;
    ifCache = { at: Date.now(), list: sorted };
    return sorted;
  })();
  return ifInflight.finally(() => {
    ifInflight = null;
  });
}

/** 取推荐网卡。 */
export async function pickInterface(): Promise<IfInfo | null> {
  return (await listInterfaces()).find((i) => i.recommended) ?? null;
}

/**
 * 传给子进程的每个参数都要自带双引号：Start-Process 拼命令行时不会帮你补，
 * 含空格的值（BPF 过滤器、带空格的路径）会被拆成多个参数，脚本直接参数绑定失败退出。
 */
const quote = (v: string): string => `"${v.replace(/"/g, '`"')}"`;

export interface StartCaptureOptions {
  /** 会话目录：pcap、status、stop 文件都放这里 */
  dir: string;
  tag: string;
  ifIndex: number;
  ifName?: string;
  ports?: string;
  scriptPath: string;
  /** 抓包可执行文件（内置 ak-cap.exe 或兜底 dumpcap.exe） */
  capturerPath?: string;
  /** 兼容旧字段名 */
  dumpcapPath?: string;
}

export class LiveCapture {
  private started = false;
  /** 拉起提权的那个短命进程的退出码（0 = UAC 通过并已启动；非 0 = 被取消/失败） */
  private launch: { done: boolean; code: number | null } = { done: false, code: null };

  constructor(private readonly opts: StartCaptureOptions) {}

  get pcapFile(): string {
    return path.join(this.opts.dir, 'battle.pcapng');
  }

  get statusFile(): string {
    return path.join(this.opts.dir, 'live-status.json');
  }

  get logFile(): string {
    return path.join(this.opts.dir, 'live-capture.log');
  }

  /** 提权热键桥事件流（由 live-capture.ps1 以管理员权限写入，绕开 UIPI 对提权游戏全屏热键的阻断）。 */
  get hotkeyFile(): string {
    return path.join(this.opts.dir, 'hotkeys.jsonl');
  }

  /** 仅在悬浮层有弹窗/下拉栏/布局解锁态时写此标记，通知提权脚本临时捕获 Escape。 */
  get escFlagFile(): string {
    return path.join(this.opts.dir, 'esc-capture.flag');
  }

  setEscapeCapture(active: boolean): void {
    try {
      if (active) {
        fs.mkdirSync(this.opts.dir, { recursive: true });
        fs.writeFileSync(this.escFlagFile, '1\n', 'utf8');
      } else {
        fs.rmSync(this.escFlagFile, { force: true });
      }
    } catch {
      /* 目录已清理或瞬时冲突时忽略 */
    }
  }

  private get stopFile(): string {
    return path.join(this.opts.dir, 'live.stop');
  }

  /** 提权拉起；不等它跑起来，用 waitRunning 等。 */
  start(): void {
    fs.mkdirSync(this.opts.dir, { recursive: true });
    fs.rmSync(this.stopFile, { force: true });
    const args = [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      this.opts.scriptPath,
      '-Tag',
      this.opts.tag,
      '-Out',
      this.opts.dir,
      '-IfIndex',
      String(this.opts.ifIndex),
      ...(this.opts.ifName ? ['-InterfaceName', this.opts.ifName] : []),
      '-Ports',
      this.opts.ports ?? DEFAULT_BATTLE_PORTS_SPEC,
      ...(this.opts.capturerPath
        ? ['-Capturer', this.opts.capturerPath]
        : this.opts.dumpcapPath
          ? ['-Capturer', this.opts.dumpcapPath]
          : []),
    ];
    const quoted = args.map(quote).join(',');
    const command = `Start-Process -FilePath powershell.exe -Verb RunAs -WindowStyle Hidden -ArgumentList @(${quoted})`;
    const child = spawn('powershell.exe', ['-NoProfile', '-Command', command], {
      windowsHide: true,
      stdio: 'ignore',
    });
    child.on('error', () => {
      this.launch = { done: true, code: -1 };
    });
    child.on('exit', (code) => {
      // UAC 通过时 Start-Process 立刻返回、这个进程马上退出（0）；
      // 用户点了「否」会以非 0 退出，这样就不用干等到超时。
      this.launch = { done: true, code: code ?? -1 };
    });
    this.started = true;
  }

  status(): CaptureStatus {
    try {
      const raw = fs.readFileSync(this.statusFile, 'utf8').replace(/^\uFEFF/, '');
      const j = JSON.parse(raw);
      return { status: j.status ?? 'unknown', detail: j.detail ?? '', pcap: j.pcap ?? null, updatedAt: j.updatedAt ?? null };
    } catch {
      return { status: 'unknown', detail: '', pcap: null, updatedAt: null };
    }
  }

  /**
   * 等状态变成 running。
   * - 提权进程非 0 退出 → UAC 被取消/提权失败，立刻报错（不干等）
   * - UAC 通过但 15 秒还没有状态文件 → 脚本本身没跑起来（参数错/被拦）
   */
  async waitRunning(
    timeoutMs = 60000,
    onStatus?: (st: CaptureStatus) => void,
  ): Promise<CaptureStatus> {
    const began = Date.now();
    let lastDetail = '';
    while (Date.now() - began < timeoutMs) {
      const st = this.status();
      if (st.detail && st.detail !== lastDetail) {
        lastDetail = st.detail;
        onStatus?.(st);
      }
      if (st.status === 'running') return st;
      if (st.status === 'error') throw new Error(st.detail || '抓包启动失败');
      if (st.status === 'stopped') throw new Error(`抓包脚本提前退出：${st.detail || '没有留下原因'}`);

      const noFile = !fs.existsSync(this.statusFile) && !fs.existsSync(this.logFile);
      if (this.launch.done && this.launch.code !== 0 && noFile) {
        throw new Error('管理员授权被取消，或提权失败');
      }
      if (this.launch.done && this.launch.code === 0 && noFile && Date.now() - began > 15000) {
        throw new Error('提权脚本已启动但没写出状态文件（脚本参数或路径有问题）');
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    throw new Error('等待抓包启动超时');
  }

  /** 写停止文件并等抓包进程收尾。 */
  async stop(timeoutMs = 60000): Promise<CaptureStatus> {
    if (!this.started) return this.status();
    try {
      fs.writeFileSync(this.stopFile, `${new Date().toISOString()}\n`, 'utf8');
    } catch {
      /* 目录可能已被删 */
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const st = this.status();
      if (st.status === 'stopped' || st.status === 'error') return st;
      await new Promise((r) => setTimeout(r, 300));
    }
    return this.status();
  }
}
