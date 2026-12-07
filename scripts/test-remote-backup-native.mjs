#!/usr/bin/env node
/** Native Tauri acceptance; creates its own ledger and never attaches to an existing app. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { closeSync, openSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';

const metadataPath = process.argv[2];
const keepOpen = process.argv.includes('--keep-open');
const executable = resolve((process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : '') || 'F:/EngineeringWorkbench-Rust-Build/target/debug/engineering-workbench.exe');
assert(metadataPath, 'Usage: node scripts/test-remote-backup-native.mjs <preview.json> [test-exe]');
const metadata = JSON.parse(await readFile(metadataPath, 'utf8'));
const root = await mkdtemp(join(dirname(resolve(metadataPath)), 'native-'));
const data = join(root, 'data'); await mkdir(data);
// Only test remote settings cross the runtime boundary. The test ledger is always fresh.
await copyFile(join(metadata.data, 'remote-backup-settings.json'), join(data, 'remote-backup-settings.json'));
function windows(script) {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; ${script}`], { windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return JSON.parse(result.stdout.replace(/^\uFEFF/, '').trim() || 'null');
}
const existing = windows(`$items=@(Get-CimInstance Win32_Process -Filter "Name='engineering-workbench.exe'" | Select-Object ProcessId,ExecutablePath); ConvertTo-Json -InputObject $items -Compress`);
assert.deepEqual(existing, [], 'Close the existing desktop app first. This script never contacts or stops an existing instance.');
const port = await new Promise((resolvePort, reject) => { const socket = createServer(); socket.once('error', reject); socket.listen(0, '127.0.0.1', () => { const port = socket.address().port; socket.close((error) => error ? reject(error) : resolvePort(port)); }); });
const env = { ...process.env };
for (const key of Object.keys(env)) if (/^(WORKBENCH_DATA_DIR|WORKBENCH_LEGACY_DATA|WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS|WEBVIEW2_USER_DATA_FOLDER|WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER|WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER)$/i.test(key)) delete env[key];
Object.assign(env, { WORKBENCH_DATA_DIR: data, WORKBENCH_TEST_CDP_PORT: String(port), WORKBENCH_TODAY: '2026-12-06', WORKBENCH_DISABLE_LEGACY_MIGRATION: '1', WEBVIEW2_USER_DATA_FOLDER: join(root, 'webview-cache'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}` });
const logPath = join(root, 'process.log'); const fd = openSync(logPath, 'a');
let child; try { child = spawn(executable, [], { cwd: dirname(executable), env, stdio: ['ignore', fd, fd], windowsHide: false }); } finally { closeSync(fd); }
const evidence = { startedAt: new Date().toISOString(), root, data, executable, pid: child.pid, port, logPath, checks: [], screenshots: [], pageErrors: [], unexpectedHttpApi: [] };
let exitResult;
const exited = new Promise((done) => { child.once('exit', (code, signal) => { exitResult = { code, signal }; done(exitResult); }); child.once('error', (error) => { exitResult = { error: error.message }; done(exitResult); }); });
let browser, page;
async function fixture(mode = 'ok', delayMs = 0) { const response = await fetch(`${metadata.fixture.s3}/__fixture/mode`, { method: 'POST', body: JSON.stringify({ mode, delayMs }) }); assert(response.ok); }
async function api(method, path, body = null) {
  return page.evaluate(async ({ method, path, body }) => { try { return { ok: true, value: await window.__TAURI__.core.invoke('api_request', { method, path, body }) }; } catch (error) { return { ok: false, error }; } }, { method, path, body });
}
async function ok(method, path, body) { const result = await api(method, path, body); assert.equal(result.ok, true, JSON.stringify(result.error)); return result.value; }
async function screenshot(name) { const path = join(root, name); await page.screenshot({ path, fullPage: true }); evidence.screenshots.push(path); }
try {
  const endpoint = `http://127.0.0.1:${port}`;
  let version;
  await expect.poll(async () => { if (exitResult) throw new Error(`Desktop exited: ${JSON.stringify(exitResult)}`); try { version = await (await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(1000) })).json(); return Boolean(version.webSocketDebuggerUrl); } catch { return false; } }, { timeout: 45000, intervals: [100,200,400] }).toBe(true);
  const owner = windows(`$all=@(Get-CimInstance Win32_Process); $ids=@(${child.pid}); do { $new=@($all | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | Select-Object -ExpandProperty ProcessId); $ids += $new } while ($new.Count -gt 0); $listeners=@(Get-NetTCPConnection -State Listen -LocalPort ${port} | Select-Object -ExpandProperty OwningProcess); @{ids=$ids;listeners=$listeners} | ConvertTo-Json -Compress`);
  assert(owner.listeners.length > 0 && owner.listeners.every((pid) => owner.ids.includes(pid)), 'Refusing CDP connection outside newly launched app process tree');
  evidence.cdpOwner = owner;
  browser = await chromium.connectOverCDP(endpoint);
  await expect.poll(() => { page = browser.contexts().flatMap((context) => context.pages()).find((candidate) => /^(http:\/\/tauri\.localhost|tauri:\/\/localhost)/.test(candidate.url())); return Boolean(page); }, { timeout: 15000 }).toBe(true);
  page.setDefaultTimeout(15000);
  page.on('pageerror', (error) => evidence.pageErrors.push(error.message));
  page.on('request', (request) => { try { if (/^\/api(?:\/|$)/.test(new URL(request.url()).pathname)) evidence.unexpectedHttpApi.push(request.url()); } catch {} });
  await page.waitForFunction(() => Boolean(window.desktop?.isDesktop && window.__TAURI__?.core?.invoke));
  const info = await page.evaluate(() => window.desktop.getInfo());
  assert.equal((await realpath(info.dataDirectory)).toLowerCase(), (await realpath(data)).toLowerCase()); assert.equal(info.runtime, 'tauri'); evidence.desktopInfo = info;
  const initial = await ok('GET', '/remote-backup');
  assert.equal(initial.settings.webdav.hasPassword, true); assert.equal(initial.settings.s3.hasSecretAccessKey, true); assert.equal(initial.settings.webdav.password, ''); assert.equal(initial.settings.s3.secretAccessKey, '');
  evidence.checks.push({ name: 'Rust reads Node DPAPI configuration; secrets remain redacted', ok: true });
  const projects = await ok('GET', '/projects'); assert.equal(projects.total, 0);
  const project = await ok('POST', '/projects', { name: '原生远程备份测试项目（独立账套）', location: '本机隔离环境', note: '只用于原生远程备份验收' });
  const uploaded = await page.evaluate(async () => { const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='), (c) => c.charCodeAt(0)); return window.__TAURI__.core.invoke('upload_attachment', bytes, { headers: { 'x-workbench-kind': 'voucher', 'x-workbench-name': encodeURIComponent('原生凭证.png') } }); });
  await ok('POST', '/transactions', { project_id: project.id, date: '2026-12-06', type: 'expense', amount: 65800, category: '材料款', counterparty: '原生测试材料商', note: '验证原生快照和附件', voucher_url: uploaded.url });
  await page.getByRole('link', { name: '数据与备份', exact: true }).click();
  await expect(page.getByRole('heading', { name: '远程备份', exact: true })).toBeVisible();
  const form = page.getByRole('form', { name: '远程备份配置' });
  if (initial.settings.provider !== 'webdav') { await form.getByRole('radio', { name: 'WebDAV' }).check(); await form.getByRole('button', { name: '保存配置', exact: true }).click(); await expect(page.locator('.remote-backup-feedback .settings-success')).toContainText('配置已保存'); }
  for (const provider of ['webdav','s3']) {
    if (provider === 's3') { await form.getByRole('radio', { name: 'S3 对象存储' }).check(); await form.getByRole('button', { name: '保存配置', exact: true }).click(); await expect(page.locator('.remote-backup-feedback .settings-success')).toContainText('配置已保存'); }
    await form.getByRole('button', { name: '测试连接', exact: true }).click();
    await expect(page.locator('.remote-backup-feedback .settings-success')).toBeVisible({ timeout: 30000 });
    await expect(form.getByRole('button', { name: '测试连接', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: '立即远程备份', exact: true }).click();
    await expect(page.locator('.remote-backup-feedback .settings-success')).toContainText('远程备份已完成', { timeout: 30000 });
    const state = await ok('GET', '/remote-backup');
    assert.equal(state.history[0].provider, provider); assert.equal(state.history[0].status, 'success'); assert(state.history[0].bytes > 1000);
    const remote = await (await fetch(`${metadata.fixture[provider]}/__fixture/state`)).json(); assert(remote.objects.some((object) => object.key.endsWith(`/${state.history[0].fileName}`)));
    evidence.checks.push({ name: `Native ${provider} authenticated probe, snapshot ZIP upload and HEAD verification`, ok: true, record: state.history[0] });
    await screenshot(`${provider}-native-success.png`);
  }
  const before = await ok('GET', '/transactions');
  for (const mode of ['auth','length','redirect','disconnect']) {
    await fixture(mode);
    const result = await api('POST', '/remote-backup/run', {}); assert.equal(result.ok, false);
    const state = await ok('GET', '/remote-backup'); assert.equal(state.history[0].status, 'failed'); assert.equal(state.busy, false);
    assert(!JSON.stringify(result).includes(metadata.settings.s3.secretAccessKey));
    evidence.checks.push({ name: `Native ${mode} failure visible and recorded; busy released`, ok: true });
  }
  await fixture('ok', 150);
  const pending = api('POST', '/remote-backup/run', {});
  await expect.poll(async () => (await ok('GET', '/remote-backup')).busy).toBe(true);
  const started = performance.now(); assert.equal((await ok('GET', '/projects')).total, 1); assert(performance.now() - started < 1500);
  const duplicate = await api('POST', '/remote-backup/run', {}); assert.equal(duplicate.ok, false); assert.equal(duplicate.error.status, 409);
  const completed = await pending; assert.equal(completed.ok, true);
  await fixture();
  assert.deepEqual(await ok('GET', '/transactions'), before);
  assert.deepEqual(evidence.pageErrors, []); assert.deepEqual(evidence.unexpectedHttpApi, []);
  evidence.checks.push({ name: 'Native operations stay local; busy prevents duplicates while ledger remains responsive and unchanged', ok: true });
  await page.reload(); await expect(form).toBeVisible();
  await page.locator('.app-main').evaluate((element) => { element.scrollTop = 0; });
  const localBackup = page.getByRole('button', { name: '立即本地备份', exact: true });
  await expect(localBackup).toBeInViewport(); await expect(localBackup).toBeEnabled();
  await expect(page.getByRole('heading', { name: '远程备份', exact: true })).toBeInViewport();
  evidence.checks.push({ name: 'Review opens at the page top with local backup enabled and both backup sections visible', ok: true });
  await screenshot('ready-for-review-native.png');
  if (!keepOpen) {
    await page.evaluate(() => window.__TAURI__.core.invoke('window_close'));
    await Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error('Desktop did not close normally')), 10000))]);
    assert.equal(exitResult.code, 0);
  }
  evidence.ok = true; evidence.readyForReview = keepOpen;
} catch (error) { evidence.ok = false; evidence.error = error.stack; if (page) await screenshot('failure.png').catch(() => {}); process.exitCode = 1; }
finally {
  await fixture().catch(() => {});
  if (!(keepOpen && evidence.ok)) {
    if (!exitResult && child.pid) { if (page) await page.evaluate(() => window.__TAURI__.core.invoke('window_close')).catch(() => {}); if (!exitResult) child.kill(); }
    await browser?.close().catch(() => {});
  }
  evidence.exit = exitResult; evidence.completedAt = new Date().toISOString(); await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
}
console.log(JSON.stringify(evidence, null, 2));
if (keepOpen && evidence.ok) {
  console.log(JSON.stringify({ readyForReview: true, data, evidence: join(root, 'evidence.json'), pid: child.pid }));
  const closeOwned = () => { void page.evaluate(() => window.__TAURI__.core.invoke('window_close')).catch(() => {}); };
  process.once('SIGINT', closeOwned); process.once('SIGTERM', closeOwned);
  await exited;
  await browser?.close().catch(() => {});
}
