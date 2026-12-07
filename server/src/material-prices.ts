import { z } from 'zod';
import type { SqliteDatabase } from './db.js';
import { dateSchema, MAX_AMOUNT, ApiError } from './validation.js';

const idValue = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const positiveIntegerQuery = z.string().regex(/^[1-9]\d*$/).transform(Number).refine(Number.isSafeInteger, '必须为安全的正整数');
const nonnegativeIntegerQuery = z.string().regex(/^(?:0|[1-9]\d*)$/).transform(Number)
  .refine(Number.isSafeInteger, '必须为安全范围内的整数');
const priceQuery = nonnegativeIntegerQuery.refine(value => value <= MAX_AMOUNT, '价格超出允许范围');
const trimmedDate = z.string().trim().pipe(dateSchema);
const boundedSearch = (max: number) => z.string().trim().min(1).max(max);
const optionalText = (max: number) => z.string().trim().max(max).default('');

export const materialPriceInputSchema = z.object({
  supplier_id: idValue,
  material_name: z.string().trim().min(1).max(160),
  category: optionalText(120),
  specification: optionalText(160),
  brand: optionalText(120),
  unit: z.string().trim().min(1).max(40),
  unit_price: z.number().int().min(1).max(MAX_AMOUNT),
  quote_date: trimmedDate,
  tax_status: z.enum(['included', 'excluded', 'unspecified']).default('unspecified'),
  notes: optionalText(10_000),
}).strict();

export const materialPriceQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  supplier_id: positiveIntegerQuery.optional(),
  category: boundedSearch(120).optional(),
  specification: boundedSearch(160).optional(),
  brand: boundedSearch(120).optional(),
  unit: boundedSearch(40).optional(),
  tax_status: z.enum(['included', 'excluded', 'unspecified']).optional(),
  date_from: trimmedDate.optional(),
  date_to: trimmedDate.optional(),
  price_min: priceQuery.optional(),
  price_max: priceQuery.optional(),
  latest: z.literal('1').optional(),
  sort: z.enum(['quote_date_desc', 'price_asc', 'price_desc', 'material_asc']).default('quote_date_desc'),
  limit: positiveIntegerQuery.refine(value => value <= 200, '每页最多 200 条').default(50),
  offset: nonnegativeIntegerQuery.optional().default(0),
}).strict().refine(value => value.date_from === undefined || value.date_to === undefined || value.date_from <= value.date_to, {
  message: '报价起始日期不能晚于结束日期', path: ['date_from'],
}).refine(value => value.price_min === undefined || value.price_max === undefined || value.price_min <= value.price_max, {
  message: '最低价格不能高于最高价格', path: ['price_min'],
});

export type MaterialPriceInputData = z.infer<typeof materialPriceInputSchema>;
export type MaterialPriceQuery = z.infer<typeof materialPriceQuerySchema>;

export interface MaterialPriceRow {
  id: number;
  supplier_id: number;
  supplier_name: string;
  material_name: string;
  category: string;
  specification: string;
  brand: string;
  unit: string;
  unit_price: number;
  quote_date: string;
  tax_status: 'included' | 'excluded' | 'unspecified';
  notes: string;
  created_at: string;
  updated_at: string;
}

const publicColumns = `id,supplier_id,supplier_name,material_name,category,specification,brand,unit,unit_price,quote_date,tax_status,notes,created_at,updated_at`;
const joinedColumns = `mp.id,mp.supplier_id,s.name AS supplier_name,mp.material_name,mp.category,mp.specification,mp.brand,mp.unit,mp.unit_price,mp.quote_date,mp.tax_status,mp.notes,mp.created_at,mp.updated_at`;
const insertColumns = `supplier_id,material_name,category,specification,brand,unit,unit_price,quote_date,tax_status,notes`;
const orderBy = {
  quote_date_desc: 'quote_date DESC,id DESC',
  price_asc: 'unit_price ASC,quote_date DESC,id DESC',
  price_desc: 'unit_price DESC,quote_date DESC,id DESC',
  material_asc: 'material_name COLLATE NOCASE ASC,quote_date DESC,id DESC',
} as const;

type BindValue = string | number;

export class MaterialPrices {
  constructor(private readonly db: SqliteDatabase) {}

  private one<T>(sql: string, params: BindValue[] = []): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  private all<T>(sql: string, params: BindValue[] = []): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  private requireSupplier(id: number): void {
    if (!this.one('SELECT 1 FROM suppliers WHERE id=?', [id])) throw new ApiError(400, '指定的材料商不存在');
  }

  private getPrice(id: number): MaterialPriceRow {
    const row = this.one<MaterialPriceRow>(`SELECT ${joinedColumns} FROM material_prices mp JOIN suppliers s ON s.id=mp.supplier_id WHERE mp.id=?`, [id]);
    if (!row) throw new ApiError(404, '材料报价不存在');
    return row;
  }

