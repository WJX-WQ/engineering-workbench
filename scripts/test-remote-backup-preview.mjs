#!/usr/bin/env node
/** Repeatable browser + artifact acceptance against preview-remote-backup.mjs. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { chromium, expect } from '@playwright/test';

const metadataPath = process.argv[2];
assert(metadataPath, 'Usage: node scripts/test-remote-backup-preview.mjs <preview.json>');
const metadata = JSON.parse(await readFile(metadataPath, 'utf8'));
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(metadata.base));
const evidence = { startedAt: new Date().toISOString(), url: metadata.base, checks: [], screenshots: [] };
const evidenceRoot = join(dirname(metadataPath), 'browser-acceptance');
await mkdir(evidenceRoot, { recursive: true });
const hash = (buffer) => createHash('sha256').update(buffer).digest('hex').toUpperCase();
async function request(path, method = 'GET', body) {
  const response = await fetch(`${metadata.base}/api${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() };
}
async function fixture(provider, mode = 'ok', delayMs = 0) { const response = await fetch(`${metadata.fixture[provider]}/__fixture/mode`, { method: 'POST', body: JSON.stringify({ mode, delayMs }) }); assert(response.ok); }
function unzip(buffer) {
  const entries = new Map();
  // Read the central directory rather than assuming ZIP data-descriptor flags.
  let end = buffer.length - 22;
  while (end >= Math.max(0, buffer.length - 65558) && buffer.readUInt32LE(end) !== 0x06054b50) end--;
  assert(end >= 0, 'ZIP central directory');
  let position = buffer.readUInt32LE(end + 16);
  const count = buffer.readUInt16LE(end + 10);
  for (let index = 0; index < count; index++) {
    assert.equal(buffer.readUInt32LE(position), 0x02014b50);
    const method = buffer.readUInt16LE(position + 10);
    const compressed = buffer.readUInt32LE(position + 20);
    const nameLength = buffer.readUInt16LE(position + 28);
    const extraLength = buffer.readUInt16LE(position + 30);
    const commentLength = buffer.readUInt16LE(position + 32);
    const local = buffer.readUInt32LE(position + 42);
    const name = buffer.toString('utf8', position + 46, position + 46 + nameLength);
    assert(!name.startsWith('/') && !name.split('/').includes('..'), 'Safe ZIP entry');
    assert.equal(buffer.readUInt32LE(local), 0x04034b50);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const payload = buffer.subarray(start, start + compressed);
    assert([0,8].includes(method), `ZIP method ${method}`);
    entries.set(name, method === 0 ? payload : inflateRawSync(payload));
    position += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}
async function verifyArtifact(provider, record) {
  const remote = await (await fetch(`${metadata.fixture[provider]}/__fixture/state`)).json();
  const object = remote.objects.find((object) => object.key.endsWith(`/${record.fileName}`));
  assert(object, 'Uploaded object exists');
  const buffer = Buffer.from(await (await fetch(`${metadata.fixture[provider]}/__fixture/download/${encodeURIComponent(object.key)}`)).arrayBuffer());
  assert.equal(buffer.length, record.bytes); assert.equal(hash(buffer), record.sha256.toUpperCase());
  const entries = unzip(buffer);
  const manifest = JSON.parse(entries.get('backup-manifest.json').toString());
  assert.equal(manifest.format, 'engineering-workbench-backup'); assert.equal(manifest.formatVersion, 1);
  for (const [name, description] of Object.entries(manifest.files)) { assert(entries.has(name), name); assert.equal(entries.get(name).length, description.bytes); assert.equal(hash(entries.get(name)), description.sha256.toUpperCase()); }
  assert(entries.has('uploads/'), 'Empty/nonempty uploads directory marker');
  assert([...entries.keys()].some((name) => name.startsWith('uploads/') && name.endsWith('.png')));
  const databasePath = join(evidenceRoot, `${provider}-snapshot.sqlite`);
  await writeFile(databasePath, entries.get('workbench.sqlite'), { flag: 'wx' });
  const db = new Database(databasePath, { readonly: true, fileMustExist: true });
  try { assert.equal(db.pragma('integrity_check', { simple: true }), 'ok'); assert.equal(db.prepare('SELECT count(*) AS count FROM transactions').get().count, 1); assert.equal(db.prepare('SELECT name FROM projects').get().name, '远程备份测试项目（独立账套）'); }
  finally { db.close(); }
  assert(!buffer.includes(Buffer.from(metadata.settings.webdav.password)), 'Archive excludes DAV secret');
  assert(!buffer.includes(Buffer.from(metadata.settings.s3.secretAccessKey)), 'Archive excludes S3 secret');
  evidence.checks.push({ name: `${provider} ZIP contains restorable SQLite, PNG, hashes; no credentials`, ok: true, bytes: buffer.length, sha256: hash(buffer) });
}
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1366, height: 1000 } });
const pageErrors = [];
page.on('pageerror', (error) => pageErrors.push(error.message));
const form = page.getByRole('form', { name: '远程备份配置' });
async function screenshot(name) { const path = join(evidenceRoot, name); await page.screenshot({ path, fullPage: true }); evidence.screenshots.push(path); }
try {
  const before = await request('/transactions'); assert.equal(before.status, 200);
  const state = await request('/remote-backup'); assert.equal(state.status, 200);
  assert.equal(state.body.settings.webdav.password, ''); assert.equal(state.body.settings.s3.secretAccessKey, '');
  const encrypted = await readFile(join(metadata.data, 'remote-backup-settings.json'), 'utf8');
  assert.equal(JSON.parse(encrypted).format, 'engineering-workbench-remote-config');
  assert(!encrypted.includes(metadata.settings.webdav.password)); assert(!encrypted.includes(metadata.settings.s3.secretAccessKey));
  await page.goto(`${metadata.base}/settings`);
  await expect(page.getByRole('heading', { name: '远程备份', exact: true })).toBeVisible();
  await expect(form.getByLabel('WebDAV 服务地址', { exact: false })).toHaveValue(metadata.settings.webdav.endpoint);
  await expect(form.locator('input[autocomplete="new-password"]')).toHaveValue('');
  await expect(page.getByRole('button', { name: '立即远程备份', exact: true })).toBeEnabled();
  await form.getByRole('button', { name: '测试连接', exact: true }).click();
  await expect(page.locator('.remote-backup-feedback .settings-success')).toBeVisible({ timeout: 30000 });
  await expect(form.getByRole('button', { name: '测试连接', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '立即远程备份', exact: true }).click();
  await expect(page.locator('.remote-backup-feedback .settings-success')).toContainText('远程备份已完成', { timeout: 30000 });
  let current = (await request('/remote-backup')).body;
  await verifyArtifact('webdav', current.history[0]);
  await screenshot('webdav-success.png');
  await form.getByRole('radio', { name: 'S3 对象存储' }).check();
  await expect(page.getByRole('button', { name: '立即远程备份', exact: true })).toBeDisabled();
  await form.getByRole('button', { name: '保存配置', exact: true }).click();
  await expect(page.locator('.remote-backup-feedback .settings-success')).toContainText('配置已保存');
  await form.getByRole('button', { name: '测试连接', exact: true }).click();
  await expect(page.locator('.remote-backup-feedback .settings-success')).toBeVisible({ timeout: 30000 });
  await expect(form.getByRole('button', { name: '测试连接', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '立即远程备份', exact: true }).click();
  await expect(page.locator('.remote-backup-feedback .settings-success')).toContainText('远程备份已完成', { timeout: 30000 });
  current = (await request('/remote-backup')).body;
  await verifyArtifact('s3', current.history[0]);
  await screenshot('s3-success.png');
  await form.locator('input[autocomplete="new-password"]').fill('wrong-test-secret');
  await form.getByRole('button', { name: '测试连接', exact: true }).click();
  await expect(page.locator('.remote-backup-feedback [role="alert"]')).toBeVisible({ timeout: 30000 });
  assert(!await page.locator('.remote-backup-feedback').innerText().then((text) => text.includes('wrong-test-secret')));
  await form.locator('input[autocomplete="new-password"]').fill('');
  await fixture('s3', 'auth');
  await page.getByRole('button', { name: '立即远程备份', exact: true }).click();
  await expect(page.locator('.remote-backup-feedback [role="alert"]')).toBeVisible({ timeout: 30000 });
  await expect(page.locator('.remote-backup-history tbody tr').first()).toContainText('失败');
  await screenshot('failed-auth.png');
  await fixture('s3', 'ok');
  evidence.checks.push({ name: 'Authentication errors surfaced; failed backup recorded without secrets', ok: true });
  await page.setViewportSize({ width: 1000, height: 700 });
  await form.scrollIntoViewIfNeeded();
  const overflow = await page.locator('.remote-backup-panel').evaluate((element) => ({ width: element.clientWidth, scroll: element.scrollWidth }));
  assert(overflow.scroll <= overflow.width + 1, JSON.stringify(overflow));
  await screenshot('minimum-width-1000.png');
  evidence.checks.push({ name: 'Desktop minimum width: no panel overflow; controls reachable', ok: true, ...overflow });
  await fixture('s3', 'ok', 150);
  const pending = request('/remote-backup/run', 'POST', {});
  await expect.poll(async () => (await request('/remote-backup')).body.busy).toBe(true);
  const started = performance.now();
  const dashboard = await request('/dashboard'); assert.equal(dashboard.status, 200); assert(performance.now() - started < 1500);
  const duplicate = await request('/remote-backup/run', 'POST', {}); assert.equal(duplicate.status, 409);
  const completed = await pending; assert.equal(completed.status, 200);
  await fixture('s3', 'ok');
  evidence.checks.push({ name: 'Concurrent backup rejected with 409; ledger reads stay responsive', ok: true });
  const after = await request('/transactions'); assert.deepEqual(after.body, before.body);
  evidence.checks.push({ name: 'Ledger and attachment references unchanged after success and failure', ok: true });
  assert.deepEqual(pageErrors, []);
  await page.setViewportSize({ width: 1366, height: 1000 });
  await page.reload(); await expect(form).toBeVisible();
  await page.locator('.app-main').evaluate((element) => { element.scrollTop = 0; });
  const localBackup = page.getByRole('button', { name: '立即本地备份', exact: true });
  await expect(localBackup).toBeInViewport(); await expect(localBackup).toBeDisabled();
  await expect(page.getByText('本地备份请使用桌面程序；远程备份可在下方操作。', { exact: true })).toBeVisible();
  await screenshot('ready-for-review.png');
  evidence.ok = true;
} catch (error) { evidence.ok = false; evidence.error = error.stack; await screenshot('failure.png').catch(() => {}); process.exitCode = 1; }
finally { await fixture('s3', 'ok').catch(() => {}); evidence.completedAt = new Date().toISOString(); evidence.pageErrors = pageErrors; await writeFile(join(evidenceRoot, 'evidence.json'), JSON.stringify(evidence, null, 2)); await browser.close(); }
console.log(JSON.stringify(evidence, null, 2));
