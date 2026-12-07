#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { deflateSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const defaultRoot = resolve(scriptDirectory, '..');

function parseArguments(argv) {
  const options = { root: defaultRoot, runtimeNode: process.execPath, smokeTest: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') options.root = resolve(argv[++index] ?? '');
    else if (arg === '--runtime-node') options.runtimeNode = resolve(argv[++index] ?? '');
    else if (arg === '--smoke-test') options.smokeTest = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return options;
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const name = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([length, name, data, checksum]);
}

function insideRoundedRect(x, y, left, top, right, bottom, radius) {
  if (x < left || x >= right || y < top || y >= bottom) return false;
  const cx = x < left + radius ? left + radius : x >= right - radius ? right - radius - 1 : x;
  const cy = y < top + radius ? top + radius : y >= bottom - radius ? bottom - radius - 1 : y;
  return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2;
}

function insidePolygon(x, y, points) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const [xi, yi] = points[i];
    const [xj, yj] = points[j];
    const crosses = (yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / ((yj - yi) || 1) + xi;
    if (crosses) inside = !inside;
  }
  return inside;
}

function createIconPng() {
  const size = 256;
  const pixels = Buffer.alloc(size * size * 4);
  const colors = {
    background: [239, 243, 247, 255],
    border: [209, 219, 229, 255],
    building: [52, 78, 105, 255],
    roof: [73, 103, 132, 255],
    paper: [255, 255, 255, 255],
    rule: [188, 202, 215, 255],
    accent: [222, 164, 72, 255],
  };
  const rects = [
    { left: 72, top: 112, right: 184, bottom: 197, color: colors.paper, radius: 8 },
    { left: 72, top: 112, right: 184, bottom: 139, color: colors.roof, radius: 8 },
    { left: 84, top: 153, right: 172, bottom: 158, color: colors.rule, radius: 2 },
    { left: 84, top: 167, right: 172, bottom: 172, color: colors.rule, radius: 2 },
    { left: 84, top: 181, right: 146, bottom: 186, color: colors.rule, radius: 2 },
    { left: 159, top: 176, right: 174, bottom: 191, color: colors.accent, radius: 4 },
  ];
  const roof = [[47, 107], [128, 48], [209, 107], [198, 120], [128, 69], [58, 120]];
  const buildingBody = { left: 57, top: 104, right: 199, bottom: 209, color: colors.building, radius: 8 };
  const windowRects = [
    { left: 68, top: 133, right: 79, bottom: 151 }, { left: 68, top: 162, right: 79, bottom: 180 },
    { left: 68, top: 190, right: 79, bottom: 201 }, { left: 186, top: 133, right: 188, bottom: 151 },
  ];
  const borderRect = { left: 10, top: 10, right: 246, bottom: 246, color: colors.border, radius: 36 };
  const cardRect = { left: 14, top: 14, right: 242, bottom: 242, color: colors.background, radius: 32 };
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let color = [0, 0, 0, 0];
      if (insideRoundedRect(x, y, borderRect.left, borderRect.top, borderRect.right, borderRect.bottom, borderRect.radius)) color = borderRect.color;
      if (insideRoundedRect(x, y, cardRect.left, cardRect.top, cardRect.right, cardRect.bottom, cardRect.radius)) color = cardRect.color;
      if (insideRoundedRect(x, y, buildingBody.left, buildingBody.top, buildingBody.right, buildingBody.bottom, buildingBody.radius)) color = buildingBody.color;
      if (insidePolygon(x, y, roof)) color = colors.roof;
      for (const rect of rects) if (insideRoundedRect(x, y, rect.left, rect.top, rect.right, rect.bottom, rect.radius)) color = rect.color;
      for (const rect of windowRects) if (x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom) color = colors.paper;
      const offset = (y * size + x) * 4;
      pixels[offset] = color[0]; pixels[offset + 1] = color[1]; pixels[offset + 2] = color[2]; pixels[offset + 3] = color[3];
    }
  }
  const rows = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) pixels.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4);
  header[8] = 8; header[9] = 6;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(rows)), pngChunk('IEND', Buffer.alloc(0)),
  ]);
  const icoHeader = Buffer.alloc(6);
  icoHeader.writeUInt16LE(0, 0); icoHeader.writeUInt16LE(1, 2); icoHeader.writeUInt16LE(1, 4);
  const entry = Buffer.alloc(16);
  entry[0] = 0; entry[1] = 0; entry.writeUInt16LE(1, 4); entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(png.length, 8); entry.writeUInt32LE(22, 12);
  return Buffer.concat([icoHeader, entry, png]);
}

