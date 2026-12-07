import { z } from 'zod';
import type { SqliteDatabase } from './db.js';
import { ApiError } from './validation.js';

const positiveId = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const positiveQueryInteger = z.string().regex(/^[1-9]\d*$/).transform(Number)
  .refine(Number.isSafeInteger, '必须为安全的正整数');

export const memoInputSchema = z.object({
  title: z.string().trim().min(1).max(120),
  content: z.string().trim().max(10_000).default(''),
  project_id: positiveId.nullable().optional().default(null),
}).strict();

export const memoQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  project_id: positiveQueryInteger.optional(),
  page: positiveQueryInteger.default(1),
  page_size: positiveQueryInteger.refine(value => value <= 100, '每页最多 100 条').default(20),
}).strict();

export type MemoInputData = z.infer<typeof memoInputSchema>;
export type MemoQuery = z.infer<typeof memoQuerySchema>;
export interface MemoRow {
  id: number;
  title: string;
  content: string;
  project_id: number | null;
  project_name: string | null;
  created_at: string;
  updated_at: string;
}

type Parameter = string | number;
const memoSelect = `SELECT m.id,m.title,m.content,m.project_id,p.name AS project_name,m.created_at,m.updated_at
  FROM memos m LEFT JOIN projects p ON p.id=m.project_id`;

export class Memos {
  constructor(readonly db: SqliteDatabase) {}

  private requireProject(projectId: number | null): void {
    if (projectId !== null && !this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) {
      throw new ApiError(400, '指定的项目不存在');
    }
  }

  get(id: number): MemoRow {
    const memo = this.db.prepare(`${memoSelect} WHERE m.id=?`).get(id) as MemoRow | undefined;
    if (!memo) throw new ApiError(404, '备忘录不存在');
    return memo;
  }

  list(query: MemoQuery): { items: MemoRow[]; total: number } {
    const offset = (query.page - 1) * query.page_size;
    if (!Number.isSafeInteger(offset)) throw new ApiError(400, '分页范围超出安全整数');
    const clauses: string[] = [];
    const params: Parameter[] = [];
    if (query.q) {
      // instr is literal substring matching: %, _ and SQL-looking text are never wildcards.
      clauses.push('(instr(lower(m.title),lower(?))>0 OR instr(lower(m.content),lower(?))>0 OR instr(lower(COALESCE(p.name,\'\')),lower(?))>0)');
      params.push(query.q, query.q, query.q);
    }
    if (query.project_id !== undefined) {
      clauses.push('m.project_id=?');
      params.push(query.project_id);
    }
    const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
    return this.db.transaction(() => {
      const total = (this.db.prepare(`SELECT COUNT(*) AS total FROM memos m LEFT JOIN projects p ON p.id=m.project_id${where}`).get(...params) as { total: number }).total;
      const items = this.db.prepare(`${memoSelect}${where} ORDER BY m.updated_at DESC,m.id DESC LIMIT ? OFFSET ?`)
        .all(...params, query.page_size, offset) as MemoRow[];
      return { items, total };
    })();
  }

  create(input: MemoInputData): MemoRow {
    return this.db.transaction(() => {
      this.requireProject(input.project_id);
      const result = this.db.prepare('INSERT INTO memos(title,content,project_id) VALUES (?,?,?)')
        .run(input.title, input.content, input.project_id);
      return this.get(Number(result.lastInsertRowid));
    })();
  }

  update(id: number, input: MemoInputData): MemoRow {
    return this.db.transaction(() => {
      this.get(id);
      this.requireProject(input.project_id);
      this.db.prepare(`UPDATE memos SET title=?,content=?,project_id=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`)
        .run(input.title, input.content, input.project_id, id);
      return this.get(id);
    })();
  }

  delete(id: number): void {
    this.db.transaction(() => {
      this.get(id);
      this.db.prepare('DELETE FROM memos WHERE id=?').run(id);
    })();
  }
}
