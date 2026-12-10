import type { UpdateInfo, UpdateProgress } from './types/updates';
import { invokeNative, isTauriDesktop } from './native';

export const UPDATES_REPOSITORY = 'https://github.com/WJX-WQ/engineering-workbench';
let progress: UpdateProgress | null = null;
const subscribers = new Set<() => void>();
function publish(value: UpdateProgress | null) {
  progress = value;
  for (const subscriber of subscribers) subscriber();
}
export const updateActivity = {
  getSnapshot: () => progress,
  subscribe: (callback: () => void) => { subscribers.add(callback); return () => { subscribers.delete(callback); }; },
};

async function invoke<T>(command: string): Promise<T> {
  try { return await invokeNative<T>(command); }
  catch (error) {
    if (error instanceof Error) throw error;
    if (error && typeof error === 'object' && 'error' in error && typeof error.error === 'string') throw new Error(error.error);
    throw new Error(typeof error === 'string' ? error : '更新操作未完成，请稍后重试。');
  }
}
async function readState(command: string): Promise<UpdateInfo> {
  const state = await invoke<UpdateInfo>(command);
  publish(state.progress);
  return state;
}

export const updates = {
  supported: isTauriDesktop,
  blocking: () => progress !== null && progress.phase !== 'error',
  state: () => readState('update_state'),
  check: () => readState('check_for_update'),
  install: async () => {
    // Lock the entire workspace before native IPC can start a download.
    publish({ phase: 'downloading', downloaded: 0, total: null });
    try { await invoke<void>('install_update'); }
    catch (error) {
      if (progress?.phase !== 'restart-required') publish({ phase: 'error', downloaded: 0, total: null, message: error instanceof Error ? error.message : '更新失败，请重试。' });
      throw error;
    }
  },
  openRelease: () => invoke<void>('open_update_release'),
  openPortable: () => invoke<void>('open_portable_update'),
  listen: async (callback?: (value: UpdateProgress) => void): Promise<() => void> => {
    const listen = window.__TAURI__?.event?.listen;
    if (!listen) throw new Error('无法接收更新进度，请重新启动程序。');
    return listen<UpdateProgress>('workbench-update', (event) => { publish(event.payload); callback?.(event.payload); });
  },
};
