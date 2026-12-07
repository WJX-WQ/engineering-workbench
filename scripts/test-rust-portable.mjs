import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, createReadStream, openSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const BASE = 'F:\\EngineeringWorkbench-Portable-Verification';
const TITLE = '工程工作台 Rust Beta';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
const HELP = `Usage: node scripts/test-rust-portable.mjs --exe PATH --core-cli PATH [options]

  --exe PATH          Fresh extracted portable EXE, directly inside a Chinese folder
                      under F:\\EngineeringWorkbench-Portable-Verification\\run-*.
  --core-cli PATH     Explicit debug workbench-core-cli.exe; used ONLY while app is shut.
  --artifacts PATH    Evidence parent outside the run root (default test-results/rust-portable).
  --timeout-ms N      Native readiness deadline, 10000..180000 (default 60000).
  --validate-helper   Compile embedded Win32/UIAutomation helper; no native calls/app launch.
  --help              Print help without creating files or starting processes.

Windows + WebView2. The run-* root must be newly created (within 24 hours), containing
ONLY the extracted Chinese folder. Its data/cache must not exist. Manifest and payload
hashes are checked before launch. This script claims that disposable run root once.
No WORKBENCH_* or WEBVIEW2_* environment variables, CDP, server, global input, clipboard,
or data-directory override. Readiness requires an owned visible Win32 window and visible
UIAutomation names 工作台 and 快捷记账. Both starts must exit normally through WM_CLOSE,
with exit code 0 and every observed owned child gone; forced cleanup never counts as pass.
Offline core API creates a Chinese project, income transaction and UUID PNG voucher.
The entire extracted folder is renamed from Chinese A to Chinese B within that same root,
then relaunched; its owned visible UIAutomation nodes must contain the unique fixture
counterparty before normal close. Offline API responses/attachment hashes must be unchanged.
Retains evidence, process identities, CLI frames, logs, data and the renamed folder.
Does not build, install, publish, download, delete data, or touch existing deliveries.
`;
function options(args) {
  if (args.includes('--help')) { assert.equal(args.length, 1, '--help takes no other arguments'); return { help: true }; }
  const value = { artifacts: resolve('test-results/rust-portable'), timeoutMs: 60000 };
  const names = new Map([['--exe', 'exe'], ['--core-cli', 'coreCli'], ['--artifacts', 'artifacts'], ['--timeout-ms', 'timeoutMs']]);
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const name = args[i]; assert.ok(!seen.has(name), `Duplicate option: ${name}`); seen.add(name);
    if (name === '--validate-helper') { value.validateHelper = true; continue; }
    assert.ok(names.has(name), `Unknown option: ${name}`);
    const argument = args[++i]; assert.ok(argument && !argument.startsWith('--'), `Missing value: ${name}`);
    value[names.get(name)] = name === '--timeout-ms' ? Number(argument) : argument;
  }
  assert.ok(Number.isSafeInteger(value.timeoutMs) && value.timeoutMs >= 10000 && value.timeoutMs <= 180000, 'Invalid timeout');
  if (!value.validateHelper) {
    for (const key of ['exe', 'coreCli']) assert.ok(value[key] && isAbsolute(value[key]), `${key} must be explicit and absolute`);
    assert.equal(basename(value.coreCli).toLowerCase(), 'workbench-core-cli.exe', 'Supply the explicit core diagnostic CLI');
    assert.equal(basename(dirname(value.coreCli)).toLowerCase(), 'debug', 'Supply the debug core CLI');
  } else assert.ok(!value.exe && !value.coreCli, '--validate-helper does not accept executable paths');
  value.artifacts = resolve(value.artifacts); return value;
}

