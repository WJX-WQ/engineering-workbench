import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import type { SqliteDatabase } from './db.js';
import { ApiError } from './validation.js';
import { createRemoteBackupArchive } from './remote-backup-archive.js';
import { DEFAULT_REMOTE_BACKUP_SETTINGS, normalizeRemoteSettings, publicRemoteSettings, RemoteBackupTransport } from './remote-backup-providers.js';
import { DpapiRemoteBackupVault, readSafeFile, writeAtomicJson } from './remote-backup-vault.js';
import type { RemoteBackupVault } from './remote-backup-vault.js';
import type { RemoteBackupConnectionResult, RemoteBackupRecord, RemoteBackupSettings, RemoteBackupState } from './remote-backup-types.js';
export type { RemoteBackupVault } from './remote-backup-vault.js';
export { MemoryRemoteBackupVault } from './remote-backup-vault.js';
export type { RemoteBackupSettings, RemoteBackupState, RemoteBackupRecord } from './remote-backup-types.js';

const CONFIG_FORMAT = 'engineering-workbench-remote-config';
const CREDENTIAL_STORAGE = 'Windows 用户加密（DPAPI）';
const locks = new Set<string>();
export interface RemoteBackupOptions {
  db: SqliteDatabase;
  uploadDir: string;
  directory: string;
  vault?: RemoteBackupVault;
  timeoutMs?: number;
}
function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
function loadHistory(value: unknown): RemoteBackupRecord[] {
  if (!Array.isArray(value)) throw new ApiError(409, '远程备份历史格式无效');
  return value.slice(0, 20).map(item => {
    if (!isRecord(item) || !['webdav', 's3'].includes(item.provider as string) || !['success', 'failed'].includes(item.status as string)) throw new ApiError(409, '远程备份历史格式无效');
    const strings = ['id', 'startedAt', 'completedAt', 'fileName', 'remotePath', 'sha256', 'message'] as const;
    if (strings.some(key => typeof item[key] !== 'string' || (item[key] as string).length > 4096) || typeof item.bytes !== 'number' || !Number.isSafeInteger(item.bytes) || item.bytes < 0) throw new ApiError(409, '远程备份历史格式无效');
    return {
      id: item.id as string, provider: item.provider as RemoteBackupRecord['provider'], startedAt: item.startedAt as string, completedAt: item.completedAt as string,
      status: item.status as RemoteBackupRecord['status'], fileName: item.fileName as string, remotePath: item.remotePath as string, bytes: item.bytes,
      sha256: item.sha256 as string, message: item.message as string,
    };
  });
}

