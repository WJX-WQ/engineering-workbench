import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../server/src/app.ts';

test('验收：流水改挂节点、退款与删除会同时更新合同、材料商及项目账本', async (context) => {
  const { app, db } = createApp({ dbPath: ':memory:', uploadDir: 'test-results/acceptance-uploads', today: '2026-12-02' });
  context.after(() => db.close());
  const api = request(app);
  const project = (await api.post('/api/projects').send({ name: '隔离验收项目' }).expect(201)).body;
  const supplier = (await api.post('/api/suppliers').send({ name: '隔离验收材料商', category: '钢筋' }).expect(201)).body;
  const contract = (await api.post('/api/contracts').send({ name: '材料采购合同', number: 'ACCEPT-001', type: 'procurement', project_id: project.id, supplier_id: supplier.id, counterparty: '隔离验收材料商', amount: 10000, sign_date: '2026-11-01', start_date: '2026-11-01', end_date: '2026-12-20' }).expect(201)).body;
  const first = (await api.post(`/api/contracts/${contract.id}/payments`).send({ name: '首款', direction: 'payable', amount: 6000, planned_date: '2026-12-01' }).expect(201)).body;
  const second = (await api.post(`/api/contracts/${contract.id}/payments`).send({ name: '尾款', direction: 'payable', amount: 4000, planned_date: '2026-12-05' }).expect(201)).body;
  const linkedInput = { date: '2026-12-02', project_id: project.id, contract_id: contract.id, payment_id: first.id, type: 'expense', amount: 2000, category: '材料款' };
  const linked = (await api.post('/api/transactions').send(linkedInput).expect(201)).body;
  assert.equal(linked.supplier_id, supplier.id, '合同材料商必须自动归属到流水');
  await api.post('/api/transactions').send({ date: '2026-12-02', project_id: project.id, supplier_id: supplier.id, type: 'expense', amount: 1000, category: '材料款' }).expect(201);
  await api.post('/api/transactions').send({ date: '2026-12-02', project_id: project.id, supplier_id: supplier.id, type: 'income', amount: 100, category: '材料款', note: '退料款' }).expect(201);
  let supplierDetail = (await api.get(`/api/suppliers/${supplier.id}`).expect(200)).body;
  assert.deepEqual(supplierDetail.summary, { purchase_total: 10000, paid_total: 2900, payable_balance: 7100 });

  await api.put(`/api/transactions/${linked.id}`).send({ ...linkedInput, amount: 4000, payment_id: second.id }).expect(200);
  let contractDetail = (await api.get(`/api/contracts/${contract.id}`).expect(200)).body;
  assert.deepEqual(contractDetail.payments.map((value: { id: number; status: string; remaining_amount: number; actual_date: string | null }) => [value.id, value.status, value.remaining_amount, value.actual_date]), [[first.id, 'overdue', 6000, null], [second.id, 'paid', 0, '2026-12-02']]);
  assert.equal(contractDetail.summary.paid, 4000);
  supplierDetail = (await api.get(`/api/suppliers/${supplier.id}`).expect(200)).body;
  assert.deepEqual(supplierDetail.summary, { purchase_total: 10000, paid_total: 4900, payable_balance: 5100 });
  const paginated = (await api.get(`/api/transactions?project_id=${project.id}&category=${encodeURIComponent('材料款')}&month=2026-12&page_size=1`).expect(200)).body;
  assert.equal(paginated.items.length, 1);
  assert.equal(paginated.total, 3);
  assert.deepEqual(paginated.summary, { income: 100, expense: 5000, balance: -4900 }, '汇总必须覆盖整个筛选结果而非当前页');
  const ledger = (await api.get(`/api/projects/${project.id}/ledger?month=2026-12`).expect(200)).body;
  assert.deepEqual(ledger.summary, paginated.summary);
  await api.delete(`/api/payments/${second.id}`).expect(409);

  await api.delete(`/api/transactions/${linked.id}`).expect(204);
  contractDetail = (await api.get(`/api/contracts/${contract.id}`).expect(200)).body;
  assert.equal(contractDetail.summary.paid, 0);
  assert.equal(contractDetail.payments.find((value: { id: number }) => value.id === second.id).remaining_amount, 4000);
  supplierDetail = (await api.get(`/api/suppliers/${supplier.id}`).expect(200)).body;
  assert.deepEqual(supplierDetail.summary, { purchase_total: 10000, paid_total: 900, payable_balance: 9100 });
  const dashboard = (await api.get('/api/dashboard').expect(200)).body;
  assert.equal(dashboard.reminders.payable.length, 2);
  assert.equal(dashboard.reminders.expiring.length, 1);
});