// Handles remain open for the full acceptance run: PID reuse cannot turn a different process
// into an owned process. UIAutomation is read-only; the sole UI operation is targeted WM_CLOSE.
const HELPER = String.raw`param([switch]$ValidateOnly)
$ErrorActionPreference='Stop'
[Console]::InputEncoding=New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)
$wpf=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\WPF'
if(-not (Test-Path -LiteralPath $wpf)) { $wpf=Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\WPF' }
Add-Type -ReferencedAssemblies @((Join-Path $wpf 'UIAutomationClient.dll'),(Join-Path $wpf 'UIAutomationTypes.dll'),(Join-Path $wpf 'WindowsBase.dll'),'System.dll','System.Core.dll') -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;
public sealed class PortableProcess {
  public string group, creationFileTime, executable, parentCreationFileTime;
  public int pid, parentPid; public bool alive; public uint? exitCode;
}
public sealed class PortableWindow {
  public string handle, title, className, owner; public int pid; public bool visible;
}
public static class PortableNative {
  [StructLayout(LayoutKind.Sequential)] struct FT { public uint low,high; public long Ticks { get { return ((long)high<<32)|low; } } }
  sealed class Held { public IntPtr handle; public PortableProcess data; }
  static Dictionary<string,Held> held=new Dictionary<string,Held>();
  delegate bool Callback(IntPtr window,IntPtr argument);
  [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr OpenProcess(uint access,bool inherit,int pid);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetProcessTimes(IntPtr handle,out FT created,out FT exited,out FT kernel,out FT user);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool QueryFullProcessImageName(IntPtr handle,uint flags,StringBuilder image,ref uint size);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle,uint timeout);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr handle,out uint code);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateProcess(IntPtr handle,uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("user32.dll")] static extern bool EnumWindows(Callback callback,IntPtr data);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window,out int pid);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr window,StringBuilder text,int size);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window,StringBuilder text,int size);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window,uint command);
  [DllImport("user32.dll",SetLastError=true)] static extern bool PostMessage(IntPtr window,uint message,IntPtr wparam,IntPtr lparam);
  static string Normal(string p) { return Path.GetFullPath(p.Replace(@"\\?\","")).TrimEnd('\\','/').Replace('/','\\').ToLowerInvariant(); }
  static long Birth(IntPtr handle) { FT c,e,k,u; if(!GetProcessTimes(handle,out c,out e,out k,out u)) throw new Win32Exception(Marshal.GetLastWin32Error()); return c.Ticks; }
  static string Image(IntPtr handle) { StringBuilder b=new StringBuilder(32768); uint n=(uint)b.Capacity; if(!QueryFullProcessImageName(handle,0,b,ref n)) throw new Win32Exception(Marshal.GetLastWin32Error()); return b.ToString(); }
  static Held Guard(string group,int pid) { Held h; if(!held.TryGetValue(group+":"+pid,out h)) throw new Exception("Unregistered identity"); if(Birth(h.handle).ToString(CultureInfo.InvariantCulture)!=h.data.creationFileTime) throw new Exception("Held identity changed"); return h; }
  static PortableProcess Copy(Held h) {
    PortableProcess d=h.data; uint state=WaitForSingleObject(h.handle,0); if(state!=0 && state!=258) throw new Win32Exception(Marshal.GetLastWin32Error());
    return new PortableProcess { group=d.group,pid=d.pid,parentPid=d.parentPid,parentCreationFileTime=d.parentCreationFileTime,creationFileTime=d.creationFileTime,executable=d.executable,alive=state==258,exitCode=state==0 ? (uint?)Exit(h.handle) : null };
  }
  static uint Exit(IntPtr handle) { uint code; if(!GetExitCodeProcess(handle,out code)) throw new Win32Exception(Marshal.GetLastWin32Error()); return code; }
  public static PortableProcess Hold(string group,int pid,string exe,string lowerBound,int parent) {
    Held prior; if(held.TryGetValue(group+":"+pid,out prior)) {
      // Image queries can fail after process exit; the retained handle already owns that image.
      IntPtr probe=OpenProcess(0x101000,false,pid); if(probe==IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
      try { if(Birth(probe).ToString(CultureInfo.InvariantCulture)!=prior.data.creationFileTime) throw new Exception("PID was reused within owned group"); return Copy(prior); } finally { CloseHandle(probe); }
    }
    IntPtr handle=OpenProcess(0x101000,false,pid); if(handle==IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
    try {
      long birth=Birth(handle); string image=Image(handle),parentBirth=null;
      if(!String.IsNullOrEmpty(exe) && Normal(exe)!=Normal(image)) throw new Exception("Executable path mismatch");
      if(!String.IsNullOrEmpty(lowerBound) && birth<long.Parse(lowerBound,CultureInfo.InvariantCulture)) throw new Exception("Process predates launch");
      if(parent!=0) { Held p=Guard(group,parent); FT c,e,k,u; parentBirth=p.data.creationFileTime;
        if(birth<long.Parse(parentBirth,CultureInfo.InvariantCulture)) throw new Exception("Child predates parent");
        if(!GetProcessTimes(p.handle,out c,out e,out k,out u)) throw new Win32Exception(Marshal.GetLastWin32Error());
        if(e.Ticks!=0 && birth>e.Ticks) throw new Exception("Child created after held parent exited");
      }
      Held h=new Held { handle=handle,data=new PortableProcess { group=group,pid=pid,executable=image,creationFileTime=birth.ToString(CultureInfo.InvariantCulture),parentPid=parent,parentCreationFileTime=parentBirth } };
      held.Add(group+":"+pid,h); handle=IntPtr.Zero; return Copy(h);
    } finally { if(handle!=IntPtr.Zero) CloseHandle(handle); }
  }
  public static PortableProcess Read(int pid) { IntPtr h=OpenProcess(0x101000,false,pid); if(h==IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error()); try { return new PortableProcess { pid=pid,creationFileTime=Birth(h).ToString(CultureInfo.InvariantCulture),executable=Image(h),alive=WaitForSingleObject(h,0)==258 }; } finally { CloseHandle(h); } }
  public static PortableProcess[] Group(string group) { List<PortableProcess> a=new List<PortableProcess>(); foreach(Held h in held.Values) if(h.data.group==group) a.Add(Copy(h)); return a.ToArray(); }
  public static PortableProcess Tracked(string group,int pid) { return Copy(Guard(group,pid)); }
  static PortableWindow Window(IntPtr w) { int pid; GetWindowThreadProcessId(w,out pid); StringBuilder t=new StringBuilder(32768),c=new StringBuilder(512); GetWindowText(w,t,t.Capacity); GetClassName(w,c,c.Capacity); return new PortableWindow { handle=w.ToInt64().ToString(CultureInfo.InvariantCulture),pid=pid,title=t.ToString(),className=c.ToString(),owner=GetWindow(w,4).ToInt64().ToString(CultureInfo.InvariantCulture),visible=IsWindowVisible(w) }; }
  public static PortableWindow[] Windows(string group,int pid) { Guard(group,pid); List<PortableWindow> list=new List<PortableWindow>(); EnumWindows(delegate(IntPtr w,IntPtr a) { int actual; GetWindowThreadProcessId(w,out actual); if(actual==pid) list.Add(Window(w)); return true; },IntPtr.Zero); return list.ToArray(); }
  static IntPtr OwnedMainWindow(string group,int pid,string title) { if(!Copy(Guard(group,pid)).alive) throw new Exception("Owned root exited"); List<PortableWindow> matches=new List<PortableWindow>(); foreach(PortableWindow w in Windows(group,pid)) if(w.visible && w.owner=="0" && w.title==title) matches.Add(w); if(matches.Count!=1) throw new Exception("Expected one owned visible main window"); return new IntPtr(long.Parse(matches[0].handle,CultureInfo.InvariantCulture)); }
  static bool Finite(double value) { return !Double.IsNaN(value) && !Double.IsInfinity(value); }
  static double? Coordinate(double value) { return Finite(value) ? (double?)value : null; }
  static bool Visible(AutomationElement.AutomationElementInformation c) { return !c.IsOffscreen && Finite(c.BoundingRectangle.Left) && Finite(c.BoundingRectangle.Top) && Finite(c.BoundingRectangle.Width) && Finite(c.BoundingRectangle.Height) && c.BoundingRectangle.Width>0 && c.BoundingRectangle.Height>0; }
  public static object Inspect(string group,int pid,string title,string[] expectedNames) {
    if(expectedNames==null) expectedNames=new string[0]; IntPtr handle=OwnedMainWindow(group,pid,title); AutomationElement root=AutomationElement.FromHandle(handle); List<object> elements=new List<object>(); bool dashboard=false,quick=false,fixtureVisible=expectedNames.Length==0;
    List<Condition> conditions=new List<Condition> { new PropertyCondition(AutomationElement.NameProperty,"工作台"),new PropertyCondition(AutomationElement.NameProperty,"快捷记账") }; foreach(string name in expectedNames) { if(String.IsNullOrEmpty(name)) throw new Exception("Empty fixture name"); conditions.Add(new PropertyCondition(AutomationElement.NameProperty,name)); }
    AutomationElementCollection matches=root.FindAll(TreeScope.Descendants,new OrCondition(conditions.ToArray()));
    foreach(AutomationElement element in matches) { AutomationElement.AutomationElementInformation c=element.Current; bool visible=Visible(c); bool owned=false; foreach(PortableProcess p in Group(group)) if(p.pid==c.ProcessId && p.alive) owned=true;
      elements.Add(new { name=c.Name,pid=c.ProcessId,visible=visible,owned=owned,controlType=c.ControlType.ProgrammaticName,left=Coordinate(c.BoundingRectangle.Left),top=Coordinate(c.BoundingRectangle.Top),width=Coordinate(c.BoundingRectangle.Width),height=Coordinate(c.BoundingRectangle.Height) });
      if(visible && owned && c.Name=="工作台") dashboard=true; if(visible && owned && c.Name=="快捷记账") quick=true; foreach(string name in expectedNames) if(visible && owned && c.Name==name) fixtureVisible=true;
    }
    return new { window=Window(handle),elements=elements,expectedFixtureNames=expectedNames,fixtureVisible=fixtureVisible,ready=dashboard && quick && fixtureVisible };
  }
  public static object Dump(string group,int pid,string title) {
    IntPtr handle=OwnedMainWindow(group,pid,title); AutomationElement root=AutomationElement.FromHandle(handle); AutomationElementCollection matches=root.FindAll(TreeScope.Descendants,Condition.TrueCondition); List<object> nodes=new List<object>(); PortableProcess[] processes=Group(group);
    for(int i=0;i<matches.Count && i<4000;i++) {
      AutomationElement element=matches[i]; AutomationElement.AutomationElementInformation c=element.Current; bool owned=false; foreach(PortableProcess p in processes) if(p.pid==c.ProcessId && p.alive) owned=true;
      AutomationElement parent=TreeWalker.RawViewWalker.GetParent(element); string parentName=null,parentType=null; int parentPid=0; if(parent!=null) { AutomationElement.AutomationElementInformation pc=parent.Current; parentName=pc.Name; parentType=pc.ControlType.ProgrammaticName; parentPid=pc.ProcessId; }
      nodes.Add(new { index=i,name=c.Name,helpText=c.HelpText,pid=c.ProcessId,owned=owned,offscreen=c.IsOffscreen,controlType=c.ControlType.ProgrammaticName,automationId=c.AutomationId,className=c.ClassName,left=Coordinate(c.BoundingRectangle.Left),top=Coordinate(c.BoundingRectangle.Top),width=Coordinate(c.BoundingRectangle.Width),height=Coordinate(c.BoundingRectangle.Height),parentName=parentName,parentType=parentType,parentPid=parentPid });
    }
    return new { window=Window(handle),total=matches.Count,truncated=matches.Count>4000,nodes=nodes };
  }
  public static object Close(string group,int pid,string title) { IntPtr w=OwnedMainWindow(group,pid,title); PortableWindow before=Window(w); int actual; GetWindowThreadProcessId(w,out actual); if(!IsWindow(w) || actual!=pid || !Copy(Guard(group,pid)).alive) throw new Exception("Main window identity changed"); if(!PostMessage(w,0x0010,IntPtr.Zero,IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error()); return before; }
  public static object Terminate(string group,int pid,string birth) {
    Held owned=Guard(group,pid); if(owned.data.creationFileTime!=birth) throw new Exception("Cleanup identity mismatch"); if(!Copy(owned).alive) return new { pid=pid,alreadyExited=true };
    IntPtr handle=OpenProcess(0x101001,false,pid); if(handle==IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
    try { if(Birth(handle).ToString(CultureInfo.InvariantCulture)!=birth || Normal(Image(handle))!=Normal(owned.data.executable)) throw new Exception("Cleanup PID/birth/path mismatch"); if(!TerminateProcess(handle,123)) throw new Win32Exception(Marshal.GetLastWin32Error()); if(WaitForSingleObject(handle,5000)!=0) throw new Exception("Owned cleanup did not finish"); return new { pid=pid,forced=true,confirmedExited=true }; } finally { CloseHandle(handle); }
  }
  public static void Dispose() { foreach(Held h in held.Values) CloseHandle(h.handle); held.Clear(); }
}
'@
if($ValidateOnly) { [Console]::WriteLine('{"validated":true,"nativeCallsExecuted":false}'); exit 0 }
function Action($r) {
  switch([string]$r.action) {
    'inventory' {
      $name=[IO.Path]::GetFileName([string]$r.exe).Replace("'","''"); $found=@()
      foreach($p in @(Get-CimInstance Win32_Process -Filter "Name = '$name'")) { $found+=@{pid=[int]$p.ProcessId;executable=$p.ExecutablePath;parentPid=[int]$p.ParentProcessId} }; return @{processes=$found}
    }
    'register' {
      $row=Get-CimInstance Win32_Process -Filter ('ProcessId = '+[int]$r.pid)
      if($null -eq $row -or [int]$row.ParentProcessId -ne [int]$r.expectedParent) { throw 'Root parent PID mismatch or root already exited' }
      return [PortableNative]::Hold([string]$r.group,[int]$r.pid,[string]$r.exe,[string]$r.lowerBound,0)
    }
    'tree' {
      $group=[string]$r.group; $rows=@(Get-CimInstance Win32_Process); $queue=New-Object 'System.Collections.Generic.Queue[int]'; $seen=@{}; $warnings=@(); $vanished=@()
      foreach($p in @([PortableNative]::Group($group))) { $queue.Enqueue($p.pid) }
      while($queue.Count -gt 0) { $parent=$queue.Dequeue(); if($seen.ContainsKey($parent)) { continue }; $seen[$parent]=$true
        foreach($row in @($rows | Where-Object { [int]$_.ParentProcessId -eq $parent })) {
          $candidate=[int]$row.ProcessId; if($seen.ContainsKey($candidate)) { continue }
          try { $child=[PortableNative]::Hold($group,$candidate,'','',$parent); $queue.Enqueue($candidate) }
          catch { $inner=$_.Exception; while($null -ne $inner.InnerException) { $inner=$inner.InnerException }; if($inner -is [ComponentModel.Win32Exception] -and ($inner.NativeErrorCode -eq 87 -or $inner.NativeErrorCode -eq 1168)) { $vanished+=$candidate } else { $warnings+=@{pid=$candidate;parentPid=$parent;error=$_.Exception.Message} } }
        }
      }; return @{processes=@([PortableNative]::Group($group));warnings=$warnings;vanishedBeforeRegistration=$vanished}
    }
    'dump' { return [PortableNative]::Dump([string]$r.group,[int]$r.pid,[string]$r.title) }
    'inspect' { return [PortableNative]::Inspect([string]$r.group,[int]$r.pid,[string]$r.title,[string[]]$r.expectedNames) }
    'close' { return [PortableNative]::Close([string]$r.group,[int]$r.pid,[string]$r.title) }
    'terminate' { return [PortableNative]::Terminate([string]$r.group,[int]$r.pid,[string]$r.birth) }
    default { throw 'Unknown portable helper action' }
  }
}
[Console]::WriteLine('{"ready":true}')
try { while($null -ne ($line=[Console]::ReadLine())) { $request=$null; try { $request=$line|ConvertFrom-Json; $result=Action $request; $frame=@{id=$request.id;ok=$true;data=$result} } catch { $frame=@{id=$request.id;ok=$false;error=$_.Exception.Message;details=$_.ScriptStackTrace} }; [Console]::WriteLine((ConvertTo-Json -InputObject $frame -Depth 24 -Compress)) } } finally { [PortableNative]::Dispose() }
`;

