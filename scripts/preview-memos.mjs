#!/usr/bin/env node
/** Fresh isolated ledger per run; never attaches to or stops an existing desktop app. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { createApp } from '../server/src/app.ts';

const native = process.argv.includes('--native');
const keepOpen = process.argv.includes('--keep-open');
const parent = resolve('test-results/memos'); await mkdir(parent, { recursive: true });
const root = await mkdtemp(join(parent, native ? 'native-' : 'browser-'));
const data = join(root, 'data'); await mkdir(data);
const executableOption = process.argv.indexOf('--exe');
if (executableOption !== -1) assert(native && process.argv[executableOption + 1] && !process.argv[executableOption + 1].startsWith('--'), '--exe requires --native and an executable path');
const executable = resolve(executableOption === -1 ? 'F:/EngineeringWorkbench-Rust-Build/target/debug/engineering-workbench.exe' : process.argv[executableOption + 1]);
const evidence = { root, data, native, startedAt: new Date().toISOString(), checks: [], layouts: [], screenshots: [], pageErrors: [], unexpectedHttpApi: [] };
let app, server, child, browser, page, base, exitResult, launches = 0;
const check = (name) => evidence.checks.push({ name, ok: true });
function windows(script) {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; ${script}`], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return JSON.parse(result.stdout.replace(/^\uFEFF/, '').trim() || 'null');
}
async function port() {
  const socket = createServer(); await new Promise((done) => socket.listen(0, '127.0.0.1', done));
  const number = socket.address().port; await new Promise((done) => socket.close(done)); return number;
}
async function screenshot(name) {
  const path = join(root, `${name}.png`); await page.screenshot({ path, fullPage: true }); evidence.screenshots.push(path);
}
async function api(method, path, body = null) {
  if (native) return page.evaluate(({ method, path, body }) => window.__TAURI__.core.invoke('api_request', { method, path, body }), { method, path, body });
  const response = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== null ? { body: JSON.stringify(body) } : {}) });
  assert(response.ok, `${method} ${path}: ${response.status} ${await response.clone().text()}`);
  return response.status === 204 ? undefined : response.json();
}
function observe() {
  page.setDefaultTimeout(15000);
  page.on('pageerror', (error) => evidence.pageErrors.push(error.message));
  page.on('request', (request) => { if (native && /^\/api(?:\/|$)/.test(new URL(request.url()).pathname)) evidence.unexpectedHttpApi.push(request.url()); });
}
async function startNative() {
  exitResult = undefined; launches += 1;
  const running = windows(`$items=@(Get-CimInstance Win32_Process -Filter "Name='engineering-workbench.exe'" | Select-Object ProcessId,ExecutablePath); ConvertTo-Json -InputObject $items -Compress`);
  assert.deepEqual(running, [], 'An existing desktop app is open; this test will not attach to or stop it.');
  const cdpPort = await port();
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(WORKBENCH_DATA_DIR|WORKBENCH_LEGACY_DATA|WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS|WEBVIEW2_USER_DATA_FOLDER|WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER|WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER)$/i.test(key)) delete env[key];
  Object.assign(env, { WORKBENCH_DATA_DIR: data, WORKBENCH_DISABLE_LEGACY_MIGRATION: '1', WORKBENCH_TODAY: '2026-12-06', WORKBENCH_TEST_CDP_PORT: String(cdpPort), WEBVIEW2_USER_DATA_FOLDER: join(root, `webview-${launches}`), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${cdpPort}` });
  const fd = openSync(join(root, `process-${launches}.log`), 'a');
  try { child = spawn(executable, [], { cwd: dirname(executable), env, stdio: ['ignore', fd, fd], windowsHide: false }); } finally { closeSync(fd); }
  child.on('exit', (code, signal) => { exitResult = { code, signal }; });
  child.on('error', (error) => { exitResult = { error: error.message }; });
  base = `http://127.0.0.1:${cdpPort}`;
  await expect.poll(async () => { if (exitResult) throw new Error(JSON.stringify(exitResult)); try { return (await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(1000) })).ok; } catch { return false; } }, { timeout: 45000, intervals: [100, 250, 500] }).toBe(true);
  const ownership = windows(`$all=@(Get-CimInstance Win32_Process); $ids=@(${child.pid}); do { $new=@($all | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | Select-Object -ExpandProperty ProcessId); $ids += $new } while ($new.Count -gt 0); $listeners=@(Get-NetTCPConnection -State Listen -LocalPort ${cdpPort} | Select-Object -ExpandProperty OwningProcess); @{ids=$ids;listeners=$listeners} | ConvertTo-Json -Compress`);
  assert(ownership.listeners.length && ownership.listeners.every((pid) => ownership.ids.includes(pid)), 'CDP ownership mismatch');
  browser = await chromium.connectOverCDP(base);
  await expect.poll(() => { page = browser.contexts().flatMap((context) => context.pages()).find((candidate) => /^(http:\/\/tauri\.localhost|tauri:\/\/localhost)/.test(candidate.url())); return Boolean(page); }, { timeout: 15000 }).toBe(true);
  await page.waitForFunction(() => Boolean(window.desktop?.isDesktop && window.__TAURI__?.core?.invoke));
  const info = await page.evaluate(() => window.desktop.getInfo());
  assert.equal((await realpath(info.dataDirectory)).toLowerCase(), (await realpath(data)).toLowerCase());
  evidence.desktopInfo = info; evidence.pid = child.pid; evidence.cdp = base;
  observe();
}
async function stopNative() {
  if (child && !exitResult) {
    await page?.evaluate(() => window.__TAURI__.core.invoke('window_close')).catch(() => {});
    await expect.poll(() => Boolean(exitResult), { timeout: 15000 }).toBe(true);
  }
  await browser?.close().catch(() => {});
}
async function resize(size) {
  if (!native) return page.setViewportSize(size);
  const scale = await page.evaluate(() => devicePixelRatio);
  windows(`Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class MemoTestWindow { [StructLayout(LayoutKind.Sequential)] public struct Rect {public int Left,Top,Right,Bottom;} [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context); [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h,out Rect r); [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h,out Rect r); [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h,IntPtr a,int x,int y,int w,int v,uint f); }'; [void][MemoTestWindow]::SetThreadDpiAwarenessContext([IntPtr](-4)); $window=Get-Process -Id ${child.pid}; $frame=New-Object MemoTestWindow+Rect; $client=New-Object MemoTestWindow+Rect; if (-not [MemoTestWindow]::GetWindowRect($window.MainWindowHandle,[ref]$frame) -or -not [MemoTestWindow]::GetClientRect($window.MainWindowHandle,[ref]$client)) {throw 'Cannot measure owned window'}; $width=${Math.round(size.width * scale)}+($frame.Right-$frame.Left)-($client.Right-$client.Left); $height=${Math.round(size.height * scale)}+($frame.Bottom-$frame.Top)-($client.Bottom-$client.Top); if(-not [MemoTestWindow]::SetWindowPos($window.MainWindowHandle,[IntPtr]::Zero,0,0,$width,$height,6)){throw 'Cannot resize owned window'}`);
  await expect.poll(() => page.evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual(size);
}
async function openMemos() { await page.getByRole('link', { name: '备忘录', exact: true }).click(); await expect(page.getByRole('heading', { level: 1, name: '备忘录', exact: true })).toBeVisible(); }
async function geometry() {
  return page.evaluate(() => {
    const rect = (selector) => { const el = document.querySelector(selector); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }; };
    return { width: innerWidth, height: innerHeight, documentWidth: document.documentElement.scrollWidth, main: rect('main'), panel: rect('.memos-panel'), reader: rect('.memo-reader'), index: rect('.memo-index'), form: rect('.memo-form'), title: rect('.memo-form-top'), save: rect('button[type="submit"]'), sidebar: rect('.desktop-sidebar') };
  });
}
try {
  if (native) await startNative();
  else {
    app = createApp({ dbPath: join(data, 'workbench.sqlite'), uploadDir: join(data, 'uploads'), clientDist: resolve('client/dist'), today: () => '2026-12-06' });
    server = createServer(app.app); await new Promise((done, reject) => { server.once('error', reject); server.listen(4319, '127.0.0.1', done); });
    base = 'http://127.0.0.1:4319'; browser = await chromium.launch({ channel: 'chrome', headless: true });
    page = await browser.newPage({ viewport: { width: 1360, height: 860 } }); observe(); await page.goto(base);
  }
  await openMemos();
  await expect(page.getByText('还没有备忘录', { exact: true })).toBeVisible();
  const nav = await page.locator('nav[aria-label="主导航"] a').allTextContents();
  assert.deepEqual(nav.slice(-2), ['项目管理', '备忘录']); check('Sidebar memo below projects, standalone empty ledger');
  await page.getByRole('link', { name: '新建备忘录', exact: true }).first().click();
  await expect(page.getByRole('textbox', { name: /^标题/ })).toBeFocused();
  await page.getByRole('textbox', { name: /^标题/ }).fill('独立工作记录');
  await page.getByLabel('正文', { exact: false }).fill('第一行：无需项目也能记录。\n第二行：跟进事项待确认。');
  await page.getByRole('button', { name: '保存备忘录', exact: true }).click();
  await expect(page.locator('.memo-reader h2')).toHaveText('独立工作记录');
  await expect(page.locator('.memo-body')).toHaveText('第一行：无需项目也能记录。\n第二行：跟进事项待确认。');
  await expect(page.locator('.memo-reader-title')).toContainText('未关联项目');
  let all = await api('GET', '/memos'); const standaloneId = all.items[0].id;
  check('Create without project, multiline content and persisted API result');
  const project = await api('POST', '/projects', { name: '锦园改造工程 · 备忘录测试', note: '本机隔离测试数据' });
  const other = await api('POST', '/projects', { name: '仓库加固工程 · 备忘录测试' });
  await page.keyboard.press('Control+r');
  await expect(page.locator('.memo-reader h2')).toHaveText('独立工作记录');
  await page.getByRole('link', { name: '编辑', exact: true }).click();
  await page.getByRole('textbox', { name: /^标题/ }).fill('现场验收准备');
  await page.getByLabel('所属项目', { exact: false }).selectOption(String(project.id));
  const body = '周五上午 9:00 现场验收。\n请确认：\n1. 复核防水节点并留存照片。\n2. 联系监理核对整改清单。\n\n沟通记录：材料样品已送达，检测报告待补。';
  await page.getByLabel('正文', { exact: false }).fill(body);
  await page.keyboard.press('Control+r');
  await api('GET', `/memos/${standaloneId}`);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.getByLabel('所属项目', { exact: false }).locator('option')).toHaveCount(3);
  await expect(page.getByRole('textbox', { name: /^标题/ })).toHaveValue('现场验收准备');
  await expect(page.getByLabel('正文', { exact: false })).toHaveValue(body);
  await expect(page.getByLabel('所属项目', { exact: false })).toHaveValue(String(project.id));
  check('Ctrl+R refresh keeps existing memo draft and project selection');
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(page.locator('.memo-reader h2')).toHaveText('现场验收准备');
  await expect(page.locator('.memo-body')).toHaveText(body);
  await expect(page.locator('.memo-reader-title a')).toHaveText(project.name);
  assert.equal((await api('GET', `/memos/${standaloneId}`)).project_id, project.id);
  check('Edit existing memo and associate project');
  await api('POST', '/memos', { title: '独立沟通记录', content: '供应商发货计划已确认。' });
  await api('POST', '/memos', { title: '加固测量安排', content: '下周复核尺寸。', project_id: other.id });
  await openMemos(); await page.keyboard.press('Control+r');
  await expect(page.locator('.memo-items li')).toHaveCount(3);
  for (const keyword of ['验收', '检测报告', '锦园改造']) {
    await page.getByLabel('搜索备忘录', { exact: true }).fill(keyword);
    await expect(page.locator('.memo-items li')).toHaveCount(1);
    await expect(page.locator('.memo-reader h2')).toHaveText('现场验收准备');
  }
  await page.getByLabel('搜索备忘录', { exact: true }).fill('找不到的记录');
  await expect(page.getByText('没有符合条件的备忘录', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '清除筛选', exact: true }).first().click();
  await page.getByLabel('所属项目', { exact: true }).selectOption(String(other.id));
  await expect(page.locator('.memo-items li')).toHaveCount(1);
  await expect(page.locator('.memo-reader h2')).toHaveText('加固测量安排');
  await page.getByRole('button', { name: '清除筛选', exact: true }).first().click();
  await expect(page.locator('.memo-items li')).toHaveCount(3);
  check('Search by title/content/project, empty search and project filter');
  await page.keyboard.press('Control+f'); await expect(page.getByLabel('搜索备忘录', { exact: true })).toBeFocused();
  await page.keyboard.press('Control+n'); await expect(page.getByRole('heading', { level: 1, name: '新建备忘录', exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: /^标题/ }).fill('取消后不得保存');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await expect(page.getByText('有尚未保存的内容，确定放弃吗？', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '继续编辑', exact: true }).click();
  await expect(page.getByRole('textbox', { name: /^标题/ })).toHaveValue('取消后不得保存');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button', { name: '放弃修改', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: '备忘录', exact: true })).toBeVisible();
  assert.equal((await api('GET', '/memos')).total, 3);
  check('Ctrl+N/F and deliberate discard of unsaved form');
  await page.keyboard.press('Control+n');
  await expect(page.locator('.memo-form')).toBeVisible();
  await page.getByRole('textbox', { name: /^标题/ }).fill('应用内导航保护测试');
  for (const navigate of [
    () => page.getByRole('link', { name: '项目管理', exact: true }).click(),
    () => page.locator('.titlebar-brand').click(),
    () => page.keyboard.press('Alt+1'),
    () => page.evaluate(() => history.back()),
  ]) {
    await navigate();
    await expect(page.getByText('有尚未保存的内容，确定放弃吗？', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '继续编辑', exact: true }).click();
    await expect(page.getByRole('textbox', { name: /^标题/ })).toHaveValue('应用内导航保护测试');
  }
  await page.getByRole('link', { name: '项目管理', exact: true }).click();
  await page.getByRole('button', { name: '放弃修改', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: '项目管理', exact: true })).toBeVisible();
  assert.equal((await api('GET', '/memos')).total, 3);
  await openMemos();
  check('Unsaved memo guarded across sidebar/titlebar/shortcut/history; explicit discard leaves');
  await page.locator('.memo-item').filter({ hasText: '独立沟通记录' }).click();
  await page.getByRole('button', { name: '删除', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible(); await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0); assert.equal((await api('GET', '/memos')).total, 3);
  await page.getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('button', { name: '确认删除', exact: true }).click();
  await expect(page.locator('.memo-items li')).toHaveCount(2); check('Delete cancellation, Escape, and confirmed deletion');
  for (let i = 0; i < 21; i++) await api('POST', '/memos', { title: `分页验收记录 ${i + 1}`, content: `隔离测试记录 ${i + 1}` });
  await page.keyboard.press('Control+r');
  await expect(page.locator('.memo-items li')).toHaveCount(20);
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(page.locator('.memo-items li')).toHaveCount(3);
  await page.getByRole('button', { name: '上一页', exact: true }).click();
  await expect(page.locator('.memo-items li')).toHaveCount(20); check('Twenty-item pagination and page navigation');
  all = await api('GET', '/memos?page_size=100');
  for (const memo of all.items.filter((memo) => memo.title.startsWith('分页验收记录'))) await api('DELETE', `/memos/${memo.id}`);
  const longTitle = '现场沟通与整改跟进记录'.repeat(10);
  await api('POST', '/memos', { title: longTitle, content: `${'长正文用于检查换行与阅读宽度。'.repeat(100)}\n\n${'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'.repeat(30)}`, project_id: project.id });
  await page.keyboard.press('Control+r');
  await expect(page.locator('.memo-reader h2')).toHaveText(longTitle);
  for (const size of [{ width: 1000, height: 680 }, { width: 1360, height: 860 }, ...(native ? [] : [{ width: 1920, height: 1080 }])]) {
    await resize(size); const layout = await geometry();
    assert.equal(layout.documentWidth, size.width, 'Document must not overflow horizontally');
    assert(layout.panel.right <= size.width + 1 && layout.reader.right <= size.width + 1, 'Reader must fit workspace');
    assert(layout.reader.x >= layout.index.right - 1, 'List and reader must sit alongside each other');
    assert(layout.reader.scrollWidth <= layout.reader.clientWidth, 'Long content must wrap');
    evidence.layouts.push(layout); await screenshot(`memo-list-${size.width}`);
    await page.getByRole('link', { name: '编辑', exact: true }).click();
    await expect(page.locator('.memo-form')).toBeVisible();
    const form = await geometry(); assert(form.form.width > 600 && form.title.right <= size.width, 'Editor must fill and fit workspace');
    evidence.layouts.push(form); await screenshot(`memo-editor-${size.width}`);
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await expect(page.locator('.memo-reader h2')).toHaveText(longTitle);
  }
  if (native) {
    await resize({ width: 1360, height: 860 }); const normal = await geometry();
    await page.getByRole('button', { name: '最大化或还原窗口', exact: true }).click();
    await expect.poll(() => page.evaluate(() => innerWidth)).toBeGreaterThan(normal.width);
    const maximized = await geometry(); assert(maximized.reader.width > normal.reader.width); evidence.layouts.push(maximized); await screenshot('memo-native-maximized');
    await page.getByRole('button', { name: '最大化或还原窗口', exact: true }).click();
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(normal.width);
    check('Real native maximize/restore resize reader and workspace');
    await stopNative(); await startNative(); await openMemos();
    assert.equal((await api('GET', `/memos/${standaloneId}`)).content, body);
    await page.locator('.memo-item').filter({ hasText: '现场验收准备' }).click();
    await expect(page.locator('.memo-body')).toHaveText(body); check('Close and restart native app retains full memo and project');
  }
  check('Minimum/default/wide sizes, long title/content wrapping, full-width editor');
  all = await api('GET', '/memos?page_size=100');
  for (const memo of all.items.filter((memo) => memo.title === longTitle)) await api('DELETE', `/memos/${memo.id}`);
  await api('POST', '/memos', { title: '下周工作安排', content: '周一：整理本周现场照片和验收资料。\n周三：核对材料进场数量。\n周五：汇总待办事项，与项目负责人确认。\n\n这是用于本机验收的示例记录，可自由增删修改。' });
  await api('PUT', `/memos/${standaloneId}`, { title: '现场验收准备', content: body, project_id: project.id });
  await openMemos(); await page.keyboard.press('Control+r');
  await page.locator('.memo-item').filter({ hasText: '现场验收准备' }).click();
  await page.keyboard.press('Alt+6'); await expect(page.getByRole('heading', { level: 1, name: '项目管理', exact: true })).toBeVisible();
  await page.keyboard.press('Alt+7'); await expect(page.getByRole('heading', { level: 1, name: '备忘录', exact: true })).toBeVisible();
  await page.locator('.memo-item').filter({ hasText: '现场验收准备' }).click(); check('Alt+7 navigation and ready-to-review example ledger');
  for (const date of ['2026-11-02', '2026-12-02']) await api('POST', '/transactions', { project_id: project.id, date, type: 'income', amount: 10000, category: '工程款', counterparty: '界面验收' });
  await page.getByRole('link', { name: '项目账本', exact: true }).click();
  await page.getByRole('combobox', { name: '选择项目', exact: true }).selectOption(String(project.id));
  const selectedMonth = page.locator('.ledger-months tbody tr').nth(1);
  await selectedMonth.getByRole('button').click();
  await expect(selectedMonth.getByRole('button')).toHaveAttribute('aria-pressed', 'true');
  await expect(selectedMonth).toHaveCSS('background-color', 'rgb(233, 242, 249)');
  await selectedMonth.hover();
  await expect(selectedMonth).toHaveCSS('background-color', 'rgb(233, 242, 249)');
  await expect(selectedMonth.locator('td').first()).toHaveCSS('font-size', '13px');
  check('Even monthly row keeps selected background through zebra and hover; table body is 13px');
  await page.getByRole('link', { name: '数据与备份', exact: true }).click();
  await expect(page.getByRole('heading', { name: '远程备份', exact: true })).toBeVisible();
  await expect(page.getByRole('radio', { name: 'WebDAV 网盘 / NAS', exact: true })).toBeVisible();
  await page.getByRole('radio', { name: 'S3 对象存储', exact: true }).check();
  await expect(page.getByRole('textbox', { name: /Bucket/ })).toBeVisible();
  await expect(page.locator('.settings-shortcuts')).toContainText('Alt + 1 … 7');
  await expect(page.locator('.statusbar-message')).toHaveText('当前账本在本机');
  await resize({ width: 1000, height: 680 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 1000);
  await screenshot('light-settings-1000');
  check('Remote backup WebDAV/S3 forms, shortcuts and status at minimum native window size');
  if (native) {
    await page.keyboard.press('Alt+1');
    await page.getByRole('button', { name: '记支出', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.locator('input[inputmode="decimal"]')).toBeVisible();
    await page.evaluate(() => {
      const original = window.__TAURI__;
      const gate = window.__workbuddyBusyGate = { kind: 'upload', started: false, release: null, restore: () => { window.__TAURI__ = original; } };
      window.__TAURI__ = { ...original, core: { ...original.core, invoke: async (command, args, options) => {
        if (gate.kind === 'upload' && command === 'upload_attachment' || gate.kind === 'save' && command === 'api_request' && args.method === 'POST' && args.path === '/transactions') {
          gate.started = true;
          await new Promise(resolve => { gate.release = resolve; });
        }
        return original.core.invoke(command, args, options);
      } } };
    });
    try {
      await dialog.locator('input[type="file"]').setInputFiles({ name: '忙碌保护.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64') });
      await expect.poll(() => page.evaluate(() => window.__workbuddyBusyGate.started)).toBe(true);
      await expect(dialog.getByRole('button', { name: '关闭对话框', exact: true })).toBeDisabled();
      await page.keyboard.press('Escape'); await expect(dialog).toBeVisible();
      await page.evaluate(() => window.__workbuddyBusyGate.release());
      await expect(dialog.getByRole('button', { name: '预览凭证', exact: true })).toBeVisible();
      await expect(dialog.getByRole('button', { name: '关闭对话框', exact: true })).toBeEnabled();
      await dialog.locator('input[inputmode="decimal"]').fill('12.34');
      await dialog.getByLabel(/^所属项目/).selectOption(String(project.id));
      await page.evaluate(() => Object.assign(window.__workbuddyBusyGate, { kind: 'save', started: false, release: null }));
      await dialog.locator('button[type="submit"]').click();
      await expect.poll(() => page.evaluate(() => window.__workbuddyBusyGate.started)).toBe(true);
      await expect(dialog.getByRole('button', { name: '关闭对话框', exact: true })).toBeDisabled();
      await page.keyboard.press('Escape'); await expect(dialog).toBeVisible();
      await page.evaluate(() => window.__workbuddyBusyGate.release());
      await expect(dialog).toHaveCount(0);
    } finally {
      await page.evaluate(() => { window.__workbuddyBusyGate.release?.(); window.__workbuddyBusyGate.restore(); delete window.__workbuddyBusyGate; });
    }
    assert((await api('GET', '/transactions')).items.some(transaction => transaction.amount === 1234 && transaction.project_id === project.id && transaction.voucher_url));
    await screenshot('light-dashboard');
    check('Native transaction upload/save busy disables modal close and Escape; released save persists voucher');
  }
  await resize({ width: 1360, height: 860 });
  await openMemos();
  await page.locator('.memo-item').filter({ hasText: '现场验收准备' }).click();
  assert.deepEqual(evidence.pageErrors, []); assert.deepEqual(evidence.unexpectedHttpApi, []);
  evidence.reviewUrl = native ? null : `${base}/memos`; evidence.projectId = project.id; evidence.memoId = standaloneId; evidence.ok = true;
  await screenshot('ready-for-review');
} catch (error) {
  evidence.ok = false; evidence.error = { message: error.message, stack: error.stack }; process.exitCode = 1;
  await screenshot('failure').catch(() => {});
} finally {
  evidence.completedAt = new Date().toISOString(); await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
  if (!(keepOpen && evidence.ok)) {
    if (native) await stopNative().catch(() => { if (child && !exitResult) child.kill(); }); else await browser?.close().catch(() => {});
    if (server) await new Promise((done) => server.close(done)); app?.db.close();
  } else if (!native) await browser?.close();
}
console.log(JSON.stringify(evidence, null, 2));
if (keepOpen && evidence.ok) {
  console.log(JSON.stringify({ readyForReview: true, evidence: join(root, 'evidence.json'), url: evidence.reviewUrl, pid: child?.pid }));
  if (native) { await new Promise((done) => { if (exitResult) done(); else child.once('exit', done); }); await browser?.close().catch(() => {}); }
  else { const closeOwned = () => server.close(() => { app.db.close(); process.exit(); }); process.once('SIGINT', closeOwned); process.once('SIGTERM', closeOwned); }
}
