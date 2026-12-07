#!/usr/bin/env node
/**
 * Real Windows/Tauri acceptance; no HTTP test server, Electron, or dialog automation.
 *   node scripts/test-rust-desktop.mjs --exe C:\\build\\engineering-workbench.exe
 *   $env:WORKBENCH_RUST_EXE='C:\\build\\engineering-workbench.exe'
 *   node scripts/test-rust-desktop.mjs --scenario all
 *
 * Each run owns a fresh ASCII temporary root and distinct English/Chinese ledgers.
 * The ledgers, WebView2 profiles, logs, screenshots, and JSON evidence are retained
 * for inspection. Only processes created by this run are stopped. Never pass an
 * existing ledger as --data-root: this option names a parent for mkdtemp, not a DB.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
const PDF = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n');
const UPLOAD = /^\/uploads\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(png|jpg|webp|pdf)$/;
const HELP = `Usage: node scripts/test-rust-desktop.mjs [EXE] [options]

  --exe PATH          Packaged Tauri EXE (or WORKBENCH_RUST_EXE)
  --scenario NAME     all (default), english, or chinese
  --data-root PATH    Existing ASCII parent for NEW isolated temp folders
  --artifacts PATH    Evidence parent (default: test-results/rust-desktop)
  --today YYYY-MM-DD  Fixed business date (or WORKBENCH_TODAY; default 2026-12-02)
  --timeout-ms N      Startup timeout, 10000..180000 (default 60000)
  --help              Show this help without launching or writing files

Requires Windows, WebView2, and this checkout's @playwright/test dependency.
Refuses to start while an existing Rust Beta instance is present. It verifies
CDP process ownership and desktop_info.dataDirectory before issuing mutations.
Default runs both path scenarios and restarts each ledger. Native backup/import
pickers are covered by scripts/test-rust-dialogs.mjs; OS pointer dragging is
left to manual acceptance.
Data and evidence remain available after execution. Exit 0 means all assertions
and owned-process cleanup passed; exit 1 means failure. No result is pre-recorded.
`;

function options(argv) {
  const result = { exe: process.env.WORKBENCH_RUST_EXE, scenario: 'all', dataRoot: tmpdir(), artifacts: join(ROOT, 'test-results', 'rust-desktop'), today: process.env.WORKBENCH_TODAY || '2026-12-02', timeoutMs: 60000 };
  const keys = { '--exe': 'exe', '--scenario': 'scenario', '--data-root': 'dataRoot', '--artifacts': 'artifacts', '--today': 'today', '--timeout-ms': 'timeoutMs' };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') return { help: true };
    if (keys[argument]) {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${argument}`);
      result[keys[argument]] = value;
    } else if (!argument.startsWith('-') && !result.positionalExe) {
      result.positionalExe = argument;
    } else throw new Error(`Unknown argument: ${argument}`);
  }
  if (result.positionalExe) result.exe = result.positionalExe;
  if (!['all', 'english', 'chinese'].includes(result.scenario)) throw new Error('--scenario must be all, english, or chinese');
  result.timeoutMs = Number(result.timeoutMs);
  if (!Number.isInteger(result.timeoutMs) || result.timeoutMs < 10000 || result.timeoutMs > 180000) throw new Error('--timeout-ms must be an integer from 10000 to 180000');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(result.today) || result.today.startsWith('0000') || Number.isNaN(Date.parse(`${result.today}T12:00:00Z`)) || new Date(`${result.today}T12:00:00Z`).toISOString().slice(0, 10) !== result.today) throw new Error('--today must be a real YYYY-MM-DD date');
  return result;
}

// PowerShell operates exclusively on a supplied owned PID. No title-based clicks,
// global key/mouse input, process-name termination, registry, or ACL changes.
const WINDOW_HELPER = String.raw`param(
  [ValidateSet('inventory','tree','inspect','restore','resize','terminate')][string]$Action,
  [int]$ProcessId = 0,
  [string]$Executable = '',
  [int]$Port = 0,
  [int]$Width = 0,
  [int]$Height = 0,
  [string]$ExpectedStart = '',
  [string]$ExpectedWindow = ''
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
function Identity([int]$TargetId) {
  $entry = Get-Process -Id $TargetId -ErrorAction SilentlyContinue
  if ($null -eq $entry) { return $null }
  $entry.Refresh()
  [pscustomobject]@{ pid=$entry.Id; name=$entry.ProcessName; startedAtUtc=$entry.StartTime.ToUniversalTime().ToString('o'); executable=$entry.Path; title=$entry.MainWindowTitle }
}
if ($Action -eq 'inventory') {
  $expectedName = [System.IO.Path]::GetFileNameWithoutExtension($Executable)
  $matches = @(Get-Process | Where-Object { $_.ProcessName -eq $expectedName -or $_.ProcessName -eq 'engineering-workbench' -or $_.MainWindowTitle -like '*工程工作台 Rust Beta*' } | ForEach-Object { Identity $_.Id })
  ConvertTo-Json -InputObject $matches -Depth 6 -Compress
  exit 0
}
$rootIdentity = Identity $ProcessId
if ($null -eq $rootIdentity) {
  if ($Action -eq 'terminate') { @{missing=$true;pid=$ProcessId} | ConvertTo-Json -Compress; exit 0 }
  throw "Owned process $ProcessId no longer exists"
}
if ($ExpectedStart -and $rootIdentity.startedAtUtc -cne $ExpectedStart) { throw 'PID identity changed; refusing operation' }
if ($Executable -and $rootIdentity.executable -ine $Executable) { throw 'Owned root executable path does not match the launched EXE' }
if ($Action -eq 'terminate') {
  if (-not $ExpectedStart) { throw 'Termination requires the recorded process start time' }
  $owned = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
  if ($null -eq $owned) { @{missing=$true;pid=$ProcessId} | ConvertTo-Json -Compress; exit 0 }
  $forced = $false
  try {
    [void]$owned.Handle
    if ($owned.StartTime.ToUniversalTime().ToString('o') -cne $ExpectedStart) { throw 'PID identity changed before termination' }
    if (-not $owned.WaitForExit(5000)) {
      if ($owned.StartTime.ToUniversalTime().ToString('o') -cne $ExpectedStart) { throw 'PID identity changed before forced termination' }
      try { $owned.Kill(); $forced = $true } catch { if (-not $owned.HasExited) { throw } }
      if (-not $owned.WaitForExit(5000)) { throw 'Owned process did not confirm exit after termination' }
    }
    if (-not $owned.HasExited) { throw 'Owned process exit could not be confirmed' }
    $exitCode = $owned.ExitCode
  } finally { $owned.Dispose() }
  @{terminated=$forced;naturalExit=(-not $forced);confirmedExited=$true;exitCode=$exitCode;pid=$ProcessId;startedAtUtc=$rootIdentity.startedAtUtc} | ConvertTo-Json -Compress
  exit 0
}
if ($Action -eq 'tree') {
  $all = @(Get-CimInstance Win32_Process)
  $births = New-Object 'System.Collections.Generic.Dictionary[int,datetime]'
  $births.Add($ProcessId,[datetime]::Parse($rootIdentity.startedAtUtc).ToUniversalTime())
  do {
    $changed = $false
    foreach ($entry in $all) {
      $parentId = [int]$entry.ParentProcessId
      $entryId = [int]$entry.ProcessId
      if (-not $births.ContainsKey($parentId) -or $births.ContainsKey($entryId) -or $null -eq $entry.CreationDate) { continue }
      $created = $entry.CreationDate.ToUniversalTime()
      if ($created -ge $births[$parentId]) {
        $births.Add($entryId,$created)
        $changed = $true
      }
    }
  } while ($changed)
  $members = @($births.Keys | ForEach-Object {
    $identity = Identity $_
    if ($null -ne $identity -and [datetime]::Parse($identity.startedAtUtc).ToUniversalTime().ToString('yyyyMMddHHmmssffffff') -ceq $births[$_].ToString('yyyyMMddHHmmssffffff')) { $identity }
  })
  $listeners = @()
  if ($Port -gt 0) { $listeners = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique) }
  @{root=$rootIdentity;processes=$members;listenerPids=$listeners} | ConvertTo-Json -Depth 8 -Compress
  exit 0
}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class RustDesktopWindow {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr window);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out RECT rect);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr window, out RECT rect);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
}
'@
[void][RustDesktopWindow]::SetProcessDPIAware()
$entry = Get-Process -Id $ProcessId
$entry.Refresh()
$handle = if ($ExpectedWindow) { [IntPtr]([long]::Parse($ExpectedWindow)) } else { $entry.MainWindowHandle }
if ($handle -eq [IntPtr]::Zero -or -not [RustDesktopWindow]::IsWindow($handle)) { throw 'Owned process has no valid workbench window handle' }
[uint32]$windowOwnerProcessId = 0
[void][RustDesktopWindow]::GetWindowThreadProcessId($handle, [ref]$windowOwnerProcessId)
if ($windowOwnerProcessId -ne $ProcessId) { throw 'Workbench HWND ownership changed; refusing operation' }
if ($Action -eq 'restore') { [void][RustDesktopWindow]::ShowWindow($handle,9) }
if ($Action -eq 'resize') {
  if ($Width -lt 100 -or $Height -lt 100) { throw 'Invalid requested client size' }
  [void][RustDesktopWindow]::ShowWindow($handle,9)
  $outer = New-Object RustDesktopWindow+RECT
  $client = New-Object RustDesktopWindow+RECT
  [void][RustDesktopWindow]::GetWindowRect($handle,[ref]$outer)
  [void][RustDesktopWindow]::GetClientRect($handle,[ref]$client)
  $outerWidth = $Width + ($outer.Right-$outer.Left) - ($client.Right-$client.Left)
  $outerHeight = $Height + ($outer.Bottom-$outer.Top) - ($client.Bottom-$client.Top)
  if (-not [RustDesktopWindow]::SetWindowPos($handle,[IntPtr]::Zero,0,0,$outerWidth,$outerHeight,0x0016)) { throw 'Cannot resize owned window' }
}
$rect = New-Object RustDesktopWindow+RECT
$clientRect = New-Object RustDesktopWindow+RECT
[void][RustDesktopWindow]::GetWindowRect($handle,[ref]$rect)
[void][RustDesktopWindow]::GetClientRect($handle,[ref]$clientRect)
@{pid=$ProcessId;startedAtUtc=$rootIdentity.startedAtUtc;handle=$handle.ToInt64().ToString();minimized=[RustDesktopWindow]::IsIconic($handle);maximized=[RustDesktopWindow]::IsZoomed($handle);visible=[RustDesktopWindow]::IsWindowVisible($handle);width=$rect.Right-$rect.Left;height=$rect.Bottom-$rect.Top;clientWidth=$clientRect.Right-$clientRect.Left;clientHeight=$clientRect.Bottom-$clientRect.Top} | ConvertTo-Json -Compress
`;

let interrupted = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { interrupted = true; });
const delay = (milliseconds) => new Promise((done) => setTimeout(done, milliseconds));
const normalized = (path) => resolve(path.replace(/^\\\\\?\\/, '')).replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
const failureJSON = (error) => ({ name: error?.name || 'Error', message: error?.message || String(error), stack: error?.stack });

async function timed(promise, milliseconds, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out after ${milliseconds}ms`)), milliseconds); })]);
  } finally { clearTimeout(timer); }
}
async function poll(operation, label, timeout = 15000) {
  const end = Date.now() + timeout;
  let lastError;
  while (Date.now() < end) {
    if (interrupted) throw new Error('Interrupted; cleaning up owned processes');
    try { const result = await operation(); if (result) return result; } catch (error) { lastError = error; }
    await delay(200);
  }
  throw new Error(`${label} timed out${lastError ? `: ${lastError.message}` : ''}`);
}
async function unusedPort() {
  const server = createServer();
  await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
  const port = server.address().port;
  await new Promise((done, reject) => server.close((error) => error ? reject(error) : done()));
  return port;
}
async function sha256(path) {
  const hash = createHash('sha256');
  for await (const part of createReadStream(path)) hash.update(part);
  return hash.digest('hex');
}
function query(path, values) { return `${path}?${new URLSearchParams(Object.entries(values).map(([key, value]) => [key, String(value)]))}`; }
function day(today, offset) { const date = new Date(`${today}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + offset); return date.toISOString().slice(0, 10); }

async function main(config) {
  if (process.platform !== 'win32') throw new Error('This acceptance script requires Windows/WebView2; use --help for usage.');
  await mkdir(resolve(config.artifacts), { recursive: true });
  const artifactDirectory = await mkdtemp(join(resolve(config.artifacts), 'run-'));
  const evidencePath = join(artifactDirectory, 'evidence.json');
  const helperPath = join(artifactDirectory, 'owned-window.ps1');
  await writeFile(helperPath, `\uFEFF${WINDOW_HELPER}`, 'utf8');
  const report = { schemaVersion: 1, runId: randomUUID(), startedAt: new Date().toISOString(), status: 'running', config: { ...config, exe: config.exe ? resolve(config.exe) : null, artifacts: artifactDirectory }, steps: [], sessions: [], screenshots: [], cleanup: [], notCovered: ['Native backup/import pickers are covered by the separate scripts/test-rust-dialogs.mjs suite, not by this run.', 'OS pointer dragging: manual acceptance; CDP does not substitute for the physical Windows pointer.'] };
  const sessions = [];
  let active;
  const save = () => writeFile(evidencePath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  async function windows(action, session, extra = {}) {
    const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helperPath, '-Action', action];
    const fields = { ...(action === 'inventory' || session ? { Executable: config.exe || '' } : {}), ...(session?.child.pid ? { ProcessId: session.child.pid } : {}), ...(session?.identity ? { ExpectedStart: session.identity.startedAtUtc } : {}), ...(session?.windowHandle ? { ExpectedWindow: session.windowHandle } : {}), ...extra };
    for (const [name, value] of Object.entries(fields)) args.push(`-${name}`, String(value));
    return new Promise((done, reject) => {
      const helper = spawn(powershell, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = ''; let errors = ''; let finished = false;
      const finish = (error, result) => { if (finished) return; finished = true; clearTimeout(timer); error ? reject(error) : done(result); };
      const timer = setTimeout(() => { helper.kill(); finish(new Error(`Owned-window helper ${action} timed out`)); }, 20000);
      helper.stdout.setEncoding('utf8'); helper.stderr.setEncoding('utf8');
      helper.stdout.on('data', (part) => { output += part; }); helper.stderr.on('data', (part) => { errors += part; });
      helper.on('error', (error) => finish(error));
      helper.on('close', (code) => {
        if (code !== 0) return finish(new Error(`Owned-window helper ${action} exited ${code}: ${errors || output}`));
        try {
          const result = JSON.parse(output.replace(/^\uFEFF/, '').trim());
          if (session && result.handle && ['inspect', 'restore', 'resize'].includes(action)) session.windowHandle ??= result.handle;
          finish(null, result);
        } catch (error) { finish(new Error(`Invalid ${action} helper JSON: ${error.message}; ${output}; ${errors}`)); }
      });
    });
  }
  async function step(name, operation) {
    if (interrupted) throw new Error('Interrupted; cleaning up owned processes');
    const record = { name, startedAt: new Date().toISOString(), status: 'running' };
    report.steps.push(record); await save();
    console.log(`RUN ${name}`);
    try {
      const details = await operation();
      record.status = 'passed'; if (details !== undefined) record.details = details;
      console.log(`PASS ${name}`);
      return details;
    } catch (error) {
      record.status = 'failed'; record.error = failureJSON(error);
      if (active?.page && !active.page.isClosed()) {
        try { await screenshot(active, `failure-${report.steps.length}`); } catch (captureError) { record.screenshotError = failureJSON(captureError); }
      }
      throw error;
    } finally { record.finishedAt = new Date().toISOString(); await save(); }
  }
  async function screenshot(session, label) {
    const path = join(artifactDirectory, `${session.name}-${session.sequence}-${label}.png`);
    await session.page.screenshot({ path, fullPage: false, timeout: 10000 });
    report.screenshots.push({ scenario: session.name, sequence: session.sequence, label, path, url: session.page.url() });
    return path;
  }
  async function snapshotProcesses(session, port = 0) {
    if (session.exited || !session.child.pid) return null;
    const result = await windows('tree', session, port ? { Port: port } : {});
    session.identity ??= result.root;
    for (const member of result.processes) session.owned.set(`${member.pid}:${member.startedAtUtc}`, member);
    session.evidence.ownedProcesses = [...session.owned.values()];
    return result;
  }
  async function launch(name, sequence, directory) {
    const existing = await windows('inventory');
    assert.deepEqual(existing, [], 'An existing Rust Beta instance is running. Close it before testing; this script will not contact or terminate it.');
    const port = await unusedPort();
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^(WORKBENCH_DATA_DIR|WORKBENCH_LEGACY_DATA|WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS|WEBVIEW2_USER_DATA_FOLDER|WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER|WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER)$/i.test(key)) delete env[key];
    Object.assign(env, { WORKBENCH_DATA_DIR: directory, WORKBENCH_TEST_CDP_PORT: String(port), WORKBENCH_TODAY: config.today, WORKBENCH_DISABLE_LEGACY_MIGRATION: '1', WEBVIEW2_USER_DATA_FOLDER: join(dirname(directory), `.${basename(directory)}-webview2-cache`), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}` });
    const logPath = join(artifactDirectory, `${name}-${sequence}-process.log`);
    const descriptor = openSync(logPath, 'a');
    let child;
    try { child = spawn(config.exe, [], { cwd: dirname(config.exe), env, stdio: ['ignore', descriptor, descriptor], windowsHide: false }); } finally { closeSync(descriptor); }
    const evidence = { name, sequence, dataDirectory: directory, port, endpoint: `http://127.0.0.1:${port}`, pid: child.pid, logPath, startedAt: new Date().toISOString(), pageErrors: [], consoleErrors: [], unexpectedHttpApi: [], nativeCalls: [] };
    const session = { name, sequence, directory, port, child, evidence, owned: new Map(), exited: false };
    session.exit = new Promise((done) => {
      child.once('exit', (code, signal) => { session.exited = true; evidence.exit = { code, signal, at: new Date().toISOString() }; done(evidence.exit); });
      child.once('error', (error) => { session.exited = true; session.spawnError = error; evidence.exit = { error: failureJSON(error) }; done(evidence.exit); });
    });
    sessions.push(session); report.sessions.push(evidence); active = session;
    await save();
    await snapshotProcesses(session);
    // Snapshot descendants before any connection, so an occupied/reused port can
    // never cause this runner to attach to a browser outside its own process tree.
    let version;
    await poll(async () => {
      if (session.exited) throw new Error(`Tauri exited before CDP was ready: ${JSON.stringify(evidence.exit)}`);
      try {
        const response = await fetch(`${evidence.endpoint}/json/version`, { signal: AbortSignal.timeout(1000) });
        if (!response.ok) return false;
        version = await response.json();
        return Boolean(version.webSocketDebuggerUrl);
      } catch { return false; }
    }, 'Owned WebView2 debug endpoint', config.timeoutMs);
    const tree = await snapshotProcesses(session, port);
    assert.ok(tree, 'Tauri must still be alive before connecting');
    const ownIds = new Set(tree.processes.map((member) => member.pid));
    assert.ok(tree.listenerPids.length > 0 && tree.listenerPids.every((pid) => ownIds.has(pid)), 'Debug port does not belong exclusively to the new Tauri process tree');
    const websocket = new URL(version.webSocketDebuggerUrl);
    assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(websocket.hostname) && Number(websocket.port) === port, 'CDP discovery returned an unexpected host or port');
    evidence.cdpOwnerPids = tree.listenerPids;
    evidence.webviewVersion = version.Browser;
    session.browser = await chromium.connectOverCDP(evidence.endpoint, { timeout: 15000 });
    session.page = await poll(async () => {
      const pages = session.browser.contexts().flatMap((context) => context.pages());
      return pages.find((page) => /^(http:\/\/tauri\.localhost(?:\/|$)|tauri:\/\/localhost(?:\/|$))/.test(page.url()));
    }, 'Tauri main page', 20000);
    const page = session.page;
    page.setDefaultTimeout(12000); page.setDefaultNavigationTimeout(20000);
    page.on('pageerror', (error) => evidence.pageErrors.push(error.message));
    page.on('console', (message) => { if (message.type() === 'error') evidence.consoleErrors.push(message.text()); });
    page.on('request', (request) => { try { if (/^\/api(?:\/|$)/.test(new URL(request.url()).pathname)) evidence.unexpectedHttpApi.push(request.url()); } catch {} });
    await page.waitForFunction(() => Boolean(window.__TAURI__?.core?.invoke && window.desktop?.isDesktop));
    const info = await page.evaluate(() => window.desktop.getInfo());
    assert.equal(normalized(info.dataDirectory), normalized(await realpath(directory)), 'Refusing to mutate a ledger other than the new isolated test directory');
    assert.equal(info.runtime, 'tauri'); assert.equal(info.platform, 'win32');
    assert.match(info.version, /^\d+\.\d+\.\d+/);
    evidence.desktopInfo = info; evidence.url = page.url();
    await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: '主导航' }).getByRole('link')).toHaveText(['工作台', '财务记账', '项目账本', '合同管理', '材料商', '项目管理', '备忘录']);
    assert.deepEqual(await page.evaluate(() => ({ require: typeof window.require, process: typeof window.process })), { require: 'undefined', process: 'undefined' });
    return session;
  }
  async function invokeResult(session, command, args = null, options, raw) {
    const started = Date.now();
    const record = { command, ...(command === 'api_request' ? { method: args.method, path: args.path } : {}), ...(raw ? { rawBytes: raw.length, headers: options?.headers } : {}) };
    session.evidence.nativeCalls.push(record);
    const result = await timed(session.page.evaluate(async ({ command, args, options, raw }) => {
      try {
        const body = raw == null ? args : Uint8Array.from(atob(raw), (character) => character.charCodeAt(0));
        return { ok: true, value: await window.__TAURI__.core.invoke(command, body ?? undefined, options) };
      } catch (error) {
        return { ok: false, failure: { status: error?.status ?? 0, error: error?.error ?? error?.message ?? String(error), ...(error?.details === undefined ? {} : { details: error.details }) } };
      }
    }, { command, args, options, raw: raw?.toString('base64') }), 20000, `${command} ${args?.path || ''}`);
    record.durationMs = Date.now() - started;
    record.ok = result.ok; if (!result.ok) record.failure = result.failure;
    return result;
  }
  async function api(session, method, path, body = null) {
    const result = await invokeResult(session, 'api_request', { method, path, body });
    assert.equal(result.ok, true, `${method} ${path}: ${JSON.stringify(result.failure)}`);
    return result.value;
  }
  async function rejects(session, method, path, body, status) {
    const result = await invokeResult(session, 'api_request', { method, path, body: body ?? null });
    assert.equal(result.ok, false, `${method} ${path} must reject`);
    assert.equal(result.failure.status, status, JSON.stringify(result.failure));
    assert.ok(result.failure.error);
    return result.failure;
  }
  async function upload(session, bytes, name, kind) {
    const result = await invokeResult(session, 'upload_attachment', null, { headers: { 'x-workbench-kind': kind, 'x-workbench-name': encodeURIComponent(name) } }, bytes);
    assert.equal(result.ok, true, JSON.stringify(result.failure));
    assert.match(result.value.url, UPLOAD); assert.equal(result.value.original_name, name);
    const path = join(session.directory, 'uploads', basename(result.value.url));
    assert.deepEqual(await readFile(path), bytes, 'Raw IPC upload must preserve every byte on disk');
    return result.value;
  }
  async function protocolImage(session, relativeUrl) {
    const url = `http://workbench-upload.localhost/${basename(relativeUrl)}`;
    const [response, image] = await Promise.all([
      session.page.waitForResponse((candidate) => candidate.url() === url, { timeout: 12000 }),
      session.page.evaluate((src) => new Promise((done, reject) => {
        const image = new Image();
        const timer = setTimeout(() => { image.src = ''; reject(new Error('Attachment protocol image timed out')); }, 10000);
        image.onload = () => { clearTimeout(timer); done({ width: image.naturalWidth, height: image.naturalHeight, src: image.src }); };
        image.onerror = () => { clearTimeout(timer); reject(new Error(`Attachment protocol cannot decode ${src}`)); };
        image.src = src;
      }), url),
    ]);
    assert.equal(response.status(), 200); assert.match(response.headers()['content-type'] || '', /image\/png/i);
    assert.deepEqual(await response.body(), PNG); assert.deepEqual(image, { width: 1, height: 1, src: url });
    return { url, status: response.status(), mime: response.headers()['content-type'], bytes: PNG.length, ...image };
  }
  async function navigate(session, path) {
    // React Router navigation within the actual Tauri origin; never redirect this
    // WebView to a replacement test server or mutate an unrelated browser page.
    await session.page.evaluate((path) => { history.pushState({}, '', path); dispatchEvent(new PopStateEvent('popstate')); }, path);
    await expect(session.page).toHaveURL(new RegExp(`${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
  }
  async function resize(session, width, height) {
    const scale = await session.page.evaluate(() => devicePixelRatio);
    const state = await windows('resize', session, { Width: Math.round(width * scale), Height: Math.round(height * scale) });
    await poll(async () => {
      const actual = await session.page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      return Math.abs(actual.width - width) <= 3 && Math.abs(actual.height - height) <= 3 && actual;
    }, `Native client size ${width}x${height}`);
    return state;
  }
  async function close(session, assertTitlebar = false) {
    if (session.closed) return;
    await snapshotProcesses(session).catch((error) => { session.evidence.finalSnapshotError = failureJSON(error); });
    if (assertTitlebar && !session.exited) {
      await session.page.getByRole('button', { name: '关闭窗口', exact: true }).click({ noWaitAfter: true });
      const exit = await timed(session.exit, 15000, 'Titlebar close / native process exit');
      assert.equal(exit.code, 0, `Titlebar close did not exit cleanly: ${JSON.stringify(exit)}`);
      session.evidence.titlebarClosePassed = true;
    }
    if (!session.exited && !assertTitlebar && session.page && !session.page.isClosed()) {
      await session.page.getByRole('button', { name: '关闭窗口', exact: true }).click({ noWaitAfter: true, timeout: 2000 }).catch(() => {});
      await Promise.race([session.exit, delay(2000)]);
    }
    // A PID is killed only after its recorded start time is rechecked in the OS.
    // Also cover WebView descendants that outlive the app, without /IM or taskkill.
    const cleanupFailures = [];
    for (const member of [...session.owned.values()].reverse()) {
      try {
        const result = await windows('terminate', null, { ProcessId: member.pid, ExpectedStart: member.startedAtUtc });
        report.cleanup.push({ scenario: session.name, sequence: session.sequence, ...result });
        if (result.terminated) cleanupFailures.push(new Error(`Owned process ${member.pid} required forced termination after its natural-exit grace period`));
      } catch (error) {
        report.cleanup.push({ scenario: session.name, sequence: session.sequence, pid: member.pid, failure: failureJSON(error) });
        cleanupFailures.push(error);
      }
    }
    if (!session.exited && session.child.pid) {
      try {
        await snapshotProcesses(session).catch(() => {});
        if (session.identity) await windows('terminate', session);
        else {
          const requested = session.child.kill();
          report.cleanup.push({ scenario: session.name, sequence: session.sequence, pid: session.child.pid, originalChildHandleTerminationRequested: requested });
        }
        await timed(session.exit, 5000, 'Owned Tauri cleanup');
      } catch (error) { cleanupFailures.push(error); }
    }
    await session.browser?.close().catch(() => {});
    session.closed = true;
    if (active === session) active = null;
    if (cleanupFailures.length) throw new AggregateError(cleanupFailures, 'Some owned process identities could not be cleaned up safely');
  }
  async function snapshotBusiness(session, ids) {
    const values = {};
    for (const path of ['/projects', '/suppliers', '/contracts', '/transactions', '/material-prices', '/dashboard', `/contracts/${ids.contract.id}`, `/suppliers/${ids.supplier.id}`, `/projects/${ids.project.id}/ledger`]) values[path] = await api(session, 'GET', path);
    return values;
  }
  async function balance(session, ids, settled, supplierBalance) {
    const contract = await api(session, 'GET', `/contracts/${ids.contract.id}`);
    const payment = contract.payments.find((value) => value.id === ids.payment.id);
    assert.equal(payment.settled_amount, settled); assert.equal(payment.remaining_amount, 60000 - settled);
    assert.equal(payment.status, settled === 60000 ? 'paid' : 'pending');
    assert.equal(payment.actual_date, settled === 60000 ? config.today : null);
    const supplier = await api(session, 'GET', `/suppliers/${ids.supplier.id}`);
    assert.deepEqual(supplier.summary, { purchase_total: 100000, paid_total: 100000 - supplierBalance, payable_balance: supplierBalance });
    return { payment, supplier: supplier.summary, contract: contract.summary };
  }
  async function scenario(name, directory) {
    let session;
    await step(`${name}: launch isolated native app and validate ownership`, async () => {
      session = await launch(name, 1, directory);
      assert.deepEqual(await api(session, 'GET', '/health'), { ok: true });
      for (const path of ['/projects', '/suppliers', '/contracts', '/transactions', '/material-prices']) assert.equal((await api(session, 'GET', path)).total, 0, `New ledger must be empty: ${path}`);
      assert.equal((await api(session, 'GET', '/dashboard')).today, config.today);
      return session.evidence.desktopInfo;
    });
    const attachments = {};
    await step(`${name}: raw binary IPC uploads, disk equality and custom protocol`, async () => {
      attachments.voucher = await upload(session, PNG, '原生验收 凭证.PNG', 'voucher');
      attachments.contract = await upload(session, PNG, '原生验收 合同.png', 'contract');
      attachments.pdf = await upload(session, PDF, '原生验收 合同.pdf', 'contract');
      const bad = await invokeResult(session, 'upload_attachment', null, { headers: { 'x-workbench-kind': 'voucher', 'x-workbench-name': encodeURIComponent('伪装图片.png') } }, Buffer.from('<html>not an image</html>'));
      assert.equal(bad.ok, false); assert.equal(bad.failure.status, 415);
      const pdfVoucher = await invokeResult(session, 'upload_attachment', null, { headers: { 'x-workbench-kind': 'voucher', 'x-workbench-name': 'invalid.pdf' } }, PDF);
      assert.equal(pdfVoucher.ok, false); assert.equal(pdfVoucher.failure.status, 415);
      for (const relativeUrl of ['../../workbench.sqlite', 'https://example.com/file.pdf', '/uploads/../workbench.sqlite', 'file:///C:/Windows/notepad.exe']) {
        const rejected = await invokeResult(session, 'open_attachment', { relativeUrl });
        assert.equal(rejected.ok, false); assert.equal(rejected.failure.status, 400);
      }
      return { attachments, protocol: await protocolImage(session, attachments.voucher.url), rejectedUploads: [bad.failure, pdfVoucher.failure] };
    });
    await step(`${name}: native IPC CRUD across projects, suppliers, contracts and payments`, async () => {
      const projectBody = { name: '临时 CRUD 项目', location: '虚构地址', status: 'active', note: '仅隔离验收' };
      const project = await api(session, 'POST', '/projects', projectBody);
      assert.equal((await api(session, 'PUT', `/projects/${project.id}`, { ...projectBody, name: '修改后的临时项目' })).name, '修改后的临时项目');
      const supplierBody = { name: '临时材料商', category: '钢材', contact: '测试联系人' };
      const supplier = await api(session, 'POST', '/suppliers', supplierBody);
      assert.equal((await api(session, 'PUT', `/suppliers/${supplier.id}`, { ...supplierBody, contact: '修改联系人' })).contact, '修改联系人');
      const contractBody = { project_id: project.id, supplier_id: supplier.id, type: 'procurement', number: 'RUST-TEMP', name: '临时合同', counterparty: '临时材料商', amount: 30000, sign_date: config.today, start_date: config.today, end_date: day(config.today, 20) };
      const contract = await api(session, 'POST', '/contracts', contractBody);
      assert.equal((await api(session, 'PUT', `/contracts/${contract.id}`, { ...contractBody, name: '修改临时合同' })).name, '修改临时合同');
      const paymentBody = { name: '临时节点', direction: 'payable', amount: 10000, planned_date: day(config.today, 3) };
      const payment = await api(session, 'POST', `/contracts/${contract.id}/payments`, paymentBody);
      assert.equal((await api(session, 'PUT', `/payments/${payment.id}`, { ...paymentBody, amount: 12000 })).amount, 12000);
      for (const path of [`/payments/${payment.id}`, `/contracts/${contract.id}`, `/suppliers/${supplier.id}`, `/projects/${project.id}`]) assert.equal(await api(session, 'DELETE', path), null);
      await rejects(session, 'GET', `/contracts/${contract.id}`, null, 404);
      await rejects(session, 'GET', `/suppliers/${supplier.id}`, null, 404);
      assert.equal((await api(session, 'GET', '/projects')).total, 0);
      return { deleted: { project: project.id, supplier: supplier.id, contract: contract.id, payment: payment.id } };
    });
    const ids = {};
    await step(`${name}: financial relations, settlement recomputation and rejected-write rollback`, async () => {
      ids.project = await api(session, 'POST', '/projects', { name: 'Rust 桌面验收项目（虚构）', location: '隔离验收地址', note: '重启后应保留' });
      ids.supplier = await api(session, 'POST', '/suppliers', { name: 'Rust 验收钢材商（虚构）', category: ' 钢材 , 水泥 ,钢材, ', contact: '李师傅', is_favorite: 1 });
      assert.equal(ids.supplier.category, '钢材,水泥');
      ids.contract = await api(session, 'POST', '/contracts', { project_id: ids.project.id, supplier_id: ids.supplier.id, type: 'procurement', number: 'RUST-CG-001', name: 'Rust 桌面验收采购合同', counterparty: ids.supplier.name, amount: 100000, sign_date: day(config.today, -10), start_date: day(config.today, -10), end_date: day(config.today, 20), attachment_url: attachments.contract.url });
      ids.payment = await api(session, 'POST', `/contracts/${ids.contract.id}/payments`, { name: '首批材料款', direction: 'payable', amount: 60000, planned_date: day(config.today, 3) });
      ids.tail = await api(session, 'POST', `/contracts/${ids.contract.id}/payments`, { name: '尾款', direction: 'payable', amount: 40000, planned_date: day(config.today, 15) });
      const body = { project_id: ids.project.id, contract_id: ids.contract.id, payment_id: ids.payment.id, type: 'expense', category: '材料款', amount: 25000, date: config.today, counterparty: ids.supplier.name, note: 'Rust 重启持久化验收', voucher_url: attachments.voucher.url };
      ids.transaction = await api(session, 'POST', '/transactions', body);
      assert.equal(ids.transaction.supplier_id, ids.supplier.id);
      const second = await api(session, 'POST', '/transactions', { ...body, amount: 35000, note: '临时结清节点' });
      const settled = await balance(session, ids, 60000, 40000);
      await api(session, 'PUT', `/transactions/${second.id}`, { ...body, amount: 30000, note: '临时修改付款' });
      const edited = await balance(session, ids, 55000, 45000);
      assert.equal(await api(session, 'DELETE', `/transactions/${second.id}`), null);
      await balance(session, ids, 25000, 75000);
      await rejects(session, 'POST', '/transactions', { ...body, amount: 35001 }, 400);
      await rejects(session, 'POST', '/transactions', { ...body, amount: 1.5 }, 400);
      await rejects(session, 'POST', '/transactions', { ...body, voucher_url: '/uploads/../workbench.sqlite' }, 400);
      for (const path of [`/projects/${ids.project.id}`, `/suppliers/${ids.supplier.id}`, `/contracts/${ids.contract.id}`, `/payments/${ids.payment.id}`]) await rejects(session, 'DELETE', path, null, 409);
      const refund = await api(session, 'POST', '/transactions', { ...body, payment_id: null, type: 'income', category: '其他', amount: 5000, note: '临时退款' });
      const refundSummary = (await api(session, 'GET', `/suppliers/${ids.supplier.id}`)).summary;
      assert.deepEqual(refundSummary, { purchase_total: 100000, paid_total: 20000, payable_balance: 80000 });
      await api(session, 'DELETE', `/transactions/${refund.id}`);
      assert.deepEqual((await api(session, 'GET', `/projects/${ids.project.id}/ledger`)).summary, { income: 0, expense: 25000, balance: -25000 });
      const dashboard = await api(session, 'GET', '/dashboard');
      assert.equal(dashboard.today, config.today);
      assert.ok(dashboard.reminders.payable.some((reminder) => reminder.payment_id === ids.payment.id && reminder.amount === 35000));
      assert.equal((await api(session, 'GET', '/transactions')).total, 1, 'Failed writes and temporary settlements must not leave financial rows');
      return { ids, settled, edited, refundSummary, final: await balance(session, ids, 25000, 75000) };
    });
    await step(`${name}: material prices CRUD, full filters, latest/history and unchanged finance`, async () => {
      const before = (await api(session, 'GET', `/suppliers/${ids.supplier.id}`)).summary;
      const quote = { supplier_id: ids.supplier.id, material_name: '高强螺纹钢', category: '旧分类', specification: 'HRB400 Φ20', brand: '验收品牌', unit: '吨', unit_price: 385050, quote_date: day(config.today, -1), tax_status: 'included', notes: '原生报价验收' };
      ids.oldQuote = await api(session, 'POST', '/material-prices', quote);
      ids.newQuote = await api(session, 'POST', '/material-prices', { ...quote, category: '钢材', unit_price: 392000, quote_date: config.today });
      const excluded = await api(session, 'POST', '/material-prices', { ...quote, tax_status: 'excluded', unit_price: 410000, quote_date: config.today });
      assert.equal((await api(session, 'GET', '/material-prices?latest=1')).total, 2);
      assert.equal((await api(session, 'GET', query('/material-prices', { latest: 1, category: '旧分类', tax_status: 'included' }))).total, 0);
      assert.deepEqual((await api(session, 'GET', query('/material-prices', { latest: 1, category: '旧分类', tax_status: 'excluded' }))).items.map((item) => item.id), [excluded.id]);
      assert.equal((await api(session, 'GET', query('/material-prices', { latest: 1, date_to: day(config.today, -1) }))).total, 0);
      assert.equal((await api(session, 'GET', query('/material-prices', { q: '李师傅' }))).total, 3);
      const filtered = await api(session, 'GET', query('/material-prices', { supplier_id: ids.supplier.id, category: '钢材', specification: quote.specification, brand: quote.brand, unit: quote.unit, tax_status: 'included', date_from: day(config.today, -2), date_to: config.today, price_min: 390000, price_max: 400000, sort: 'price_asc', limit: 1, offset: 0 }));
      assert.equal(filtered.total, 1); assert.equal(filtered.items[0].id, ids.newQuote.id);
      const history = await api(session, 'GET', `/material-prices/${ids.newQuote.id}/history`);
      assert.equal(history.total, 2); assert.deepEqual(history.items.map((item) => item.id), [ids.newQuote.id, ids.oldQuote.id]);
      ids.oldQuote = await api(session, 'PUT', `/material-prices/${ids.oldQuote.id}`, { ...quote, unit_price: 380000, notes: '修改后的历史报价' });
      assert.equal(ids.oldQuote.unit_price, 380000);
      assert.equal(await api(session, 'DELETE', `/material-prices/${excluded.id}`), null);
      await rejects(session, 'GET', '/material-prices?price_min=2&price_max=1', null, 400);
      const after = (await api(session, 'GET', `/suppliers/${ids.supplier.id}`)).summary;
      assert.deepEqual(after, before);
      assert.deepEqual((await api(session, 'GET', '/transactions')).summary, { income: 0, expense: 25000, balance: -25000 });
      return { filtered, history, financialSummaryBefore: before, financialSummaryAfter: after };
    });
    await step(`${name}: actual titlebar minimize, maximize and restore`, async () => {
      const states = [];
      session.evidence.windowStates = states;
      await windows('restore', session);
      await session.page.getByRole('button', { name: '最大化或还原窗口', exact: true }).click();
      states.push(await poll(async () => { const state = await windows('inspect', session); return state.maximized && state; }, 'Actual HWND maximization'));
      await session.page.getByRole('button', { name: '最大化或还原窗口', exact: true }).click();
      states.push(await poll(async () => { const state = await windows('inspect', session); return !state.maximized && state; }, 'Actual HWND restoration'));
      await session.page.getByRole('button', { name: '最小化窗口', exact: true }).click();
      states.push(await poll(async () => {
        const state = await windows('inspect', session);
        session.evidence.minimization ??= [];
        session.evidence.minimization.push(state);
        return state.minimized && state;
      }, 'Actual HWND minimization'));
      states.push(await windows('restore', session));
      await poll(async () => !(await windows('inspect', session)).minimized, 'Actual HWND restore after minimize');
      await resize(session, 1360, 860);
      return states;
    });
    await step(`${name}: native keyboard shortcuts`, async () => {
      await navigate(session, '/');
      await session.page.keyboard.press('Alt+6');
      await expect(session.page).toHaveURL(/\/projects$/);
      await expect(session.page.getByRole('heading', { name: '项目管理', exact: true })).toBeVisible();
      await session.page.keyboard.press('Control+n');
      await expect(session.page.getByRole('dialog', { name: '新建项目', exact: true })).toBeVisible();
      await session.page.keyboard.press('Escape');
      await expect(session.page.getByRole('dialog')).toHaveCount(0);
      await session.page.keyboard.press('F1');
      await expect(session.page.getByRole('dialog', { name: '使用帮助', exact: true })).toBeVisible();
      await session.page.keyboard.press('Escape');
      await expect(session.page.getByRole('dialog')).toHaveCount(0);
      const diagnostics = session.evidence.refreshDiagnostic = { events: [], observations: [] };
      const onDiagnostic = message => { const text = message.text(); if (!text.startsWith('WORKBENCH_KEY_DIAGNOSTIC:')) return; try { diagnostics.events.push(JSON.parse(text.slice('WORKBENCH_KEY_DIAGNOSTIC:'.length))); } catch (error) { diagnostics.events.push({ parseError: error.message, text }); } };
      session.page.on('console', onDiagnostic);
      const readRefreshState = () => session.page.evaluate(() => ({ at: Date.now(), timeOrigin: performance.timeOrigin, url: location.href, tauriInternals: !!window.__TAURI_INTERNALS__, tauriInvoke: typeof window.__TAURI__?.core?.invoke, activeElement: document.activeElement?.outerHTML, toasts: [...document.querySelectorAll('.toast-region, .toast, [role="status"]')].map(element => ({ text: element.textContent, html: element.outerHTML })), dialogs: [...document.querySelectorAll('dialog[open], [role="dialog"]')].map(element => ({ text: element.textContent, html: element.outerHTML })) }));
      try {
        await session.page.evaluate(() => {
          const record = value => console.debug('WORKBENCH_KEY_DIAGNOSTIC:' + JSON.stringify({ at: Date.now(), timeOrigin: performance.timeOrigin, url: location.href, tauriInternals: !!window.__TAURI_INTERNALS__, ...value }));
          window.__refreshDiagnosticKeydown = event => { const value = { type: 'keydown', key: event.key, code: event.code, ctrl: event.ctrlKey, meta: event.metaKey, repeat: event.repeat, isTrusted: event.isTrusted, initialDefaultPrevented: event.defaultPrevented }; queueMicrotask(() => record({ ...value, defaultPrevented: event.defaultPrevented })); };
          window.addEventListener('keydown', window.__refreshDiagnosticKeydown, false);
          window.__refreshDiagnosticObserver = new MutationObserver(() => { const toasts = [...document.querySelectorAll('.toast')].map(element => ({ text: element.textContent, html: element.outerHTML })); if (toasts.length) record({ type: 'toast', toasts }); });
          window.__refreshDiagnosticObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
        });
        diagnostics.observations.push({ phase: 'before', ...await readRefreshState() });
        const refreshOrigin = diagnostics.observations[0].timeOrigin;
        await session.page.keyboard.press('Control+r');
        diagnostics.observations.push({ phase: 'immediately-after', ...await readRefreshState() });
        const refreshToast = session.page.locator('.toast').filter({ hasText: '已刷新当前工作区' });
        await expect(refreshToast).toBeVisible();
        assert.equal(await refreshToast.evaluate(element => [...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join('').trim()), '已刷新当前工作区', 'Ctrl+R must display the exact refresh notification');
        assert.equal(await session.page.evaluate(() => performance.timeOrigin), refreshOrigin, 'Ctrl+R must refresh data without reloading the document');
        return { navigation: 'Alt+6', new: 'Ctrl+N', help: 'F1', refresh: 'Ctrl+R', documentReloaded: false };
      } finally {
        diagnostics.observations.push({ phase: 'finally', ...await readRefreshState().catch(error => ({ error: failureJSON(error) })) });
        await session.page.evaluate(() => { if (window.__refreshDiagnosticKeydown) window.removeEventListener('keydown', window.__refreshDiagnosticKeydown, false); window.__refreshDiagnosticObserver?.disconnect(); }).catch(() => {});
        session.page.off('console', onDiagnostic); await save();
      }
    });
    await step(`${name}: native renderer UI, reminder payment/upload/edit/delete and image previews`, async () => {
      await navigate(session, '/'); await session.page.reload();
      await expect(session.page.getByRole('heading', { name: '快捷记账', exact: true })).toBeVisible();
      await screenshot(session, '01-home');
      await session.page.locator(`a[href*="payment_id=${ids.payment.id}"]`).first().click();
      await expect(session.page.locator('input[inputmode="decimal"]')).toHaveValue('350.00');
      await expect(session.page.getByLabel(/^关联合同/)).toHaveValue(String(ids.contract.id));
      await session.page.getByLabel(/^记账日期/).fill(config.today);
      const input = session.page.locator('input[type="file"]');
      await input.setInputFiles({ name: '界面原始字节 凭证.png', mimeType: 'image/png', buffer: PNG });
      await expect(session.page.getByRole('button', { name: '预览凭证', exact: true })).toBeVisible();
      await expect(input).toBeEnabled();
      await session.page.locator('form button[type="submit"]').click();
      await expect(session.page).toHaveURL(new RegExp(`/contracts/${ids.contract.id}$`));
      await balance(session, ids, 60000, 40000);
      const created = (await api(session, 'GET', '/transactions')).items.find((transaction) => transaction.id !== ids.transaction.id);
      assert.ok(created); assert.equal(created.amount, 35000); assert.match(created.voucher_url, UPLOAD);
      assert.deepEqual(await readFile(join(directory, 'uploads', basename(created.voucher_url))), PNG);
      await navigate(session, `/transactions/${created.id}/edit`);
      await session.page.locator('input[inputmode="decimal"]').fill('300.00');
      await session.page.locator('form button[type="submit"]').click();
      await poll(async () => (await api(session, 'GET', `/transactions/${created.id}`)).amount === 30000, 'UI transaction update');
      await balance(session, ids, 55000, 45000);
      await navigate(session, `/transactions/${created.id}/edit`);
      await session.page.getByRole('button', { name: '删除', exact: true }).click();
      await session.page.getByRole('dialog').getByRole('button', { name: '确认删除', exact: true }).click();
      await expect(session.page).toHaveURL(/\/transactions$/);
      await balance(session, ids, 25000, 75000);
      await session.page.getByRole('button', { name: '预览凭证', exact: true }).click();
      const preview = session.page.getByRole('dialog').getByRole('img', { name: '已上传的记账凭证', exact: true });
      await expect.poll(() => preview.evaluate((image) => image.complete && image.naturalWidth > 0)).toBe(true);
      await screenshot(session, '02-voucher-preview'); await session.page.keyboard.press('Escape');
      await navigate(session, `/contracts/${ids.contract.id}`);
      await session.page.getByRole('button', { name: '预览合同扫描件', exact: true }).click();
      await expect.poll(() => session.page.getByRole('img', { name: '已上传的合同扫描件', exact: true }).evaluate((image) => image.complete && image.naturalWidth > 0)).toBe(true);
      await screenshot(session, '03-contract-preview'); await session.page.keyboard.press('Escape');
      return { uiTransactionId: created.id, voucherUrl: created.voucher_url, finance: await balance(session, ids, 25000, 75000) };
    });
    await step(`${name}: lazy routes, minimum native window, modal focus and price history`, async () => {
      await navigate(session, '/suppliers/prices');
      await expect(session.page.getByRole('row').filter({ hasText: '高强螺纹钢' })).toHaveCount(2);
      await session.page.getByRole('checkbox', { name: '每组只看最新报价' }).check();
      await expect(session.page.getByRole('row').filter({ hasText: '高强螺纹钢' })).toHaveCount(1);
      await session.page.getByRole('row').filter({ hasText: '高强螺纹钢' }).getByRole('button', { name: '历史', exact: true }).click();
      await expect(session.page.getByRole('dialog').getByRole('row')).toHaveCount(3);
      await screenshot(session, '04-price-history'); await session.page.keyboard.press('Escape');
      await navigate(session, '/');
      await resize(session, 1000, 680);
      const layout = await session.page.evaluate(() => ({ width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth, titleHeight: document.querySelector('.desktop-titlebar')?.getBoundingClientRect().height, sidebar: document.querySelector('.desktop-sidebar')?.getBoundingClientRect().width }));
      assert.ok(layout.scrollWidth <= layout.width); assert.equal(layout.titleHeight, 36); assert.ok(layout.sidebar >= 150 && layout.sidebar <= 220);
      const button = session.page.getByRole('button', { name: '记支出', exact: true });
      await button.click();
      await expect(session.page.getByRole('dialog')).toBeVisible();
      await expect(session.page.locator('input[inputmode="decimal"]')).toBeVisible();
      const box = await session.page.getByRole('dialog').boundingBox();
      assert.ok(box && box.x >= -1 && box.y >= -1 && box.x + box.width <= layout.width + 1 && box.y + box.height <= layout.height + 1);
      await screenshot(session, '05-minimum-window');
      await session.page.keyboard.press('Escape');
      await expect(session.page.getByRole('dialog')).toHaveCount(0); await expect(button).toBeFocused();
      await resize(session, 1360, 860);
      return layout;
    });
    let beforeRestart;
    await step(`${name}: close through native titlebar and stop only owned processes`, async () => {
      beforeRestart = await snapshotBusiness(session, ids);
      assert.deepEqual(session.evidence.pageErrors, []); assert.deepEqual(session.evidence.unexpectedHttpApi, []);
      await close(session, true);
      assert.equal((await readFile(join(directory, 'workbench.sqlite'))).subarray(0, 16).toString(), 'SQLite format 3\u0000');
      return { exit: session.evidence.exit, databaseSha256: await sha256(join(directory, 'workbench.sqlite')) };
    });
    await step(`${name}: restart same native ledger and verify exact financial/quote persistence`, async () => {
      session = await launch(name, 2, directory);
      const afterRestart = await snapshotBusiness(session, ids);
      assert.deepEqual(afterRestart, beforeRestart, 'All business projections and stored attachment references must survive restart');
      for (const [key, value] of Object.entries(attachments)) assert.deepEqual(await readFile(join(directory, 'uploads', basename(value.url))), key === 'pdf' ? PDF : PNG);
      const protocol = await protocolImage(session, attachments.voucher.url);
      await navigate(session, '/transactions');
      await expect(session.page.getByLabel('当前筛选汇总')).toContainText('250.00');
      await screenshot(session, '06-restarted-ledger');
      assert.deepEqual(session.evidence.pageErrors, []); assert.deepEqual(session.evidence.unexpectedHttpApi, []);
      await close(session, true);
      return { persisted: afterRestart, protocol, exit: session.evidence.exit };
    });
  }
  let failure;
  try {
    await save();
    console.log(`Evidence: ${evidencePath}`);
    await step('Validate packaged EXE and create isolated ASCII temporary root', async () => {
      if (!config.exe) throw new Error('Provide --exe PATH, positional EXE, or WORKBENCH_RUST_EXE. No desktop app was launched.');
      config.exe = await realpath(resolve(config.exe));
      assert.equal((await stat(config.exe)).isFile(), true); assert.match(config.exe, /\.exe$/i);
      const parent = await realpath(resolve(config.dataRoot));
      assert.ok(isAbsolute(parent) && !/[^\x00-\x7F]/.test(parent), 'The data root must be an existing ASCII path for a true English-path test; pass --data-root C:\\Temp.');
      assert.equal((await stat(parent)).isDirectory(), true);
      report.config.exe = config.exe; report.executableSha256 = await sha256(config.exe);
      report.isolatedRoot = await mkdtemp(join(parent, 'workbench-rust-cdp-'));
      await writeFile(join(report.isolatedRoot, 'owned-run.json'), JSON.stringify({ runId: report.runId, evidencePath }, null, 2));
      return { executable: config.exe, executableSha256: report.executableSha256, isolatedRoot: report.isolatedRoot, retained: true };
    });
    for (const name of config.scenario === 'all' ? ['english', 'chinese'] : [config.scenario]) {
      const directory = join(report.isolatedRoot, name === 'english' ? 'english-data' : '中文路径 账本');
      await mkdir(directory);
      assert.equal(/[^\x00-\x7F]/.test(directory), name === 'chinese');
      await scenario(name, directory);
    }
  } catch (error) { failure = error; report.error = failureJSON(error); }
  finally {
    for (const session of sessions) {
      try { await close(session); } catch (error) { report.cleanup.push({ scenario: session.name, sequence: session.sequence, error: failureJSON(error) }); failure ??= error; }
    }
    report.finishedAt = new Date().toISOString(); report.status = failure ? 'failed' : 'passed';
    await save();
    console.log(JSON.stringify({ status: report.status, evidence: evidencePath, isolatedData: report.isolatedRoot, screenshots: report.screenshots.map((image) => image.path) }, null, 2));
  }
  if (failure) throw failure;
}

try {
  const config = options(process.argv.slice(2));
  if (config.help) console.log(HELP);
  else await main(config);
} catch (error) {
  console.error(error?.stack || error);
  process.exitCode = 1;
}
