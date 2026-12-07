#!/usr/bin/env node
/**
 * Same-machine Windows desktop measurements. Only the explicitly supplied EXE is
 * launched. A fresh ledger/profile is retained for first-run + two warm starts.
 * No OS cache flush, backup import, seeded data, production ledger, or global UI
 * input. --help does not launch or write anything. See methodology in the JSON.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, openSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { availableParallelism, cpus, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { chromium } from '@playwright/test';

const HELP = `Usage: node scripts/measure-desktop.mjs --exe PATH --runtime tauri|electron --output FILE.json

  --exe PATH       Required packaged EXE; no implicit target or build command.
  --runtime NAME   Required: tauri or electron.
  --output PATH    Required NEW JSON file. Existing evidence is never replaced.
  --timeout-ms N   Startup deadline, 10000..180000 (default 60000).
  --help           Show help without creating files or starting applications.

Windows only. Requires this checkout's @playwright/test and WebView2 for Tauri.
Performs three starts against ONE new empty ledger/profile: first-run, warm, warm.
First-run does NOT mean OS cold cache: OS caches are neither flushed nor controlled.
Readiness = visible main heading and loaded dashboard, desktop-info IPC and health
IPC/API success, and an owned visible native window. CDP ownership is verified.
The first start alone measures 60 seconds of idle CPU and memory at ~1 Hz, after
normalizing native client size to 1280x800. CPU is sum(process CPU deltas) divided
by wall seconds and logical CPU count. Private working set uses Windows PDH's
Working Set - Private counter, NOT PrivateBytes / PrivateUsage. All raw samples,
units, actual durations, hardware, versions, process identities, and cleanup are
retained. Only exact owned PID + creation-time identities can be terminated.
This script opens no backup/import dialogs and never starts a replacement server.
`;

function options(args) {
  const result = { timeoutMs: 60000 };
  const names = { '--exe': 'exe', '--runtime': 'runtime', '--output': 'output', '--timeout-ms': 'timeoutMs' };
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--help' || key === '-h') return { help: true };
    if (!names[key]) throw new Error(`Unknown argument: ${key}`);
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${key}`);
    result[names[key]] = value;
  }
  if (!result.exe || !result.output || !['tauri', 'electron'].includes(result.runtime)) throw new Error('Provide --exe PATH --runtime tauri|electron --output FILE.json');
  result.timeoutMs = Number(result.timeoutMs);
  if (!Number.isInteger(result.timeoutMs) || result.timeoutMs < 10000 || result.timeoutMs > 180000) throw new Error('--timeout-ms must be an integer from 10000 to 180000');
  result.exe = resolve(result.exe); result.output = resolve(result.output);
  return result;
}

// A persistent helper is initialized BEFORE the timed EXE launch. English PDH
// counter names are supported on localized Windows. Held query handles retain
// CPU accounting for already observed children after they exit. Nothing uses a
// process name/title to terminate, focuses another window, or changes the OS.
const WINDOWS_HELPER = String.raw`param([switch]$ValidateOnly)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
public sealed class DesktopBenchNative : IDisposable {
  [StructLayout(LayoutKind.Sequential)] struct FILETIME { public uint Low, High; public long Value { get { return ((long)High << 32) | Low; } } }
  [StructLayout(LayoutKind.Sequential)] struct MEMORY {
    public uint cb, PageFaultCount; public UIntPtr PeakWorkingSetSize, WorkingSetSize,
    QuotaPeakPagedPoolUsage, QuotaPagedPoolUsage, QuotaPeakNonPagedPoolUsage,
    QuotaNonPagedPoolUsage, PagefileUsage, PeakPagefileUsage, PrivateUsage;
  }
  [StructLayout(LayoutKind.Explicit)] struct COUNTERVALUE { [FieldOffset(0)] public uint Status; [FieldOffset(8)] public long Value; }
  [StructLayout(LayoutKind.Sequential)] struct COUNTERITEM { public IntPtr Name; public COUNTERVALUE Value; }
  sealed class CounterReading { public string Name; public uint Status; public long Value; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct PROCESSENTRY {
    public uint Size, Usage, ProcessId; public UIntPtr Heap; public uint ModuleId, Threads, ParentProcessId; public int BasePriority; public uint Flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string ExeFile;
  }
  public sealed class ProcessRow { public int ProcessId; public int ParentProcessId; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int id);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr handle, out FILETIME created, out FILETIME exited, out FILETIME kernel, out FILETIME user);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr handle, uint code);
  [DllImport("psapi.dll", SetLastError=true)] static extern bool GetProcessMemoryInfo(IntPtr handle, ref MEMORY counters, uint size);
  [DllImport("pdh.dll", CharSet=CharSet.Unicode, EntryPoint="PdhOpenQueryW")] static extern uint PdhOpenQuery(string source, UIntPtr data, out IntPtr query);
  [DllImport("pdh.dll", CharSet=CharSet.Unicode, EntryPoint="PdhAddEnglishCounterW")] static extern uint PdhAddEnglishCounter(IntPtr query, string path, UIntPtr data, out IntPtr counter);
  [DllImport("pdh.dll")] static extern uint PdhCollectQueryData(IntPtr query);
  [DllImport("pdh.dll", CharSet=CharSet.Unicode, EntryPoint="PdhGetFormattedCounterArrayW")] static extern uint PdhGetFormattedCounterArray(IntPtr counter, uint format, ref uint bytes, ref uint count, IntPtr buffer);
  [DllImport("pdh.dll")] static extern uint PdhCloseQuery(IntPtr query);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, EntryPoint="Process32FirstW", SetLastError=true)] static extern bool Process32First(IntPtr snapshot, ref PROCESSENTRY entry);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, EntryPoint="Process32NextW", SetLastError=true)] static extern bool Process32Next(IntPtr snapshot, ref PROCESSENTRY entry);
  [DllImport("iphlpapi.dll")] static extern uint GetExtendedTcpTable(IntPtr table, ref uint bytes, bool ordered, uint family, int tableClass, uint reserved);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr window, out RECT rect);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out RECT rect);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool PostMessage(IntPtr window, uint message, UIntPtr wparam, IntPtr lparam);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr window);
  readonly Dictionary<string, IntPtr> handles = new Dictionary<string, IntPtr>();
  IntPtr query, ids, privateWorkingSets;
  public object LastPrivateWorkingSetEvidence { get; private set; }
  static void Check(uint status, string operation) { if (status != 0) throw new Exception(operation + " failed: 0x" + status.ToString("X8")); }
  static string Created(IntPtr handle) {
    FILETIME created, exited, kernel, user;
    if (!GetProcessTimes(handle, out created, out exited, out kernel, out user)) throw new Win32Exception();
    return DateTime.FromFileTimeUtc(created.Value).ToString("o", CultureInfo.InvariantCulture);
  }
  public void Track(int id, string started) {
    string key = id + ":" + started; if (handles.ContainsKey(key)) return;
    IntPtr handle = OpenProcess(0x101010, false, id); // SYNCHRONIZE + QUERY_LIMITED_INFORMATION + VM_READ
    if (handle == IntPtr.Zero) throw new Win32Exception();
    try { if (Created(handle) != started) throw new Exception("PID creation time changed before tracking"); handles.Add(key, handle); }
    catch { CloseHandle(handle); throw; }
  }
  public bool Alive(int id, string started) { return WaitForSingleObject(handles[id + ":" + started], 0) == 258; }
  public double Cpu(int id, string started) {
    FILETIME created, exited, kernel, user;
    if (!GetProcessTimes(handles[id + ":" + started], out created, out exited, out kernel, out user)) throw new Win32Exception();
    return (kernel.Value + user.Value) / 10000000.0;
  }
  public ulong WorkingSet(int id, string started) {
    MEMORY memory = new MEMORY(); memory.cb = (uint)Marshal.SizeOf(typeof(MEMORY));
    if (!GetProcessMemoryInfo(handles[id + ":" + started], ref memory, memory.cb)) throw new Win32Exception();
    // PrivateUsage is committed private bytes, deliberately NOT reported as private WS.
    return memory.WorkingSetSize.ToUInt64();
  }
  List<CounterReading> Values(IntPtr counter) {
    uint bytes = 0, count = 0;
    uint status = PdhGetFormattedCounterArray(counter, 0x400, ref bytes, ref count, IntPtr.Zero); // PDH_FMT_LARGE
    if (status != 0x800007D2 && status != 0) Check(status, "PDH counter sizing");
    var result = new List<CounterReading>(); if (bytes == 0) return result;
    IntPtr buffer = Marshal.AllocHGlobal((int)bytes);
    try {
      Check(PdhGetFormattedCounterArray(counter, 0x400, ref bytes, ref count, buffer), "PDH counter values");
      int size = Marshal.SizeOf(typeof(COUNTERITEM));
      for (int i = 0; i < count; i++) {
        var item = (COUNTERITEM)Marshal.PtrToStructure(IntPtr.Add(buffer, i * size), typeof(COUNTERITEM));
        result.Add(new CounterReading { Name=Marshal.PtrToStringUni(item.Name), Status=item.Value.Status, Value=item.Value.Value });
      }
      return result;
    } finally { Marshal.FreeHGlobal(buffer); }
  }
  public Dictionary<int,long> PrivateWorkingSets() {
    if (query == IntPtr.Zero) {
      Check(PdhOpenQuery(null, UIntPtr.Zero, out query), "PdhOpenQuery");
      Check(PdhAddEnglishCounter(query, @"\Process(*)\ID Process", UIntPtr.Zero, out ids), "PDH ID Process");
      Check(PdhAddEnglishCounter(query, @"\Process(*)\Working Set - Private", UIntPtr.Zero, out privateWorkingSets), "PDH Working Set - Private");
    }
    Check(PdhCollectQueryData(query), "PDH collect");
    var processIds = Values(ids); var memory = Values(privateWorkingSets); var result = new Dictionary<int,long>();
    if (processIds.Count != memory.Count) throw new Exception("PDH same-query process arrays differ in length");
    // szName repeats for same-named processes; a dictionary keyed only by name loses PIDs.
    // Both counters share one Process(*) query. Preserve every row and validate alignment.
    var names=new HashSet<string>(); int duplicateNameRows=0, invalidRows=0;
    for (int i=0; i<processIds.Count; i++) {
      CounterReading identity=processIds[i], usage=memory[i];
      if (!names.Add(identity.Name)) duplicateNameRows++;
      if (identity.Name != usage.Name) throw new Exception("PDH same-query process arrays differ in instance order");
      if (identity.Status>1 || usage.Status>1 || identity.Value<=0 || identity.Value>Int32.MaxValue) { invalidRows++; continue; }
      int pid=(int)identity.Value; if (result.ContainsKey(pid)) throw new Exception("PDH duplicate process ID " + pid);
      if (usage.Value<0) throw new Exception("PDH negative private working set"); result.Add(pid,usage.Value);
    }
    LastPrivateWorkingSetEvidence=new { idRawRows=processIds.Count, privateWorkingSetRawRows=memory.Count, duplicateInstanceNameRows=duplicateNameRows, pairedRows=processIds.Count, invalidOrNonProcessRows=invalidRows, mappedProcessIds=result.Count, instanceOrderValidated=true };
    return result;
  }
  public ProcessRow[] ProcessSnapshot() {
    IntPtr snapshot=CreateToolhelp32Snapshot(2,0); if (snapshot==new IntPtr(-1)) throw new Win32Exception();
    try {
      var result=new List<ProcessRow>(); PROCESSENTRY entry=new PROCESSENTRY(); entry.Size=(uint)Marshal.SizeOf(typeof(PROCESSENTRY));
      if (!Process32First(snapshot,ref entry)) throw new Win32Exception();
      do { if (entry.ProcessId>0 && entry.ProcessId<=Int32.MaxValue) result.Add(new ProcessRow { ProcessId=(int)entry.ProcessId, ParentProcessId=(int)entry.ParentProcessId }); } while(Process32Next(snapshot,ref entry));
      if (Marshal.GetLastWin32Error()!=18) throw new Win32Exception(); return result.ToArray();
    } finally { CloseHandle(snapshot); }
  }
  public int[] ListenerPids(int port) {
    var result=new HashSet<int>();
    foreach(uint family in new uint[] {2,23}) {
      uint bytes=0; uint status=GetExtendedTcpTable(IntPtr.Zero,ref bytes,false,family,3,0); if (status!=122 && status!=0) Check(status,"TCP listener table sizing");
      bool collected=false;
      for (int attempt=0; attempt<3 && !collected; attempt++) {
        IntPtr buffer=Marshal.AllocHGlobal((int)bytes);
        try {
          status=GetExtendedTcpTable(buffer,ref bytes,false,family,3,0); if (status==122) continue; Check(status,"TCP listener table");
          int count=Marshal.ReadInt32(buffer), stride=family==2?24:56, portOffset=family==2?8:20, pidOffset=family==2?20:52;
          if (count<0 || 4L+(long)count*stride>bytes) throw new Exception("TCP listener table bounds invalid");
          for (int i=0; i<count; i++) {
            IntPtr row=IntPtr.Add(buffer,4+i*stride); int encoded=Marshal.ReadInt32(row,portOffset), localPort=((encoded&255)<<8)|((encoded>>8)&255);
            if (localPort==port) { int pid=Marshal.ReadInt32(row,pidOffset); if (pid<=0) throw new Exception("TCP listener PID invalid"); result.Add(pid); }
          }
          collected=true;
        } finally { Marshal.FreeHGlobal(buffer); }
      }
      if (!collected) throw new Exception("TCP listener table kept changing size");
    }
    var owners=new int[result.Count]; result.CopyTo(owners); Array.Sort(owners); return owners;
  }
  public static bool TerminateOwned(int id, string started) {
    IntPtr handle = OpenProcess(0x101001, false, id); // same handle validates identity AND terminates
    if (handle == IntPtr.Zero) { if (Marshal.GetLastWin32Error() == 87) return false; throw new Win32Exception(); }
    try {
      if (Created(handle) != started) throw new Exception("PID reused; refusing termination");
      if (WaitForSingleObject(handle, 0) != 258) return false;
      if (!TerminateProcess(handle, 1)) throw new Win32Exception(); return true;
    } finally { CloseHandle(handle); }
  }
  public void Dispose() { foreach (var handle in handles.Values) CloseHandle(handle); handles.Clear(); if (query != IntPtr.Zero) { PdhCloseQuery(query); query = IntPtr.Zero; } }
}
'@
if ($ValidateOnly) { @{validated=$true;nativeCallsExecuted=$false} | ConvertTo-Json -Compress; exit 0 }
[void][DesktopBenchNative]::SetProcessDPIAware()
[void][DesktopBenchNative]::SetThreadDpiAwarenessContext([IntPtr](-4))
$native = New-Object DesktopBenchNative
$owned = @{}
function Identity([int]$TargetId) {
  $entry = Get-Process -Id $TargetId -ErrorAction SilentlyContinue
  if ($null -eq $entry) { return $null }
  try { $entry.Refresh(); [pscustomobject]@{pid=$entry.Id;startedAtUtc=$entry.StartTime.ToUniversalTime().ToString('o');executable=$entry.Path;name=$entry.ProcessName} }
  finally { $entry.Dispose() }
}
function Track($Identity) {
  $key = "$($Identity.pid):$($Identity.startedAtUtc)"
  if (-not $owned.ContainsKey($key)) { $native.Track($Identity.pid,$Identity.startedAtUtc); $owned[$key] = $Identity }
}
function Discover {
  $all = @($native.ProcessSnapshot())
  $births = @{}
  foreach ($item in $owned.Values) {
    if ($native.Alive($item.pid,$item.startedAtUtc)) { $births[[int]$item.pid] = [datetime]::Parse($item.startedAtUtc).ToUniversalTime() }
  }
  do {
    $changed = $false
    foreach ($entry in $all) {
      $parentId = [int]$entry.ParentProcessId; $entryId = [int]$entry.ProcessId
      if (-not $births.ContainsKey($parentId) -or $births.ContainsKey($entryId)) { continue }
      $identity = Identity $entryId
      if ($null -eq $identity) { continue }
      $created = [datetime]::Parse($identity.startedAtUtc).ToUniversalTime()
      if ($created -lt $births[$parentId]) { continue }
      $identity | Add-Member -NotePropertyName parentPid -NotePropertyValue $parentId
      $identity | Add-Member -NotePropertyName parentStartedAtUtc -NotePropertyValue $births[$parentId].ToString('o')
      try { Track $identity; $births[$entryId] = $created; $changed = $true }
      catch { if ($null -ne (Identity $entryId)) { throw } }
    }
  } while ($changed)
}
function Window($Request) {
  $identity = Identity $Request.pid
  if ($null -eq $identity) { return $null }
  if ($identity.startedAtUtc -cne $Request.startedAtUtc -or $identity.executable -ine $Request.executable) { throw 'Window PID identity changed' }
  $entry = Get-Process -Id $Request.pid
  try {
    [void]$entry.Handle
    if ($entry.StartTime.ToUniversalTime().ToString('o') -cne $Request.startedAtUtc) { throw 'Window PID reused' }
    $handle = $entry.MainWindowHandle
    if ($handle -eq [IntPtr]::Zero) { return $null }
    if ($Request.close) { if (-not [DesktopBenchNative]::PostMessage($handle,0x0010,[UIntPtr]::Zero,[IntPtr]::Zero)) { throw 'WM_CLOSE failed' } }
    $dpi = [DesktopBenchNative]::GetDpiForWindow($handle); if ($dpi -le 0) { $dpi = 96 }
    $scale = $dpi / 96.0
    if ($Request.normalize) {
      [void][DesktopBenchNative]::ShowWindow($handle,9)
      $outer = New-Object DesktopBenchNative+RECT; $client = New-Object DesktopBenchNative+RECT
      [void][DesktopBenchNative]::GetWindowRect($handle,[ref]$outer); [void][DesktopBenchNative]::GetClientRect($handle,[ref]$client)
      $width = [int][math]::Round(1280*$scale)+$outer.Right-$outer.Left-$client.Right+$client.Left
      $height = [int][math]::Round(800*$scale)+$outer.Bottom-$outer.Top-$client.Bottom+$client.Top
      if (-not [DesktopBenchNative]::SetWindowPos($handle,[IntPtr]::Zero,0,0,$width,$height,0x0016)) { throw 'Cannot normalize owned client size' }
    }
    $rect = New-Object DesktopBenchNative+RECT; [void][DesktopBenchNative]::GetClientRect($handle,[ref]$rect)
    return @{pid=$Request.pid;startedAtUtc=$identity.startedAtUtc;visible=[DesktopBenchNative]::IsWindowVisible($handle);minimized=[DesktopBenchNative]::IsIconic($handle);clientWidth=($rect.Right-$rect.Left)/$scale;clientHeight=($rect.Bottom-$rect.Top)/$scale;clientPixelWidth=$rect.Right-$rect.Left;clientPixelHeight=$rect.Bottom-$rect.Top;dpi=$dpi}
  } finally { $entry.Dispose() }
}
function Action($Request) {
  switch ($Request.action) {
    'hardware' {
      $computer = Get-CimInstance Win32_ComputerSystem
      $os = Get-CimInstance Win32_OperatingSystem
      $processors = @(Get-CimInstance Win32_Processor | Select-Object Name,NumberOfCores,NumberOfLogicalProcessors,MaxClockSpeed)
      $file = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($Request.executable)
      return @{computer=@{manufacturer=$computer.Manufacturer;model=$computer.Model;physicalMemoryBytes=[double]$computer.TotalPhysicalMemory;logicalProcessors=[int]$computer.NumberOfLogicalProcessors};processors=$processors;os=@{caption=$os.Caption;version=$os.Version;build=$os.BuildNumber;architecture=$os.OSArchitecture;lastBootUtc=$os.LastBootUpTime.ToUniversalTime().ToString('o')};powershell=$PSVersionTable.PSVersion.ToString();exeVersion=@{file=$file.FileVersion;product=$file.ProductVersion}}
    }
    'inventory' { return ,@(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -ieq $Request.executable } | ForEach-Object { Identity $_.ProcessId }) }
    'listeners' { return ,@($native.ListenerPids([int]$Request.port)) }
    'diagnostics' {
      Discover
      $rows=@()
      foreach($identity in $owned.Values) {
        if (-not $native.Alive($identity.pid,$identity.startedAtUtc)) { continue }
        $current=Get-CimInstance Win32_Process -Filter "ProcessId = $($identity.pid)"
        if ($null -eq $current -or -not $native.Alive($identity.pid,$identity.startedAtUtc)) { continue }
        if ($current.CreationDate.ToUniversalTime().ToString('yyyyMMddHHmmssffffff') -cne ([datetime]::Parse($identity.startedAtUtc).ToUniversalTime().ToString('yyyyMMddHHmmssffffff'))) { throw 'Diagnostic process identity changed' }
        $rows += @{pid=$identity.pid;startedAtUtc=$identity.startedAtUtc;parentPid=$current.ParentProcessId;commandLine=$current.CommandLine}
      }
      $ports=@($Request.ports | ForEach-Object { @{port=[int]$_;listenerPids=@($native.ListenerPids([int]$_))} })
      return @{ownedLiveCommandLines=$rows;requestedPorts=$ports;capturedAtUtc=[datetime]::UtcNow.ToString('o');timedMeasurementAlreadyFailed=$true}
    }
    'register' {
      $identity = Identity $Request.pid
      if ($null -eq $identity) { throw 'EXE exited before its process identity could be captured' }
      if ($identity.executable -ine $Request.executable) { throw 'Root executable does not match the supplied EXE' }
      Track $identity; return $identity
    }
    'recover' {
      $adopted = @()
      foreach ($expected in $Request.identities) {
        $current = Identity $expected.pid
        if ($null -eq $current -or $current.startedAtUtc -cne $expected.startedAtUtc) { continue }
        if ($current.executable -ine $expected.executable) { throw 'Recovery executable identity changed' }
        Track $expected; $adopted += $expected
      }
      return ,$adopted
    }
    'snapshot' {
      Discover
      $private = $null; if ($Request.metrics) { $private = $native.PrivateWorkingSets() }
      $processes = @($owned.Values | ForEach-Object {
        $identity = $_; $alive = $native.Alive($identity.pid,$identity.startedAtUtc)
        $row = @{pid=$identity.pid;startedAtUtc=$identity.startedAtUtc;executable=$identity.executable;name=$identity.name;parentPid=$identity.parentPid;parentStartedAtUtc=$identity.parentStartedAtUtc;alive=$alive;cpuSeconds=$native.Cpu($identity.pid,$identity.startedAtUtc)}
        if ($Request.metrics) {
          $row.workingSetBytes = 0; $row.privateWorkingSetBytes = 0
          if ($alive) {
            try {
              $now = Identity $identity.pid
              if ($null -eq $now -or $now.startedAtUtc -cne $identity.startedAtUtc) { throw 'Observed process exited during snapshot' }
              if (-not $private.ContainsKey([int]$identity.pid)) { throw "No private working-set counter for live owned PID $($identity.pid)" }
              $row.workingSetBytes = [double]$native.WorkingSet($identity.pid,$identity.startedAtUtc)
              $row.privateWorkingSetBytes = [double]$private[[int]$identity.pid]
            } catch {
              if ($native.Alive($identity.pid,$identity.startedAtUtc)) { throw }
              $row.alive = $false; $row.workingSetBytes = 0; $row.privateWorkingSetBytes = 0
              $row.cpuSeconds = $native.Cpu($identity.pid,$identity.startedAtUtc)
            }
          }
        }
        $row
      })
      $listeners = @()
      if ($Request.port -gt 0) { $listeners = @($native.ListenerPids([int]$Request.port)) }
      $counterEvidence = $null
      if ($Request.metrics) {
        $live = @($processes | Where-Object { $_.alive })
        $covered = @($live | Where-Object { $private.ContainsKey([int]$_.pid) })
        $counterEvidence = @{pdh=$native.LastPrivateWorkingSetEvidence;liveOwnedPidCount=$live.Count;coveredLiveOwnedPidCount=$covered.Count;allLiveOwnedPidsCovered=($live.Count -eq $covered.Count)}
      }
      return @{capturedAtUtc=[datetime]::UtcNow.ToString('o');processes=$processes;listenerPids=$listeners;counterEvidence=$counterEvidence}
    }
    'window' { return Window $Request }
    'terminate' { return @{pid=$Request.pid;startedAtUtc=$Request.startedAtUtc;terminated=[DesktopBenchNative]::TerminateOwned($Request.pid,$Request.startedAtUtc)} }
    default { throw "Unknown helper action: $($Request.action)" }
  }
}
try {
  [Console]::WriteLine('{"ready":true}')
  while ($null -ne ($line = [Console]::ReadLine())) {
    $request = $null
    try { $request = $line | ConvertFrom-Json; $data = Action $request; $frame = @{id=$request.id;ok=$true;data=$data} }
    catch { $frame = @{id=$request.id;ok=$false;error=$_.Exception.Message} }
    [Console]::WriteLine((ConvertTo-Json -InputObject $frame -Depth 18 -Compress))
  }
} finally { $native.Dispose() }
`;

const sleep = ms => new Promise(done => setTimeout(done, ms));
const identityKey = item => `${item.pid}:${item.startedAtUtc}`;
const normalizedPath = path => resolve(path.replace(/^\\\\\?\\/, '')).replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
const failureJSON = error => ({ name: error?.name || 'Error', message: error?.message || String(error), stack: error?.stack });
async function bounded(promise, milliseconds, label) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out after ${milliseconds}ms`)), milliseconds); })]); }
  finally { clearTimeout(timer); }
}
async function sha256(path) { const hash = createHash('sha256'); for await (const part of createReadStream(path)) hash.update(part); return hash.digest('hex'); }
async function unusedPort() {
  const server = createServer();
  const port = await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => done(server.address().port)); });
  await new Promise((done, reject) => server.close(error => error ? reject(error) : done())); return port;
}

function startHelper(path, log) {
  const descriptor = openSync(log, 'wx');
  let child;
  try { child = spawn(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path], { stdio: ['pipe', 'pipe', descriptor], windowsHide: true }); }
  finally { closeSync(descriptor); }
  const pending = new Map(); let sequence = 0; let fatal; let closing = false;
  let resolveReady, rejectReady;
  const ready = new Promise((done, reject) => { resolveReady = done; rejectReady = reject; });
  // Attach a handler immediately; readiness is awaited before any EXE is started.
  ready.catch(() => {});
  const fail = error => { fatal ??= error; rejectReady(error); for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error); } pending.clear(); };
  const closed = new Promise(done => child.once('close', (code, signal) => done({ code, signal })));
  child.on('error', fail); child.stdin.on('error', fail); child.stdout.on('error', fail);
  child.on('exit', (code, signal) => { if (!closing || pending.size) fail(new Error(`Measurement helper exited: ${code}/${signal}`)); });
  const lines = createInterface({ input: child.stdout }); lines.on('error', fail);
  lines.on('line', text => {
    try {
      const frame = JSON.parse(text.replace(/^\uFEFF/, ''));
      if (frame.ready === true) { resolveReady(); return; }
      const item = pending.get(frame.id); assert.ok(item, 'Unrecognized helper response');
      clearTimeout(item.timer); pending.delete(frame.id);
      frame.ok ? item.resolve(frame.data) : item.reject(new Error(frame.error));
    } catch (error) { fail(error); }
  });
  return {
    pid: child.pid, ready: () => bounded(ready, 20000, 'Measurement helper initialization'),
    call(action, fields = {}) {
      if (fatal) return Promise.reject(fatal);
      if (closing) return Promise.reject(new Error('Measurement helper is closing'));
      const id = ++sequence;
      return new Promise((resolveResponse, reject) => {
        const timer = setTimeout(() => fail(new Error(`Measurement helper ${action} timed out`)), 20000);
        pending.set(id, { resolve: resolveResponse, reject, timer });
        child.stdin.write(JSON.stringify({ id, action, ...fields }) + '\n', error => { if (error) fail(error); });
      });
    },
    async close() {
      closing = true; if (pending.size) fail(new Error('Stopping measurement helper with pending requests'));
      try {
        if (!child.stdin.destroyed) child.stdin.end();
        try { return await bounded(closed, 5000, 'Measurement helper EOF'); }
        catch { child.kill('SIGKILL'); return await bounded(closed, 5000, 'Owned measurement helper termination'); }
      } finally { lines.close(); child.stdin.destroy(); child.stdout.destroy(); }
    },
  };
}

function weighted(samples, key) {
  const duration = samples.at(-1).offsetSeconds - samples[0].offsetSeconds;
  let area = 0;
  for (let i = 1; i < samples.length; i++) area += (samples[i - 1][key] + samples[i][key]) * 0.5 * (samples[i].offsetSeconds - samples[i - 1].offsetSeconds);
  return { mean: area / duration, peak: Math.max(...samples.map(sample => sample[key])), unit: key.endsWith('Bytes') ? 'bytes' : 'processes', meanMethod: 'trapezoidal, weighted by actual sample wall time', peakMethod: 'maximum sampled family sum; not sum of per-process peaks' };
}

async function run(config) {
  assert.equal(process.platform, 'win32', 'Desktop measurement requires Windows');
  config.exe = await realpath(config.exe);
  assert.ok(/\.exe$/i.test(config.exe) && (await stat(config.exe)).isFile(), '--exe must be a packaged Windows executable');
  await mkdir(dirname(config.output), { recursive: true });
  closeSync(openSync(config.output, 'wx'));
  const artifacts = await mkdtemp(join(dirname(config.output), `${basename(config.output, '.json')}-artifacts-`));
  const root = await mkdtemp(join(tmpdir(), 'workbench-desktop-bench-'));
  const directory = join(root, 'data'); await mkdir(directory);
  const helperPath = join(artifacts, 'measurement-helper.ps1'); await writeFile(helperPath, '\uFEFF' + WINDOWS_HELPER, 'utf8');
  const report = {
    schemaVersion: 1, status: 'running', startedAtUtc: new Date().toISOString(), config, artifacts, isolatedRoot: root, dataDirectory: directory,
    units: { time: 'seconds', cpuTime: 'process kernel + user seconds', cpu: 'percent of all logical CPUs', memory: 'bytes' },
    methodology: {
      launchCount: 3, order: ['first-run', 'warm', 'warm'], osColdCache: false,
      debugPortPolicy: 'One free loopback debug port is selected for the suite and kept constant across all three launches, preserving browser argv with the reused profile. Native IPv4/IPv6 listener tables must show it free before each spawn and owned by the new process family after startup.',
      cachePolicy: 'A new empty ledger and browser profile for run 1; same ledger/profile reused for runs 2 and 3. OS caches are neither flushed nor controlled.',
      startup: 'Monotonic time immediately before spawn until headings 工作台 and 快捷记账 are visible, desktop-info IPC and health IPC/API succeed, and the owned native window is visible. Includes CDP discovery/attachment and ownership-check overhead: observed readiness, not an uninstrumented intrinsic startup time.',
      idle: { run: 1, requestedSeconds: 60, targetSampleIntervalSeconds: 1, clientWidth: 1280, clientHeight: 800, activity: 'No renderer calls, navigation, clicks, screenshots or writes during the idle interval; only OS process sampling. Health/empty-ledger checks occur before and after.' },
      cpu: 'Sum of kernel+user CPU deltas for process identities / (actual wall seconds * logical CPU count) * 100. Retained native handles include final CPU of observed exited children.',
      workingSet: 'Sum of current GetProcessMemoryInfo.WorkingSetSize for live owned processes; shared pages may be counted in more than one process.',
      privateWorkingSet: 'PdhAddEnglishCounterW Process(*)/Working Set - Private paired with Process(*)/ID Process from one query. Arrays must match length and instance order; all repeated process-name rows are preserved. Each sample retains raw/duplicate/paired counts and live-owned PID coverage. This is resident private memory; PrivateUsage/PrivateBytes committed memory is not substituted.',
      meansAndPeaks: 'Memory/process means are trapezoidal time-weighted; peaks are maximum sampled family sums, not absolute OS peaks. CPU peak is maximum sample-interval normalized delta.',
      processCoverage: 'Toolhelp32 Process32First/Next supplies parent PIDs; recursive discovery validates each child against held native handles, exact PID and creation time, and parent birth ordering. IPv4 and IPv6 GetExtendedTcpTable listener PIDs verify CDP ownership. Scans run at sample times. Children born and exited entirely between scans, or before root identity capture, can be missed. This is sampled process accounting, not ETW tracing.',
      instrumentation: 'One persistent PowerShell helper is compiled/initialized before the EXE stopwatch. Startup retains CDP discovery/attachment and native process/TCP ownership overhead in stagesSeconds; no overhead is subtracted. Helper, Node and Playwright runner processes are excluded from application family totals. Their system-wide scheduling overhead is not subtracted.',
    },
    runner: { node: process.version, platform: process.platform, architecture: process.arch, logicalCPUsNode: cpus().length, availableParallelism: availableParallelism() }, runs: [], cleanup: [],
  };
  const save = () => writeFile(config.output, JSON.stringify(report, null, 2) + '\n', 'utf8');
  const helpers = []; const sessions = []; let helper; let interrupted = false; let failure;
  const interrupt = () => { interrupted = true; };
  process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
  const check = session => { if (interrupted) throw new Error('Interrupted'); if (session?.exited) throw new Error(`Measured EXE exited unexpectedly: ${JSON.stringify(session.evidence.exit)}`); };
  async function newHelper() { const entry = startHelper(helperPath, join(artifacts, `helper-${helpers.length + 1}.stderr.log`)); helpers.push(entry); await entry.ready(); return entry; }
  async function snapshot(session, metrics = false, port = 0) {
    const result = await helper.call('snapshot', { metrics, port });
    // Helpers live across launches. Assign only identities descended from this
    // session's root, including identities retained from its prior snapshots.
    const keys = new Set(session.owned.keys()); const ids = new Map([...session.owned.values()].map(item => [item.pid, item.startedAtUtc]));
    if (session.identity) { keys.add(identityKey(session.identity)); ids.set(session.identity.pid, session.identity.startedAtUtc); }
    let changed;
    do {
      changed = false;
      for (const item of result.processes) if (!keys.has(identityKey(item)) && ids.has(item.parentPid) && ids.get(item.parentPid) === item.parentStartedAtUtc && Date.parse(item.startedAtUtc) >= Date.parse(ids.get(item.parentPid))) { keys.add(identityKey(item)); ids.set(item.pid, item.startedAtUtc); changed = true; }
    } while (changed);
    const processes = result.processes.filter(item => keys.has(identityKey(item)));
    for (const item of processes) session.owned.set(identityKey(item), item);
    session.evidence.ownedProcesses = [...session.owned.values()].map(({ cpuSeconds, workingSetBytes, privateWorkingSetBytes, ...identity }) => identity);
    return { ...result, processes };
  }
  async function poll(session, label, operation, deadline) {
    let last;
    while (performance.now() < deadline) {
      check(session);
      try { const result = await operation(); if (result) return result; } catch (error) { last = error; }
      await sleep(100);
    }
    throw new Error(`${label} timed out${last ? ': ' + last.message : ''}`);
  }
  const windowFields = session => ({ pid: session.identity.pid, startedAtUtc: session.identity.startedAtUtc, executable: config.exe });
  async function api(page, path) {
    return bounded(page.evaluate(async ({ runtime, path }) => {
      if (runtime === 'tauri') return window.__TAURI__.core.invoke('api_request', { method: 'GET', path, body: null });
      const response = await fetch('/api' + path, { signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error(`API ${path} returned ${response.status}`);
      return response.json();
    }, { runtime: config.runtime, path }), 10000, 'Runtime GET ' + path);
  }
  async function emptyLedger(session) {
    const lists = {};
    for (const name of ['projects', 'contracts', 'suppliers', 'transactions', 'material-prices']) {
      const value = await api(session.page, '/' + name); assert.equal(value.total, 0, `${name} must be empty`); assert.deepEqual(value.items, []); lists[name] = value.total;
    }
    const dashboard = await api(session.page, '/dashboard'); assert.deepEqual(dashboard.summary, { income: 0, expense: 0, balance: 0 });
    return { lists, summary: dashboard.summary, today: dashboard.today };
  }
  async function cleanup(session) {
    if (session.cleaned) return;
    const entry = { runtime: config.runtime, launch: session.evidence.index, startedAtUtc: new Date().toISOString(), actions: [], errors: [] }; report.cleanup.push(entry);
    async function recover(error) {
      entry.errors.push(failureJSON(error));
      helper = await newHelper(); entry.recoveredIdentities = await helper.call('recover', { identities: [...session.owned.values()] });
    }
    if (session.identity) {
      try { await snapshot(session); } catch (error) { try { await recover(error); await snapshot(session); } catch (recoveryError) { entry.errors.push(failureJSON(recoveryError)); } }
      if (!session.exited) try { entry.windowClose = await helper.call('window', { ...windowFields(session), close: true }); } catch (error) { entry.errors.push(failureJSON(error)); }
      const until = performance.now() + 8000;
      while (performance.now() < until) {
        try { const current = await snapshot(session); if (current.processes.every(item => !item.alive)) break; } catch (error) { entry.errors.push(failureJSON(error)); break; }
        await sleep(200);
      }
      for (const identity of [...session.owned.values()].sort((a, b) => Date.parse(b.startedAtUtc) - Date.parse(a.startedAtUtc))) {
        if (!identity.alive) continue;
        try { entry.actions.push(await helper.call('terminate', identity)); }
        catch (error) {
          try { await recover(error); entry.actions.push(await helper.call('terminate', identity)); }
          catch (fallbackError) { entry.errors.push(failureJSON(fallbackError)); }
        }
      }
      try {
        const forceDeadline = performance.now() + 5000;
        do {
          const current = await snapshot(session); entry.remaining = current.processes.filter(item => item.alive);
          if (!entry.remaining.length) break;
          await sleep(100);
        } while (performance.now() < forceDeadline);
        if (entry.remaining.length) entry.errors.push({ message: 'Owned processes remain after cleanup', processes: entry.remaining });
      } catch (error) { entry.errors.push(failureJSON(error)); }
    } else {
      entry.descendantCoverageUnverified = true;
      // Original ChildProcess handle, never a numeric-PID/name lookup.
      if (!session.exited) { session.child.kill('SIGKILL'); entry.originalSpawnHandleKilled = true; }
    }
    try {
      entry.exit = await bounded(session.closed, 5000, 'Measured EXE close');
      if (entry.exit.code !== 0 || entry.exit.signal) entry.errors.push({ message: 'Measured EXE did not close with exit code 0', exit: entry.exit });
    } catch (error) { entry.errors.push(failureJSON(error)); }
    entry.forcedProcessCount = entry.actions.filter(item => item.terminated).length;
    if (entry.forcedProcessCount) entry.errors.push({ message: 'App family required forced termination after the graceful-close deadline', count: entry.forcedProcessCount });
    if (session.browser) try { await bounded(session.browser.close(), 5000, 'Disconnect owned CDP session'); } catch (error) { entry.errors.push(failureJSON(error)); }
    session.cleaned = Boolean(entry.exit) && (session.identity ? Array.isArray(entry.remaining) && !entry.remaining.length : session.exited);
    entry.finishedAtUtc = new Date().toISOString(); entry.passed = session.cleaned && !entry.errors.length;
    if (!entry.passed) throw new Error(`Launch ${entry.launch} cleanup failed: ${entry.errors.map(error => error.message).join('; ')}`);
  }
  async function launch(index) {
    check();
    const existing = await helper.call('inventory', { executable: config.exe }); assert.deepEqual(existing, [], 'The supplied EXE already has running instances; close them before measurement');
    const port = report.debugPort ??= await unusedPort();
    assert.deepEqual(await helper.call('listeners', { port }), [], 'Suite debug port must be free before every new owned launch');
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|WORKBENCH_.*|WEBVIEW2_.*|DB_PATH|UPLOAD_DIR|CLIENT_DIST|PORT|HOST)$/i.test(key)) delete env[key];
    Object.assign(env, { WORKBENCH_DATA_DIR: directory, WORKBENCH_DISABLE_LEGACY_MIGRATION: '1', BUSINESS_TIME_ZONE: 'Asia/Shanghai' });
    const debugArgs = [`--remote-debugging-address=127.0.0.1`, `--remote-debugging-port=${port}`];
    const profile = config.runtime === 'tauri' ? join(root, '.data-webview2-cache') : join(root, 'electron-profile');
    if (config.runtime === 'tauri') Object.assign(env, { WORKBENCH_TEST_CDP_PORT: String(port), WEBVIEW2_USER_DATA_FOLDER: profile, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: debugArgs.join(' ') });
    const args = config.runtime === 'electron' ? [...debugArgs, `--user-data-dir=${profile}`] : [];
    const logPath = join(artifacts, `launch-${index}.log`); const descriptor = openSync(logPath, 'wx');
    const evidence = { index, label: index === 1 ? 'first-run' : 'warm', status: 'running', dataDirectory: directory, profile, port, logPath, startedAtUtc: new Date().toISOString(), stagesSeconds: {}, idle: null, pageErrors: [] };
    report.runs.push(evidence);
    const started = performance.now(); let child;
    try { child = spawn(config.exe, args, { env, cwd: dirname(config.exe), windowsHide: false, stdio: ['ignore', descriptor, descriptor] }); }
    finally { closeSync(descriptor); }
    const session = { child, evidence, owned: new Map(), exited: false, cleaned: false };
    session.closed = new Promise(done => child.once('close', (code, signal) => done({ code, signal })));
    child.on('exit', (code, signal) => { session.exited = true; evidence.exit = { code, signal, atUtc: new Date().toISOString() }; });
    child.on('error', error => { session.exited = true; evidence.exit = { error: failureJSON(error) }; });
    evidence.pid = child.pid; sessions.push(session);
    const mark = name => { evidence.stagesSeconds[name] = (performance.now() - started) / 1000; };
    const deadline = started + config.timeoutMs;
    session.identity = await helper.call('register', { pid: child.pid, executable: config.exe }); session.owned.set(identityKey(session.identity), session.identity); mark('rootIdentity');
    const endpoint = `http://127.0.0.1:${port}`;
    const version = await poll(session, 'Owned debug endpoint', async () => { try { const response = await fetch(endpoint + '/json/version', { signal: AbortSignal.timeout(800) }); return response.ok ? await response.json() : null; } catch { return null; } }, deadline); mark('cdpDiscovered');
    const tree = await snapshot(session, false, port); const ids = new Set(tree.processes.filter(item => item.alive).map(item => item.pid));
    assert.ok(tree.listenerPids.length && tree.listenerPids.every(pid => ids.has(pid)), 'CDP listener is outside the newly owned process tree');
    const websocket = new URL(version.webSocketDebuggerUrl); assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(websocket.hostname) && Number(websocket.port) === port, 'Unexpected CDP websocket host/port');
    evidence.cdpOwnerPids = tree.listenerPids; evidence.cdpDiscoveryVersion = version; mark('cdpOwnershipVerified');
    session.browser = await chromium.connectOverCDP(endpoint, { timeout: Math.max(1, deadline - performance.now()) }); mark('cdpConnected');
    session.page = await poll(session, 'Main application page', async () => session.browser.contexts().flatMap(context => context.pages()).find(page => config.runtime === 'tauri' ? /^(http:\/\/tauri\.localhost(?:\/|$)|tauri:\/\/localhost(?:\/|$))/.test(page.url()) : /^http:\/\/127\.0\.0\.1:\d+\//.test(page.url())), deadline);
    const page = session.page; page.on('pageerror', error => evidence.pageErrors.push(error.message));
    page.setDefaultTimeout(10000);
    await page.getByRole('heading', { level: 1, name: '工作台', exact: true }).waitFor({ state: 'visible', timeout: Math.max(1, deadline - performance.now()) });
    await page.getByRole('heading', { name: '快捷记账', exact: true }).waitFor({ state: 'visible', timeout: Math.max(1, deadline - performance.now()) }); mark('headingsVisible');
    await page.waitForFunction(() => Boolean(window.desktop?.getInfo), undefined, { timeout: Math.max(1, deadline - performance.now()) });
    const info = await bounded(page.evaluate(() => window.desktop.getInfo()), Math.max(1, deadline - performance.now()), 'Desktop info IPC');
    assert.equal(normalizedPath(info.dataDirectory), normalizedPath(await realpath(directory)), 'App did not honor the new isolated WORKBENCH_DATA_DIR');
    assert.equal(info.platform, 'win32'); if (config.runtime === 'tauri') assert.equal(info.runtime, 'tauri');
    evidence.desktopInfo = info; mark('desktopInfoIPC');
    const health = await api(page, '/health'); assert.equal(health.ok, true); evidence.health = health; mark('healthReady');
    evidence.windowAtReady = await poll(session, 'Visible owned native window', async () => { const state = await helper.call('window', windowFields(session)); return state?.visible && !state.minimized ? state : null; }, deadline);
    mark('ready'); assert.ok(performance.now() <= deadline, 'Startup exceeded its deadline');
    evidence.startupSeconds = evidence.stagesSeconds.ready; evidence.url = page.url();
    const cdp = await session.browser.newBrowserCDPSession(); try { evidence.browserVersion = await cdp.send('Browser.getVersion'); } finally { await cdp.detach(); }
    evidence.emptyBefore = await emptyLedger(session);
    evidence.idleWindow = await helper.call('window', { ...windowFields(session), normalize: true });
    assert.ok(evidence.idleWindow.visible && !evidence.idleWindow.minimized); assert.ok(Math.abs(evidence.idleWindow.clientWidth - 1280) < 1); assert.ok(Math.abs(evidence.idleWindow.clientHeight - 800) < 1);
    evidence.rendererViewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, devicePixelRatio }));
    // The timing point is captured before all post-ready ledger/size/version checks.
    await save(); return session;
  }
  async function idle(session) {
    const evidence = { requestedSeconds: 60, targetIntervalSeconds: 1, samples: [] }; session.evidence.idle = evidence;
    const baseline = new Map(); const cumulative = new Map(); let started; let next;
    async function sample() {
      check(session);
      const before = performance.now(); const result = await snapshot(session, true); const after = performance.now();
      const midpoint = (before + after) / 2;
      if (started === undefined) { started = midpoint; next = midpoint + 1000; evidence.startedAtUtc = new Date(Date.now() - (after - midpoint)).toISOString(); }
      const offsetSeconds = (midpoint - started) / 1000;
      for (const item of result.processes) {
        const key = identityKey(item);
        if (!baseline.has(key)) baseline.set(key, offsetSeconds === 0 || Date.parse(item.startedAtUtc) < Date.parse(evidence.startedAtUtc) ? item.cpuSeconds : 0);
        cumulative.set(key, Math.max(cumulative.get(key) || 0, item.cpuSeconds));
      }
      const cpuDeltaSeconds = [...cumulative].reduce((sum, [key, cpu]) => sum + Math.max(0, cpu - baseline.get(key)), 0);
      const live = result.processes.filter(item => item.alive);
      const row = { offsetSeconds, capturedAtUtc: result.capturedAtUtc, collectionSeconds: (after - before) / 1000, processCount: live.length, workingSetBytes: live.reduce((sum, item) => sum + item.workingSetBytes, 0), privateWorkingSetBytes: live.reduce((sum, item) => sum + item.privateWorkingSetBytes, 0), cpuDeltaSeconds, processes: result.processes, counterEvidence: result.counterEvidence };
      const previous = evidence.samples.at(-1);
      if (previous) row.cpuIntervalPercent = (cpuDeltaSeconds - previous.cpuDeltaSeconds) / ((offsetSeconds - previous.offsetSeconds) * report.hardware.computer.logicalProcessors) * 100;
      evidence.samples.push(row); await save(); return row;
    }
    await sample();
    while (evidence.samples.at(-1).offsetSeconds < 60) { check(session); await sleep(Math.max(0, next - performance.now())); await sample(); next += 1000; }
    const last = evidence.samples.at(-1); const logicalProcessors = report.hardware.computer.logicalProcessors;
    evidence.wallSeconds = last.offsetSeconds; evidence.sampleCount = evidence.samples.length;
    evidence.cpu = { deltaSeconds: last.cpuDeltaSeconds, wallSeconds: evidence.wallSeconds, logicalProcessors, meanPercent: last.cpuDeltaSeconds / (evidence.wallSeconds * logicalProcessors) * 100, peakIntervalPercent: Math.max(...evidence.samples.slice(1).map(item => item.cpuIntervalPercent)), unit: 'percent of all logical CPUs' };
    evidence.workingSet = weighted(evidence.samples, 'workingSetBytes'); evidence.privateWorkingSet = weighted(evidence.samples, 'privateWorkingSetBytes'); evidence.processCount = weighted(evidence.samples, 'processCount');
    evidence.finishedAtUtc = new Date().toISOString();
    assert.equal((await api(session.page, '/health')).ok, true); session.evidence.emptyAfter = await emptyLedger(session);
  }
  try {
    await save(); report.executable = { path: config.exe, sizeBytes: (await stat(config.exe)).size, sha256: await sha256(config.exe) };
    helper = await newHelper(); report.hardware = await helper.call('hardware', { executable: config.exe }); assert.ok(report.hardware.computer.logicalProcessors > 0);
    for (let i = 1; i <= 3; i++) {
      console.error(`MEASURE ${config.runtime} ${i}/3 (${i === 1 ? 'first-run + 60s idle' : 'warm'})`);
      const session = await launch(i); if (i === 1) await idle(session);
      session.evidence.status = 'measured'; await cleanup(session); session.evidence.status = 'passed'; await save();
    }
    const starts = report.runs.map(item => item.startupSeconds); const warm = starts.slice(1);
    report.summary = { startupSeconds: { firstRun: starts[0], warm, warmMean: warm.reduce((a, b) => a + b, 0) / warm.length, allMean: starts.reduce((a, b) => a + b, 0) / starts.length, allMedian: [...starts].sort((a, b) => a - b)[1], unit: 'seconds' }, idleRun: 1, idleCpu: report.runs[0].idle.cpu, idleWorkingSet: report.runs[0].idle.workingSet, idlePrivateWorkingSet: report.runs[0].idle.privateWorkingSet, idleProcessCount: report.runs[0].idle.processCount };
  } catch (error) {
    failure = error; report.error = failureJSON(error);
    for (const session of sessions.filter(item => !item.cleaned)) {
      try { await snapshot(session); session.evidence.failureDiagnostics = await helper.call('diagnostics', { ports: [...new Set(report.runs.map(item => item.port))] }); }
      catch (diagnosticError) { session.evidence.failureDiagnosticError = failureJSON(diagnosticError); }
    }
    for (const evidence of report.runs.filter(item => item.status !== 'passed')) { evidence.status = 'failed'; evidence.error = failureJSON(error); }
  }
  finally {
    for (const session of sessions.filter(item => !item.cleaned)) try { await cleanup(session); } catch (error) { failure ??= error; report.cleanupFailure ??= failureJSON(error); }
    for (const entry of helpers) try { const result = await entry.close(); report.cleanup.push({ helperPid: entry.pid, ...result }); if (result.code !== 0 || result.signal) failure ??= new Error('Measurement helper did not exit normally'); } catch (error) { failure ??= error; report.cleanup.push({ helperPid: entry.pid, error: failureJSON(error) }); }
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
    if (interrupted) failure ??= new Error('Interrupted');
    report.status = failure ? 'failed' : 'passed'; report.finishedAtUtc = new Date().toISOString(); await save();
  }
  if (failure) throw failure;
  console.log(JSON.stringify({ status: report.status, runtime: config.runtime, output: config.output, artifacts, isolatedRoot: root, summary: report.summary }));
}

try { const config = options(process.argv.slice(2)); if (config.help) console.log(HELP); else await run(config); }
catch (error) { console.error(error.stack || error); process.exitCode = 1; }
