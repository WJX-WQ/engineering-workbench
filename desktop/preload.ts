import { contextBridge, ipcRenderer } from 'electron';

type BackupResult = { cancelled: boolean; path?: string };
type DesktopInfo = { version: string; dataDirectory: string; platform: string };
type Command = 'new' | 'search' | 'refresh' | 'help'
  | 'navigate:dashboard' | 'navigate:transactions' | 'navigate:ledger'
  | 'navigate:contracts' | 'navigate:suppliers' | 'navigate:projects' | 'navigate:memos';

const allowedCommands = new Set<Command>([
  'new', 'search', 'refresh', 'help',
  'navigate:dashboard', 'navigate:transactions', 'navigate:ledger',
  'navigate:contracts', 'navigate:suppliers', 'navigate:projects', 'navigate:memos',
]);

const desktop = Object.freeze({
  isDesktop: true as const,
  getInfo: (): Promise<DesktopInfo> => ipcRenderer.invoke('desktop:get-info'),
  openDataDirectory: (): Promise<void> => ipcRenderer.invoke('desktop:open-data-directory'),
  backup: (): Promise<BackupResult> => ipcRenderer.invoke('desktop:backup'),
  openAttachment: (relativeUrl: string): Promise<void> => ipcRenderer.invoke('desktop:open-attachment', relativeUrl),
  onCommand: (callback: (command: string) => void): (() => void) => {
    if (typeof callback !== 'function') throw new TypeError('onCommand callback must be a function');
    const listener = (_event: Electron.IpcRendererEvent, command: unknown) => {
      if (typeof command === 'string' && allowedCommands.has(command as Command)) callback(command);
    };
    ipcRenderer.on('desktop:command', listener);
    return () => ipcRenderer.removeListener('desktop:command', listener);
  },
});

contextBridge.exposeInMainWorld('desktop', desktop);
