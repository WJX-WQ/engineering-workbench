import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { api, ApiError, request } from '../client/src/api.ts';
import { getAttachmentSrc, initializeNativeBridge, isTauriDesktop, MAX_UPLOAD_BYTES, uploadNativeAttachment, windowAction, type NativeArguments, type NativeInvokeOptions, type TauriBridge } from '../client/src/native.ts';

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else Reflect.deleteProperty(globalThis, 'window');
});
function installWindow(value: Partial<Window>) {
  Object.defineProperty(globalThis, 'window', { value, writable: true, configurable: true });
}
function native(handler: (command: string, args?: NativeArguments, options?: NativeInvokeOptions) => Promise<unknown>, event?: TauriBridge['event']) {
  installWindow({ __TAURI_INTERNALS__: {}, __TAURI__: { core: { invoke: handler as TauriBridge['core']['invoke'] }, event } });
}
const attachment = '/uploads/12345678-abcd-4abc-8abc-123456789abc.png';

test('浏览器与 Electron 保留原有桥和相对附件地址', () => {
  installWindow({});
  initializeNativeBridge();
  assert.equal(isTauriDesktop(), false);
  assert.equal(window.desktop, undefined);
  assert.equal(getAttachmentSrc(attachment), attachment);
  const electronBridge = { isDesktop: true } as Window['desktop'];
  installWindow({ desktop: electronBridge });
  initializeNativeBridge();
  assert.equal(window.desktop, electronBridge);
});

test('Tauri 使用无 /api 前缀的受控请求并保留 JSON 请求体', async () => {
  const calls: unknown[] = [];
  native(async (command, args) => { calls.push({ command, args }); return { id: 3 }; });
  assert.deepEqual(await api.get('/suppliers?q=%E9%92%A2'), { id: 3 });
  assert.deepEqual(await api.post('/projects', { name: '新项目', note: null }), { id: 3 });
  await api.put('/projects/3', { name: '修改' });
  assert.equal(await api.delete('/projects/3'), undefined);
  assert.deepEqual(calls, [
    { command: 'api_request', args: { method: 'GET', path: '/suppliers?q=%E9%92%A2', body: null } },
    { command: 'api_request', args: { method: 'POST', path: '/projects', body: { name: '新项目', note: null } } },
    { command: 'api_request', args: { method: 'PUT', path: '/projects/3', body: { name: '修改' } } },
    { command: 'api_request', args: { method: 'DELETE', path: '/projects/3', body: null } },
  ]);
});

test('Tauri 结构化错误保留状态和字段明细供现有表单展示', async () => {
  const details = [{ path: ['name'], message: '请填写名称' }];
  native(async () => { throw { status: 409, error: '已有业务记录，不能删除', details }; });
  await assert.rejects(api.delete('/projects/3'), (error: unknown) => error instanceof ApiError && error.status === 409 && error.message === '已有业务记录，不能删除' && error.details === details);
});

test('预先取消不执行本地命令，处理中取消不会接收过期返回值', async () => {
  let calls = 0;
  let complete!: (value: unknown) => void;
  native(() => { calls += 1; return new Promise((resolve) => { complete = resolve; }); });
  const stopped = new AbortController();
  stopped.abort();
  await assert.rejects(api.get('/dashboard', stopped.signal), { name: 'AbortError' });
  assert.equal(calls, 0);
  const active = new AbortController();
  let accepted = false;
  const pending = api.get('/dashboard', active.signal).then(() => { accepted = true; });
  active.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  complete({ summary: '旧查询' });
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(accepted, false);
});

test('HTTP 仍使用 /api、JSON 头和原始 AbortSignal', async (context) => {
  installWindow({});
  const controller = new AbortController();
  context.mock.method(globalThis, 'fetch', async (input: string, options: RequestInit) => {
    assert.equal(input, '/api/projects');
    assert.equal(options.signal, controller.signal);
    assert.deepEqual(options.headers, { Accept: 'application/json', 'Content-Type': 'application/json' });
    assert.equal(options.body, '{"name":"工程"}');
    return new Response('{"id":1}', { headers: { 'Content-Type': 'application/json' } });
  });
  assert.deepEqual(await request('/projects', { method: 'POST', body: JSON.stringify({ name: '工程' }), signal: controller.signal }), { id: 1 });
});

test('HTTP 上传保留 multipart，204 与服务错误行为不变', async (context) => {
  installWindow({});
  context.mock.method(globalThis, 'fetch', async (_input: string, options: RequestInit) => {
    assert.ok(options.body instanceof FormData);
    assert.equal((options.headers as Record<string, string>)['Content-Type'], undefined);
    assert.equal(options.body.get('kind'), 'voucher');
    return Response.json({ url: attachment, original_name: '凭证.png' });
  });
  assert.deepEqual(await api.upload(new File(['image'], '凭证.png'), 'voucher'), { url: attachment, original_name: '凭证.png' });
  context.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  assert.equal(await api.delete('/transactions/1'), undefined);
  context.mock.method(globalThis, 'fetch', async () => Response.json({ error: '账本不存在', details: { id: 1 } }, { status: 404 }));
  await assert.rejects(api.get('/projects/1'), (error: unknown) => error instanceof ApiError && error.status === 404 && error.message === '账本不存在' && (error.details as { id: number }).id === 1);
});

