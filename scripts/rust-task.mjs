import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { isAbsolute, resolve } from 'node:path';
import { projectRoot, rustEnvironment } from './rust-environment.mjs';
import { releaseSigningEnvironment, withoutSigningSecrets } from './rust-release.mjs';
import { windowsSigningOptions } from './windows-signing.mjs';

const task = process.argv[2];
const extra = process.argv.slice(3);
if (!['check', 'test', 'core', 'build', 'bundle', 'dist'].includes(task)) {
  console.log('用法：pnpm rust:check | rust:test | rust:core | rust:build | rust:dist；仅打包已有 EXE：node scripts/rust-task.mjs bundle');
  console.log('可使用系统 Rust/MSVC，或 WORKBENCH_TOOLCHAIN_ROOT 指定独立工具链。');
  process.exit(task === '--help' ? 0 : 1);
}
const cwd = resolve(projectRoot, 'src-tauri');
const env = rustEnvironment();
if (env.CARGO_TARGET_DIR && !isAbsolute(env.CARGO_TARGET_DIR)) env.CARGO_TARGET_DIR = resolve(cwd, env.CARGO_TARGET_DIR);
const safeEnv = withoutSigningSecrets(env);
// Resolve credentials before expensive work, but never read/log the private key in JS.
const signingEnv = task === 'dist' || task === 'bundle'
  ? releaseSigningEnvironment(env, { allowLocalFallback: task === 'dist' })
  : undefined;
const signing = signingEnv ? windowsSigningOptions(signingEnv, projectRoot) : undefined;
const signingConfigArgs = signing?.config ? ['--config', JSON.stringify(signing.config)] : [];
function run(command, args, cwd = projectRoot, commandEnv = safeEnv) {
  const result = spawnSync(command, args, { cwd, env: commandEnv, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
const cargo = process.platform === 'win32' ? 'cargo.exe' : 'cargo';
if (task === 'check') run(cargo, ['check', '--workspace', '--tests', '--locked', ...extra], cwd);
if (task === 'test') run(cargo, ['test', '--workspace', '--locked', ...extra], cwd);
if (task === 'core') run(cargo, ['build', '-p', 'workbench-core', '--bin', 'workbench-core-cli', '--locked', ...extra], cwd);
if (task === 'bundle') {
  const require = createRequire(import.meta.url);
  run(process.execPath, [resolve(require.resolve('@tauri-apps/cli/package.json'), '..', 'tauri.js'), 'bundle', '--bundles', 'nsis', ...signingConfigArgs, ...extra], projectRoot, signingEnv);
  signRestoredPortableExecutable();
}
function signRestoredPortableExecutable() {
  if (!signing) return;
  if (process.platform !== 'win32') throw new Error('Authenticode signing requires a Windows host.');
  const targetDir = resolve(cwd, env.CARGO_TARGET_DIR ?? 'target');
  const executable = resolve(targetDir, 'release', 'engineering-workbench.exe');
  run('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', resolve(projectRoot, 'scripts/sign-rust-windows.ps1'), '-InputFile', executable], projectRoot, withoutSigningSecrets(signingEnv));
}
if (task === 'build' || task === 'dist') {
  const require = createRequire(import.meta.url);
  run(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', 'client/tsconfig.json', '--noEmit']);
  run(process.execPath, [resolve(require.resolve('vite/package.json'), '..', 'bin/vite.js'), 'build', '--config', 'client/vite.config.ts']);
  run(process.execPath, [resolve(require.resolve('@tauri-apps/cli/package.json'), '..', 'tauri.js'), 'build', ...(task === 'build' ? ['--no-bundle'] : ['--bundles', 'nsis']), ...signingConfigArgs, ...extra], projectRoot, task === 'dist' ? signingEnv : safeEnv);
  if (task === 'dist') {
    signRestoredPortableExecutable();
    run(process.execPath, [resolve(projectRoot, 'scripts/publish-rust.mjs')]);
  }
}
