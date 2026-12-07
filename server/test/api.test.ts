import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { seedDatabase } from '../src/seed.js';

const TODAY = '2026-12-02';
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
let directory: string;
let appContext: ReturnType<typeof createApp>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'workbench-api-'));
  appContext = createApp({ dbPath: ':memory:', uploadDir: join(directory, 'uploads'), clientDist: join(directory, 'client'), today: TODAY });
});
afterEach(async () => {
  appContext.db.close();
  await rm(directory, { recursive: true, force: true });
});

async function makeProject(name = '项目甲') {
  const response = await request(appContext.app).post('/api/projects').send({ name });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body as { id: number; name: string };
}
async function makeSupplier(name = '材料商甲') {
  const response = await request(appContext.app).post('/api/suppliers').send({ name, category: '钢材,五金' });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body as { id: number; name: string };
}
async function makeContract(projectId: number, options: Record<string, unknown> = {}) {
  const response = await request(appContext.app).post('/api/contracts').send({
    number: `HT-${Math.random().toString(16).slice(2)}`, name: '主体工程合同', type: 'procurement',
    counterparty: '往来单位', amount: 100_000, sign_date: TODAY, start_date: TODAY, end_date: '2027-03-31', project_id: projectId,
    ...options,
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body as { id: number; project_id: number; supplier_id: number | null; amount: number };
}
async function makePayment(contractId: number, amount: number, direction: 'payable' | 'receivable' = 'payable', plannedDate = '2026-12-04') {
  const response = await request(appContext.app).post(`/api/contracts/${contractId}/payments`).send({ name: '分期节点', direction, amount, planned_date: plannedDate });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body as { id: number; remaining_amount: number; actual_date: string | null };
}
function expense(projectId: number, amount: number, options: Record<string, unknown> = {}) {
  return { date: TODAY, type: 'expense', amount, category: '材料款', project_id: projectId, ...options };
}

describe('REST API integration', () => {
  it('serves health and implements project/supplier CRUD and uniqueness/reference conflicts', async () => {
    assert.deepEqual((await request(appContext.app).get('/api/health')).body, { ok: true });
    const project = await makeProject();
    assert.equal((await request(appContext.app).get('/api/projects')).body.total, 1);
    assert.equal((await request(appContext.app).post('/api/projects').send({ name: project.name })).status, 409);
    assert.equal((await request(appContext.app).put(`/api/projects/${project.id}`).send({ name: '新项目', status: 'completed' })).body.name, '新项目');
    const supplier = await makeSupplier();
    assert.equal((await request(appContext.app).put(`/api/suppliers/${supplier.id}`).send({ name: '新材料商', category: '钢材,钢材,五金' })).body.category, '钢材,五金');
    assert.equal((await request(appContext.app).get('/api/suppliers?q=%27%20OR%201=1--')).body.total, 0);
    assert.equal((await request(appContext.app).delete(`/api/suppliers/${supplier.id}`)).status, 204);
    assert.equal((await request(appContext.app).delete(`/api/projects/${project.id}`)).status, 204);
    assert.equal((await request(appContext.app).get(`/api/projects/${project.id}`)).status, 404);
  });

  it('supports partial node payments, settlement-derived actual dates, and transaction edit/delete recalculation across old and new nodes', async () => {
    const project = await makeProject();
    const contract = await makeContract(project.id);
    const first = await makePayment(contract.id, 1_000);
    const second = await makePayment(contract.id, 500);
    const firstTx = await request(appContext.app).post('/api/transactions').send(expense(project.id, 400, { contract_id: contract.id, payment_id: first.id }));
    assert.equal(firstTx.status, 201, JSON.stringify(firstTx.body));
    assert.equal(firstTx.body.contract_id, contract.id);
    assert.equal(firstTx.body.payment_id, first.id);
    const secondTx = await request(appContext.app).post('/api/transactions').send(expense(project.id, 600, { contract_id: contract.id, payment_id: first.id }));
    assert.equal(secondTx.status, 201);
    assert.equal(secondTx.body.payment_name, '分期节点');
    assert.equal((await request(appContext.app).get(`/api/contracts/${contract.id}`)).body.payments[0].actual_date, TODAY);

    const overpay = await request(appContext.app).post('/api/transactions').send(expense(project.id, 1, { contract_id: contract.id, payment_id: first.id }));
    assert.equal(overpay.status, 400);
    assert.match(overpay.body.error, /剩余金额不足/);

    const moved = await request(appContext.app).put(`/api/transactions/${firstTx.body.id}`).send(expense(project.id, 450, { contract_id: contract.id, payment_id: second.id }));
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    let detail = (await request(appContext.app).get(`/api/contracts/${contract.id}`)).body;
    assert.equal(detail.payments.find((p: { id: number }) => p.id === first.id).settled_amount, 600);
    assert.equal(detail.payments.find((p: { id: number }) => p.id === first.id).actual_date, null);
    assert.equal(detail.payments.find((p: { id: number }) => p.id === second.id).settled_amount, 450);
    const thirdTx = await request(appContext.app).post('/api/transactions').send(expense(project.id, 50, { contract_id: contract.id, payment_id: second.id }));
    assert.equal(thirdTx.status, 201);
    detail = (await request(appContext.app).get(`/api/contracts/${contract.id}`)).body;
    assert.equal(detail.payments.find((p: { id: number }) => p.id === second.id).status, 'paid');
    assert.equal(detail.payments.find((p: { id: number }) => p.id === second.id).actual_date, TODAY);
    assert.equal((await request(appContext.app).get('/api/transactions')).body.summary.expense, 1_100);
    assert.equal((await request(appContext.app).get(`/api/projects/${project.id}/ledger?month=2026-12`)).body.total, 3);

    assert.equal((await request(appContext.app).delete(`/api/transactions/${thirdTx.body.id}`)).status, 204);
    detail = (await request(appContext.app).get(`/api/contracts/${contract.id}`)).body;
    assert.equal(detail.payments.find((p: { id: number }) => p.id === second.id).settled_amount, 450);
    assert.equal(detail.payments.find((p: { id: number }) => p.id === second.id).actual_date, null);
    assert.equal((await request(appContext.app).get(`/api/transactions/${firstTx.body.id}`)).status, 200);
    assert.equal((await request(appContext.app).put(`/api/payments/${second.id}`).send({ name: '', direction: 'payable', amount: 449, planned_date: TODAY })).status, 400);
    assert.equal((await request(appContext.app).put(`/api/payments/${second.id}`).send({ name: '', direction: 'receivable', amount: 500, planned_date: TODAY })).status, 400);
    assert.equal((await request(appContext.app).delete(`/api/payments/${first.id}`)).status, 409);
  });

  it('rejects invalid dates, amounts, enums and references with JSON errors', async () => {
    const project = await makeProject();
    const invalidDate = await request(appContext.app).post('/api/transactions').send(expense(project.id, 100, { date: '2026-02-30' }));
    assert.equal(invalidDate.status, 400);
    assert.equal(typeof invalidDate.body.error, 'string');
    for (const amount of [0, -1, 1.5, 9_000_000_000_001, '100']) {
      assert.equal((await request(appContext.app).post('/api/transactions').send(expense(project.id, amount as number))).status, 400);
    }
    assert.equal((await request(appContext.app).post('/api/transactions').send(expense(999, 1))).status, 400);
    assert.equal((await request(appContext.app).post('/api/transactions').send(expense(project.id, 1, { type: 'transfer' }))).status, 400);
    assert.equal((await request(appContext.app).get('/api/transactions?page=0')).status, 400);
    assert.equal((await request(appContext.app).get('/api/transactions?page_size=101')).status, 400);
    assert.equal((await request(appContext.app).get('/api/transactions?page=1%20OR%201=1')).status, 400);
    assert.equal((await request(appContext.app).get('/api/dashboard?today=2026-02-30')).status, 400);
    assert.equal((await request(appContext.app).get('/api/does-not-exist')).status, 404);
  });

  it('prevents duplicate suppliers and contracts, counts refunds once, and prevents historical supplier/project drift', async () => {
    const project = await makeProject();
    const otherProject = await makeProject('项目乙');
    const supplier = await makeSupplier();
    assert.equal((await request(appContext.app).post('/api/suppliers').send({ name: supplier.name })).status, 409);
    const contract = await makeContract(project.id, { number: 'DUP-1', type: 'procurement', supplier_id: supplier.id, amount: 10_000 });
    assert.equal((await request(appContext.app).post('/api/contracts').send({ number: 'DUP-1', name: '另一个', type: 'procurement', counterparty: '乙', amount: 1, sign_date: TODAY, start_date: TODAY, end_date: TODAY, project_id: project.id })).status, 409);
    const payment = await makePayment(contract.id, 5_000);
    const out = await request(appContext.app).post('/api/transactions').send(expense(project.id, 4_000, { contract_id: contract.id, payment_id: payment.id }));
    assert.equal(out.status, 201);
    const refund = await request(appContext.app).post('/api/transactions').send({ ...expense(project.id, 500, { type: 'income', contract_id: contract.id }), category: '其他' });
    assert.equal(refund.status, 201);
    let detail = (await request(appContext.app).get(`/api/suppliers/${supplier.id}`)).body;
    assert.equal(detail.summary.purchase_total, 10_000);
    assert.equal(detail.summary.paid_total, 3_500);
    assert.equal(detail.summary.payable_balance, 6_500);
    assert.equal(detail.transactions.length, 2);
    const drift = await request(appContext.app).put(`/api/contracts/${contract.id}`).send({
      number: 'DUP-1', name: '主体工程合同', type: 'procurement', counterparty: '往来单位', amount: 100_000,
      sign_date: TODAY, start_date: TODAY, end_date: '2027-03-31', project_id: otherProject.id, supplier_id: supplier.id,
    });
    assert.equal(drift.status, 400);
    assert.equal((await request(appContext.app).delete(`/api/suppliers/${supplier.id}`)).status, 409);
    assert.equal((await request(appContext.app).delete(`/api/contracts/${contract.id}`)).status, 409);
    detail = (await request(appContext.app).get(`/api/suppliers/${supplier.id}`)).body;
    assert.equal(detail.transactions.length, 2);
  });

  it('enforces reminder date boundaries and excludes completed contracts', async () => {
    const project = await makeProject();
    const active = await makeContract(project.id, { number: 'BOUNDARY', end_date: '2027-01-01' }); // exactly +30 days
    const dueToday = await makePayment(active.id, 700, 'payable', TODAY);
    await makePayment(active.id, 800, 'receivable', '2026-12-09'); // exactly +7 days
    await makePayment(active.id, 900, 'payable', '2026-12-10'); // outside +7 days
    const overdue = await makePayment(active.id, 1_000, 'receivable', '2026-11-30');
    await request(appContext.app).post('/api/transactions').send(expense(project.id, 100, { contract_id: active.id, payment_id: dueToday.id }));
    const completed = await makeContract(project.id, { number: 'COMPLETE', status: 'completed', end_date: TODAY });
    await makePayment(completed.id, 400, 'payable', TODAY);
    const dashboard = (await request(appContext.app).get(`/api/dashboard?today=${TODAY}`)).body;
    assert.equal(dashboard.reminders.expiring.some((item: { contract_id: number }) => item.contract_id === active.id), true);
    assert.equal(dashboard.reminders.expiring.some((item: { contract_id: number }) => item.contract_id === completed.id), false);
    assert.equal(dashboard.reminders.payable.some((item: { payment_id: number }) => item.payment_id === dueToday.id), true);
    assert.equal(dashboard.reminders.payable.some((item: { date: string }) => item.date === '2026-12-10'), false);
    const receivable = dashboard.reminders.receivable.find((item: { payment_id: number }) => item.payment_id === overdue.id);
    assert.equal(receivable.status, 'overdue');
    assert.equal(receivable.amount, 1_000);
    assert.equal(receivable.date, '2026-11-30');
    assert.equal(receivable.direction, 'receivable');
    assert.equal(dashboard.reminders.receivable.some((item: { date: string }) => item.date === '2026-12-09'), true);
  });

  it('validates upload extension, MIME, magic bytes, size, URL references and serves UUID-named files', async () => {
    const wrongMime = await request(appContext.app).post('/api/uploads').field('kind', 'voucher').attach('file', png, { filename: 'image.png', contentType: 'image/jpeg' });
    assert.equal(wrongMime.status, 415);
    const wrongSignature = await request(appContext.app).post('/api/uploads').field('kind', 'voucher').attach('file', Buffer.from('<html>'), { filename: 'image.png', contentType: 'image/png' });
    assert.equal(wrongSignature.status, 415);
    const pdfVoucher = await request(appContext.app).post('/api/uploads').field('kind', 'voucher').attach('file', Buffer.from('%PDF-1.7\n'), { filename: 'file.pdf', contentType: 'application/pdf' });
    assert.equal(pdfVoucher.status, 415);
    const tooLarge = await request(appContext.app).post('/api/uploads').field('kind', 'contract').attach('file', Buffer.alloc(10 * 1024 * 1024 + 1, 1), { filename: 'large.png', contentType: 'image/png' });
    assert.equal(tooLarge.status, 413);
    const uploaded = await request(appContext.app).post('/api/uploads').field('kind', 'voucher').attach('file', png, { filename: '凭证.png', contentType: 'image/png' });
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
    assert.match(uploaded.body.url, /^\/uploads\/[0-9a-f-]{36}\.png$/);
    assert.equal(uploaded.body.original_name, '凭证.png');
    assert.deepEqual(await readFile(join(directory, 'uploads', uploaded.body.url.split('/').pop()!)), png);
    assert.equal((await request(appContext.app).get(uploaded.body.url)).status, 200);
    const project = await makeProject();
    const badReference = await request(appContext.app).post('/api/transactions').send(expense(project.id, 1, { voucher_url: '/uploads/00000000-0000-4000-8000-000000000000.png' }));
    assert.equal(badReference.status, 400);
    const validReference = await request(appContext.app).post('/api/transactions').send(expense(project.id, 1, { voucher_url: uploaded.body.url }));
    assert.equal(validReference.status, 201);
  });

  it('imports fictional sample data only when explicitly invoked on an empty database', async () => {
    assert.deepEqual(seedDatabase(appContext.db, TODAY), { seeded: true, today: TODAY });
    const before = await request(appContext.app).get('/api/projects');
    assert.equal(before.body.total, 3);
    assert.equal(before.body.items.every((project: { name: string }) => project.name.startsWith('示例·')), true);
    const rerun = seedDatabase(appContext.db, TODAY);
    assert.equal(rerun.seeded, false);
    assert.equal((await request(appContext.app).get('/api/projects')).body.total, 3);
    assert.equal((await request(appContext.app).get(`/api/dashboard?today=${TODAY}`)).body.today, TODAY);
  });

  it('returns complete contract summary and keeps node update bounded by prior settlements', async () => {
    const project = await makeProject();
    const contract = await makeContract(project.id, { type: 'construction', amount: 20_000 });
    const receipt = await makePayment(contract.id, 5_000, 'receivable');
    const incoming = await request(appContext.app).post('/api/transactions').send({ date: TODAY, type: 'income', amount: 2_000, category: '工程款', project_id: project.id, contract_id: contract.id, payment_id: receipt.id });
    assert.equal(incoming.status, 201);
    const rejectedAmount = await request(appContext.app).put(`/api/payments/${receipt.id}`).send({ name: '改小', direction: 'receivable', amount: 1_999, planned_date: TODAY });
    assert.equal(rejectedAmount.status, 400);
    const updated = await request(appContext.app).put(`/api/payments/${receipt.id}`).send({ name: '已调整计划', direction: 'receivable', amount: 6_000, planned_date: '2026-12-05' });
    assert.equal(updated.status, 200);
    const detail = (await request(appContext.app).get(`/api/contracts/${contract.id}`)).body;
    assert.deepEqual(detail.summary, { received: 2_000, paid: 0, receivable_total: 6_000, payable_total: 0, receivable_balance: 4_000, payable_balance: 0 });
    assert.equal((await request(appContext.app).delete(`/api/payments/${receipt.id}`)).status, 409);
    assert.equal((await request(appContext.app).get(`/api/contracts/${contract.id}?unexpected=1`)).status, 400);
  });
});
