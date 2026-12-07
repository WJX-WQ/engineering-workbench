import { test, expect, type APIRequestContext } from '@playwright/test';

const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
function day(offset: number): string {
  const date = new Date(`${today}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}
async function post(request: APIRequestContext, path: string, body: unknown) {
  const response = await request.post(`/api${path}`, { data: body });
  expect(response.status(), await response.text()).toBe(201);
  return response.json();
}
async function get(request: APIRequestContext, path: string) {
  const response = await request.get(`/api${path}`);
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}

// This suite uses the isolated in-memory browser server configured in playwright.config.ts.
test.describe.configure({ mode: 'serial' });
test('材料报价目录支持新增、编辑、全字段筛选、最新和历史，并不改变财务汇总', async ({ page, request }) => {
  const project = await post(request, '/projects', { name: '报价目录验收项目' });
  const supplier = await post(request, '/suppliers', { name: '报价目录验收钢材商', category: '钢材', contact: '价格联系人' });
  const contract = await post(request, '/contracts', {
    project_id: project.id, supplier_id: supplier.id, type: 'procurement', number: 'PRICE-E2E-001',
    name: '报价目录财务基线合同', counterparty: supplier.name, amount: 100000, sign_date: day(-4), start_date: day(-4), end_date: day(30),
  });
  const node = await post(request, `/contracts/${contract.id}/payments`, { name: '基线付款', direction: 'payable', amount: 100000, planned_date: day(-1) });
  await post(request, '/transactions', { project_id: project.id, supplier_id: supplier.id, contract_id: contract.id, payment_id: node.id, type: 'expense', category: '材料款', amount: 25000, date: today, counterparty: supplier.name });
  const before = await get(request, `/suppliers/${supplier.id}`);
  const supplierId = String(supplier.id);
  let supplierListFailurePending = true;
  await page.route('**/api/suppliers', async (route) => {
    if (supplierListFailurePending && route.request().method() === 'GET') {
      supplierListFailurePending = false;
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '测试材料商列表临时失败' }) });
      return;
    }
    await route.continue();
  });

  await page.goto('/suppliers/prices');
  await expect(page.getByRole('heading', { name: '材料价格目录' })).toBeVisible();
  await page.getByRole('button', { name: '新建报价' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('alert')).toContainText('测试材料商列表临时失败');
  await dialog.getByRole('button', { name: '重新加载' }).click();
  await expect(dialog.getByLabel('材料商')).toBeVisible();
  await dialog.getByLabel('材料商').selectOption(supplierId);
  await dialog.getByLabel('材料名称').fill('高强螺纹钢');
  await dialog.getByLabel('材料类别').fill('钢材');
  await dialog.getByLabel('规格型号').fill('HRB400 Φ20');
  await dialog.getByLabel('品牌').fill('验收品牌');
  await dialog.getByLabel('计价单位').fill('吨');
  await dialog.getByLabel('单价（元）').fill('3850.50');
  await dialog.getByLabel('报价日期').fill(day(-2));
  await dialog.getByLabel('税价口径').selectOption('included');
  await dialog.getByLabel('备注').fill('现场询价，含税到场');
  let releaseFirstSave!: () => void;
  const firstSaveGate = new Promise<void>((resolve) => { releaseFirstSave = resolve; });
  let holdFirstSave = true;
  await page.route('**/api/material-prices', async (route) => {
    if (route.request().method() === 'POST' && holdFirstSave) {
      holdFirstSave = false;
      await firstSaveGate;
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '测试报价保存失败' }) });
      return;
    }
    await route.continue();
  });
  await dialog.getByRole('button', { name: '保存报价' }).click();
  await expect(dialog.getByRole('button', { name: '正在保存…' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: '关闭对话框' })).toBeDisabled();
  releaseFirstSave();
  await expect(dialog.getByRole('alert')).toContainText('测试报价保存失败');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '保存报价' }).click();
  await expect(dialog).toBeHidden();

  // Same comparison signature, newer date: latest/history can be verified independently of UI sorting.
  await post(request, '/material-prices', {
    supplier_id: supplier.id, material_name: '高强螺纹钢', category: '钢材', specification: 'HRB400 Φ20',
    brand: '验收品牌', unit: '吨', unit_price: 392000, quote_date: day(0), tax_status: 'included', notes: '次日报价',
  });
  await page.reload();
  const firstRow = page.getByRole('row').filter({ hasText: '高强螺纹钢' }).first();
  await expect(firstRow).toContainText('3,920.00');
  await expect(firstRow).toContainText('含税');

  // Full-text search reaches supplier/name/spec/brand/notes fields through q.
  await page.getByRole('searchbox', { name: '全字段搜索' }).fill('验收品牌');
  await expect(page.getByRole('row').filter({ hasText: '高强螺纹钢' }).first()).toBeVisible();
  await page.getByRole('searchbox', { name: '全字段搜索' }).fill('不存在的材料');
  await expect(page.getByText('没有符合条件的报价')).toBeVisible();
  await page.getByRole('searchbox', { name: '全字段搜索' }).fill('');
  await expect(page.getByRole('row').filter({ hasText: '高强螺纹钢' }).first()).toBeVisible();

  // Price filters accept zero as a real bound, and invalid values block queries visibly.
  await page.getByRole('button', { name: '高级筛选' }).click();
  const minPrice = page.getByLabel('最低单价（元）');
  const maxPrice = page.getByLabel('最高单价（元）');
  await maxPrice.fill('0');
  await expect(page.getByText('没有符合条件的报价')).toBeVisible();
  await maxPrice.fill('-1');
  await expect(page.getByRole('alert')).toContainText('价格筛选请输入非负金额');
  await expect(page.getByText('修正价格范围后才会显示报价结果。')).toBeVisible();
  await maxPrice.fill('abc');
  await expect(page.getByRole('alert')).toContainText('价格筛选请输入非负金额');
  await maxPrice.fill('3.141');
  await expect(page.getByRole('alert')).toContainText('最多保留两位小数');
  await maxPrice.fill('3000');
  await minPrice.fill('4000');
  await expect(page.getByRole('alert')).toContainText('最低单价不能高于最高单价');
  await page.getByRole('button', { name: '清除筛选' }).click();
  await expect(page.getByRole('row').filter({ hasText: '高强螺纹钢' }).first()).toBeVisible();

  // Combine supplier, date, exact material fields, tax and a valid price range.
  await page.getByRole('combobox', { name: '材料商', exact: true }).selectOption(supplierId);
  await page.getByLabel('报价日期从').fill(day(-3));
  await page.getByLabel('报价日期至').fill(today);
  await page.getByLabel('材料类别（精确匹配）').fill('钢材');
  await page.getByLabel('规格型号（精确匹配）').fill('HRB400 Φ20');
  await page.getByLabel('品牌（精确匹配）').fill('验收品牌');
  await page.getByLabel('计价单位（精确匹配）').fill('吨');
  await page.getByRole('combobox', { name: '税价口径', exact: true }).selectOption('included');
  await minPrice.fill('3800');
  await maxPrice.fill('3900');
  await expect(page.getByRole('row').filter({ hasText: '高强螺纹钢' })).toHaveCount(1);
  await expect(page.getByRole('row').filter({ hasText: '高强螺纹钢' })).toContainText('3,850.50');
  await maxPrice.fill('4000');
  await expect(page.getByRole('row').filter({ hasText: '高强螺纹钢' })).toHaveCount(2);
  await page.getByLabel('排序').selectOption('price_asc');
  await expect(page.getByRole('row').filter({ hasText: '高强螺纹钢' }).first()).toContainText('3,850.50');
  await page.getByLabel('排序').selectOption('price_desc');
  await expect(page.getByRole('row').filter({ hasText: '高强螺纹钢' }).first()).toContainText('3,920.00');
  await page.getByRole('button', { name: '清除筛选' }).click();

  // Latest keeps only the newest record for the supplier/material/signature.
  await page.getByRole('checkbox', { name: '每组只看最新报价' }).check();
  await expect(page.getByRole('row').filter({ hasText: '高强螺纹钢' })).toHaveCount(1);
  await expect(page.getByRole('row').filter({ hasText: '高强螺纹钢' }).first()).toContainText('3,920.00');
  await page.getByRole('checkbox', { name: '每组只看最新报价' }).uncheck();

  // Edit the older row and verify the changed price is rendered in yuan.
  const olderRow = page.getByRole('row').filter({ hasText: '3,850.50' }).first();
  await olderRow.getByRole('button', { name: '编辑' }).click();
  const editDialog = page.getByRole('dialog');
  await page.keyboard.press('Control+n');
  await expect(editDialog.getByRole('heading', { name: '编辑材料报价' })).toBeVisible();
  await expect(editDialog.getByLabel('单价（元）')).toHaveValue('3850.50');
  await editDialog.getByLabel('单价（元）').fill('3800.00');
  await editDialog.getByRole('button', { name: '保存修改' }).click();
  await expect(page.getByRole('row').filter({ hasText: '3,800.00' })).toBeVisible();

  // History is scoped to the same supplier/material/spec/brand/unit/tax signature.
  const currentRow = page.getByRole('row').filter({ hasText: '3,920.00' }).first();
  const historyResponsePromise = page.waitForResponse((response) => response.url().includes('/api/material-prices/') && response.url().endsWith('/history') && response.request().method() === 'GET');
  await currentRow.getByRole('button', { name: '历史' }).click();
  const historyResponse = await historyResponsePromise;
  expect(historyResponse.status()).toBe(200);
  expect(new URL(historyResponse.url()).search).toBe('');
  const historyDialog = page.getByRole('dialog');
  await expect(historyDialog).toContainText('历史报价');
  await expect(historyDialog.getByRole('row')).toHaveCount(3); // header + two records
  await expect(historyDialog).toContainText('吨');
  await expect(historyDialog).toContainText('含税');
  await historyDialog.getByRole('button', { name: '关闭对话框' }).click();

  // Delete one quote with explicit confirmation; the remaining latest quote stays intact.
  await page.getByRole('row').filter({ hasText: '3,800.00' }).getByRole('button', { name: '删除' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '确认删除' }).click();
  await expect(page.getByRole('row').filter({ hasText: '3,800.00' })).toHaveCount(0);
  await expect(page.getByRole('row').filter({ hasText: '3,920.00' })).toHaveCount(1);

  const after = await get(request, `/suppliers/${supplier.id}`);
  expect(after.summary).toEqual(before.summary);

  await page.goto(`/suppliers/prices?supplier_id=${supplierId}`);
  await page.getByRole('button', { name: '新建报价' }).click();
  const scopedDialog = page.getByRole('dialog');
  await expect(scopedDialog.getByLabel('材料商')).toHaveValue(supplierId);
  await scopedDialog.getByRole('button', { name: '关闭对话框' }).click();
});
