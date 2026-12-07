import { test, expect, _electron, request as createRequest, type ElectronApplication, type Page, type APIRequestContext } from '@playwright/test';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';

let executable = resolve(process.env.DESKTOP_EXECUTABLE ?? 'release/win-unpacked/工程工作台.exe');
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jhWQAAAAASUVORK5CYII=', 'base64');
let tempRoot: string;
let dataDirectory: string;
let app: ElectronApplication;
let page: Page;
let api: APIRequestContext;
let baseUrl: string;
let backupPath: string;
let projectId: number;
let supplierId: number;
let contractId: number;
let paymentId: number;
let voucherUrl: string;
const pageErrors: string[] = [];

function day(offset: number) {
  const date = new Date(`${today}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}
async function launch(directory: string, legacySource?: string) {
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && !['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS'].includes(entry[0].toUpperCase())));
  env.WORKBENCH_DATA_DIR = directory;
  env.WORKBENCH_DISABLE_LEGACY_MIGRATION = legacySource ? '0' : '1';
  if (legacySource) env.WORKBENCH_LEGACY_DATA = legacySource;
  else delete env.WORKBENCH_LEGACY_DATA;
  app = await _electron.launch({ executablePath: executable, env, timeout: 45_000 });
  page = await app.firstWindow();
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//);
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  baseUrl = new URL(page.url()).origin;
  api = await createRequest.newContext({ baseURL: baseUrl });
}
async function closeApp() {
  if (api) await api.dispose();
  if (app) await app.close();
}
async function get(path: string) {
  const response = await api.get(`/api${path}`);
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}
async function post(path: string, data: unknown) {
  const response = await api.post(`/api${path}`, { data });
  expect(response.status(), await response.text()).toBe(201);
  return response.json();
}
async function navigate(path: string) {
  await page.goto(`${baseUrl}${path}`);
}
async function size(width: number, height: number) {
  await app.evaluate(({ BrowserWindow }, bounds) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (window.isMaximized()) window.unmaximize();
    window.setContentSize(bounds.width, bounds.height);
  }, { width, height });
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width);
}

test.describe.configure({ mode: 'serial' });
test.beforeAll(async () => {
  if (!existsSync(executable)) throw new Error('桌面程序尚未打包，请先运行 pnpm desktop:pack。');
  tempRoot = mkdtempSync(join(tmpdir(), 'engineering-desktop-e2e-'));
  if (!process.env.DESKTOP_EXECUTABLE && /[^\x00-\x7F]/.test(dirname(executable))) {
    const stagedApplication = join(tempRoot, 'application');
    if (/[^\x00-\x7F]/.test(stagedApplication)) throw new Error('桌面验收临时目录必须为英文路径，请设置 TEMP/TMP 或 DESKTOP_EXECUTABLE。');
    cpSync(dirname(executable), stagedApplication, { recursive: true });
    executable = join(stagedApplication, basename(executable));
  }
  dataDirectory = join(tempRoot, 'data');
  await launch(dataDirectory);
  projectId = (await post('/projects', { name: '桌面验收项目（隔离数据）' })).id;
  supplierId = (await post('/suppliers', { name: '桌面验收钢材商（虚构）', category: '钢筋,五金', contact: '验收联系人', phone: '13800000000' })).id;
  contractId = (await post('/contracts', { project_id: projectId, supplier_id: supplierId, type: 'procurement', number: 'DESKTOP-CG-001', name: '桌面验收采购合同', counterparty: '桌面验收钢材商（虚构）', amount: 100000, sign_date: day(-10), start_date: day(-10), end_date: day(20) })).id;
  paymentId = (await post(`/contracts/${contractId}/payments`, { name: '首批材料款', direction: 'payable', amount: 60000, planned_date: day(3) })).id;
  await post(`/contracts/${contractId}/payments`, { name: '尾款', direction: 'payable', amount: 40000, planned_date: day(15) });
  await post('/transactions', { project_id: projectId, contract_id: contractId, payment_id: paymentId, type: 'expense', category: '材料款', amount: 25000, date: today, counterparty: '桌面验收钢材商（虚构）', note: '桌面持久化验收' });
  await page.reload();
  mkdirSync(resolve('test-results/desktop'), { recursive: true });
});
test.afterAll(async () => {
  await closeApp();
  if (tempRoot?.startsWith(join(tmpdir(), 'engineering-desktop-e2e-'))) rmSync(tempRoot, { recursive: true, force: true });
});

test('打包程序独立运行，安全桥接和桌面工作区完整', async () => {
  const settings = await app.evaluate(({ app: electronApp, BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    const preferences = window.webContents.getLastWebPreferences();
    return { packaged: electronApp.isPackaged, visible: window.isVisible(), windows: BrowserWindow.getAllWindows().length, contextIsolation: preferences.contextIsolation, nodeIntegration: preferences.nodeIntegration, sandbox: preferences.sandbox, resizable: window.isResizable(), minimizable: window.isMinimizable(), maximizable: window.isMaximizable() };
  });
  expect(settings).toMatchObject({ packaged: true, visible: true, windows: 1, contextIsolation: true, nodeIntegration: false, sandbox: true, resizable: true, minimizable: true, maximizable: true });
  const info = await page.evaluate(async () => {
    const bridge = (window as any).desktop;
    return { ...(await bridge.getInfo()), isDesktop: bridge.isDesktop, nodeVisible: typeof (window as any).require };
  });
  expect(info).toMatchObject({ isDesktop: true, dataDirectory, platform: 'win32', nodeVisible: 'undefined' });
  expect(info.version).toMatch(/^\d+\.\d+\.\d+/);
  await size(1360, 860);
  await expect(page.getByRole('heading', { name: '快捷记账', exact: true })).toBeVisible();
  await expect(page.getByRole('navigation', { name: '主导航' }).getByRole('link')).toHaveCount(6);
  const layout = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, viewport: innerWidth, titleHeight: document.querySelector('.desktop-titlebar')?.getBoundingClientRect().height, sidebar: document.querySelector('.desktop-sidebar')?.getBoundingClientRect().width }));
  expect(layout.width).toBeLessThanOrEqual(layout.viewport);
  expect(layout.titleHeight).toBe(36);
  expect(layout.sidebar).toBeGreaterThanOrEqual(150);
  expect(layout.sidebar).toBeLessThanOrEqual(220);
  await page.screenshot({ path: 'test-results/desktop/01-home.png' });
});

test('模块快捷键、新建、帮助与最小桌面窗口可操作', async () => {
  // CDP page.keyboard bypasses Electron's before-input-event; use the native
  // webContents input route so this exercises the main-process shortcuts.
  const shortcut = async (keyCode: string, modifiers: string[] = []) => {
    await app.evaluate(({ BrowserWindow }, input) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.focus();
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: input.keyCode, modifiers: input.modifiers as any });
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: input.keyCode, modifiers: input.modifiers as any });
    }, { keyCode, modifiers });
  };
  await shortcut('2', ['alt']);
  await expect(page).toHaveURL(/\/transactions$/);
  await shortcut('N', ['control']);
  await expect(page).toHaveURL(/\/transactions\/new/);
  await shortcut('4', ['alt']);
  await expect(page).toHaveURL(/\/contracts$/);
  await expect(page.getByRole('searchbox', { name: '合同搜索' })).toBeVisible();
  await shortcut('F', ['control']);
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('INPUT');
  await shortcut('F1');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await size(1000, 680);
  await navigate('/');
  await expect(page.getByRole('button', { name: '记支出', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await page.getByRole('button', { name: '记支出', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  const dialog = await page.getByRole('dialog').boundingBox();
  expect(dialog!.x).toBeGreaterThanOrEqual(0);
  expect(dialog!.y).toBeGreaterThanOrEqual(0);
  expect(dialog!.x + dialog!.width).toBeLessThanOrEqual(1000);
  expect(dialog!.y + dialog!.height).toBeLessThanOrEqual(680);
  await page.screenshot({ path: 'test-results/desktop/02-minimum-window.png' });
  await page.keyboard.press('Escape');
  await size(1360, 860);
});

test('桌面提醒预填、凭证上传、付款修改删除同步重算余额', async () => {
  await navigate('/');
  await page.locator(`a[href*="payment_id=${paymentId}"]`).first().click();
  await expect(page.locator('input[inputmode="decimal"]')).toHaveValue('350.00');
  await expect(page.getByLabel(/^关联合同/)).toHaveValue(String(contractId));
  const uploaded = page.waitForResponse((response) => response.url().endsWith('/api/uploads') && response.request().method() === 'POST');
  await page.locator('input[type="file"]').setInputFiles({ name: '桌面验收凭证.png', mimeType: 'image/png', buffer: png });
  const uploadResponse = await uploaded;
  expect(uploadResponse.status()).toBe(201);
  voucherUrl = (await uploadResponse.json()).url;
  const savedResponse = page.waitForResponse((response) => response.url().endsWith('/api/transactions') && response.request().method() === 'POST');
  await page.locator('form button[type="submit"]').click();
  const saved = await savedResponse;
  expect(saved.status(), await saved.text()).toBe(201);
  const transaction = await saved.json();
  await expect(page).toHaveURL(new RegExp(`/contracts/${contractId}$`));
  let contract = await get(`/contracts/${contractId}`);
  expect(contract.payments.find((value: any) => value.id === paymentId)).toMatchObject({ status: 'paid', remaining_amount: 0, actual_date: today });
  expect((await get(`/suppliers/${supplierId}`)).summary).toMatchObject({ paid_total: 60000, payable_balance: 40000 });
  await page.screenshot({ path: 'test-results/desktop/03-contract.png' });
  await navigate(`/transactions/${transaction.id}/edit`);
  await page.locator('input[inputmode="decimal"]').fill('300.00');
  const edited = page.waitForResponse((response) => response.url().endsWith(`/api/transactions/${transaction.id}`) && response.request().method() === 'PUT');
  await page.locator('form button[type="submit"]').click();
  expect((await edited).status()).toBe(200);
  contract = await get(`/contracts/${contractId}`);
  expect(contract.payments.find((value: any) => value.id === paymentId)).toMatchObject({ status: 'pending', remaining_amount: 5000, actual_date: null });
  expect((await get(`/suppliers/${supplierId}`)).summary.payable_balance).toBe(45000);
  await navigate(`/transactions/${transaction.id}/edit`);
  await page.getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '确认删除' }).click();
  await expect(page).toHaveURL(/\/transactions$/);
  expect((await get(`/suppliers/${supplierId}`)).summary.payable_balance).toBe(75000);
});

test('原生备份包含SQLite与附件，非法附件路径被拒绝', async () => {
  const backupRoot = join(tempRoot, 'backups');
  mkdirSync(backupRoot);
  await app.evaluate(({ dialog }, directory) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] });
  }, backupRoot);
  await navigate('/settings');
  await page.getByRole('button', { name: '立即本地备份', exact: true }).click();
  const success = page.getByRole('status').filter({ hasText: '备份已保存：' });
  await expect(success).toBeVisible();
  backupPath = (await success.innerText()).replace(/^备份已保存：/, '');
  expect(backupPath.startsWith(backupRoot)).toBeTruthy();
  expect(existsSync(join(backupPath, 'workbench.sqlite'))).toBeTruthy();
  const db = new Database(join(backupPath, 'workbench.sqlite'), { readonly: true });
  expect((db.prepare('SELECT COUNT(*) AS count FROM projects').get() as { count: number }).count).toBe(1);
  expect((db.prepare('SELECT note FROM transactions').get() as { note: string }).note).toBe('桌面持久化验收');
  expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
  db.close();
  expect(readdirSync(join(backupPath, 'uploads'))).toContain(voucherUrl.slice('/uploads/'.length));
  const rejected = await page.evaluate(async () => {
    const failures: boolean[] = [];
    for (const path of ['../../workbench.sqlite', 'https://example.com/file.pdf', '/uploads/../workbench.sqlite', 'file:///C:/Windows/notepad.exe']) {
      try { await (window as any).desktop.openAttachment(path); failures.push(false); }
      catch { failures.push(true); }
    }
    return failures;
  });
  expect(rejected).toEqual([true, true, true, true]);
  await app.evaluate(({ shell, dialog }) => {
    (globalThis as any).__openedPaths = [];
    shell.openPath = async (path: string) => { (globalThis as any).__openedPaths.push(path); return ''; };
    dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
  });
  await page.evaluate(async (url) => (window as any).desktop.openAttachment(url), voucherUrl);
  await page.getByRole('button', { name: '打开数据目录', exact: true }).click();
  await expect.poll(() => app.evaluate(() => (globalThis as any).__openedPaths)).toEqual([join(dataDirectory, 'uploads', voucherUrl.slice('/uploads/'.length)), dataDirectory]);
  await page.getByRole('button', { name: '立即本地备份', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '已取消备份。' })).toBeVisible();
  expect(readdirSync(backupRoot)).toHaveLength(1);
  await expect(page.locator('#main-content').getByText(dataDirectory, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '立即本地备份', exact: true })).toBeEnabled();
  await page.screenshot({ path: 'test-results/desktop/04-data-backup.png' });
});

test('关闭停止内部服务，重新启动后账本和附件仍然存在', async () => {
  const oldBaseUrl = baseUrl;
  await closeApp();
  app = undefined as unknown as ElectronApplication;
  api = undefined as unknown as APIRequestContext;
  await expect.poll(async () => {
    try { await fetch(`${oldBaseUrl}/api/health`, { signal: AbortSignal.timeout(1500) }); return false; }
    catch { return true; }
  }).toBe(true);
  await launch(dataDirectory);
  expect((await get('/projects')).items).toHaveLength(1);
  const transactions = await get('/transactions');
  expect(transactions.items).toHaveLength(1);
  expect(transactions.items[0]).toMatchObject({ amount: 25000, note: '桌面持久化验收' });
  expect((await get(`/suppliers/${supplierId}`)).summary.payable_balance).toBe(75000);
  expect((await api.get(voucherUrl)).status()).toBe(200);
  await navigate('/transactions');
  await expect(page.getByLabel('当前筛选汇总')).toContainText('250.00');
  await page.screenshot({ path: 'test-results/desktop/05-ledger.png' });
});

test('首次启动迁移旧账本，已有新数据的目标目录不被覆盖', async () => {
  await closeApp();
  app = undefined as unknown as ElectronApplication;
  api = undefined as unknown as APIRequestContext;
  const migratedDirectory = join(tempRoot, 'migrated-data');
  mkdirSync(migratedDirectory);
  await launch(migratedDirectory, backupPath);
  expect((await get('/projects')).items).toHaveLength(1);
  expect((await get('/transactions')).items[0].note).toBe('桌面持久化验收');
  expect((await api.get(voucherUrl)).status()).toBe(200);
  await post('/projects', { name: '迁移后新增项目' });
  await closeApp();
  app = undefined as unknown as ElectronApplication;
  api = undefined as unknown as APIRequestContext;
  await launch(migratedDirectory, backupPath);
  expect((await get('/projects')).items).toHaveLength(2);
  expect(pageErrors).toEqual([]);
});

test('原生桌面可录入材料报价、查看历史并在最小窗口查询，重启后价格仍保存', async () => {
  const quotationProject = await post('/projects', { name: '报价独立原生验收项目' });
  const quotationSupplier = await post('/suppliers', { name: '报价独立原生验收材料商', contact: '报价联系人' });
  const quotationContract = await post('/contracts', { project_id: quotationProject.id, supplier_id: quotationSupplier.id, type: 'procurement', number: 'DESKTOP-PRICE-001', name: '报价独立验收采购合同', counterparty: quotationSupplier.name, amount: 100000, sign_date: day(-10), start_date: day(-10), end_date: day(20) });
  await post('/transactions', { project_id: quotationProject.id, contract_id: quotationContract.id, type: 'expense', category: '材料款', amount: 25000, date: today });
  const before = (await get(`/suppliers/${quotationSupplier.id}`)).summary;
  await navigate(`/suppliers/prices?supplier_id=${quotationSupplier.id}`);
  await expect(page.getByRole('heading', { name: '材料价格目录' })).toBeVisible();
  await page.getByRole('button', { name: '新建报价' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('材料商')).toHaveValue(String(quotationSupplier.id));
  await dialog.getByLabel('材料名称').fill('原生验收螺纹钢');
  await dialog.getByLabel('规格型号').fill('HRB400 Φ20');
  await dialog.getByLabel('计价单位').fill('吨');
  await dialog.getByLabel('单价（元）').fill('3850.50');
  await dialog.getByLabel('税价口径').selectOption('included');
  await dialog.getByRole('button', { name: '保存报价' }).click();
  await expect(dialog).toBeHidden();
  const quoteRow = page.getByRole('row').filter({ hasText: '原生验收螺纹钢' });
  await expect(quoteRow).toContainText('3,850.50');
  await quoteRow.getByRole('button', { name: '历史' }).click();
  await expect(page.getByRole('dialog')).toContainText('历史报价');
  await expect(page.getByRole('dialog')).toContainText('3,850.50');
  await page.getByRole('button', { name: '关闭对话框' }).click();
  await size(1000, 680);
  await page.getByRole('button', { name: '高级筛选' }).click();
  await expect(page.getByRole('combobox', { name: '税价口径', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('searchbox', { name: '全字段搜索' }).fill('HRB400');
  await expect(quoteRow).toHaveCount(1);
  await page.screenshot({ path: 'test-results/desktop/06-material-prices-minimum.png' });
  expect((await get(`/suppliers/${quotationSupplier.id}`)).summary).toEqual(before);
  const currentDataDirectory = await page.evaluate(async () => (await (window as any).desktop.getInfo()).dataDirectory);
  await closeApp();
  app = undefined as unknown as ElectronApplication;
  api = undefined as unknown as APIRequestContext;
  await launch(currentDataDirectory);
  await navigate('/suppliers/prices');
  await expect(page.getByRole('row').filter({ hasText: '原生验收螺纹钢' })).toContainText('3,850.50');
  expect((await get(`/suppliers/${quotationSupplier.id}`)).summary).toEqual(before);
  expect(pageErrors).toEqual([]);
});
