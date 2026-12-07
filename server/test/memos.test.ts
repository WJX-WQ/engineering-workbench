import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import request from 'supertest';
import { createApp } from '../src/app.js';
import type { MemoRow } from '../src/memos.js';

let directory: string;
let context: ReturnType<typeof createApp>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'workbench-memos-'));
  context = createApp({ dbPath: ':memory:', uploadDir: join(directory, 'uploads'), clientDist: join(directory, 'client') });
});
afterEach(async () => {
  context.db.close();
  await rm(directory, { recursive: true, force: true });
});

async function project(name = '备忘录测试项目') {
  const response = await request(context.app).post('/api/projects').send({ name });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body as { id: number; name: string };
}
async function memo(input: Record<string, unknown> = { title: '备忘事项' }) {
  const response = await request(context.app).post('/api/memos').send(input);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body as MemoRow;
}
function assertInvalid(response: { status: number; body: { error?: string; details?: unknown } }) {
  assert.equal(response.status, 400, JSON.stringify(response.body));
  assert.equal(response.body.error, '请求参数无效');
  assert(Array.isArray(response.body.details));
}

describe('memo API', () => {
  it('implements CRUD, trimmed defaults, live project names, timestamps and precise missing-record errors', async () => {
    assert.deepEqual((await request(context.app).get('/api/memos')).body, { items: [], total: 0 });
    const basic = await memo({ title: '  准备资料  ' });
    assert.deepEqual(Object.keys(basic).sort(), ['id', 'title', 'content', 'project_id', 'project_name', 'created_at', 'updated_at'].sort());
    assert.equal(basic.title, '准备资料');
    assert.equal(basic.content, '');
    assert.equal(basic.project_id, null);
    assert.equal(basic.project_name, null);
    assert.match(basic.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(basic.created_at, basic.updated_at);
    assert.deepEqual((await request(context.app).get(`/api/memos/${basic.id}`)).body, basic);

    const related = await project();
    const linked = await memo({ title: '  到场核对  ', content: '  带好图纸\n核验批次  ', project_id: related.id });
    assert.equal(linked.title, '到场核对');
    assert.equal(linked.content, '带好图纸\n核验批次');
    assert.equal(linked.project_id, related.id);
    assert.equal(linked.project_name, related.name);
    await request(context.app).put(`/api/projects/${related.id}`).send({ name: '项目已改名' }).expect(200);
    assert.equal((await request(context.app).get(`/api/memos/${linked.id}`)).body.project_name, '项目已改名');
    assert.equal((await request(context.app).get('/api/memos').query({ q: '已改名' })).body.total, 1);

    context.db.prepare('UPDATE memos SET updated_at=? WHERE id=?').run('2020-01-01T00:00:00.000Z', linked.id);
    const edited = await request(context.app).put(`/api/memos/${linked.id}`).send({ title: '  新安排  ' });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.title, '新安排');
    assert.equal(edited.body.content, '');
    assert.equal(edited.body.project_id, null);
    assert.equal(edited.body.project_name, null);
    assert.equal(edited.body.created_at, linked.created_at);
    assert(edited.body.updated_at > '2020-01-01T00:00:00.000Z');
    const removed = await request(context.app).delete(`/api/memos/${linked.id}`);
    assert.equal(removed.status, 204);
    assert.equal(removed.text, '');
    for (const response of [
      await request(context.app).get(`/api/memos/${linked.id}`),
      await request(context.app).put(`/api/memos/${linked.id}`).send({ title: '不存在' }),
      await request(context.app).delete(`/api/memos/${linked.id}`),
    ]) {
      assert.equal(response.status, 404);
      assert.deepEqual(response.body, { error: '备忘录不存在' });
    }
    assert.equal((await request(context.app).get('/api/memos')).body.total, 1);
    const replacement = await memo({ title: '删除后仍递增', project_id: null });
    assert(replacement.id > linked.id);
  });

  it('searches literal substrings of title, content and project name, with combined project filters', async () => {
    const alpha = await project('Alpha 东区_100%');
    const beta = await project('Beta 西区');
    const title = await memo({ title: '现场 MIXED Case 巡检', content: '普通内容' });
    const content = await memo({ title: '施工复核', content: '查看 Mixed case 图纸', project_id: alpha.id });
    const linked = await memo({ title: '订货', content: '进场', project_id: alpha.id });
    const percent = await memo({ title: '完成 50% 后复核', project_id: beta.id });
    const underscore = await memo({ title: '核验 A_B 批次', project_id: beta.id });
    const sql = await memo({ title: '文本记录', content: "literal ' OR 1=1--" });
    const ids = async (q: string, projectId?: number) => {
      const response = await request(context.app).get('/api/memos').query({ q, ...(projectId ? { project_id: projectId } : {}) });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      return (response.body.items as MemoRow[]).map(item => item.id).sort((a, b) => a - b);
    };
    assert.deepEqual(await ids('  mixed CASE  '), [title.id, content.id]);
    assert.deepEqual(await ids('  ALPHA  '), [content.id, linked.id]);
    assert.deepEqual(await ids('东区'), [content.id, linked.id]);
    assert.deepEqual(await ids('%'), [content.id, linked.id, percent.id]);
    assert.deepEqual(await ids('_'), [content.id, linked.id, underscore.id]);
    assert.deepEqual(await ids("' OR 1=1--"), [sql.id]);
    assert.deepEqual(await ids('mixed', alpha.id), [content.id]);
    assert.deepEqual(await ids('mixed', beta.id), []);
    assert.deepEqual(await ids('%', beta.id), [percent.id]);
    assert.equal((await request(context.app).get('/api/memos').query({ project_id: alpha.id })).body.total, 2);
    assert.deepEqual((await request(context.app).get('/api/memos').query({ project_id: 999 })).body, { items: [], total: 0 });
    assert.equal((await request(context.app).get('/api/memos').query({ q: '   ' })).body.total, 6);
    assert.equal((await request(context.app).get('/api/memos').query({ q: 'not present' })).body.total, 0);
  });

  it('pages by updated_at descending then id descending with a default of 20 and safe offsets', async () => {
    const related = await project();
    const insert = context.db.prepare('INSERT INTO memos(title,project_id,updated_at) VALUES (?,?,?)');
    context.db.transaction(() => {
      for (let index = 1; index <= 25; index++) {
        insert.run(`备忘 ${index}`, index % 2 ? related.id : null, index <= 3 ? '2099-01-01T00:00:00.000Z' : '2020-01-01T00:00:00.000Z');
      }
    })();
    const expected = [3, 2, 1, ...Array.from({ length: 22 }, (_, index) => 25 - index)];
    const first = await request(context.app).get('/api/memos');
    assert.equal(first.status, 200);
    assert.equal(first.body.total, 25);
    assert.deepEqual((first.body.items as MemoRow[]).map(item => item.id), expected.slice(0, 20));
    const second = await request(context.app).get('/api/memos?page=2');
    assert.equal(second.body.total, 25);
    assert.deepEqual((second.body.items as MemoRow[]).map(item => item.id), expected.slice(20));
    const custom = await request(context.app).get('/api/memos?page=2&page_size=3');
    assert.deepEqual((custom.body.items as MemoRow[]).map(item => item.id), expected.slice(3, 6));
    const large = await request(context.app).get('/api/memos?page_size=100');
    assert.equal(large.body.items.length, 25);
    const filtered = await request(context.app).get('/api/memos').query({ project_id: related.id, page: 2, page_size: 5 });
    assert.equal(filtered.body.total, 13);
    assert.deepEqual((filtered.body.items as MemoRow[]).map(item => item.id), expected.filter(value => value % 2).slice(5, 10));
    const beyond = await request(context.app).get(`/api/memos?page=${Number.MAX_SAFE_INTEGER}&page_size=1`);
    assert.deepEqual(beyond.body, { items: [], total: 25 });
    const overflow = await request(context.app).get(`/api/memos?page=${Number.MAX_SAFE_INTEGER}&page_size=100`);
    assert.equal(overflow.status, 400);
    assert.deepEqual(overflow.body, { error: '分页范围超出安全整数' });
  });

  it('strictly validates full POST/PUT bodies, preserves records on failure, and checks referenced projects', async () => {
    const existing = await memo();
    const invalid: unknown[] = [
      {}, { content: '缺标题' }, { title: '' }, { title: ' \n\t ' }, { title: 'x'.repeat(121) },
      { title: null }, { title: 1 }, { title: [] }, { title: '事项', content: null },
      { title: '事项', content: 1 }, { title: '事项', content: [] }, { title: '事项', content: 'x'.repeat(10_001) },
      ...[0, -1, 1.5, '1', false, {}, [], Number.MAX_SAFE_INTEGER + 1].map(value => ({ title: '事项', project_id: value })),
      { title: '事项', id: 1 }, { title: '事项', created_at: '任意' }, { title: '事项', updated_at: '任意' },
      { title: '事项', project_name: '任意' }, { title: '事项', unexpected: true }, [], 'text', null,
    ];
    for (const input of invalid) {
      for (const method of ['post', 'put'] as const) {
        const path = method === 'post' ? '/api/memos' : `/api/memos/${existing.id}`;
        assertInvalid(await request(context.app)[method](path).send(input as object));
      }
    }
    assert.deepEqual((await request(context.app).get(`/api/memos/${existing.id}`)).body, existing);
    assert.equal((await request(context.app).get('/api/memos')).body.total, 1);
    for (const response of [
      await request(context.app).post('/api/memos').send({ title: '关联失败', project_id: 999 }),
      await request(context.app).put(`/api/memos/${existing.id}`).send({ title: '关联失败', project_id: 999 }),
    ]) {
      assert.equal(response.status, 400);
      assert.deepEqual(response.body, { error: '指定的项目不存在' });
    }
    const missing = await request(context.app).put('/api/memos/999').send({ title: '记录不存在', project_id: 999 });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error, '备忘录不存在');
    const maximum = await memo({ title: `  ${'标'.repeat(120)}  `, content: `  ${'文'.repeat(10_000)}  ` });
    assert.equal(maximum.title.length, 120);
    assert.equal(maximum.content.length, 10_000);
  });

  it('rejects unknown/duplicate/invalid queries and malformed path IDs for every endpoint', async () => {
    const existing = await memo();
    for (const query of [
      'unexpected=1', `q=${'x'.repeat(101)}`, 'q=a&q=b', 'q[title]=x',
      'project_id=0', 'project_id=-1', 'project_id=1.5', 'project_id=01', 'project_id=null', 'project_id=',
      `project_id=${Number.MAX_SAFE_INTEGER + 1}`, 'project_id=1&project_id=2',
      'page=0', 'page=01', 'page=-1', 'page=1.5', 'page=x', 'page=', `page=${Number.MAX_SAFE_INTEGER + 1}`, 'page=1&page=2',
      'page_size=0', 'page_size=101', 'page_size=20.1', 'page_size=20&page_size=21',
    ]) assertInvalid(await request(context.app).get(`/api/memos?${query}`));
    for (const response of [
      await request(context.app).get(`/api/memos/${existing.id}?q=x`),
      await request(context.app).post('/api/memos?page=1').send({ title: '不允许查询' }),
      await request(context.app).put(`/api/memos/${existing.id}?project_id=1`).send({ title: '不允许查询' }),
      await request(context.app).delete(`/api/memos/${existing.id}?page=1`),
    ]) assertInvalid(response);
    for (const badId of ['0', '-1', '1.5', '01', 'not-an-id', String(Number.MAX_SAFE_INTEGER + 1)]) {
      assertInvalid(await request(context.app).get(`/api/memos/${badId}`));
      assertInvalid(await request(context.app).put(`/api/memos/${badId}`).send({ title: '无效 ID' }));
      assertInvalid(await request(context.app).delete(`/api/memos/${badId}`));
    }
    assert.equal((await request(context.app).get('/api/memos').query({ q: ` ${'x'.repeat(100)} ` })).status, 200);
    assert.deepEqual((await request(context.app).get(`/api/memos/${existing.id}`)).body, existing);
  });

  it('enforces schema constraints and retains memo text when a referenced project is deleted', async () => {
    const related = await project();
    const financialBefore = (await request(context.app).get('/api/transactions')).body;
    const linked = await memo({ title: '项目验收', content: '项目删除后仍需保存', project_id: related.id });
    const detached = await memo({ title: '独立备忘' });
    const insert = context.db.prepare('INSERT INTO memos(title,content,project_id) VALUES (?,?,?)');
    assert.throws(() => insert.run('', '', null), /CHECK constraint failed/);
    assert.throws(() => insert.run('   ', '', null), /CHECK constraint failed/);
    assert.throws(() => insert.run('x'.repeat(121), '', null), /CHECK constraint failed/);
    assert.throws(() => insert.run('事项', 'x'.repeat(10_001), null), /CHECK constraint failed/);
    assert.throws(() => insert.run('事项', '', 999), /FOREIGN KEY constraint failed/);
    assert.equal((await request(context.app).delete(`/api/projects/${related.id}`)).status, 204);
    const retained = (await request(context.app).get(`/api/memos/${linked.id}`)).body;
    assert.deepEqual(retained, { ...linked, project_id: null, project_name: null });
    assert.deepEqual((await request(context.app).get(`/api/memos/${detached.id}`)).body, detached);
    assert.equal((await request(context.app).get('/api/memos')).body.total, 2);
    assert.equal((await request(context.app).get('/api/memos').query({ project_id: related.id })).body.total, 0);
    assert.deepEqual((await request(context.app).get('/api/transactions')).body, financialBefore);
    assert.deepEqual(context.db.pragma('foreign_key_check'), []);
  });

  it('additively migrates a persisted v2 database without changing transactions and preserves higher versions', async () => {
    const dbPath = join(directory, 'legacy-v2.sqlite');
    const schema = await readFile(new URL('../src/schema.sql', import.meta.url), 'utf8');
    const v2Schema = schema.replace(/CREATE TABLE IF NOT EXISTS memos \([\s\S]*?CREATE INDEX IF NOT EXISTS idx_memos_project_updated[^;]+;\s*/, '');
    assert(!v2Schema.includes('CREATE TABLE IF NOT EXISTS memos'));
    const legacy = new Database(dbPath);
    try {
      legacy.exec(v2Schema);
      legacy.pragma('user_version = 2');
      legacy.prepare('INSERT INTO projects(id,name) VALUES (?,?)').run(1, '历史工程');
      legacy.prepare("INSERT INTO transactions(date,type,amount,category,project_id,note) VALUES ('2026-12-01','income',123456,'工程款',1,'原流水')").run();
      legacy.prepare('INSERT INTO suppliers(id,name) VALUES (?,?)').run(1, '历史材料商');
      legacy.prepare("INSERT INTO material_prices(supplier_id,material_name,unit,unit_price,quote_date) VALUES (1,'钢筋','吨',345000,'2026-12-01')").run();
    } finally { legacy.close(); }
    const migrated = createApp({ dbPath, uploadDir: join(directory, 'legacy-uploads'), clientDist: join(directory, 'client') });
    let saved: MemoRow;
    let transactions: unknown;
    try {
      assert.equal(migrated.db.pragma('user_version', { simple: true }), 3);
      assert.deepEqual((await request(migrated.app).get('/api/memos')).body, { items: [], total: 0 });
      const indexes = migrated.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='memos' ORDER BY name").all();
      assert.deepEqual(indexes, [{ name: 'idx_memos_project_updated' }, { name: 'idx_memos_updated' }]);
      const result = await request(migrated.app).post('/api/memos').send({ title: '迁移后备忘', content: '持久化内容', project_id: 1 });
      assert.equal(result.status, 201);
      saved = result.body as MemoRow;
      transactions = (await request(migrated.app).get('/api/transactions')).body;
      assert.deepEqual((transactions as { summary: unknown }).summary, { income: 123456, expense: 0, balance: 123456 });
      assert.equal((transactions as { items: { note: string }[] }).items[0].note, '原流水');
      assert.equal((await request(migrated.app).get('/api/material-prices')).body.items[0].unit_price, 345000);
      assert.deepEqual(migrated.db.pragma('foreign_key_check'), []);
    } finally { migrated.db.close(); }
    const reopened = createApp({ dbPath, uploadDir: join(directory, 'legacy-uploads'), clientDist: join(directory, 'client') });
    try {
      assert.deepEqual((await request(reopened.app).get(`/api/memos/${saved!.id}`)).body, saved!);
      assert.deepEqual((await request(reopened.app).get('/api/transactions')).body, transactions);
      reopened.db.pragma('user_version = 7');
    } finally { reopened.db.close(); }
    const newer = createApp({ dbPath, uploadDir: join(directory, 'legacy-uploads'), clientDist: join(directory, 'client') });
    try {
      assert.equal(newer.db.pragma('user_version', { simple: true }), 7);
      assert.deepEqual((await request(newer.app).get(`/api/memos/${saved!.id}`)).body, saved!);
      assert.deepEqual((await request(newer.app).get('/api/transactions')).body, transactions);
    } finally { newer.db.close(); }
  });
});
