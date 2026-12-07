import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import Database from 'better-sqlite3';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { MemoryRemoteBackupVault } from '../src/remote-backup.js';
import { DEFAULT_REMOTE_BACKUP_SETTINGS, normalizeRemoteSettings } from '../src/remote-backup-providers.js';
import { MAX_REMOTE_BACKUP_BYTES } from '../src/remote-backup-archive.js';
import { DpapiRemoteBackupVault } from '../src/remote-backup-vault.js';
import type { RemoteBackupSettings } from '../src/remote-backup-types.js';

const PASSWORD = 'dav-password-never-in-responses';
const SECRET = 's3-secret-never-in-responses';
const ACCESS = 'AKID_REMOTE_BACKUP_TEST';
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 7, 8]);
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
function hash(bytes: Buffer | string) { return createHash('sha256').update(bytes).digest('hex'); }

/** Independent verifier deliberately reconstructs the S3 canonical request from the HTTP wire. */
function verifyS3(req: IncomingMessage, body: Buffer): void {
  const authorization = String(req.headers.authorization ?? '');
  const match = authorization.match(/^AWS4-HMAC-SHA256 Credential=([^/]+)\/([^,]+), SignedHeaders=([^,]+), Signature=([a-f0-9]{64})$/);
  assert.ok(match, 'AWS v4 Authorization');
  assert.equal(match[1], ACCESS);
  const [day, region, service, terminator] = match[2].split('/');
  assert.equal(region, 'us-east-1'); assert.equal(service, 's3'); assert.equal(terminator, 'aws4_request');
  assert.equal(req.headers['x-amz-content-sha256'], hash(body));
  assert.ok(String(req.headers.host).includes(':'), 'host must sign actual port');
  const names = match[3].split(';');
  assert.deepEqual(names, [...names].sort());
  const headers = names.map(name => `${name}:${String(req.headers[name]).trim().replace(/\s+/g, ' ')}\n`).join('');
  const canonical = [req.method, req.url!.split('?')[0], '', headers, names.join(';'), hash(body)].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', req.headers['x-amz-date'], match[2], hash(canonical)].join('\n');
  let key = createHmac('sha256', `AWS4${SECRET}`).update(day).digest();
  for (const segment of [region, 's3', 'aws4_request']) key = createHmac('sha256', key).update(segment).digest();
  assert.equal(match[4], createHmac('sha256', key).update(toSign).digest('hex'));
}
async function mock(provider: 'webdav' | 's3') {
  const objects = new Map<string, Buffer>();
  const calls: { method: string; path: string; authorization: string }[] = [];
  const directories = new Set<string>();
  let failure: 'auth' | 'redirect' | 'length' | 'network' | 'slow' | 'collision' | undefined;
  let entered: (() => void) | undefined;
  let release: Promise<void> | undefined;
  let releaseCurrent: (() => void) | undefined;
  let verificationError: unknown;
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      calls.push({ method: req.method!, path: req.url!, authorization: String(req.headers.authorization ?? '') });
      if (provider === 's3') verifyS3(req, body);
      else assert.equal(req.headers.authorization, `Basic ${Buffer.from(`alice:${PASSWORD}`).toString('base64')}`);
      if (failure === 'network') { req.socket.destroy(); return; }
      if (failure === 'auth') { res.writeHead(401).end(`denied ${PASSWORD} ${SECRET}`); return; }
      if (failure === 'redirect') { res.writeHead(307, { location: 'http://127.0.0.1:1/steal' }).end(); return; }
      if (release && req.method === 'HEAD') { entered?.(); await release; }
      if (failure === 'slow') { entered?.(); return; }
      const key = req.url!;
      if (req.method === 'MKCOL') { const exists = directories.has(key); directories.add(key); res.writeHead(exists ? 405 : 201).end(); return; }
      if (req.method === 'HEAD') {
        const value = objects.get(key);
        if (!value && failure !== 'collision') { res.writeHead(404).end(); return; }
        res.writeHead(200, { 'content-length': failure === 'length' ? 1 : value?.length ?? 23 }).end(); return;
      }
      if (req.method === 'PUT') {
        assert.equal(req.headers['if-none-match'], '*', 'all writes conditional');
        assert.equal(Number(req.headers['content-length']), body.length);
        if (objects.has(key)) { res.writeHead(412).end(); return; }
        objects.set(key, body); res.writeHead(201).end(); return;
      }
      if (req.method === 'GET') { const value = objects.get(key); if (!value) { res.writeHead(404).end(); return; } res.writeHead(200, { 'content-length': value.length }).end(value); return; }
      if (req.method === 'DELETE') { assert.ok(key.includes('.workbench-probe-'), 'only probes may be deleted'); objects.delete(key); res.writeHead(204).end(); return; }
      res.writeHead(405).end();
    } catch (error) { verificationError = error; res.writeHead(500).end(); }
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as { port: number }).port;
  cleanup.push(async () => { releaseCurrent?.(); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); if (verificationError) throw verificationError; });
  return {
    endpoint: `http://127.0.0.1:${port}/base%20path`, objects, calls,
    fail(value: typeof failure) { failure = value; },
    async hold(): Promise<{ entered: Promise<void>; release: () => void }> {
      const wasEntered = new Promise<void>(done => { entered = done; });
      release = new Promise<void>(done => { releaseCurrent = done; });
      return { entered: wasEntered, release: () => { releaseCurrent?.(); release = undefined; } };
    },
  };
}
async function fixture(options: { file?: boolean; timeout?: number } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-remote-test-'));
  const vault = new MemoryRemoteBackupVault();
  const context = createApp({ dbPath: options.file ? join(directory, 'ledger', 'workbench.sqlite') : ':memory:', uploadDir: join(directory, 'uploads'), remoteBackupDir: join(directory, 'remote'), remoteBackupVault: vault, remoteBackupTimeoutMs: options.timeout, clientDist: join(directory, 'client') });
  cleanup.push(async () => { context.db.close(); await rm(directory, { recursive: true, force: true }); });
  return { ...context, directory, vault };
}
function settings(provider: 'webdav' | 's3', endpoint: string): RemoteBackupSettings {
  const value = structuredClone(DEFAULT_REMOTE_BACKUP_SETTINGS);
  value.provider = provider;
  if (provider === 'webdav') value.webdav = { endpoint, prefix: '备份 one/sub', username: 'alice', password: PASSWORD };
  else value.s3 = { endpoint, prefix: "备份 one/paren()'!*", bucket: 'backup-bucket', region: 'us-east-1', accessKeyId: ACCESS, secretAccessKey: SECRET, forcePathStyle: true };
  return value;
}
function noSecrets(value: unknown) {
  const json = JSON.stringify(value);
  assert.ok(!json.includes(PASSWORD), 'DAV password must not appear'); assert.ok(!json.includes(SECRET), 'S3 secret must not appear');
}
function unzipStored(bytes: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (bytes.readUInt32LE(offset) === 0x04034b50) {
    assert.equal(bytes.readUInt16LE(offset + 8), 0, 'standard stored ZIP');
    assert.equal(bytes.readUInt16LE(offset + 6) & 0x800, 0x800, 'UTF-8 filenames');
    const size = bytes.readUInt32LE(offset + 18);
    const nameLength = bytes.readUInt16LE(offset + 26); const extraLength = bytes.readUInt16LE(offset + 28);
    const name = bytes.toString('utf8', offset + 30, offset + 30 + nameLength);
    const start = offset + 30 + nameLength + extraLength;
    entries.set(name, bytes.subarray(start, start + size)); offset = start + size;
  }
  assert.equal(bytes.readUInt32LE(offset), 0x02014b50, 'central directory present');
  assert.equal(bytes.readUInt32LE(bytes.length - 22), 0x06054b50, 'end of central directory present');
  return entries;
}
async function addLedger(ctx: Awaited<ReturnType<typeof fixture>>) {
  const project = await request(ctx.app).post('/api/projects').send({ name: '在线 WAL 账本' });
  assert.equal(project.status, 201);
  const name = `${randomUUID()}.png`; await writeFile(join(ctx.directory, 'uploads', name), PNG);
  const transaction = await request(ctx.app).post('/api/transactions').send({ date: '2026-12-06', type: 'income', amount: 12345, category: '工程款', project_id: project.body.id, voucher_url: `/uploads/${name}` });
  assert.equal(transaction.status, 201, JSON.stringify(transaction.body));
  const memo = await request(ctx.app).post('/api/memos').send({ title: '备份验收备忘', content: '需随账本保留的现场安排', project_id: project.body.id });
  assert.equal(memo.status, 201, JSON.stringify(memo.body));
  return name;
}

