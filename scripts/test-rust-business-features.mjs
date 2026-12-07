#!/usr/bin/env node
/** Actual Rust/Tauri business acceptance. Run exclusively against an explicit EXE. */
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

const HELP = `Usage: node scripts/test-rust-business-features.mjs --exe PATH [options]

  --exe PATH          Exact built Rust EXE, or WORKBENCH_RUST_EXE / one positional path.
  --artifacts PATH    Evidence parent (default test-results/rust-business-features).
  --data-root PATH    Existing parent for a NEW isolated run (default OS temp).
  --today YYYY-MM-DD  Ledger date (default WORKBENCH_TODAY or local calendar date).
  --timeout-ms N      Startup deadline 10000..180000 (default 60000).
  --help              Print usage without launching or creating files.

Requires Windows, WebView2, Node >=22.12 and this checkout's @playwright/test.
Refuses an existing Beta/matching EXE. Never builds, installs, copies an EXE,
starts a replacement server, or reads/writes a real ledger. Creates fresh Unicode
source and restore ledgers, separate profiles, attachments, backups and evidence.
Seeds business data through actual native IPC; drives statement filters, delete,
trash details/restore, automatic backup settings and the native import picker.
Checks scheduled backup within 60 seconds of enabling, manifest/file hashes,
SQLite integrity and financial contents, and restored attachment bytes/previews.
Captures default/minimum native window sizes, console/page errors and document
horizontal overflow (internal table scrolling is allowed). Exercises real native
statement save/cancel; writes the exported XLSX plus matching JSON for independent
openpyxl validation. All generated data/evidence is retained, never deleted.
`;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const IMPORT_TITLE = '选择旧版“立即备份”生成的备份文件夹（仅导入空账本）';
const EXPORT_TITLE = '导出材料商对账单';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
const UPLOAD = /^\/uploads\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(png|jpg|webp|pdf)$/;
const TABLES = ['projects', 'suppliers', 'contracts', 'contract_payments', 'transactions', 'material_prices'];
let interrupted = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { interrupted = true; });
const delay = ms => new Promise(done => setTimeout(done, ms));
const failure = error => ({ name: error?.name || 'Error', message: error?.message || String(error), stack: error?.stack });
const normalized = path => resolve(path.replace(/^\\\\\?\\/, '')).replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
const within = (root, path) => normalized(path).startsWith(normalized(root) + '\\');
const day = (date, offset) => { const value = new Date(date + 'T12:00:00Z'); value.setUTCDate(value.getUTCDate() + offset); return value.toISOString().slice(0, 10); };
const money = cents => new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(cents / 100);

function options(args) {
  const now = new Date();
  const config = { exe: process.env.WORKBENCH_RUST_EXE, artifacts: join(ROOT, 'test-results', 'rust-business-features'), dataRoot: tmpdir(), today: process.env.WORKBENCH_TODAY || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`, timeoutMs: 60000 };
  const flags = { '--exe': 'exe', '--artifacts': 'artifacts', '--data-root': 'dataRoot', '--today': 'today', '--timeout-ms': 'timeoutMs' };
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--help' || flag === '-h') return { help: true };
    if (!flag.startsWith('-') && !config.positional) { config.exe = flag; config.positional = true; continue; }
    if (!flags[flag]) throw new Error(`Unknown argument: ${flag}`);
    const value = args[++index];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    config[flags[flag]] = value;
  }
  assert.ok(config.exe, 'Supply --exe PATH or WORKBENCH_RUST_EXE');
  config.timeoutMs = Number(config.timeoutMs);
  assert.ok(Number.isInteger(config.timeoutMs) && config.timeoutMs >= 10000 && config.timeoutMs <= 180000, 'Invalid --timeout-ms');
  assert.match(config.today, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(new Date(config.today + 'T12:00:00Z').toISOString().slice(0, 10), config.today, 'Invalid --today');
  delete config.positional;
  return config;
}
async function bounded(promise, ms, label) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms); })]); }
  finally { clearTimeout(timer); }
}
async function poll(operation, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    if (interrupted) throw new Error('Interrupted; cleaning up owned processes');
    try { const value = await operation(); if (value) return value; } catch (error) { last = error; }
    await delay(250);
  }
  throw new Error(`${label} timed out${last ? ': ' + last.message : ''}`);
}
async function unusedPort() {
  const server = createServer();
  await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
  const port = server.address().port;
  await new Promise((done, reject) => server.close(error => error ? reject(error) : done()));
  return port;
}
async function digest(path) {
  const hash = createHash('sha256'); let bytes = 0;
  for await (const part of createReadStream(path)) { bytes += part.length; hash.update(part); }
  return { bytes, sha256: hash.digest('hex') };
}
async function helperLiteral(file, name) {
  // Reuse the audited, PID/create-time-checked native helpers without executing
  // either acceptance entrypoint or evaluating JavaScript from those files.
  const source = await readFile(join(ROOT, 'scripts', file), 'utf8');
  const marker = `const ${name} = String.raw` + '`';
  const start = source.indexOf(marker), end = source.indexOf('\n`;', start + marker.length);
  assert.ok(start >= 0 && end > start && source.indexOf(marker, start + 1) < 0, `Cannot uniquely locate ${name} in ${file}`);
  const literal = source.slice(start + marker.length, end);
  assert.ok(!literal.includes('${'), 'Native helper must remain a literal, without JavaScript interpolation');
  return literal;
}
function startPickerHelper(path, allowedRoot, artifacts) {
  const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const log = join(artifacts, 'picker-helper.stderr.log'), framesPath = join(artifacts, 'picker-helper.jsonl');
  const descriptor = openSync(log, 'wx'); let child;
  try { child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path, '-AllowedRoot', allowedRoot], { windowsHide: true, stdio: ['pipe', 'pipe', descriptor] }); }
  finally { closeSync(descriptor); }
  let serial = 0, fatal, closing = false, resolveReady, rejectReady;
  const pending = new Map(), frames = [];
  const ready = new Promise((done, reject) => { resolveReady = done; rejectReady = reject; }); ready.catch(() => {});
  const closed = new Promise(done => child.once('close', (code, signal) => done({ code, signal })));
  const fail = error => { fatal ??= error; rejectReady(error); for (const value of pending.values()) { clearTimeout(value.timer); value.reject(error); } pending.clear(); };
  child.on('error', fail); child.stdin.on('error', fail); child.stdout.on('error', fail);
  const lines = createInterface({ input: child.stdout }); lines.on('error', fail);
  lines.on('line', text => {
    frames.push({ at: new Date().toISOString(), direction: 'response', text });
    try {
      const frame = JSON.parse(text.replace(/^\uFEFF/, ''));
      if (frame.ready) { resolveReady(); return; }
      const value = pending.get(frame.id); assert.ok(value, 'Unexpected native helper response'); pending.delete(frame.id); clearTimeout(value.timer);
      if (frame.ok) value.resolve(frame.data); else value.reject(new Error(frame.error));
    } catch (error) { fail(error); }
  });
  child.on('exit', (code, signal) => { if (!closing) fail(new Error(`Picker helper exited ${code}/${signal}; see ${log}`)); });
  return {
    ready: () => bounded(ready, 30000, 'Picker helper compilation'),
    call(action, data = {}) {
      if (fatal) return Promise.reject(fatal);
      if (closing) return Promise.reject(new Error('Picker helper is closing'));
      const request = { id: ++serial, action, ...data }; frames.push({ direction: 'request', at: new Date().toISOString(), request });
      return new Promise((done, reject) => {
        const timer = setTimeout(() => fail(new Error(`Native helper ${action} timed out`)), 30000);
        pending.set(request.id, { resolve: done, reject, timer });
        child.stdin.write(JSON.stringify(request) + '\n', 'utf8', error => { if (error) fail(error); });
      });
    },
    flush: () => writeFile(framesPath, frames.map(frame => JSON.stringify(frame)).join('\n') + '\n', 'utf8'),
    async close() {
      closing = true; child.stdin.end();
      let result;
      try { result = await bounded(closed, 8000, 'Picker helper exit'); }
      catch { child.kill(); result = { ...await bounded(closed, 5000, 'Picker helper termination'), forced: true }; }
      await this.flush(); return result;
    },
  };
}

