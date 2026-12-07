import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { openDatabase } from './db.js';
import type { SqliteDatabase } from './db.js';
import { addDays, businessToday, createToday } from './dates.js';
import { Repository } from './repository.js';
import { contractSchema, parse, paymentSchema, projectSchema, supplierSchema, transactionSchema } from './validation.js';

export interface SeedOptions { dbPath?: string; today?: string }

/** Explicit opt-in only. Any existing business row causes the entire seed to be skipped. */
export function seedDatabase(db: SqliteDatabase, day = businessToday('Asia/Shanghai')): { seeded: boolean; today: string; reason?: string } {
  const today = createToday('Asia/Shanghai', day);
  today();
  const repository = new Repository(db, today);
  return db.transaction(() => {
    const nonEmpty = db.prepare(`SELECT 1 FROM projects UNION ALL SELECT 1 FROM suppliers
      UNION ALL SELECT 1 FROM contracts UNION ALL SELECT 1 FROM contract_payments
      UNION ALL SELECT 1 FROM transactions LIMIT 1`).get();
    if (nonEmpty) return { seeded: false, today: day, reason: '数据库已有业务数据，未导入示例' };
    const note = '虚构示例，仅供体验；请勿用于真实结算。';
    const project = repository.createProject(parse(projectSchema, { name: '示例·云麓智慧产业园', location: '上海市 · 浦东新区', note }));
    const secondProject = repository.createProject(parse(projectSchema, { name: '示例·滨江更新工程', location: '上海市 · 杨浦区', note }));
    repository.createProject(parse(projectSchema, { name: '示例·书院配套改造', location: '上海市 · 徐汇区', status: 'completed', note }));
    const steel = repository.createSupplier(parse(supplierSchema, { name: '示例·远成钢材', category: '钢材,型材', contact: '陈先生（虚构）', phone: '13800000001', address: '示例建材市场 A 区', note }));
    const concrete = repository.createSupplier(parse(supplierSchema, { name: '示例·合源商砼', category: '混凝土,砂石', contact: '吴女士（虚构）', phone: '13800000002', note }));
    const hardware = repository.createSupplier(parse(supplierSchema, { name: '示例·禾木五金', category: '五金,工具', contact: '李先生（虚构）', phone: '13800000003', note }));
    repository.createSupplier(parse(supplierSchema, { name: '示例·青禾机电', category: '机电,电缆', contact: '赵女士（虚构）', phone: '13800000004', note }));
    repository.createSupplier(parse(supplierSchema, { name: '示例·安合租赁', category: '设备租赁', status: 'paused', is_favorite: 0, note }));
    const base = { sign_date: addDays(day, -90), start_date: addDays(day, -60), end_date: addDays(day, 80), party_a: '示例建设单位', party_b: '示例工程团队', note };
    const construction = repository.createContract(parse(contractSchema, { ...base, number: 'DEMO-SG-001', name: '产业园一期施工合同（示例）', type: 'construction', counterparty: '示例云麓建设', amount: 365_000_000, project_id: project.id }));
    const steelContract = repository.createContract(parse(contractSchema, { ...base, number: 'DEMO-CG-001', name: '主体钢材采购（示例）', type: 'procurement', counterparty: steel.name, amount: 52_000_000, project_id: project.id, supplier_id: steel.id, end_date: addDays(day, 14) }));
    const concreteContract = repository.createContract(parse(contractSchema, { ...base, number: 'DEMO-CG-002', name: '基础混凝土供应（示例）', type: 'procurement', counterparty: concrete.name, amount: 36_800_000, project_id: project.id, supplier_id: concrete.id, end_date: addDays(day, 30) }));
    const secondConstruction = repository.createContract(parse(contractSchema, { ...base, number: 'DEMO-SG-002', name: '滨江公共空间改造（示例）', type: 'construction', counterparty: '示例滨江发展', amount: 128_000_000, project_id: secondProject.id, end_date: addDays(day, 25) }));
    repository.createContract(parse(contractSchema, { ...base, number: 'DEMO-FB-001', name: '景观劳务分包（示例）', type: 'subcontract', counterparty: '示例景观团队', amount: 18_500_000, project_id: secondProject.id, end_date: addDays(day, 60) }));
    const payment = (contractId: number, name: string, direction: 'receivable' | 'payable', amount: number, offset: number) => repository.createPayment(contractId, parse(paymentSchema, { name, direction, amount, planned_date: addDays(day, offset) }));
    const firstReceipt = payment(construction.id, '首期工程进度款', 'receivable', 48_000_000, -15);
    payment(construction.id, '本期工程进度款', 'receivable', 36_500_000, 5);
    const steelPayment = payment(steelContract.id, '第二批钢材到货款', 'payable', 26_000_000, 3);
    const concretePayment = payment(concreteContract.id, '商砼月度结算', 'payable', 18_400_000, -2);
    payment(secondConstruction.id, '滨江工程节点款', 'receivable', 25_000_000, 7);
    const tx = (input: object) => repository.createTransaction(parse(transactionSchema, { date: day, project_id: project.id, note, ...input }));
    tx({ type: 'income', amount: 48_000_000, category: '工程款', payment_id: firstReceipt.id, counterparty: construction.counterparty, date: addDays(day, -5) });
    tx({ type: 'expense', amount: 18_600_000, category: '材料款', payment_id: steelPayment.id, counterparty: steel.name, date: day });
    tx({ type: 'expense', amount: 8_000_000, category: '材料款', payment_id: concretePayment.id, counterparty: concrete.name, date: addDays(day, -1) });
    tx({ type: 'income', amount: 6_000_000, category: '工程款', project_id: secondProject.id, contract_id: secondConstruction.id, counterparty: secondConstruction.counterparty });
    tx({ type: 'expense', amount: 2_850_000, category: '人工费', counterparty: '示例施工班组', date: addDays(day, -2) });
    tx({ type: 'expense', amount: 186_000, category: '材料款', supplier_id: hardware.id, counterparty: hardware.name, date: addDays(day, -3) });
    tx({ type: 'income', amount: 60_000, category: '材料款', supplier_id: hardware.id, counterparty: hardware.name, note: `${note} 退货退款。`, date: addDays(day, -1) });
    tx({ type: 'expense', amount: 68_000, category: '办公费', counterparty: '示例办公用品商', date: day });
    return { seeded: true, today: day };
  })();
}

export function seedDemo(options: SeedOptions = {}) {
  const db = openDatabase(options.dbPath);
  try { return seedDatabase(db, options.today); }
  finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { console.log(seedDemo()); }
  catch (error) { console.error('[seed] 导入失败', error); process.exitCode = 1; }
}
