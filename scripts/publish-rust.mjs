import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { projectRoot, rustEnvironment } from './rust-environment.mjs';

const config = JSON.parse(readFileSync(join(projectRoot, 'src-tauri/tauri.conf.json'), 'utf8'));
const env = rustEnvironment();
const release = resolve(env.CARGO_TARGET_DIR ?? join(projectRoot, 'src-tauri/target'), 'release');
const executable = join(release, 'engineering-workbench.exe');
const nsis = join(release, 'bundle/nsis');
const installer = join(nsis, `${config.productName}_${config.version}_x64-setup.exe`);
if (!existsSync(installer)) throw new Error(`本版本 NSIS 安装包不存在：${installer}`);
if (!existsSync(executable)) throw new Error('Rust EXE 尚未构建');
const destination = resolve(process.env.WORKBENCH_RUST_RELEASE_DIR ?? `F:/EngineeringWorkbench-Releases/${config.version}-rust`);
// A release is immutable: never replace the previous Electron or Rust delivery.
if (existsSync(destination)) throw new Error(`发布目录已存在，拒绝覆盖：${destination}`);
mkdirSync(destination, { recursive: true });
const stem = `工程工作台-Rust-${config.version}-x64`;
const portable = join(destination, 'portable');
mkdirSync(portable);
function publishCopy(source, target) {
  // Copy bytes into newly created files, so workspace ACL/integrity labels are not inherited.
  writeFileSync(target, readFileSync(source), { flag: 'wx' });
}
publishCopy(executable, join(portable, '工程工作台-Rust.exe'));
writeFileSync(join(portable, 'portable.flag'), 'EngineeringWorkbenchRustBeta\r\n', { flag: 'wx' });
const readme = `工程工作台 Rust Beta ${config.version}\r\n\r\n本版新增三项功能：材料商期间对账单与 Excel 导出、本地自动备份、流水回收站。材料商详情可按日期和项目查看期初、本期采购、付款、退款与逐笔欠款余额；采购按当前采购合同签订日期和金额计算，不是历史合同版本。Excel 保留两位小数，极大金额以文本保存，避免 Excel 有效位限制改变分值。财务流水删除后移入回收站，可查看原记录并恢复；恢复会验证原关联、节点容量和凭证完整性，失败时保留档案。数据与备份中可开启每日或每隔1–168小时的自动备份，默认关闭；仅程序运行时执行，备份位于数据目录同级 automatic-backups 文件夹。可保留最近1–100份，仅清理本账套校验通过的自动备份；手动备份与未知目录保留。请定期将重要备份另存到其他磁盘。本版数据库自动添加升级至 schema 4；升级前请保留一份备份，升级后的账本不能由旧 Rust Beta 版本直接打开。沿用 WorkBuddy 浅色清爽界面、备忘录未保存保护、项目月份反馈与状态文字对比度修正；保留远程数据库备份（WebDAV / S3）、备忘录（新建、编辑、删除、搜索和项目关联）、财务记账与项目账本分工，以及随窗口大小调整的工作区。备忘录保存在本机，并随数据库一起备份。远程备份请在“数据与备份”中配置，连接凭据不随安装包或便携包分发。\r\n\r\n安装版：数据和附件保存在安装程序所在目录的 data 文件夹；建议使用默认的当前用户安装位置，以确保具有写入权限。首次启动会把旧 beta 账本复制到新位置并校验，原目录不会被迁移过程删除或覆盖。卸载时可选择保留数据（保存在 %LOCALAPPDATA%\\EngineeringWorkbenchRustBeta\\SavedData，重新安装后自动恢复）或删除本机数据。\r\n\r\n便携版：将压缩包完整解压到可写文件夹，然后双击“工程工作台-Rust.exe”；请勿直接在压缩包预览窗口中运行程序。账本与附件保存在本目录的 data 文件夹。退出程序后，若不再需要账本，可手动删除整个 data 文件夹；保留数据时请将它与程序一起备份或移动。\r\nWebView2 缓存保存在 webview2-cache 文件夹，不属于业务备份。移动程序时请先完全退出，再整体复制程序文件夹。\r\n\r\n需要 Windows 10/11 x64 和 Microsoft Edge WebView2 Runtime。\r\n未安装 WebView2 时可下载对应安装版，由安装器下载官方运行时。\r\n\r\n此版本使用独立标识，不自动读取、移动或覆盖 Electron 正式版账本。安装版只迁移旧 Rust Beta 独立目录的数据；遇到目标目录有冲突或校验失败时会停止并保留源账本。报价不计入收支。\r\n如需在不同产品之间迁移数据，请先在原程序“立即备份”，再在本程序“数据与备份”中将备份导入空账本。导入含数据的账本会被拒绝。\r\n\r\n备份请使用“数据与备份→立即备份”；不要在运行时直接复制 SQLite 文件。\r\n请保留备份文件夹中的 workbench.sqlite、uploads 与 backup-manifest.json。\r\n`;
writeFileSync(join(portable, '使用说明.txt'), '\ufeff' + readme, { flag: 'wx' });
function record(path) {
  const content = readFileSync(path);
  return { file: basename(path), bytes: content.length, sha256: createHash('sha256').update(content).digest('hex').toUpperCase() };
}
const payload = readdirSync(portable).map(name => record(join(portable, name)));
writeFileSync(join(portable, 'portable-manifest.json'), JSON.stringify({ format: 'engineering-workbench-rust-portable', version: config.version, identity: config.identifier, files: payload }, null, 2) + '\n', { flag: 'wx' });
const installerTarget = join(destination, stem + '-setup.exe');
publishCopy(installer, installerTarget);
const zip = join(destination, stem + '-免安装.zip');
const powershellQuote = value => `'${value.replaceAll("'", "''")}'`;
const archiveCommand = `$ErrorActionPreference='Stop'; Compress-Archive -Path ${powershellQuote(join(portable, '*'))} -DestinationPath ${powershellQuote(zip)} -CompressionLevel Optimal`;
const archived = process.platform === 'win32'
  ? spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', archiveCommand], { cwd: portable, env, stdio: 'inherit', windowsHide: true })
  : spawnSync('zip', ['-r', zip, '.'], { cwd: portable, env, stdio: 'inherit', windowsHide: true });
if (archived.error) throw archived.error;
if (archived.status !== 0) throw new Error(`ZIP 生成失败：${archived.status}`);
const artifacts = [installerTarget, zip].map(record);
for (const artifact of artifacts) writeFileSync(join(destination, artifact.file + '.sha256'), `${artifact.sha256}  ${artifact.file}\n`, { flag: 'wx' });
writeFileSync(join(destination, 'release-manifest.json'), JSON.stringify({ format: 'engineering-workbench-rust-release', version: config.version, identity: config.identifier, builtAt: new Date().toISOString(), architecture: 'x64', webview2: 'external-runtime', artifacts, portableFiles: payload }, null, 2) + '\n', { flag: 'wx' });
writeFileSync(join(destination, '使用说明.txt'), '\ufeff' + readme, { flag: 'wx' });
console.log(JSON.stringify({ destination, artifacts }, null, 2));