/** Owns all asynchronous remote work; neither GET nor app creation starts a network operation. */
export class RemoteBackups {
  private settings: RemoteBackupSettings = structuredClone(DEFAULT_REMOTE_BACKUP_SETTINGS);
  private history: RemoteBackupRecord[] = [];
  private loaded?: Promise<void>;
  private readonly directory: string;
  private readonly lockKey: string;
  private readonly vault: RemoteBackupVault;
  private readonly timeoutMs: number;
  constructor(private readonly options: RemoteBackupOptions) {
    this.directory = resolve(options.directory);
    this.lockKey = process.platform === 'win32' ? this.directory.toLowerCase() : this.directory;
    this.vault = options.vault ?? new DpapiRemoteBackupVault();
    this.timeoutMs = options.timeoutMs ?? 20_000;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 50 || this.timeoutMs > 120_000) throw new ApiError(400, '远程备份超时设置无效');
  }
  private load(): Promise<void> {
    this.loaded ??= (async () => {
      const config = await readSafeFile(join(this.directory, 'remote-backup-settings.json'), 1024 * 1024);
      if (config) {
        let envelope: unknown;
        try { envelope = JSON.parse(config.toString('utf8')); } catch { throw new ApiError(409, '远程备份加密配置格式无效'); }
        if (!isRecord(envelope) || envelope.format !== CONFIG_FORMAT || envelope.version !== 1 || typeof envelope.protected !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(envelope.protected)) throw new ApiError(409, '远程备份加密配置格式无效');
        let settings: unknown;
        const plaintext = await this.vault.unprotect(envelope.protected);
        try { settings = JSON.parse(plaintext); } catch { throw new ApiError(409, '远程备份加密配置内容无效'); }
        this.settings = normalizeRemoteSettings(settings, DEFAULT_REMOTE_BACKUP_SETTINGS, true);
      }
      const history = await readSafeFile(join(this.directory, 'remote-backup-history.json'), 256 * 1024);
      if (history) {
        let value: unknown;
        try { value = JSON.parse(history.toString('utf8')); } catch { throw new ApiError(409, '远程备份历史格式无效'); }
        this.history = loadHistory(value);
      }
    })();
    return this.loaded;
  }
  private safeMessage(message: string): string {
    for (const secret of [this.settings.webdav.password, this.settings.s3.secretAccessKey]) {
      if (secret) message = message.split(secret).join('[已隐藏]');
    }
    return message;
  }
  private publicHistory(): RemoteBackupRecord[] {
    return this.history.map(item => ({ ...item, message: this.safeMessage(item.message) }));
  }
  async state(): Promise<RemoteBackupState> {
    await this.load();
    return { settings: publicRemoteSettings(this.settings), history: this.publicHistory(), busy: locks.has(this.lockKey), credentialStorage: CREDENTIAL_STORAGE };
  }
  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (locks.has(this.lockKey)) throw new ApiError(409, '远程备份操作正在进行，请稍后重试');
    locks.add(this.lockKey);
    try { await this.load(); return await work(); }
    catch (error) {
      if (error instanceof ApiError) throw new ApiError(error.status, this.safeMessage(error.message));
      // Do not leak raw HTTP errors, SDK bodies, URLs, credentials, or helper output to app logs.
      throw new ApiError(500, '远程备份操作失败，请检查本地目录和远程服务');
    } finally { locks.delete(this.lockKey); }
  }
  async save(input: unknown): Promise<RemoteBackupState> {
    await this.exclusive(async () => {
      const settings = normalizeRemoteSettings(input, this.settings);
      const protectedValue = await this.vault.protect(JSON.stringify(settings));
      await writeAtomicJson(this.directory, 'remote-backup-settings.json', { format: CONFIG_FORMAT, version: 1, protected: protectedValue });
      this.settings = settings;
    });
    return this.state();
  }
  async test(input: unknown): Promise<RemoteBackupConnectionResult> {
    return this.exclusive(async () => {
      // The submitted form is tested, but not saved; merge secrets only against matching stored identities.
      const settings = normalizeRemoteSettings(input, this.settings);
      await new RemoteBackupTransport(settings.provider, settings[settings.provider], this.timeoutMs).test();
      return { ok: true, message: '连接成功，已验证远程写入、读取和删除权限', checkedAt: new Date().toISOString() };
    });
  }
  async run(input: unknown): Promise<RemoteBackupRecord> {
    if (!isRecord(input) || Object.keys(input).length) throw new ApiError(400, '远程备份仅接受空对象，并使用已保存的设置');
    return this.exclusive(async () => {
      const started = new Date();
      const id = randomUUID();
      const fileName = `workbench-${started.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')}-${id}.zip`;
      const record: RemoteBackupRecord = {
        id, provider: this.settings.provider, startedAt: started.toISOString(), completedAt: '', status: 'failed', fileName,
        remotePath: [this.settings.provider === 's3' ? this.settings.s3.bucket : '', this.settings[this.settings.provider].prefix, fileName].filter(Boolean).join('/'),
        bytes: 0, sha256: '', message: '',
      };
      let archive: Awaited<ReturnType<typeof createRemoteBackupArchive>> | undefined;
      let failure: ApiError | undefined;
      try {
        const settings = normalizeRemoteSettings(this.settings, this.settings);
        archive = await createRemoteBackupArchive(this.options.db, this.options.uploadDir, this.directory);
        record.bytes = archive.bytes;
        record.sha256 = archive.sha256;
        record.remotePath = await new RemoteBackupTransport(settings.provider, settings[settings.provider], this.timeoutMs).upload(archive.path, archive.bytes, archive.sha256, fileName);
        record.status = 'success';
        record.message = '远程备份成功，已核验远程文件长度';
      } catch (error) {
        failure = error instanceof ApiError ? new ApiError(error.status, this.safeMessage(error.message)) : new ApiError(500, '远程备份失败，账本未被修改');
        record.message = failure.message;
      } finally {
        if (archive) {
          try { await archive.cleanup(); }
          catch { failure ??= new ApiError(500, '远程上传已结束，但无法清理本次临时文件'); record.status = 'failed'; record.message = failure.message; }
        }
        record.completedAt = new Date().toISOString();
        this.history = [record, ...this.history].slice(0, 20);
        try { await writeAtomicJson(this.directory, 'remote-backup-history.json', this.history); }
        catch { throw new ApiError(500, '远程备份已结束，但无法原子保存操作历史'); }
      }
      if (failure) throw failure;
      return { ...record };
    });
  }
}
