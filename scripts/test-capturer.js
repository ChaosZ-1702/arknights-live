/**
 * 内置轻量级 Npcap 抓包器（bin/ak-cap.exe）回归测试：
 *  1) findCapturer() 优先命中 builtin 的 bin/ak-cap.exe（无需 Wireshark）；
 *  2) ak-cap.exe --version / -D 与 listInterfaces() 正常枚举 UTF-8 友好网卡名；
 *  3) 真实环回 TCP 流量抓包（含中文路径 pcapng、增量 PcapngTail、l3Of linktype=0、
 *     FlowTracker 切帧 + SYN/FIN 事件、BattleLifecycleDetector 自动开局/结算、--stop-file 优雅退出）。
 */
const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const exe = path.join(root, 'bin', 'ak-cap.exe');
const {
  findCapturer,
  listInterfaces,
  npcapPresent,
  quoteWinArg,
  quoteForStartProcess,
} = require('../dist/live/capture');
const { readPcapng } = require('../dist/engine/pcapng');
const { l3Of, tcpOf } = require('../dist/engine/net');
const { FlowTracker } = require('../dist/live/flows');
const { PcapngTail } = require('../dist/live/pcapng-tail');
const { BattleLifecycleDetector } = require('../dist/live/lifecycle');

function makeFrame(msg, body) {
  const b = Buffer.from(body);
  const out = Buffer.alloc(8 + b.length);
  out.writeUInt32BE(b.length, 0);
  out.writeUInt32BE(msg, 4);
  b.copy(out, 8);
  return out;
}

function loadCaptureWithMockSpawn(spawnFn) {
  const file = path.join(root, 'dist', 'live', 'capture.js');
  const local = createRequire(file);
  const mod = { exports: {} };
  const wrapper = vm.runInNewContext(
    '(function(require,module,exports,__dirname){' + fs.readFileSync(file, 'utf8') + '\n})',
    { console, Buffer, process, setTimeout, clearTimeout, setInterval, clearInterval },
  );
  wrapper(
    (name) => (name === 'node:child_process' ? { spawn: spawnFn, spawnSync } : local(name)),
    mod,
    mod.exports,
    path.dirname(file),
  );
  return mod.exports;
}

