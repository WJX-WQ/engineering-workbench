import { z } from 'zod';

export const MAX_AMOUNT = 9_000_000_000_000;
export const MAX_SAFE = Number.MAX_SAFE_INTEGER;

export class ApiError extends Error {
  constructor(public status: number, message: string, public details?: unknown) {
    super(message);
    this.name = 'ApiError';
  }
}

export function isRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-')) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export const dateSchema = z.string().refine(isRealDate, '日期必须为真实的 YYYY-MM-DD 日期');
export const monthSchema = z.string().regex(/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/, '月份必须为 YYYY-MM');
const amount = z.number().int().min(1).max(MAX_AMOUNT);
const id = z.number().int().min(1).max(MAX_SAFE);
const optionalId = id.nullish().transform(value => value ?? null);
const text = (max = 2000) => z.string().trim().max(max).default('');
const requiredText = (max: number) => z.string().trim().min(1).max(max);
const uploadUrl = z.string().regex(/^\/uploads\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(png|jpg|webp|pdf)$/, '附件必须使用本服务生成的上传地址').nullish().transform(value => value ?? null);
export const transactionTypes = ['income', 'expense'] as const;
export const contractTypes = ['construction', 'procurement', 'subcontract', 'lease'] as const;
export const categories = ['工程款', '材料款', '人工费', '办公费', '其他'] as const;
export const directions = ['receivable', 'payable'] as const;

export const projectSchema = z.object({
  name: requiredText(120),
  location: text(500),
  status: z.enum(['active', 'completed']).default('active'),
  note: text(10_000),
}).strict();

export const supplierSchema = z.object({
  name: requiredText(120),
  category: text(500).transform(value => [...new Set(value.split(',').map(part => part.trim()).filter(Boolean))].join(',')),
  contact: text(120),
  phone: text(80),
  address: text(500),
  tax_no: text(120),
  bank_account: text(200),
  status: z.enum(['active', 'paused']).default('active'),
  note: text(10_000),
  is_favorite: z.union([z.literal(0), z.literal(1)]).default(1),
}).strict();

export const contractSchema = z.object({
  number: requiredText(80),
  name: requiredText(160),
  type: z.enum(contractTypes),
  counterparty: requiredText(200),
  party_a: text(200),
  party_b: text(200),
  amount,
  sign_date: dateSchema,
  start_date: dateSchema,
  end_date: dateSchema,
  status: z.enum(['active', 'completed', 'terminated']).default('active'),
  project_id: id,
  supplier_id: optionalId,
  attachment_url: uploadUrl,
  note: text(10_000),
}).strict().refine(value => value.end_date >= value.start_date, {
  message: '合同结束日期不能早于开始日期', path: ['end_date'],
});

export const paymentSchema = z.object({
  name: text(160),
  direction: z.enum(directions),
  amount,
  planned_date: dateSchema,
}).strict();

export const transactionSchema = z.object({
  date: dateSchema,
  type: z.enum(transactionTypes),
  amount,
  category: z.enum(categories),
  project_id: id,
  contract_id: optionalId,
  supplier_id: optionalId,
  payment_id: optionalId,
  counterparty: text(200),
  note: text(10_000),
  voucher_url: uploadUrl,
}).strict();

const positiveQueryInteger = z.string().regex(/^[1-9]\d*$/).transform(Number).refine(Number.isSafeInteger, '必须为安全的正整数');
export const pathIdSchema = positiveQueryInteger;
const paging = {
  page: positiveQueryInteger.default(1),
  page_size: positiveQueryInteger.refine(value => value <= 100, '每页最多 100 条').default(50),
};
const transactionFilters = {
  project_id: positiveQueryInteger.optional(),
  contract_id: positiveQueryInteger.optional(),
  supplier_id: positiveQueryInteger.optional(),
  payment_id: positiveQueryInteger.optional(),
  category: z.enum(categories).optional(),
  month: monthSchema.optional(),
  type: z.enum(transactionTypes).optional(),
  ...paging,
};
export const transactionQuerySchema = z.object(transactionFilters).strict();
export const ledgerQuerySchema = z.object({ month: monthSchema.optional(), category: z.enum(categories).optional(), ...paging }).strict();
export const contractQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  type: z.enum(contractTypes).optional(),
  status: z.enum(['active', 'completed', 'terminated']).optional(),
  project_id: positiveQueryInteger.optional(),
  supplier_id: positiveQueryInteger.optional(),
}).strict();
export const supplierQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  category: z.string().trim().min(1).max(500).optional(),
  status: z.enum(['active', 'paused']).optional(),
  favorite: z.enum(['0', '1']).optional(),
}).strict();
export const dashboardQuerySchema = z.object({ today: dateSchema.optional() }).strict();
export const emptyQuerySchema = z.object({}).strict();
export const uploadSchema = z.object({ kind: z.enum(['voucher', 'contract']) }).strict();

export type ProjectInput = z.infer<typeof projectSchema>;
export type SupplierInput = z.infer<typeof supplierSchema>;
export type ContractInput = z.infer<typeof contractSchema>;
export type PaymentInput = z.infer<typeof paymentSchema>;
export type TransactionInput = z.infer<typeof transactionSchema>;
export type TransactionQuery = z.infer<typeof transactionQuerySchema>;
export type ContractQuery = z.infer<typeof contractQuerySchema>;
export type SupplierQuery = z.infer<typeof supplierQuerySchema>;

export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ApiError(400, '请求参数无效', result.error.issues.map(issue => ({
      path: issue.path.join('.'), message: issue.message,
    })));
  }
  return result.data;
}

/** Never let a large SQLite/JS aggregate silently round an integer-cent value. */
export function safeAmount(value: bigint): number {
  if (value > BigInt(MAX_SAFE) || value < -BigInt(MAX_SAFE)) {
    throw new ApiError(409, '汇总金额超出安全整数范围，请缩小查询范围');
  }
  return Number(value);
}

export function sumAmounts(values: Iterable<number>): bigint {
  let result = 0n;
  for (const value of values) {
    if (!Number.isSafeInteger(value)) throw new ApiError(500, '数据库包含非安全整数金额');
    result += BigInt(value);
  }
  return result;
}
