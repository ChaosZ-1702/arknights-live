// Deterministic game-window discovery checks (using overlay-geometry.ts).
const assert = require('node:assert/strict');
const { isAutoGameWindow } = require('../dist/main/overlay-geometry');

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

console.log('PASS game window auto-discovery filters (browser/explorer/terminal/IDE rejected, game accepted)');