  list(query: MaterialPriceQuery) {
    const clauses: string[] = [];
    const params: BindValue[] = [];
    if (query.supplier_id !== undefined) { clauses.push('mp.supplier_id=?'); params.push(query.supplier_id); }
    if (query.category !== undefined) { clauses.push('mp.category=?'); params.push(query.category); }
    if (query.specification !== undefined) { clauses.push('mp.specification=?'); params.push(query.specification); }
    if (query.brand !== undefined) { clauses.push('mp.brand=?'); params.push(query.brand); }
    if (query.unit !== undefined) { clauses.push('mp.unit=?'); params.push(query.unit); }
    if (query.tax_status !== undefined) { clauses.push('mp.tax_status=?'); params.push(query.tax_status); }
    if (query.date_from !== undefined) { clauses.push('mp.quote_date>=?'); params.push(query.date_from); }
    if (query.date_to !== undefined) { clauses.push('mp.quote_date<=?'); params.push(query.date_to); }
    if (query.price_min !== undefined) { clauses.push('mp.unit_price>=?'); params.push(query.price_min); }
    if (query.price_max !== undefined) { clauses.push('mp.unit_price<=?'); params.push(query.price_max); }
    if (query.q) {
      clauses.push('(instr(lower(mp.material_name),lower(?))>0 OR instr(lower(mp.category),lower(?))>0 OR instr(lower(mp.specification),lower(?))>0 OR instr(lower(mp.brand),lower(?))>0 OR instr(lower(mp.notes),lower(?))>0 OR instr(lower(s.name),lower(?))>0 OR instr(lower(s.contact),lower(?))>0)');
      params.push(query.q, query.q, query.q, query.q, query.q, query.q, query.q);
    }
    const source = query.latest === '1'
      ? `(SELECT ranked.* FROM (SELECT all_prices.*,ROW_NUMBER() OVER (PARTITION BY supplier_id,material_name,specification,brand,unit,tax_status ORDER BY quote_date DESC,id DESC) AS latest_rank FROM material_prices all_prices) ranked WHERE latest_rank=1) mp`
      : 'material_prices mp';
    const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
    const cte = `WITH filtered_prices AS (SELECT mp.*,s.name AS supplier_name FROM ${source} JOIN suppliers s ON s.id=mp.supplier_id${where})`;
    const summary = this.one<{ total: number; supplier_count: number; material_count: number }>(`${cte}
      SELECT COUNT(*) AS total,COUNT(DISTINCT supplier_id) AS supplier_count,
        (SELECT COUNT(*) FROM (SELECT DISTINCT material_name,specification,brand,unit FROM filtered_prices)) AS material_count
      FROM filtered_prices`, params)!;
    const offset = query.offset;
    if (!Number.isSafeInteger(offset)) throw new ApiError(400, '分页范围超出安全整数');
    const items = this.all<MaterialPriceRow>(`${cte}
      SELECT ${publicColumns} FROM filtered_prices ORDER BY ${orderBy[query.sort]} LIMIT ? OFFSET ?`, [...params, query.limit, offset]);
    return { items, total: summary.total, summary: { supplier_count: summary.supplier_count, material_count: summary.material_count } };
  }

  history(id: number) {
    const current = this.getPrice(id);
    const signature = [current.supplier_id, current.material_name, current.specification, current.brand, current.unit, current.tax_status];
    const where = 'mp.supplier_id=? AND mp.material_name=? AND mp.specification=? AND mp.brand=? AND mp.unit=? AND mp.tax_status=?';
    const total = this.one<{ total: number }>(`SELECT COUNT(*) AS total FROM material_prices mp WHERE ${where}`, signature)!.total;
    const items = this.all<MaterialPriceRow>(`SELECT ${joinedColumns} FROM material_prices mp JOIN suppliers s ON s.id=mp.supplier_id WHERE ${where} ORDER BY mp.quote_date DESC,mp.id DESC`, signature);
    return { items, total };
  }

  create(input: MaterialPriceInputData): MaterialPriceRow {
    return this.db.transaction(() => {
      this.requireSupplier(input.supplier_id);
      const result = this.db.prepare(`INSERT INTO material_prices (${insertColumns}) VALUES (${insertColumns.split(',').map(() => '?').join(',')})`).run(
        input.supplier_id, input.material_name, input.category, input.specification, input.brand, input.unit,
        input.unit_price, input.quote_date, input.tax_status, input.notes,
      );
      return this.getPrice(Number(result.lastInsertRowid));
    })();
  }

  update(id: number, input: MaterialPriceInputData): MaterialPriceRow {
    return this.db.transaction(() => {
      this.getPrice(id);
      this.requireSupplier(input.supplier_id);
      this.db.prepare(`UPDATE material_prices SET supplier_id=?,material_name=?,category=?,specification=?,brand=?,unit=?,unit_price=?,quote_date=?,tax_status=?,notes=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`).run(
        input.supplier_id, input.material_name, input.category, input.specification, input.brand, input.unit,
        input.unit_price, input.quote_date, input.tax_status, input.notes, id,
      );
      return this.getPrice(id);
    })();
  }

  delete(id: number): void {
    this.db.transaction(() => {
      this.getPrice(id);
      this.db.prepare('DELETE FROM material_prices WHERE id=?').run(id);
    })();
  }
}
