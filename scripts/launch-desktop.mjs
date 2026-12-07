import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const development = process.argv.includes('--dev');
function findInstalledDirectory() {
  // NSIS records the selected permanent directory, including installations on
  // another drive. PowerShell emits UTF-8 explicitly to preserve Chinese paths.
  if (process.platform === 'win32' && !development && !process.env.WORKBENCH_RUNTIME_DIR?.trim()) {
    const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(); $p = (Get-ItemProperty -LiteralPath 'HKCU:\\Software\\29037c94-7d65-59dc-955c-2b15b0b46a14' -Name InstallLocation -ErrorAction SilentlyContinue).InstallLocation; if ($p) { [Console]::Write($p) }"],
    { encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    const location = result.status === 0 ? result.stdout.trim() : '';
    if (location && isAbsolute(location) && existsSync(join(location, '工程工作台.exe'))) return location;
  }
  return join(process.env.LOCALAPPDATA || tmpdir(), 'Programs', 'engineering-workbench-desktop');
}
const installedDirectory = findInstalledDirectory();
const useInstalled = !development && !process.env.WORKBENCH_RUNTIME_DIR?.trim() && existsSync(join(installedDirectory, '工程工作台.exe'));
const configured = process.env.WORKBENCH_RUNTIME_DIR?.trim();
const runtimeRoot = configured || join(process.env.LOCALAPPDATA || tmpdir(), 'EngineeringWorkbench', 'application-runtime');
if (!useInstalled && (!isAbsolute(runtimeRoot) || /[^\x00-\x7f]/.test(runtimeRoot))) {
  throw new Error('运行文件目录必须是英文绝对路径；请将 WORKBENCH_RUNTIME_DIR 设置为可写的英文目录。账本位置不变。');
}
const source = development ? join(root, 'node_modules', 'electron', 'dist') : join(root, 'release', 'win-unpacked');
const name = development ? 'electron.exe' : '工程工作台.exe';
const destination = useInstalled ? installedDirectory : join(runtimeRoot, development ? 'development' : 'desktop');
if (!useInstalled) {
  if (!existsSync(join(source, name))) throw new Error('尚未找到桌面程序，请先安装桌面版，或运行 workbench.cmd -Task desktop:pack。');
  mkdirSync(destination, { recursive: true });
  try { cpSync(source, destination, { recursive: true, force: true }); }
  catch (error) { throw new Error('更新运行文件失败，请先关闭工程工作台后重试。' + error.message); }
}
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS'].includes(key.toUpperCase())));
const child = spawn(join(destination, name), development ? [join(root, 'desktop')] : [], {
  cwd: development ? root : destination,
  env,
  detached: !development,
  stdio: development ? 'inherit' : 'ignore',
  windowsHide: false,
});
child.once('error', (error) => { console.error('桌面程序启动失败：' + error.message); process.exitCode = 1; });
if (development) child.once('exit', (code) => { process.exitCode = code ?? 1; });
else { child.once('spawn', () => console.log('工程工作台已启动。')); child.unref(); }
