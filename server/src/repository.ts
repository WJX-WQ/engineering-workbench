import type { SqliteDatabase } from './db.js';
import { addDays } from './dates.js';
import type { ContractRow, ContractSummary, Payment, PaymentRow, ProjectAnalysis, ProjectRow, Reminder, Summary, Supplier, SupplierRow, TransactionRow } from './models.js';
import { ApiError, categories, safeAmount, sumAmounts } from './validation.js';
import type { ContractInput, ContractQuery, PaymentInput, ProjectInput, SupplierInput, SupplierQuery, TransactionInput, TransactionQuery } from './validation.js';

type Parameter = string | number | null;
type Table = 'projects' | 'suppliers' | 'contracts' | 'contract_payments' | 'transactions';
const transactionSelect = `SELECT t.*, p.name AS project_name, c.name AS contract_name,
  s.name AS supplier_name, cp.name AS payment_name
  FROM transactions t JOIN projects p ON p.id=t.project_id
  LEFT JOIN contracts c ON c.id=t.contract_id
  LEFT JOIN suppliers s ON s.id=COALESCE(t.supplier_id,c.supplier_id)
  LEFT JOIN contract_payments cp ON cp.id=t.payment_id`;
const contractSelect = `SELECT c.*, p.name AS project_name, s.name AS supplier_name
  FROM contracts c JOIN projects p ON p.id=c.project_id
  LEFT JOIN suppliers s ON s.id=c.supplier_id`;

export class Repository {
  constructor(readonly db: SqliteDatabase, readonly today: () => string) {}

  private all<T>(sql: string, params: Parameter[] = []): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  private get<T>(sql: string, params: Parameter[] = []): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  require<T>(table: Table, id: number, related = false): T {
    const row = this.get<T>(`SELECT * FROM ${table} WHERE id=?`, [id]);
    if (!row) throw new ApiError(related ? 400 : 404, related ? '关联记录不存在' : '记录不存在');
    return row;
  }

  private insert(table: Table, input: object): number {
    // Keys originate exclusively in our strict Zod schemas, never from raw requests.
    const record = input as Record<string, Parameter>;
    const columns = Object.keys(record);
    const result = this.db.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(...columns.map(key => record[key]!));
    return Number(result.lastInsertRowid);
  }

  private update(table: Table, id: number, input: object): void {
    const record = input as Record<string, Parameter>;
    const columns = Object.keys(record);
    this.db.prepare(`UPDATE ${table} SET ${columns.map(key => `${key}=?`).join(',')} WHERE id=?`).run(...columns.map(key => record[key]!), id);
  }

  private remove(table: Table, id: number): void {
    this.db.prepare(`DELETE FROM ${table} WHERE id=?`).run(id);
  }

  private exists(sql: string, params: Parameter[]): boolean {
    return Boolean(this.db.prepare(sql).get(...params));
  }

  projects() {
    const items = this.all<ProjectRow>('SELECT * FROM projects ORDER BY id DESC');
    return { items, total: items.length };
  }

  createProject(input: ProjectInput): ProjectRow {
    return this.db.transaction(() => this.require<ProjectRow>('projects', this.insert('projects', input)))();
  }

  updateProject(id: number, input: ProjectInput): ProjectRow {
    return this.db.transaction(() => {
      this.require('projects', id);
      this.update('projects', id, input);
      return this.require<ProjectRow>('projects', id);
    })();
  }

  deleteProject(id: number): void {
    this.db.transaction(() => {
      this.require('projects', id);
      if (this.exists('SELECT 1 FROM contracts WHERE project_id=? UNION ALL SELECT 1 FROM transactions WHERE project_id=? LIMIT 1', [id, id])) {
        throw new ApiError(409, '项目已被合同或流水引用，无法删除');
      }
      this.remove('projects', id);
    })();
  }

