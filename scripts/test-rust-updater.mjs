#!/usr/bin/env node
/**
 * Focused Windows/Tauri updater acceptance against an explicit beta.10 release EXE.
 * Optional live beta.11 candidate verification; never downloads or launches NSIS.
 *
 * Real native checks run before page-only updater mocks. All executable copies,
 * ledgers, WebView2 profiles, screenshots and JSON evidence are newly created and
 * retained. WORKBENCH_DATA_DIR stays set, including the portable scenario, so an
 * actual installer can never be launched by this acceptance run.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, createReadStream, openSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CURRENT = '2.0.0-beta.10';
const FUTURE = '2.0.0-beta.11';
const NOTES = `Beta.11 合成验收版本；以下内容必须作为纯文本显示。\n<script>window.__updaterNotesExecuted = true</script>\n<img src=x onerror="window.__updaterNotesExecuted = true">\n保留账本、附件与备份。\nartifact-${'x'.repeat(240)}`;
const CHECK_ERROR = '模拟 GitHub 连接失败，请稍后重试。';
const INSTALL_ERROR = '模拟安装包签名校验失败，已停止更新。';
const RESTART_MESSAGE = '模拟安装器启动失败。本地业务服务已关闭，请退出并重新打开程序。';
const HELP = `Usage: node scripts/test-rust-updater.mjs --exe PATH [options]

  --exe PATH          Explicit beta.10 release EXE (or WORKBENCH_RUST_EXE).
  --data-root PATH    Existing parent for NEW isolated folders (default OS temp).
  --artifacts PATH    Evidence parent (default test-results/rust-updater).
  --timeout-ms N      Startup deadline, 10000..180000 (default 60000).
  --expect-update V   Require the live GitHub updater check to find V; use 'none'
                      for the pre-release baseline (default).
  --help              Print help without creating files or launching a process.

Requires Windows, WebView2 and this checkout's @playwright/test dependency.
Copies only the supplied EXE into new installed/portable fixture directories;
never launches or modifies the source EXE. Refuses another Rust Beta instance,
checks CDP PID/start-time ownership and desktop_info isolation before mutations,
and closes only processes owned by this run. No existing ledger is accepted.

Native acceptance validates the actual GitHub discovery result and, when a
candidate exists, release/version/URL and Tauri updater metadata consistency.
latest.json is unsigned; payload signature/version binding is not checked here.
--expect-update does not download or install either payload; NSIS and upgrade-data
acceptance require a disposable VM/user and a separately recorded Windows run.
The synthetic UI scenarios cover checking/current/error states, escaped notes,
confirmation, progress, modal pointer/focus/keyboard lock, recoverable error,
restart-required exit and portable ZIP flow at a 1000x680 minimum viewport. They
mock updater IPC only; business/window calls remain native. Installed mode is a
supplied EXE copy without portable.flag, not NSIS setup. Actual signed installation
is intentionally not executed. Exit 0 = all assertions pass; 2 = only GitHub 429;
1 = another assertion, setup or cleanup failure. Network errors stay real.
`;

let interrupted = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { interrupted = true; });
const delay = ms => new Promise(done => setTimeout(done, ms));
const failure = error => ({ name: error?.name || 'Error', message: error?.message || String(error), stack: error?.stack });
const normalized = path => resolve(String(path).replace(/^\\\\\?\\/, '')).replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
const within = (root, path) => normalized(path).startsWith(normalized(root) + '\\');

function options(args) {
  if (args.includes('--help') || args.includes('-h')) {
    assert.equal(args.length, 1, '--help takes no other arguments');
    return { help: true };
  }
  const result = { exe: process.env.WORKBENCH_RUST_EXE, dataRoot: tmpdir(), artifacts: join(ROOT, 'test-results', 'rust-updater'), timeoutMs: 60000, expectedUpdate: 'none' };
  const fields = new Map([['--exe', 'exe'], ['--data-root', 'dataRoot'], ['--artifacts', 'artifacts'], ['--timeout-ms', 'timeoutMs'], ['--expect-update', 'expectedUpdate']]);
  const seen = new Set();
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    assert.ok(fields.has(argument) && !seen.has(argument), `Unknown or duplicate option: ${argument}`);
    seen.add(argument);
    const value = args[++index];
    assert.ok(value && !value.startsWith('--'), `Missing value for ${argument}`);
    result[fields.get(argument)] = value;
  }
  assert.ok(result.exe, 'Supply an explicit beta.10 release EXE with --exe PATH');
  result.timeoutMs = Number(result.timeoutMs);
  assert.ok(Number.isSafeInteger(result.timeoutMs) && result.timeoutMs >= 10000 && result.timeoutMs <= 180000, 'Invalid --timeout-ms');
  assert.ok(result.expectedUpdate === 'none' || result.expectedUpdate === FUTURE, '--expect-update must be none or 2.0.0-beta.11');
  return result;
}
async function bounded(promise, milliseconds, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${milliseconds}ms`)), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}
async function poll(operation, label, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    if (interrupted) throw new Error('Interrupted; cleaning up owned processes');
    try { const value = await operation(); if (value) return value; } catch (error) { last = error; }
    await delay(200);
  }
  throw new Error(`${label} timed out${last ? ': ' + last.message : ''}`);
}
async function digest(path) {
  const hash = createHash('sha256'); let bytes = 0;
  for await (const part of createReadStream(path)) { bytes += part.length; hash.update(part); }
  return { bytes, sha256: hash.digest('hex') };
}
async function unusedPort() {
  const server = createServer();
  await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
  const port = server.address().port;
  await new Promise((done, reject) => server.close(error => error ? reject(error) : done()));
  return port;
}
async function helperLiteral(file, name) {
  // Extract an audited literal without importing or executing another test runner.
  const source = await readFile(join(ROOT, 'scripts', file), 'utf8');
  const marker = `const ${name} = String.raw` + '`';
  const start = source.indexOf(marker), end = source.indexOf('\n`;', start + marker.length);
  assert.ok(start >= 0 && end > start && source.indexOf(marker, start + 1) < 0, `Cannot uniquely find ${name} in ${file}`);
  const literal = source.slice(start + marker.length, end);
  assert.ok(!literal.includes('${'), 'Owned-process helper must contain no JavaScript interpolation');
  return literal;
}

async function main(config) {
  assert.equal(process.platform, 'win32', 'This acceptance script requires Windows/WebView2');
  config.exe = await realpath(resolve(config.exe));
  assert.ok((await stat(config.exe)).isFile() && /\.exe$/i.test(config.exe), '--exe must name an existing EXE');
  config.dataRoot = await realpath(resolve(config.dataRoot));
  assert.ok((await stat(config.dataRoot)).isDirectory(), '--data-root must be an existing parent, never a ledger');
  config.artifacts = resolve(config.artifacts);
  await mkdir(config.artifacts, { recursive: true });
  const artifacts = await mkdtemp(join(config.artifacts, 'run-'));
  const runRoot = await mkdtemp(join(config.dataRoot, 'workbench-updater-'));
  const evidencePath = join(artifacts, 'evidence.json');
  const helperPath = join(artifacts, 'owned-window.ps1');
  let helper = await helperLiteral('test-rust-desktop.mjs', 'WINDOW_HELPER');
  const inventoryGuard = "$_.ProcessName -eq 'engineering-workbench' -or $_.MainWindowTitle";
  assert.equal(helper.split(inventoryGuard).length, 2, 'Owned-process inventory guard changed; review helper extraction');
  helper = helper.replace(inventoryGuard, "$_.ProcessName -eq 'engineering-workbench' -or $_.ProcessName -eq '工程工作台-Rust' -or $_.MainWindowTitle");
  await writeFile(helperPath, '\uFEFF' + helper, { encoding: 'utf8', flag: 'wx' });
  const report = {
    schemaVersion: 1, runId: randomUUID(), startedAt: new Date().toISOString(), status: 'running', config,
    paths: { artifacts, runRoot, evidencePath }, sourceExe: await digest(config.exe), steps: [], sessions: [], screenshots: [], layouts: [], cleanup: [],
    restrictions: { onlyNewCopiesAndLedgers: true, isolatedDataOverrideAlwaysSet: true, pidAndCreationTimeChecked: true, originalExeNeverLaunched: true, productTestHooks: false, replacementServer: false, realInstallerExecuted: false },
    coverage: {
      native: ['update_state', 'live GitHub check_for_update', 'exact expected release or no-update assertion', 'GitHub release and Tauri updater metadata consistency when an installable candidate exists', 'isolated install_update rejection', 'portable.flag and portable install_update rejection'],
      syntheticUI: ['beta.11 updater IPC only', 'wrapped workbench-update listener', 'real business/window IPC pass-through'],
    },
    limitations: [
      'Installed mode means a supplied EXE copy without portable.flag; this does not prove NSIS installation or the NSIS payload bytes.',
      'The live GitHub check validates selected release/version/URL and updater metadata consistency. latest.json is unsigned; payload signatures and signed version binding are verified only after payload download, which this preflight does not perform.',
      'Future-version progress and failure UI are synthetic page-only updater IPC/events; no signed payload is downloaded or installed.',
      'Screenshots capture the actual WebView; pointer and keyboard input are scoped to its CDP target.',
    ],
  };
  const sessions = [];
  let active;
  const save = () => writeFile(evidencePath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

  async function windows(action, session, extra = {}) {
    const fields = {
      ...(action === 'inventory' ? { Executable: config.exe } : {}),
      ...(session ? { Executable: session.exe, ProcessId: session.child.pid } : {}),
      ...(session?.identity ? { ExpectedStart: session.identity.startedAtUtc } : {}),
      ...(session?.windowHandle ? { ExpectedWindow: session.windowHandle } : {}), ...extra,
    };
    const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helperPath, '-Action', action];
    for (const [key, value] of Object.entries(fields)) args.push(`-${key}`, String(value));
    return new Promise((done, reject) => {
      const child = spawn(powershell, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '', settled = false;
      const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : done(value); };
      const timer = setTimeout(() => { child.kill(); finish(new Error(`Owned-window ${action} timed out`)); }, 20000);
      child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
      child.stdout.on('data', text => { stdout += text; }); child.stderr.on('data', text => { stderr += text; });
      child.on('error', error => finish(error));
      child.on('close', code => {
        if (code !== 0) return finish(new Error(`Owned-window ${action} exited ${code}: ${stderr || stdout}`));
        try {
          const value = JSON.parse(stdout.replace(/^\uFEFF/, '').trim());
          if (session && value.handle) session.windowHandle ??= value.handle;
          finish(null, value);
        } catch (error) { finish(new Error(`Invalid owned-window ${action} JSON: ${error.message}; ${stdout}; ${stderr}`)); }
      });
    });
  }
  async function screenshot(session, label) {
    const path = join(artifacts, `${String(report.screenshots.length + 1).padStart(2, '0')}-${session.name}-${label}.png`);
    await session.page.screenshot({ path, fullPage: false, timeout: 10000 });
    report.screenshots.push({ path, session: session.name, label, url: session.page.url(), at: new Date().toISOString() });
    return path;
  }
  async function step(name, operation, { continueAfterFailure = false } = {}) {
    if (interrupted) throw new Error('Interrupted; cleaning up owned processes');
    const record = { name, status: 'running', startedAt: new Date().toISOString() };
    report.steps.push(record); await save(); console.log(`RUN ${name}`);
    try {
      const value = await operation(); record.status = 'passed';
      if (value !== undefined) record.details = value?.child && value?.evidence
        ? { session: value.name, exe: value.exe, directory: value.directory, desktopInfo: value.evidence.desktopInfo }
        : value;
      console.log(`PASS ${name}`); return value;
    } catch (error) {
      record.status = 'failed'; record.error = failure(error);
      if (active?.page && !active.page.isClosed()) await screenshot(active, `failure-${report.steps.length}`).catch(capture => { record.captureError = failure(capture); });
      if (continueAfterFailure) { console.error(`FAIL (continuing independent scenarios) ${name}: ${error.message}`); return; }
      throw error;
    } finally { record.finishedAt = new Date().toISOString(); await save(); }
  }
  async function snapshotProcesses(session, port = 0) {
    if (session.exited || !session.child.pid) return;
    const value = await windows('tree', session, port ? { Port: port } : {});
    session.identity ??= value.root;
    for (const identity of value.processes) session.owned.set(`${identity.pid}:${identity.startedAtUtc}`, identity);
    session.evidence.ownedProcesses = [...session.owned.values()];
    return value;
  }
  async function invokeResult(session, command, args = null, timeout = 20000) {
    const call = { command, phase: session.mocked ? 'page-mocked-updater' : 'real-native', at: new Date().toISOString(), ...(command === 'api_request' ? { method: args.method, path: args.path } : {}) };
    session.evidence.nativeCalls.push(call);
    const result = await bounded(session.page.evaluate(async ({ command, args }) => {
      try { return { ok: true, value: await window.__TAURI__.core.invoke(command, args ?? undefined) }; }
      catch (error) { return { ok: false, error: { status: error?.status ?? 0, message: error?.error ?? error?.message ?? String(error) } }; }
    }, { command, args }), timeout, command);
    call.result = result; return result;
  }
  async function invoke(session, command, args, timeout) {
    const result = await invokeResult(session, command, args, timeout);
    assert.equal(result.ok, true, `${command}: ${JSON.stringify(result.error)}`);
    return result.value;
  }
  const api = (session, path) => invoke(session, 'api_request', { method: 'GET', path, body: null });
  async function launch(name, portable) {
    assert.deepEqual(await windows('inventory'), [], 'Another Rust Beta instance exists. Close it before testing; this runner will not contact or stop it.');
    const fixture = join(runRoot, portable ? '便携版 副本' : '安装版 副本');
    await mkdir(fixture);
    const exe = join(fixture, 'engineering-workbench.exe');
    await copyFile(config.exe, exe, constants.COPYFILE_EXCL);
    assert.deepEqual(await digest(exe), report.sourceExe, 'Fixture EXE must match the supplied release');
    if (portable) await writeFile(join(fixture, 'portable.flag'), 'portable\n', { encoding: 'utf8', flag: 'wx' });
    const directory = join(fixture, '隔离测试账本');
    await mkdir(directory);
    assert.ok(within(runRoot, directory) && !(await lstat(directory)).isSymbolicLink(), 'Ledger must be a new ordinary directory inside this run');
    // Repeat the inventory immediately before spawn, after fixture preparation.
    assert.deepEqual(await windows('inventory'), [], 'Another Rust instance appeared while preparing fixtures');
    const port = await unusedPort(), env = { ...process.env };
    for (const key of Object.keys(env)) if (/^(WORKBENCH_.*|WEBVIEW2_.*|NODE_OPTIONS|ELECTRON_RUN_AS_NODE|DB_PATH|UPLOAD_DIR|CLIENT_DIST|PORT|HOST)$/i.test(key)) delete env[key];
    Object.assign(env, { WORKBENCH_DATA_DIR: directory, WORKBENCH_TEST_CDP_PORT: String(port), WORKBENCH_DISABLE_LEGACY_MIGRATION: '1', WEBVIEW2_USER_DATA_FOLDER: join(fixture, '.isolated-webview2-cache'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}` });
    const logPath = join(artifacts, `${name}-process.log`), descriptor = openSync(logPath, 'wx');
    let child;
    try { child = spawn(exe, [], { cwd: fixture, env, windowsHide: false, stdio: ['ignore', descriptor, descriptor] }); }
    finally { closeSync(descriptor); }
    const evidence = { name, exe, portableFlag: portable, directory, port, pid: child.pid, endpoint: `http://127.0.0.1:${port}`, logPath, nativeCalls: [], pageErrors: [], consoleErrors: [], unexpectedHttpApi: [] };
    const session = { name, exe, directory, child, evidence, owned: new Map(), exited: false, closed: false, isolated: false, mocked: false };
    sessions.push(session); report.sessions.push(evidence); active = session;
    session.exit = new Promise(done => {
      child.once('exit', (code, signal) => { session.exited = true; evidence.exit = { code, signal, at: new Date().toISOString() }; done(evidence.exit); });
      child.once('error', error => { session.exited = true; session.spawnError = error; evidence.exit = { error: failure(error) }; done(evidence.exit); });
    });
    await save(); await snapshotProcesses(session);
    const version = await poll(async () => {
      if (session.exited) throw session.spawnError || new Error(`Rust EXE exited before CDP: ${JSON.stringify(evidence.exit)}`);
      const tree = await snapshotProcesses(session, port);
      const owners = new Set(tree.processes.map(identity => identity.pid));
      if (!tree.listenerPids.length) return;
      assert.ok(tree.listenerPids.every(pid => owners.has(pid)), 'CDP listener is outside the newly owned process tree');
      const response = await fetch(`${evidence.endpoint}/json/version`, { signal: AbortSignal.timeout(1500) });
      if (!response.ok) return;
      const result = await response.json(); return result.webSocketDebuggerUrl && result;
    }, 'New owned WebView2 CDP endpoint', config.timeoutMs);
    const tree = await snapshotProcesses(session, port), owners = new Set(tree.processes.map(identity => identity.pid));
    assert.ok(tree.listenerPids.length > 0 && tree.listenerPids.every(pid => owners.has(pid)), 'CDP ownership changed before attachment');
    const websocket = new URL(version.webSocketDebuggerUrl);
    assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(websocket.hostname) && Number(websocket.port) === port, 'Unexpected CDP endpoint');
    evidence.cdp = { version, ownerPids: tree.listenerPids };
    session.browser = await chromium.connectOverCDP(evidence.endpoint, { timeout: 15000 });
    session.page = await poll(async () => session.browser.contexts().flatMap(context => context.pages()).find(page => /^(http:\/\/tauri\.localhost(?:\/|$)|tauri:\/\/localhost(?:\/|$))/.test(page.url())), 'Owned Tauri page', 20000);
    const page = session.page;
    page.setDefaultTimeout(12000); page.setDefaultNavigationTimeout(20000);
    page.on('pageerror', error => evidence.pageErrors.push(failure(error)));
    page.on('console', message => { if (message.type() === 'error') evidence.consoleErrors.push(message.text()); });
    page.on('request', request => { try { if (/^\/api(?:\/|$)/.test(new URL(request.url()).pathname)) evidence.unexpectedHttpApi.push(request.url()); } catch {} });
    await page.waitForFunction(() => Boolean(window.__TAURI__?.core?.invoke && window.desktop?.isDesktop));
    const info = await invoke(session, 'desktop_info');
    assert.equal(normalized(info.dataDirectory), normalized(await realpath(directory)), 'Refusing mutations outside the new isolated ledger');
    assert.equal(info.version, CURRENT); assert.equal(info.runtime, 'tauri'); assert.equal(info.platform, 'win32'); assert.equal(info.portable, portable);
    session.isolated = true; evidence.desktopInfo = info;
    await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
    assert.deepEqual(await api(session, '/health'), { ok: true });
    assert.equal((await api(session, '/projects')).total, 0, 'Isolated fixture must begin with no business data');
    return session;
  }
  async function settings(session) {
    await session.page.locator('aside').getByRole('link', { name: '数据与备份', exact: true }).click();
    await expect(session.page.getByRole('heading', { name: '数据与备份', exact: true })).toBeVisible();
    await expect(session.page.locator('.update-panel').getByRole('heading', { name: `当前版本 ${CURRENT}`, exact: true })).toBeVisible();
    await session.page.locator('.update-panel .panel-heading').scrollIntoViewIfNeeded();
  }
  async function resize(session, width = 1000, height = 680) {
    const scale = await session.page.evaluate(() => devicePixelRatio);
    const native = await windows('resize', session, { Width: Math.round(width * scale), Height: Math.round(height * scale) });
    const viewport = await poll(async () => {
      const size = await session.page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      return Math.abs(size.width - width) <= 2 && Math.abs(size.height - height) <= 2 && size;
    }, `Owned native viewport ${width}x${height}`, 10000);
    return { native, viewport };
  }
  async function visual(session, label) {
    await bounded(session.page.evaluate(() => document.fonts.ready.then(() => true)), 10000, 'Rendered fonts');
    const layout = await session.page.evaluate(() => {
      const root = document.documentElement, body = document.body;
      const selectors = ['.update-panel h2', '.update-panel h3', '.update-panel p', '.update-panel .btn', '.update-notes summary', 'dialog[open] h2', 'dialog[open] p', 'dialog[open] .btn'];
      const text = selectors.flatMap(selector => [...document.querySelectorAll(selector)].filter(element => element.getClientRects().length).map(element => {
        const css = getComputedStyle(element), rect = element.getBoundingClientRect();
        return { selector, text: element.textContent.slice(0, 120), fontSize: parseFloat(css.fontSize), lineHeight: css.lineHeight, color: css.color, backgroundColor: css.backgroundColor, width: rect.width, height: rect.height, left: rect.left, right: rect.right, clientWidth: element.clientWidth, scrollWidth: element.scrollWidth };
      }));
      const outside = [...document.querySelectorAll('main, .page-header, .settings-grid, .settings-grid > .panel, dialog[open]')].filter(element => {
        const rect = element.getBoundingClientRect(); return rect.width && (rect.left < -2 || rect.right > innerWidth + 2);
      }).map(element => ({ tag: element.tagName, className: element.className, left: element.getBoundingClientRect().left, right: element.getBoundingClientRect().right }));
      return { viewport: { width: innerWidth, height: innerHeight, scale: devicePixelRatio }, document: { width: root.clientWidth, scrollWidth: root.scrollWidth, bodyWidth: body.clientWidth, bodyScrollWidth: body.scrollWidth }, main: { clientWidth: document.querySelector('main').clientWidth, scrollWidth: document.querySelector('main').scrollWidth }, text, outside };
    });
    report.layouts.push({ session: session.name, label, ...layout });
    await screenshot(session, label);
    assert.ok(layout.document.scrollWidth <= layout.document.width + 2 && layout.document.bodyScrollWidth <= layout.document.bodyWidth + 2, `${label}: document horizontal overflow`);
    assert.ok(layout.main.scrollWidth <= layout.main.clientWidth + 2, `${label}: settings workspace horizontal overflow`);
    assert.deepEqual(layout.outside, [], `${label}: content extends beyond the viewport`);
    assert.ok(layout.text.length > 0, 'No updater text measurements were captured');
    for (const item of layout.text) {
      assert.ok(item.fontSize >= 12 && item.fontSize <= 24, `${label}: unreadable updater type size ${item.fontSize}px (${item.selector})`);
      assert.ok(item.width > 0 && item.height >= item.fontSize, `${label}: collapsed updater text (${item.selector})`);
      assert.ok(item.scrollWidth <= item.clientWidth + 2, `${label}: clipped or overflowing updater text (${item.selector})`);
      if (item.selector.endsWith('.btn')) {
        const minimum = item.text.trim() ? 30 : 28;
        assert.ok(item.height >= minimum, `${label}: updater button is shorter than ${minimum}px`);
      }
    }
    return layout;
  }
  async function installPageMocks(session) {
    assert.ok(session.isolated && !session.mocked, 'Page updater mocks require a verified isolated session');
    // Leave global layout mounted; the settings panel registers its event listener
    // after the wrapper is installed. Its publish() drives the real global dialog.
    await session.page.locator('aside a[href="/"]').click();
    await session.page.evaluate(({ current, portable }) => {
      const bridge = window.__TAURI__, originalCore = bridge.core, originalEvent = bridge.event;
      const originalInvoke = originalCore.invoke, originalListen = originalEvent.listen;
      if (window.__workbenchUpdaterAcceptance) throw new Error('Updater mocks already installed');
      const state = { currentVersion: current, portable, checkedAt: null, release: null, progress: null };
      const commands = new Set(['update_state', 'check_for_update', 'install_update', 'open_update_release', 'open_portable_update']);
      const listeners = new Set(), calls = [], events = [], forwarded = [];
      let pendingCheck, pendingInstall, plannedCheck;
      const clone = value => structuredClone(value);
      function deferred(label, milliseconds) {
        let resolve, reject;
        const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
        const timer = setTimeout(() => reject(new Error(`Synthetic ${label} deadline expired`)), milliseconds);
        return { promise, resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } };
      }
      async function wrappedInvoke(command, args, options) {
        if (!commands.has(command)) {
          if (forwarded.length < 200) forwarded.push({ command, method: args?.method, path: args?.path });
          return originalInvoke.call(originalCore, command, args, options);
        }
        calls.push({ command, at: new Date().toISOString() });
        if (command === 'update_state') return clone(state);
        if (command === 'check_for_update') {
          if (!plannedCheck || pendingCheck) throw new Error('Synthetic check requires one explicit queued result');
          pendingCheck = deferred('check', 35000);
          return pendingCheck.promise;
        }
        if (command === 'install_update') {
          if (state.portable) throw new Error('Synthetic portable install must never be requested');
          if (!state.release?.canInstall || pendingInstall) throw new Error('Synthetic install requires one available update');
          state.progress = { phase: 'downloading', downloaded: 0, total: null };
          pendingInstall = deferred('install', 90000);
          return pendingInstall.promise;
        }
        return undefined; // External release/ZIP links are recorded, never opened.
      }
      async function wrappedListen(event, handler) {
        const stop = await originalListen.call(originalEvent, event, handler);
        if (event !== 'workbench-update') return stop;
        listeners.add(handler);
        return () => { listeners.delete(handler); stop(); };
      }
      // Tauri freezes its API namespace values. Replace the two namespace slots
      // on the mutable global export object, copying every unrelated member.
      const scopedCore = { ...originalCore, invoke: wrappedInvoke };
      const scopedEvent = { ...originalEvent, listen: wrappedListen };
      if (!Reflect.set(bridge, 'core', scopedCore) || !Reflect.set(bridge, 'event', scopedEvent)) {
        throw new Error('Tauri global exports do not permit scoped updater wrappers');
      }
      if (window.__TAURI__.core.invoke !== wrappedInvoke || window.__TAURI__.event.listen !== wrappedListen) throw new Error('Updater wrappers were not installed');
      window.__workbenchUpdaterAcceptance = {
        queueCheck(value) {
          if (plannedCheck || pendingCheck) throw new Error('A synthetic check is already queued');
          plannedCheck = clone(value);
        },
        finishCheck() {
          if (!pendingCheck || !plannedCheck) throw new Error('No synthetic check is pending');
          const pending = pendingCheck, planned = plannedCheck; pendingCheck = undefined; plannedCheck = undefined;
          if (planned.error) { pending.reject(new Error(planned.error)); return; }
          Object.assign(state, planned.state); pending.resolve(clone(state));
        },
        emit(progress) {
          if (!listeners.size) throw new Error('No wrapped workbench-update listener is mounted');
          state.progress = clone(progress); events.push({ event: 'workbench-update', transport: 'wrapped-native-listen', payload: clone(progress) });
          for (const listener of listeners) listener({ event: 'workbench-update', id: 0, payload: clone(progress) });
          if (pendingInstall && ['error', 'restart-required'].includes(progress.phase)) {
            const pending = pendingInstall; pendingInstall = undefined; pending.reject(new Error(progress.message || 'Synthetic update failed'));
          }
        },
        snapshot() { return clone({ state, calls, events, forwarded, updaterListeners: listeners.size, pendingCheck: Boolean(pendingCheck), pendingInstall: Boolean(pendingInstall) }); },
      };
    }, { current: CURRENT, portable: session.evidence.portableFlag });
    session.mocked = true;
    await settings(session);
    await poll(async () => (await mockSnapshot(session)).updaterListeners > 0, 'Wrapped updater event listener');
    // Proves the wrapper kept real native business IPC, without seeding a ledger.
    assert.deepEqual(await api(session, '/health'), { ok: true });
    assert.equal((await api(session, '/projects')).total, 0);
  }
  const mockSnapshot = session => session.page.evaluate(() => window.__workbenchUpdaterAcceptance.snapshot());
  const queueCheck = (session, value) => session.page.evaluate(value => window.__workbenchUpdaterAcceptance.queueCheck(value), value);
  const finishCheck = session => session.page.evaluate(() => window.__workbenchUpdaterAcceptance.finishCheck());
  const emit = (session, progress) => session.page.evaluate(progress => window.__workbenchUpdaterAcceptance.emit(progress), progress);
  const syntheticState = (portable, release = null) => ({ currentVersion: CURRENT, portable, checkedAt: new Date().toISOString(), release, progress: null });
  const futureRelease = () => ({ version: FUTURE, notes: NOTES, publishedAt: '2026-12-10T04:00:00Z', canInstall: true, portableAvailable: true });
  const panel = session => session.page.locator('.update-panel');
  const checkButton = session => panel(session).getByRole('button', { name: '检查更新', exact: true });
  async function startSyntheticInstall(session) {
    const prior = (await mockSnapshot(session)).calls.filter(call => call.command === 'install_update').length;
    await panel(session).getByRole('button', { name: '下载并安装更新', exact: true }).click();
    const confirm = session.page.getByRole('dialog', { name: `安装 ${FUTURE}`, exact: true });
    await expect(confirm).toBeVisible();
    assert.equal((await mockSnapshot(session)).calls.filter(call => call.command === 'install_update').length, prior, 'Opening confirmation must not start downloading');
    await confirm.getByRole('button', { name: '继续下载并安装', exact: true }).click();
    await expect(session.page.getByRole('dialog', { name: '正在下载更新', exact: true })).toBeVisible();
    assert.equal((await mockSnapshot(session)).calls.filter(call => call.command === 'install_update').length, prior + 1);
  }
  async function nextPaint(page) {
    await bounded(page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))), 3000, 'UI event processing');
  }
  async function assertWorkspaceLocked(session, title) {
    const page = session.page, dialog = page.getByRole('dialog', { name: title, exact: true });
    await expect(dialog).toBeVisible();
    const before = await page.evaluate(() => location.pathname);
    const focus = await page.evaluate(() => {
      const modal = document.querySelector('dialog[open]'), link = document.querySelector('aside a[href="/"]');
      if (!modal || !modal.matches(':modal') || !link) throw new Error('Expected a native modal dialog and sidebar link');
      link.focus();
      const rect = link.getBoundingClientRect();
      return { modal: modal.matches(':modal'), sidebarFocused: document.activeElement === link, activeInsideDialog: modal.contains(document.activeElement), point: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } };
    });
    assert.equal(focus.modal, true, 'Busy dialog must use showModal implicit inertness');
    assert.equal(focus.sidebarFocused, false, 'Native modal must make sidebar unfocusable');
    assert.equal(focus.activeInsideDialog, true, 'Focus must stay inside the busy modal');
    await page.mouse.click(focus.point.x, focus.point.y);
    await nextPaint(page);
    assert.equal(await page.evaluate(() => location.pathname), before, 'Sidebar pointer interaction escaped the update modal');
    await page.keyboard.press('Alt+1'); await nextPaint(page);
    assert.equal(await page.evaluate(() => location.pathname), before, 'Alt+1 navigated while update lock was active');
    await page.keyboard.press('Escape'); await nextPaint(page);
    await expect(dialog).toBeVisible();
    assert.equal(await dialog.evaluate(element => element.matches(':modal')), true, 'Escape dismissed the busy modal');
    await expect(dialog.getByRole('button', { name: '关闭对话框', exact: true })).toBeDisabled();
    return { pathBefore: before, pathAfter: await page.evaluate(() => location.pathname), ...focus, pointerBlocked: true, alt1Blocked: true, escapeBlocked: true };
  }
  async function close(session) {
    if (session.closed) return;
    const record = { session: session.name, forced: [], errors: [] }; report.cleanup.push(record);
    try {
      await snapshotProcesses(session).catch(error => { session.evidence.finalSnapshotError = failure(error); });
      if (!session.exited && session.isolated && session.page && !session.page.isClosed()) {
        // The updater mock never intercepts window_close. This reaches only the
        // already ownership-checked page and bypasses an inert titlebar on failure.
        await bounded(session.page.evaluate(() => window.__TAURI__.core.invoke('window_close')), 5000, 'Owned native close request').catch(() => {});
        await Promise.race([session.exit, delay(3000)]);
      }
      for (const identity of [...session.owned.values()].reverse()) {
        try {
          const result = await windows('terminate', null, { ProcessId: identity.pid, ExpectedStart: identity.startedAtUtc, Executable: identity.executable });
          (record.identities ??= []).push(result);
          if (result.terminated) record.forced.push(identity);
        } catch (error) { record.errors.push({ identity, ...failure(error) }); }
      }
      if (!session.exited && session.child.pid) {
        if (session.identity) await windows('terminate', session);
        else if (!session.spawnError) record.originalSpawnTerminationRequested = session.child.kill();
      }
      if (!session.spawnError) await bounded(session.exit, 5000, 'Owned process exit confirmation');
      assert.deepEqual(record.errors, [], 'Owned cleanup identity checks failed');
      assert.deepEqual(record.forced, [], 'Forced termination is a cleanup failure, never a passing acceptance');
      assert.equal(session.evidence.exit?.code, 0, 'Owned Rust EXE must exit normally');
    } finally {
      await bounded(session.browser?.close() || Promise.resolve(), 5000, 'Owned CDP detach').catch(error => { record.detachError = failure(error); });
      session.closed = true; if (active === session) active = undefined;
      await save();
    }
  }

  try {
    await save(); console.log(`Evidence: ${evidencePath}`);
    const installed = await step('launch only a new isolated installed-mode copy', () => launch('installed', false));
    await step('real native beta.10 state and isolated installer rejection', async () => {
      const state = await invoke(installed, 'update_state');
      assert.equal(state.currentVersion, CURRENT); assert.equal(state.portable, false); assert.equal(state.release, null); assert.equal(state.progress, null);
      const rejection = await invokeResult(installed, 'install_update');
      assert.equal(rejection.ok, false); assert.equal(rejection.error.status, 409); assert.match(rejection.error.message, /隔离测试模式不允许启动真实安装器/);
      return { state, rejection };
    });
    const liveGitHubStep = config.expectedUpdate === 'none'
      ? 'real GitHub check reports no release newer than beta.10'
      : `real GitHub check verifies ${config.expectedUpdate} candidate`;
    await step(liveGitHubStep, async () => {
      const result = await invokeResult(installed, 'check_for_update', null, 150000);
      report.liveGitHub = { source: 'real-native-check_for_update', expectedRelease: config.expectedUpdate, stepName: liveGitHubStep, result };
      assert.equal(result.ok, true, `check_for_update: ${JSON.stringify(result.error)}`);
      const state = result.value;
      assert.equal(state.currentVersion, CURRENT); assert.equal(state.portable, false);
      assert.ok(state.checkedAt && Number.isFinite(Date.parse(state.checkedAt)), 'Native GitHub check must record a real completion timestamp');
      assert.equal(state.progress, null);
      if (config.expectedUpdate === 'none') {
        assert.equal(state.release, null, 'A newer public release exists; rerun with --expect-update 2.0.0-beta.11');
      } else {
        assert.equal(state.release?.version, config.expectedUpdate, 'The exact expected beta.11 Release must be selected');
        assert.equal(state.release.canInstall, true, 'GitHub installer/signature metadata and latest.json version/URL must be consistent; payload signature verification is outside this preflight');
        assert.equal(state.release.portableAvailable, true, 'GitHub portable ZIP must be discoverable');
        assert.ok(typeof state.release.notes === 'string', 'GitHub Release notes must be text');
      }
      await settings(installed);
      await expect(panel(installed).getByText('安装版', { exact: true })).toBeVisible();
      if (config.expectedUpdate === 'none') {
        await expect(panel(installed).getByText('当前已是最新可用版本。', { exact: true })).toBeVisible();
      } else {
        await expect(panel(installed).getByRole('heading', { name: `发现新版本 ${config.expectedUpdate}`, exact: true })).toBeVisible();
        await expect(panel(installed).getByRole('button', { name: '下载并安装更新', exact: true })).toBeEnabled();
      }
      await resize(installed); await visual(installed, config.expectedUpdate === 'none' ? 'real-github-current-minimum' : 'real-github-beta11-minimum');
      return state;
    }, { continueAfterFailure: true });
    await step('install page-only updater mocks and preserve real business IPC', async () => {
      await installPageMocks(installed);
      const snapshot = await mockSnapshot(installed);
      assert.ok(snapshot.forwarded.some(call => call.command === 'api_request' && call.path === '/health'));
      return snapshot;
    });
    await step('synthetic check loading and no-update UI', async () => {
      await queueCheck(installed, { state: syntheticState(false) });
      await checkButton(installed).click();
      await expect(panel(installed).getByRole('button', { name: '正在检查…', exact: true })).toBeDisabled();
      await screenshot(installed, 'checking');
      await finishCheck(installed);
      await expect(panel(installed).getByText('当前已是最新可用版本。', { exact: true })).toBeVisible();
      await expect(checkButton(installed)).toBeEnabled();
      return mockSnapshot(installed);
    });
    await step('synthetic GitHub error is visible and retry stays available', async () => {
      await queueCheck(installed, { error: CHECK_ERROR }); await checkButton(installed).click(); await finishCheck(installed);
      await expect(panel(installed).getByRole('alert')).toHaveText(CHECK_ERROR);
      await expect(checkButton(installed)).toBeEnabled(); await expect(installed.page.getByRole('dialog')).toHaveCount(0);
      await screenshot(installed, 'check-error');
    });
    await step('future beta.11 notes are escaped text at minimum viewport', async () => {
      await queueCheck(installed, { state: syntheticState(false, futureRelease()) });
      await checkButton(installed).click(); await finishCheck(installed);
      await expect(panel(installed).getByRole('heading', { name: `发现新版本 ${FUTURE}`, exact: true })).toBeVisible();
      await panel(installed).locator('.update-notes summary').click();
      const notes = panel(installed).locator('.update-notes p');
      assert.equal(await notes.textContent(), NOTES, 'Release notes must preserve literal text');
      await expect(notes.locator('script, img')).toHaveCount(0);
      assert.equal(await installed.page.evaluate(() => window.__updaterNotesExecuted), undefined, 'Release notes executed markup');
      await resize(installed); return visual(installed, 'available-escaped-notes-minimum');
    });
    await step('confirmation can cancel without requesting installation', async () => {
      await panel(installed).getByRole('button', { name: '下载并安装更新', exact: true }).click();
      const confirm = installed.page.getByRole('dialog', { name: `安装 ${FUTURE}`, exact: true });
      await expect(confirm).toBeVisible(); await screenshot(installed, 'install-confirmation');
      assert.equal((await mockSnapshot(installed)).calls.filter(call => call.command === 'install_update').length, 0);
      await confirm.getByRole('button', { name: '取消', exact: true }).click();
      await expect(installed.page.getByRole('dialog')).toHaveCount(0);
      assert.equal((await mockSnapshot(installed)).calls.filter(call => call.command === 'install_update').length, 0);
    });
    await step('download opens global modal and blocks pointer, focus and Alt+1', async () => {
      await startSyntheticInstall(installed);
      await emit(installed, { phase: 'downloading', downloaded: 1048576, total: 4194304 });
      const dialog = installed.page.getByRole('dialog', { name: '正在下载更新', exact: true });
      await expect(dialog.getByRole('progressbar', { name: '更新下载进度', exact: true })).toHaveAttribute('value', '25');
      await expect(dialog).toContainText('25%');
      const lock = await assertWorkspaceLocked(installed, '正在下载更新');
      await visual(installed, 'global-download-lock'); return lock;
    });
    await step('backup and installing states retain the global lock including Escape', async () => {
      await emit(installed, { phase: 'backing-up', downloaded: 4194304, total: 4194304 });
      await expect(installed.page.getByRole('dialog', { name: '正在备份账本与附件', exact: true })).toBeVisible();
      await screenshot(installed, 'global-backing-up');
      await emit(installed, { phase: 'installing', downloaded: 4194304, total: 4194304 });
      const lock = await assertWorkspaceLocked(installed, '正在启动安装器');
      await screenshot(installed, 'global-installing-lock'); return lock;
    });
    await step('recoverable error releases pointer and keyboard navigation', async () => {
      await emit(installed, { phase: 'error', downloaded: 0, total: null, message: INSTALL_ERROR });
      await expect(installed.page.getByRole('dialog')).toHaveCount(0);
      await expect(panel(installed).getByRole('alert')).toHaveText(INSTALL_ERROR);
      await expect(panel(installed).getByRole('button', { name: '下载并安装更新', exact: true })).toBeEnabled();
      await screenshot(installed, 'install-error-unlocked');
      await installed.page.locator('aside a[href="/"]').click();
      await expect(installed.page).toHaveURL(/\/$/);
      await settings(installed); await installed.page.keyboard.press('Alt+1');
      await expect(installed.page).toHaveURL(/\/$/);
      await settings(installed);
      return { pointerNavigationRestored: true, alt1NavigationRestored: true, snapshot: await mockSnapshot(installed) };
    });
    await step('restart-required retains lock and exposes a working native exit button', async () => {
      await startSyntheticInstall(installed);
      await emit(installed, { phase: 'restart-required', downloaded: 0, total: null, message: RESTART_MESSAGE });
      const dialog = installed.page.getByRole('dialog', { name: '请重新打开程序', exact: true });
      await expect(dialog).toContainText(RESTART_MESSAGE);
      await expect(dialog.getByRole('button', { name: '退出程序', exact: true })).toBeEnabled();
      const lock = await assertWorkspaceLocked(installed, '请重新打开程序');
      await visual(installed, 'restart-required-lock');
      installed.evidence.mock = await mockSnapshot(installed);
      assert.equal(installed.evidence.mock.state.progress.phase, 'restart-required', 'Rejected install must not downgrade restart-required to recoverable error');
      await snapshotProcesses(installed);
      await dialog.getByRole('button', { name: '退出程序', exact: true }).click({ noWaitAfter: true });
      const exit = await bounded(installed.exit, 15000, 'Restart-required native exit button');
      assert.equal(exit.code, 0); installed.evidence.restartExitButtonPassed = true;
      await close(installed); return { lock, exit };
    });

    const portable = await step('launch a new portable.flag copy and reject native installation', async () => {
      const session = await launch('portable', true);
      const state = await invoke(session, 'update_state');
      assert.equal(state.currentVersion, CURRENT); assert.equal(state.portable, true);
      const rejection = await invokeResult(session, 'install_update');
      assert.equal(rejection.ok, false); assert.equal(rejection.error.status, 400); assert.match(rejection.error.message, /便携版请下载 ZIP/);
      session.evidence.nativePortableState = state; session.evidence.nativePortableRejection = rejection;
      await settings(session); await expect(panel(session).getByText('便携版', { exact: true })).toBeVisible();
      return session;
    });
    await step('portable future-version UI offers ZIP and no installer action', async () => {
      await installPageMocks(portable);
      await queueCheck(portable, { state: syntheticState(true, futureRelease()) });
      await checkButton(portable).click(); await finishCheck(portable);
      await expect(panel(portable).getByRole('heading', { name: `发现新版本 ${FUTURE}`, exact: true })).toBeVisible();
      await expect(panel(portable).getByRole('button', { name: /下载并安装更新|继续下载并安装/ })).toHaveCount(0);
      const zip = panel(portable).getByRole('button', { name: '下载便携版 ZIP', exact: true });
      await expect(zip).toBeEnabled();
      await expect(panel(portable)).toContainText('保留原目录的 data 文件夹、附件和备份');
      await zip.click(); await panel(portable).getByRole('button', { name: 'GitHub 版本页', exact: true }).click();
      await expect(portable.page.getByRole('dialog')).toHaveCount(0);
      const snapshot = await mockSnapshot(portable);
      assert.equal(snapshot.calls.filter(call => call.command === 'open_portable_update').length, 1);
      assert.equal(snapshot.calls.filter(call => call.command === 'open_update_release').length, 1);
      assert.equal(snapshot.calls.filter(call => call.command === 'install_update').length, 0);
      assert.equal(snapshot.state.progress, null);
      assert.deepEqual(await api(portable, '/health'), { ok: true });
      await resize(portable); await visual(portable, 'portable-zip-minimum');
      portable.evidence.mock = await mockSnapshot(portable); return snapshot;
    });
    await step('portable normal close and clean owned-process exit', () => close(portable));
    await step('source EXE unchanged and no renderer/runtime errors', async () => {
      const after = await digest(config.exe); assert.deepEqual(after, report.sourceExe);
      for (const session of sessions) {
        assert.deepEqual(session.evidence.pageErrors, [], `${session.name}: uncaught renderer errors`);
        assert.deepEqual(session.evidence.consoleErrors, [], `${session.name}: console errors`);
        assert.deepEqual(session.evidence.unexpectedHttpApi, [], `${session.name}: business calls used an HTTP fallback`);
      }
      return { sourceExeAfter: after };
    });
    const failedSteps = report.steps.filter(item => item.status === 'failed');
    const stepResult = name => report.steps.find(item => item.name === name)?.status;
    const nativeLocalNames = [
      'launch only a new isolated installed-mode copy',
      'real native beta.10 state and isolated installer rejection',
      'launch a new portable.flag copy and reject native installation',
    ];
    const syntheticUiNames = [
      'install page-only updater mocks and preserve real business IPC',
      'synthetic check loading and no-update UI',
      'synthetic GitHub error is visible and retry stays available',
      'future beta.11 notes are escaped text at minimum viewport',
      'confirmation can cancel without requesting installation',
      'download opens global modal and blocks pointer, focus and Alt+1',
      'backup and installing states retain the global lock including Escape',
      'recoverable error releases pointer and keyboard navigation',
      'restart-required retains lock and exposes a working native exit button',
      'portable future-version UI offers ZIP and no installer action',
      'source EXE unchanged and no renderer/runtime errors',
    ];
    const completeResult = names => names.every(name => stepResult(name) === 'passed');
    const failedResult = names => names.some(name => stepResult(name) === 'failed');
    const onlyNetworkLimit = failedSteps.length === 1
      && failedSteps[0].name === report.liveGitHub?.stepName
      && report.liveGitHub?.result?.error?.status === 429;
    const liveGitHubStepStatus = stepResult(liveGitHubStep);
    report.validation = {
      nativeLocal: failedResult(nativeLocalNames) ? 'failed: inspect native state/isolation steps' : completeResult(nativeLocalNames) ? 'passed: beta.10 state, isolated install 409, portable.flag state and portable install 400' : 'incomplete: inspect native state/isolation steps',
      liveGitHub: onlyNetworkLimit ? 'limited: real GitHub 429; expected release result unverified' : liveGitHubStepStatus === 'passed' ? config.expectedUpdate === 'none' ? 'passed: no newer public release' : `passed: exact ${config.expectedUpdate} candidate and updater metadata accepted; payload signature not checked` : 'failed or incomplete: inspect real-native result',
      syntheticUI: failedResult(syntheticUiNames) ? 'failed: inspect page-only updater UI steps' : completeResult(syntheticUiNames) ? 'passed: beta.11 page-only updater IPC and progress events; business and window IPC remained real' : 'incomplete: inspect page-only updater UI steps',
    };
    report.status = onlyNetworkLimit ? 'network-limited' : failedSteps.length ? 'failed' : 'passed';
    if (failedSteps.length) process.exitCode = onlyNetworkLimit ? 2 : 1;
    console.log(`${report.status.toUpperCase()} updater acceptance: ${evidencePath}`);
  } catch (error) {
    report.status = 'failed'; report.error = failure(error); console.error(error.stack || error); process.exitCode = 1;
  } finally {
    for (const session of [...sessions].reverse()) {
      if (session.closed) continue;
      if (session.mocked && session.page && !session.page.isClosed()) session.evidence.mock = await bounded(mockSnapshot(session), 3000, 'Final updater mock evidence').catch(error => ({ error: failure(error) }));
      await close(session).catch(error => { (report.cleanupErrors ??= []).push(failure(error)); report.status = 'failed'; process.exitCode = 1; });
    }
    report.finishedAt = new Date().toISOString(); await save();
  }
}

try {
  const config = options(process.argv.slice(2));
  if (config.help) console.log(HELP);
  else await main(config);
} catch (error) { console.error(error.stack || error); process.exitCode = 1; }