// All network listeners are test-owned loopback servers closed in afterEach; no persistent service.
describe('remote backup API and actual providers', () => {
  for (const provider of ['webdav', 's3'] as const) {
    it(`${provider}: tests unsaved form, encrypts config, uploads a restorable ZIP and keeps its source intact`, async () => {
      const ctx = await fixture({ file: true }); const service = await mock(provider); const config = settings(provider, service.endpoint);
      const initial = await request(ctx.app).get('/api/remote-backup');
      assert.equal(initial.status, 200); assert.equal(initial.body.busy, false); assert.equal(initial.body.credentialStorage, 'Windows 用户加密（DPAPI）');
      const test = await request(ctx.app).post('/api/remote-backup/test').send(config);
      assert.equal(test.status, 200, JSON.stringify(test.body)); assert.equal(test.body.ok, true); assert.ok(test.body.checkedAt); noSecrets(test.body);
      assert.equal(service.objects.size, 0, 'test removes exactly its probe');
      assert.equal((await request(ctx.app).get('/api/remote-backup')).body.settings[provider].endpoint, '', 'test must not save form');
      const saved = await request(ctx.app).put('/api/remote-backup/config').send(config);
      assert.equal(saved.status, 200, JSON.stringify(saved.body)); noSecrets(saved.body);
      assert.equal(saved.body.settings[provider][provider === 'webdav' ? 'password' : 'secretAccessKey'], '');
      assert.equal(saved.body.settings[provider][provider === 'webdav' ? 'hasPassword' : 'hasSecretAccessKey'], true);
      const envelope = JSON.parse(await readFile(join(ctx.directory, 'remote', 'remote-backup-settings.json'), 'utf8'));
      assert.equal(envelope.format, 'engineering-workbench-remote-config'); assert.equal(envelope.version, 1); assert.equal(typeof envelope.protected, 'string'); noSecrets(envelope);
      assert.equal(JSON.parse(await ctx.vault.unprotect(envelope.protected))[provider].endpoint, config[provider].endpoint);
      const name = await addLedger(ctx);
      const sourceBefore = await readFile(ctx.db.name); const walBefore = await readFile(`${ctx.db.name}-wal`);
      const record = await request(ctx.app).post('/api/remote-backup/run').send({});
      assert.equal(record.status, 200, JSON.stringify(record.body)); assert.equal(record.body.status, 'success'); noSecrets(record.body);
      assert.match(record.body.fileName, /^workbench-\d{8}T\d{6}Z-[0-9a-f-]{36}\.zip$/);
      assert.ok(!record.body.remotePath.includes('http'));
      assert.equal(service.objects.size, 1);
      const [path, zip] = [...service.objects][0];
      assert.ok(path.includes('/base%20path/')); assert.ok(path.includes('%E5%A4%87%E4%BB%BD%20one/'));
      if (provider === 's3') assert.ok(path.includes('/backup-bucket/'));
      assert.equal(zip.length, record.body.bytes); assert.equal(hash(zip).toUpperCase(), record.body.sha256);
      const entries = unzipStored(zip); assert.ok(entries.has('uploads/')); assert.equal(entries.size, 4);
      const manifest = JSON.parse(entries.get('backup-manifest.json')!.toString('utf8'));
      assert.equal(manifest.format, 'engineering-workbench-backup'); assert.equal(manifest.formatVersion, 1); assert.equal(manifest.schemaVersion, 3); assert.equal(manifest.attachments, 1);
      for (const [file, detail] of Object.entries(manifest.files) as [string, { bytes: number; sha256: string }][]) { assert.equal(entries.get(file)!.length, detail.bytes); assert.equal(hash(entries.get(file)!).toUpperCase(), detail.sha256); }
      assert.deepEqual(entries.get(`uploads/${name}`), PNG);
      const restored = join(ctx.directory, 'restored.sqlite'); await writeFile(restored, entries.get('workbench.sqlite')!);
      const snapshot = new Database(restored, { readonly: true });
      try {
        assert.equal(snapshot.pragma('integrity_check', { simple: true }), 'ok');
        assert.equal(snapshot.pragma('user_version', { simple: true }), 3);
        assert.deepEqual(snapshot.prepare('SELECT amount, voucher_url FROM transactions').get(), { amount: 12345, voucher_url: `/uploads/${name}` });
        assert.deepEqual(snapshot.prepare('SELECT title,content,project_id FROM memos').get(), { title: '备份验收备忘', content: '需随账本保留的现场安排', project_id: 1 });
        assert.deepEqual(snapshot.pragma('foreign_key_check'), []);
      }
      finally { snapshot.close(); }
      assert.deepEqual(await readFile(ctx.db.name), sourceBefore); assert.deepEqual(await readFile(`${ctx.db.name}-wal`), walBefore);
      const state = (await request(ctx.app).get('/api/remote-backup')).body;
      assert.equal(state.busy, false); assert.equal(state.history[0].id, record.body.id); noSecrets(state);
      assert.equal((await readdir(join(ctx.directory, 'remote'))).some(value => value.startsWith('.remote-backup-')), false);
    });
  }

  it('preserves blank secrets only for the same target/account, stores both provider profiles, and never persists test forms', async () => {
    const ctx = await fixture(); const dav = await mock('webdav'); const s3 = await mock('s3');
    const value = settings('webdav', dav.endpoint); value.s3 = settings('s3', s3.endpoint).s3;
    assert.equal((await request(ctx.app).put('/api/remote-backup/config').send(value)).status, 200);
    const blank = structuredClone(value); blank.webdav.password = ''; blank.s3.secretAccessKey = ''; blank.webdav.prefix = 'other/prefix';
    assert.equal((await request(ctx.app).post('/api/remote-backup/test').send(blank)).status, 200);
    blank.provider = 's3'; assert.equal((await request(ctx.app).post('/api/remote-backup/test').send(blank)).status, 200);
    for (const field of ['endpoint', 'username'] as const) {
      const changed = structuredClone(blank); changed.provider = 'webdav'; changed.webdav[field] = field === 'endpoint' ? `${dav.endpoint}/other` : 'bob';
      const before = dav.calls.length; const response = await request(ctx.app).post('/api/remote-backup/test').send(changed);
      assert.equal(response.status, 400); assert.equal(dav.calls.length, before); noSecrets(response.body);
    }
    for (const field of ['endpoint', 'bucket', 'region', 'accessKeyId', 'forcePathStyle'] as const) {
      const changed = structuredClone(blank);
      if (field === 'forcePathStyle') changed.s3.forcePathStyle = false; else changed.s3[field] = `${changed.s3[field]}-different`;
      const before = s3.calls.length; const response = await request(ctx.app).post('/api/remote-backup/test').send(changed);
      assert.equal(response.status, 400); assert.equal(s3.calls.length, before); noSecrets(response.body);
    }
    const state = (await request(ctx.app).get('/api/remote-backup')).body;
    assert.equal(state.settings.provider, 'webdav'); assert.equal(state.settings.webdav.prefix, value.webdav.prefix); assert.equal(state.settings.s3.hasSecretAccessKey, true);
  });

  it('reports real busy state and rejects duplicate test/config/run operations with 409', async () => {
    const ctx = await fixture(); const service = await mock('webdav'); const value = settings('webdav', service.endpoint);
    assert.equal((await request(ctx.app).put('/api/remote-backup/config').send(value)).status, 200);
    const hold = await service.hold();
    const pending = request(ctx.app).post('/api/remote-backup/test').send(value).then(response => response);
    await hold.entered;
    assert.equal((await request(ctx.app).get('/api/remote-backup')).body.busy, true);
    assert.equal((await request(ctx.app).post('/api/remote-backup/test').send(value)).status, 409);
    assert.equal((await request(ctx.app).put('/api/remote-backup/config').send(value)).status, 409);
    assert.equal((await request(ctx.app).post('/api/remote-backup/run').send({})).status, 409);
    hold.release(); assert.equal((await pending).status, 200);
    assert.equal((await request(ctx.app).get('/api/remote-backup')).body.busy, false);
  });

  it('records 401/network failures, rejects redirects, does not overwrite existing data, and leaves its ledger unchanged', async () => {
    const ctx = await fixture({ file: true }); const service = await mock('webdav'); const value = settings('webdav', service.endpoint);
    assert.equal((await request(ctx.app).put('/api/remote-backup/config').send(value)).status, 200); await addLedger(ctx);
    const source = await readFile(ctx.db.name); const wal = await readFile(`${ctx.db.name}-wal`);
    for (const mode of ['auth', 'network', 'redirect', 'collision'] as const) {
      service.fail(mode); const before = service.calls.length;
      const response = await request(ctx.app).post('/api/remote-backup/run').send({});
      assert.equal(response.status, mode === 'collision' ? 409 : 502, JSON.stringify(response.body)); noSecrets(response.body);
      assert.ok(!service.calls.slice(before).some(call => call.method === 'PUT'));
      const state = (await request(ctx.app).get('/api/remote-backup')).body;
      assert.equal(state.history[0].status, 'failed'); assert.equal(state.busy, false); noSecrets(state);
    }
    assert.equal(service.objects.size, 0); assert.deepEqual(await readFile(ctx.db.name), source); assert.deepEqual(await readFile(`${ctx.db.name}-wal`), wal);
    assert.equal((await request(ctx.app).get('/api/remote-backup')).body.history.length, 4);
  });

  it('bounds timeouts and removes a successfully written probe even when verification fails', async () => {
    const ctx = await fixture({ timeout: 150 }); const service = await mock('webdav'); const value = settings('webdav', service.endpoint);
    service.fail('length'); const mismatch = await request(ctx.app).post('/api/remote-backup/test').send(value);
    assert.equal(mismatch.status, 502); assert.equal(service.objects.size, 0); assert.ok(service.calls.some(call => call.method === 'DELETE'));
    service.fail('slow'); const start = Date.now(); const timedOut = await request(ctx.app).post('/api/remote-backup/test').send(value);
    assert.equal(timedOut.status, 504); assert.ok(Date.now() - start < 5_000); assert.equal((await request(ctx.app).get('/api/remote-backup')).body.busy, false);
  });

  it('rejects unsafe paths and missing attachment references before uploading, and enforces source limits', async () => {
    const ctx = await fixture(); const service = await mock('webdav'); const value = settings('webdav', service.endpoint);
    assert.equal((await request(ctx.app).put('/api/remote-backup/config').send(value)).status, 200);
    ctx.db.prepare("INSERT INTO projects(name) VALUES('引用验证')").run();
    ctx.db.prepare("INSERT INTO transactions(date,type,amount,category,project_id,voucher_url) VALUES('2026-12-06','income',1,'工程款',1,?)").run(`/uploads/${randomUUID()}.png`);
    const response = await request(ctx.app).post('/api/remote-backup/run').send({});
    assert.equal(response.status, 409); assert.equal(service.calls.length, 0); assert.equal((await request(ctx.app).get('/api/remote-backup')).body.history[0].status, 'failed');
    ctx.db.prepare('DELETE FROM transactions').run();
    const linkedName = `${randomUUID()}.png`; const outside = join(ctx.directory, 'outside.png'); await writeFile(outside, PNG);
    try {
      await symlink(outside, join(ctx.directory, 'uploads', linkedName));
      assert.equal((await request(ctx.app).post('/api/remote-backup/run').send({})).status, 409); assert.equal(service.calls.length, 0);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error; }
    assert.equal(MAX_REMOTE_BACKUP_BYTES, 256 * 1024 * 1024);
    assert.equal((await request(ctx.app).post('/api/remote-backup/run').send({ provider: 's3' })).status, 400);
  });

  it('enforces the actual 256 MiB source-total limit before network activity', async () => {
    const ctx = await fixture(); const service = await mock('webdav');
    assert.equal((await request(ctx.app).put('/api/remote-backup/config').send(settings('webdav', service.endpoint))).status, 200);
    const { open } = await import('node:fs/promises');
    for (let index = 0; index < 26; index++) {
      const file = await open(join(ctx.directory, 'uploads', `${randomUUID()}.png`), 'wx');
      try { await file.truncate(10 * 1024 * 1024); } finally { await file.close(); }
    }
    const response = await request(ctx.app).post('/api/remote-backup/run').send({});
    assert.equal(response.status, 413); assert.equal(service.calls.length, 0);
    assert.equal((await request(ctx.app).get('/api/remote-backup')).body.history[0].status, 'failed');
  });

  it('retains only the latest twenty records and restores encrypted settings/history through a shared test vault', async () => {
    const ctx = await fixture(); const directory = join(ctx.directory, 'remote');
    // Seed only the history file; all test files are inside this fixture's temporary root.
    const { mkdir } = await import('node:fs/promises'); await mkdir(directory);
    const history = Array.from({ length: 25 }, (_, index) => ({ id: `old-${index}`, provider: 'webdav', startedAt: new Date().toISOString(), completedAt: new Date().toISOString(), status: 'failed', fileName: 'old.zip', remotePath: 'prefix/old.zip', bytes: 0, sha256: '', message: '失败' }));
    await writeFile(join(directory, 'remote-backup-history.json'), JSON.stringify(history));
    assert.equal((await request(ctx.app).get('/api/remote-backup')).body.history.length, 20);
    assert.equal((await request(ctx.app).post('/api/remote-backup/run').send({})).status, 400);
    const state = (await request(ctx.app).get('/api/remote-backup')).body;
    assert.equal(state.history.length, 20); assert.notEqual(state.history[0].id, 'old-0'); assert.equal(state.history[1].id, 'old-0'); assert.equal(state.history[19].id, 'old-18');
    const service = await mock('webdav'); const value = settings('webdav', service.endpoint);
    assert.equal((await request(ctx.app).put('/api/remote-backup/config').send(value)).status, 200);
    const restored = createApp({ dbPath: ':memory:', uploadDir: join(ctx.directory, 'uploads'), remoteBackupDir: directory, remoteBackupVault: ctx.vault, clientDist: join(ctx.directory, 'client') });
    try {
      const restoredState = (await request(restored.app).get('/api/remote-backup')).body;
      assert.deepEqual(restoredState.history, state.history); assert.equal(restoredState.settings.webdav.hasPassword, true); noSecrets(restoredState);
      value.webdav.password = '';
      assert.equal((await request(restored.app).post('/api/remote-backup/test').send(value)).status, 200);
    } finally { restored.db.close(); }
  });
});

