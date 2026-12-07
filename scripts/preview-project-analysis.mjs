#!/usr/bin/env node
/** One disposable ledger per run. --keep-open leaves only this run's preview available for review. */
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
const artifactParent = resolve('test-results/project-analysis');
await mkdir(artifactParent, { recursive: true });
const root = await mkdtemp(join(artifactParent, native ? 'native-' : 'browser-'));
const data = join(root, 'data'); await mkdir(data);
const executable = 'F:/EngineeringWorkbench-Rust-Build/target/debug/engineering-workbench.exe';
const evidence = { root, data, native, startedAt: new Date().toISOString(), checks: [], screenshots: [], pageErrors: [], unexpectedHttpApi: [] };
let app, server, child, browser, page, base, exitResult;
const currency = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' });
const money = (cents) => currency.format(cents / 100);
function windows(script) {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; ${script}`], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return JSON.parse(result.stdout.replace(/^\uFEFF/, '').trim() || 'null');
}
function check(name) { evidence.checks.push({ name, ok: true }); }
async function api(method, path, body = null) {
  if (native) return page.evaluate(({ method, path, body }) => window.__TAURI__.core.invoke('api_request', { method, path, body }), { method, path, body });
  const response = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== null ? { body: JSON.stringify(body) } : {}) });
  assert(response.ok, `${method} ${path}: ${response.status} ${await response.clone().text()}`);
  return response.status === 204 ? undefined : response.json();
}
async function screenshot(name) {
  const path = join(root, `${name}.png`); await page.screenshot({ path, fullPage: true }); evidence.screenshots.push(path);
}
async function top() { await page.locator('main').evaluate((element) => { element.scrollTop = 0; }); }
async function resize(size) {
  if (!native) return page.setViewportSize(size);
  const scale = await page.evaluate(() => devicePixelRatio);
  windows(`
    Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class WorkbenchLayoutWindow {
      [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
      [DllImport("user32.dll", SetLastError=true)] public static extern bool GetWindowRect(IntPtr hWnd, out Rect rect);
      [DllImport("user32.dll", SetLastError=true)] public static extern bool GetClientRect(IntPtr hWnd, out Rect rect);
      [DllImport("user32.dll", SetLastError=true)] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int width, int height, uint flags);
    }';
    $window = Get-Process -Id ${child.pid};
    $frame = New-Object WorkbenchLayoutWindow+Rect; $client = New-Object WorkbenchLayoutWindow+Rect;
    if (-not [WorkbenchLayoutWindow]::GetWindowRect($window.MainWindowHandle, [ref]$frame) -or -not [WorkbenchLayoutWindow]::GetClientRect($window.MainWindowHandle, [ref]$client)) { throw '读取隔离测试窗口尺寸失败' }
    $width = ${Math.round(size.width * scale)} + ($frame.Right - $frame.Left) - ($client.Right - $client.Left);
    $height = ${Math.round(size.height * scale)} + ($frame.Bottom - $frame.Top) - ($client.Bottom - $client.Top);
    if (-not [WorkbenchLayoutWindow]::SetWindowPos($window.MainWindowHandle, [IntPtr]::Zero, 0, 0, $width, $height, 6)) { throw '调整隔离测试窗口失败' }
  `);
  await expect.poll(() => page.evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual(size);
}
async function selectProject(id) {
  await page.getByRole('link', { name: '项目账本', exact: true }).click();
  await page.getByRole('combobox', { name: '选择项目', exact: true }).selectOption(String(id));
}
async function assertOverview(income, expense) {
  const overview = page.getByLabel('项目全周期汇总', { exact: true });
  await expect(overview).toContainText(money(income));
  await expect(overview).toContainText(money(expense));
  await expect(overview).toContainText(money(income - expense));
}
try {
  if (native) {
    const existing = windows(`$items=@(Get-CimInstance Win32_Process -Filter "Name='engineering-workbench.exe'" | Select-Object ProcessId,ExecutablePath); ConvertTo-Json -InputObject $items -Compress`);
    assert.deepEqual(existing, [], 'Close an existing app before this test; this script never stops or attaches to one.');
    const socket = createServer(); await new Promise((done) => socket.listen(0, '127.0.0.1', done));
    const port = socket.address().port; await new Promise((done) => socket.close(done));
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^(WORKBENCH_DATA_DIR|WORKBENCH_LEGACY_DATA|WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS|WEBVIEW2_USER_DATA_FOLDER|WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER|WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER)$/i.test(key)) delete env[key];
    Object.assign(env, { WORKBENCH_DATA_DIR: data, WORKBENCH_TEST_CDP_PORT: String(port), WORKBENCH_TODAY: '2026-12-06', WORKBENCH_DISABLE_LEGACY_MIGRATION: '1', WEBVIEW2_USER_DATA_FOLDER: join(root, 'webview-cache'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}` });
    const fd = openSync(join(root, 'process.log'), 'a');
    try { child = spawn(executable, [], { cwd: dirname(executable), env, stdio: ['ignore', fd, fd], windowsHide: false }); } finally { closeSync(fd); }
    child.on('exit', (code, signal) => { exitResult = { code, signal }; });
    child.on('error', (error) => { exitResult = { error: error.message }; });
    base = `http://127.0.0.1:${port}`;
    evidence.pid = child.pid; evidence.cdp = base;
    await expect.poll(async () => { if (exitResult) throw new Error(JSON.stringify(exitResult)); try { return (await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(1000) })).ok; } catch { return false; } }, { timeout: 45000, intervals: [100, 250, 500] }).toBe(true);
    const owner = windows(`$all=@(Get-CimInstance Win32_Process); $ids=@(${child.pid}); do { $new=@($all | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | Select-Object -ExpandProperty ProcessId); $ids += $new } while ($new.Count -gt 0); $listeners=@(Get-NetTCPConnection -State Listen -LocalPort ${port} | Select-Object -ExpandProperty OwningProcess); @{ids=$ids;listeners=$listeners} | ConvertTo-Json -Compress`);
    assert(owner.listeners.length && owner.listeners.every((pid) => owner.ids.includes(pid)), 'CDP must belong to this new process tree');
    evidence.cdpOwner = owner;
    browser = await chromium.connectOverCDP(base);
    await expect.poll(() => { page = browser.contexts().flatMap((context) => context.pages()).find((candidate) => /^(http:\/\/tauri\.localhost|tauri:\/\/localhost)/.test(candidate.url())); return Boolean(page); }, { timeout: 15000 }).toBe(true);
    await page.waitForFunction(() => Boolean(window.desktop?.isDesktop && window.__TAURI__?.core?.invoke));
    const info = await page.evaluate(() => window.desktop.getInfo());
    assert.equal((await realpath(info.dataDirectory)).toLowerCase(), (await realpath(data)).toLowerCase());
    evidence.desktopInfo = info;
    page.on('request', (request) => { if (/^\/api(?:\/|$)/.test(new URL(request.url()).pathname)) evidence.unexpectedHttpApi.push(request.url()); });
  } else {
    app = createApp({ dbPath: join(data, 'workbench.sqlite'), uploadDir: join(data, 'uploads'), clientDist: resolve('client/dist'), today: () => '2026-12-06' });
    server = createServer(app.app);
    await new Promise((done, reject) => { server.once('error', reject); server.listen(4318, '127.0.0.1', done); });
    base = 'http://127.0.0.1:4318';
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    page = await browser.newPage({ viewport: { width: 1360, height: 860 } });
    await page.goto(base);
  }
  page.setDefaultTimeout(15000);
  if (native) {
    const geometry = () => page.evaluate(() => {
      const main = document.querySelector('main').getBoundingClientRect();
      return { width: innerWidth, height: innerHeight, outerWidth, outerHeight, mainWidth: main.width, mainHeight: main.height, screenWidth: screen.availWidth, screenHeight: screen.availHeight };
    });
    const normal = await geometry();
    await page.getByRole('button', { name: '最大化或还原窗口', exact: true }).click();
    await expect.poll(async () => (await geometry()).width).toBeGreaterThan(normal.width);
    const maximized = await geometry();
    assert(maximized.mainWidth > normal.mainWidth, 'The workspace must resize with the native window');
    assert(Math.abs(maximized.width - maximized.screenWidth) <= 20, 'Maximize must use the monitor working area');
    await screenshot('actual-native-maximized');
    await page.getByRole('button', { name: '最大化或还原窗口', exact: true }).click();
    await expect.poll(async () => (await geometry()).width).toBe(normal.width);
    evidence.windowResize = { normal, maximized, restored: await geometry() };
    console.log(JSON.stringify({ windowResize: evidence.windowResize }));
    check('Actual native maximize and restore resize the WebView and workspace');
  }
  page.on('pageerror', (error) => evidence.pageErrors.push(error.message));
  const project = await api('POST', '/projects', { name: '锦园改造工程 · 项目分析测试账套', location: '本机隔离环境', note: '仅供本机验收，全部为测试数据。' });
  const empty = await api('POST', '/projects', { name: '空项目 · 切换与零金额检查' });
  const createContract = (number, type, status, amount) => api('POST', '/contracts', { number, name: `${number} · ${type === 'construction' ? '施工总包合同' : type === 'procurement' ? '材料采购合同' : '设备租赁合同'}`, project_id: project.id, type, status, amount, counterparty: '本机验收往来单位', sign_date: '2026-10-01', start_date: '2026-10-01', end_date: '2027-06-30' });
  const construction = await createContract('HT-001', 'construction', 'active', 200000000);
  const procurement = await createContract('HT-002', 'procurement', 'completed', 90000000);
  const lease = await createContract('HT-003', 'lease', 'terminated', 20000000);
  const receivable = await api('POST', `/contracts/${construction.id}/payments`, { name: '第一期进度款', direction: 'receivable', amount: 80000000, planned_date: '2026-11-15' });
  await api('POST', `/contracts/${construction.id}/payments`, { name: '第二期进度款', direction: 'receivable', amount: 60000000, planned_date: '2026-12-06' });
  const payable = await api('POST', `/contracts/${procurement.id}/payments`, { name: '材料到货款', direction: 'payable', amount: 20000000, planned_date: '2026-11-20' });
  await api('POST', `/contracts/${procurement.id}/payments`, { name: '材料尾款', direction: 'payable', amount: 10000000, planned_date: '2026-12-06' });
  const tx = (body) => api('POST', '/transactions', { project_id: project.id, date: '2026-12-02', counterparty: '验收单位', ...body });
  await tx({ type: 'income', amount: 50000000, category: '工程款', contract_id: construction.id, payment_id: receivable.id });
  await tx({ type: 'income', amount: 1000000, category: '工程款', contract_id: construction.id, note: '合同流水未分配节点' });
  await tx({ type: 'expense', amount: 5000000, category: '材料款', date: '2026-11-21', contract_id: procurement.id, payment_id: payable.id });
  await tx({ type: 'expense', amount: 800000, category: '其他', contract_id: lease.id, note: '无计划节点的租赁支出' });
  for (let index = 0; index < 22; index++) await tx({ type: 'expense', amount: 10000 + index, category: index < 11 ? '材料款' : '人工费', date: index < 11 ? '2026-11-10' : '2026-12-02', note: `分页验收流水 ${index + 1}` });
  await tx({ type: 'expense', amount: 12345, category: '办公费', date: '2026-10-08' });
  const analysis = await api('GET', `/projects/${project.id}/analysis`);
  assert.deepEqual(analysis.summary, { income: 51000000, expense: 6032576, balance: 44967424 });
  assert.equal(analysis.transaction_count, 27);
  assert.deepEqual(analysis.pending, { receivable: 90000000, payable: 25000000, overdue_receivable: 30000000, overdue_payable: 15000000, receivable_count: 2, payable_count: 2, unscheduled_contracts: 1, unallocated_transactions: 2 });
  assert.deepEqual(analysis.monthly.map((item) => item.month), ['2026-12', '2026-11', '2026-10']);
  evidence.initialAnalysis = analysis;
  check('27 actual transactions, all statuses, overdue date boundary and separate node/unallocated accounting');
  await selectProject(project.id);
  await assertOverview(51000000, 6032576);
  const details = page.getByRole('region', { name: '项目流水明细', exact: true });
  await expect(details.locator('tbody tr')).toHaveCount(20);
  await expect(details.getByRole('button', { name: '删除', exact: true })).toHaveCount(0);
  await expect(details.getByRole('button', { name: '修改', exact: true })).toHaveCount(0);
  await expect(page.getByLabel('合同节点待收待付')).toContainText(money(90000000));
  await expect(page.getByRole('note')).toContainText('1 份合同尚未登记节点');
  await expect(page.getByRole('note')).toContainText('2 笔合同流水未关联节点');
  await page.getByRole('combobox', { name: '选择项目', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: '管理项目', exact: true })).toBeFocused();
  await page.keyboard.press('Control+f');
  await expect(page.getByRole('combobox', { name: '选择项目', exact: true })).toBeFocused();
  await page.keyboard.press('Control+n');
  await expect(page.getByRole('heading', { name: '登记支出', exact: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: '所属项目', exact: true })).toHaveValue(String(project.id));
  await page.getByRole('link', { name: '返回项目账本', exact: true }).click();
  await expect(details.locator('tbody tr')).toHaveCount(20);
  await top(); await screenshot('overview-desktop');
  await details.getByRole('button', { name: '下一页' }).click();
  await expect(details.locator('tbody tr')).toHaveCount(7);
  await assertOverview(51000000, 6032576);
  await details.getByRole('combobox', { name: '收支类别', exact: true }).selectOption('材料款');
  await details.getByLabel('记账月份', { exact: true }).fill('2026-11');
  await expect(details.locator('tbody tr')).toHaveCount(12);
  await expect(details.getByLabel('当前筛选汇总')).toContainText(money(5110055));
  await assertOverview(51000000, 6032576);
  await screenshot('filtered-details');
  check('Read-only detail table, full lifetime totals independent of pagination/category/month, keyboard order');
  await details.getByRole('button', { name: '清除筛选', exact: true }).click();
  await page.getByRole('button', { name: '查看2026-12流水', exact: true }).click();
  await expect(details.getByLabel('记账月份', { exact: true })).toHaveValue('2026-12');
  await expect(details.locator('tbody tr')).toHaveCount(14);
  await details.getByRole('combobox', { name: '收支类别', exact: true }).selectOption('材料款');
  await expect(details.getByText('没有符合筛选条件的流水', { exact: true })).toBeVisible();
  await details.getByRole('button', { name: '清除明细筛选', exact: true }).click();
  await expect(details.locator('tbody tr')).toHaveCount(20);
  await selectProject(empty.id);
  await assertOverview(0, 0);
  await expect(page.getByText('还没有月度收支', { exact: true })).toBeVisible();
  await expect(page.getByText('此项目尚未关联合同', { exact: true })).toBeVisible();
  await selectProject(project.id);
  await assertOverview(51000000, 6032576);
  check('Monthly drilldown, filtered empty state and project switching reset detail filters without stale totals');
  for (const size of [{ width: 1360, height: 860 }, { width: 1200, height: 720 }, { width: 1000, height: 680 }]) {
    await resize(size); await top();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'No page-level horizontal overflow');
    assert(await page.locator('main').evaluate((element) => element.scrollWidth <= element.clientWidth), 'No workspace horizontal overflow');
    await expect(page.getByRole('combobox', { name: '选择项目', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: '为此项目记账', exact: true }).first()).toBeVisible();
    await screenshot(`viewport-${size.width}x${size.height}`);
  }
  check('1360x860 / 1200x720 / 1000x680 navigation, report reachability and no workspace overflow');
  await resize({ width: 1360, height: 860 }); await top();
  await page.getByRole('link', { name: '为此项目记账', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: '登记支出', exact: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: '所属项目', exact: true })).toHaveValue(String(project.id));
  await expect(page.getByRole('link', { name: '返回项目账本', exact: true })).toBeVisible();
  await page.locator('form input[inputmode="decimal"]').fill('19.99');
  await page.locator('form button[type="submit"]').click();
  await expect(page.getByRole('heading', { name: '项目账本', exact: true })).toBeVisible();
  await assertOverview(51000000, 6032576 + 1999);
  await details.getByRole('link', { name: '前往财务', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: '修改流水', exact: true })).toBeVisible();
  await expect(page.locator('form input[inputmode="decimal"]')).toHaveValue('19.99');
  await page.locator('form input[inputmode="decimal"]').fill('29.99');
  await page.locator('form button[type="submit"]').click();
  await expect(page.getByRole('heading', { name: '财务记账', exact: true })).toBeVisible();
  assert.equal((await api('GET', `/projects/${project.id}/analysis`)).summary.expense, 6032576 + 2999);
  await expect(page.getByRole('button', { name: '删除', exact: true }).first()).toBeVisible();
  await selectProject(project.id); await assertOverview(51000000, 6032576 + 2999); await top();
  check('Unified financial entry preserves project, saves back to analysis; edits recompute project totals');
  if (native) {
    const geometry = () => page.evaluate(() => {
      const rect = (selector) => document.querySelector(selector)?.getBoundingClientRect().toJSON() ?? null;
      return { width: innerWidth, height: innerHeight, outerWidth, outerHeight, availableWidth: screen.availWidth, main: rect('main'), breakdown: rect('.ledger-breakdown'), contracts: rect('.ledger-contract-section'), form: rect('.form-page'), entry: rect('.transaction-entry-fields'), support: rect('.transaction-support-fields') };
    });
    const normal = await geometry();
    await page.getByRole('button', { name: '最大化或还原窗口', exact: true }).click();
    await expect.poll(async () => (await geometry()).width).toBeGreaterThan(normal.width);
    const maximized = await geometry();
    assert.equal(maximized.width, maximized.availableWidth, 'The retained native preview must use its real viewport');
    assert(maximized.contracts.x > maximized.breakdown.x, 'Wide report sections must sit alongside each other');
    assert(Math.abs(maximized.contracts.y - maximized.breakdown.y) < 1, 'Wide report sections must share the same row');
    await screenshot('native-wide-project-analysis');
    await page.getByRole('link', { name: '为此项目记账', exact: true }).first().click();
    await expect(page.locator('.transaction-support-fields')).toBeVisible();
    await top();
    const entry = await geometry();
    assert(entry.form.width > 960, 'The entry form must fill the expanded workspace');
    assert(entry.support.x > entry.entry.x, 'Notes and vouchers must sit next to entry fields');
    await screenshot('native-wide-transaction-entry');
    await page.getByRole('link', { name: '返回项目账本', exact: true }).click();
    await expect(page.locator('.ledger-contract-section')).toBeVisible();
    await page.getByRole('button', { name: '最大化或还原窗口', exact: true }).click();
    await expect.poll(async () => (await geometry()).width).toBe(normal.width);
    const restored = await geometry();
    assert(restored.contracts.y >= restored.breakdown.bottom, 'Restored report sections must stack vertically');
    await screenshot('native-restored-project-analysis');
    await page.getByRole('button', { name: '最大化或还原窗口', exact: true }).click();
    await expect.poll(async () => (await geometry()).width).toBe(maximized.width);
    evidence.responsiveLayout = { normal, maximized, entry, restored };
    check('Real native window sizes, wide project and entry layouts, and restore without fixed viewport emulation');
  }
  assert.deepEqual(evidence.pageErrors, []);
  if (native) assert.deepEqual(evidence.unexpectedHttpApi, [], 'Native APIs must use Rust IPC');
  check(native ? 'Native Tauri data isolation and Rust IPC without HTTP API fallback' : 'Isolated Node app without browser runtime errors');
  evidence.ok = true; evidence.reviewUrl = native ? null : `${base}/ledger?project_id=${project.id}`;
  evidence.projectId = project.id; evidence.emptyProjectId = empty.id;
  await screenshot('ready-for-review');
} catch (error) {
  evidence.ok = false; evidence.error = { message: error.message, stack: error.stack };
  await screenshot('failure').catch(() => {}); process.exitCode = 1;
} finally {
  evidence.completedAt = new Date().toISOString();
  await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
  if (!(keepOpen && evidence.ok)) {
    if (native && child && !exitResult) { await page?.evaluate(() => window.__TAURI__.core.invoke('window_close')).catch(() => {}); if (!exitResult) child.kill(); }
    await browser?.close().catch(() => {});
    if (server) await new Promise((done) => server.close(done));
    app?.db.close();
  } else if (!native) await browser?.close();
}
console.log(JSON.stringify(evidence, null, 2));
if (keepOpen && evidence.ok) {
  console.log(JSON.stringify({ readyForReview: true, evidence: join(root, 'evidence.json'), url: evidence.reviewUrl, pid: child?.pid }));
  if (native) {
    await new Promise((done) => { if (exitResult) done(); else child.once('exit', done); });
    await browser?.close().catch(() => {});
  } else {
    const closeOwned = () => { server.close(() => { app.db.close(); process.exit(); }); };
    process.once('SIGINT', closeOwned); process.once('SIGTERM', closeOwned);
  }
}
