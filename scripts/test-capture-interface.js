const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'arknights-interface-'));
const ethernet = String.raw`\Device\NPF_{3F54C556-5AD1-4AB0-BEB3-30CF9100EFF6}`;
const virtual = String.raw`\Device\NPF_{2465485F-168A-43BB-B03C-920CE3E94FAE}`;
const interfaces = [
  { index: 5, name: virtual, desc: 'vEthernet (Default Switch)', virtual: true, recommended: false },
  { index: 6, name: ethernet, desc: '以太网', ip: '192.168.1.3', virtual: false, recommended: true },
];
function load(relative, mocks, globals = {}) {
  const file = path.join(root, relative), local = createRequire(file), module = { exports: {} };
  const wrapper = vm.runInNewContext('(function(require,module,exports,__dirname){' + fs.readFileSync(file, 'utf8') + '\n})', {
    console, Buffer, process, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {}, ...globals,
  });
  wrapper(name => Object.hasOwn(mocks, name) ? mocks[name] : local(name), module, module.exports, path.dirname(file));
  return module.exports;
}

(async () => {
  const chosen = [], refreshes = [], launches = [];
  const { LiveSession } = load('dist/live/session.js', {
    './capture': {
      npcapPresent: () => true,
      listInterfaces: async force => { refreshes.push(force); return interfaces; },
      LiveCapture: class {
        constructor(options) { this.options = options; chosen.push(options); }
        get pcapFile() { return path.join(this.options.dir, 'battle.pcapng'); }
        start() {}
        async waitRunning() { return { status: 'running' }; }
        async stop() { return { status: 'stopped', pcap: null, detail: '' }; }
      },
    },
    './windows': { WindowGrabber: { open: async () => ({ method: 'mock', close() {} }) } },
  });
  async function check(options, expected) {
    const session = new LiveSession('unused.ps1', temp);
    const status = await session.start({ hwnd: 'mock', title: 'mock', recordsDir: temp, ...options });
    assert.equal(status.phase, 'waiting');
    assert.equal(chosen.at(-1).ifIndex, expected.index);
    assert.equal(chosen.at(-1).ifName, expected.name);
    await session.stop();
  }
  await check({ ifIndex: 5, ifName: ethernet.toLowerCase() }, interfaces[1]);
  await check({}, interfaces[1]);
  await check({ ifIndex: 5 }, interfaces[0]);
  const missing = new LiveSession('unused.ps1', temp), count = chosen.length;
  await assert.rejects(missing.start({ hwnd: 'mock', title: 'mock', recordsDir: temp, ifIndex: 5, ifName: 'removed-device' }), /所选网卡已不可用/);
  assert.equal(chosen.length, count, '网卡消失后不能退回相同序号的另一网卡');
  await missing.stop();
  assert(refreshes.every(force => force === true), '开始监听时刷新枚举缓存');

  const { LiveCapture } = load('dist/live/capture.js', {
    'node:child_process': { spawn: (...args) => { launches.push(args); return new EventEmitter(); } },
  });
  const scriptPath = path.join(root, 'scripts', 'live-capture.ps1');
  new LiveCapture({ dir: temp, tag: 'mock', ifIndex: 6, ifName: ethernet, scriptPath }).start();
  const command = launches.at(-1)[1].at(-1);
  assert(command.includes('-InterfaceName') && command.includes(ethernet), '提权脚本收到设备标识，避免 UAC 等待时序号变化');
  new LiveCapture({ dir: temp, tag: 'mock', ifIndex: 6, scriptPath }).start();
  assert(!launches.at(-1)[1].at(-1).includes('-InterfaceName'), '兼容旧的序号参数');
  console.log('PASS stale interface numbers, stable device identity, explicit/manual selection, missing device, refreshed enumeration and elevated arguments; no live capture started');
})().catch(error => { console.error(error); process.exitCode = 1; });
