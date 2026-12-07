import { test, expect, type APIRequestContext } from '@playwright/test';

let projectId: number;
let supplierId: number;
let contractId: number;
let paymentId: number;
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
function day(offset: number): string {
  const value = new Date(`${today}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + offset);
  return value.toISOString().slice(0, 10);
}
async function post(request: APIRequestContext, path: string, data: unknown) {
  const response = await request.post(`/api${path}`, { data });
  expect(response.status(), await response.text()).toBe(201);
  return response.json();
}
async function get(request: APIRequestContext, path: string) {
  const response = await request.get(`/api${path}`);
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}

test.describe.configure({ mode: 'serial' });
test.beforeAll(async ({ request }) => {
  projectId = (await post(request, '/projects', { name: '浏览器验收项目（隔离数据）' })).id;
  supplierId = (await post(request, '/suppliers', { name: '验收钢材商（虚构）', category: '钢筋,五金', contact: '验收联系人', phone: '13800000000' })).id;
  const base = { project_id: projectId, counterparty: '验收往来单位', amount: 100000, sign_date: day(-10), start_date: day(-10), end_date: day(20) };
  contractId = (await post(request, '/contracts', { ...base, number: 'E2E-CG-001', name: '钢材采购验收合同', type: 'procurement', supplier_id: supplierId })).id;
  paymentId = (await post(request, `/contracts/${contractId}/payments`, { name: '首批材料款', direction: 'payable', amount: 60000, planned_date: day(3) })).id;
  await post(request, `/contracts/${contractId}/payments`, { name: '尾款', direction: 'payable', amount: 40000, planned_date: day(15) });
  await post(request, '/transactions', { project_id: projectId, contract_id: contractId, payment_id: paymentId, type: 'expense', category: '材料款', amount: 25000, date: today, counterparty: '验收钢材商（虚构）' });
  const incomeContract = await post(request, '/contracts', { ...base, number: 'E2E-SG-001', name: '施工收款验收合同', type: 'construction' });
  const incomeNode = await post(request, `/contracts/${incomeContract.id}/payments`, { name: '进度款', direction: 'receivable', amount: 80000, planned_date: day(-1) });
  await post(request, '/transactions', { project_id: projectId, contract_id: incomeContract.id, payment_id: incomeNode.id, type: 'income', category: '工程款', amount: 10000, date: today, counterparty: '验收建设单位' });
});

test('首页真实数据、三块布局与快捷记账对话框', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '快捷记账' })).toBeVisible();
  await expect(page.locator(`a[href*="payment_id=${paymentId}"]`).first()).toBeVisible();
  await expect(page.getByText('验收钢材商（虚构）').first()).toBeVisible();
  await page.getByRole('tab', { name: /^待收款/ }).click();
  await expect(page.getByRole('tabpanel').getByText('已逾期')).toHaveClass(/badge-danger/);
  await page.getByRole('tab', { name: /^待付款/ }).click();
  const size = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight, viewportWidth: innerWidth, viewportHeight: innerHeight }));
  expect(size.width).toBeLessThanOrEqual(size.viewportWidth);
  expect(size.height).toBeLessThanOrEqual(size.viewportHeight + 2);
  const accounting = await page.locator('.dashboard-accounting').boundingBox();
  const reminders = await page.locator('.dashboard-reminders').boundingBox();
  const suppliers = await page.locator('.dashboard-suppliers').boundingBox();
  expect(accounting && reminders && suppliers).toBeTruthy();
  expect(accounting!.x + accounting!.width).toBeLessThan(reminders!.x);
  expect(Math.abs(accounting!.y - reminders!.y)).toBeLessThan(2);
  expect(suppliers!.y).toBeGreaterThanOrEqual(accounting!.y + accounting!.height);
  expect(suppliers!.y + suppliers!.height).toBeLessThanOrEqual(768);
  await page.screenshot({ path: 'test-results/home-desktop.png', fullPage: true });
  await page.getByRole('button', { name: '记收入', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '记一笔收入' })).toBeVisible();
  await page.getByRole('dialog').locator('input[inputmode="decimal"]').fill('1.01');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '记收入', exact: true })).toBeFocused();
  expect(errors).toEqual([]);
});

test('付款提醒预填、上传凭证、保存、修改与删除形成闭环', async ({ page, request }) => {
  await page.goto('/');
  await page.locator(`a[href*="payment_id=${paymentId}"]`).first().click();
  await expect(page.locator('input[inputmode="decimal"]')).toHaveValue('350.00');
  await expect(page.getByLabel(/^关联合同/)).toHaveValue(String(contractId));
  await expect(page.getByLabel(/所属项目/)).toHaveValue(String(projectId));
  await page.locator('input[type="file"]').setInputFiles({ name: '验收凭证.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jhWQAAAAASUVORK5CYII=', 'base64') });
  await expect(page.locator('a[href^="/uploads/"]')).toBeVisible();
  const savedResponse = page.waitForResponse((response) => response.url().endsWith('/api/transactions') && response.request().method() === 'POST');
  await page.locator('form button[type="submit"]').click();
  const saved = await savedResponse;
  expect(saved.status(), await saved.text()).toBe(201);
  const transaction = await saved.json();
  await expect(page).toHaveURL(new RegExp(`/contracts/${contractId}$`));
  let contract = await get(request, `/contracts/${contractId}`);
  expect(contract.payments.find((value: { id: number }) => value.id === paymentId)).toMatchObject({ status: 'paid', remaining_amount: 0, actual_date: today });
  expect(contract.summary.paid).toBe(60000);
  expect((await get(request, `/suppliers/${supplierId}`)).summary).toMatchObject({ purchase_total: 100000, paid_total: 60000, payable_balance: 40000 });

  await page.goto(`/transactions/${transaction.id}/edit`);
  await expect(page.locator('input[inputmode="decimal"]')).toHaveValue('350.00');
  await page.locator('input[inputmode="decimal"]').fill('300.00');
  const editedResponse = page.waitForResponse((response) => response.url().endsWith(`/api/transactions/${transaction.id}`) && response.request().method() === 'PUT');
  await page.locator('form button[type="submit"]').click();
  expect((await editedResponse).status()).toBe(200);
  contract = await get(request, `/contracts/${contractId}`);
  expect(contract.payments.find((value: { id: number }) => value.id === paymentId)).toMatchObject({ status: 'pending', remaining_amount: 5000, actual_date: null });
  expect((await get(request, `/suppliers/${supplierId}`)).summary.payable_balance).toBe(45000);

  await page.goto(`/transactions/${transaction.id}/edit`);
  await page.getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '确认删除' }).click();
  await expect(page).toHaveURL(/\/transactions$/);
  contract = await get(request, `/contracts/${contractId}`);
  expect(contract.payments.find((value: { id: number }) => value.id === paymentId)).toMatchObject({ status: 'pending', remaining_amount: 35000 });
  expect((await get(request, `/suppliers/${supplierId}`)).summary.payable_balance).toBe(75000);
});

test('财务项目、类别、月份筛选与项目账本使用真实数据', async ({ page }) => {
  await page.goto('/transactions');
  await page.getByRole('combobox', { name: '所属项目', exact: true }).selectOption(String(projectId));
  await page.getByRole('combobox', { name: '收支类别', exact: true }).selectOption('材料款');
  await page.getByLabel('记账月份', { exact: true }).fill(today.slice(0, 7));
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.getByLabel('当前筛选汇总')).toContainText('250.00');
  await page.screenshot({ path: 'test-results/finance-desktop.png', fullPage: true });
  await page.goto(`/projects/${projectId}/ledger`);
  await expect(page.getByRole('navigation', { name: '主导航' }).locator('[aria-current="page"]')).toHaveCount(1);
  await expect(page.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '项目账本', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('region', { name: '项目流水明细' }).locator('tbody tr')).toHaveCount(2);
  await expect(page.getByLabel('项目全周期汇总')).toContainText('150.00');
  await expect(page.getByRole('region', { name: '项目流水明细' }).getByRole('button', { name: '删除', exact: true })).toHaveCount(0);
});

test('最小桌面窗口没有页面横向溢出且导航和提醒可用', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 680 });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '快捷记账' })).toBeVisible();
  await expect(page.locator(`a[href*="payment_id=${paymentId}"]`).first()).toBeVisible();
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1000);
  await page.screenshot({ path: 'test-results/home-min-desktop.png', fullPage: true });
});

test('通过界面创建项目、材料商、扫描合同与节点并编辑删除', async ({ page, request }) => {
  await page.goto('/projects?create=1');
  await page.getByRole('dialog').getByLabel(/项目名称/).fill('界面验收项目');
  let responsePromise = page.waitForResponse((response) => response.url().endsWith('/api/projects') && response.request().method() === 'POST');
  await page.getByRole('dialog').getByRole('button', { name: '创建项目', exact: true }).click();
  const createdProject = await (await responsePromise).json();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await page.goto('/suppliers?create=1');
  await page.getByRole('dialog').getByLabel(/材料商名称/).fill('界面验收五金商');
  await page.getByRole('dialog').getByLabel(/供应品类/).fill('五金，辅材');
  await page.getByRole('dialog').getByLabel('银行账号', { exact: true }).fill('6222000000000000');
  responsePromise = page.waitForResponse((response) => response.url().endsWith('/api/suppliers') && response.request().method() === 'POST');
  await page.getByRole('dialog').getByRole('button', { name: '创建材料商', exact: true }).click();
  const createdSupplier = await (await responsePromise).json();
  expect(createdSupplier.category).toBe('五金,辅材');
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await page.goto('/contracts?create=1');
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/合同编号/).fill('E2E-UI-001');
  await dialog.getByLabel(/合同类型/).selectOption('procurement');
  await dialog.getByLabel(/合同名称/).fill('界面验收采购合同');
  await dialog.getByLabel(/所属项目/).selectOption(String(createdProject.id));
  await dialog.getByLabel(/关联材料商/).selectOption(String(createdSupplier.id));
  await dialog.locator('input[inputmode="decimal"]').fill('12.34');
  await dialog.locator('input[type="date"]').last().fill(day(10));
  await dialog.locator('input[type="file"]').setInputFiles({ name: '合同扫描.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jhWQAAAAASUVORK5CYII=', 'base64') });
  await expect(dialog.locator('a[href^="/uploads/"]')).toBeVisible();
  responsePromise = page.waitForResponse((response) => response.url().endsWith('/api/contracts') && response.request().method() === 'POST');
  await dialog.locator('form button[type="submit"]').click();
  const createdContractResponse = await responsePromise;
  expect(createdContractResponse.status(), await createdContractResponse.text()).toBe(201);
  const createdContract = await createdContractResponse.json();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.goto(`/contracts/${createdContract.id}`);
  await page.getByRole('button', { name: '编辑合同', exact: true }).click();
  await page.getByRole('dialog').getByLabel('备注', { exact: true }).fill('通过界面修改合同资料');
  await page.getByRole('dialog').getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(page.getByText('通过界面修改合同资料', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '添加节点', exact: true }).click();
  await page.getByRole('dialog').getByLabel('节点名称', { exact: true }).fill('验收付款节点');
  await page.getByRole('dialog').getByLabel(/计划金额/).fill('12.34');
  await page.getByRole('dialog').getByRole('button', { name: '添加节点', exact: true }).click();
  const nodeRow = page.getByRole('row').filter({ hasText: '验收付款节点' });
  await expect(nodeRow).toContainText('12.34');
  await nodeRow.getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByRole('dialog').getByLabel(/计划金额/).fill('10.01');
  await page.getByRole('dialog').getByRole('button', { name: '保存节点', exact: true }).click();
  await expect(nodeRow).toContainText('10.01');
  expect((await get(request, `/contracts/${createdContract.id}`)).summary.payable_total).toBe(1001);
  await page.screenshot({ path: 'test-results/contract-desktop.png', fullPage: true });
  await nodeRow.getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '确认删除' }).click();
  await expect(nodeRow).toHaveCount(0);
  await page.locator('.page-header').getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '确认删除' }).click();
  await expect(page).toHaveURL(/\/contracts$/);
  expect((await get(request, `/suppliers/${createdSupplier.id}`)).summary.purchase_total).toBe(0);
  await page.goto(`/suppliers/${createdSupplier.id}`);
  await page.getByRole('button', { name: '编辑资料', exact: true }).click();
  await page.getByRole('dialog').getByLabel('联系人', { exact: true }).fill('验收联系人');
  await page.getByRole('dialog').getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(page.getByText('验收联系人', { exact: true })).toBeVisible();
  await page.screenshot({ path: 'test-results/supplier-desktop.png', fullPage: true });
  await page.locator('.page-header').getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '确认删除' }).click();
  await expect(page).toHaveURL(/\/suppliers$/);
  await page.goto('/projects');
  const projectRow = page.getByRole('row').filter({ hasText: '界面验收项目' });
  await projectRow.getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByRole('dialog').getByLabel('项目地点', { exact: true }).fill('验收工地');
  await page.getByRole('dialog').getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(projectRow).toContainText('验收工地');
  await projectRow.getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '确认删除' }).click();
  await expect(projectRow).toHaveCount(0);
});