  private transactionWhere(query: Partial<TransactionQuery>): { clause: string; params: Parameter[] } {
    const clauses: string[] = [];
    const params: Parameter[] = [];
    for (const key of ['project_id', 'contract_id', 'payment_id', 'category', 'type'] as const) {
      if (query[key] !== undefined) {
        clauses.push(`t.${key}=?`);
        params.push(query[key]!);
      }
    }
    if (query.supplier_id !== undefined) {
      clauses.push('COALESCE(t.supplier_id,c.supplier_id)=?');
      params.push(query.supplier_id);
    }
    if (query.month !== undefined) {
      clauses.push('t.date>=? AND t.date<=?');
      params.push(`${query.month}-01`, `${query.month}-31`);
    }
    return { clause: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', params };
  }

  private summaryFromRows(rows: Array<Pick<TransactionRow, 'type' | 'amount'>>): Summary {
    let income = 0n;
    let expense = 0n;
    for (const row of rows) {
      if (!Number.isSafeInteger(row.amount)) throw new ApiError(500, '数据库包含非安全整数金额');
      if (row.type === 'income') income += BigInt(row.amount);
      else expense += BigInt(row.amount);
    }
    return { income: safeAmount(income), expense: safeAmount(expense), balance: safeAmount(income - expense) };
  }

  private filteredSummary(clause: string, params: Parameter[]): Summary {
    const rows = this.all<Pick<TransactionRow, 'type' | 'amount'>>(`SELECT t.type,t.amount FROM transactions t LEFT JOIN contracts c ON c.id=t.contract_id${clause}`, params);
    return this.summaryFromRows(rows);
  }

  transactions(query: TransactionQuery) {
    const { clause, params } = this.transactionWhere(query);
    const summary = this.filteredSummary(clause, params);
    const total = this.get<{ total: number }>(`SELECT COUNT(*) AS total FROM transactions t LEFT JOIN contracts c ON c.id=t.contract_id${clause}`, params)!.total;
    const offset = (query.page - 1) * query.page_size;
    if (!Number.isSafeInteger(offset)) throw new ApiError(400, '分页范围超出安全整数');
    const items = this.all<TransactionRow>(`${transactionSelect}${clause} ORDER BY t.date DESC,t.id DESC LIMIT ? OFFSET ?`, [...params, query.page_size, offset]);
    return { items, total, summary };
  }

  projectLedger(id: number, query: Omit<TransactionQuery, 'project_id'>) {
    const project = this.require<ProjectRow>('projects', id);
    return { project, ...this.transactions({ ...query, project_id: id }) };
  }

  projectAnalysis(id: number): ProjectAnalysis {
    return this.db.transaction(() => {
      // Four fixed reads share one snapshot; never call the per-contract/node detail methods here.
      const project = this.require<ProjectRow>('projects', id);
      const contracts = this.all<ContractRow>(`${contractSelect} WHERE c.project_id=? ORDER BY c.id DESC`, [id]);
      const payments = this.all<PaymentRow>(`SELECT p.* FROM contract_payments p
        JOIN contracts c ON c.id=p.contract_id WHERE c.project_id=?`, [id]);
      type AnalysisTransaction = Pick<TransactionRow, 'date' | 'type' | 'amount' | 'category' | 'project_id' | 'contract_id' | 'payment_id'>;
      const transactions = this.all<AnalysisTransaction>(`SELECT date,type,amount,category,project_id,contract_id,payment_id FROM transactions
        WHERE project_id=? OR contract_id IN (SELECT id FROM contracts WHERE project_id=?)
        OR payment_id IN (SELECT p.id FROM contract_payments p JOIN contracts c ON c.id=p.contract_id WHERE c.project_id=?)`, [id, id, id]);
      const day = this.today();
      type Totals = { income: bigint; expense: bigint; count: number };
      const totals: Totals = { income: 0n, expense: 0n, count: 0 };
      const monthly = new Map<string, Totals>();
      const expenses = new Map(categories.map(category => [category, { amount: 0n, count: 0 }]));
      const contractTotals = new Map(contracts.map(contract => [contract.id, {
        received: 0n, paid: 0n, pending_receivable: 0n, pending_payable: 0n,
        payment_count: 0, unallocated_count: 0,
      }]));
      const settled = new Map<number, bigint>();
      let unallocatedTransactions = 0;
      for (const transaction of transactions) {
        const amount = sumAmounts([transaction.amount]);
        if (transaction.project_id === id) {
          totals[transaction.type] += amount;
          totals.count++;
          const month = transaction.date.slice(0, 7);
          const monthTotals = monthly.get(month) ?? { income: 0n, expense: 0n, count: 0 };
          monthTotals[transaction.type] += amount;
          monthTotals.count++;
          monthly.set(month, monthTotals);
          if (transaction.type === 'expense') {
            const expense = expenses.get(transaction.category)!;
            expense.amount += amount;
            expense.count++;
          }
          if (transaction.contract_id !== null && transaction.payment_id === null) unallocatedTransactions++;
        }
        const contract = transaction.contract_id === null ? undefined : contractTotals.get(transaction.contract_id);
        if (contract) {
          contract[transaction.type === 'income' ? 'received' : 'paid'] += amount;
          if (transaction.payment_id === null) contract.unallocated_count++;
        }
        if (transaction.payment_id !== null) settled.set(transaction.payment_id, (settled.get(transaction.payment_id) ?? 0n) + amount);
      }
      let receivable = 0n;
      let payable = 0n;
      let overdueReceivable = 0n;
      let overduePayable = 0n;
      let receivableCount = 0;
      let payableCount = 0;
      for (const payment of payments) {
        const contract = contractTotals.get(payment.contract_id)!;
        contract.payment_count++;
        // Recompute from current transactions, not cached status or contract face value.
        const remaining = sumAmounts([payment.amount]) - (settled.get(payment.id) ?? 0n);
        if (remaining <= 0n) continue;
        const overdue = payment.planned_date < day;
        if (payment.direction === 'receivable') {
          receivable += remaining;
          receivableCount++;
          if (overdue) overdueReceivable += remaining;
          contract.pending_receivable += remaining;
        } else {
          payable += remaining;
          payableCount++;
          if (overdue) overduePayable += remaining;
          contract.pending_payable += remaining;
        }
      }
      const summary = (value: Totals): Summary => ({
        income: safeAmount(value.income), expense: safeAmount(value.expense), balance: safeAmount(value.income - value.expense),
      });
      return {
        project,
        summary: summary(totals),
        transaction_count: totals.count,
        expense_categories: categories.map(category => ({ category, amount: safeAmount(expenses.get(category)!.amount), count: expenses.get(category)!.count })),
        monthly: [...monthly].sort(([left], [right]) => left < right ? 1 : left > right ? -1 : 0)
          .map(([month, value]) => ({ month, ...summary(value), count: value.count })),
        pending: {
          receivable: safeAmount(receivable), payable: safeAmount(payable),
          overdue_receivable: safeAmount(overdueReceivable), overdue_payable: safeAmount(overduePayable),
          receivable_count: receivableCount, payable_count: payableCount,
          unscheduled_contracts: contracts.filter(contract => contractTotals.get(contract.id)!.payment_count === 0).length,
          unallocated_transactions: unallocatedTransactions,
        },
        contracts: contracts.map(contract => {
          const value = contractTotals.get(contract.id)!;
          return {
            ...contract,
            received: safeAmount(value.received), paid: safeAmount(value.paid),
            pending_receivable: safeAmount(value.pending_receivable), pending_payable: safeAmount(value.pending_payable),
            payment_count: value.payment_count, unallocated_count: value.unallocated_count,
          };
        }),
      };
    })();
  }

  transaction(id: number): TransactionRow {
    const row = this.get<TransactionRow>(`${transactionSelect} WHERE t.id=?`, [id]);
    if (!row) throw new ApiError(404, '流水不存在');
    return row;
  }

  private normalizeTransaction(input: TransactionInput, excludingId?: number): TransactionInput {
    const result = { ...input };
    this.require('projects', result.project_id, true);
    if (result.payment_id !== null) {
      const payment = this.require<PaymentRow>('contract_payments', result.payment_id, true);
      if (result.contract_id !== null && result.contract_id !== payment.contract_id) throw new ApiError(400, '节点不属于指定合同');
      result.contract_id = payment.contract_id;
      if ((result.type === 'income' ? 'receivable' : 'payable') !== payment.direction) throw new ApiError(400, '节点收付方向与流水不符');
      const settledRows = this.all<{ amount: number }>('SELECT amount FROM transactions WHERE payment_id=? AND id<>?', [payment.id, excludingId ?? -1]);
      const settled = sumAmounts(settledRows.map(row => row.amount));
      if (settled + BigInt(result.amount) > BigInt(payment.amount)) throw new ApiError(400, '该付款节点剩余金额不足');
    }
    if (result.contract_id !== null) {
      const contract = this.require<ContractRow>('contracts', result.contract_id, true);
      if (result.project_id !== contract.project_id) throw new ApiError(400, '流水项目必须与合同项目一致');
      if (contract.supplier_id !== null) {
        if (result.supplier_id !== null && result.supplier_id !== contract.supplier_id) throw new ApiError(400, '流水材料商必须与合同材料商一致');
        result.supplier_id = contract.supplier_id;
      }
    }
    if (result.supplier_id !== null) this.require('suppliers', result.supplier_id, true);
    return result;
  }

  createTransaction(input: TransactionInput): TransactionRow {
    return this.db.transaction(() => {
      const normalized = this.normalizeTransaction(input);
      const id = this.insert('transactions', normalized);
      if (normalized.payment_id !== null) this.syncPayment(normalized.payment_id);
      return this.transaction(id);
    })();
  }

  updateTransaction(id: number, input: TransactionInput): TransactionRow {
    return this.db.transaction(() => {
      const previous = this.require<TransactionRow>('transactions', id);
      const normalized = this.normalizeTransaction(input, id);
      this.update('transactions', id, normalized);
      const affected = new Set([previous.payment_id, normalized.payment_id]);
      for (const paymentId of affected) if (paymentId !== null) this.syncPayment(paymentId);
      return this.transaction(id);
    })();
  }

  deleteTransaction(id: number): void {
    this.db.transaction(() => {
      const previous = this.require<TransactionRow>('transactions', id);
      this.remove('transactions', id);
      if (previous.payment_id !== null) this.syncPayment(previous.payment_id);
    })();
  }

  payment(id: number, day = this.today()): Payment {
    const row = this.require<PaymentRow>('contract_payments', id);
    const transactions = this.all<{ amount: number; date: string }>('SELECT amount,date FROM transactions WHERE payment_id=? ORDER BY date DESC,id DESC', [id]);
    const settled = sumAmounts(transactions.map(tx => tx.amount));
    const remaining = BigInt(row.amount) - settled;
    const complete = remaining <= 0n;
    return {
      ...row,
      settled_amount: safeAmount(settled),
      remaining_amount: safeAmount(remaining),
      actual_date: complete ? transactions[0]?.date ?? null : null,
      status: complete ? (row.direction === 'payable' ? 'paid' : 'received') : row.planned_date < day ? 'overdue' : 'pending',
    };
  }

  private syncPayment(id: number): void {
    const payment = this.payment(id);
    this.db.prepare('UPDATE contract_payments SET status=?,actual_date=? WHERE id=?').run(payment.status, payment.actual_date, id);
  }

  private contractReferences(input: ContractInput): void {
    this.require('projects', input.project_id, true);
    if (input.supplier_id !== null) this.require('suppliers', input.supplier_id, true);
  }

  contracts(query: ContractQuery = {}) {
    const clauses: string[] = [];
    const params: Parameter[] = [];
    if (query.q) {
      clauses.push('(instr(c.name,?)>0 OR instr(c.number,?)>0 OR instr(c.counterparty,?)>0)');
      params.push(query.q, query.q, query.q);
    }
    for (const key of ['type', 'status', 'project_id', 'supplier_id'] as const) {
      if (query[key] !== undefined) { clauses.push(`c.${key}=?`); params.push(query[key]!); }
    }
    const items = this.all<ContractRow>(`${contractSelect}${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''} ORDER BY c.id DESC`, params);
    return { items, total: items.length };
  }

  contract(id: number): ContractRow {
    const row = this.get<ContractRow>(`${contractSelect} WHERE c.id=?`, [id]);
    if (!row) throw new ApiError(404, '合同不存在');
    return row;
  }

  contractDetail(id: number) {
    const contract = this.contract(id);
    const payments = this.all<{ id: number }>('SELECT id FROM contract_payments WHERE contract_id=? ORDER BY planned_date,id', [id]).map(row => this.payment(row.id));
    const transactions = this.all<TransactionRow>(`${transactionSelect} WHERE t.contract_id=? ORDER BY t.date DESC,t.id DESC`, [id]);
    const received = sumAmounts(transactions.filter(tx => tx.type === 'income').map(tx => tx.amount));
    const paid = sumAmounts(transactions.filter(tx => tx.type === 'expense').map(tx => tx.amount));
    let receivable = sumAmounts(payments.filter(payment => payment.direction === 'receivable').map(payment => payment.amount));
    let payable = sumAmounts(payments.filter(payment => payment.direction === 'payable').map(payment => payment.amount));
    if (payments.length === 0) {
      if (contract.type === 'construction') receivable = BigInt(contract.amount);
      else payable = BigInt(contract.amount);
    }
    const summary: ContractSummary = {
      received: safeAmount(received), paid: safeAmount(paid),
      receivable_total: safeAmount(receivable), payable_total: safeAmount(payable),
      receivable_balance: safeAmount(receivable - received), payable_balance: safeAmount(payable - paid),
    };
    return { ...contract, summary, payments, transactions };
  }

  createContract(input: ContractInput): ContractRow {
    return this.db.transaction(() => {
      this.contractReferences(input);
      return this.contract(this.insert('contracts', input));
    })();
  }

  updateContract(id: number, input: ContractInput): ContractRow {
    return this.db.transaction(() => {
      const previous = this.require<ContractRow>('contracts', id);
      this.contractReferences(input);
      if ((previous.project_id !== input.project_id || previous.supplier_id !== input.supplier_id)
        && this.exists('SELECT 1 FROM transactions WHERE contract_id=? OR payment_id IN (SELECT id FROM contract_payments WHERE contract_id=?) LIMIT 1', [id, id])) {
        throw new ApiError(400, '合同已有流水，不能修改项目或材料商；请先修正流水归属');
      }
      this.update('contracts', id, input);
      return this.contract(id);
    })();
  }

  deleteContract(id: number): void {
    this.db.transaction(() => {
      this.require('contracts', id);
      if (this.exists('SELECT 1 FROM transactions WHERE contract_id=? OR payment_id IN (SELECT id FROM contract_payments WHERE contract_id=?) LIMIT 1', [id, id])) {
        throw new ApiError(409, '合同已有流水，无法删除');
      }
      this.db.prepare('DELETE FROM contract_payments WHERE contract_id=?').run(id);
      this.remove('contracts', id);
    })();
  }

  createPayment(contractId: number, input: PaymentInput): Payment {
    return this.db.transaction(() => {
      this.require('contracts', contractId);
      const id = this.insert('contract_payments', { contract_id: contractId, ...input });
      this.syncPayment(id);
      return this.payment(id);
    })();
  }

  updatePayment(id: number, input: PaymentInput): Payment {
    return this.db.transaction(() => {
      const previous = this.require<PaymentRow>('contract_payments', id);
      const transactions = this.all<{ amount: number }>('SELECT amount FROM transactions WHERE payment_id=?', [id]);
      if (transactions.length && input.direction !== previous.direction) throw new ApiError(400, '节点已有流水，不能修改收付方向');
      if (BigInt(input.amount) < sumAmounts(transactions.map(tx => tx.amount))) throw new ApiError(400, '计划金额不能小于已入账金额');
      this.update('contract_payments', id, input);
      this.syncPayment(id);
      return this.payment(id);
    })();
  }

  deletePayment(id: number): void {
    this.db.transaction(() => {
      this.require('contract_payments', id);
      if (this.exists('SELECT 1 FROM transactions WHERE payment_id=? LIMIT 1', [id])) throw new ApiError(409, '节点已有流水，无法删除');
      this.remove('contract_payments', id);
    })();
  }

  private supplierAmounts(id: number): Pick<Supplier, 'purchase_total' | 'paid_total' | 'payable_balance'> {
    const contracts = this.all<{ amount: number }>("SELECT amount FROM contracts WHERE supplier_id=? AND type='procurement'", [id]);
    const transactions = this.all<Pick<TransactionRow, 'type' | 'amount'>>('SELECT t.type,t.amount FROM transactions t LEFT JOIN contracts c ON c.id=t.contract_id WHERE COALESCE(t.supplier_id,c.supplier_id)=?', [id]);
    const purchase = sumAmounts(contracts.map(contract => contract.amount));
    let paid = 0n;
    for (const transaction of transactions) paid += BigInt(transaction.type === 'expense' ? transaction.amount : -transaction.amount);
    return { purchase_total: safeAmount(purchase), paid_total: safeAmount(paid), payable_balance: safeAmount(purchase - paid) };
  }

  suppliers(query: SupplierQuery = {}) {
    const clauses: string[] = [];
    const params: Parameter[] = [];
    if (query.q) {
      clauses.push('(instr(s.name,?)>0 OR instr(s.category,?)>0)');
      params.push(query.q, query.q);
    }
    if (query.category) { clauses.push("instr(',' || s.category || ',', ',' || ? || ',')>0"); params.push(query.category); }
    if (query.status) { clauses.push('s.status=?'); params.push(query.status); }
    if (query.favorite !== undefined) { clauses.push('s.is_favorite=?'); params.push(Number(query.favorite)); }
    const rows = this.all<SupplierRow>(`SELECT s.* FROM suppliers s${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''} ORDER BY s.is_favorite DESC,s.id DESC`, params);
    const items = rows.map(row => ({ ...row, ...this.supplierAmounts(row.id) }));
    return { items, total: items.length };
  }

  supplier(id: number): Supplier {
    return { ...this.require<SupplierRow>('suppliers', id), ...this.supplierAmounts(id) };
  }

  supplierDetail(id: number) {
    const supplier = this.supplier(id);
    const contracts = this.contracts({ supplier_id: id }).items;
    const transactions = this.all<TransactionRow>(`${transactionSelect} WHERE COALESCE(t.supplier_id,c.supplier_id)=? ORDER BY t.date DESC,t.id DESC`, [id]);
    const { purchase_total, paid_total, payable_balance } = supplier;
    return { ...supplier, summary: { purchase_total, paid_total, payable_balance }, contracts, transactions };
  }

  createSupplier(input: SupplierInput): Supplier {
    return this.db.transaction(() => this.supplier(this.insert('suppliers', input)))();
  }

  updateSupplier(id: number, input: SupplierInput): Supplier {
    return this.db.transaction(() => {
      this.require('suppliers', id);
      this.update('suppliers', id, input);
      return this.supplier(id);
    })();
  }

  deleteSupplier(id: number): void {
    this.db.transaction(() => {
      this.require('suppliers', id);
      if (this.exists('SELECT 1 FROM material_prices WHERE supplier_id=? LIMIT 1', [id])) {
        throw new ApiError(409, '材料商已有报价记录，无法删除');
      }
      if (this.exists('SELECT 1 FROM contracts WHERE supplier_id=? UNION ALL SELECT 1 FROM transactions WHERE supplier_id=? LIMIT 1', [id, id])) {
        throw new ApiError(409, '材料商已被合同或流水引用，无法删除');
      }
      this.remove('suppliers', id);
    })();
  }

  dashboard(day = this.today()) {
    const month = day.slice(0, 7);
    const { clause, params } = this.transactionWhere({ month });
    const summary = this.filteredSummary(clause, params);
    const recent_transactions = this.all<TransactionRow>(`${transactionSelect} ORDER BY t.date DESC,t.id DESC LIMIT 5`);
    const expiring = this.all<ContractRow>("SELECT * FROM contracts WHERE status='active' AND end_date>=? AND end_date<=? ORDER BY end_date,id", [day, addDays(day, 30)]).map<Reminder>(contract => ({
      contract_id: contract.id, contract_name: contract.name, counterparty: contract.counterparty,
      amount: contract.amount, date: contract.end_date, status: contract.status,
    }));
    const payable: Reminder[] = [];
    const receivable: Reminder[] = [];
    const rows = this.all<PaymentRow & { contract_name: string; counterparty: string; project_id: number; supplier_id: number | null }>(`SELECT p.*,c.name AS contract_name,c.counterparty,c.project_id,c.supplier_id
      FROM contract_payments p JOIN contracts c ON c.id=p.contract_id
      WHERE c.status='active' AND p.planned_date<=? ORDER BY p.planned_date,p.id`, [addDays(day, 7)]);
    for (const row of rows) {
      const payment = this.payment(row.id, day);
      if (payment.remaining_amount <= 0) continue;
      const reminder: Reminder = {
        contract_id: row.contract_id, contract_name: row.contract_name, counterparty: row.counterparty,
        amount: payment.remaining_amount, date: payment.planned_date, status: payment.status,
        payment_id: row.id, project_id: row.project_id, supplier_id: row.supplier_id, direction: row.direction,
      };
      (row.direction === 'payable' ? payable : receivable).push(reminder);
    }
    return { today: day, month, summary, recent_transactions, reminders: { expiring, payable, receivable }, suppliers: this.suppliers().items };
  }
}
