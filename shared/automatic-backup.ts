export type AutomaticBackupSchedule = 'daily' | 'interval';

/** Automatic backups run only while the Rust desktop application is open. */
export interface AutomaticBackupSettings {
  enabled: boolean;
  schedule: AutomaticBackupSchedule;
  /** Whole hours, 1–168. Used only by the interval schedule. */
  intervalHours: number;
  /** 1–100. Applies only to this ledger's verified automatic backups. */
  retentionCount: number;
}

export interface AutomaticBackupRecord {
  id: string;
  startedAt: string;
  completedAt: string | null;
  /** Calendar date at the start of the attempt, using the computer's local time. */
  localDate: string;
  status: 'running' | 'success' | 'failed';
  path: string;
  message: string;
  warning: string;
}

export interface AutomaticBackupState {
  settings: AutomaticBackupSettings;
  busy: boolean;
  directory: string;
  lastRun: AutomaticBackupRecord | null;
  lastSuccess: AutomaticBackupRecord | null;
  lastFailure: AutomaticBackupRecord | null;
}
