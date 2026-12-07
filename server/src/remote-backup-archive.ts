import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, readdir, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { SqliteDatabase } from './db.js';
import { isGeneratedFileName, MAX_UPLOAD_BYTES } from './uploads.js';
import { ApiError } from './validation.js';
import { assertSafePaths, ensureSafeDirectory } from './remote-backup-vault.js';

export const MAX_REMOTE_BACKUP_BYTES = 256 * 1024 * 1024;
const MAX_ENTRIES = 20_000;
interface Digest { bytes: number; sha256: string }
interface ZipEntry { name: string; path?: string; buffer?: Buffer }
export interface RemoteBackupArchive extends Digest { path: string; cleanup(): Promise<void> }
const crcTable = Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value & 1) ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
function crc32(bytes: Buffer): number {
  let value = 0xffffffff;
  for (const byte of bytes) value = crcTable[(value ^ byte) & 255] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}
function limit(bytes: number): void {
  if (!Number.isSafeInteger(bytes) || bytes > MAX_REMOTE_BACKUP_BYTES) throw new ApiError(413, '远程备份源文件总量或 ZIP 超过 256 MiB 限额');
}
async function readRegular(path: string, maximum: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await file.stat();
    const link = await lstat(path);
    if (!info.isFile() || !link.isFile() || link.isSymbolicLink() || link.ino !== info.ino || link.dev !== info.dev) throw new ApiError(409, '备份源文件不是稳定的普通文件');
    if (info.size > maximum) throw new ApiError(413, '备份源文件超过大小限额');
    // A fixed-size read plus one-byte EOF check cannot allocate unbounded memory if a source grows.
    const bytes = Buffer.alloc(info.size);
    let position = 0;
    while (position < bytes.length) {
      const part = await file.read(bytes, position, bytes.length - position, null);
      if (!part.bytesRead) break;
      position += part.bytesRead;
    }
    const extra = await file.read(Buffer.alloc(1), 0, 1, null);
    const after = await file.stat();
    if (position !== bytes.length || extra.bytesRead || after.size !== info.size || after.mtimeMs !== info.mtimeMs) throw new ApiError(409, '备份期间源文件发生变化或超过大小限额');
    return bytes;
  } finally { await file.close(); }
}

/** Small standard ZIP32 writer: UTF-8 filenames, store method, CRC32 and central directory. */
async function zip(destination: string, entries: ZipEntry[], createdAt: Date): Promise<Digest> {
  const output = await open(destination, 'wx', 0o600);
  const digest = createHash('sha256');
  const central: Buffer[] = [];
  let offset = 0;
  const year = Math.min(2107, Math.max(1980, createdAt.getUTCFullYear()));
  const dosTime = (createdAt.getUTCHours() << 11) | (createdAt.getUTCMinutes() << 5) | Math.floor(createdAt.getUTCSeconds() / 2);
  const dosDate = ((year - 1980) << 9) | ((createdAt.getUTCMonth() + 1) << 5) | createdAt.getUTCDate();
  async function write(bytes: Buffer) {
    limit(offset + bytes.length);
    let position = 0;
    while (position < bytes.length) position += (await output.write(bytes, position, bytes.length - position, null)).bytesWritten;
    digest.update(bytes);
    offset += bytes.length;
  }
  try {
    for (const entry of entries) {
      const name = Buffer.from(entry.name, 'utf8');
      const data = entry.buffer ?? (entry.path ? await readRegular(entry.path, MAX_REMOTE_BACKUP_BYTES) : Buffer.alloc(0));
      const checksum = crc32(data);
      const localOffset = offset;
      const header = Buffer.alloc(30);
      header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x800, 6);
      header.writeUInt16LE(dosTime, 10); header.writeUInt16LE(dosDate, 12); header.writeUInt32LE(checksum, 14);
      header.writeUInt32LE(data.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(name.length, 26);
      await write(header); await write(name); await write(data);
      const directory = Buffer.alloc(46);
      directory.writeUInt32LE(0x02014b50, 0); directory.writeUInt16LE(20, 4); directory.writeUInt16LE(20, 6); directory.writeUInt16LE(0x800, 8);
      directory.writeUInt16LE(dosTime, 12); directory.writeUInt16LE(dosDate, 14); directory.writeUInt32LE(checksum, 16);
      directory.writeUInt32LE(data.length, 20); directory.writeUInt32LE(data.length, 24); directory.writeUInt16LE(name.length, 28);
      directory.writeUInt32LE(entry.name.endsWith('/') ? 0x10 : 0, 38); directory.writeUInt32LE(localOffset, 42);
      central.push(directory, name);
    }
    const centralOffset = offset;
    for (const bytes of central) await write(bytes);
    const trailer = Buffer.alloc(22);
    trailer.writeUInt32LE(0x06054b50, 0); trailer.writeUInt16LE(entries.length, 8); trailer.writeUInt16LE(entries.length, 10);
    trailer.writeUInt32LE(offset - centralOffset, 12); trailer.writeUInt32LE(centralOffset, 16);
    await write(trailer);
    await output.sync();
    return { bytes: offset, sha256: digest.digest('hex').toUpperCase() };
  } finally { await output.close(); }
}

