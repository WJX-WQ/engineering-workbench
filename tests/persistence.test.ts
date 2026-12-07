import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { createApp } from '../server/src/app.ts';

test('验收：关闭并重新打开磁盘 SQLite 后保留项目、流水及汇总', async (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'engineering-workbench-'));
  const options = { dbPath: join(directory, 'ledger.sqlite'), uploadDir: join(directory, 'uploads'), today: '2026-12-02' };
  let instance = createApp(options);
  context.after(() => {
    if (instance.db.open) instance.db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const project = (await request(instance.app).post('/api/projects').send({ name: '磁盘持久化隔离项目' }).expect(201)).body;
  const transaction = (await request(instance.app).post('/api/transactions').send({ project_id: project.id, type: 'expense', date: '2026-12-02', amount: 101, category: '办公费', note: '重启后保留' }).expect(201)).body;
  instance.db.close();
  instance = createApp(options);
  const api = request(instance.app);
  const projects = (await api.get('/api/projects').expect(200)).body;
  assert.equal(projects.total, 1);
  assert.equal(projects.items[0].id, project.id);
  assert.equal(projects.items[0].name, project.name);
  const restored = (await api.get(`/api/transactions/${transaction.id}`).expect(200)).body;
  assert.equal(restored.project_id, project.id);
  assert.equal(restored.amount, 101);
  assert.equal(restored.note, '重启后保留');
  assert.deepEqual((await api.get('/api/dashboard').expect(200)).body.summary, { income: 0, expense: 101, balance: -101 });
  assert.deepEqual((await api.get(`/api/projects/${project.id}/ledger`).expect(200)).body.summary, { income: 0, expense: 101, balance: -101 });
});
