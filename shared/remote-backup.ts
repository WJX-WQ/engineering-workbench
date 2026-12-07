export type RemoteBackupProvider = 'webdav' | 's3';

export interface RemoteBackupProfile {
  endpoint: string;
  prefix: string;
  username?: string;
  password?: string;
  hasPassword?: boolean;
  bucket?: string;
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  hasSecretAccessKey?: boolean;
  forcePathStyle?: boolean;
}

/** Blank/omitted secrets on save preserve the stored value for the same target and account. */
export interface RemoteBackupSettings {
  provider: RemoteBackupProvider;
  webdav: RemoteBackupProfile;
  s3: RemoteBackupProfile;
}

export interface RemoteBackupRecord {
  id: string;
  provider: RemoteBackupProvider;
  startedAt: string;
  completedAt: string;
  status: 'success' | 'failed';
  fileName: string;
  remotePath: string;
  bytes: number;
  sha256: string;
  message: string;
}

export interface RemoteBackupState {
  settings: RemoteBackupSettings;
  history: RemoteBackupRecord[];
  busy: boolean;
  credentialStorage: string;
}

export interface RemoteBackupConnectionResult {
  ok: true;
  message: string;
  checkedAt: string;
}
