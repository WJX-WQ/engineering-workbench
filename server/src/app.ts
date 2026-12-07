import express from 'express';
import type { ErrorRequestHandler, Request } from 'express';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import multer from 'multer';
import { openDatabase, workspacePath } from './db.js';
import { createToday } from './dates.js';
import type { TodayOverride } from './dates.js';
import { Repository } from './repository.js';
import { MaterialPrices, materialPriceInputSchema, materialPriceQuerySchema } from './material-prices.js';
import { Memos, memoInputSchema, memoQuerySchema } from './memos.js';
import { RemoteBackups } from './remote-backup.js';
import type { RemoteBackupVault } from './remote-backup.js';
import { checkUploadReference, isGeneratedFileName, receiveUpload, saveUpload } from './uploads.js';
import { ApiError, contractQuerySchema, contractSchema, dashboardQuerySchema, emptyQuerySchema, ledgerQuerySchema, parse, pathIdSchema, paymentSchema, projectSchema, supplierQuerySchema, supplierSchema, transactionQuerySchema, transactionSchema, uploadSchema } from './validation.js';

export interface AppOptions {
  dbPath?: string;
  uploadDir?: string;
  today?: TodayOverride;
  clientDist?: string;
  businessTimeZone?: string;
  /** Defaults beside the ledger; in-memory databases always receive their own OS temporary path. */
  remoteBackupDir?: string;
  remoteBackupVault?: RemoteBackupVault;
  remoteBackupTimeoutMs?: number;
}

