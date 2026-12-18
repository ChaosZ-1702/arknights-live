import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export interface WindowSample {
  exists: boolean; visible: boolean; minimized: boolean; foreground: string;
  x: number; y: number; width: number; height: number;
  client?: { x: number; y: number; width: number; height: number };
  cursor?: { x: number; y: number };
  altDown?: boolean;
  f8Pressed?: boolean;
  f9Pressed?: boolean;
  f10Pressed?: boolean;
  waveTogglePressed?: boolean;
  escPressed?: boolean;
  sidebarFrame?: { outer: { x: number; y: number; width: number; height: number }; visible: { x: number; y: number; width: number; height: number } };
}
export type WatchWindow = (hwnd: string, sample: (data: WindowSample) => void, error: (message: string) => void, sidebarHwnd?: string) => () => void;

/** 单个后台进程持续读窗口位置；不抓帧，也不发送输入。 */
export function watchWindow(script: string, hwnd: string, sample: (data: WindowSample) => void, error: (message: string) => void, sidebarHwnd?: string): () => void {
  if (!/^(?:\d+|0x[0-9a-f]+)$/i.test(hwnd)) throw new Error('无效的游戏窗口句柄');
  if (sidebarHwnd !== undefined && !/^\d+$/.test(sidebarHwnd)) throw new Error('Invalid sidebar handle');
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-WindowHandle', hwnd];
  if (sidebarHwnd) args.push('-SidebarHandle', sidebarHwnd);
  const child = spawn('powershell.exe', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout });
  let stopped = false;
  let detail = '';
  const fail = (message: string): void => {
    if (stopped) return;
    stop();
    error(message);
  };
  const watchdog = setInterval(() => { if (Date.now() - lastSample > 10000) fail('读取游戏窗口超时'); }, 2000);
  let lastSample = Date.now();
  function stop(): void {
    if (stopped) return;
    stopped = true;
    clearInterval(watchdog);
    lines.close();
    child.kill();
  }
  child.stderr.on('data', (chunk: Buffer) => { detail = (detail + chunk.toString('utf8')).slice(-2000); });
  child.on('error', (e) => fail(`窗口跟随启动失败：${e.message}`));
  child.on('exit', (code) => fail(`窗口跟随已停止（${code ?? '?'}）${detail.trim() ? '：' + detail.trim() : ''}`));
  lines.on('line', (line) => {
    if (stopped) return;
    try {
      const data: WindowSample = JSON.parse(line);
      if (typeof data.exists !== 'boolean' || (data.exists &&
        (![data.x, data.y, data.width, data.height].every(Number.isFinite) || typeof data.foreground !== 'string' ||
        typeof data.visible !== 'boolean' || typeof data.minimized !== 'boolean'))) throw new Error('invalid sample');
      lastSample = Date.now();
      sample(data);
      if (!data.exists) stop();
    } catch { fail('读取游戏窗口位置失败'); }
  });
  return stop;
}