async function copyMinimalSqliteRuntime(root, runtimeDir, runtimeNode) {
  const workspaceRequire = createRequire(join(root, 'package.json'));
  const sqliteEntry = workspaceRequire.resolve('better-sqlite3');
  const sqliteRoot = dirname(dirname(sqliteEntry));
  const bindingsEntry = createRequire(sqliteEntry).resolve('bindings');
  const bindingsRoot = dirname(bindingsEntry);
  const fileUriEntry = createRequire(bindingsEntry).resolve('file-uri-to-path');
  const fileUriRoot = dirname(fileUriEntry);
  const modulesDir = join(runtimeDir, 'node_modules');
  const sqliteDest = join(modulesDir, 'better-sqlite3');
  const bindingsDest = join(modulesDir, 'bindings');
  const fileUriDest = join(modulesDir, 'file-uri-to-path');
  const nativeAddon = join(sqliteRoot, 'build', 'Release', 'better_sqlite3.node');
  for (const required of [join(sqliteRoot, 'package.json'), join(sqliteRoot, 'lib'), nativeAddon, join(bindingsRoot, 'package.json'), bindingsEntry, join(fileUriRoot, 'package.json'), fileUriEntry]) {
    if (!existsSync(required)) throw new Error(`better-sqlite3 运行文件缺失：${required}`);
  }
  await mkdir(sqliteDest, { recursive: true });
  await mkdir(bindingsDest, { recursive: true });
  await mkdir(fileUriDest, { recursive: true });
  await cp(join(sqliteRoot, 'lib'), join(sqliteDest, 'lib'), { recursive: true });
  await mkdir(join(sqliteDest, 'build', 'Release'), { recursive: true });
  await copyFile(join(sqliteRoot, 'package.json'), join(sqliteDest, 'package.json'));
  if (existsSync(join(sqliteRoot, 'LICENSE'))) await copyFile(join(sqliteRoot, 'LICENSE'), join(sqliteDest, 'LICENSE'));
  await copyFile(nativeAddon, join(sqliteDest, 'build', 'Release', 'better_sqlite3.node'));
  await copyFile(bindingsEntry, join(bindingsDest, 'bindings.js'));
  await copyFile(join(bindingsRoot, 'package.json'), join(bindingsDest, 'package.json'));
  if (existsSync(join(bindingsRoot, 'LICENSE.md'))) await copyFile(join(bindingsRoot, 'LICENSE.md'), join(bindingsDest, 'LICENSE.md'));
  await copyFile(fileUriEntry, join(fileUriDest, 'index.js'));
  await copyFile(join(fileUriRoot, 'package.json'), join(fileUriDest, 'package.json'));
  if (existsSync(join(fileUriRoot, 'LICENSE'))) await copyFile(join(fileUriRoot, 'LICENSE'), join(fileUriDest, 'LICENSE'));
  await copyFile(runtimeNode, join(runtimeDir, 'node.exe'));
  return sqliteRoot;
}

function messageRequest(child, action, data = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const id = randomUUID();
    const timer = setTimeout(() => {
      child.off('message', onMessage);
      rejectPromise(new Error(`IPC ${action} 超时`));
    }, 15_000);
    const onMessage = message => {
      if (!message || message.type !== 'response' || message.id !== id) return;
      clearTimeout(timer);
      child.off('message', onMessage);
      if (message.ok) resolvePromise(message.result);
      else rejectPromise(new Error(message.error || '后台请求被拒绝'));
    };
    child.on('message', onMessage);
    child.send({ type: 'request', id, action, ...data }, error => {
      if (!error) return;
      clearTimeout(timer);
      child.off('message', onMessage);
      rejectPromise(error);
    });
  });
}

async function waitForReady(child) {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error('后台运行时 smoke test 启动超时')), 20_000);
    const onMessage = message => {
      if (message?.type === 'ready') {
        clearTimeout(timer); child.off('message', onMessage); resolvePromise(message.port);
      } else if (message?.type === 'fatal') {
        clearTimeout(timer); child.off('message', onMessage); rejectPromise(new Error(message.message));
      }
    };
    child.on('message', onMessage);
    child.once('exit', code => {
      clearTimeout(timer);
      child.off('message', onMessage);
      rejectPromise(new Error(`后台运行时提前退出：${code}`));
    });
  });
}