const normal = path => resolve(path.replace(/^\\\\\?\\/, '')).replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
const within = (root, path) => normal(root) === normal(path) || normal(path).startsWith(normal(root) + '\\');
const failureJSON = error => ({ name: error?.name || 'Error', message: error?.message || String(error), stack: error?.stack });
const sleep = milliseconds => new Promise(done => setTimeout(done, milliseconds));
let interrupted = false;
const interrupt = () => { interrupted = true; };
async function bounded(promise, milliseconds, label) { let timer; try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out after ${milliseconds}ms`)), milliseconds); })]); } finally { clearTimeout(timer); } }
async function digest(path) { const hash = createHash('sha256'); let bytes = 0; for await (const chunk of createReadStream(path)) { bytes += chunk.length; hash.update(chunk); } return { bytes, sha256: hash.digest('hex') }; }
async function absent(path) { try { await lstat(path); } catch (error) { if (error.code === 'ENOENT') return true; throw error; } return false; }
async function canonical(path) {
  const absolute = resolve(path); let current = absolute;
  for (;;) { const entry = await lstat(current); assert.ok(!entry.isSymbolicLink(), `Link/junction refused: ${current}`); const parent = dirname(current); if (normal(parent) === normal(current)) break; current = parent; }
  assert.equal(normal(await realpath(absolute)), normal(absolute), `Noncanonical path refused: ${absolute}`); return absolute;
}
async function treeWithoutLinks(directory) {
  await canonical(directory);
  for (const entry of await readdir(directory, { withFileTypes: true })) { const path = join(directory, entry.name); const info = await lstat(path); assert.ok(!info.isSymbolicLink(), `Link refused: ${path}`); if (info.isDirectory()) await treeWithoutLinks(path); else { assert.ok(info.isFile(), `Special file refused: ${path}`); assert.equal(info.nlink, 1, `Hardlink refused: ${path}`); } }
}
function cleanEnvironment() {
  const env = { ...process.env }, removed = [];
  for (const key of Object.keys(env)) if (/^(WORKBENCH_.*|WEBVIEW2_.*|NODE_.*|ELECTRON_.*|DB_PATH|UPLOAD_DIR|CLIENT_DIST|PORT|HOST|BUSINESS_TIME_ZONE|VITE_.*|TAURI_.*)$/i.test(key)) { delete env[key]; removed.push(key); }
  return { env, removed: removed.sort() };
}
async function layout(config) {
  const exe = await canonical(config.exe), source = dirname(exe), runRoot = dirname(source);
  assert.equal(normal(dirname(runRoot)), normal(BASE), 'Only the fixed verification base/run-* root is allowed');
  assert.match(basename(runRoot), /^run-[a-zA-Z0-9][a-zA-Z0-9._-]*$/, 'Invalid disposable run root');
  assert.match(basename(source), /[\u3400-\u9fff]/u, 'Extracted A folder must have a Chinese name');
  const rootInfo = await stat(runRoot); assert.ok(Date.now() - rootInfo.birthtimeMs >= -60000 && Date.now() - rootInfo.birthtimeMs <= 24 * 3600000, 'Acceptance root must have been created within 24 hours');
  assert.deepEqual(await readdir(runRoot), [basename(source)], 'Fresh run root must contain ONLY extracted A folder');
  assert.ok(!within(runRoot, config.artifacts) && !within(config.artifacts, runRoot), 'Artifacts must be outside acceptance root');
  assert.equal((await stat(exe)).isFile(), true); assert.equal((await stat(config.coreCli)).isFile(), true); await canonical(config.coreCli);
  assert.ok(!within(runRoot, config.coreCli), 'Core diagnostic CLI must be outside moved tree');
  await treeWithoutLinks(source);
  assert.equal(await absent(join(source, 'data')), true, 'Initial portable data already exists');
  assert.equal(await absent(join(source, 'webview2-cache')), true, 'Initial portable cache already exists');
  const manifest = JSON.parse(await readFile(join(source, 'portable-manifest.json'), 'utf8'));
  assert.equal(manifest.format, 'engineering-workbench-rust-portable'); assert.equal(manifest.identity, 'cn.engineering.workbench.rust.beta');
  assert.ok(Array.isArray(manifest.files)); const files = {};
  assert.deepEqual(manifest.files.map(file => file.file).sort(), [basename(exe), 'portable.flag', '使用说明.txt'].sort());
  assert.deepEqual((await readdir(source)).sort(), [...manifest.files.map(file => file.file), 'portable-manifest.json'].sort());
  for (const file of manifest.files) { assert.equal(file.file, basename(file.file)); const actual = await digest(join(source, file.file)); assert.equal(actual.bytes, file.bytes); assert.equal(actual.sha256, String(file.sha256).toLowerCase()); files[file.file] = actual; }
  files['portable-manifest.json'] = await digest(join(source, 'portable-manifest.json'));
  assert.match(await readFile(join(source, 'portable.flag'), 'utf8'), /^EngineeringWorkbenchRustBeta\r?\n?$/);
  const destination = join(runRoot, '中文迁移B-' + randomUUID());
  assert.equal(normal(dirname(destination)), normal(runRoot)); assert.notEqual(normal(destination), normal(source)); assert.ok(await absent(destination), 'Destination must not exist');
  return { exe, source, destination, runRoot, manifest, files, coreCli: await canonical(config.coreCli), coreCliHash: await digest(config.coreCli) };
}
function startHelper(path, directory, validateOnly) {
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const stderrPath = join(directory, 'helper.stderr.log'), framesPath = join(directory, 'helper.jsonl'); const descriptor = openSync(stderrPath, 'wx'); let child;
  try { child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path, ...(validateOnly ? ['-ValidateOnly'] : [])], { windowsHide: true, env: cleanEnvironment().env, stdio: ['pipe', 'pipe', descriptor] }); } finally { closeSync(descriptor); }
  let fatal, closing = false, serial = 0, validation; const frames = [], pending = new Map(); let resolveReady, rejectReady;
  const ready = new Promise((done, reject) => { resolveReady = done; rejectReady = reject; }); ready.catch(() => {});
  const closed = new Promise(done => child.once('close', (code, signal) => done({ code, signal })));
  function fail(error) { fatal ??= error; rejectReady(error); for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error); } pending.clear(); }
  child.on('error', fail); child.stdin.on('error', fail); child.stdout.on('error', fail);
  const lines = createInterface({ input: child.stdout }); lines.on('error', fail);
  lines.on('line', text => { frames.push({ at: new Date().toISOString(), direction: 'response', text }); try { const frame = JSON.parse(text.replace(/^\uFEFF/, '')); if (frame.ready || frame.validated) { validation = frame; resolveReady(frame); return; } const request = pending.get(frame.id); assert.ok(request, 'Unknown helper response'); pending.delete(frame.id); clearTimeout(request.timer); if (frame.ok) request.resolve(frame.data); else request.reject(Object.assign(new Error(frame.error), { helperDetails: frame.details })); } catch (error) { fail(error); } });
  child.on('exit', (code, signal) => { if ((!closing && !validateOnly) || code !== 0 || signal) fail(new Error(`Helper exited ${code}/${signal}`)); });
  return {
    get failed() { return fatal; }, ready: () => bounded(ready, 30000, 'Helper compilation'),
    call(action, fields = {}) { if (fatal) return Promise.reject(fatal); assert.ok(!closing); const id = ++serial, request = { id, action, ...fields }; frames.push({ at: new Date().toISOString(), direction: 'request', request }); return new Promise((done, reject) => { const timer = setTimeout(() => fail(new Error(`Helper ${action} timeout`)), 30000); pending.set(id, { resolve: done, reject, timer }); child.stdin.write(JSON.stringify(request) + '\n', 'utf8', error => { if (error) fail(error); }); }); },
    async flush() { await writeFile(framesPath, frames.map(frame => JSON.stringify(frame)).join('\n') + '\n', 'utf8'); },
    async close() { closing = true; if (!child.stdin.destroyed) child.stdin.end(); let result; try { result = await bounded(closed, 8000, 'Helper exit'); } catch { child.kill(); result = { ...await bounded(closed, 5000, 'Helper cleanup'), forced: true }; } await this.flush(); return { ...result, validation, stderrPath, framesPath }; },
  };
}
function spawnRecorded(executable, args, cwd, directory, label, pipe = false) {
  const stdoutPath = join(directory, `${label}.stdout.log`), stderrPath = join(directory, `${label}.stderr.log`);
  const output = pipe ? null : openSync(stdoutPath, 'wx'), error = openSync(stderrPath, 'wx'); let child;
  const lowerBound = ((BigInt(Date.now() - 1000) + 11644473600000n) * 10000n).toString();
  const environment = cleanEnvironment();
  try { child = spawn(executable, args, { cwd, env: environment.env, windowsHide: pipe, stdio: [pipe ? 'pipe' : 'ignore', pipe ? 'pipe' : output, error] }); } finally { if (output !== null) closeSync(output); closeSync(error); }
  const stdoutChunks = []; if (pipe) child.stdout.on('data', chunk => stdoutChunks.push(Buffer.from(chunk)));
  const session = { child, stdoutChunks, group: randomUUID(), executable, lowerBound, exited: false, closed: false, registered: false, evidence: { label, executable, args, cwd, startedAt: new Date().toISOString(), removedEnvironmentKeys: environment.removed, stdoutPath, stderrPath, processSamples: [] } };
  session.exit = new Promise((done, reject) => { child.once('error', reject); child.once('close', (code, signal) => { session.exited = true; session.evidence.exit = { code, signal, at: new Date().toISOString() }; done(session.evidence.exit); }); }); session.exit.catch(() => {});
  return session;
}

async function main(config) {
  assert.equal(process.platform, 'win32', 'Windows is required');
  const paths = config.validateHelper ? null : await layout(config);
  await mkdir(config.artifacts, { recursive: true }); await canonical(config.artifacts);
  const directory = await mkdtemp(join(config.artifacts, 'run-')), evidencePath = join(directory, 'evidence.json'), helperPath = join(directory, 'portable-helper.ps1');
  const report = { status: 'running', startedAt: new Date().toISOString(), artifacts: directory, paths, sessions: [], cleanup: [], steps: [] };
  const sessions = []; let helper, primary;
  const save = async () => { await writeFile(evidencePath, JSON.stringify(report, null, 2) + '\n', 'utf8'); await helper?.flush(); };
  const request = (session, action, fields = {}) => helper.call(action, { group: session.group, pid: session.child.pid, ...fields });
  async function register(session) { assert.ok(session.child.pid, 'Spawn did not return a PID'); session.evidence.identity = await request(session, 'register', { exe: session.executable, expectedParent: process.pid, lowerBound: session.lowerBound }); assert.equal(normal(session.evidence.identity.executable), normal(session.executable)); session.registered = true; }
  async function tree(session, strict = true) { const sample = await request(session, 'tree'); session.evidence.processSamples.push({ at: new Date().toISOString(), ...sample }); if (strict) { assert.deepEqual(sample.warnings, [], 'Unable to establish complete owned process tree'); assert.deepEqual(sample.vanishedBeforeRegistration, [], 'Child vanished before its identity could be retained'); } return sample; }
  async function allGone(session, strict = true) { const deadline = Date.now() + 20000; let latest; do { latest = await tree(session, strict); if (latest.processes.every(item => !item.alive)) { session.evidence.finalProcesses = latest.processes; return latest; } await sleep(200); } while (Date.now() < deadline); throw new Error('Owned descendants remained after 20 seconds of natural exit grace'); }
  async function finish(session, desktop) {
    assert.equal(session.closed, false); session.evidence.beforeClose = await tree(session);
    if (desktop) session.evidence.wmClose = await request(session, 'close', { title: TITLE }); else session.child.stdin.end();
    const exit = await bounded(session.exit, 10000, 'Normal root exit'); assert.equal(exit.code, 0, 'Root must exit with code 0'); assert.equal(exit.signal, null); await allGone(session);
    const root = session.evidence.finalProcesses.find(item => item.pid === session.child.pid); assert.equal(root.exitCode, 0, 'Held root handle must report exit code 0');
    session.closed = true; session.evidence.status = 'passed'; session.evidence.finishedAt = new Date().toISOString(); await save();
  }
  async function launch(exe, label, expectedNames = []) {
    assert.deepEqual((await helper.call('inventory', { exe })).processes, [], 'Matching binary name already running; exclusive use required');
    const session = spawnRecorded(exe, [], dirname(exe), directory, label); sessions.push(session); report.sessions.push(session.evidence); session.evidence.expectedFixtureNames = expectedNames; await register(session);
    const deadline = Date.now() + config.timeoutMs; let last;
    do {
      if (interrupted) throw new Error('Interrupted'); assert.equal(session.exited, false, 'App exited before readiness'); await tree(session);
      try { last = await request(session, 'inspect', { title: TITLE, expectedNames }); session.evidence.lastInspection = last; if (last.ready) { if (expectedNames.length) { assert.deepEqual(last.expectedFixtureNames, expectedNames); assert.equal(last.fixtureVisible, true); assert.ok(last.elements.some(node => expectedNames.includes(node.name) && node.visible && node.owned && ['left', 'top', 'width', 'height'].every(key => Number.isFinite(node[key])) && node.width > 0 && node.height > 0), 'Expected fixture must be visible in the owned renderer'); } session.evidence.readiness = { at: new Date().toISOString(), ...last }; await save(); return session; } } catch (error) { session.evidence.lastInspectionError = failureJSON(error); if (helper.failed) throw error; }
      await sleep(250);
    } while (Date.now() < deadline);
    if (expectedNames.length) { try { session.evidence.diagnosticUIA = await request(session, 'dump', { title: TITLE }); await save(); } catch (error) { session.evidence.diagnosticUIAError = failureJSON(error); } }
    throw new Error('Native window/UIAutomation readiness deadline exceeded');
  }
  async function cli(data, label, operation) {
    assert.ok(sessions.filter(item => !item.evidence.label.startsWith('core-')).every(item => item.closed), 'Desktop must be fully shut before core CLI');
    const session = spawnRecorded(paths.coreCli, ['--db', join(data, 'workbench.sqlite'), '--uploads', join(data, 'uploads')], data, directory, `core-${label}`, true);
    sessions.push(session); report.sessions.push(session.evidence); const frames = []; let serial = 0, fatal; const pending = new Map();
    const lines = createInterface({ input: session.child.stdout });
    const fail = error => { fatal ??= error; for (const item of pending.values()) item.reject(error); pending.clear(); };
    session.child.stdin.on('error', fail); session.child.stdout.on('error', fail);
    lines.on('line', text => { frames.push({ direction: 'response', at: new Date().toISOString(), text }); try { const response = JSON.parse(text); const item = pending.get(response.id); assert.ok(item, 'Unexpected core CLI response'); pending.delete(response.id); if (response.ok) item.resolve(response.data); else item.reject(new Error(JSON.stringify(response.error))); } catch (error) { fail(error); } });
    session.exit.then(exit => { if (pending.size) fail(new Error(`Core CLI exited during request: ${JSON.stringify(exit)}`)); }, fail);
    const api = async (method, path, body) => { if (interrupted) throw new Error('Interrupted'); if (fatal) throw fatal; const id = ++serial, frame = { id, method, path, ...(body === undefined ? {} : { body }) }; frames.push({ direction: 'request', at: new Date().toISOString(), frame }); return bounded(new Promise((done, reject) => { pending.set(id, { resolve: done, reject }); session.child.stdin.write(JSON.stringify(frame) + '\n', 'utf8', error => { if (error) fail(error); }); }), 15000, `Core ${method} ${path}`); };
    try { await register(session); await tree(session); const result = await operation(api); await finish(session, false); return result; }
    finally { const path = join(directory, `core-${label}.jsonl`); await writeFile(path, frames.map(frame => JSON.stringify(frame)).join('\n') + '\n', { encoding: 'utf8', flag: 'wx' }); session.evidence.framesPath = path; }
  }
  async function step(name, action) { if (interrupted) throw new Error('Interrupted'); const record = { name, status: 'running', startedAt: new Date().toISOString() }; report.steps.push(record); await save(); try { record.details = await action(); record.status = 'passed'; return record.details; } catch (error) { record.status = 'failed'; record.error = failureJSON(error); throw error; } finally { record.finishedAt = new Date().toISOString(); await save(); } }
  async function verifyPayload(root) { for (const [name, expected] of Object.entries(paths.files)) assert.deepEqual(await digest(join(root, name)), expected, `Payload changed: ${name}`); }
  process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
  try {
    await writeFile(helperPath, '\uFEFF' + HELPER, { encoding: 'utf8', flag: 'wx' }); helper = startHelper(helperPath, directory, config.validateHelper); const ready = await helper.ready();
    if (config.validateHelper) { report.validation = ready; assert.equal(ready.nativeCallsExecuted, false); }
    else {
      await writeFile(join(paths.runRoot, 'portable-acceptance-claim.json'), JSON.stringify({ evidencePath, source: paths.source, destination: paths.destination, startedAt: report.startedAt }, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
      await step('Native first launch, sibling data creation and normal exit', async () => { const session = await launch(paths.exe, 'portable-A'); const data = join(paths.source, 'data'); assert.equal((await stat(join(data, 'workbench.sqlite'))).isFile(), true); await canonical(data); assert.equal((await stat(join(paths.source, 'webview2-cache'))).isDirectory(), true); await finish(session, true); await verifyPayload(paths.source); return { data, database: await digest(join(data, 'workbench.sqlite')), readiness: session.evidence.readiness }; });
      let fixture;
      await step('Offline core API creates Chinese project, income and UUID PNG voucher', async () => {
        const data = join(paths.source, 'data'), uploads = join(data, 'uploads'); await canonical(uploads);
        const file = randomUUID() + '.png'; await writeFile(join(uploads, file), PNG, { flag: 'wx' }); const attachment = await digest(join(uploads, file));
        fixture = await cli(data, 'seed', async api => {
          assert.deepEqual(await api('GET', '/health'), { ok: true }); assert.deepEqual(await api('GET', '/projects'), { total: 0, items: [] });
          const project = await api('POST', '/projects', { name: '便携迁移中文验收工程', location: '隔离中文目录', note: '仅用于可移动目录验收' });
          const counterparty = '便携验收对方' + randomUUID().replaceAll('-', '').slice(0, 12);
          const transaction = await api('POST', '/transactions', { project_id: project.id, date: '2026-12-05', type: 'income', category: '工程款', amount: 12345, counterparty, note: '整体移动后金额与凭证不变', voucher_url: '/uploads/' + file });
          assert.equal(transaction.amount, 12345); assert.equal(transaction.type, 'income'); assert.equal(transaction.counterparty, counterparty); assert.equal(transaction.voucher_url, '/uploads/' + file);
          const snapshot = { projects: await api('GET', '/projects'), transaction: await api('GET', `/transactions/${transaction.id}`), ledger: await api('GET', `/projects/${project.id}/ledger`) };
          const dashboard = await api('GET', '/dashboard'); const rendererTransaction = dashboard.recent_transactions.find(item => item.id === transaction.id); assert.deepEqual(rendererTransaction, snapshot.transaction, 'Dashboard must supply the exact unique fixture to the renderer');
          return { project, transaction, rendererTransaction, snapshot, attachment: { file, url: '/uploads/' + file, ...attachment } };
        });
        assert.deepEqual(await digest(join(uploads, file)), attachment); report.fixture = fixture; return fixture;
      });
      await step('Rename entire disposable Chinese A directory to Chinese B', async () => {
        assert.ok(sessions.every(item => item.closed), 'Every owned process must exit before moving');
        await canonical(paths.runRoot); await canonical(paths.source); await treeWithoutLinks(paths.source); await verifyPayload(paths.source);
        const source = resolve(paths.source), destination = resolve(paths.destination);
        assert.equal(normal(dirname(source)), normal(paths.runRoot)); assert.equal(normal(dirname(destination)), normal(paths.runRoot)); assert.equal(normal(dirname(paths.runRoot)), normal(BASE)); assert.ok(await absent(destination));
        report.rename = { source, destination, checkedAt: new Date().toISOString(), destinationAbsent: true, processShutdownConfirmed: true }; await save();
        assert.equal(interrupted, false, 'Interrupted before directory rename');
        await rename(source, destination); assert.ok(await absent(source)); await canonical(destination); await verifyPayload(destination);
        const data = join(destination, 'data'); assert.deepEqual(await digest(join(data, 'uploads', fixture.attachment.file)), { bytes: fixture.attachment.bytes, sha256: fixture.attachment.sha256 });
        report.rename.completedAt = new Date().toISOString(); return report.rename;
      });
      await step('Native relaunch in Chinese B displays the unique fixture and exits normally', async () => {
        assert.ok(await absent(paths.source), 'Old absolute A path must remain absent'); const exe = join(paths.destination, basename(paths.exe)); const transaction = fixture.rendererTransaction, expectedName = transaction.counterparty;
        assert.match(expectedName, /^便携验收对方[0-9a-f]{12}$/); assert.equal(transaction.type, 'income'); assert.equal(transaction.project_name, fixture.project.name);
        const expectedTitle = `${transaction.project_name} · ${expectedName}`, expectedTDName = `${expectedName} 收入 · ${transaction.category} · ${transaction.project_name}`; const expectedNames = [expectedName, expectedTitle, expectedTDName];
        const session = await launch(exe, 'portable-B', expectedNames); const fixtureNodes = session.evidence.readiness.elements.filter(node => expectedNames.includes(node.name) && node.visible && node.owned && ['left', 'top', 'width', 'height'].every(key => Number.isFinite(node[key])) && node.width > 0 && node.height > 0);
        assert.ok(fixtureNodes.length > 0, 'Moved app renderer did not display the fixture'); session.evidence.renderedFixture = { expectedName, expectedTitle, expectedTDName, expectedNames, window: session.evidence.readiness.window, observedAt: session.evidence.readiness.at, nodes: fixtureNodes };
        session.evidence.diagnosticUIA = await request(session, 'dump', { title: TITLE }); await save(); await finish(session, true); assert.ok(await absent(paths.source), 'App recreated old A path'); await verifyPayload(paths.destination);
        return { readiness: session.evidence.readiness, renderedFixture: session.evidence.renderedFixture, normalExit: session.evidence.exit };
      });
      await step('Offline API and attachment remain identical without Chinese A path', async () => {
        const data = join(paths.destination, 'data'); const actual = await cli(data, 'verify-B', async api => ({ projects: await api('GET', '/projects'), transaction: await api('GET', `/transactions/${fixture.transaction.id}`), ledger: await api('GET', `/projects/${fixture.project.id}/ledger`) }));
        assert.deepEqual(actual, fixture.snapshot); const attachment = await digest(join(data, 'uploads', fixture.attachment.file)); assert.deepEqual(attachment, { bytes: fixture.attachment.bytes, sha256: fixture.attachment.sha256 }); assert.ok(await absent(paths.source)); await treeWithoutLinks(paths.destination); await verifyPayload(paths.destination);
        report.retainedPortableDirectory = paths.destination; return { snapshot: actual, attachment, oldAbsolutePathAbsent: true };
      });
    }
  } catch (error) { primary = error; report.error = failureJSON(error); }
  finally {
    // Cleanup is always reported as failure evidence. It cannot upgrade a failed normal exit.
    for (const session of [...sessions].reverse().filter(item => !item.closed)) {
      const cleanup = { label: session.evidence.label, status: 'failed', actions: [] }; report.cleanup.push(cleanup); primary ??= new Error('Owned session required failure cleanup');
      try {
        if (!session.registered && session.child.pid && !session.exited) await register(session);
        if (session.registered) {
          let sample = await tree(session, false);
          if (!session.exited && session.evidence.label.startsWith('portable-')) { try { cleanup.actions.push({ wmClose: await request(session, 'close', { title: TITLE }) }); await bounded(session.exit, 5000, 'Failure WM_CLOSE exit'); } catch (error) { cleanup.closeError = failureJSON(error); } }
          if (!session.exited && session.evidence.label.startsWith('core-')) { session.child.stdin.end(); await bounded(session.exit, 5000, 'Failure CLI EOF exit').catch(error => { cleanup.closeError = failureJSON(error); }); }
          try { sample = await allGone(session, false); cleanup.naturalExitGrace = { milliseconds: 20000, allGone: true }; } catch (error) { cleanup.naturalExitGrace = { milliseconds: 20000, allGone: false, error: failureJSON(error) }; sample = await tree(session, false); }
          for (const process of [...sample.processes].reverse().filter(item => item.alive)) cleanup.actions.push(await request(session, 'terminate', { pid: process.pid, birth: process.creationFileTime }));
          cleanup.final = await tree(session, false); assert.ok(cleanup.final.processes.every(item => !item.alive), 'Cleanup left owned process running');
        } else if (!session.exited) throw new Error('Cannot safely clean unregistered root; inspect spawn PID evidence');
      } catch (error) { cleanup.error = failureJSON(error); }
    }
    if (helper) { try { report.helperExit = await helper.close(); assert.equal(report.helperExit.code, 0); assert.equal(report.helperExit.signal, null); assert.ok(!report.helperExit.forced); assert.ok(!helper.failed, 'Helper reported a protocol/process failure'); } catch (error) { primary ??= error; report.helperShutdownError = failureJSON(error); } }
    for (const session of sessions.filter(item => item.evidence.label.startsWith('core-'))) await writeFile(session.evidence.stdoutPath, Buffer.concat(session.stdoutChunks), { flag: 'wx' });
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
    if (interrupted) primary ??= new Error('Interrupted'); report.status = primary ? 'failed' : 'passed'; report.finishedAt = new Date().toISOString();
    await writeFile(evidencePath, JSON.stringify(report, null, 2) + '\n', 'utf8'); console.log(JSON.stringify({ status: report.status, evidencePath, artifacts: directory, retainedPortableDirectory: report.retainedPortableDirectory }, null, 2));
  }
  if (primary) throw primary;
}
try { const config = options(process.argv.slice(2)); if (config.help) console.log(HELP); else await main(config); }
catch (error) { console.error(error?.stack || error); process.exitCode = 1; }
