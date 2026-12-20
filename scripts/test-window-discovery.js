// Deterministic game-window discovery checks (using overlay-geometry.ts).
const assert = require('node:assert/strict');
const { isAutoGameWindow, pickAutoGameWindow, scoreAutoGameWindow } = require('../dist/main/overlay-geometry');

const nonGameWindows = [
  { hwnd: '20', title: '明日方舟攻略', className: 'Chrome_WidgetWin_1' },
  { hwnd: '21', title: 'Arknights wiki', className: 'MozillaWindowClass' },
  { hwnd: '22', title: '文档', className: 'Other' },
  { hwnd: '23', title: 'arknights-live', className: 'CabinetWClass' },
  { hwnd: '24', title: 'ArknightsGameData', className: 'CabinetWClass' },
  { hwnd: '25', title: 'PowerShell - C:\\Projects\\arknights-live', className: 'CASCADIA_HOSTING_WINDOW_CLASS' },
  { hwnd: '26', title: '卫戍协议攻略草稿.txt - 记事本', className: 'Notepad' },
  { hwnd: '27', title: 'C:\\Projects\\notes', className: 'OtherCustomApp' },
  { hwnd: '28', title: '对局实时记录 - 明日方舟', className: 'OtherCustomApp' },
  { hwnd: '29', title: '复盘与攻略 - 明日方舟', className: 'OtherCustomApp' },
  { hwnd: '30', title: '', className: 'UnityWndClass' },
  { hwnd: '31', title: '明日方舟启动器', className: 'Qt5QWindowIcon' },
  { hwnd: '32', title: 'Arknights Launcher', className: 'HwndWrapper[Launcher;;123]' },
  { hwnd: '33', title: '明日方舟安装程序', className: '#32770' },
  { hwnd: '34', title: 'Arknights Updater', className: '#32770' },
];

for (const w of nonGameWindows) {
  assert.equal(isAutoGameWindow(w), false, `Must reject non-game window: ${w.title} (${w.className})`);
}

const validGameWindows = [
  { hwnd: '99', title: '明日方舟', className: 'UnityWndClass' },
  { hwnd: '100', title: 'Arknights', className: 'UnityWndClass' },
  { hwnd: '101', title: '明日方舟 - MuMu模拟器', className: 'Qt5156QWindowIcon' },
];

for (const w of validGameWindows) {
  assert.equal(isAutoGameWindow(w), true, `Must accept game window: ${w.title} (${w.className})`);
}

// 优先级选窗：即使非 Unity 同名辅助窗排在前面或在前台，存在 UnityWndClass 时必须优先真游戏主窗
const helper = { hwnd: '100', title: '明日方舟', className: 'CustomSplashWindow' };
const unity = { hwnd: '200', title: '明日方舟', className: 'UnityWndClass' };
const emulator = { hwnd: '300', title: '明日方舟 - MuMu模拟器', className: 'Qt5156QWindowIcon' };

assert.equal(pickAutoGameWindow([helper, unity])?.hwnd, '200', 'UnityWndClass 必须优先于同名非 Unity 窗口');
assert.equal(pickAutoGameWindow([helper, unity], '100')?.hwnd, '200', '即使非 Unity 窗口在前台，仍应优先 UnityWndClass');
assert.equal(pickAutoGameWindow([helper, emulator], '300')?.hwnd, '300', '同为非 Unity 窗口时应优先当前前台游戏窗');
assert.equal(pickAutoGameWindow([emulator])?.hwnd, '300', '无 PC 端时正常选中安卓模拟器窗口');
assert.ok(scoreAutoGameWindow(unity, '200') > scoreAutoGameWindow(helper, '100'));

console.log('PASS game window auto-discovery filters & priority ranking (launchers rejected, UnityWndClass preferred, foreground tie-break)');
