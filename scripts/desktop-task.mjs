import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Use the package manager that invoked this script. A global pnpm command is
// unnecessary when workbench.cmd uses a bundled Node/pnpm installation.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packageManager = process.env.npm_execpath;
const task = process.argv[2];
if (!packageManager) throw new Error('请使用 pnpm run desktop:* 或 workbench.cmd 启动桌面任务');
function pnpm(args) {
  const result = spawnSync(process.execPath, [packageManager, ...args], {
    cwd: root,
    env: process.env,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
function script(name) { pnpm(['run', name]); }
function pack(installer = false) {
  pnpm(['exec', 'electron-builder', '--config', 'electron-builder.config.cjs', '--win', ...(installer ? ['nsis', '--x64'] : ['--x64', '--dir'])]);
}
switch (task) {
  case 'dev':
    script('build');
    script('desktop:prepare');
    const development = spawnSync(process.execPath, [resolve(root, 'scripts/launch-desktop.mjs'), '--dev'], { cwd: root, env: process.env, stdio: 'inherit', windowsHide: true });
    if (development.error) throw development.error;
    if (development.status !== 0) process.exit(development.status ?? 1);
    break;
  case 'pack':
  case 'dist':
    script('build');
    script('desktop:prepare');
    pack(task === 'dist');
    if (task === 'dist') script('desktop:publish');
    break;
  case 'verify':
    script('verify');
    script('desktop:prepare');
    pack();
    script('test:desktop');
    break;
  default:
    throw new Error(`未知桌面任务：${task ?? '(empty)'}`);
}
