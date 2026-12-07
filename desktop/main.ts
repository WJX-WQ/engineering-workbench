import { app, BrowserWindow, dialog, ipcMain, Menu, session, shell } from 'electron';
import { fork, type ChildProcess } from 'node:child_process';
import { lstat, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const PRODUCT_TITLE = '工程工作台';
const allowedCommands = new Set([
  'new', 'search', 'refresh', 'help',
  'navigate:dashboard', 'navigate:transactions', 'navigate:ledger',
  'navigate:contracts', 'navigate:suppliers', 'navigate:projects', 'navigate:memos',
]);
const uploadNamePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(png|jpg|webp|pdf)$/;

let mainWindow: BrowserWindow | null = null;
let backend: ChildProcess | null = null;
let backendPort: number | null = null;
let dataDirectory = '';
let isShuttingDown = false;
let startupFailureShown = false;
const pendingRequests = new Map<string, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>();

function runtimeDirectory(): string {
  return app.isPackaged ? join(process.resourcesPath, 'runtime') : resolve(dirname(__dirname), 'runtime');
}

function clientDirectory(): string {
  return app.isPackaged ? join(process.resourcesPath, 'client') : resolve(dirname(__dirname), '..', 'client', 'dist');
}

function localBaseUrl(): string {
  if (!backendPort) throw new Error('内部服务尚未启动');
  return `http://127.0.0.1:${backendPort}`;
}

function isOwnOrigin(value: string): boolean {
  try {
    const candidate = new URL(value);
    const expected = new URL(localBaseUrl());
    return candidate.protocol === 'http:'
      && candidate.hostname === '127.0.0.1'
      && candidate.port === expected.port
      && candidate.username === ''
      && candidate.password === '';
  } catch {
    return false;
  }
}

function installSessionSecurity(): void {
  const csp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-src 'none'";
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    if (!isOwnOrigin(details.url)) {
      callback({ cancel: true });
      return;
    }
    const responseHeaders = { ...details.responseHeaders };
    for (const name of Object.keys(responseHeaders)) {
      if (name.toLowerCase() === 'content-security-policy') delete responseHeaders[name];
    }
    responseHeaders['Content-Security-Policy'] = [csp];
    callback({ responseHeaders });
  });
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
}

function assertTrustedSender(event: Electron.IpcMainInvokeEvent): void {
  if (!mainWindow || event.sender !== mainWindow.webContents || !isOwnOrigin(event.senderFrame?.url ?? '')) {
    throw new Error('未授权的桌面请求');
  }
}

function requestBackend(action: string, data: Record<string, unknown> = {}): Promise<unknown> {
  if (!backend || !backend.connected || backend.exitCode !== null) return Promise.reject(new Error('内部服务已停止'));
  const id = randomUUID();
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      rejectPromise(new Error('内部服务请求超时'));
    }, 30_000);
    pendingRequests.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
    backend!.send({ type: 'request', id, action, ...data }, error => {
      if (!error) return;
      clearTimeout(timer);
      pendingRequests.delete(id);
      rejectPromise(error);
    });
  });
}

function rejectPendingRequests(message: string): void {
  for (const [id, pending] of pendingRequests) {
    clearTimeout(pending.timer);
    pending.reject(new Error(message));
    pendingRequests.delete(id);
  }
}

function showStartupFailure(message: string): void {
  if (startupFailureShown || isShuttingDown) return;
  startupFailureShown = true;
  dialog.showErrorBox(`${PRODUCT_TITLE} - 后台启动失败`, `${message}\n\n请检查应用数据目录权限及安装文件完整性后重试。`);
  app.quit();
}

function startBackend(): Promise<void> {
  const root = runtimeDirectory();
  const nodeExecutable = join(root, 'node.exe');
  const backendEntry = join(root, 'server.mjs');
  const frontend = clientDirectory();
  dataDirectory = process.env.WORKBENCH_DATA_DIR
    ? resolve(process.env.WORKBENCH_DATA_DIR)
    : join(app.getPath('appData'), 'EngineeringWorkbench', 'data');

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let recentOutput = '';
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(startupTimer);
      rejectPromise(new Error(message));
    };
    const startupTimer = setTimeout(() => fail(`内部服务启动超时。${recentOutput ? `\n${recentOutput}` : ''}`), 30_000);
    startupTimer.unref();

    void Promise.all([access(nodeExecutable, constants.R_OK), access(backendEntry, constants.R_OK), access(join(frontend, 'index.html'), constants.R_OK)])
      .then(() => {
        if (settled) return;
        const env = { ...process.env };
        delete env.ELECTRON_RUN_AS_NODE;
        env.APPDATA = app.getPath('appData');
        env.WORKBENCH_DATA_DIR = dataDirectory;
        env.CLIENT_DIST = frontend;
        delete env.PORT;
        delete env.HOST;
        delete env.DB_PATH;
        delete env.UPLOAD_DIR;
        backend = fork(backendEntry, [], {
          execPath: nodeExecutable,
          execArgv: [],
          cwd: root,
          env,
          silent: true,
          windowsHide: true,
        });

        const collectOutput = (chunk: Buffer | string) => {
          recentOutput = `${recentOutput}${String(chunk)}`.slice(-4_000);
        };
        backend.stdout?.on('data', collectOutput);
        backend.stderr?.on('data', collectOutput);
        backend.on('message', (message: unknown) => {
          if (!message || typeof message !== 'object') return;
          const payload = message as { type?: unknown; port?: unknown; id?: unknown; ok?: unknown; result?: unknown; error?: unknown; message?: unknown };
          if (payload.type === 'ready') {
            if (typeof payload.port !== 'number' || payload.port < 1 || payload.port > 65535) {
              fail('内部服务返回了无效端口');
              return;
            }
            backendPort = payload.port;
            if (!settled) {
              settled = true;
              clearTimeout(startupTimer);
              resolvePromise();
            }
          } else if (payload.type === 'fatal') {
            fail(typeof payload.message === 'string' ? payload.message : '内部服务发生未知错误');
          } else if (payload.type === 'response' && typeof payload.id === 'string') {
            const pending = pendingRequests.get(payload.id);
            if (!pending) return;
            clearTimeout(pending.timer);
            pendingRequests.delete(payload.id);
            if (payload.ok === true) pending.resolve(payload.result);
            else pending.reject(new Error(typeof payload.error === 'string' ? payload.error : '后台请求失败'));
          }
        });
        backend.once('error', error => fail(`无法启动内部 Node.js 服务：${error.message}`));
        backend.once('exit', (code, signal) => {
          backendPort = null;
          rejectPendingRequests('内部服务已退出');
          if (!isShuttingDown) {
            const detail = recentOutput.trim();
            const reason = `内部服务意外退出（${signal ?? `退出码 ${code ?? '未知'}`}）。${detail ? `\n\n${detail}` : ''}`;
            if (!settled) fail(reason);
            else showStartupFailure(reason);
          }
        });
      })
      .catch(error => fail(`桌面运行资源缺失：${error instanceof Error ? error.message : String(error)}`));
  });
}

