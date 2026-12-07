import Database from 'better-sqlite3';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

export type SqliteDatabase = Database.Database;

export function workspacePath(value: string | undefined, fallback: string): string {
  const path = value ?? fallback;
  return isAbsolute(path) ? path : resolve(process.cwd(), path);
}

export function openDatabase(dbPath?: string): SqliteDatabase {
  const filename = dbPath === ':memory:' ? ':memory:' : workspacePath(dbPath ?? process.env.DB_PATH, 'data/workbench.sqlite');
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
  const db = new Database(filename);
  try {
    db.pragma('busy_timeout = 5000');
    db.pragma('foreign_keys = ON');
    db.pragma('journal_mode = WAL');
    // The build copies schema.sql next to this module; source/tsx uses the same URL.
    db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
    const schemaVersion = db.pragma('user_version', { simple: true }) as number;
    if (schemaVersion < 3) db.pragma('user_version = 3');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
