/**
 * 内置轻量级 Npcap 抓包器（bin/ak-cap.exe）回归测试：
 *  1) findCapturer() 优先命中 builtin 的 bin/ak-cap.exe（无需 Wireshark）；
 *  2) ak-cap.exe --version / -D 与 listInterfaces() 正常枚举 UTF-8 友好网卡名；
 *  3) 真实环回 TCP 流量抓包（含中文路径 pcapng、增量 PcapngTail、l3Of linktype=0、
 *     FlowTracker 切帧 + SYN/FIN 事件、BattleLifecycleDetector 自动开局/结算、--stop-file 优雅退出）。
 */
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const exe = path.join(root, 'bin', 'ak-cap.exe');
const { findCapturer, listInterfaces, npcapPresent } = require('../dist/live/capture');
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

(async () => {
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
