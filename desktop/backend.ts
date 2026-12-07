import Database from 'better-sqlite3';
import { createApp } from '../server/src/app.js';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rmdir, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isGeneratedFileName } from '../server/src/uploads.js';

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const send = (message: Record<string, unknown>) => {
  if (typeof process.send === 'function' && process.connected) process.send(message);
};

function isWithin(parent: string, candidate: string): boolean {
  const rel = relative(resolve(parent), resolve(candidate));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function directoryIsEmpty(path: string): Promise<boolean> {
  try { return (await readdir(path)).length === 0; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}

async function copyRegularTree(source: string, destination: string): Promise<void> {
  let entries;
  try { entries = await readdir(source, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  await mkdir(destination, { recursive: true });
  for (const entry of entries) {
    const sourcePath = join(source, entry.name);
    const destinationPath = join(destination, entry.name);
    if (entry.isDirectory()) {
      await copyRegularTree(sourcePath, destinationPath);
    } else if (entry.isFile()) {
      await copyFile(sourcePath, destinationPath);
    }
    // Deliberately skip symbolic links and special files in user-controlled data.
  }
}

async function legacyDirectory(): Promise<string | undefined> {
  const fromEnvironment = process.env.WORKBENCH_LEGACY_DATA?.trim();
  if (fromEnvironment) return resolve(fromEnvironment);
  const recordedPath = join(moduleDirectory, 'legacy-source.json');
  if (!existsSync(recordedPath)) return undefined;
  try {
    const value = JSON.parse(await readFile(recordedPath, 'utf8')) as { legacyDataDir?: unknown };
    return typeof value.legacyDataDir === 'string' && value.legacyDataDir.length > 0
      ? resolve(value.legacyDataDir)
      : undefined;
  } catch (error) {
    throw new Error(`读取旧数据目录配置失败：${String(error)}`);
  }
}

async function migrateLegacyData(dataDirectory: string, dbPath: string, uploadDirectory: string): Promise<void> {
  if (process.env.WORKBENCH_DISABLE_LEGACY_MIGRATION === '1') return;
  if (!(await directoryIsEmpty(dataDirectory))) return;

  const sourceDirectory = await legacyDirectory();
  if (!sourceDirectory || isWithin(sourceDirectory, dataDirectory) || isWithin(dataDirectory, sourceDirectory)) return;
  const sourceDb = join(sourceDirectory, 'workbench.sqlite');
  try { await stat(sourceDb); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }

  const parent = dirname(dataDirectory);
  await mkdir(parent, { recursive: true });
  const stage = await mkdtemp(join(parent, '.engineering-workbench-migration-'));
  const stageDb = join(stage, 'workbench.sqlite');
  const stageUploads = join(stage, 'uploads');
  let legacyDb: InstanceType<typeof Database> | undefined;
  try {
    legacyDb = new Database(sourceDb, { readonly: true, fileMustExist: true });
    await legacyDb.backup(stageDb);
    legacyDb.close();
    legacyDb = undefined;
    await copyRegularTree(join(sourceDirectory, 'uploads'), stageUploads);

    // Do not replace or merge into a destination populated after the initial check.
    if (!(await directoryIsEmpty(dataDirectory))) return;
    try { await rmdir(dataDirectory); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await rename(stage, dataDirectory);
    console.info(`[desktop] 已从旧数据目录迁移数据库与附件：${sourceDirectory}`);
  } finally {
    legacyDb?.close();
    await rm(stage, { recursive: true, force: true });
  }
}

function timestamp(): string {
  return new Date().toISOString().replace(/[-:.]/g, '').replace('T', '-').replace('Z', 'Z');
}

async function createBackup(db: InstanceType<typeof Database>, dataDirectory: string, uploadDirectory: string, destination: unknown): Promise<string> {
  if (typeof destination !== 'string' || !isAbsolute(destination)) throw new Error('备份目标目录无效');
  const selectedDirectory = resolve(destination);
  const selectedStat = await stat(selectedDirectory);
  if (!selectedStat.isDirectory()) throw new Error('备份目标必须是文件夹');
  const [selectedRealPath, dataRealPath] = await Promise.all([realpath(selectedDirectory), realpath(dataDirectory)]);
  if (isWithin(dataRealPath, selectedRealPath)) throw new Error('不能将备份保存到应用数据目录内部');

  let backupDirectory = join(selectedDirectory, `工程工作台备份-${timestamp()}`);
  for (let suffix = 1; existsSync(backupDirectory); suffix += 1) {
    backupDirectory = join(selectedDirectory, `工程工作台备份-${timestamp()}-${suffix}`);
  }
  await mkdir(backupDirectory);
  try {
    await db.backup(join(backupDirectory, 'workbench.sqlite'));
    await copyRegularTree(uploadDirectory, join(backupDirectory, 'uploads'));
    return backupDirectory;
  } catch (error) {
    await rm(backupDirectory, { recursive: true, force: true });
    throw error;
  }
}

async function resolveAttachment(uploadDirectory: string, relativeUrl: unknown): Promise<{ name: string }> {
  if (typeof relativeUrl !== 'string' || !relativeUrl.startsWith('/uploads/')) throw new Error('附件地址无效');
  const name = relativeUrl.slice('/uploads/'.length);
  if (!isGeneratedFileName(name)) throw new Error('附件地址无效');
  const path = join(uploadDirectory, name);
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('附件不存在');
  return { name };
}

async function start(): Promise<void> {
  const dataDirectory = resolve(process.env.WORKBENCH_DATA_DIR || join(process.env.APPDATA || process.env.USERPROFILE || process.cwd(), 'EngineeringWorkbench', 'data'));
  const dbPath = join(dataDirectory, 'workbench.sqlite');
  const uploadDirectory = join(dataDirectory, 'uploads');
  const clientDist = resolve(process.env.CLIENT_DIST || join(moduleDirectory, '..', '..', 'client', 'dist'));

  await mkdir(dirname(dataDirectory), { recursive: true });
  await migrateLegacyData(dataDirectory, dbPath, uploadDirectory);
  await mkdir(dataDirectory, { recursive: true });

  const { app, db } = createApp({ dbPath, uploadDir: uploadDirectory, clientDist });
  const server = app.listen(0, '127.0.0.1');
  let closing = false;
  let closed = false;
  const closeDatabase = () => {
    if (!closed) {
      closed = true;
      try { db.close(); } catch { /* shutdown remains best-effort after a fatal socket error */ }
    }
  };
  const stop = () => {
    if (closing) return;
    closing = true;
    const deadline = setTimeout(() => {
      server.closeAllConnections();
      closeDatabase();
    }, 8_000);
    deadline.unref();
    server.close(error => {
      clearTimeout(deadline);
      closeDatabase();
      if (error) send({ type: 'stopped', error: error.message });
      else send({ type: 'stopped' });
      if (process.connected) process.disconnect();
    });
    server.closeIdleConnections();
  };

  server.once('error', error => {
    closeDatabase();
    send({ type: 'fatal', message: `内部服务监听失败：${error.message}` });
  });
  server.once('listening', () => {
    const address = server.address();
    if (!address || typeof address === 'string') {
      send({ type: 'fatal', message: '内部服务未能分配本地端口' });
      stop();
      return;
    }
    send({ type: 'ready', port: address.port, dataDirectory });
  });

  process.on('message', (message: unknown) => {
    if (!message || typeof message !== 'object') return;
    const request = message as { type?: unknown; id?: unknown; destination?: unknown; relativeUrl?: unknown; action?: unknown };
    if (request.type === 'shutdown') { stop(); return; }
    if (request.type !== 'request' || typeof request.id !== 'string') return;
    const requestId = request.id;
    if (requestId.length > 100) {
      send({ type: 'response', id: requestId, ok: false, error: '请求编号无效' });
      return;
    }
    void (async () => {
      try {
        let result: unknown;
        if (request.action === 'backup') result = { path: await createBackup(db, dataDirectory, uploadDirectory, request.destination) };
        else if (request.action === 'resolve-attachment') result = await resolveAttachment(uploadDirectory, request.relativeUrl);
        else throw new Error('不支持的后台请求');
        send({ type: 'response', id: requestId, ok: true, result });
      } catch (error) {
        send({ type: 'response', id: requestId, ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    })();
  });

  process.once('disconnect', stop);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.once('exit', closeDatabase);
}

void start().catch(error => {
  const message = error instanceof Error ? error.message : String(error);
  send({ type: 'fatal', message: `桌面后台启动失败：${message}` });
  console.error(`[desktop] ${message}`);
  setTimeout(() => process.exit(1), 100).unref();
});