async function main(config) {
  assert.equal(process.platform, 'win32', 'This acceptance script requires Windows');
  config.exe = await realpath(resolve(config.exe));
  assert.ok((await stat(config.exe)).isFile() && /\.exe$/i.test(config.exe), 'An explicit existing EXE is required');
  config.dataRoot = await realpath(resolve(config.dataRoot));
  assert.ok((await stat(config.dataRoot)).isDirectory(), '--data-root must already exist');
  config.artifacts = resolve(config.artifacts); await mkdir(config.artifacts, { recursive: true });
  const artifacts = await mkdtemp(join(config.artifacts, 'run-'));
  const runRoot = await mkdtemp(join(config.dataRoot, 'workbench-business-'));
  const sourceDirectory = join(runRoot, '业务账本 中文'), targetDirectory = join(runRoot, '恢复账本 中文');
  await mkdir(sourceDirectory); await mkdir(targetDirectory);
  const pickerPath = join(artifacts, 'owned-picker.ps1'), windowPath = join(artifacts, 'owned-window.ps1');
  let pickerSource = await helperLiteral('test-rust-dialogs.mjs', 'WINDOWS_HELPER');
  const titleGuard = 'if(title!="选择备份保存位置" && title!="选择旧版“立即备份”生成的备份文件夹（仅导入空账本）")';
  assert.equal(pickerSource.split(titleGuard).length, 2, 'Native picker title allowlist must remain exact');
  pickerSource = pickerSource.replace(titleGuard, titleGuard.slice(0, -1) + ' && title!="导出材料商对账单")');
  const folderGuard = 'SafeFolder(path); IntPtr picker=Picker(pid,title);';
  assert.equal(pickerSource.split(folderGuard).length, 2, 'Picker safety extension must target exactly one guard');
  pickerSource = pickerSource.replace(folderGuard, 'if(title=="导出材料商对账单") { if(!Path.IsPathRooted(path) || Path.GetExtension(path).ToLowerInvariant()!=".xlsx" || File.Exists(path) || Directory.Exists(path)) throw new Exception("Save target must be a new absolute XLSX file"); SafeFolder(Path.GetDirectoryName(path)); } else SafeFolder(path); IntPtr picker=Picker(pid,title);');
  await writeFile(pickerPath, '\uFEFF' + pickerSource, 'utf8');
  await writeFile(windowPath, '\uFEFF' + await helperLiteral('test-rust-desktop.mjs', 'WINDOW_HELPER'), 'utf8');
  const windowConfig = JSON.parse(await readFile(join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8')).app.windows[0];
  const report = { schemaVersion: 1, runId: randomUUID(), startedAt: new Date().toISOString(), status: 'running', config, paths: { artifacts, runRoot, sourceDirectory, targetDirectory }, exe: await digest(config.exe), restrictions: { isolatedNewLedgers: true, exactOwnedPidAndCreationTime: true, globalInput: false, clipboard: false, replacementServer: false, existingDataModified: false }, steps: [], sessions: [], screenshots: [], overflow: [], cleanup: [], limitations: ['Screenshots capture WebView content; native picker controls and actions are retained in helper JSONL.', 'This run does not advance the clock or create enough scheduled copies to test retention deletion.'] };
  const evidencePath = join(artifacts, 'evidence.json');
  const sessions = []; let helper, active, primary;
  const save = () => writeFile(evidencePath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  const remember = (session, data) => { for (const identity of data?.processes || []) session.identities.set(`${identity.pid}:${identity.creationFileTime}`, identity); return data; };
  const call = async (action, session, fields = {}) => { const result = await helper.call(action, { ...(session ? { pid: session.child.pid } : {}), ...fields }); if (session) remember(session, result); return result; };
  async function screenshot(session, label) {
    const path = join(artifacts, `${String(report.screenshots.length + 1).padStart(2, '0')}-${label}.png`);
    await session.page.screenshot({ path, fullPage: false, timeout: 10000 });
    report.screenshots.push({ path, session: session.name, at: new Date().toISOString() }); return path;
  }
  async function step(name, operation) {
    const record = { name, status: 'running', startedAt: new Date().toISOString() }; report.steps.push(record); await save(); console.log(`RUN ${name}`);
    try { const result = await operation(); record.status = 'passed'; if (result !== undefined) record.details = result; console.log(`PASS ${name}`); return result; }
    catch (error) { record.status = 'failed'; record.error = failure(error); if (active?.page && !active.page.isClosed()) await screenshot(active, 'failure').catch(capture => { record.captureError = failure(capture); }); throw error; }
    finally { record.finishedAt = new Date().toISOString(); await helper?.flush(); await save(); }
  }
  async function invoke(session, command, args = null, bytes, headers) {
    const record = { command, at: new Date().toISOString(), ...(command === 'api_request' ? { method: args.method, path: args.path } : {}) }; session.evidence.nativeCalls.push(record);
    const result = await bounded(session.page.evaluate(async ({ command, args, bytes, headers }) => {
      try {
        const body = bytes ? Uint8Array.from(atob(bytes), value => value.charCodeAt(0)) : args;
        return { ok: true, value: await window.__TAURI__.core.invoke(command, body ?? undefined, headers ? { headers } : undefined) };
      } catch (error) { return { ok: false, error: { status: error?.status, message: error?.error || error?.message || String(error) } }; }
    }, { command, args, bytes: bytes?.toString('base64'), headers }), 20000, command);
    record.ok = result.ok; if (!result.ok) record.error = result.error;
    assert.equal(result.ok, true, `${command}: ${JSON.stringify(result.error)}`); return result.value;
  }
  const api = (session, method, path, body = null) => invoke(session, 'api_request', { method, path, body });
  async function navigate(session, path) {
    await session.page.evaluate(path => { history.pushState({}, '', path); dispatchEvent(new PopStateEvent('popstate')); }, path);
  }
  async function empty(session) {
    for (const path of ['/projects', '/suppliers', '/contracts', '/transactions', '/material-prices', '/transaction-trash']) assert.equal((await api(session, 'GET', path)).total, 0, `New ledger must be empty: ${path}`);
    assert.deepEqual(await readdir(join(session.directory, 'uploads')), []);
  }
  async function launch(name, directory, fresh = false) {
    assert.deepEqual((await call('inventory', null, { exe: config.exe })).processes, [], 'Another Beta/matching EXE is running; exclusive acceptance refused');
    assert.ok(within(runRoot, directory), 'Ledger must be inside the new isolated root');
    const port = await unusedPort(), environment = { ...process.env };
    for (const key of Object.keys(environment)) if (/^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|WORKBENCH_.*|WEBVIEW2_.*|DB_PATH|UPLOAD_DIR|CLIENT_DIST|PORT|HOST)$/i.test(key)) delete environment[key];
    Object.assign(environment, { WORKBENCH_DATA_DIR: directory, WORKBENCH_TODAY: config.today, WORKBENCH_TEST_CDP_PORT: String(port), WORKBENCH_DISABLE_LEGACY_MIGRATION: '1', BUSINESS_TIME_ZONE: 'Asia/Shanghai', WEBVIEW2_USER_DATA_FOLDER: join(dirname(directory), `.${basename(directory)}-webview2-cache`), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}` });
    const stdout = openSync(join(artifacts, `${name}.stdout.log`), 'wx'), stderr = openSync(join(artifacts, `${name}.stderr.log`), 'wx'); let child;
    try { child = spawn(config.exe, [], { cwd: dirname(config.exe), env: environment, stdio: ['ignore', stdout, stderr], windowsHide: false }); }
    finally { closeSync(stdout); closeSync(stderr); }
    const evidence = { name, directory, port, endpoint: `http://127.0.0.1:${port}`, nativeCalls: [], consoleErrors: [], pageErrors: [], unexpectedHttpApi: [], processSnapshots: [] };
    const session = { name, directory, child, evidence, identities: new Map(), exited: false, closed: false }; sessions.push(session); report.sessions.push(evidence); active = session;
    session.exit = new Promise(done => child.once('exit', (code, signal) => { session.exited = true; evidence.exit = { code, signal }; done(evidence.exit); }));
    child.on('error', error => { session.spawnError = error; });
    session.identity = await poll(async () => { if (session.spawnError) throw session.spawnError; return await call('register', session, { exe: config.exe }); }, 'New process identity', 12000);
    session.identities.set(`${session.identity.pid}:${session.identity.creationFileTime}`, session.identity); evidence.identity = session.identity;
    const version = await poll(async () => {
      if (session.exited) throw new Error('Rust EXE exited before CDP');
      const tree = await call('tree', session, { port }); evidence.processSnapshots.push({ at: new Date().toISOString(), ...tree });
      const owned = new Set(tree.processes.filter(item => item.alive).map(item => item.pid));
      if (!tree.listenerPids.length) return;
      assert.ok(tree.listenerPids.every(pid => owned.has(pid)), 'CDP listener is outside the new owned process family');
      const response = await fetch(`${evidence.endpoint}/json/version`, { signal: AbortSignal.timeout(1500) });
      if (!response.ok) return; const result = await response.json(); return result.webSocketDebuggerUrl && result;
    }, 'Owned CDP endpoint', config.timeoutMs);
    const tree = await call('tree', session, { port }), owners = new Set(tree.processes.filter(item => item.alive).map(item => item.pid));
    assert.ok(tree.listenerPids.length && tree.listenerPids.every(pid => owners.has(pid)), 'CDP ownership changed');
    const websocket = new URL(version.webSocketDebuggerUrl); assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(websocket.hostname) && Number(websocket.port) === port);
    evidence.cdp = { version, ownerPids: tree.listenerPids };
    session.browser = await chromium.connectOverCDP(evidence.endpoint, { timeout: 20000 });
    session.page = await poll(async () => session.browser.contexts().flatMap(context => context.pages()).find(page => /^(http:\/\/tauri\.localhost(?:\/|$)|tauri:\/\/localhost(?:\/|$))/.test(page.url())), 'Tauri page', 20000);
    const page = session.page; page.setDefaultTimeout(15000);
    page.on('pageerror', error => evidence.pageErrors.push(failure(error)));
    page.on('console', message => { if (message.type() === 'error') evidence.consoleErrors.push(message.text()); });
    page.on('request', request => { try { if (/^\/api(?:\/|$)/.test(new URL(request.url()).pathname)) evidence.unexpectedHttpApi.push(request.url()); } catch {} });
    await page.waitForFunction(() => Boolean(window.__TAURI__?.core?.invoke && window.desktop?.isDesktop));
    evidence.desktopInfo = await invoke(session, 'desktop_info');
    assert.equal(evidence.desktopInfo.runtime, 'tauri'); assert.equal(evidence.desktopInfo.platform, 'win32');
    assert.equal(normalized(evidence.desktopInfo.dataDirectory), normalized(await realpath(directory)), 'Refusing to mutate a ledger outside the fresh isolated directory');
    await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible({ timeout: 20000 });
    assert.deepEqual(await api(session, 'GET', '/health'), { ok: true });
    if (fresh) await empty(session);
    await save(); return session;
  }
  async function resize(session, width, height) {
    const scale = await session.page.evaluate(() => devicePixelRatio);
    const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', windowPath, '-Action', 'resize', '-ProcessId', String(session.child.pid), '-Executable', config.exe, '-ExpectedStart', session.identity.startedAtUtc, '-Width', String(Math.round(width * scale)), '-Height', String(Math.round(height * scale))];
    const child = spawn(executable, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8'); child.stdout.on('data', value => { stdout += value; }); child.stderr.on('data', value => { stderr += value; });
    const exit = new Promise((done, reject) => { child.on('error', reject); child.on('close', code => code === 0 ? done() : reject(new Error(`Owned resize failed ${code}: ${stderr}`))); });
    try { await bounded(exit, 20000, 'Owned native resize'); } catch (error) { child.kill(); await exit.catch(() => {}); throw error; }
    const state = JSON.parse(stdout.replace(/^\uFEFF/, ''));
    await poll(async () => { const size = await session.page.evaluate(() => ({ width: innerWidth, height: innerHeight })); return Math.abs(size.width - width) <= 2 && Math.abs(size.height - height) <= 2 && size; }, 'Native viewport size', 10000);
    return state;
  }
  async function visual(session, label) {
    await session.page.evaluate(() => document.fonts.ready);
    const value = await session.page.evaluate(() => {
      const root = document.documentElement, body = document.body;
      return { viewport: { width: innerWidth, height: innerHeight, scale: devicePixelRatio }, document: { clientWidth: root.clientWidth, scrollWidth: root.scrollWidth, bodyClientWidth: body.clientWidth, bodyScrollWidth: body.scrollWidth }, internalTables: [...document.querySelectorAll('.table-wrap')].map(item => ({ clientWidth: item.clientWidth, scrollWidth: item.scrollWidth, overflowX: getComputedStyle(item).overflowX })), outside: [...document.querySelectorAll('main, .page-header, .panel, .statement-summary, .statement-filters, .automatic-backup-panel, [role="dialog"]')].filter(item => { const rect = item.getBoundingClientRect(); return rect.width && (rect.left < -2 || rect.right > innerWidth + 2); }).map(item => ({ tag: item.tagName, className: item.className, left: item.getBoundingClientRect().left, right: item.getBoundingClientRect().right })) };
    });
    report.overflow.push({ label, session: session.name, ...value });
    await screenshot(session, label);
    assert.ok(value.document.scrollWidth <= value.document.clientWidth + 2 && value.document.bodyScrollWidth <= value.document.bodyClientWidth + 2, `${label}: page-level horizontal overflow`);
    assert.deepEqual(value.outside, [], `${label}: content outside viewport`); return value;
  }
  async function bothSizes(session, label) {
    const states = [];
    for (const [suffix, width, height] of [['default', windowConfig.width, windowConfig.height], ['minimum', windowConfig.minWidth, windowConfig.minHeight]]) { states.push({ window: await resize(session, width, height), layout: await visual(session, `${label}-${suffix}`) }); }
    await resize(session, windowConfig.width, windowConfig.height); return states;
  }
  async function upload(session, name, kind) {
    const result = await invoke(session, 'upload_attachment', null, PNG, { 'x-workbench-kind': kind, 'x-workbench-name': encodeURIComponent(name) });
    assert.match(result.url, UPLOAD); assert.equal(result.original_name, name); assert.deepEqual(await readFile(join(session.directory, 'uploads', basename(result.url))), PNG); return result;
  }
  async function attachments(directory) {
    const result = {};
    for (const entry of (await readdir(join(directory, 'uploads'), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      assert.ok(entry.isFile(), 'Uploads must contain only regular files'); const path = join(directory, 'uploads', entry.name); assert.equal((await lstat(path)).isSymbolicLink(), false); result[entry.name] = await digest(path);
    }
    return result;
  }
  async function protocol(session, url) {
    const src = `http://workbench-upload.localhost/${basename(url)}`;
    const [response, size] = await Promise.all([
      session.page.waitForResponse(response => response.url() === src, { timeout: 12000 }),
      session.page.evaluate(src => new Promise((done, reject) => { const image = new Image(); const timer = setTimeout(() => { image.src = ''; reject(new Error('Restored attachment preview timed out')); }, 10000); image.onload = () => { clearTimeout(timer); done({ width: image.naturalWidth, height: image.naturalHeight }); }; image.onerror = () => { clearTimeout(timer); reject(new Error('Restored attachment preview failed')); }; image.src = src; }), src),
    ]);
    assert.equal(response.status(), 200); assert.deepEqual(await response.body(), PNG); assert.deepEqual(size, { width: 1, height: 1 }); return { url, ...size };
  }
  async function database(path) {
    const { DatabaseSync } = await import('node:sqlite'); const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map(row => Object.values(row)[0]), ['ok']); assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      const tables = {}; for (const table of TABLES) tables[table] = db.prepare(`SELECT * FROM ${table} ORDER BY id`).all().map(row => ({ ...row }));
      return { schemaVersion: db.prepare('PRAGMA user_version').get().user_version, journalMode: db.prepare('PRAGMA journal_mode').get().journal_mode, tables };
    } finally { db.close(); }
  }
  async function close(session) {
    if (session.closed) return;
    const record = { session: session.name, errors: [], forced: [] }; report.cleanup.push(record);
    try {
      if (session.identity) {
        if (!session.exited) {
          await call('tree', session).catch(error => record.errors.push(failure(error)));
          for (const title of [IMPORT_TITLE, EXPORT_TITLE]) { try { const pickers = await call('inspect', session, { title }); if (pickers.pickers.length === 1) await call('cancel', session, { title }); } catch (error) { record.errors.push(failure(error)); } }
          try { await call('close', session); } catch (error) { record.errors.push(failure(error)); }
          await bounded(session.exit, 8000, 'Owned app normal exit').catch(error => { record.gracefulTimeout = failure(error); });
        }
        await poll(async () => (await call('status', session)).processes.every(item => !item.alive), 'Owned process family exit', 5000).catch(() => {});
        const status = await call('status', session);
        for (const identity of [...status.processes].reverse()) if (identity.alive) record.forced.push(await call('terminate', session, { pid: identity.pid, creationFileTime: identity.creationFileTime }));
        record.final = await call('status', session); assert.ok(record.final.processes.every(item => !item.alive));
      } else if (!session.exited && !session.spawnError) { record.originalSpawnHandleKilled = session.child.kill(); }
      if (!session.spawnError) await bounded(session.exit, 5000, 'Owned spawn exit event');
      await session.browser?.close().catch(() => {});
      assert.equal(session.evidence.exit?.code, 0, 'Rust EXE must exit normally'); assert.deepEqual(record.forced, [], 'Forced native termination was needed'); assert.deepEqual(record.errors, []);
    } finally { session.closed = true; if (active === session) active = null; await save(); }
  }

  try {
    await save(); console.log(`Evidence: ${evidencePath}`);
    helper = startPickerHelper(pickerPath, runRoot, artifacts); await helper.ready();
    let source = await step('launch fresh isolated Rust ledger', () => launch('source', sourceDirectory, true));
    await step('automatic backup defaults are disabled', async () => {
      await navigate(source, '/settings');
      await expect(source.page.getByRole('heading', { name: '自动本地备份', exact: true })).toBeVisible();
      await expect(source.page.getByRole('checkbox', { name: '启用自动本地备份' })).not.toBeChecked();
      const state = await api(source, 'GET', '/automatic-backup'); assert.deepEqual(state.settings, { enabled: false, schedule: 'daily', intervalHours: 6, retentionCount: 7 });
      assert.equal(state.lastRun, null); assert.equal(state.lastSuccess, null); assert.ok(within(runRoot, state.directory)); return state;
    });
    const ids = await step('create projects, supplier, contracts, milestone, payment, refund and attachments through native API', async () => {
      const voucher = await upload(source, '回收与恢复 凭证.png', 'voucher'), attachment = await upload(source, '自动备份 合同.png', 'contract');
      const project = await api(source, 'POST', '/projects', { name: '业务验收一期（虚构）', location: '隔离目录', note: '不得用于正式业务' });
      const otherProject = await api(source, 'POST', '/projects', { name: '业务验收二期（虚构）' });
      const supplier = await api(source, 'POST', '/suppliers', { name: '业务验收材料商（虚构）', category: '钢材', contact: '验收联系人', phone: '13800000000' });
      const contract = await api(source, 'POST', '/contracts', { project_id: project.id, supplier_id: supplier.id, type: 'procurement', number: 'BUSINESS-CG-001', name: '期初采购合同', counterparty: supplier.name, amount: 100000, sign_date: day(config.today, -10), start_date: day(config.today, -10), end_date: day(config.today, 20), attachment_url: attachment.url });
      const otherContract = await api(source, 'POST', '/contracts', { project_id: otherProject.id, supplier_id: supplier.id, type: 'procurement', number: 'BUSINESS-CG-002', name: '本期跨项目采购', counterparty: supplier.name, amount: 30000, sign_date: day(config.today, -2), start_date: day(config.today, -2), end_date: day(config.today, 20) });
      const milestone = await api(source, 'POST', `/contracts/${contract.id}/payments`, { name: '完整结清验收节点', direction: 'payable', amount: 60000, planned_date: config.today });
      const transaction = await api(source, 'POST', '/transactions', { project_id: project.id, contract_id: contract.id, payment_id: milestone.id, type: 'expense', category: '材料款', amount: 60000, date: day(config.today, -1), counterparty: supplier.name, note: '需经回收站原样恢复的付款', voucher_url: voucher.url });
      const refund = await api(source, 'POST', '/transactions', { project_id: project.id, contract_id: contract.id, type: 'income', category: '其他', amount: 10000, date: config.today, counterparty: supplier.name, note: '材料退货实际退款' });
      return { project, otherProject, supplier, contract, otherContract, milestone, transaction, refund, voucher, attachment };
    });
    const statementPath = `/suppliers/${ids.supplier.id}/statement`;
    const allQuery = `?start_date=${day(config.today, -5)}&end_date=${config.today}`;
    const summary = { opening_balance: 100000, purchase_total: 30000, payment_total: 60000, refund_total: 10000, closing_balance: 80000 };
    async function balances(session, settled, payable) {
      const contract = await api(session, 'GET', `/contracts/${ids.contract.id}`), payment = contract.payments.find(row => row.id === ids.milestone.id);
      assert.equal(payment.settled_amount, settled); assert.equal(payment.remaining_amount, 60000 - settled); assert.equal(payment.status, settled === 60000 ? 'paid' : 'pending'); assert.equal(payment.actual_date, settled === 60000 ? day(config.today, -1) : null);
      const supplier = await api(session, 'GET', `/suppliers/${ids.supplier.id}`); assert.deepEqual(supplier.summary, { purchase_total: 130000, paid_total: 130000 - payable, payable_balance: payable }); return { payment, supplier: supplier.summary };
    }
    async function statementUI(session, expected, count) {
      const page = session.page; await expect(page.getByRole('heading', { name: `${ids.supplier.name} · 对账单`, exact: true })).toBeVisible();
      const labels = { opening_balance: '期初欠款', purchase_total: '本期采购', payment_total: '本期付款', refund_total: '本期退款', closing_balance: '期末欠款' };
      for (const [key, label] of Object.entries(labels)) await expect(page.locator('.statement-summary > div').filter({ has: page.locator('dt').filter({ hasText: new RegExp(`^${label}$`) }) }).locator('dd')).toContainText(money(expected[key]));
      await expect(page.getByRole('button', { name: '导出 Excel', exact: true })).toBeEnabled();
      if (count) await expect(page.locator('.statement-table tbody tr')).toHaveCount(count); else await expect(page.getByText('本期没有对账明细', { exact: true })).toBeVisible();
    }
    await step('statement summary, event order, running balances and export availability', async () => {
      const report = await api(source, 'GET', statementPath + allQuery); assert.deepEqual(report.summary, summary); assert.deepEqual(report.rows.map(row => row.event_type), ['purchase', 'payment', 'refund']); assert.deepEqual(report.rows.map(row => row.balance), [130000, 70000, 80000]);
      await navigate(source, statementPath + allQuery); await statementUI(source, summary, 3);
      await expect(source.page.locator('.statement-table tbody tr').nth(0)).toContainText('本期跨项目采购'); await expect(source.page.locator('.statement-table tbody tr').nth(1)).toContainText(ids.transaction.note); await expect(source.page.locator('.statement-table tbody tr').nth(2)).toContainText(ids.refund.note);
      await balances(source, 60000, 80000); return { statement: report, layout: await bothSizes(source, 'statement') };
    });
    await step('native statement export cancel and save to a new isolated XLSX file', async () => {
      const page = source.page, exportDirectory = join(runRoot, '导出样本 中文'); await mkdir(exportDirectory);
      await page.getByRole('button', { name: '导出 Excel', exact: true }).click({ noWaitAfter: true });
      const cancelledInspection = await poll(async () => { const value = await call('inspect', source, { title: EXPORT_TITLE }); assert.ok(value.pickers.length <= 1); return value.pickers.length === 1 && value; }, 'Owned statement export picker');
      const cancelled = await call('cancel', source, { title: EXPORT_TITLE });
      await poll(async () => (await call('inspect', source, { title: EXPORT_TITLE })).pickers.length === 0, 'Cancelled export picker closes');
      await expect(page.getByRole('button', { name: '导出 Excel', exact: true })).toBeEnabled(); assert.deepEqual(await readdir(exportDirectory), []); assert.deepEqual((await api(source, 'GET', statementPath + allQuery)).summary, summary);
      await page.getByRole('button', { name: '导出 Excel', exact: true }).click({ noWaitAfter: true });
      const savedInspection = await poll(async () => { const value = await call('inspect', source, { title: EXPORT_TITLE }); assert.ok(value.pickers.length <= 1); return value.pickers.length === 1 && value; }, 'Owned statement save picker');
      const path = join(exportDirectory, '真实界面对账单.xlsx'); const chosen = await call('choose', source, { title: EXPORT_TITLE, path });
      await poll(async () => (await call('inspect', source, { title: EXPORT_TITLE })).pickers.length === 0, 'Statement save picker closes');
      await poll(async () => { const value = await stat(path); return value.isFile() && value.size > 0; }, 'Native XLSX export written');
      const bytes = await readFile(path); assert.equal(bytes.subarray(0, 4).toString('hex'), '504b0304');
      const statement = await api(source, 'GET', statementPath + allQuery); await writeFile(path.replace(/\.xlsx$/, '.json'), JSON.stringify(statement, null, 2) + '\n');
      await expect(page.getByRole('button', { name: '导出 Excel', exact: true })).toBeEnabled(); report.exportedWorkbook = { path, expected: path.replace(/\.xlsx$/, '.json'), directory: exportDirectory, ...await digest(path) };
      await screenshot(source, 'statement-export-saved'); return { cancelledInspection, cancelled, savedInspection, chosen, file: report.exportedWorkbook };
    });
    await step('statement project/date filters include opening and empty periods', async () => {
      const page = source.page;
      await page.getByLabel('所属项目', { exact: false }).selectOption(String(ids.project.id)); await page.getByRole('button', { name: '查询对账单', exact: true }).click();
      const selected = { opening_balance: 100000, purchase_total: 0, payment_total: 60000, refund_total: 10000, closing_balance: 50000 };
      await statementUI(source, selected, 2); const apiSelected = await api(source, 'GET', statementPath + allQuery + `&project_id=${ids.project.id}`); assert.deepEqual(apiSelected.summary, selected); assert.equal(apiSelected.filters.project_name, ids.project.name);
      await page.getByLabel('所属项目', { exact: false }).selectOption(''); await page.getByLabel('开始日期', { exact: false }).fill(config.today); await page.getByRole('button', { name: '查询对账单', exact: true }).click();
      await statementUI(source, { opening_balance: 70000, purchase_total: 0, payment_total: 0, refund_total: 10000, closing_balance: 80000 }, 1);
      await page.getByLabel('开始日期', { exact: false }).fill(day(config.today, 1)); await page.getByLabel('结束日期', { exact: false }).fill(day(config.today, 1)); await page.getByRole('button', { name: '查询对账单', exact: true }).click();
      await statementUI(source, { opening_balance: 80000, purchase_total: 0, payment_total: 0, refund_total: 0, closing_balance: 80000 }, 0);
      await screenshot(source, 'statement-empty-period'); return { selected: apiSelected };
    });
    await step('delete real payment through UI and verify finance/node recomputation', async () => {
      await navigate(source, `/transactions/${ids.transaction.id}/edit`); await expect(source.page.getByRole('heading', { name: '修改流水', exact: true })).toBeVisible();
      await source.page.getByRole('button', { name: '删除', exact: true }).click();
      const dialog = source.page.getByRole('dialog', { name: '删除流水', exact: true }); await expect(dialog).toContainText('回收站'); await dialog.getByRole('button', { name: '确认删除', exact: true }).click(); await expect(dialog).toBeHidden();
      const state = await poll(async () => { const list = await api(source, 'GET', '/transaction-trash'); return list.total === 1 && list; }, 'Deleted transaction in trash');
      assert.equal(state.items[0].transaction_id, ids.transaction.id); assert.equal((await api(source, 'GET', '/transactions')).total, 1);
      const report = await api(source, 'GET', statementPath + allQuery); assert.deepEqual(report.summary, { ...summary, payment_total: 0, closing_balance: 140000 }); return { trash: state, balances: await balances(source, 0, 140000) };
    });
    await step('trash details and attachment, restore original identity/content and node', async () => {
      await source.page.getByRole('link', { name: '流水回收站', exact: true }).click();
      await expect(source.page.getByRole('heading', { name: '流水回收站', exact: true })).toBeVisible(); await bothSizes(source, 'trash-list');
      await source.page.getByRole('button', { name: `查看并恢复原流水 ${ids.transaction.id}`, exact: true }).click();
      const dialog = source.page.getByRole('dialog', { name: '查看并恢复流水', exact: true });
      for (const value of [ids.transaction.note, ids.project.name, ids.contract.name, ids.supplier.name, ids.milestone.name, money(60000)]) await expect(dialog).toContainText(value);
      assert.ok(await dialog.locator('button, a, img').count()); await protocol(source, ids.voucher.url); await bothSizes(source, 'trash-detail');
      await dialog.getByRole('button', { name: '确认恢复流水', exact: true }).click(); await expect(dialog).toBeHidden(); await expect(source.page.getByText('回收站中没有流水', { exact: true })).toBeVisible();
      const restored = await api(source, 'GET', `/transactions/${ids.transaction.id}`);
      for (const key of ['id', 'project_id', 'contract_id', 'payment_id', 'supplier_id', 'type', 'category', 'amount', 'date', 'counterparty', 'note', 'voucher_url', 'created_at']) assert.equal(restored[key], ids.transaction[key], `Restored ${key}`);
      assert.deepEqual((await api(source, 'GET', statementPath + allQuery)).summary, summary); assert.equal((await api(source, 'GET', '/transactions')).total, 2);
      return { restored, balances: await balances(source, 60000, 80000) };
    });
    const beforeUploads = await attachments(sourceDirectory);
    let enabledAt;
    await step('save enabled interval and retention settings through UI, refresh state', async () => {
      await navigate(source, '/settings'); const page = source.page;
      await page.getByRole('checkbox', { name: '启用自动本地备份' }).check(); await page.getByLabel('备份周期', { exact: false }).selectOption('interval'); await page.getByLabel('间隔（小时）', { exact: false }).fill('1'); await page.getByLabel('保留最近（份）', { exact: false }).fill('3');
      enabledAt = Date.now(); await page.getByRole('button', { name: '保存自动备份设置', exact: true }).click();
      await expect(page.getByRole('button', { name: '保存自动备份设置', exact: true })).toBeDisabled(); await page.getByRole('button', { name: '刷新状态', exact: true }).click();
      const state = await api(source, 'GET', '/automatic-backup'); assert.deepEqual(state.settings, { enabled: true, schedule: 'interval', intervalHours: 1, retentionCount: 3 }); assert.ok(within(runRoot, state.directory));
      await bothSizes(source, 'automatic-backup-settings'); return state;
    });
    await step('restart same isolated ledger and obtain actual scheduled backup within one minute', async () => {
      await close(source); source = await launch('source-restarted', sourceDirectory);
      const state = await poll(async () => {
        const value = await api(source, 'GET', '/automatic-backup');
        if (value.lastRun?.status === 'failed') throw new Error(`Scheduled backup failed: ${value.lastRun.message}`);
        return value.lastSuccess?.status === 'success' && !value.busy && value;
      }, 'Scheduled automatic backup', Math.max(1000, enabledAt + 60000 - Date.now()));
      assert.deepEqual(state.settings, { enabled: true, schedule: 'interval', intervalHours: 1, retentionCount: 3 });
      assert.ok(Date.parse(state.lastSuccess.startedAt) >= enabledAt - 2000 && Date.parse(state.lastSuccess.startedAt) <= enabledAt + 60000, 'Schedule must start within 60 seconds of enabling');
      assert.ok(within(runRoot, state.lastSuccess.path) && within(state.directory, state.lastSuccess.path)); report.scheduledBackup = state;
      await navigate(source, '/settings'); await source.page.getByRole('button', { name: '刷新状态', exact: true }).click(); await expect(source.page.locator('.automatic-backup-status')).toContainText('成功，校验通过'); await bothSizes(source, 'automatic-backup-success'); return state;
    });
    const backup = await step('verify scheduled manifest, file hashes, SQLite and attachment references', async () => {
      const path = report.scheduledBackup.lastSuccess.path;
      const entries = await readdir(path); assert.deepEqual(entries.sort(), ['automatic-backup.json', 'backup-manifest.json', 'uploads', 'workbench.sqlite']);
      const manifest = JSON.parse(await readFile(join(path, 'backup-manifest.json'), 'utf8')); assert.equal(manifest.format, 'engineering-workbench-backup'); assert.equal(manifest.formatVersion, 1); assert.equal(manifest.attachments, 2); assert.equal(manifest.appVersion, source.evidence.desktopInfo.version);
      const actualUploads = await attachments(path); assert.deepEqual(actualUploads, beforeUploads);
      const files = { 'workbench.sqlite': await digest(join(path, 'workbench.sqlite')) }; for (const [name, value] of Object.entries(actualUploads)) files['uploads/' + name] = value;
      assert.deepEqual(Object.keys(manifest.files).sort(), Object.keys(files).sort());
      for (const [name, value] of Object.entries(files)) { assert.equal(manifest.files[name].bytes, value.bytes); assert.equal(manifest.files[name].sha256.toLowerCase(), value.sha256); }
      const data = await database(join(path, 'workbench.sqlite')); assert.equal(data.journalMode, 'delete'); assert.equal(data.schemaVersion, manifest.schemaVersion); assert.equal(data.tables.projects.length, 2); assert.equal(data.tables.suppliers.length, 1); assert.equal(data.tables.contracts.length, 2); assert.equal(data.tables.contract_payments.length, 1); assert.equal(data.tables.transactions.length, 2);
      assert.equal(data.tables.transactions.find(row => row.id === ids.transaction.id).voucher_url, ids.voucher.url); assert.equal(data.tables.contracts.find(row => row.id === ids.contract.id).attachment_url, ids.attachment.url);
      const marker = JSON.parse(await readFile(join(path, 'automatic-backup.json'), 'utf8')); assert.equal(marker.format, 'engineering-workbench-automatic-backup');
      assert.deepEqual(await digest(join(path, 'workbench.sqlite')), files['workbench.sqlite']); assert.deepEqual((await readdir(path)).sort(), entries);
      await writeFile(join(artifacts, 'scheduled-backup-validation.json'), JSON.stringify({ path, manifest, marker, files, database: data }, null, 2) + '\n'); return { path, manifest, files, database: data };
    });
    await step('close source normally', () => close(source));
    const target = await step('launch fresh empty restore ledger', () => launch('restore', targetDirectory, true));
    await step('import scheduled backup through owned native folder picker', async () => {
      await navigate(target, '/settings'); const page = target.page; await expect(page.getByRole('button', { name: '导入旧版备份', exact: true })).toBeEnabled();
      await page.getByRole('button', { name: '导入旧版备份', exact: true }).click({ noWaitAfter: true });
      const inspection = await poll(async () => { const value = await call('inspect', target, { title: IMPORT_TITLE }); assert.ok(value.pickers.length <= 1, 'Ambiguous owned native picker'); return value.pickers.length === 1 && value; }, 'Owned restore picker', config.timeoutMs);
      const action = await call('choose', target, { title: IMPORT_TITLE, path: backup.path.replace(/^\\\\\?\\/, '') });
      await poll(async () => (await call('inspect', target, { title: IMPORT_TITLE })).pickers.length === 0, 'Restore picker closes');
      await poll(async () => (await api(target, 'GET', '/transactions')).total === 2, 'Backup imported through real UI', 30000);
      await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible({ timeout: 20000 });
      return { inspection, action };
    });
    await step('restored finance, node, statement, database and attachment previews match', async () => {
      assert.deepEqual(await attachments(targetDirectory), beforeUploads);
      for (const url of [ids.voucher.url, ids.attachment.url]) await protocol(target, url);
      const data = await database(join(targetDirectory, 'workbench.sqlite')); assert.deepEqual(data.tables, backup.database.tables);
      const statement = await api(target, 'GET', statementPath + allQuery); assert.deepEqual(statement.summary, summary);
      const balancesRestored = await balances(target, 60000, 80000); await navigate(target, statementPath + allQuery); await statementUI(target, summary, 3); await bothSizes(target, 'restored-statement');
      const state = await api(target, 'GET', '/automatic-backup'); assert.equal(state.settings.enabled, false, 'Restoring a business backup must not enable another ledger automatic schedule'); return { statement, balances: balancesRestored, uploads: await attachments(targetDirectory) };
    });
    await step('no page errors, console errors, HTTP API fallback or owned process leaks', async () => {
      await close(target);
      for (const session of sessions) { assert.deepEqual(session.evidence.pageErrors, [], `${session.name} page errors`); assert.deepEqual(session.evidence.consoleErrors, [], `${session.name} console errors`); assert.deepEqual(session.evidence.unexpectedHttpApi, [], `${session.name} HTTP API fallback`); }
      assert.deepEqual((await call('inventory', null, { exe: config.exe })).processes, []);
      return sessions.map(session => ({ name: session.name, exit: session.evidence.exit }));
    });
    report.status = 'passed';
  } catch (error) { primary = error; report.status = 'failed'; report.error = failure(error); }
  finally {
    for (const session of [...sessions].reverse()) if (!session.closed) await close(session).catch(error => { report.cleanup.push({ session: session.name, error: failure(error) }); primary ??= error; report.status = 'failed'; });
    if (helper) await helper.close().then(value => { report.helperExit = value; if (value.code !== 0 || value.forced) { primary ??= new Error('Native helper did not exit normally'); report.status = 'failed'; } }).catch(error => { primary ??= error; report.status = 'failed'; report.helperError = failure(error); });
    report.finishedAt = new Date().toISOString(); await save();
    console.log(`RUST_BUSINESS_EVIDENCE=${evidencePath}`); console.log(`Status: ${report.status}; ${report.steps.filter(step => step.status === 'passed').length}/${report.steps.length} steps passed`);
  }
  if (primary) throw primary;
}
try { const config = options(process.argv.slice(2)); if (config.help) process.stdout.write(HELP); else await main(config); }
catch (error) { console.error(error?.stack || error); process.exitCode = 1; }
