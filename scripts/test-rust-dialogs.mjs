#!/usr/bin/env node
/** Real Tauri folder-picker acceptance. Never run concurrently with another Beta. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, createReadStream, openSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const HELP = `Usage: node scripts/test-rust-dialogs.mjs --exe PATH [options]

  --exe PATH          Explicit Tauri EXE; never built, copied, or substituted.
  --artifacts PATH    Evidence parent (default test-results/rust-dialogs).
  --data-root PATH    Existing parent for a NEW isolated run (default OS temp).
  --today YYYY-MM-DD  Initial ledger test date (default 2026-12-05).
  --timeout-ms N      Startup/picker deadline 10000..180000 (default 60000).
  --validate-helper   Compile embedded Win32/UIAutomation helper; no EXE/window calls.
  --help              Print usage without creating files or starting processes.

Windows + WebView2, Node >=22.12 and this checkout's @playwright/test are required.
Requires exclusive Beta use: an existing matching binary/name causes refusal.
Only the supplied EXE is launched, against NEW Unicode source/empty-target ledgers.
Clicks the real Data/Backup page, operates ONLY an owned PID/create-time-verified
#32770 folder picker, and uses UIAutomation Value/Invoke or targeted Win32 messages.
No global keyboard/mouse, clipboard, external attachment opens, or existing data.
Covers backup/import cancellation, manifest/SQLite/attachment verification, reload,
exact imported business data, and rejection of a second import into the nonempty ledger.
An unrecognized native control layout fails with its control inventory; no guessing.
Retains JSON, helper/proc logs, screenshots, ledgers, profiles and backups. Does not delete.
`;
const BACKUP_TITLE = '选择备份保存位置';
const IMPORT_TITLE = '选择旧版“立即备份”生成的备份文件夹（仅导入空账本）';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
const UPLOAD = /^\/uploads\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(png|jpg|webp|pdf)$/;
const TABLES = ['projects', 'suppliers', 'contracts', 'contract_payments', 'transactions', 'material_prices'];

function options(args) {
  const result = { artifacts: 'test-results/rust-dialogs', dataRoot: tmpdir(), today: '2026-12-05', timeoutMs: 60000 };
  const flags = { '--exe': 'exe', '--artifacts': 'artifacts', '--data-root': 'dataRoot', '--today': 'today', '--timeout-ms': 'timeoutMs' };
  for (let index = 0; index < args.length; index++) {
    const key = args[index];
    if (key === '--help' || key === '-h') return { help: true };
    if (key === '--validate-helper') { result.validateHelper = true; continue; }
    if (!flags[key]) throw new Error(`Unknown argument: ${key}`);
    const value = args[++index];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${key}`);
    result[flags[key]] = value;
  }
  if (!result.exe && !result.validateHelper) throw new Error('Supply --exe PATH, or --validate-helper for compilation only');
  result.timeoutMs = Number(result.timeoutMs);
  if (!Number.isInteger(result.timeoutMs) || result.timeoutMs < 10000 || result.timeoutMs > 180000) throw new Error('Invalid --timeout-ms');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(result.today) || new Date(`${result.today}T12:00:00Z`).toISOString().slice(0, 10) !== result.today) throw new Error('Invalid --today');
  if (result.exe) result.exe = resolve(result.exe);
  result.artifacts = resolve(result.artifacts); result.dataRoot = resolve(result.dataRoot);
  return result;
}

// Runs in a dedicated STA Windows PowerShell process. Held process handles prevent
// PID reuse; each destructive action checks creation FILETIME again on that handle.
const WINDOWS_HELPER = String.raw`param([switch]$ValidateOnly, [string]$AllowedRoot)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$wpf = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\WPF'
if (-not (Test-Path -LiteralPath $wpf)) { $wpf = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\WPF' }
$references = @((Join-Path $wpf 'UIAutomationClient.dll'), (Join-Path $wpf 'UIAutomationTypes.dll'), (Join-Path $wpf 'WindowsBase.dll'), 'System.dll', 'System.Core.dll')
Add-Type -ReferencedAssemblies $references -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
public sealed class DialogProcess {
  public int pid, rootPid, parentPid; public string creationFileTime, startedAtUtc, executable, parentCreationFileTime;
  public bool alive; public uint? exitCode;
}
public sealed class DialogWindow {
  public string handle, title, className, ownerHandle; public int pid, controlId; public bool visible, enabled;
}
public sealed class DialogControl {
  public string name, automationId, className, controlType, value, handle, parentIds, error;
  public int pid, controlId; public bool enabled, offscreen, valuePattern, readOnly, invokePattern;
}
public sealed class PickerState {
  public DialogWindow window; public List<DialogControl> controls = new List<DialogControl>(); public string automationError;
}
public static class OwnedDialogNative {
  [StructLayout(LayoutKind.Sequential)] struct FT { public uint Low, High; public long Ticks { get { return ((long)High << 32) | Low; } } }
  sealed class Held { public IntPtr handle; public DialogProcess data; }
  static Dictionary<int,Held> held = new Dictionary<int,Held>();
  public static string AllowedRoot;
  delegate bool EnumCallback(IntPtr window, IntPtr data);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int id);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr process, out FT created, out FT exited, out FT kernel, out FT user);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder text, ref uint size);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr process, uint timeout);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumCallback callback, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumCallback callback, IntPtr data);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out int processId);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsChild(IntPtr parent, IntPtr child);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr window, int id);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window, uint command);
  [DllImport("user32.dll", SetLastError=true)] static extern bool PostMessage(IntPtr window, uint message, IntPtr wparam, IntPtr lparam);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wparam, IntPtr lparam, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, EntryPoint="SendMessageTimeoutW", SetLastError=true)] static extern IntPtr SendTextTimeout(IntPtr window, uint message, IntPtr wparam, string text, uint flags, uint timeout, out IntPtr result);
  static string Normal(string path) { return Path.GetFullPath(path.Replace(@"\\?\", "")).TrimEnd('\\','/').Replace('/','\\').ToLowerInvariant(); }
  static long Birth(IntPtr handle) { FT c,e,k,u; if (!GetProcessTimes(handle,out c,out e,out k,out u)) throw new Win32Exception(Marshal.GetLastWin32Error()); return c.Ticks; }
  static string Image(IntPtr handle) { StringBuilder text = new StringBuilder(32768); uint size = (uint)text.Capacity; if (!QueryFullProcessImageName(handle,0,text,ref size)) throw new Win32Exception(Marshal.GetLastWin32Error()); return text.ToString(); }
  static DialogProcess Copy(Held item) {
    DialogProcess d=item.data; uint code; bool live=WaitForSingleObject(item.handle,0)==258;
    return new DialogProcess { pid=d.pid,rootPid=d.rootPid,parentPid=d.parentPid,creationFileTime=d.creationFileTime,startedAtUtc=d.startedAtUtc,executable=d.executable,parentCreationFileTime=d.parentCreationFileTime,alive=live,exitCode=(!live && GetExitCodeProcess(item.handle,out code)) ? (uint?)code : null };
  }
  static Held Guard(int pid) { Held item; if (!held.TryGetValue(pid,out item)) throw new Exception("Unregistered process identity"); if (Birth(item.handle).ToString(CultureInfo.InvariantCulture)!=item.data.creationFileTime) throw new Exception("Held process identity changed"); return item; }
  public static DialogProcess ReadIdentity(int pid) {
    IntPtr handle=OpenProcess(0x101000,false,pid); if(handle==IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
    try { long birth=Birth(handle); return new DialogProcess { pid=pid,creationFileTime=birth.ToString(CultureInfo.InvariantCulture),startedAtUtc=DateTime.FromFileTimeUtc(birth).ToString("o"),executable=Image(handle),alive=WaitForSingleObject(handle,0)==258 }; } finally { CloseHandle(handle); }
  }
  public static DialogProcess Register(int pid,string expectedExe,string expectedBirth,int rootPid,int parentPid,string parentBirth) {
    Held previous; if(held.TryGetValue(pid,out previous)) { if(!String.IsNullOrEmpty(expectedBirth) && previous.data.creationFileTime!=expectedBirth) throw new Exception("Registered PID identity mismatch"); return Copy(previous); }
    IntPtr handle=OpenProcess(0x101000,false,pid); if(handle==IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
    try {
      long birth=Birth(handle); string image=Image(handle);
      if(!String.IsNullOrEmpty(expectedExe) && Normal(expectedExe)!=Normal(image)) throw new Exception("Executable identity mismatch");
      if(!String.IsNullOrEmpty(expectedBirth) && birth.ToString(CultureInfo.InvariantCulture)!=expectedBirth) throw new Exception("Creation-time identity mismatch");
      if(parentPid!=0 && held.ContainsKey(parentPid)) {
        Held parent=Guard(parentPid); FT c,e,k,u;
        if(parent.data.creationFileTime!=parentBirth || birth<long.Parse(parentBirth,CultureInfo.InvariantCulture)) throw new Exception("Parent identity/order mismatch");
        if(!GetProcessTimes(parent.handle,out c,out e,out k,out u)) throw new Win32Exception(Marshal.GetLastWin32Error());
        if(e.Ticks!=0 && birth>e.Ticks) throw new Exception("Child began after parent exit");
      }
      Held item=new Held { handle=handle,data=new DialogProcess { pid=pid,rootPid=rootPid,parentPid=parentPid,parentCreationFileTime=parentBirth,creationFileTime=birth.ToString(CultureInfo.InvariantCulture),startedAtUtc=DateTime.FromFileTimeUtc(birth).ToString("o"),executable=image } };
      held.Add(pid,item); handle=IntPtr.Zero; return Copy(item);
    } finally { if(handle!=IntPtr.Zero) CloseHandle(handle); }
  }
  public static DialogProcess[] Group(int root) { List<DialogProcess> list=new List<DialogProcess>(); foreach(Held item in held.Values) if(item.data.rootPid==root) list.Add(Copy(item)); return list.ToArray(); }
  public static DialogProcess Tracked(int pid) { return Copy(Guard(pid)); }
  public static object Recover(int pid,string exe,string birth,int root,int parent,string parentBirth) {
    DialogProcess actual;
    try { actual=ReadIdentity(pid); } catch(Win32Exception e) { if(e.NativeErrorCode==87 || e.NativeErrorCode==1168) return new { pid=pid,creationFileTime=birth,state="gone" }; throw; }
    if(actual.creationFileTime!=birth) return new { pid=pid,creationFileTime=birth,state="original-exited-pid-reused" };
    return Register(pid,exe,birth,root,parent,parentBirth);
  }
  static DialogWindow Describe(IntPtr window) {
    StringBuilder title=new StringBuilder(32768),kind=new StringBuilder(512); int pid;
    GetWindowThreadProcessId(window,out pid); GetWindowText(window,title,title.Capacity); GetClassName(window,kind,kind.Capacity);
    return new DialogWindow { handle=window.ToInt64().ToString(CultureInfo.InvariantCulture),title=title.ToString(),className=kind.ToString(),pid=pid,controlId=GetDlgCtrlID(window),visible=IsWindowVisible(window),enabled=IsWindowEnabled(window),ownerHandle=GetWindow(window,4).ToInt64().ToString(CultureInfo.InvariantCulture) };
  }
  public static DialogWindow[] Windows(int pid) {
    Guard(pid); List<DialogWindow> list=new List<DialogWindow>();
    EnumWindows(delegate(IntPtr window,IntPtr unused) { int owner; GetWindowThreadProcessId(window,out owner); if(owner==pid) list.Add(Describe(window)); return true; },IntPtr.Zero); return list.ToArray();
  }
  static void ValidatePicker(IntPtr picker,int pid,string title) {
    Held item=Guard(pid); if(item.data.rootPid!=pid || !Copy(item).alive) throw new Exception("Picker operations require a live owned root PID");
    int actual; GetWindowThreadProcessId(picker,out actual); DialogWindow window=Describe(picker);
    if(actual!=pid || !IsWindow(picker) || !window.visible || window.className!="#32770" || window.title!=title) throw new Exception("Owned picker handle/PID/title changed");
  }
  static IntPtr Picker(int pid,string title) {
    if(title!="选择备份保存位置" && title!="选择旧版“立即备份”生成的备份文件夹（仅导入空账本）") throw new Exception("Picker title is not allowlisted");
    Held item=Guard(pid); if(item.data.rootPid!=pid || !Copy(item).alive) throw new Exception("Owned root process exited or is not a root"); IntPtr found=IntPtr.Zero;
    foreach(DialogWindow w in Windows(pid)) if(w.visible && w.className=="#32770" && w.title==title) { if(found!=IntPtr.Zero) throw new Exception("Ambiguous owned picker"); found=new IntPtr(long.Parse(w.handle,CultureInfo.InvariantCulture)); }
    if(found!=IntPtr.Zero) ValidatePicker(found,pid,title); return found;
  }
  static bool Under(IntPtr root,IntPtr child,int pid) { int actual; GetWindowThreadProcessId(child,out actual); return actual==pid && IsWindow(child) && (child==root || IsChild(root,child)); }
  static string Parents(AutomationElement element,int pid) {
    List<string> ids=new List<string>(); AutomationElement parent=element;
    for(int n=0;n<4;n++) { parent=TreeWalker.ControlViewWalker.GetParent(parent); if(parent==null || parent.Current.ProcessId!=pid) break; ids.Add(parent.Current.AutomationId); }
    return String.Join("/",ids.ToArray());
  }
  static DialogControl Control(AutomationElement element,int pid) {
    DialogControl d=new DialogControl();
    try {
      AutomationElement.AutomationElementInformation c=element.Current; d.pid=c.ProcessId; d.name=c.Name; d.automationId=c.AutomationId; d.className=c.ClassName; d.controlType=c.ControlType.ProgrammaticName; d.enabled=c.IsEnabled; d.offscreen=c.IsOffscreen; d.handle=((long)c.NativeWindowHandle).ToString(CultureInfo.InvariantCulture); d.parentIds=Parents(element,pid);
      IntPtr handle=new IntPtr(c.NativeWindowHandle); d.controlId=handle==IntPtr.Zero ? 0 : GetDlgCtrlID(handle);
      object value; if(element.TryGetCurrentPattern(ValuePattern.Pattern,out value)) { ValuePattern p=(ValuePattern)value; d.valuePattern=true; d.readOnly=p.Current.IsReadOnly; d.value=p.Current.Value; }
      object invoke; d.invokePattern=element.TryGetCurrentPattern(InvokePattern.Pattern,out invoke);
    } catch(Exception error) { d.error=error.Message; }
    return d;
  }
  public static PickerState[] Inspect(int pid,string title) {
    List<PickerState> result=new List<PickerState>(); IntPtr picker=Picker(pid,title); if(picker==IntPtr.Zero) return result.ToArray();
    PickerState state=new PickerState { window=Describe(picker) };
    try {
      AutomationElement root=AutomationElement.FromHandle(picker); AutomationElementCollection controls=root.FindAll(TreeScope.Descendants,Condition.TrueCondition);
      for(int n=0;n<controls.Count && n<800;n++) { DialogControl c=Control(controls[n],pid); if(c.pid==pid || c.error!=null) state.controls.Add(c); }
    } catch(Exception error) { state.automationError=error.Message; }
    // Native children are retained even when UIAutomation cannot expose a layout.
    EnumChildWindows(picker,delegate(IntPtr child,IntPtr unused) { if(Under(picker,child,pid)) { DialogWindow c=Describe(child); state.controls.Add(new DialogControl { pid=pid,handle=c.handle,name=c.title,className=c.className,controlId=c.controlId,controlType="Win32Child",enabled=c.enabled,offscreen=!c.visible }); } return true; },IntPtr.Zero);
    result.Add(state); return result.ToArray();
  }
  static void Message(IntPtr window,uint message,IntPtr argument) { IntPtr result; if(SendMessageTimeout(window,message,argument,IntPtr.Zero,2,5000,out result)==IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(),"Targeted window message failed/timed out"); }
  static string CleanLabel(string value) { return (value ?? "").Replace("&","").Trim().TrimEnd(':','：').Trim().ToLowerInvariant(); }
  static AutomationElement Editor(IntPtr picker,int pid) {
    AutomationElement root=AutomationElement.FromHandle(picker); AutomationElementCollection editors=root.FindAll(TreeScope.Descendants,new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Edit));
    AutomationElement best=null; int top=0; bool ambiguous=false;
    for(int n=0;n<editors.Count;n++) {
      DialogControl c=Control(editors[n],pid); if(c.pid!=pid || !c.enabled || c.offscreen || c.error!=null) continue;
      string label=CleanLabel(c.name); if(label.Contains("search") || label.Contains("搜索") || label.Contains("address") || label.Contains("地址")) continue;
      int score=0;
      if((c.parentIds ?? "").IndexOf("FileNameControlHost",StringComparison.OrdinalIgnoreCase)>=0) score=100;
      if(label=="folder" || label=="file name" || label=="文件夹" || label=="文件名") score=Math.Max(score,90);
      if(c.automationId=="1148" || c.automationId=="1152" || (c.automationId=="1001" && (c.parentIds ?? "").Contains("1148"))) score=Math.Max(score,80);
      if(score>top) { top=score; best=editors[n]; ambiguous=false; } else if(score!=0 && score==top) ambiguous=true;
    }
    if(best==null || ambiguous) throw new Exception("No unique recognized owned folder/file-name Edit; inspect the saved control inventory"); return best;
  }
  static void Click(IntPtr picker,int pid,int id) {
    Guard(pid); IntPtr button=GetDlgItem(picker,id);
    if(button!=IntPtr.Zero && Under(picker,button,pid) && IsWindowVisible(button) && IsWindowEnabled(button) && Describe(button).className=="Button") { Message(button,0x00F5,IntPtr.Zero); return; }
    AutomationElement root=AutomationElement.FromHandle(picker); AutomationElementCollection buttons=root.FindAll(TreeScope.Descendants,new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.Button));
    AutomationElement found=null;
    for(int n=0;n<buttons.Count;n++) { DialogControl c=Control(buttons[n],pid); if(c.pid==pid && c.enabled && !c.offscreen && c.invokePattern && (c.automationId==id.ToString(CultureInfo.InvariantCulture) || c.controlId==id)) { if(found!=null) throw new Exception("Ambiguous dialog button"); found=buttons[n]; } }
    if(found==null) throw new Exception("Missing owned dialog button ID "+id); object pattern; if(!found.TryGetCurrentPattern(InvokePattern.Pattern,out pattern)) throw new Exception("Dialog button lacks InvokePattern"); ((InvokePattern)pattern).Invoke();
  }
  static bool CurrentFolderMatches(IntPtr picker,int pid,string path) {
    AutomationElement root=AutomationElement.FromHandle(picker); AutomationElementCollection bars=root.FindAll(TreeScope.Descendants,new PropertyCondition(AutomationElement.ControlTypeProperty,ControlType.ToolBar));
    for(int n=0;n<bars.Count;n++) {
      DialogControl c=Control(bars[n],pid); if(c.pid!=pid || c.error!=null) continue; string text=c.name ?? "";
      foreach(string prefix in new string[] { "Address:","地址:","地址：" }) if(text.StartsWith(prefix,StringComparison.OrdinalIgnoreCase)) { string address=text.Substring(prefix.Length).Trim(); try { if(Path.IsPathRooted(address) && Normal(address)==Normal(path)) return true; } catch {} }
    }
    return false;
  }
  static void SafeFolder(string path) {
    string root=Normal(AllowedRoot),candidate=Normal(path); if(candidate==root || !candidate.StartsWith(root+"\\",StringComparison.Ordinal)) throw new Exception("Selected folder is outside the unique isolated run root");
    DirectoryInfo current=new DirectoryInfo(path); if(!current.Exists) throw new Exception("Selected folder does not exist");
    while(current!=null) { if((current.Attributes & FileAttributes.ReparsePoint)!=0) throw new Exception("Selected folder has a reparse-point ancestor"); if(Normal(current.FullName)==root) return; current=current.Parent; }
    throw new Exception("Cannot establish isolated selection ancestry");
  }
  public static object Choose(int pid,string title,string path) {
    SafeFolder(path); IntPtr picker=Picker(pid,title); if(picker==IntPtr.Zero) throw new Exception("Owned picker not found"); AutomationElement edit=Editor(picker,pid); DialogControl before=Control(edit,pid);
    ValidatePicker(picker,pid,title); if(edit.Current.ProcessId!=pid) throw new Exception("Folder Edit process identity changed");
    object pattern;
    if(edit.TryGetCurrentPattern(ValuePattern.Pattern,out pattern) && !((ValuePattern)pattern).Current.IsReadOnly) ((ValuePattern)pattern).SetValue(path);
    else { IntPtr handle=new IntPtr(long.Parse(before.handle,CultureInfo.InvariantCulture)); if(handle==IntPtr.Zero || !Under(picker,handle,pid) || Describe(handle).className!="Edit") throw new Exception("Folder Edit has no safe setter"); IntPtr result; if(SendTextTimeout(handle,0x000C,IntPtr.Zero,path,2,5000,out result)==IntPtr.Zero) throw new Exception("WM_SETTEXT failed"); }
    DialogControl after=Control(edit,pid); string text=after.value;
    if(text==null && after.handle!="0") text=Describe(new IntPtr(long.Parse(after.handle,CultureInfo.InvariantCulture))).title;
    if(String.IsNullOrEmpty(text) || Normal(text)!=Normal(path)) throw new Exception("Folder Edit readback differs from the requested absolute Unicode path");
    ValidatePicker(picker,pid,title); Click(picker,pid,1); int confirmations=1; bool currentVerified=false; DateTime deadline=DateTime.UtcNow.AddSeconds(3);
    while(DateTime.UtcNow<deadline && IsWindow(picker) && IsWindowVisible(picker)) {
      Thread.Sleep(150); if(!IsWindow(picker) || !IsWindowVisible(picker)) break; ValidatePicker(picker,pid,title);
      if(CurrentFolderMatches(picker,pid,path)) { currentVerified=true; ValidatePicker(picker,pid,title); Click(picker,pid,1); confirmations++; break; }
    }
    return new { pid=pid,creationFileTime=Guard(pid).data.creationFileTime,dialogHandle=picker.ToInt64().ToString(CultureInfo.InvariantCulture),title=title,requestedPath=path,editBefore=before,editAfter=after,method=after.valuePattern ? "UIAutomation.ValuePattern + owned button" : "WM_SETTEXT + owned button",confirmations=confirmations,secondConfirmationCurrentFolderVerified=currentVerified,stillVisible=IsWindow(picker) && IsWindowVisible(picker) };
  }
  public static object Cancel(int pid,string title) { IntPtr picker=Picker(pid,title); if(picker==IntPtr.Zero) throw new Exception("Owned picker not found for Cancel"); Click(picker,pid,2); return new { pid=pid,creationFileTime=Guard(pid).data.creationFileTime,dialogHandle=picker.ToInt64().ToString(CultureInfo.InvariantCulture),title=title,buttonId=2 }; }
  public static object CloseMain(int pid) {
    foreach(DialogWindow window in Windows(pid)) if(window.visible && window.className!="#32770" && window.ownerHandle=="0" && window.title=="工程工作台 Rust Beta") { if(!PostMessage(new IntPtr(long.Parse(window.handle,CultureInfo.InvariantCulture)),0x0010,IntPtr.Zero,IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error()); return window; }
    throw new Exception("Unique owned visible main window not found");
  }
  public static object Terminate(int pid,string birth) {
    Held item=Guard(pid); if(item.data.creationFileTime!=birth) throw new Exception("Termination request creation-time mismatch"); if(!Copy(item).alive) return new { pid=pid,creationFileTime=birth,alreadyExited=true,confirmedExited=true };
    IntPtr handle=OpenProcess(0x101001,false,pid); if(handle==IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
    try { if(Birth(handle).ToString(CultureInfo.InvariantCulture)!=birth) throw new Exception("Termination handle creation-time mismatch"); if(!TerminateProcess(handle,123)) { if(WaitForSingleObject(handle,0)!=0) throw new Win32Exception(Marshal.GetLastWin32Error()); } bool gone=WaitForSingleObject(handle,5000)==0; if(!gone) throw new Exception("Owned process did not exit after termination"); return new { pid=pid,creationFileTime=birth,alreadyExited=false,confirmedExited=gone }; } finally { CloseHandle(handle); }
  }
  public static void Dispose() { foreach(Held item in held.Values) CloseHandle(item.handle); held.Clear(); }
}
'@
if ($ValidateOnly) { [Console]::WriteLine('{"validated":true,"nativeCallsExecuted":false}'); exit 0 }
[OwnedDialogNative]::AllowedRoot = $AllowedRoot
function Action($request) {
  switch ([string]$request.action) {
    'inventory' {
      $base = [IO.Path]::GetFileName([string]$request.exe).Replace("'","''")
      $items = @(); foreach ($row in @(Get-CimInstance Win32_Process -Filter "Name = '$base'")) { try { $items += [OwnedDialogNative]::ReadIdentity([int]$row.ProcessId) } catch { $items += @{pid=[int]$row.ProcessId;name=$row.Name;identityError=$_.Exception.Message} } }
      return @{processes=$items}
    }
    'register' { return [OwnedDialogNative]::Register([int]$request.pid,[string]$request.exe,'',[int]$request.pid,0,'') }
    'recover' {
      $items=@(); foreach ($item in @($request.identities)) { $items += [OwnedDialogNative]::Recover([int]$item.pid,[string]$item.executable,[string]$item.creationFileTime,[int]$item.rootPid,[int]$item.parentPid,[string]$item.parentCreationFileTime) }; return @{processes=$items}
    }
    'tree' {
      $root=[int]$request.pid; $rows=@(Get-CimInstance Win32_Process); $seen=@{}; $queue=New-Object 'System.Collections.Generic.Queue[int]'; $queue.Enqueue($root); $warnings=@()
      foreach($known in @([OwnedDialogNative]::Group($root))) { if($known.pid -ne $root) { $queue.Enqueue($known.pid) } }
      while($queue.Count -gt 0) {
        $parentId=$queue.Dequeue(); if($seen.ContainsKey($parentId)) { continue }; $seen[$parentId]=$true; $parent=[OwnedDialogNative]::Tracked($parentId)
        foreach($row in @($rows | Where-Object { [int]$_.ParentProcessId -eq $parentId })) {
          $candidate=[int]$row.ProcessId; if($seen.ContainsKey($candidate)) { continue }
          try { $child=[OwnedDialogNative]::Register($candidate,'','',$root,$parentId,$parent.creationFileTime); $queue.Enqueue($candidate) } catch { $warnings += @{pid=$candidate;parentPid=$parentId;error=$_.Exception.Message} }
        }
      }
      $listeners=@(); if([int]$request.port -gt 0) { $listeners=@(Get-NetTCPConnection -State Listen -LocalPort ([int]$request.port) -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique) }
      return @{processes=@([OwnedDialogNative]::Group($root));listenerPids=$listeners;warnings=$warnings}
    }
    'status' { return @{processes=@([OwnedDialogNative]::Group([int]$request.pid))} }
    'windows' { return @{windows=@([OwnedDialogNative]::Windows([int]$request.pid))} }
    'inspect' { return @{pickers=@([OwnedDialogNative]::Inspect([int]$request.pid,[string]$request.title));windows=@([OwnedDialogNative]::Windows([int]$request.pid))} }
    'choose' { return [OwnedDialogNative]::Choose([int]$request.pid,[string]$request.title,[string]$request.path) }
    'cancel' { return [OwnedDialogNative]::Cancel([int]$request.pid,[string]$request.title) }
    'close' { return [OwnedDialogNative]::CloseMain([int]$request.pid) }
    'terminate' { return [OwnedDialogNative]::Terminate([int]$request.pid,[string]$request.creationFileTime) }
    default { throw 'Unknown owned-dialog helper action' }
  }
}
[Console]::WriteLine('{"ready":true}')
try {
  while($null -ne ($line=[Console]::ReadLine())) {
    $request=$null
    try { $request=$line | ConvertFrom-Json; $result=Action $request; $frame=@{id=$request.id;ok=$true;data=$result} }
    catch { $frame=@{id=$request.id;ok=$false;error=$_.Exception.Message;details=$_.ScriptStackTrace} }
    [Console]::WriteLine((ConvertTo-Json -InputObject $frame -Depth 24 -Compress))
  }
} finally { [OwnedDialogNative]::Dispose() }
`;

let interrupted = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { interrupted = true; });
const sleep = milliseconds => new Promise(done => setTimeout(done, milliseconds));
const failureJSON = error => ({ name: error?.name || 'Error', message: error?.message || String(error), stack: error?.stack });
const normalized = path => resolve(path.replace(/^\\\\\?\\/, '')).replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
const within = (root, path) => normalized(path) === normalized(root) || normalized(path).startsWith(normalized(root) + '\\');
const digest = async path => { const hash = createHash('sha256'); let bytes = 0; for await (const part of createReadStream(path)) { bytes += part.length; hash.update(part); } return { bytes, sha256: hash.digest('hex') }; };
async function bounded(promise, milliseconds, label) { let timer; try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out after ${milliseconds}ms`)), milliseconds); })]); } finally { clearTimeout(timer); } }
async function poll(operation, label, milliseconds = 15000, allowInterrupted = false) { const end = Date.now() + milliseconds; let last; while (Date.now() < end) { if (interrupted && !allowInterrupted) throw new Error('Interrupted; cleaning up owned processes'); try { const result = await operation(); if (result) return result; } catch (error) { last = error; } await sleep(200); } throw new Error(`${label} timed out${last ? ': ' + last.message : ''}`); }
async function unusedPort() { const server = createServer(); const port = await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => done(server.address().port)); }); await new Promise((done, reject) => server.close(error => error ? reject(error) : done())); return port; }
function validatePNG() {
  const crc = bytes => { let value = 0xffffffff; for (const byte of bytes) { value ^= byte; for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0); } return (value ^ 0xffffffff) >>> 0; };
  for (let offset = 8; offset < PNG.length;) { const size = PNG.readUInt32BE(offset); assert.equal(crc(PNG.subarray(offset + 4, offset + 8 + size)), PNG.readUInt32BE(offset + 8 + size), 'PNG fixture CRC'); offset += 12 + size; }
}

function startHelper(path, allowedRoot, directory, sequence, validateOnly = false) {
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const stderrPath = join(directory, `helper-${sequence}.stderr.log`), framesPath = join(directory, `helper-${sequence}.jsonl`);
  const descriptor = openSync(stderrPath, 'wx'); let child;
  try { child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path, ...(validateOnly ? ['-ValidateOnly'] : ['-AllowedRoot', allowedRoot])], { windowsHide: true, stdio: ['pipe', 'pipe', descriptor] }); }
  finally { closeSync(descriptor); }
  const pending = new Map(); let serial = 0; let fatal; let closing = false; let resolveReady, rejectReady; let validation;
  const frames = []; const ready = new Promise((done, reject) => { resolveReady = done; rejectReady = reject; }); ready.catch(() => {});
  const closed = new Promise(done => child.once('close', (code, signal) => done({ code, signal })));
  const fail = error => { fatal ??= error; rejectReady(error); for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error); } pending.clear(); };
  child.on('error', fail); child.stdin.on('error', fail); child.stdout.on('error', fail);
  const lines = createInterface({ input: child.stdout }); lines.on('error', fail);
  lines.on('line', text => {
    frames.push({ at: new Date().toISOString(), direction: 'response', text });
    try {
      const frame = JSON.parse(text.replace(/^\uFEFF/, ''));
      if (frame.ready === true) { resolveReady(); return; }
      if (frame.validated === true) { validation = frame; resolveReady(); return; }
      const item = pending.get(frame.id); assert.ok(item, 'Unknown helper response'); pending.delete(frame.id); clearTimeout(item.timer);
      if (frame.ok) item.resolve(frame.data); else { const error = new Error(frame.error); error.helperDetails = frame.details; item.reject(error); }
    } catch (error) { fail(error); }
  });
  child.on('exit', (code, signal) => { if (!closing && !validateOnly) fail(new Error(`Owned-dialog helper exited ${code}/${signal}`)); else if (validateOnly && code !== 0) fail(new Error(`Helper compile failed ${code}/${signal}; see ${stderrPath}`)); });
  return {
    child, stderrPath, framesPath, get failed() { return fatal; },
    ready: () => bounded(ready, 30000, 'Owned-dialog helper compilation'),
    call(action, data = {}, timeoutMs = 30000) {
      if (fatal) return Promise.reject(fatal); if (closing) return Promise.reject(new Error('Helper is closing'));
      const id = ++serial; const request = { id, action, ...data }; frames.push({ at: new Date().toISOString(), direction: 'request', request });
      return new Promise((done, reject) => { const timer = setTimeout(() => fail(new Error(`Owned-dialog helper ${action} timed out`)), timeoutMs); pending.set(id, { resolve: done, reject, timer }); child.stdin.write(JSON.stringify(request) + '\n', 'utf8', error => { if (error) fail(error); }); });
    },
    async flush() { await writeFile(framesPath, frames.map(frame => JSON.stringify(frame)).join('\n') + '\n', 'utf8'); },
    async close() {
      closing = true; if (!child.stdin.destroyed) child.stdin.end(); let exit;
      try { exit = await bounded(closed, 8000, 'Helper exit'); } catch { child.kill(); exit = await bounded(closed, 5000, 'Spawn-handle helper termination'); exit.forced = true; }
      await this.flush(); return { ...exit, validation, stderrPath, framesPath };
    },
  };
}

async function main(config) {
  if (process.platform !== 'win32') throw new Error('This native-dialog acceptance script requires Windows');
  validatePNG(); await mkdir(config.artifacts, { recursive: true });
  const directory = await mkdtemp(join(config.artifacts, 'run-'));
  const helperPath = join(directory, 'owned-folder-picker.ps1'); await writeFile(helperPath, '\uFEFF' + WINDOWS_HELPER, 'utf8');
  if (config.validateHelper) {
    const helper = startHelper(helperPath, '', directory, 1, true); let primary;
    try { await helper.ready(); } catch (error) { primary = error; }
    const result = await helper.close(); const report = { status: primary || result.code !== 0 ? 'failed' : 'helper-compile-passed', nativeApplicationExecuted: false, nativeWindowCallsExecuted: false, pngFixtureCRC: 'passed', error: primary && failureJSON(primary), helper: result };
    await writeFile(join(directory, 'validation.json'), JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify({ ...report, artifactDirectory: directory }, null, 2));
    if (primary || result.code !== 0) throw primary || new Error('Helper validation failed'); return;
  }
  assert.equal((await stat(config.exe)).isFile(), true); config.exe = await realpath(config.exe);
  assert.equal((await stat(config.dataRoot)).isDirectory(), true);
  const runRoot = await mkdtemp(join(await realpath(config.dataRoot), 'workbench-native-dialogs-'));
  for (const protectedPath of [resolve(dirname(fileURLToPath(import.meta.url)), '..', 'data'), process.env.APPDATA && join(process.env.APPDATA, 'EngineeringWorkbench', 'data')].filter(Boolean)) assert.ok(!within(protectedPath, runRoot) && !within(runRoot, protectedPath), 'Isolated root overlaps a protected ledger');
  const sourceDirectory = join(runRoot, '中文源账本'), targetDirectory = join(runRoot, '新空目标账本'), backupParent = join(runRoot, '中文备份父目录');
  for (const path of [sourceDirectory, targetDirectory, backupParent]) await mkdir(path);
  const report = { schemaVersion: 1, runId: randomUUID(), startedAt: new Date().toISOString(), status: 'running', config: { ...config, artifacts: directory }, paths: { runRoot, sourceDirectory, targetDirectory, backupParent, helperPath }, runtime: { node: process.version, platform: process.platform, exe: await digest(config.exe) }, restrictions: { exactOwnedPidAndCreationTime: true, onlyOwnedPickerTitles: [BACKUP_TITLE, IMPORT_TITLE], globalInput: false, clipboard: false, externalAttachmentOpen: false, replacementServer: false, existingDataModified: false }, steps: [], sessions: [], pickers: [], screenshots: [], cleanup: [], helperExits: [], limitations: ['CDP screenshots show the WebView, not the native picker. Native controls/handles and each operation are retained separately.', 'Unrecognized native dialog controls fail closed; no global input or speculative button clicks.', 'Extremely short-lived children that exit between process inventories may be unobserved.'] };
  const evidencePath = join(directory, 'evidence.json'); const save = () => writeFile(evidencePath, JSON.stringify(report, null, 2) + '\n');
  const sessions = []; const helpers = []; let helper; let helperNumber = 0; let active; let primary;
  const remember = (session, data) => { for (const item of data.processes || []) if (item.creationFileTime && item.executable) session.identities.set(`${item.pid}:${item.creationFileTime}`, item); return data; };
  async function newHelper() { const item = startHelper(helperPath, runRoot, directory, ++helperNumber); helpers.push(item); await item.ready(); helper = item; return item; }
  async function call(action, session, fields = {}) {
    if (!helper || helper.failed) {
      if (helper) report.helperExits.push(await helper.close().catch(error => ({ error: failureJSON(error) })));
      await newHelper(); const identities = sessions.flatMap(item => [...item.identities.values()]);
      if (identities.length) report.recovery = await helper.call('recover', { identities });
    }
    const value = await helper.call(action, { ...(session ? { pid: session.child.pid } : {}), ...fields });
    if (session && value?.processes) remember(session, value); return value;
  }
  async function step(name, operation) {
    if (interrupted) throw new Error('Interrupted'); const record = { name, startedAt: new Date().toISOString(), status: 'running' }; report.steps.push(record); await save(); console.log(`RUN ${name}`);
    try { const result = await operation(); record.status = 'passed'; if (result !== undefined) record.details = result; console.log(`PASS ${name}`); return result; }
    catch (error) { record.status = 'failed'; record.error = failureJSON(error); if (active?.page && !active.page.isClosed()) await screenshot(active, `failure-${report.steps.length}`).catch(captureError => { record.screenshotError = failureJSON(captureError); }); throw error; }
    finally { record.finishedAt = new Date().toISOString(); await helper?.flush().catch(() => {}); await save(); }
  }
  async function screenshot(session, name) { const path = join(directory, `${String(report.screenshots.length + 1).padStart(2, '0')}-${name}.png`); await session.page.screenshot({ path, fullPage: true, timeout: 10000 }); report.screenshots.push({ path, session: session.name, at: new Date().toISOString() }); return path; }
  async function invoke(session, command, args = null, raw, headers) {
    const record = { at: new Date().toISOString(), command, ...(command === 'api_request' ? { method: args.method, path: args.path } : {}), ...(raw ? { bytes: raw.length, headers } : {}) }; session.evidence.nativeCalls.push(record);
    const result = await bounded(session.page.evaluate(async ({ command, args, raw, headers }) => { try { const body = raw ? Uint8Array.from(atob(raw), value => value.charCodeAt(0)) : args; return { ok: true, value: await window.__TAURI__.core.invoke(command, body ?? undefined, headers ? { headers } : undefined) }; } catch (error) { return { ok: false, error: { status: error?.status, message: error?.error || error?.message || String(error) } }; } }, { command, args, raw: raw?.toString('base64'), headers }), 20000, command);
    record.result = result; assert.equal(result.ok, true, JSON.stringify(result.error)); return result.value;
  }
  const api = (session, method, path, body = null) => invoke(session, 'api_request', { method, path, body });
  async function snapshot(session) {
    const lists = {}; for (const path of ['projects', 'suppliers', 'contracts', 'transactions', 'material-prices']) lists[path] = await api(session, 'GET', '/' + path);
    const contracts = []; for (const row of lists.contracts.items) contracts.push(await api(session, 'GET', `/contracts/${row.id}`));
    const suppliers = []; for (const row of lists.suppliers.items) suppliers.push(await api(session, 'GET', `/suppliers/${row.id}`));
    return { lists, contracts, suppliers };
  }
  async function uploads(path) {
    const result = {}; for (const entry of (await readdir(join(path, 'uploads'), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) { assert.equal(entry.isFile(), true); const item = join(path, 'uploads', entry.name); assert.equal((await lstat(item)).isSymbolicLink(), false); result[entry.name] = await digest(item); } return result;
  }
  async function empty(session) { const data = await snapshot(session); for (const value of Object.values(data.lists)) { assert.equal(value.total, 0); assert.deepEqual(value.items, []); } assert.deepEqual(await uploads(session.directory), {}); return data; }
  async function launch(name, ledgerDirectory) {
    const inventory = await call('inventory', null, { exe: config.exe }); assert.deepEqual(inventory.processes, [], 'Another Beta/matching EXE already exists; exclusive run refused');
    const port = await unusedPort(), stdout = openSync(join(directory, `${name}.stdout.log`), 'wx'), stderr = openSync(join(directory, `${name}.stderr.log`), 'wx');
    const evidence = { name, directory: ledgerDirectory, port, endpoint: `http://127.0.0.1:${port}`, nativeCalls: [], navigations: [], pageErrors: [], console: [], processSnapshots: [], observedIdentities: [] }; report.sessions.push(evidence);
    const launchedAt = Date.now(); let child;
    const environment = { ...process.env };
    for (const key of Object.keys(environment)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|WORKBENCH_.*|WEBVIEW2_.*|DB_PATH|UPLOAD_DIR|CLIENT_DIST|PORT|HOST)$/i.test(key)) delete environment[key];
    const profileDirectory = join(dirname(ledgerDirectory), `.${basename(ledgerDirectory)}-webview2-cache`);
    Object.assign(environment, { WORKBENCH_DATA_DIR: ledgerDirectory, WORKBENCH_TODAY: config.today, WORKBENCH_TEST_CDP_PORT: String(port), WORKBENCH_DISABLE_LEGACY_MIGRATION: '1', BUSINESS_TIME_ZONE: 'Asia/Shanghai', WEBVIEW2_USER_DATA_FOLDER: profileDirectory, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}` });
    evidence.profileDirectory = profileDirectory; evidence.launchEnvironment = Object.fromEntries(Object.entries(environment).filter(([key]) => /^(WORKBENCH_|WEBVIEW2_|BUSINESS_TIME_ZONE$)/i.test(key)));
    try { child = spawn(config.exe, [], { cwd: dirname(config.exe), env: environment, stdio: ['ignore', stdout, stderr], windowsHide: false }); }
    finally { closeSync(stdout); closeSync(stderr); }
    const session = { name, directory: ledgerDirectory, child, evidence, identities: new Map(), closed: false, exited: false }; sessions.push(session); active = session;
    session.exit = new Promise(done => child.once('exit', (code, signal) => { session.exited = true; evidence.exit = { code, signal, at: new Date().toISOString() }; done(evidence.exit); }));
    child.once('error', error => { session.spawnError = error; evidence.spawnError = failureJSON(error); });
    await poll(async () => { if (session.spawnError) throw session.spawnError; const identity = await call('register', session, { exe: config.exe }); assert.ok(new Date(identity.startedAtUtc).getTime() >= launchedAt - 2000); session.identity = identity; evidence.identity = identity; session.identities.set(`${identity.pid}:${identity.creationFileTime}`, identity); return identity; }, 'Exact new process identity', 12000);
    const version = await poll(async () => { if (session.exited) throw new Error(`EXE exited before CDP: ${JSON.stringify(evidence.exit)}`); const tree = await call('tree', session, { port }); evidence.processSnapshots.push({ at: new Date().toISOString(), ...tree }); const owned = new Set(tree.processes.filter(item => item.alive).map(item => item.pid)); if (!tree.listenerPids.length) return; assert.ok(tree.listenerPids.every(pid => owned.has(pid)), 'Startup CDP listener is not owned'); const response = await fetch(`${evidence.endpoint}/json/version`, { signal: AbortSignal.timeout(1500) }); if (!response.ok) return; const value = await response.json(); return value.webSocketDebuggerUrl && value; }, 'Owned WebView2 CDP endpoint', config.timeoutMs);
    const tree = await call('tree', session, { port }), owned = new Set(tree.processes.filter(item => item.alive).map(item => item.pid));
    assert.ok(tree.listenerPids.length > 0 && tree.listenerPids.every(pid => owned.has(pid)), 'CDP listener is outside the exact owned process family');
    const websocket = new URL(version.webSocketDebuggerUrl); assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(websocket.hostname) && Number(websocket.port) === port); evidence.cdp = { version, ownerPids: tree.listenerPids };
    session.browser = await chromium.connectOverCDP(evidence.endpoint, { timeout: 20000 });
    session.page = await poll(async () => session.browser.contexts().flatMap(context => context.pages()).find(page => /^(http:\/\/tauri\.localhost(?:\/|$)|tauri:\/\/localhost(?:\/|$))/.test(page.url())), 'Owned Tauri page', 20000);
    session.page.on('pageerror', error => evidence.pageErrors.push(failureJSON(error))); session.page.on('console', message => evidence.console.push({ type: message.type(), text: message.text() })); session.page.on('framenavigated', frame => { if (frame === session.page.mainFrame()) evidence.navigations.push({ at: new Date().toISOString(), url: frame.url() }); });
    await expect(session.page.getByRole('heading', { name: '工作台', exact: true })).toBeVisible({ timeout: 20000 }); await expect(session.page.getByRole('heading', { name: '快捷记账', exact: true })).toBeVisible({ timeout: 20000 });
    const info = await invoke(session, 'desktop_info'); assert.equal(info.runtime, 'tauri'); assert.equal(info.platform, 'win32'); assert.equal(normalized(info.dataDirectory), normalized(await realpath(ledgerDirectory))); evidence.desktopInfo = info;
    assert.deepEqual(await api(session, 'GET', '/health'), { ok: true }); assert.deepEqual(await session.page.evaluate(() => ({ require: typeof window.require, process: typeof window.process })), { require: 'undefined', process: 'undefined' });
    await empty(session); return session;
  }
  async function settings(session) {
    await session.page.getByRole('link', { name: '数据与备份', exact: true }).click(); await expect(session.page.getByRole('heading', { name: '数据与备份', exact: true })).toBeVisible(); await expect(session.page.getByRole('button', { name: /^立即(?:本地)?备份$/ })).toBeEnabled();
    await expect(session.page.getByText(session.evidence.desktopInfo.dataDirectory, { exact: true })).toBeVisible();
  }
  async function picker(session, title, mode, path) {
    const shellPath = path?.replace(/^\\\\\?\\/, '');
    const evidence = { at: new Date().toISOString(), session: session.name, title, mode, requestedPath: path, shellPath, status: 'running' }; report.pickers.push(evidence); await save();
    try {
      evidence.before = await poll(async () => { const value = await call('inspect', session, { title }); evidence.latestInspection = value; assert.ok(value.pickers.length <= 1, 'Ambiguous native picker'); return value.pickers.length === 1 && value; }, `Owned native picker ${title}`, config.timeoutMs);
      evidence.action = await call(mode === 'cancel' ? 'cancel' : 'choose', session, { title, ...(shellPath ? { path: shellPath } : {}) });
      await poll(async () => { const value = await call('inspect', session, { title }); evidence.after = value; return value.pickers.length === 0; }, 'Owned picker closes', 15000);
      evidence.status = 'passed'; return evidence;
    } catch (error) { evidence.status = 'failed'; evidence.error = failureJSON(error); evidence.failureWindows = await call('windows', session).catch(failure => ({ error: failureJSON(failure) })); throw error; }
    finally { evidence.finishedAt = new Date().toISOString(); await helper?.flush(); await save(); }
  }
  async function upload(session, name, kind) { const value = await invoke(session, 'upload_attachment', null, PNG, { 'x-workbench-kind': kind, 'x-workbench-name': encodeURIComponent(name) }); assert.match(value.url, UPLOAD); assert.equal(value.original_name, name); assert.deepEqual(await readFile(join(session.directory, 'uploads', basename(value.url))), PNG); return value; }
  async function protocol(session, url) {
    const src = `http://workbench-upload.localhost/${basename(url)}`;
    const [response, image] = await Promise.all([session.page.waitForResponse(candidate => candidate.url() === src, { timeout: 12000 }), session.page.evaluate(src => new Promise((done, reject) => { const image = new Image(); const timer = setTimeout(() => reject(new Error('Image decode timeout')), 10000); image.onload = () => { clearTimeout(timer); done({ width: image.naturalWidth, height: image.naturalHeight, src: image.src }); }; image.onerror = () => { clearTimeout(timer); reject(new Error('Native attachment decode failed')); }; image.src = src; }), src)]);
    assert.equal(response.status(), 200); assert.match(response.headers()['content-type'] || '', /image\/png/); assert.deepEqual(await response.body(), PNG); assert.deepEqual(image, { width: 1, height: 1, src }); return { status: response.status(), mime: response.headers()['content-type'], bytes: PNG.length, ...image };
  }
  async function database(path) {
    const header = (await readFile(path)).subarray(0, 16).toString('ascii'); assert.equal(header, 'SQLite format 3\u0000');
    const { DatabaseSync } = await import('node:sqlite'); const db = new DatabaseSync(path, { readOnly: true });
    try { const integrity = db.prepare('PRAGMA integrity_check').all().map(row => Object.values(row)[0]); assert.deepEqual(integrity, ['ok']); const foreignKeys = db.prepare('PRAGMA foreign_key_check').all(); assert.deepEqual(foreignKeys, []); const rows = {}; for (const table of TABLES) rows[table] = db.prepare(`SELECT * FROM ${table} ORDER BY id`).all().map(row => ({ ...row })); return { header, journalMode: db.prepare('PRAGMA journal_mode').get().journal_mode, integrity, foreignKeys, userVersion: db.prepare('PRAGMA user_version').get().user_version, rows }; } finally { db.close(); }
  }
  async function verifyBackup(path, expectedUploads, ids) {
    assert.ok(within(backupParent, path) && normalized(path) !== normalized(backupParent)); assert.match(basename(path), /^工程工作台备份-/);
    const entries = (await readdir(path)).sort(); assert.deepEqual(entries, ['backup-manifest.json', 'uploads', 'workbench.sqlite']);
    const manifest = JSON.parse(await readFile(join(path, 'backup-manifest.json'), 'utf8')); assert.equal(manifest.format, 'engineering-workbench-backup'); assert.equal(manifest.formatVersion, 1); assert.equal(manifest.attachments, 2); assert.equal(manifest.appVersion, active.evidence.desktopInfo.version);
    const files = { 'workbench.sqlite': await digest(join(path, 'workbench.sqlite')) }; const actualUploads = await uploads(path); assert.deepEqual(actualUploads, expectedUploads);
    for (const [name, value] of Object.entries(actualUploads)) files['uploads/' + name] = value;
    assert.deepEqual(Object.keys(manifest.files).sort(), Object.keys(files).sort());
    for (const [name, actual] of Object.entries(files)) { assert.equal(manifest.files[name].bytes, actual.bytes); assert.equal(manifest.files[name].sha256.toLowerCase(), actual.sha256); }
    const db = await database(join(path, 'workbench.sqlite')); assert.equal(db.journalMode, 'delete'); assert.equal(db.userVersion, manifest.schemaVersion); for (const rows of Object.values(db.rows)) assert.equal(rows.length, 1); assert.equal(db.rows.transactions[0].amount, 12345); assert.equal(db.rows.transactions[0].voucher_url, ids.voucher.url); assert.equal(db.rows.contracts[0].attachment_url, ids.attachment.url);
    assert.deepEqual((await readdir(path)).sort(), entries, 'Read-only verification must not create WAL/SHM'); assert.deepEqual(await digest(join(path, 'workbench.sqlite')), files['workbench.sqlite']); return { path, manifest, files, database: db };
  }
  async function close(session) {
    if (session.closed) return; const evidence = { session: session.name, startedAt: new Date().toISOString(), status: 'running', cancelledPickers: [], forced: [], errors: [] }; report.cleanup.push(evidence);
    try {
      if (!session.identity) {
        try { const identity = await call('register', session, { exe: config.exe }); session.identity = identity; session.identities.set(`${identity.pid}:${identity.creationFileTime}`, identity); } catch (error) { if (!session.exited && !session.spawnError) throw error; }
      }
      if (session.identity) {
        try { remember(session, await call('tree', session)); } catch (error) { evidence.errors.push({ phase: 'final-tree', ...failureJSON(error) }); }
        if (!session.exited) {
          for (const title of [BACKUP_TITLE, IMPORT_TITLE]) { try { const state = await call('inspect', session, { title }); if (state.pickers.length === 1) evidence.cancelledPickers.push(await call('cancel', session, { title })); } catch (error) { evidence.errors.push({ phase: 'cancel', ...failureJSON(error) }); } }
          try { evidence.closeMessage = await call('close', session); } catch (error) { evidence.errors.push({ phase: 'graceful-close', ...failureJSON(error) }); }
          await bounded(session.exit, 8000, 'Owned app graceful exit').catch(error => { evidence.gracefulTimeout = failureJSON(error); });
        }
        await poll(async () => { remember(session, await call('tree', session)); const value = await call('status', session); evidence.beforeTermination = value; return value.processes.every(item => !item.alive); }, 'All observed owned processes exit', 5000, true).catch(error => { evidence.exitWait = failureJSON(error); });
        const state = await call('status', session);
        for (const identity of [...state.processes].reverse()) if (identity.alive) {
          try { const result = await call('terminate', session, { pid: identity.pid, creationFileTime: identity.creationFileTime }); if (result.alreadyExited) (evidence.racedNaturalExits ??= []).push(result); else evidence.forced.push(result); }
          catch (error) { evidence.errors.push({ phase: 'terminate', identity, ...failureJSON(error) }); }
        }
        evidence.final = await call('status', session); assert.ok(evidence.final.processes.every(item => !item.alive), 'Owned descendants remain alive');
        if (!session.exited) await bounded(session.exit, 5000, 'Spawn exit event after confirmed native exit');
      }
      if (session.browser) await bounded(session.browser.close(), 5000, 'Disconnect owned CDP').catch(error => { evidence.disconnectError = failureJSON(error); });
      evidence.exit = session.evidence.exit; assert.equal(session.evidence.exit?.code, 0, 'Root EXE must exit normally'); assert.equal(evidence.forced.length, 0, 'Forced cleanup was necessary; inspect evidence'); assert.deepEqual(evidence.errors, []);
      evidence.status = 'passed'; session.closed = true;
    } catch (error) { evidence.status = 'failed'; evidence.error = failureJSON(error); throw error; }
    finally { session.evidence.observedIdentities = [...session.identities.values()]; evidence.finishedAt = new Date().toISOString(); await save(); }
  }

  try {
    await newHelper(); await save(); let source, target; const ids = {}; let expectedBusiness, expectedUploads, backup;
    await step('Launch new Unicode source ledger, verify exact ownership and empty state', async () => { source = await launch('source', sourceDirectory); return source.evidence.desktopInfo; });
    await step('Seed linked Chinese business data and two Chinese-named raw attachments', async () => {
      ids.voucher = await upload(source, '中文 付款凭证.png', 'voucher'); ids.attachment = await upload(source, '中文 合同扫描件.png', 'contract');
      ids.project = await api(source, 'POST', '/projects', { name: '中文备份验收工程', location: '虚构测试地址', note: '仅隔离账本 · 原生文件夹选择框验收' });
      ids.supplier = await api(source, 'POST', '/suppliers', { name: '中文备份材料商', category: '钢材', contact: '测试联系人', is_favorite: 1 });
      ids.contract = await api(source, 'POST', '/contracts', { project_id: ids.project.id, supplier_id: ids.supplier.id, type: 'procurement', number: 'NATIVE-BACKUP-001', name: '中文备份采购合同', counterparty: ids.supplier.name, amount: 50000, sign_date: config.today, start_date: config.today, end_date: config.today, attachment_url: ids.attachment.url });
      // A settled node keeps derived status stable when import reopens Core without its test-day override.
      ids.payment = await api(source, 'POST', `/contracts/${ids.contract.id}/payments`, { name: '中文材料节点', direction: 'payable', amount: 12345, planned_date: config.today });
      ids.transaction = await api(source, 'POST', '/transactions', { project_id: ids.project.id, supplier_id: ids.supplier.id, contract_id: ids.contract.id, payment_id: ids.payment.id, date: config.today, type: 'expense', category: '材料款', amount: 12345, counterparty: ids.supplier.name, note: '中文附件及账务原样恢复', voucher_url: ids.voucher.url });
      ids.price = await api(source, 'POST', '/material-prices', { supplier_id: ids.supplier.id, material_name: '中文螺纹钢', specification: 'HRB400 16mm', unit: '吨', unit_price: 365000, quote_date: config.today, notes: '备份恢复报价' });
      expectedBusiness = await snapshot(source); expectedUploads = await uploads(source.directory); const protocolEvidence = []; for (const item of [ids.voucher, ids.attachment]) protocolEvidence.push(await protocol(source, item.url));
      await settings(source); await screenshot(source, 'seeded-source-data-backup'); return { ids, business: expectedBusiness, uploads: expectedUploads, protocol: protocolEvidence };
    });
    await step('Cancel ONLY the owned backup picker; ledger and destination remain unchanged', async () => {
      await source.page.getByRole('button', { name: /^立即(?:本地)?备份$/ }).click({ noWaitAfter: true }); const action = await picker(source, BACKUP_TITLE, 'cancel'); await expect(source.page.getByRole('status').filter({ hasText: '已取消备份。' })).toBeVisible();
      assert.deepEqual(await snapshot(source), expectedBusiness); assert.deepEqual(await uploads(source.directory), expectedUploads); assert.deepEqual(await readdir(backupParent), []); await screenshot(source, 'backup-cancelled'); return { picker: action, destinationEntries: [] };
    });
    await step('Use owned native folder picker to create a real backup in a new Chinese parent', async () => {
      await source.page.getByRole('button', { name: /^立即(?:本地)?备份$/ }).click({ noWaitAfter: true }); const action = await picker(source, BACKUP_TITLE, 'choose', backupParent);
      const status = source.page.getByRole('status').filter({ hasText: '备份已保存：' }); await expect(status).toBeVisible({ timeout: config.timeoutMs });
      const text = await status.innerText(), path = text.replace(/^备份已保存：/, '').trim(); assert.ok(path); const children = await readdir(backupParent); assert.equal(children.length, 1); assert.equal(normalized(path), normalized(join(backupParent, children[0])));
      backup = await verifyBackup(path, expectedUploads, ids); report.backup = backup; assert.deepEqual(await snapshot(source), expectedBusiness); assert.deepEqual(await uploads(source.directory), expectedUploads); await screenshot(source, 'backup-success'); return { picker: action, uiStatus: text, backup };
    });
    await step('Close source app and confirm every observed owned identity exited', async () => { await close(source); const db = await database(join(source.directory, 'workbench.sqlite')); assert.deepEqual(db.rows, backup.database.rows); return { database: db, cleanup: report.cleanup.at(-1) }; });
    await step('Launch distinct empty Unicode target ledger and verify isolation', async () => { target = await launch('target', targetDirectory); await settings(target); return { info: target.evidence.desktopInfo, empty: await empty(target) }; });
    await step('Cancel ONLY the owned import picker and retain an empty target', async () => {
      const origin = await target.page.evaluate(() => performance.timeOrigin); await target.page.getByRole('button', { name: '导入旧版备份', exact: true }).click({ noWaitAfter: true }); const action = await picker(target, IMPORT_TITLE, 'cancel'); await expect(target.page.getByRole('status').filter({ hasText: '已取消导入。' })).toBeVisible(); await empty(target); assert.equal(await target.page.evaluate(() => performance.timeOrigin), origin); await screenshot(target, 'import-cancelled'); return { picker: action, reloaded: false };
    });
    await step('Import generated backup through the owned native picker and observe real page reload', async () => {
      const origin = await target.page.evaluate(() => performance.timeOrigin); const navigationCount = target.evidence.navigations.length;
      await target.page.getByRole('button', { name: '导入旧版备份', exact: true }).click({ noWaitAfter: true }); const action = await picker(target, IMPORT_TITLE, 'choose', backup.path);
      await target.page.waitForFunction(previous => performance.timeOrigin !== previous, origin, { timeout: config.timeoutMs }); await expect(target.page.getByRole('heading', { name: '数据与备份', exact: true })).toBeVisible(); await expect(target.page.getByRole('button', { name: '导入旧版备份', exact: true })).toBeEnabled();
      const afterOrigin = await target.page.evaluate(() => performance.timeOrigin); assert.notEqual(afterOrigin, origin); assert.ok(target.evidence.navigations.length > navigationCount); const info = await invoke(target, 'desktop_info'); assert.equal(normalized(info.dataDirectory), normalized(target.directory));
      assert.deepEqual(await snapshot(target), expectedBusiness); assert.deepEqual(await uploads(target.directory), expectedUploads); const images = []; for (const item of [ids.voucher, ids.attachment]) images.push(await protocol(target, item.url));
      await screenshot(target, 'import-success-reloaded'); return { picker: action, previousTimeOrigin: origin, currentTimeOrigin: afterOrigin, navigations: target.evidence.navigations.slice(navigationCount), desktopInfo: info, protocol: images };
    });
    await step('Reject import into the now nonempty target without changing data or reloading', async () => {
      const origin = await target.page.evaluate(() => performance.timeOrigin); await target.page.getByRole('button', { name: '导入旧版备份', exact: true }).click({ noWaitAfter: true }); const action = await picker(target, IMPORT_TITLE, 'choose', backup.path);
      const error = target.page.locator('.settings-action-panel .form-error[role="alert"]').filter({ hasText: '只能将旧版备份导入空账本' }); await expect(error).toBeVisible({ timeout: config.timeoutMs }); const text = await error.innerText(); assert.equal(await target.page.evaluate(() => performance.timeOrigin), origin); assert.deepEqual(await snapshot(target), expectedBusiness); assert.deepEqual(await uploads(target.directory), expectedUploads); await screenshot(target, 'nonempty-import-rejected'); return { picker: action, error: text, reloaded: false, businessUnchanged: true, attachmentsUnchanged: true };
    });
    await step('Close imported target, validate SQLite rows and unchanged backup bytes', async () => {
      await close(target); const targetDB = await database(join(target.directory, 'workbench.sqlite')); assert.deepEqual(targetDB.rows, backup.database.rows); assert.deepEqual(await uploads(target.directory), expectedUploads); const retainedBackup = await verifyBackup(backup.path, expectedUploads, ids); assert.deepEqual(retainedBackup, backup);
      for (const session of sessions) assert.deepEqual(session.evidence.pageErrors, [], 'Unexpected renderer errors'); return { targetDatabase: targetDB, backupUnchanged: true, cleanup: report.cleanup.at(-1) };
    });
    report.status = 'passed';
  } catch (error) { primary = error; report.status = 'failed'; report.error = failureJSON(error); }
  finally {
    for (const session of [...sessions].reverse()) if (!session.closed) { try { await close(session); } catch (error) { report.status = 'failed'; report.cleanupErrors ??= []; report.cleanupErrors.push(failureJSON(error)); primary ??= error; } }
    for (const item of helpers) { try { if (item === helper || !item.failed) report.helperExits.push(await item.close()); } catch (error) { report.status = 'failed'; report.helperShutdownErrors ??= []; report.helperShutdownErrors.push(failureJSON(error)); primary ??= error; } }
    report.finishedAt = new Date().toISOString(); await save(); console.log(JSON.stringify({ status: report.status, evidencePath, artifacts: directory, dataRetainedAt: runRoot }, null, 2));
  }
  if (primary || report.status !== 'passed') throw primary || new Error('Native dialog acceptance failed; inspect evidence');
}

try { const config = options(process.argv.slice(2)); if (config.help) console.log(HELP); else await main(config); }
catch (error) { console.error(error?.stack || error); process.exitCode = 1; }