/** Online SQLite backup reads committed WAL pages without touching live journal mode or ledger rows. */
export async function createRemoteBackupArchive(db: SqliteDatabase, uploads: string, workDirectory: string): Promise<RemoteBackupArchive> {
  await ensureSafeDirectory(workDirectory);
  const sourceNames = await readdir(uploads);
  if (sourceNames.length > MAX_ENTRIES - 3) throw new ApiError(413, '附件数量超过远程备份限额');
  if (sourceNames.some(name => !isGeneratedFileName(name))) throw new ApiError(409, '附件目录包含非标准文件名，不能安全备份');
  await assertSafePaths([
    { path: uploads, kind: 'directory' },
    ...sourceNames.map(name => ({ path: join(uploads, name), kind: 'file' as const })),
    ...(db.name !== ':memory:' && db.name !== '' ? [{ path: resolve(db.name), kind: 'file' as const }] : []),
  ]);
  // Refuse oversized source sets before snapshotting/copying. The progress check also bounds a changing DB.
  let total = 0;
  for (const name of sourceNames) {
    const size = (await lstat(join(uploads, name))).size;
    if (size > MAX_UPLOAD_BYTES) throw new ApiError(413, '备份中的单个附件超过 10 MiB');
    total += size;
    limit(total);
  }
  const stage = await mkdtemp(join(workDirectory, '.remote-backup-'));
  let removed = false;
  async function cleanup() {
    if (removed) return;
    // Only the fresh mkdtemp child belongs to this operation. Verify immediately before removal.
    if (dirname(stage) !== resolve(workDirectory) || !stage.startsWith(join(resolve(workDirectory), '.remote-backup-'))) throw new ApiError(500, '备份临时目录边界无效');
    await assertSafePaths([{ path: stage, kind: 'directory' }]);
    await rm(stage, { recursive: true, force: true });
    removed = true;
  }
  try {
    const snapshotPath = join(stage, 'workbench.sqlite');
    const pageSize = db.pragma('page_size', { simple: true }) as number;
    await db.backup(snapshotPath, { progress: progress => { limit(total + progress.totalPages * pageSize); return 128; } });
    const snapshotWriter = new Database(snapshotPath, { fileMustExist: true });
    try { snapshotWriter.pragma('journal_mode = DELETE'); } finally { snapshotWriter.close(); }
    const databaseBytes = await readRegular(snapshotPath, MAX_REMOTE_BACKUP_BYTES);
    total += databaseBytes.length;
    limit(total);
    const snapshot = new Database(snapshotPath, { readonly: true, fileMustExist: true });
    let schemaVersion: number;
    try {
      snapshot.pragma('query_only = ON');
      const integrity = snapshot.pragma('integrity_check') as Record<string, unknown>[];
      if (integrity.length !== 1 || Object.values(integrity[0])[0] !== 'ok') throw new ApiError(409, '账本完整性检查未通过，未上传备份');
      if ((snapshot.pragma('foreign_key_check') as unknown[]).length) throw new ApiError(409, '账本含有无效关联，未上传备份');
      schemaVersion = snapshot.pragma('user_version', { simple: true }) as number;
      if (!Number.isInteger(schemaVersion) || schemaVersion < 0 || schemaVersion > 3) throw new ApiError(409, '账本 schema 版本不兼容，未上传备份');
      const names = new Set(sourceNames);
      for (const [table, column] of [['transactions', 'voucher_url'], ['contracts', 'attachment_url']]) {
        const rows = snapshot.prepare(`SELECT ${column} AS url FROM ${table} WHERE ${column} IS NOT NULL`).all() as { url: unknown }[];
        for (const { url } of rows) {
          if (typeof url !== 'string' || !url.startsWith('/uploads/') || !isGeneratedFileName(url.slice('/uploads/'.length)) || !names.has(url.slice('/uploads/'.length))) {
            throw new ApiError(409, '账本引用的附件缺失或地址无效，未上传备份');
          }
        }
      }
    } finally { snapshot.close(); }
    const files: Record<string, Digest> = { 'workbench.sqlite': { bytes: databaseBytes.length, sha256: createHash('sha256').update(databaseBytes).digest('hex').toUpperCase() } };
    const entries: ZipEntry[] = [{ name: 'workbench.sqlite', path: snapshotPath }, { name: 'uploads/' }];
    for (const name of sourceNames.sort()) {
      const buffer = await readRegular(join(uploads, name), MAX_UPLOAD_BYTES);
      const path = join(stage, name);
      const copy = await open(path, 'wx', 0o600);
      try { await copy.writeFile(buffer); } finally { await copy.close(); }
      files[`uploads/${name}`] = { bytes: buffer.length, sha256: createHash('sha256').update(buffer).digest('hex').toUpperCase() };
      entries.push({ name: `uploads/${name}`, path });
    }
    // Recompute actual copied bytes, as uploads may have changed size while the DB was snapshotting.
    limit(Object.values(files).reduce((sum, item) => sum + item.bytes, 0));
    const createdAt = new Date();
    const manifest = Buffer.from(`${JSON.stringify({ format: 'engineering-workbench-backup', formatVersion: 1, appVersion: '1.1.1', schemaVersion, createdAt: createdAt.toISOString(), attachments: sourceNames.length, files }, null, 2)}\n`, 'utf8');
    entries.push({ name: 'backup-manifest.json', buffer: manifest });
    const path = join(stage, 'backup.zip');
    const result = await zip(path, entries, createdAt);
    return { path, ...result, cleanup };
  } catch (error) {
    await cleanup().catch(() => {});
    if (error instanceof ApiError) throw error;
    throw new ApiError(409, '本地账本快照或附件验证失败，未上传远程备份');
  }
}
