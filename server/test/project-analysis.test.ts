import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import type { ContractRow, Payment, ProjectAnalysis, ProjectRow, TransactionRow } from '../src/models.js';
import { categories, MAX_AMOUNT, MAX_SAFE } from '../src/validation.js';

const TODAY = '2026-12-06';
let directory: string;
let context: ReturnType<typeof createApp>;
let contractNumber: number;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'workbench-project-analysis-'));
  context = createApp({
    dbPath: ':memory:', uploadDir: join(directory, 'uploads'), clientDist: join(directory, 'client'),
    remoteBackupDir: join(directory, 'remote'), today: TODAY,
  });
  contractNumber = 0;
});
afterEach(async () => {
  context?.db.close();
  // Cleanup is restricted to this test's newly created, verified temporary directory.
  assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
  assert(basename(directory).startsWith('workbench-project-analysis-'));
  await rm(directory, { recursive: true, force: true });
});

async function project(name = '分析项目'): Promise<ProjectRow> {
  const response = await request(context.app).post('/api/projects').send({ name });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body;
}
async function contract(projectId: number, extra: Record<string, unknown> = {}): Promise<ContractRow> {
  const response = await request(context.app).post('/api/contracts').send({
    number: `ANALYSIS-${++contractNumber}`, name: `分析合同${contractNumber}`, type: 'construction',
    counterparty: '分析往来单位', amount: 900_001, sign_date: TODAY, start_date: TODAY,
    end_date: '2027-12-31', project_id: projectId, ...extra,
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body;
}
async function payment(contractId: number, amount: number, direction = 'receivable', plannedDate = '2026-12-05'): Promise<Payment> {
  const response = await request(context.app).post(`/api/contracts/${contractId}/payments`).send({
    name: '分析节点', direction, amount, planned_date: plannedDate,
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body;
}
function transactionInput(projectId: number, amount: number, extra: Record<string, unknown> = {}) {
  return { date: TODAY, type: 'expense', amount, category: '材料款', project_id: projectId, ...extra };
}
async function transaction(projectId: number, amount: number, extra: Record<string, unknown> = {}): Promise<TransactionRow> {
  const response = await request(context.app).post('/api/transactions').send(transactionInput(projectId, amount, extra));
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body;
}
async function analysis(projectId: number): Promise<ProjectAnalysis> {
  const response = await request(context.app).get(`/api/projects/${projectId}/analysis`);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body;
}
function emptyCategories() { return categories.map(category => ({ category, amount: 0, count: 0 })); }
function insertTransactions(projectId: number, amounts: number[], extra: { contractId?: number; type?: string } = {}) {
  const insert = context.db.prepare(`INSERT INTO transactions
    (date,type,amount,category,project_id,contract_id) VALUES (?, ?, ?, '材料款', ?, ?)`);
  context.db.transaction(() => {
    for (const amount of amounts) insert.run(TODAY, extra.type ?? 'expense', amount, projectId, extra.contractId ?? null);
  })();
}
function boundaryAmounts(): number[] {
  const maximum = BigInt(MAX_SAFE);
  const perRow = BigInt(MAX_AMOUNT);
  return [...Array(Number(maximum / perRow)).fill(MAX_AMOUNT), Number(maximum % perRow)];
}

describe('project analysis', () => {
  it('returns the exact empty schema and rejects every query parameter, invalid id, and missing project', async () => {
    const p = await project();
    assert.deepEqual(await analysis(p.id), {
      project: p, summary: { income: 0, expense: 0, balance: 0 }, transaction_count: 0,
      expense_categories: emptyCategories(), monthly: [],
      pending: {
        receivable: 0, payable: 0, overdue_receivable: 0, overdue_payable: 0,
        receivable_count: 0, payable_count: 0, unscheduled_contracts: 0, unallocated_transactions: 0,
      }, contracts: [],
    });
    for (const query of ['month=2026-12', 'page=1', 'project_id=1', 'today=2026-12-05', 'unknown=', 'month=2026-12&month=2026-11']) {
      const response = await request(context.app).get(`/api/projects/${p.id}/analysis?${query}`);
      assert.equal(response.status, 400, query);
      assert.equal(response.body.error, '请求参数无效');
    }
    for (const invalid of ['0', '-1', '1.5', '01', '9007199254740992', 'invalid']) {
      assert.equal((await request(context.app).get(`/api/projects/${invalid}/analysis`)).status, 400, invalid);
    }
    assert.equal((await request(context.app).get('/api/projects/999999/analysis')).status, 404);
  });

  it('aggregates all rows beyond a ledger page, exact cents and only occupied months with project isolation', async () => {
    const p = await project();
    const other = await project('另一个项目');
    for (let amount = 1; amount <= 25; amount++) await transaction(p.id, amount);
    await transaction(p.id, 101, { type: 'income', category: '材料款' });
    await transaction(p.id, 3, { category: '人工费', date: '2026-11-30' });
    await transaction(p.id, 7, { type: 'income', category: '工程款', date: '2027-01-01' });
    await transaction(p.id, 2, { category: '办公费', date: '2025-02-28' });
    await transaction(p.id, 5, { category: '其他', date: '2026-11-01' });
    await transaction(other.id, 999_999, { type: 'income', date: '2024-01-01' });
    const page = await request(context.app).get(`/api/projects/${p.id}/ledger?page_size=20`);
    assert.equal(page.body.items.length, 20);
    const result = await analysis(p.id);
    assert.deepEqual(result.project, p);
    assert.equal(result.transaction_count, 30);
    assert.deepEqual(result.summary, { income: 108, expense: 335, balance: -227 });
    assert.deepEqual(result.expense_categories, [
      { category: '工程款', amount: 0, count: 0 }, { category: '材料款', amount: 325, count: 25 },
      { category: '人工费', amount: 3, count: 1 }, { category: '办公费', amount: 2, count: 1 },
      { category: '其他', amount: 5, count: 1 },
    ]);
    assert.deepEqual(result.monthly, [
      { month: '2027-01', income: 7, expense: 0, balance: 7, count: 1 },
      { month: '2026-12', income: 101, expense: 325, balance: -224, count: 26 },
      { month: '2026-11', income: 0, expense: 8, balance: -8, count: 2 },
      { month: '2025-02', income: 0, expense: 2, balance: -2, count: 1 },
    ]);
    assert.equal(result.pending.unallocated_transactions, 0);
    assert.deepEqual(result.contracts, []);
  });

  it('uses positive node remaining across every contract status, no face-value fallback, and all contract actuals', async () => {
    const p = await project();
    const other = await project('隔离项目');
    const supplier = (await request(context.app).post('/api/suppliers').send({ name: '分析材料商' }).expect(201)).body;
    const active = await contract(p.id, { supplier_id: supplier.id });
    const completed = await contract(p.id, { status: 'completed', type: 'procurement' });
    const terminated = await contract(p.id, { status: 'terminated', type: 'subcontract' });
    const noNodes = await contract(p.id);
    const noNodesPayable = await contract(p.id, { type: 'lease' });
    const overdueReceipt = await payment(active.id, 1_001);
    const dueToday = await payment(active.id, 100, 'receivable', TODAY);
    const fullyPaid = await payment(active.id, 203, 'payable', '2026-12-07');
    const completedPay = await payment(completed.id, 1_001, 'payable');
    const terminatedPay = await payment(terminated.id, 507, 'payable');
    const fullyReceived = await payment(terminated.id, 11);
    await transaction(p.id, 333, { type: 'income', payment_id: overdueReceipt.id });
    await transaction(p.id, 1, { type: 'income', payment_id: dueToday.id });
    await transaction(p.id, 203, { payment_id: fullyPaid.id });
    await transaction(p.id, 2, { payment_id: completedPay.id });
    await transaction(p.id, 7, { payment_id: terminatedPay.id });
    await transaction(p.id, 11, { type: 'income', payment_id: fullyReceived.id });
    await transaction(p.id, 19, { type: 'income', contract_id: noNodes.id });
    await transaction(p.id, 23, { contract_id: noNodes.id });
    await transaction(p.id, 5, { type: 'income', contract_id: active.id });
    await transaction(p.id, 3, { contract_id: active.id });
    await transaction(p.id, 41, { type: 'income' });
    const unrelated = await contract(other.id);
    await payment(unrelated.id, 777_777);
    await transaction(other.id, 555_555, { type: 'income', contract_id: unrelated.id });
    // Deliberately stale cached status must not hide a node with a positive current remaining balance.
    context.db.prepare("UPDATE contract_payments SET status='paid', actual_date=? WHERE id=?").run(TODAY, completedPay.id);
    context.db.prepare("UPDATE contract_payments SET status='received', actual_date=? WHERE id=?").run(TODAY, overdueReceipt.id);
    const result = await analysis(p.id);
    assert.deepEqual(result.summary, { income: 410, expense: 238, balance: 172 });
    assert.equal(result.transaction_count, 11);
    assert.deepEqual(result.pending, {
      receivable: 767, payable: 1_499, overdue_receivable: 668, overdue_payable: 1_499,
      receivable_count: 2, payable_count: 2, unscheduled_contracts: 2, unallocated_transactions: 4,
    });
    assert.deepEqual(result.contracts, [
      { ...noNodesPayable, received: 0, paid: 0, pending_receivable: 0, pending_payable: 0, payment_count: 0, unallocated_count: 0 },
      { ...noNodes, received: 19, paid: 23, pending_receivable: 0, pending_payable: 0, payment_count: 0, unallocated_count: 2 },
      { ...terminated, received: 11, paid: 7, pending_receivable: 0, pending_payable: 500, payment_count: 2, unallocated_count: 0 },
      { ...completed, received: 0, paid: 2, pending_receivable: 0, pending_payable: 999, payment_count: 1, unallocated_count: 0 },
      { ...active, received: 339, paid: 206, pending_receivable: 767, pending_payable: 0, payment_count: 3, unallocated_count: 2 },
    ]);
    assert.equal(result.contracts.at(-1)?.supplier_name, supplier.name);
    assert(result.contracts.every(item => item.project_name === p.name));
    assert.equal(result.contracts[0]?.supplier_name, null);
  });

  it('recomputes after partial settlement, transaction edit/delete/reallocation, and node edit/delete', async () => {
    const p = await project();
    const c = await contract(p.id);
    const node = await payment(c.id, 1_001);
    const first = await transaction(p.id, 101, { type: 'income', payment_id: node.id });
    const second = await transaction(p.id, 202, { type: 'income', payment_id: node.id });
    let result = await analysis(p.id);
    assert.equal(result.pending.receivable, 698);
    assert.equal(result.contracts[0]?.received, 303);
    await request(context.app).put(`/api/transactions/${first.id}`)
      .send(transactionInput(p.id, 111, { type: 'income', payment_id: node.id })).expect(200);
    result = await analysis(p.id);
    assert.equal(result.pending.receivable, 688);
    assert.equal(result.summary.income, 313);
    await request(context.app).delete(`/api/transactions/${second.id}`).expect(204);
    result = await analysis(p.id);
    assert.equal(result.pending.receivable, 890);
    assert.equal(result.transaction_count, 1);
    assert.equal(result.contracts[0]?.received, 111);
    await request(context.app).put(`/api/transactions/${first.id}`)
      .send(transactionInput(p.id, 111, { type: 'income', contract_id: c.id, payment_id: null })).expect(200);
    result = await analysis(p.id);
    assert.equal(result.pending.receivable, 1_001);
    assert.equal(result.pending.unallocated_transactions, 1);
    assert.equal(result.contracts[0]?.unallocated_count, 1);
    await request(context.app).put(`/api/payments/${node.id}`)
      .send({ name: '调整节点', amount: 1_501, direction: 'receivable', planned_date: TODAY }).expect(200);
    result = await analysis(p.id);
    assert.equal(result.pending.receivable, 1_501);
    assert.equal(result.pending.overdue_receivable, 0);
    assert.equal(result.pending.receivable_count, 1);
    await request(context.app).delete(`/api/payments/${node.id}`).expect(204);
    result = await analysis(p.id);
    assert.equal(result.pending.receivable, 0);
    assert.equal(result.pending.receivable_count, 0);
    assert.equal(result.pending.unscheduled_contracts, 1);
    assert.equal(result.contracts[0]?.received, 111);
    assert.equal(result.contracts[0]?.payment_count, 0);
  });

  it('always performs four reads regardless of contract/node count and keeps project and contract scopes distinct', async () => {
    const p = await project();
    const other = await project('导入数据归属项目');
    const original = context.db.prepare;
    const selects: string[] = [];
    context.db.prepare = function (sql: string) {
      if (/^\s*SELECT\b/i.test(sql)) selects.push(sql);
      return original.call(context.db, sql);
    } as typeof context.db.prepare;
    try {
      await analysis(p.id);
      assert.equal(selects.length, 4);
      for (let i = 0; i < 24; i++) {
        const c = await contract(p.id);
        await payment(c.id, 10, 'receivable');
        await payment(c.id, 20, 'payable');
      }
      const c = await contract(p.id);
      const node = await payment(c.id, 19);
      // Imported rows can be inconsistent without violating SQLite FKs. Contract actuals and
      // payment settlements still use all their linked rows; project actuals stay project-scoped.
      insertTransactions(other.id, [3], { contractId: c.id, type: 'income' });
      context.db.prepare(`INSERT INTO transactions (date,type,amount,category,project_id,payment_id)
        VALUES (?, 'income', 7, '工程款', ?, ?)`).run(TODAY, other.id, node.id);
      selects.length = 0;
      const result = await analysis(p.id);
      assert.equal(selects.length, 4);
      assert.equal(result.contracts.length, 25);
      assert.equal(result.transaction_count, 0);
      assert.deepEqual(result.summary, { income: 0, expense: 0, balance: 0 });
      assert.equal(result.pending.receivable, 24 * 10 + 12);
      assert.equal(result.pending.payable, 24 * 20);
      assert.equal(result.pending.unallocated_transactions, 0);
      assert.equal(result.contracts[0]?.received, 3);
      assert.equal(result.contracts[0]?.unallocated_count, 1);
      assert.equal(result.contracts[0]?.pending_receivable, 12);
    } finally { context.db.prepare = original; }
  });

  it('preserves the maximum safe cent total exactly and rejects overflow instead of rounding', async () => {
    const p = await project();
    insertTransactions(p.id, boundaryAmounts());
    const result = await analysis(p.id);
    assert.equal(result.summary.expense, MAX_SAFE);
    assert.equal(result.summary.balance, -MAX_SAFE);
    assert.equal(result.expense_categories[1]?.amount, MAX_SAFE);
    assert.equal(result.monthly[0]?.expense, MAX_SAFE);
    assert.equal(result.transaction_count, boundaryAmounts().length);
    insertTransactions(p.id, [1]);
    const overflow = await request(context.app).get(`/api/projects/${p.id}/analysis`);
    assert.equal(overflow.status, 409);
    assert.match(overflow.body.error, /安全整数/);
  });

  it('safely sums node pending and contract actuals without SQLite/JS floating aggregates', async () => {
    const p = await project();
    const c = await contract(p.id, { status: 'terminated' });
    const insert = context.db.prepare(`INSERT INTO contract_payments (contract_id,direction,amount,planned_date)
      VALUES (?, 'payable', ?, '2026-12-05')`);
    context.db.transaction(() => {
      for (const amount of boundaryAmounts()) insert.run(c.id, amount);
    })();
    const result = await analysis(p.id);
    assert.equal(result.pending.payable, MAX_SAFE);
    assert.equal(result.pending.overdue_payable, MAX_SAFE);
    assert.equal(result.contracts[0]?.pending_payable, MAX_SAFE);
    insert.run(c.id, 1);
    assert.equal((await request(context.app).get(`/api/projects/${p.id}/analysis`)).status, 409);
    context.db.prepare('DELETE FROM contract_payments WHERE contract_id=?').run(c.id);
    const other = await project('合同流水归属异常');
    insertTransactions(other.id, boundaryAmounts(), { contractId: c.id, type: 'income' });
    const actual = await analysis(p.id);
    assert.equal(actual.summary.income, 0);
    assert.equal(actual.contracts[0]?.received, MAX_SAFE);
    insertTransactions(other.id, [1], { contractId: c.id, type: 'income' });
    const overflow = await request(context.app).get(`/api/projects/${p.id}/analysis`);
    assert.equal(overflow.status, 409);
    assert.match(overflow.body.error, /安全整数/);
  });
});