test('取消 HTTP 响应体读取不会伪装成数据格式错误', async (context) => {
  installWindow({});
  const controller = new AbortController();
  context.mock.method(globalThis, 'fetch', async () => ({ status: 200, ok: true, headers: new Headers({ 'Content-Type': 'application/json' }), json: async () => { controller.abort(); throw new DOMException('cancelled', 'AbortError'); } }));
  await assert.rejects(api.get('/dashboard', controller.signal), { name: 'AbortError' });
});

test('本地桥在初始化调用返回前就绪，命令名及导入能力正确', async () => {
  const commands: string[] = [];
  native(async (command) => {
    commands.push(command);
    if (command === 'desktop_info') return { version: '1.2.0', dataDirectory: 'isolated', platform: 'win32' };
    return { cancelled: true };
  });
  initializeNativeBridge();
  assert.equal(window.desktop?.isDesktop, true);
  assert.deepEqual(await window.desktop!.getInfo(), { version: '1.2.0', dataDirectory: 'isolated', platform: 'win32' });
  await window.desktop!.openDataDirectory();
  assert.deepEqual(await window.desktop!.backup(), { cancelled: true });
  assert.deepEqual(await window.desktop!.importData!(), { cancelled: true });
  await window.desktop!.openAttachment(attachment);
  await windowAction('minimize');
  assert.deepEqual(commands, ['desktop_info', 'open_data_directory', 'create_backup', 'import_backup', 'open_attachment', 'window_minimize']);
  await assert.rejects(window.desktop!.openAttachment('C:/private.pdf'), /附件地址无效/);
  assert.equal(commands.length, 6);
});

test('菜单监听异步注册完成前即可取消，后续事件不会调用旧回调', async () => {
  let deliver!: (event: { payload: string }) => void;
  let registered!: (stop: () => void) => void;
  let stopped = 0;
  let received = 0;
  native(async () => undefined, {
    listen: ((_name: string, handler: typeof deliver) => {
      deliver = handler;
      return new Promise<() => void>((resolve) => { registered = resolve; });
    }) as NonNullable<TauriBridge['event']>['listen'],
  });
  initializeNativeBridge();
  const unsubscribe = window.desktop!.onCommand(() => { received += 1; });
  deliver({ payload: 'search' });
  assert.equal(received, 1);
  unsubscribe();
  registered(() => { stopped += 1; });
  await Promise.resolve();
  deliver({ payload: 'new' });
  assert.equal(stopped, 1);
  assert.equal(received, 1);
});

test('附件协议只接受生成的文件名并拒绝目录跳转及外部地址', () => {
  native(async () => undefined);
  assert.equal(getAttachmentSrc(attachment), `http://workbench-upload.localhost/${attachment.slice('/uploads/'.length)}`);
  for (const invalid of ['/uploads/../../secret.png', '/uploads/%2e%2e/secret.png', `${attachment}?file=private`, `${attachment}#secret`, 'file:///C:/private.png', 'https://example.com/private.png', '/uploads/12345678-abcd-1abc-8abc-123456789abc.png', attachment.replace('.png', '.exe')]) {
    assert.equal(getAttachmentSrc(invalid), undefined, invalid);
  }
});

test('Tauri 上传传输原始字节和编码文件名，不展开 JSON 数组', async () => {
  let uploads = 0;
  const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], '凭证 #1.png', { type: 'image/png' });
  native(async (command, args, options) => {
    uploads += 1;
    assert.equal(command, 'upload_attachment');
    assert.ok(args instanceof Uint8Array);
    assert.deepEqual(args, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    assert.deepEqual(options?.headers, { 'x-workbench-kind': 'voucher', 'x-workbench-name': encodeURIComponent(file.name) });
    return { url: attachment, original_name: file.name };
  });
  assert.deepEqual(await api.upload(file, 'voucher'), { url: attachment, original_name: file.name });
  assert.equal(uploads, 1);
});

test('超限及预取消的本地上传不读取或发送文件', async () => {
  let sent = false;
  let read = false;
  native(async () => { sent = true; });
  const oversize = { size: MAX_UPLOAD_BYTES + 1, arrayBuffer: async () => { read = true; return new ArrayBuffer(0); } } as File;
  await assert.rejects(uploadNativeAttachment(oversize, 'contract'), /10 MB/);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(uploadNativeAttachment({ size: 1, arrayBuffer: oversize.arrayBuffer } as File, 'voucher', aborted.signal), { name: 'AbortError' });
  assert.equal(read, false);
  assert.equal(sent, false);
});

test('读取本地文件时取消不会再发送上传命令', async () => {
  const controller = new AbortController();
  let completeRead!: (buffer: ArrayBuffer) => void;
  let sent = false;
  native(async () => { sent = true; });
  const file = { size: 1, arrayBuffer: () => new Promise<ArrayBuffer>((resolve) => { completeRead = resolve; }) } as File;
  const pending = api.upload(file, 'voucher', controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  completeRead(new ArrayBuffer(1));
  await Promise.resolve();
  assert.equal(sent, false);
});

test('本地上传命令发出后取消会忽略晚到的失败', async () => {
  const controller = new AbortController();
  let rejectUpload!: (error: unknown) => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  native(() => {
    markStarted();
    return new Promise((_resolve, reject) => { rejectUpload = reject; });
  });
  const pending = api.upload(new File(['x'], '凭证.png'), 'voucher', controller.signal);
  await started;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  rejectUpload({ status: 500, error: '晚到的失败' });
  await Promise.resolve();
});
