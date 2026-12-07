import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, join, parse, resolve } from 'node:path';
import { ApiError } from './validation.js';

/** The vault boundary deliberately has no plaintext file implementation. */
export interface RemoteBackupVault {
  protect(plaintext: string): Promise<string>;
  unprotect(protectedValue: string): Promise<string>;
}

const POWERSHELL = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
try {
  $payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
  if ($payload.mode -eq 'paths') {
    foreach ($path in $payload.paths) {
      $attributes = [System.IO.File]::GetAttributes([string]$path)
      if (($attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse' }
    }
    [Console]::Out.Write('ok')
  } else {
    Add-Type -AssemblyName System.Security
    $inputBytes = [Convert]::FromBase64String([string]$payload.value)
    if ($payload.mode -eq 'protect') {
      $outputBytes = [System.Security.Cryptography.ProtectedData]::Protect($inputBytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    } elseif ($payload.mode -eq 'unprotect') {
      $outputBytes = [System.Security.Cryptography.ProtectedData]::Unprotect($inputBytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    } else { throw 'mode' }
    # Captured private IPC only: no plaintext passwords, host output, or diagnostic data.
    [Console]::Out.Write([Convert]::ToBase64String($outputBytes))
    [Array]::Clear($inputBytes, 0, $inputBytes.Length)
    [Array]::Clear($outputBytes, 0, $outputBytes.Length)
  }
} catch { exit 1 }
`;

function powershell(payload: object): Promise<string> {
  return new Promise((resolveResult, reject) => {
    const executable = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-Command', POWERSHELL], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let finished = false;
    let output = '';
    const timer = setTimeout(() => { child.kill(); finish(new Error('Credential helper timed out')); }, 20_000);
    function finish(error?: Error) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (error) reject(error); else resolveResult(output.trim());
    }
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (part: string) => {
      output += part;
      if (output.length > 3 * 1024 * 1024) { child.kill(); finish(new Error('Credential helper response too large')); }
    });
    // Never forward PowerShell diagnostics: they may otherwise include input context.
    child.stderr.resume();
    child.stdin.on('error', () => finish(new Error('Credential helper input failed')));
    child.on('error', () => finish(new Error('Credential helper unavailable')));
    child.on('close', code => finish(code === 0 ? undefined : new Error('Credential helper failed')));
    child.stdin.end(JSON.stringify(payload));
  });
}

export class DpapiRemoteBackupVault implements RemoteBackupVault {
  private assertSupported() {
    if (process.platform !== 'win32') throw new ApiError(501, '当前平台不支持 Windows DPAPI，无法持久保存远程备份凭据');
  }
  async protect(plaintext: string): Promise<string> {
    this.assertSupported();
    try {
      return await powershell({ mode: 'protect', value: Buffer.from(plaintext, 'utf8').toString('base64') });
    } catch { throw new ApiError(500, 'Windows 用户加密（DPAPI）失败，凭据未保存'); }
  }
  async unprotect(protectedValue: string): Promise<string> {
    this.assertSupported();
    try {
      const output = await powershell({ mode: 'unprotect', value: protectedValue });
      return Buffer.from(output, 'base64').toString('utf8');
    } catch { throw new ApiError(409, '无法使用当前 Windows 用户解密远程备份设置'); }
  }
}

/** Explicit test injection. Its random encryption key lives only in this object, never on disk. */
export class MemoryRemoteBackupVault implements RemoteBackupVault {
  private readonly key = randomBytes(32);
  async protect(plaintext: string): Promise<string> {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
  }
  async unprotect(protectedValue: string): Promise<string> {
    const bytes = Buffer.from(protectedValue, 'base64');
    if (bytes.length < 28) throw new ApiError(409, '远程备份加密设置无效');
    const decipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    try { return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8'); }
    catch { throw new ApiError(409, '远程备份加密设置无效'); }
  }
}

export type SafePath = { path: string; kind: 'file' | 'directory'; allowMissing?: boolean };

/** Checks every existing ancestor as well as the leaf. Windows checks all reparse tags. */
export async function assertSafePaths(inputs: SafePath[]): Promise<void> {
  const existing = new Set<string>();
  try {
    for (const input of inputs) {
      const absolute = resolve(input.path);
      const root = parse(absolute).root;
      const parts: string[] = [];
      let cursor = absolute;
      while (cursor !== root) { parts.unshift(cursor); cursor = dirname(cursor); }
      parts.unshift(root);
      let missing = false;
      for (const path of parts) {
        if (missing) continue;
        let info;
        try { info = await lstat(path); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT' && input.allowMissing) { missing = true; continue; }
          throw error;
        }
        if (info.isSymbolicLink()) throw new Error('link');
        if (path !== absolute || input.kind === 'directory') {
          if (!info.isDirectory()) throw new Error('directory');
        } else if (!info.isFile()) throw new Error('file');
        existing.add(path);
      }
    }
    if (process.platform === 'win32' && existing.size) {
      if (await powershell({ mode: 'paths', paths: [...existing] }) !== 'ok') throw new Error('path attributes');
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(409, '远程备份路径必须为普通目录和文件，不能包含符号链接或重解析点');
  }
}

export async function ensureSafeDirectory(path: string): Promise<void> {
  await assertSafePaths([{ path, kind: 'directory', allowMissing: true }]);
  await mkdir(path, { recursive: true, mode: 0o700 });
  await assertSafePaths([{ path, kind: 'directory' }]);
}

export async function readSafeFile(path: string, maximum: number): Promise<Buffer | undefined> {
  await assertSafePaths([{ path, kind: 'file', allowMissing: true }]);
  let file;
  try { file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maximum) throw new ApiError(409, '远程备份配置或历史文件过大或无效');
    const bytes = Buffer.alloc(info.size);
    let position = 0;
    while (position < bytes.length) {
      const part = await file.read(bytes, position, bytes.length - position, null);
      if (!part.bytesRead) break;
      position += part.bytesRead;
    }
    const extra = await file.read(Buffer.alloc(1), 0, 1, null);
    if (position !== bytes.length || extra.bytesRead) throw new ApiError(409, '远程备份配置或历史文件在读取时发生变化');
    return bytes;
  } finally { await file.close(); }
}

export async function writeAtomicJson(directory: string, name: string, value: unknown): Promise<void> {
  await ensureSafeDirectory(directory);
  const destination = join(directory, name);
  const temporary = join(directory, `.${name}-${randomUUID()}.tmp`);
  await assertSafePaths([{ path: destination, kind: 'file', allowMissing: true }]);
  let created = false;
  try {
    const file = await open(temporary, 'wx', 0o600);
    created = true;
    try { await file.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8'); await file.sync(); }
    finally { await file.close(); }
    await assertSafePaths([{ path: destination, kind: 'file', allowMissing: true }, { path: temporary, kind: 'file' }]);
    await rename(temporary, destination);
    created = false;
  } finally {
    // This is the unique file just created by this call, never a ledger or retained copy.
    if (created && dirname(temporary) === resolve(directory)) await unlink(temporary).catch(() => {});
  }
}

export async function canonicalSafeDirectory(path: string): Promise<string> {
  await assertSafePaths([{ path, kind: 'directory' }]);
  return realpath(path);
}