async function testCaptureLaunchAndFastStop() {
  // A) 引号转义单测 + 真实 PowerShell Start-Process 端到端校验（空格 / $ / 单引号 / 括号 / 中文）
  assert.equal(quoteWinArg('C:\\a b\\'), '"C:\\a b\\\\"');
  assert.equal(quoteForStartProcess("D:\\A's $Game (1)\\test.ps1"), '\'"D:\\A\'\'s $Game (1)\\test.ps1"\'');

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-ps-quote '));
  try {
    const trickyDir = path.join(tmpBase, "测试 空间 (1) $var O'Brien");
    fs.mkdirSync(trickyDir, { recursive: true });
    const echoPs = path.join(trickyDir, 'echo-args.ps1');
    fs.writeFileSync(
      echoPs,
      'param([string]$Out,[string]$Ports,[string]$Capturer)\n' +
        '@{ Out=$Out; Ports=$Ports; Capturer=$Capturer } | ConvertTo-Json -Compress | ' +
        "Set-Content -Path (Join-Path $Out 'args.json') -Encoding UTF8\n",
      'utf8',
    );
    const fakeCap = path.join(trickyDir, 'ak cap.exe');
    const rawArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', echoPs, '-Out', trickyDir, '-Ports', '6000-6009,6100-6109', '-Capturer', fakeCap];
    const cmd = `Start-Process -FilePath powershell.exe -NoNewWindow -Wait -ArgumentList @(${rawArgs.map(quoteForStartProcess).join(',')})`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', cmd], { encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, 0, `Start-Process 传参失败：${r.stderr}`);
    const parsed = JSON.parse(fs.readFileSync(path.join(trickyDir, 'args.json'), 'utf8').replace(/^\uFEFF/, ''));
    assert.equal(parsed.Out, trickyDir);
    assert.equal(parsed.Ports, '6000-6009,6100-6109');
    assert.equal(parsed.Capturer, fakeCap);

    // B) 管理员直启分支（不走 Start-Process -Verb RunAs）+ 子进程未写文件提前退出立即报错
    const spawned = [];
    const { LiveCapture: MockCapture } = loadCaptureWithMockSpawn((bin, args) => {
      const proc = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.killed = false;
      proc.kill = () => { proc.killed = true; };
      spawned.push({ bin, args, proc });
      return proc;
    });

    const dirDirect = path.join(tmpBase, 'direct mode');
    const capDirect = new MockCapture({ dir: dirDirect, tag: 't1', ifIndex: 1, scriptPath: echoPs, elevated: true });
    capDirect.start();
    const sDirect = spawned.at(-1);
    assert.equal(sDirect.bin, 'powershell.exe');
    assert(sDirect.args.includes('-File') && sDirect.args.includes(echoPs), '管理员直启应直接传 -File 给 powershell.exe');
    assert(!sDirect.args.some((a) => /Start-Process/i.test(a)), '管理员直启不应再套 Start-Process -Verb RunAs');
    sDirect.proc.stderr.emit('data', Buffer.from('mock ps boom\n'));
    sDirect.proc.emit('exit', 1);
    await assert.rejects(capDirect.waitRunning(5000), /mock ps boom/);
    const t0 = Date.now();
    await capDirect.stop(60000);
    assert(Date.now() - t0 < 1000, '直启失败后 stop() 不应空等 60 秒');

    // C) 普通态 UAC 被取消（含中文 Windows GBK 编码 stderr）-> 识别为取消授权且无乱码，stop() 立即返回
    const dirCancel = path.join(tmpBase, 'uac cancel');
    const capCancel = new MockCapture({ dir: dirCancel, tag: 't2', ifIndex: 1, scriptPath: echoPs, elevated: false });
    capCancel.start();
    const sCancel = spawned.at(-1);
    assert(sCancel.args.at(-1).includes('-Verb RunAs'), '普通态应通过 Start-Process -Verb RunAs 提权');
    // GBK 编码的 "操作已被用户取消"（验证非 UTF-8 字节流不会乱码漏判）
    const gbkCancel = Buffer.from([0xb2, 0xd9, 0xd7, 0xf7, 0xd2, 0xd1, 0xb1, 0xbb, 0xd3, 0xc3, 0xbb, 0xa7, 0xc8, 0xa1, 0xcf, 0xfb]);
    sCancel.proc.stderr.emit('data', gbkCancel);
    sCancel.proc.emit('exit', 1);
    await assert.rejects(capCancel.waitRunning(5000), /管理员授权被取消/);
    const t1 = Date.now();
    await capCancel.stop(60000);
    assert(Date.now() - t1 < 1000, 'UAC 取消后 stop() 不应空等 60 秒');

    // C2) 非取消的 GBK 中文报错应正常解码为可读中文，绝不出现 U+FFFD 乱码
    const dirGbkErr = path.join(tmpBase, 'gbk err');
    const capGbkErr = new MockCapture({ dir: dirGbkErr, tag: 't2b', ifIndex: 1, scriptPath: echoPs, elevated: false });
    capGbkErr.start();
    const sGbkErr = spawned.at(-1);
    // GBK 编码的 "拒绝访问"
    const gbkDenied = Buffer.from([0xbe, 0xdc, 0xbe, 0xf8, 0xb7, 0xc3, 0xce, 0xca]);
    sGbkErr.proc.stderr.emit('data', gbkDenied);
    sGbkErr.proc.emit('exit', 1);
    await assert.rejects(capGbkErr.waitRunning(5000), /管理员提权失败：拒绝访问/);
    await capGbkErr.stop(60000);

    // D) 普通态 UAC 阻塞挂起（launch 未退出且无文件）-> stop() 立即 kill 拉起进程并返回
    const dirHang = path.join(tmpBase, 'uac hang');
    const capHang = new MockCapture({ dir: dirHang, tag: 't3', ifIndex: 1, scriptPath: echoPs, elevated: false });
    capHang.start();
    const sHang = spawned.at(-1);
    const t2 = Date.now();
    await capHang.stop(60000);
    assert(sHang.proc.killed, 'UAC 挂起时 stop() 应清理仍在等待的拉起进程');
    assert(Date.now() - t2 < 1000, 'UAC 挂起超时后 stop() 不应再空等 60 秒');

    // E) live-capture.ps1 语法校验
    const psCheck = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `$err=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${path.join(root, 'scripts', 'live-capture.ps1').replace(/'/g, "''")}',[ref]$null,[ref]$err); if($err.Count){$err | ForEach-Object{$_.Message}; exit 1}`,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(psCheck.status, 0, `live-capture.ps1 语法错误：${psCheck.stdout} ${psCheck.stderr}`);
    console.log('PASS Start-Process tricky path quoting, elevated direct spawn, fast stop on startup failure, and live-capture.ps1 syntax');
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

(async () => {
  await testCaptureLaunchAndFastStop();
  assert(fs.existsSync(exe), `缺少 ${exe}，请先执行 npm run build:cap`);
  const capInfo = findCapturer(exe);
  assert(capInfo && capInfo.kind === 'builtin' && path.resolve(capInfo.exe) === path.resolve(exe));

  const ver = execFileSync(exe, ['--version'], { encoding: 'utf8' }).trim();
  assert(ver.startsWith('ak-cap 0.1.0'), `意外版本号：${ver}`);
  console.log('PASS builtin capturer found:', ver);

  if (!npcapPresent()) {
    console.log('SKIP live Npcap checks (Npcap not installed on this machine)');
    return;
  }

  const ifaces = await listInterfaces(true, exe);
  assert(ifaces.length > 0, 'ak-cap -D 应至少枚举出 1 张网卡');
  assert(ifaces.some((i) => i.recommended), '应能选出推荐网卡');
  console.log(`PASS ak-cap -D + listInterfaces: ${ifaces.length} interfaces, recommended=${ifaces.find((i) => i.recommended)?.desc}`);

  // 真实环回 TCP 抓包端到端校验（含 Unicode 输出路径 + --stop-file 优雅刷盘退出）
  const loopback = ifaces.find((i) => /loopback/i.test(i.name) || /loopback/i.test(i.desc));
  if (!loopback) {
    console.log('SKIP loopback capture check (Npcap Loopback adapter not enabled)');
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-cap-test-'));
  const pcap = path.join(tmp, '中文路径_battle.pcapng');
  const stopFile = path.join(tmp, 'live.stop');

  const srv = net.createServer((sock) => {
    sock.on('data', () => {
      const f300 = makeFrame(300, Buffer.alloc(24, 1));
      const b302 = Buffer.alloc(16);
      b302[0] = 2; b302[1] = 7; b302[2] = 15; // R15 result
      sock.write(f300);
      sock.end(makeFrame(302, b302));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const child = spawn(exe, [
    '-q',
    '-i', loopback.name,
    '-f', `tcp port ${port}`,
    '-w', pcap,
    '--stop-file', stopFile,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  const exited = new Promise((r) => child.on('exit', (code) => r(code)));

  for (let i = 0; i < 40 && !fs.existsSync(pcap); i++) await new Promise((r) => setTimeout(r, 50));
  if (!fs.existsSync(pcap)) {
    child.kill();
    srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('SKIP loopback capture (Npcap requires elevation):', stderr.trim());
    return;
  }

  const tail = new PcapngTail(pcap);
  const tracker = new FlowTracker(port);
  const lifecycle = new BattleLifecycleDetector({ resultGraceMs: 100, closeAfterResultMs: 50 });
  const frames = [];
  const events = [];

  const cli = net.createConnection({ host: '127.0.0.1', port }, () => {
    cli.resume();
    cli.write(makeFrame(5, Buffer.from('handshake-payload')));
  });
  await new Promise((r) => cli.on('close', r));
  await new Promise((r) => setTimeout(r, 250));

  for (const pkt of tail.readNew()) {
    const ip = l3Of(pkt.linktype, pkt.data);
    const tcp = tcpOf(ip);
    if (!tcp) continue;
    tracker.push({ ts: pkt.ts, src: tcp.src, sport: tcp.sport, dst: tcp.dst, dport: tcp.dport, seq: tcp.seq, flags: tcp.flags, payload: tcp.payload }, frames, events);
  }

  fs.writeFileSync(stopFile, 'stop');
  const code = await exited;
  srv.close();

  assert.equal(code, 0, `ak-cap 退出码应为 0，stderr=${stderr}`);
  const offlinePkts = readPcapng(fs.readFileSync(pcap));
  assert(offlinePkts.length >= 6, `预期至少抓到 6 个 TCP 包，实际 ${offlinePkts.length}`);
  assert(frames.some((f) => f.dir === 'c2s' && f.msg === 5), '应实时解出 c2s:5 握手帧');
  assert(frames.some((f) => f.dir === 's2c' && f.msg === 300), '应实时解出 s2c:300 棋子表帧');
  assert(frames.some((f) => f.dir === 's2c' && f.msg === 302), '应实时解出 s2c:302 结算帧');
  assert(events.some((e) => e.kind === 'syn'), '应捕获 TCP SYN 事件');
  assert(events.some((e) => e.kind === 'fin'), '应捕获 TCP FIN 事件');

  const actions = lifecycle.ingest({
    frames,
    flowEvents: events,
    hadBattleTraffic: true,
    activeFlowCount: tracker.activeFlowCount,
    now: 1000,
  });
  assert(actions.some((a) => a.type === 'start' && a.midJoin === false), '应自动触发正常开局');
  assert(actions.some((a) => a.type === 'ending' && a.reason === 'result'), '应自动触发结算收尾');
  const endActs = lifecycle.tick(1100);
  assert(endActs.some((a) => a.type === 'end' && a.reason === 'result'), '宽限期后应自动结束');

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`PASS real live Npcap loopback capture via 24KB ak-cap.exe (${offlinePkts.length} pkts, ${frames.length} frames, SYN+FIN, clean stop-file exit)`);
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