/** Creates an isolated app/connection; it never listens or imports sample data. */
export function createApp(options: AppOptions = {}) {
  const today = createToday(options.businessTimeZone ?? process.env.BUSINESS_TIME_ZONE ?? 'Asia/Shanghai', options.today);
  const db = openDatabase(options.dbPath);
  const uploadDir = workspacePath(options.uploadDir ?? process.env.UPLOAD_DIR, 'data/uploads');
  const clientDist = workspacePath(options.clientDist ?? process.env.CLIENT_DIST, 'client/dist');
  try {
    mkdirSync(uploadDir, { recursive: true });
  } catch (error) {
    db.close();
    throw error;
  }
  const repository = new Repository(db, today);
  const materialPrices = new MaterialPrices(db);
  const memos = new Memos(db);
  const remoteBackups = new RemoteBackups({
    db, uploadDir,
    directory: options.remoteBackupDir ?? (db.name === ':memory:' || db.name === '' ? join(tmpdir(), `workbench-remote-memory-${randomUUID()}`) : dirname(resolve(db.name))),
    vault: options.remoteBackupVault,
    timeoutMs: options.remoteBackupTimeoutMs,
  });
  const app = express();
  app.disable('x-powered-by');
  app.set('query parser', 'simple');
  app.use((_request, response, next) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });
  app.use(express.json({ limit: '1mb', strict: true }));
  const id = (request: Request): number => parse(pathIdSchema, request.params.id);
  const noQuery = (request: Request): void => { parse(emptyQuerySchema, request.query); };

  app.get('/api/health', (request, response) => {
    noQuery(request);
    response.json({ ok: true });
  });
  app.get('/api/dashboard', (request, response) => {
    const query = parse(dashboardQuerySchema, request.query);
    response.json(repository.dashboard(query.today));
  });

  app.get('/api/memos', (request, response) => {
    response.json(memos.list(parse(memoQuerySchema, request.query)));
  });
  app.get('/api/memos/:id', (request, response) => {
    noQuery(request);
    response.json(memos.get(id(request)));
  });
  app.post('/api/memos', (request, response) => {
    noQuery(request);
    response.status(201).json(memos.create(parse(memoInputSchema, request.body)));
  });
  app.put('/api/memos/:id', (request, response) => {
    noQuery(request);
    response.json(memos.update(id(request), parse(memoInputSchema, request.body)));
  });
  app.delete('/api/memos/:id', (request, response) => {
    noQuery(request);
    memos.delete(id(request));
    response.status(204).end();
  });

  app.get('/api/projects', (request, response) => {
    noQuery(request);
    response.json(repository.projects());
  });
  app.post('/api/projects', (request, response) => {
    noQuery(request);
    response.status(201).json(repository.createProject(parse(projectSchema, request.body)));
  });
  app.put('/api/projects/:id', (request, response) => {
    noQuery(request);
    response.json(repository.updateProject(id(request), parse(projectSchema, request.body)));
  });
  app.delete('/api/projects/:id', (request, response) => {
    noQuery(request);
    repository.deleteProject(id(request));
    response.sendStatus(204);
  });
  app.get('/api/projects/:id/analysis', (request, response) => {
    noQuery(request);
    response.json(repository.projectAnalysis(id(request)));
  });
  app.get('/api/projects/:id/ledger', (request, response) => {
    response.json(repository.projectLedger(id(request), parse(ledgerQuerySchema, request.query)));
  });

  app.get('/api/transactions', (request, response) => {
    response.json(repository.transactions(parse(transactionQuerySchema, request.query)));
  });
  app.get('/api/transactions/:id', (request, response) => {
    noQuery(request);
    response.json(repository.transaction(id(request)));
  });
  app.post('/api/transactions', (request, response) => {
    noQuery(request);
    const input = parse(transactionSchema, request.body);
    checkUploadReference(uploadDir, input.voucher_url, 'voucher');
    response.status(201).json(repository.createTransaction(input));
  });
  app.put('/api/transactions/:id', (request, response) => {
    noQuery(request);
    const input = parse(transactionSchema, request.body);
    checkUploadReference(uploadDir, input.voucher_url, 'voucher');
    response.json(repository.updateTransaction(id(request), input));
  });
  app.delete('/api/transactions/:id', (request, response) => {
    noQuery(request);
    repository.deleteTransaction(id(request));
    response.sendStatus(204);
  });

  app.get('/api/contracts', (request, response) => {
    response.json(repository.contracts(parse(contractQuerySchema, request.query)));
  });
  app.post('/api/contracts', (request, response) => {
    noQuery(request);
    const input = parse(contractSchema, request.body);
    checkUploadReference(uploadDir, input.attachment_url, 'contract');
    response.status(201).json(repository.createContract(input));
  });
  app.get('/api/contracts/:id', (request, response) => {
    noQuery(request);
    response.json(repository.contractDetail(id(request)));
  });
  app.put('/api/contracts/:id', (request, response) => {
    noQuery(request);
    const input = parse(contractSchema, request.body);
    checkUploadReference(uploadDir, input.attachment_url, 'contract');
    response.json(repository.updateContract(id(request), input));
  });
  app.delete('/api/contracts/:id', (request, response) => {
    noQuery(request);
    repository.deleteContract(id(request));
    response.sendStatus(204);
  });
  app.post('/api/contracts/:id/payments', (request, response) => {
    noQuery(request);
    response.status(201).json(repository.createPayment(id(request), parse(paymentSchema, request.body)));
  });
  app.put('/api/payments/:id', (request, response) => {
    noQuery(request);
    response.json(repository.updatePayment(id(request), parse(paymentSchema, request.body)));
  });
  app.delete('/api/payments/:id', (request, response) => {
    noQuery(request);
    repository.deletePayment(id(request));
    response.sendStatus(204);
  });

  app.get('/api/material-prices', (request, response) => {
    response.json(materialPrices.list(parse(materialPriceQuerySchema, request.query)));
  });
  app.post('/api/material-prices', (request, response) => {
    noQuery(request);
    response.status(201).json(materialPrices.create(parse(materialPriceInputSchema, request.body)));
  });
  app.put('/api/material-prices/:id', (request, response) => {
    noQuery(request);
    response.json(materialPrices.update(id(request), parse(materialPriceInputSchema, request.body)));
  });
  app.delete('/api/material-prices/:id', (request, response) => {
    noQuery(request);
    materialPrices.delete(id(request));
    response.sendStatus(204);
  });
  app.get('/api/material-prices/:id/history', (request, response) => {
    noQuery(request);
    response.json(materialPrices.history(id(request)));
  });

  app.get('/api/suppliers', (request, response) => {
    response.json(repository.suppliers(parse(supplierQuerySchema, request.query)));
  });
  app.post('/api/suppliers', (request, response) => {
    noQuery(request);
    response.status(201).json(repository.createSupplier(parse(supplierSchema, request.body)));
  });
  app.get('/api/suppliers/:id', (request, response) => {
    noQuery(request);
    response.json(repository.supplierDetail(id(request)));
  });
  app.put('/api/suppliers/:id', (request, response) => {
    noQuery(request);
    response.json(repository.updateSupplier(id(request), parse(supplierSchema, request.body)));
  });
  app.delete('/api/suppliers/:id', (request, response) => {
    noQuery(request);
    repository.deleteSupplier(id(request));
    response.sendStatus(204);
  });

  app.get('/api/remote-backup', async (request, response) => {
    noQuery(request);
    response.json(await remoteBackups.state());
  });
  app.put('/api/remote-backup/config', async (request, response) => {
    noQuery(request);
    response.json(await remoteBackups.save(request.body));
  });
  app.post('/api/remote-backup/test', async (request, response) => {
    noQuery(request);
    response.json(await remoteBackups.test(request.body));
  });
  app.post('/api/remote-backup/run', async (request, response) => {
    noQuery(request);
    response.json(await remoteBackups.run(request.body));
  });

  app.post('/api/uploads', receiveUpload, async (request, response) => {
    noQuery(request);
    const { kind } = parse(uploadSchema, request.body);
    response.status(201).json(await saveUpload(uploadDir, request.file, kind));
  });
  app.use('/api', (_request, _response, next) => next(new ApiError(404, '接口不存在')));

  app.get('/uploads/:name', (request, response, next) => {
    const name = request.params.name;
    if (!isGeneratedFileName(name)) throw new ApiError(404, '上传文件不存在');
    response.sendFile(join(uploadDir, name), { dotfiles: 'deny' }, error => {
      if (error) next(new ApiError(404, '上传文件不存在'));
    });
  });
  app.use('/uploads', (_request, _response, next) => next(new ApiError(404, '上传文件不存在')));

  // express.static handles assets first. Only browser HTML navigation falls back to SPA.
  app.use(express.static(clientDist, { dotfiles: 'deny', index: 'index.html' }));
  app.use((request, response, next) => {
    const index = join(clientDist, 'index.html');
    if (request.method === 'GET' && request.accepts('html') && existsSync(index)) {
      response.sendFile(index, error => { if (error) next(error); });
      return;
    }
    next(new ApiError(404, '请求资源不存在'));
  });

  const errorHandler: ErrorRequestHandler = (error: unknown, _request, response, next) => {
    if (response.headersSent) { next(error); return; }
    if (error instanceof ApiError) {
      response.status(error.status).json({ error: error.message, ...(error.details === undefined ? {} : { details: error.details }) });
      return;
    }
    if (error instanceof multer.MulterError) {
      const tooLarge = error.code === 'LIMIT_FILE_SIZE';
      response.status(tooLarge ? 413 : 400).json({ error: tooLarge ? '单个文件不能超过 10 MB' : '上传请求无效，仅允许 file 文件和 kind 字段' });
      return;
    }
    const record = typeof error === 'object' && error !== null ? error as { code?: string; type?: string; status?: number } : {};
    if (record.code?.startsWith('SQLITE_CONSTRAINT')) {
      const conflict = record.code.includes('UNIQUE') || record.code.includes('FOREIGNKEY') || record.code.includes('PRIMARYKEY');
      response.status(conflict ? 409 : 400).json({ error: conflict ? '记录已存在或已被其他记录引用' : '数据不符合数据库约束' });
      return;
    }
    if (record.type === 'entity.too.large') { response.status(413).json({ error: 'JSON 请求体过大' }); return; }
    if (record.type === 'entity.parse.failed' || record.status === 400 || error instanceof URIError) { response.status(400).json({ error: '请求格式无效' }); return; }
    if (record.code === 'SQLITE_BUSY' || record.code === 'SQLITE_LOCKED') { response.status(503).json({ error: '数据库忙，请稍后重试' }); return; }
    console.error('[server] Unhandled request error:', error);
    response.status(500).json({ error: '服务器内部错误' });
  };
  app.use(errorHandler);
  return { app, db };
}
