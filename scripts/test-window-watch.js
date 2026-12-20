// 用屏幕外的临时 Win32 窗口验证真实位置采样，不移动或操作游戏。
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const path = require('node:path');
const { watchWindow } = require('../dist/live/window-watch');
if (process.platform !== 'win32') { console.log('SKIP Windows-only window probe'); process.exit(0); }
const fixture = `
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DockFixture {
 [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr CreateWindowEx(uint ex,string cls,string name,uint style,int x,int y,int w,int h,IntPtr parent,IntPtr menu,IntPtr instance,IntPtr param);
 [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h,int x,int y,int w,int z,bool repaint);
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int command);
 [DllImport("user32.dll")] public static extern bool DestroyWindow(IntPtr h);
}
'@
[void][DockFixture]::SetThreadDpiAwarenessContext([IntPtr]::new(-4))
$fixtureHandle=[DockFixture]::CreateWindowEx(0x08000080,'STATIC','Codex dock selftest',0x10CF0000,-20000,-20000,800,600,[IntPtr]::Zero,[IntPtr]::Zero,[IntPtr]::Zero,[IntPtr]::Zero)
[void][DockFixture]::ShowWindow($fixtureHandle,4)
if ($fixtureHandle -eq [IntPtr]::Zero) { throw 'Fixture window creation failed' }
try {
 [Console]::WriteLine($fixtureHandle.ToInt64().ToString())
 while ($true) {
  $fixtureCommand=[Console]::ReadLine()
  if ($null -eq $fixtureCommand) { break }
  switch ($fixtureCommand) {
   'move' { [void][DockFixture]::MoveWindow($fixtureHandle,-19000,-18000,920,700,$false) }
   'hide' { [void][DockFixture]::ShowWindow($fixtureHandle,0) }
   'show' { [void][DockFixture]::ShowWindow($fixtureHandle,4) }
   'minimize' { [void][DockFixture]::ShowWindow($fixtureHandle,7) }
   'restore' { [void][DockFixture]::ShowWindow($fixtureHandle,4) }
   'close' { [void][DockFixture]::DestroyWindow($fixtureHandle); $fixtureHandle=[IntPtr]::Zero; return }
  }
 }
} finally { if ($fixtureHandle -ne [IntPtr]::Zero) { [void][DockFixture]::DestroyWindow($fixtureHandle) } }
`;
(async () => {
  const child=spawn('powershell.exe',['-NoProfile','-EncodedCommand',Buffer.from(fixture,'utf16le').toString('base64')],{windowsHide:true,stdio:['pipe','pipe','pipe']});
  const lines=createInterface({input:child.stdout});
  let detail='';child.stderr.on('data',b=>{detail+=b;});
  let stop;
  try {
    const hwnd=await new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>reject(new Error('fixture timeout: '+detail)),12000);
      lines.once('line',line=>{clearTimeout(timeout);resolve(line.trim());});
      child.once('error',reject);
      child.once('exit',code=>{if(code) reject(new Error('fixture exited: '+detail));});
    });
    assert(/^\d+$/.test(hwnd),hwnd);
    let current, problem;
    const checks=[];
    const winHelper = path.resolve(__dirname, '..', 'bin', 'ak-win.exe');
    stop=watchWindow(winHelper,hwnd,s=>{current=s;},e=>{problem=e;},hwnd);
    const waitFor=async(label,predicate)=>{
      const started=Date.now();
      while(Date.now()-started<12000) {
        if(problem) throw new Error(problem);
        if(current&&predicate(current)) {checks.push(label);return current;}
        await new Promise(r=>setTimeout(r,50));
      }
      throw new Error(label+' timeout: '+JSON.stringify(current)+' '+detail);
    };
    const initial=await waitFor('initial',s=>s.exists&&s.visible&&!s.minimized&&s.x<-10000&&s.width>=780&&s.sidebarFrame);
    assert.deepEqual(initial.sidebarFrame.visible,{x:initial.x,y:initial.y,width:initial.width,height:initial.height});
    assert(initial.sidebarFrame.outer.width>=initial.width,'Outer frame should include resize margins');
    child.stdin.write('move\n');await waitFor('move/resize',s=>s.x>-19500&&s.y>-18500&&s.width>=900&&s.height>=680);
    child.stdin.write('hide\n');await waitFor('hide',s=>!s.visible);
    child.stdin.write('show\n');await waitFor('show',s=>s.visible&&!s.minimized);
    child.stdin.write('minimize\n');await waitFor('minimize',s=>s.minimized);
    child.stdin.write('restore\n');await waitFor('restore',s=>s.visible&&!s.minimized&&s.width>=900);
    child.stdin.write('close\n');await waitFor('closed',s=>!s.exists);
    console.log('PASS real Win32 window probe: '+checks.join(', '));
  } finally {
    stop?.();lines.close();child.stdin.end();child.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