function stopBackend(): void {
  if (isShuttingDown) return;
  isShuttingDown = true;
  rejectPendingRequests('应用正在关闭');
  if (!backend || backend.exitCode !== null || backend.killed) return;
  const child = backend;
  const killTimer = setTimeout(() => {
    if (child.exitCode === null) child.kill();
  }, 8_000);
  killTimer.unref();
  try { child.send({ type: 'shutdown' }); }
  catch { child.kill(); }
  child.once('exit', () => clearTimeout(killTimer));
}

function sendCommand(command: string): void {
  if (allowedCommands.has(command) && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('desktop:command', command);
  }
}

function installIpcHandlers(): void {
  ipcMain.handle('desktop:get-info', event => {
    assertTrustedSender(event);
    return { version: app.getVersion(), dataDirectory, platform: process.platform };
  });
  ipcMain.handle('desktop:open-data-directory', async event => {
    assertTrustedSender(event);
    const error = await shell.openPath(dataDirectory);
    if (error) throw new Error(error);
  });
  ipcMain.handle('desktop:backup', async event => {
    assertTrustedSender(event);
    if (!mainWindow) throw new Error('主窗口已关闭');
    const choice = await dialog.showOpenDialog(mainWindow, {
      title: '选择备份保存位置',
      buttonLabel: '保存到此文件夹',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (choice.canceled || choice.filePaths.length === 0) return { cancelled: true };
    const result = await requestBackend('backup', { destination: choice.filePaths[0] }) as { path?: unknown };
    if (typeof result?.path !== 'string' || resolve(dirname(result.path)) !== resolve(choice.filePaths[0])) {
      throw new Error('后台返回了无效的备份位置');
    }
    return { cancelled: false, path: result.path };
  });
  ipcMain.handle('desktop:open-attachment', async (event, relativeUrl: unknown) => {
    assertTrustedSender(event);
    if (typeof relativeUrl !== 'string' || !/^\/uploads\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(png|jpg|webp|pdf)$/.test(relativeUrl)) {
      throw new Error('附件地址无效');
    }
    const found = await requestBackend('resolve-attachment', { relativeUrl }) as { name?: unknown };
    if (typeof found?.name !== 'string' || !uploadNamePattern.test(found.name)) throw new Error('附件不存在');
    const uploadDirectory = join(dataDirectory, 'uploads');
    const file = join(uploadDirectory, found.name);
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('附件不存在');
    const error = await shell.openPath(file);
    if (error) throw new Error(error);
  });
}

function installShortcuts(window: BrowserWindow): void {
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.isComposing) return;
    const key = input.key.toLowerCase();
    if (input.control && !input.shift && !input.alt) {
      const command: Record<string, string> = { n: 'new', f: 'search', r: 'refresh' };
      if (command[key]) {
        event.preventDefault();
        sendCommand(command[key]);
      }
      return;
    }
    if (input.alt && !input.control && !input.shift && /^[1-7]$/.test(key)) {
      const routes = ['dashboard', 'transactions', 'ledger', 'contracts', 'suppliers', 'projects', 'memos'];
      event.preventDefault();
      sendCommand(`navigate:${routes[Number(key) - 1]}`);
      return;
    }
    if (key === 'f1' && !input.control && !input.alt && !input.shift) {
      event.preventDefault();
      sendCommand('help');
    }
  });
}

async function createMainWindow(): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1000,
    minHeight: 680,
    title: PRODUCT_TITLE,
    show: false,
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#ffffff',
      symbolColor: '#4a5b6d',
      height: 36,
    },
    webPreferences: {
      preload: join(dirname(__dirname), 'dist', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isOwnOrigin(url)) event.preventDefault();
  });
  installShortcuts(mainWindow);
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.once('closed', () => {
    mainWindow = null;
    stopBackend();
    app.quit();
  });
  await mainWindow.loadURL(`${localBaseUrl()}/`);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  app.on('before-quit', stopBackend);
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(async () => {
    app.setName(PRODUCT_TITLE);
    app.setAppUserModelId('cn.engineering.workbench');
    Menu.setApplicationMenu(null);
    installSessionSecurity();
    installIpcHandlers();
    try {
      await startBackend();
      await createMainWindow();
    } catch (error) {
      showStartupFailure(error instanceof Error ? error.message : String(error));
    }
  }).catch(error => showStartupFailure(error instanceof Error ? error.message : String(error)));
}