async function smokeTest(root, runtimeDir, runtimeNode) {
  const workspaceRequire = createRequire(join(root, 'package.json'));
  const Database = workspaceRequire('better-sqlite3');
  const tempRoot = await mkdtemp(join(tmpdir(), 'engineering-workbench-desktop-test-'));
  const legacyDirectory = join(tempRoot, 'legacy');
  const dataDirectory = join(tempRoot, 'isolated-data');
  const backupParent = join(tempRoot, 'backups');
  const clientDist = join(root, 'client', 'dist');
  await mkdir(join(legacyDirectory, 'uploads'), { recursive: true });
  await mkdir(backupParent, { recursive: true });
  const legacyDb = new Database(join(legacyDirectory, 'workbench.sqlite'));
  try {
    legacyDb.pragma('journal_mode = WAL');
    legacyDb.exec(await readFile(join(runtimeDir, 'schema.sql'), 'utf8'));
    legacyDb.prepare('INSERT INTO projects (name, location) VALUES (?, ?)').run('runtime-smoke-project', 'legacy WAL data');
  } finally {
    // Keep this source connection open while the migration runs, exercising WAL-aware .backup().
  }
  const attachmentName = `${randomUUID()}.pdf`;
  await writeFile(join(legacyDirectory, 'uploads', attachmentName), Buffer.from('%PDF-1.7 smoke fixture'));
  let child;
  try {
    child = fork(join(runtimeDir, 'server.mjs'), [], {
      execPath: runtimeNode,
      execArgv: [],
      cwd: tempRoot,
      env: {
        ...process.env,
        WORKBENCH_DATA_DIR: dataDirectory,
        WORKBENCH_LEGACY_DATA: legacyDirectory,
        WORKBENCH_DISABLE_LEGACY_MIGRATION: '0',
        CLIENT_DIST: clientDist,
        APPDATA: tempRoot,
        PORT: '',
        DB_PATH: '',
        UPLOAD_DIR: '',
      },
      silent: true,
      windowsHide: true,
    });
    child.stdout?.resume(); child.stderr?.resume();
    const port = await waitForReady(child);
    const health = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(health.status, 200, 'health route should respond');
    assert.deepEqual(await health.json(), { ok: true });

    const migratedDb = new Database(join(dataDirectory, 'workbench.sqlite'), { readonly: true });
    try {
      assert.equal(migratedDb.prepare('SELECT name FROM projects WHERE name = ?').get('runtime-smoke-project')?.name, 'runtime-smoke-project');
    } finally { migratedDb.close(); }
    assert.equal(existsSync(join(dataDirectory, 'uploads', attachmentName)), true, 'legacy attachment should migrate');

    const backup = await messageRequest(child, 'backup', { destination: backupParent });
    assert.equal(typeof backup.path, 'string');
    assert.equal(existsSync(join(backup.path, 'workbench.sqlite')), true);
    assert.equal(existsSync(join(backup.path, 'uploads', attachmentName)), true, 'backup should include uploads');
    const backupDb = new Database(join(backup.path, 'workbench.sqlite'), { readonly: true });
    try { assert.equal(backupDb.prepare('SELECT COUNT(*) AS count FROM projects WHERE name = ?').get('runtime-smoke-project').count, 1); }
    finally { backupDb.close(); }

    await assert.rejects(messageRequest(child, 'resolve-attachment', { relativeUrl: '/uploads/../../workbench.sqlite' }), /附件地址无效|附件不存在/);
    child.send({ type: 'shutdown' });
    await new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => { child.kill(); rejectPromise(new Error('后台运行时未能及时关闭')); }, 10_000);
      child.once('exit', code => { clearTimeout(timer); if (code === 0 || code === null) resolvePromise(); else rejectPromise(new Error(`后台退出码异常：${code}`)); });
    });
    console.log('桌面 runtime smoke test 通过：health、WAL迁移、附件复制、.backup备份、IPC校验、优雅退出。');
  } finally {
    if (child && child.exitCode === null && !child.killed) {
      child.send({ type: 'shutdown' });
      await new Promise(resolvePromise => {
        const timer = setTimeout(() => { child.kill(); resolvePromise(); }, 2_000);
        timer.unref();
        child.once('exit', () => { clearTimeout(timer); resolvePromise(); });
      });
    }
    legacyDb.close();
    const safeRoot = resolve(tempRoot);
    if (!safeRoot.startsWith(resolve(tmpdir()) + (process.platform === 'win32' ? '\\' : '/'))) throw new Error(`拒绝清理临时路径：${safeRoot}`);
    await rm(safeRoot, { recursive: true, force: true });
  }
}