describe('remote target validation without network or disk', () => {
  it('uses real Windows CurrentUser DPAPI, or explicitly rejects persistent credentials on other platforms', async () => {
    const vault = new DpapiRemoteBackupVault();
    const plaintext = JSON.stringify({ password: PASSWORD, secretAccessKey: SECRET, unicode: '中文用户' });
    if (process.platform !== 'win32') {
      await assert.rejects(vault.protect(plaintext), { status: 501 });
      await assert.rejects(vault.unprotect('AAAA'), { status: 501 });
      return;
    }
    const encrypted = await vault.protect(plaintext); noSecrets(encrypted);
    assert.notEqual(Buffer.from(encrypted, 'base64').toString('utf8'), plaintext);
    assert.equal(await new DpapiRemoteBackupVault().unprotect(encrypted), plaintext);
  });

  it('rejects userinfo, queries, fragments, redirects-to-public HTTP targets and traversal before normalization', () => {
    for (const endpoint of ['https://alice:secret@example.com/dav', 'https://example.com/dav?x=1', 'https://example.com/dav#x', 'http://example.com/dav', 'https://example.com/a/../b', 'https://example.com/a/%2e%2e/b', 'https://example.com/a/%252e%252e/b', 'https://example.com/a%2Fb', 'https://example.com/a\\b']) {
      assert.throws(() => normalizeRemoteSettings(settings('webdav', endpoint)), { status: 400 });
    }
    for (const prefix of ['../secret', 'a/../b', '/absolute', 'a//b', 'a\\b', 'a/%2e%2e']) {
      const value = settings('webdav', 'https://example.com/dav'); value.webdav.prefix = prefix;
      assert.throws(() => normalizeRemoteSettings(value), { status: 400 });
    }
    const anonymous = settings('webdav', 'http://localhost:1234/dav'); anonymous.webdav.username = ''; anonymous.webdav.password = '';
    assert.equal(normalizeRemoteSettings(anonymous).webdav.password, '');
    const s3 = settings('s3', 'https://example.com/s3'); delete s3.s3.region;
    assert.equal(normalizeRemoteSettings(s3).s3.region, 'us-east-1');
    const httpVirtualHost = settings('s3', 'http://localhost:1234/s3'); httpVirtualHost.s3.forcePathStyle = false;
    assert.throws(() => normalizeRemoteSettings(httpVirtualHost), { status: 400 });
    httpVirtualHost.s3.endpoint = 'https://objects.example.com/s3';
    assert.equal(normalizeRemoteSettings(httpVirtualHost).s3.forcePathStyle, false);
  });
});
