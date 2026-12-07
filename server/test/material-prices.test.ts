import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';

const TODAY = '2026-12-02';
let directory: string;
let appContext: ReturnType<typeof createApp>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'workbench-material-prices-'));
  appContext = createApp({ dbPath: ':memory:', uploadDir: join(directory, 'uploads'), clientDist: join(directory, 'client'), today: TODAY });
});
afterEach(async () => {
  appContext.db.close();
  await rm(directory, { recursive: true, force: true });
});

async function makeSupplier(name = '华北建材', contact = '周师傅') {
  const response = await request(appContext.app).post('/api/suppliers').send({ name, contact, category: '钢材,水泥' });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body as { id: number; name: string };
}
async function makeProject(name = '报价关联项目') {
  const response = await request(appContext.app).post('/api/projects').send({ name });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body as { id: number; name: string };
}
async function makeContract(projectId: number, supplierId: number) {
  const response = await request(appContext.app).post('/api/contracts').send({
    number: `PRICE-${Math.random().toString(16).slice(2)}`, name: '报价测试采购合同', type: 'procurement',
    counterparty: '报价测试材料商', amount: 100_000, sign_date: TODAY, start_date: TODAY, end_date: '2027-03-31',
    project_id: projectId, supplier_id: supplierId,
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body as { id: number };
}
async function makeQuote(supplierId: number, overrides: Record<string, unknown> = {}) {
  const response = await request(appContext.app).post('/api/material-prices').send({
    supplier_id: supplierId,
    material_name: '螺纹钢',
    category: '钢材',
    specification: 'HRB400E-16',
    brand: '甲牌',
    unit: '吨',
    unit_price: 350_000,
    quote_date: TODAY,
    tax_status: 'included',
    notes: '报价备注',
    ...overrides,
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body as { id: number; supplier_id: number; material_name: string; specification: string; brand: string; unit: string; tax_status: string; unit_price: number; quote_date: string; supplier_name: string; created_at: string; updated_at: string };
}

describe('material quotation API', () => {
  it('supports CRUD, supplier live names, signature history, latest tie-breaking, deletion guard, and leaves financial balances unchanged', async () => {
    const supplier = await makeSupplier();
    const project = await makeProject();
    const contract = await makeContract(project.id, supplier.id);
    const payment = await request(appContext.app).post(`/api/contracts/${contract.id}/payments`).send({ name: '材料款', direction: 'payable', amount: 10_000, planned_date: TODAY });
    assert.equal(payment.status, 201, JSON.stringify(payment.body));
    const transaction = await request(appContext.app).post('/api/transactions').send({
      date: TODAY, type: 'expense', amount: 4_000, category: '材料款', project_id: project.id,
      contract_id: contract.id, supplier_id: supplier.id, payment_id: payment.body.id, counterparty: supplier.name,
    });
    assert.equal(transaction.status, 201, JSON.stringify(transaction.body));
    const financialBefore = {
      transactions: (await request(appContext.app).get('/api/transactions')).body.summary,
      contract: (await request(appContext.app).get(`/api/contracts/${contract.id}`)).body.summary,
      supplier: (await request(appContext.app).get(`/api/suppliers/${supplier.id}`)).body.summary,
      dashboard: (await request(appContext.app).get('/api/dashboard')).body.summary,
    };

    const first = await makeQuote(supplier.id, { quote_date: '2026-12-01', category: '早期分类' });
    const tieFirst = await makeQuote(supplier.id, { unit_price: 355_000, category: '较新分类' });
    const tieLatest = await makeQuote(supplier.id, { unit_price: 360_000, category: '当前分类' });
    const excludedTax = await makeQuote(supplier.id, { quote_date: TODAY, tax_status: 'excluded', unit_price: 365_000 });

    const list = await request(appContext.app).get('/api/material-prices?latest=1&supplier_id=' + supplier.id);
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body.total, 2);
    assert.equal(list.body.summary.supplier_count, 1);
    assert.equal(list.body.items.find((item: { tax_status: string }) => item.tax_status === 'included').id, tieLatest.id);
    assert.equal(list.body.items.find((item: { tax_status: string }) => item.tax_status === 'excluded').id, excludedTax.id);
    // Latest is selected by full signature before the category filter; it does not fall back to an older category.
    const latestThenCategory = await request(appContext.app).get(`/api/material-prices?latest=1&supplier_id=${supplier.id}&category=较新分类`);
    assert.equal(latestThenCategory.status, 200);
    assert.equal(latestThenCategory.body.total, 0);

    const history = await request(appContext.app).get(`/api/material-prices/${first.id}/history`);
    assert.equal(history.status, 200, JSON.stringify(history.body));
    assert.equal(history.body.total, 3);
    assert.deepEqual(history.body.items.map((item: { id: number }) => item.id), [tieLatest.id, tieFirst.id, first.id]);
    assert.equal(history.body.items.every((item: { tax_status: string }) => item.tax_status === 'included'), true);

    const renamed = await request(appContext.app).put(`/api/suppliers/${supplier.id}`).send({ name: '华北建材（新名）', contact: '李师傅', category: '钢材,水泥' });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    const liveName = await request(appContext.app).get(`/api/material-prices?q=${encodeURIComponent('华北建材（新名）')}`);
    assert.equal(liveName.status, 200);
    assert.equal(liveName.body.total, 4);
    assert.equal(liveName.body.items[0].supplier_name, '华北建材（新名）');
    const liveContact = await request(appContext.app).get(`/api/material-prices?q=${encodeURIComponent('李师傅')}`);
    assert.equal(liveContact.body.total, 4);

    const update = await request(appContext.app).put(`/api/material-prices/${first.id}`).send({
      supplier_id: supplier.id, material_name: '螺纹钢', category: '钢材', specification: 'HRB500-16', brand: '甲牌',
      unit: '吨', unit_price: 370_000, quote_date: '2026-12-03', tax_status: 'included', notes: '已更新',
    });
    assert.equal(update.status, 200, JSON.stringify(update.body));
    assert.equal(update.body.unit_price, 370_000);
    assert.equal(update.body.specification, 'HRB500-16');
    assert.equal(typeof update.body.updated_at, 'string');
    assert.equal((await request(appContext.app).get(`/api/material-prices/${first.id}/history`)).body.total, 1);

    const isolatedSupplier = await makeSupplier('待删除材料商', '删除测试联系人');
    const retainedQuote = await makeQuote(isolatedSupplier.id);
    const preventedDelete = await request(appContext.app).delete(`/api/suppliers/${isolatedSupplier.id}`);
    assert.equal(preventedDelete.status, 409);
    assert.match(preventedDelete.body.error, /报价记录/);
    assert.equal((await request(appContext.app).get(`/api/material-prices/${retainedQuote.id}/history`)).body.total, 1);
    assert.equal((await request(appContext.app).delete(`/api/material-prices/${retainedQuote.id}`)).status, 204);
    assert.equal((await request(appContext.app).delete(`/api/material-prices/${retainedQuote.id}`)).status, 404);
    assert.equal((await request(appContext.app).delete(`/api/suppliers/${isolatedSupplier.id}`)).status, 204);

    const financialAfter = {
      transactions: (await request(appContext.app).get('/api/transactions')).body.summary,
      contract: (await request(appContext.app).get(`/api/contracts/${contract.id}`)).body.summary,
      supplier: (await request(appContext.app).get(`/api/suppliers/${supplier.id}`)).body.summary,
      dashboard: (await request(appContext.app).get('/api/dashboard')).body.summary,
    };
    assert.deepEqual(financialAfter, financialBefore);
  });

  it('searches all requested fields, combines filters, sorts, paginates, and summarizes before pagination', async () => {
    const north = await makeSupplier('华北建材', '周师傅');
    const south = await makeSupplier('南方商贸', '赵工');
    await makeQuote(north.id, { material_name: '水泥', category: '水泥', specification: '42.5', brand: '海螺', unit: '吨', unit_price: 33_000, quote_date: '2026-12-01', tax_status: 'included', notes: '散装到厂' });
    await makeQuote(north.id, { material_name: '钢筋', category: '钢材', specification: 'HRB400', brand: '昆仑', unit: '吨', unit_price: 365_000, quote_date: '2026-12-02', tax_status: 'excluded', notes: '含运费' });
    await makeQuote(south.id, { material_name: 'PVC管', category: '管材', specification: 'DN50', brand: '联塑', unit: '根', unit_price: 1_200, quote_date: '2026-11-30', tax_status: 'unspecified', notes: '耐压水管' });

    for (const [term, total] of [['水泥', 1], ['42.5', 1], ['海螺', 1], ['散装到厂', 1], ['华北建材', 2], ['周师傅', 2], ['管材', 1], ['耐压水管', 1]] as const) {
      const result = await request(appContext.app).get(`/api/material-prices?q=${encodeURIComponent(term)}`);
      assert.equal(result.status, 200, `${term}: ${JSON.stringify(result.body)}`);
      assert.equal(result.body.total, total, `query ${term}`);
    }
    const combined = await request(appContext.app).get('/api/material-prices').query({
      supplier_id: String(north.id), category: '钢材', specification: 'HRB400', brand: '昆仑', unit: '吨', tax_status: 'excluded',
      date_from: '2026-12-02', date_to: '2026-12-02', price_min: '360000', price_max: '370000',
    });
    assert.equal(combined.status, 200, JSON.stringify(combined.body));
    assert.equal(combined.body.total, 1);
    assert.equal(combined.body.summary.supplier_count, 1);
    assert.equal(combined.body.summary.material_count, 1);
    assert.equal(combined.body.items[0].material_name, '钢筋');

    const descending = await request(appContext.app).get('/api/material-prices?sort=price_desc&limit=2&offset=1');
    assert.equal(descending.body.total, 3);
    assert.deepEqual(descending.body.items.map((item: { unit_price: number }) => item.unit_price), [33_000, 1_200]);
    assert.deepEqual(descending.body.summary, { supplier_count: 2, material_count: 3 });
    const ascending = await request(appContext.app).get('/api/material-prices?sort=price_asc');
    assert.deepEqual(ascending.body.items.map((item: { unit_price: number }) => item.unit_price), [1_200, 33_000, 365_000]);
    const materialOrder = await request(appContext.app).get('/api/material-prices?sort=material_asc');
    assert.deepEqual(materialOrder.body.items.map((item: { material_name: string }) => item.material_name), ['PVC管', '水泥', '钢筋']);
    const page = await request(appContext.app).get('/api/material-prices?limit=1&offset=1');
    assert.equal(page.body.total, 3);
    assert.equal(page.body.items.length, 1);
    assert.deepEqual(page.body.summary, { supplier_count: 2, material_count: 3 });
  });

  it('trims input, defaults unspecified tax, and searches literal terms safely', async () => {
    const supplier = await makeSupplier();
    const response = await request(appContext.app).post('/api/material-prices').send({
      supplier_id: supplier.id, material_name: '  PVC管  ', unit: ' 根 ', unit_price: 1,
      quote_date: ' 2024-02-29 ', notes: '  100%_test  ',
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.equal(response.body.material_name, 'PVC管');
    assert.equal(response.body.unit, '根');
    assert.equal(response.body.quote_date, '2024-02-29');
    assert.equal(response.body.notes, '100%_test');
    assert.equal(response.body.tax_status, 'unspecified');
    assert.equal(response.body.category, '');
    assert.equal(response.body.specification, '');
    assert.equal(response.body.brand, '');
    assert.equal((await request(appContext.app).get('/api/material-prices').query({ q: 'pvc' })).body.total, 1);
    assert.equal((await request(appContext.app).get('/api/material-prices').query({ q: '%_' })).body.total, 1);
    assert.equal((await request(appContext.app).get('/api/material-prices').query({ q: "' OR 1=1--" })).body.total, 0);
    assert.equal((await request(appContext.app).get('/api/material-prices').query({ q: '_' })).body.total, 1);
    assert.equal((await request(appContext.app).get('/api/material-prices').query({ q: '____' })).body.total, 0);
    assert.equal((await request(appContext.app).get(`/api/material-prices/${response.body.id}/history?unexpected=1`)).status, 400);
  });

  it('keeps all signature dimensions distinct and filters only after latest selection', async () => {
    const supplier = await makeSupplier();
    const secondSupplier = await makeSupplier('其他供应商');
    const first = await makeQuote(supplier.id, { quote_date: '2026-12-01', unit_price: 100 });
    const newest = await makeQuote(supplier.id, { quote_date: TODAY, unit_price: 200 });
    const variations = [
      { supplier_id: secondSupplier.id }, { material_name: '盘螺' }, { specification: 'HRB500' },
      { brand: '乙牌' }, { unit: '公斤' }, { tax_status: 'excluded' }, { tax_status: 'unspecified' },
    ];
    for (const variation of variations) await makeQuote(supplier.id, { ...variation });
    const latest = await request(appContext.app).get('/api/material-prices?latest=1');
    assert.equal(latest.status, 200, JSON.stringify(latest.body));
    assert.equal(latest.body.total, 8);
    const history = await request(appContext.app).get(`/api/material-prices/${first.id}/history`);
    assert.equal(history.body.total, 2);
    assert.deepEqual(history.body.items.map((item: { id: number }) => item.id), [newest.id, first.id]);
    assert.equal((await request(appContext.app).get('/api/material-prices?latest=1&price_max=150')).body.total, 0);
    assert.equal((await request(appContext.app).get('/api/material-prices?latest=1&date_to=2026-12-01')).body.total, 0);
    assert.equal((await request(appContext.app).get('/api/material-prices?price_max=150')).body.total, 1);
    assert.deepEqual(latest.body.summary, { supplier_count: 2, material_count: 5 });
  });

  it('rejects invalid fields, identifiers, amounts, dates, ranges, and query parameters', async () => {
    const supplier = await makeSupplier();
    const base = {
      supplier_id: supplier.id, material_name: '水泥', category: '水泥', specification: '42.5', brand: '甲', unit: '吨',
      unit_price: 100, quote_date: TODAY, tax_status: 'included', notes: '',
    };
    for (const invalid of [
      { ...base, supplier_id: 0 }, { ...base, supplier_id: 999 }, { ...base, supplier_id: '1' },
      { ...base, material_name: '   ' }, { ...base, material_name: '料'.repeat(161) }, { ...base, unit: '' },
      { ...base, unit: '吨'.repeat(41) }, { ...base, unit_price: 0 }, { ...base, unit_price: -1 },
      { ...base, unit_price: 1.5 }, { ...base, unit_price: 9_000_000_000_001 }, { ...base, unit_price: '100' },
      { ...base, quote_date: '2026-02-30' }, { ...base, quote_date: '2026-2-03' },
      { ...base, tax_status: 'included-tax' }, { ...base, unexpected: 'field' },
    ]) {
      assert.equal((await request(appContext.app).post('/api/material-prices').send(invalid)).status, 400, JSON.stringify(invalid));
    }
    assert.equal((await request(appContext.app).post('/api/material-prices').send({ ...base, supplier_id: 999 })).status, 400);
    const valid = await makeQuote(supplier.id);
    assert.equal((await request(appContext.app).put(`/api/material-prices/${valid.id}`).send({ ...base, supplier_id: 999 })).status, 400);
    assert.equal((await request(appContext.app).put('/api/material-prices/0').send(base)).status, 400);
    assert.equal((await request(appContext.app).get('/api/material-prices/0/history')).status, 400);
    assert.equal((await request(appContext.app).get('/api/material-prices/999/history')).status, 404);
    assert.equal((await request(appContext.app).delete('/api/material-prices/999')).status, 404);

    for (const query of [
      'supplier_id=0', 'supplier_id=9007199254740992', 'supplier_id=1x', 'category=%20', 'category=' + 'x'.repeat(121),
      'specification=' + 'x'.repeat(161), 'brand=' + 'x'.repeat(121), 'unit=' + 'x'.repeat(41), 'tax_status=unknown',
      'date_from=2026-02-30', 'date_to=2026-2-03', 'date_from=2026-12-03&date_to=2026-12-02',
      'price_min=-1', 'price_max=9000000000001', 'price_min=200&price_max=100', 'latest=true',
      'sort=cheapest', 'limit=0', 'limit=201', 'limit=9007199254740992', 'offset=-1',
      'q=' + 'x'.repeat(201), 'unexpected=1',
    ]) {
      const response = await request(appContext.app).get(`/api/material-prices?${query}`);
      assert.equal(response.status, 400, `${query}: ${JSON.stringify(response.body)}`);
    }
    assert.equal((await request(appContext.app).get('/api/material-prices?limit=200&offset=0')).status, 200);
    assert.equal((await request(appContext.app).get('/api/material-prices?price_min=0')).status, 200);
    assert.equal((await request(appContext.app).post('/api/material-prices').query({ unexpected: '1' }).send(base)).status, 400);
  });

  it('adds the table when opening a populated version-one database without changing financial balances', async () => {
    const dbPath = join(directory, 'populated-version-one.sqlite');
    const legacy = createApp({ dbPath, uploadDir: join(directory, 'legacy-uploads'), clientDist: join(directory, 'client'), today: TODAY });
    try {
      const supplier = await request(legacy.app).post('/api/suppliers').send({ name: '迁移材料商', category: '钢材' });
      assert.equal(supplier.status, 201, JSON.stringify(supplier.body));
      const project = await request(legacy.app).post('/api/projects').send({ name: '迁移项目' });
      assert.equal(project.status, 201, JSON.stringify(project.body));
      const contract = await request(legacy.app).post('/api/contracts').send({
        number: 'MIGRATION-1', name: '迁移合同', type: 'procurement', counterparty: '迁移材料商', amount: 20_000,
        sign_date: TODAY, start_date: TODAY, end_date: '2027-01-01', project_id: project.body.id, supplier_id: supplier.body.id,
      });
      assert.equal(contract.status, 201, JSON.stringify(contract.body));
      const payment = await request(legacy.app).post(`/api/contracts/${contract.body.id}/payments`).send({ name: '迁移节点', direction: 'payable', amount: 8_000, planned_date: TODAY });
      assert.equal(payment.status, 201, JSON.stringify(payment.body));
      const transaction = await request(legacy.app).post('/api/transactions').send({
        date: TODAY, type: 'expense', amount: 3_000, category: '材料款', project_id: project.body.id,
        contract_id: contract.body.id, supplier_id: supplier.body.id, payment_id: payment.body.id,
      });
      assert.equal(transaction.status, 201, JSON.stringify(transaction.body));
      const before = {
        transactions: (await request(legacy.app).get('/api/transactions')).body.summary,
        contract: (await request(legacy.app).get(`/api/contracts/${contract.body.id}`)).body.summary,
        supplier: (await request(legacy.app).get(`/api/suppliers/${supplier.body.id}`)).body.summary,
        dashboard: (await request(legacy.app).get('/api/dashboard')).body.summary,
      };
      legacy.db.close();

      // Drop only the new feature table to emulate a populated v1 DB, retaining all legacy rows.
      const legacyFile = new Database(dbPath);
      legacyFile.exec('DROP TABLE material_prices');
      legacyFile.pragma('user_version = 1');
      legacyFile.close();

      const migrated = createApp({ dbPath, uploadDir: join(directory, 'legacy-uploads'), clientDist: join(directory, 'client'), today: TODAY });
      try {
        assert.equal(migrated.db.pragma('user_version', { simple: true }), 3);
        assert.equal((migrated.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='material_prices'").get() as { n: number }).n, 1);
        assert.deepEqual((await request(migrated.app).get('/api/transactions')).body.summary, before.transactions);
        assert.deepEqual((await request(migrated.app).get(`/api/contracts/${contract.body.id}`)).body.summary, before.contract);
        assert.deepEqual((await request(migrated.app).get(`/api/suppliers/${supplier.body.id}`)).body.summary, before.supplier);
        assert.deepEqual((await request(migrated.app).get('/api/dashboard')).body.summary, before.dashboard);
        assert.equal((await request(migrated.app).get('/api/material-prices')).body.total, 0);
        migrated.db.pragma('user_version = 7');
      } finally {
        migrated.db.close();
      }
      const reopened = createApp({ dbPath, uploadDir: join(directory, 'legacy-uploads'), clientDist: join(directory, 'client'), today: TODAY });
      try {
        assert.equal(reopened.db.pragma('user_version', { simple: true }), 7);
        assert.deepEqual((await request(reopened.app).get('/api/transactions')).body.summary, before.transactions);
      } finally {
        reopened.db.close();
      }
    } catch (error) {
      if (legacy.db.open) legacy.db.close();
      throw error;
    }
  });
});