function checkRuntimeNode(runtimeNode) {
  let facts;
  try {
    facts = execFileSync(runtimeNode, ['-p', 'JSON.stringify({version:process.version,platform:process.platform,arch:process.arch})'], { encoding: 'utf8', windowsHide: true }).trim();
  } catch (error) {
    throw new Error(`无法执行 Node runtime ${runtimeNode}：${error.message}`);
  }
  const runtime = JSON.parse(facts);
  if (!/^v24\./.test(runtime.version) || runtime.platform !== 'win32' || runtime.arch !== 'x64') {
    throw new Error(`桌面 runtime 必须为 Windows x64 Node 24；当前为 ${runtime.version} ${runtime.platform}-${runtime.arch}`);
  }
  return runtime;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log('用法：node scripts/build-desktop.mjs [--runtime-node <Node24.exe>] [--root <workspace>] [--smoke-test]');
    return;
  }
  const root = resolve(options.root);
  const desktop = join(root, 'desktop');
  const runtimeDir = join(desktop, 'runtime');
  const distDir = join(desktop, 'dist');
  if (!existsSync(join(root, 'package.json')) || !existsSync(join(desktop, 'main.ts'))) throw new Error(`工作区或 desktop 源目录不完整：${root}`);
  const runtime = checkRuntimeNode(options.runtimeNode);
  console.log(`构建桌面资源：Node runtime ${runtime.version} win32-x64`);

  await rm(distDir, { recursive: true, force: true });
  await rm(runtimeDir, { recursive: true, force: true });
  await mkdir(distDir, { recursive: true });
  await mkdir(runtimeDir, { recursive: true });
  const workspaceRequire = createRequire(join(root, 'package.json'));
  const esbuild = workspaceRequire('esbuild');
  const schemaSource = join(root, 'server', 'src', 'schema.sql');
  const clientIndex = join(root, 'client', 'dist', 'index.html');
  if (!existsSync(schemaSource)) throw new Error(`schema 不存在：${schemaSource}`);
  if (!existsSync(clientIndex)) throw new Error(`client/dist 不存在；请先由主代理完成客户端构建：${clientIndex}`);
  await esbuild.build({
    entryPoints: [join(desktop, 'main.ts')], bundle: true, platform: 'node', format: 'cjs', target: 'node24',
    external: ['electron'], outfile: join(distDir, 'main.cjs'), legalComments: 'none',
  });
  await esbuild.build({
    entryPoints: [join(desktop, 'preload.ts')], bundle: true, platform: 'node', format: 'cjs', target: 'node24',
    external: ['electron'], outfile: join(distDir, 'preload.cjs'), legalComments: 'none',
  });
  await esbuild.build({
    entryPoints: [join(desktop, 'backend.ts')], bundle: true, platform: 'node', format: 'esm', target: 'node24',
    external: ['better-sqlite3'],
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
    outfile: join(runtimeDir, 'server.mjs'), legalComments: 'none',
  });

  await copyFile(schemaSource, join(runtimeDir, 'schema.sql'));
  await writeFile(join(runtimeDir, 'legacy-source.json'), JSON.stringify({ legacyDataDir: join(root, 'data') }, null, 2) + '\n', 'utf8');
  await mkdir(join(desktop, 'assets'), { recursive: true });
  await writeFile(join(desktop, 'assets', 'workbench.ico'), createIconPng());
  await copyMinimalSqliteRuntime(root, runtimeDir, options.runtimeNode);

  const executableFacts = execFileSync(join(runtimeDir, 'node.exe'), ['-p', 'process.version + " " + process.platform + "-" + process.arch'], { encoding: 'utf8', windowsHide: true }).trim();
  console.log(`已生成 desktop/dist/main.cjs、preload.cjs、runtime/server.mjs、Node 与 SQLite 原生模块（${executableFacts}）。`);
  if (options.smokeTest) await smokeTest(root, runtimeDir, options.runtimeNode);
}

main().catch(error => {
  console.error(`[build-desktop] ${error instanceof Error ? error.stack || error.message : String(error)}`);
  process.exitCode = 1;
});
