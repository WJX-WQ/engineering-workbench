#!/usr/bin/env node
/** Isolated local preview. Never reads an existing ledger; every launch owns a new temp directory. */
import assert from 'node:assert/strict';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server/src/app.ts';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const artifacts = join(projectRoot, 'test-results', 'remote-backup');
await mkdir(artifacts, { recursive: true });
const root = await mkdtemp(join(artifacts, 'preview-'));
const data = join(root, 'data');
await mkdir(data);
const APP_PORT = 4317;
const DAV_PORT = 4321;
const S3_PORT = 4322;
const credentials = { webdav: { username: 'preview-user', password: 'preview-dav-only' }, s3: { accessKeyId: 'PREVIEWACCESSKEY', secretAccessKey: 'preview-s3-only', region: 'us-east-1', bucket: 'workbench-preview' } };
const objects = { webdav: new Map(), s3: new Map() };
const events = [];
let mode = 'ok';
let delayMs = 0;
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, value) => createHmac('sha256', key).update(value).digest();
const awsEncode = (value) => encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
function verifyS3(request, payload) {
  const authorization = request.headers.authorization || '';
  const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request,\s*SignedHeaders=([^,]+),\s*Signature=([0-9a-f]{64})$/.exec(authorization);
  assert(match, 'S3 Authorization format');
  const [, access, date, region, names, signature] = match;
  assert.equal(access, credentials.s3.accessKeyId);
  assert.equal(region, credentials.s3.region);
  const url = new URL(request.url, `http://${request.headers.host}`);
  assert.equal(request.headers['x-amz-content-sha256'], sha256(payload));
  const headers = names.split(';').map((name) => `${name}:${String(request.headers[name] ?? '').trim().replace(/\s+/g, ' ')}\n`).join('');
  const query = [...url.searchParams.entries()].map(([key, value]) => [awsEncode(key), awsEncode(value)]).sort((a,b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1])).map(([key, value]) => `${key}=${value}`).join('&');
  const path = url.pathname.split('/').map((part) => awsEncode(decodeURIComponent(part))).join('/');
  const canonical = [request.method, path, query, headers, names, sha256(payload)].join('\n');
  const scope = `${date}/${region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', request.headers['x-amz-date'], scope, sha256(canonical)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${credentials.s3.secretAccessKey}`, date), region), 's3'), 'aws4_request');
  const expected = hmac(signingKey, toSign).toString('hex');
  assert(timingSafeEqual(Buffer.from(signature), Buffer.from(expected)), 'S3 Signature mismatch');
  assert(url.pathname.startsWith(`/${credentials.s3.bucket}/`), 'S3 bucket/path style');
}
function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}
async function handle(provider, request, response) {
  const url = new URL(request.url || '/', `http://${request.headers.host}`);
  // Fixture controls exist only on the loopback-only mock. They never touch the app ledger.
  if (url.pathname === '/__fixture/state') {
    json(response, 200, { provider, mode, root, objects: [...objects[provider]].map(([key, value]) => ({ key, bytes: value.length, sha256: sha256(value) })), events }); return;
  }
  if (url.pathname === '/__fixture/mode' && request.method === 'POST') {
    const body = []; for await (const chunk of request) body.push(chunk);
    const value = JSON.parse(Buffer.concat(body).toString() || '{}');
    if (!['ok','auth','fail','length','redirect','disconnect'].includes(value.mode)) { json(response, 400, { error: 'Invalid fixture mode' }); return; }
    mode = value.mode; delayMs = Math.min(3000, Math.max(0, Number(value.delayMs) || 0));
    json(response, 200, { mode, delayMs }); return;
  }
  if (url.pathname.startsWith('/__fixture/download/')) {
    const key = decodeURIComponent(url.pathname.slice('/__fixture/download/'.length));
    const payload = objects[provider].get(key);
    if (!payload) { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': payload.length }); response.end(payload); return;
  }
  const body = []; for await (const chunk of request) { body.push(chunk); if (body.reduce((n, chunk) => n + chunk.length, 0) > 268435456) { response.writeHead(413); response.end(); return; } }
  const payload = Buffer.concat(body);
  try {
    if (provider === 'webdav') assert.equal(request.headers.authorization, `Basic ${Buffer.from(`${credentials.webdav.username}:${credentials.webdav.password}`).toString('base64')}`);
    else verifyS3(request, payload);
  } catch { response.writeHead(401); response.end('Fixture authentication rejected'); events.push({ provider, method: request.method, path: url.pathname, status: 401 }); return; }
  if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
  if (mode === 'disconnect') { request.socket.destroy(); return; }
  if (mode === 'auth') { response.writeHead(401); response.end(); return; }
  if (mode === 'redirect') { response.writeHead(307, { Location: `http://127.0.0.1:${S3_PORT}/do-not-follow` }); response.end(); return; }
  if (mode === 'fail') { response.writeHead(503); response.end('Fixture unavailable'); return; }
  const key = decodeURIComponent(url.pathname);
  const store = objects[provider];
  if (request.method === 'MKCOL') { response.writeHead(201); response.end(); return; }
  if (request.method === 'HEAD') {
    const object = store.get(key); const status = object ? 200 : 404;
    events.push({ provider, method: 'HEAD', path: key, status });
    response.writeHead(status, object ? { 'Content-Length': mode === 'length' ? object.length + 1 : object.length } : {}); response.end(); return;
  }
  if (request.method === 'PUT') {
    if (store.has(key) || request.headers['if-none-match'] !== '*') { response.writeHead(412); response.end(); return; }
    store.set(key, payload);
    if (key.endsWith('.zip')) { const output = join(root, 'remote-objects', provider); await mkdir(output, { recursive: true }); await writeFile(join(output, key.split('/').at(-1)), payload, { flag: 'wx' }); }
    events.push({ provider, method: 'PUT', path: key, bytes: payload.length, status: 201 });
    response.writeHead(201, { ETag: `"${sha256(payload)}"` }); response.end(); return;
  }
  if (request.method === 'GET') {
    const object = store.get(key); if (!object) { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { 'Content-Length': object.length }); response.end(object); return;
  }
  if (request.method === 'DELETE') {
    if (key.endsWith('.zip')) { response.writeHead(403); response.end('Fixture refuses backup deletion'); return; }
    store.delete(key); events.push({ provider, method: 'DELETE', path: key, status: 204 }); response.writeHead(204); response.end(); return;
  }
  response.writeHead(405); response.end();
}
const servers = [];
async function listen(server, port) { await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); }); servers.push(server); }
let app;
try {
  for (const [provider, port] of [['webdav', DAV_PORT], ['s3', S3_PORT]]) {
    await listen(createServer((request, response) => { void handle(provider, request, response).catch((error) => { console.error(`Mock ${provider}: ${error.message}`); if (!response.headersSent) response.writeHead(500); response.end(); }); }), port);
  }
  app = createApp({ dbPath: join(data, 'workbench.sqlite'), uploadDir: join(data, 'uploads'), clientDist: join(projectRoot, 'client', 'dist') });
  await listen(createServer(app.app), APP_PORT);
  const base = `http://127.0.0.1:${APP_PORT}`;
  async function post(path, body) { const result = await fetch(`${base}/api${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); assert(result.ok, `Seed ${path}: ${await result.clone().text()}`); return result.json(); }
  const project = await post('/projects', { name: '远程备份测试项目（独立账套）', location: '本机隔离环境', note: '仅用于验收，无正式数据。' });
  const form = new FormData(); form.append('kind', 'voucher'); form.append('file', new Blob([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64')], { type: 'image/png' }), '测试凭证.png');
  const uploaded = await fetch(`${base}/api/uploads`, { method: 'POST', body: form }); assert(uploaded.ok, await uploaded.clone().text());
  const voucher = await uploaded.json();
  await post('/transactions', { project_id: project.id, date: '2026-12-06', type: 'expense', amount: 128050, category: '材料款', counterparty: '本机测试材料商', note: '验证数据库及凭证共同进入远程备份', voucher_url: voucher.url });
  const settings = { provider: 'webdav', webdav: { endpoint: `http://127.0.0.1:${DAV_PORT}/dav`, prefix: '工程备份/预览', ...credentials.webdav }, s3: { endpoint: `http://127.0.0.1:${S3_PORT}`, prefix: '工程备份/预览', ...credentials.s3, forcePathStyle: true } };
  const saved = await fetch(`${base}/api/remote-backup/config`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(settings) });
  assert(saved.ok, `Preview config: ${await saved.clone().text()}`);
  const information = { root, data, base, settings, fixture: { webdav: `http://127.0.0.1:${DAV_PORT}`, s3: `http://127.0.0.1:${S3_PORT}` }, note: 'Only dummy fixture credentials. Both services loopback only. Existing ledgers were never opened.' };
  await writeFile(join(root, 'preview.json'), JSON.stringify(information, null, 2));
  console.log(JSON.stringify({ ready: true, url: `${base}/settings`, root, metadata: join(root, 'preview.json'), fixture: information.fixture }));
} catch (error) {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  app?.db.close(); throw error;
}
let stopping = false;
async function stop() { if (stopping) return; stopping = true; await Promise.all(servers.map((server) => new Promise((resolve) => { server.close(resolve); server.closeIdleConnections?.(); }))); app?.db.close(); }
process.on('SIGINT', () => { void stop(); });
process.on('SIGTERM', () => { void stop(); });
