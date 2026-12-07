import type { UploadResult } from '../../shared/types';
import type { DesktopBridge } from './types/desktop';
import { withAbortSignal } from './lib/abort';

export type NativeArguments = Record<string, unknown> | Uint8Array | ArrayBuffer;
export interface NativeInvokeOptions { headers?: Record<string, string> }
export interface TauriBridge {
  core: { invoke<T>(command: string, args?: NativeArguments, options?: NativeInvokeOptions): Promise<T> };
  event?: { listen<T>(event: string, handler: (event: { payload: T }) => void): Promise<() => void> };
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
    __TAURI__?: TauriBridge;
  }
}

const uploadPath = /^\/uploads\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(?:png|jpg|webp|pdf))$/;
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

export function isTauriDesktop(): boolean {
  return typeof window !== 'undefined' && !!window.__TAURI_INTERNALS__;
}

export function invokeNative<T>(command: string, args?: NativeArguments, options?: NativeInvokeOptions): Promise<T> {
  if (!isTauriDesktop() || !window.__TAURI__?.core?.invoke) return Promise.reject(new Error('无法连接本地程序，请重新启动后重试。'));
  return window.__TAURI__.core.invoke<T>(command, args, options);
}

function desktopError(error: unknown): Error {
  if (error instanceof Error) return error;
  if (error && typeof error === 'object' && 'error' in error && typeof error.error === 'string') return new Error(error.error);
  return new Error(typeof error === 'string' ? error : '本地操作未完成，请重试。');
}

async function desktopInvoke<T>(command: string, args?: NativeArguments): Promise<T> {
  try { return await invokeNative<T>(command, args); }
  catch (error) { throw desktopError(error); }
}

/** Install synchronously, before React reads window.desktop on its first render. */
export function initializeNativeBridge(): void {
  if (!isTauriDesktop() || window.desktop) return;
  const bridge: DesktopBridge = {
    isDesktop: true,
    getInfo: () => desktopInvoke('desktop_info'),
    openDataDirectory: () => desktopInvoke('open_data_directory'),
    backup: () => desktopInvoke('create_backup'),
    importData: () => desktopInvoke('import_backup'),
    openAttachment: (relativeUrl) => uploadPath.test(relativeUrl)
      ? desktopInvoke('open_attachment', { relativeUrl })
      : Promise.reject(new Error('附件地址无效，请重新上传。')),
    onCommand: (callback) => {
      let active = true;
      let unlisten: (() => void) | undefined;
      const listen = window.__TAURI__?.event?.listen;
      if (listen) {
        void listen<string>('desktop-command', (event) => {
          if (active && typeof event.payload === 'string') callback(event.payload);
        }).then((stop) => {
          if (active) unlisten = stop;
          else stop();
        }).catch((error: unknown) => {
          if (active) console.error('桌面菜单事件注册失败。', error);
        });
      }
      return () => { active = false; unlisten?.(); unlisten = undefined; };
    },
  };
  window.desktop = bridge;
}

/** Only generated upload names can be mapped; absolute paths never reach the protocol. */
export function getAttachmentSrc(relativeUrl: string): string | undefined {
  const match = uploadPath.exec(relativeUrl);
  if (!match) return undefined;
  return isTauriDesktop() ? `http://workbench-upload.localhost/${match[1]}` : relativeUrl;
}

export async function uploadNativeAttachment(file: File, kind: 'voucher' | 'contract', signal?: AbortSignal): Promise<UploadResult> {
  if (file.size > MAX_UPLOAD_BYTES) throw new Error('文件超过 10 MB，请压缩后上传。');
  const buffer = await withAbortSignal(() => file.arrayBuffer(), signal);
  // A raw body avoids expanding a 10 MB file into millions of JSON numbers.
  return withAbortSignal(() => invokeNative<UploadResult>('upload_attachment', new Uint8Array(buffer), {
    headers: { 'x-workbench-kind': kind, 'x-workbench-name': encodeURIComponent(file.name) },
  }), signal);
}

export type WindowAction = 'minimize' | 'toggle_maximize' | 'close' | 'start_dragging';
export function windowAction(action: WindowAction): Promise<void> {
  return desktopInvoke(`window_${action}`);
}
