export interface DesktopInfo {
  version: string;
  dataDirectory: string;
  platform: string;
}

export interface DesktopBridge {
  isDesktop: boolean;
  getInfo(): Promise<DesktopInfo>;
  openDataDirectory(): Promise<void>;
  backup(): Promise<{ cancelled: boolean; path?: string }>;
  importData?(): Promise<{ cancelled: boolean; source?: string }>;
  openAttachment(relativeUrl: string): Promise<void>;
  onCommand(callback: (command: string) => void): () => void;
}

declare global {
  interface Window {
    desktop?: DesktopBridge;
  }
}

export {};
