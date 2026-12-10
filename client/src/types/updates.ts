export interface UpdateRelease {
  version: string;
  notes: string;
  publishedAt: string | null;
  canInstall: boolean;
  portableAvailable: boolean;
}

export interface UpdateProgress {
  phase: 'downloading' | 'backing-up' | 'installing' | 'error' | 'restart-required';
  downloaded: number;
  total: number | null;
  message?: string;
}

export interface UpdateInfo {
  currentVersion: string;
  portable: boolean;
  checkedAt: string | null;
  release: UpdateRelease | null;
  progress: UpdateProgress | null;
}
