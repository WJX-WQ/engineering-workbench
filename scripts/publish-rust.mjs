import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { projectRoot, rustEnvironment } from './rust-environment.mjs';
import { createUpdateManifest, GITHUB_REPOSITORY, releaseNames, UPDATER_TARGET, verifyUpdaterSignature, withoutSigningSecrets } from './rust-release.mjs';

const config = JSON.parse(readFileSync(join(projectRoot, 'src-tauri/tauri.conf.json'), 'utf8'));
const names = releaseNames(config.version);
const env = withoutSigningSecrets(rustEnvironment());
const release = resolve(env.CARGO_TARGET_DIR ?? join(projectRoot, 'src-tauri/target'), 'release');
const executable = join(release, 'engineering-workbench.exe');
const installer = join(release, 'bundle/nsis', `${config.productName}_${config.version}_x64-setup.exe`);
function regularFile(path, label) {
  assert.ok(existsSync(path), `${label}不存在：${path}`);
  const metadata = lstatSync(path);
  assert.ok(metadata.isFile() && !metadata.isSymbolicLink(), `${label}必须是普通文件：${path}`);
}
function verifyAuthenticodeIfRequired(path, label) {
  if (!/^(1|true)$/i.test(env.WORKBENCH_REQUIRE_AUTHENTICODE ?? '')) return;
  assert.equal(process.platform, 'win32', 'Authenticode 发布门禁需要 Windows');
  const pin = env.WORKBENCH_WINDOWS_PUBLISHER_SHA256?.trim().toUpperCase();
  assert.match(pin ?? '', /^[A-F0-9]{64}$/, 'Authenticode 发布门禁需要 WORKBENCH_WINDOWS_PUBLISHER_SHA256');
  const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(projectRoot, 'scripts/check-rust-authenticode.ps1'), '-InputFile', path, '-RequireValid', '-ExpectedPublisherSha256', pin], { cwd: projectRoot, env, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${label} Authenticode 校验失败`);
}
regularFile(installer, '本版本 NSIS 安装包');
regularFile(executable, 'Rust EXE');
verifyAuthenticodeIfRequired(installer, 'NSIS 安装包');
verifyAuthenticodeIfRequired(executable, '便携 EXE');
regularFile(installer + '.sig', '本版本 NSIS 更新签名');
assert.equal(config.bundle?.createUpdaterArtifacts, true, '发布要求 bundle.createUpdaterArtifacts=true');
const { signature, signedVersion } = verifyUpdaterSignature(readFileSync(installer), readFileSync(installer + '.sig', 'utf8'), config.plugins?.updater?.pubkey, config.version);
const notesFile = resolve(env.WORKBENCH_RELEASE_NOTES_FILE ?? join(projectRoot, 'docs/releases', `${config.version}.md`));
regularFile(notesFile, '当前版本更新说明');
const builtAt = new Date().toISOString();
const latest = createUpdateManifest({ version: config.version, signature, notes: readFileSync(notesFile, 'utf8').replace(/^\uFEFF/, ''), pubDate: env.WORKBENCH_RELEASE_PUB_DATE ?? builtAt });
const destination = resolve(env.WORKBENCH_RUST_RELEASE_DIR ?? `F:/EngineeringWorkbench-Releases/${config.version}-rust`);
// Validate every updater input before creating the immutable output. Never replace an old delivery.
if (existsSync(destination)) throw new Error(`发布目录已存在，拒绝覆盖：${destination}`);
mkdirSync(dirname(destination), { recursive: true });
mkdirSync(destination);
const portable = join(destination, 'portable');
const github = join(destination, 'github');
mkdirSync(portable);
mkdirSync(github);
function publishCopy(source, target) {
  // Copy bytes into newly created files, so workspace ACL/integrity labels are not inherited.
  writeFileSync(target, readFileSync(source), { flag: 'wx' });
}
function writeJson(path, value) { writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' }); }
function record(path) {
  const content = readFileSync(path);
  return { file: basename(path), bytes: content.length, sha256: createHash('sha256').update(content).digest('hex').toUpperCase() };
}
function checksum(path) {
  const artifact = record(path);
  writeFileSync(path + '.sha256', `${artifact.sha256}  ${artifact.file}\n`, { flag: 'wx' });
  return artifact;
}
publishCopy(executable, join(portable, '工程工作台-Rust.exe'));
writeFileSync(join(portable, 'portable.flag'), 'EngineeringWorkbenchRustBeta\r\n', { flag: 'wx' });
const readme = `工程工作台 Rust Beta ${config.version}\r\n\r\n在“数据与备份”中查看当前版本并检查 GitHub 更新。安装版在确认后下载、验证更新包签名并启动安装器；安装时程序需要退出。便携版提供对应版本的便携 ZIP，完全退出程序后再解压更新，保留原有 data 文件夹。更新前请先通过程序创建完整备份。beta.9 及以前没有在线更新入口，需要手动安装本版一次。\r\n\r\n安装版：数据和附件保存在安装程序所在目录的 data 文件夹；建议使用默认的当前用户安装位置，以确保具有写入权限。首次启动会把旧 Rust Beta 账本复制到新位置并校验，原目录不会被迁移过程删除或覆盖。卸载时可选择保留数据（保存在 %LOCALAPPDATA%\\EngineeringWorkbenchRustBeta\\SavedData，重新安装后自动恢复）或删除本机数据。\r\n\r\n便携版：将压缩包完整解压到可写文件夹，然后双击“工程工作台-Rust.exe”；请勿直接在压缩包预览窗口中运行程序。账本与附件保存在本目录的 data 文件夹。保留数据时请将它与程序一起备份或移动。WebView2 缓存保存在 webview2-cache 文件夹，不属于业务备份。移动、更新程序时请先完全退出，再操作程序文件夹。\r\n\r\n保留财务记账、项目账本、合同、材料商报价与期间对账单、流水回收站、备忘录、本地自动备份及远程数据库备份（WebDAV / S3）。备忘录随数据库一起备份。远程备份连接凭据不随安装包或便携包分发。详细变更请查看该版本 GitHub Release 的更新说明。升级后的账本是否支持旧版本，以对应版本说明为准。\r\n\r\n需要 Windows 10/11 x64 和 Microsoft Edge WebView2 Runtime。未安装 WebView2 时可下载对应安装版，由安装器下载官方运行时。更新包采用 Tauri 更新签名验证；该签名与 Windows Authenticode 代码签名不同。\r\n\r\nRust Beta 使用独立标识，不自动读取、移动或覆盖 Electron 正式版账本。安装版只迁移旧 Rust Beta 独立目录的数据；遇到目标目录有冲突或校验失败时会停止并保留源账本。报价不计入收支。\r\n如需在不同产品之间迁移数据，请先在原程序“立即备份”，再在本程序“数据与备份”中将备份导入空账本。导入含数据的账本会被拒绝。\r\n\r\n备份请使用“数据与备份→立即备份”；不要在运行时直接复制 SQLite 文件。请保留备份文件夹中的 workbench.sqlite、uploads 与 backup-manifest.json。\r\n`;
writeFileSync(join(portable, '使用说明.txt'), '\ufeff' + readme, { flag: 'wx' });
const payload = readdirSync(portable).map(name => record(join(portable, name)));
writeJson(join(portable, 'portable-manifest.json'), { format: 'engineering-workbench-rust-portable', version: config.version, identity: config.identifier, files: payload });
const installerTarget = join(destination, names.installer);
publishCopy(installer, installerTarget);
publishCopy(installer + '.sig', installerTarget + '.sig');
const zip = join(destination, names.portable);
const powershellQuote = value => `'${value.replaceAll("'", "''")}'`;
const archiveCommand = `$ErrorActionPreference='Stop'; Compress-Archive -Path ${powershellQuote(join(portable, '*'))} -DestinationPath ${powershellQuote(zip)} -CompressionLevel Optimal`;
const archived = process.platform === 'win32'
  ? spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', archiveCommand], { cwd: portable, env, stdio: 'inherit', windowsHide: true })
  : spawnSync('zip', ['-r', zip, '.'], { cwd: portable, env, stdio: 'inherit', windowsHide: true });
if (archived.error) throw archived.error;
if (archived.status !== 0) throw new Error(`ZIP 生成失败：${archived.status}；保留失败目录供检查，下次请使用新的输出目录。`);
const artifacts = [installerTarget, zip].map(checksum);
writeJson(join(destination, 'latest.json'), latest);
const mapping = [
  { localFile: names.installer, assetFile: names.githubInstaller },
  { localFile: names.installer + '.sig', assetFile: names.githubSignature },
  { localFile: names.portable, assetFile: names.githubPortable },
  { localFile: 'latest.json', assetFile: 'latest.json' },
];
for (const item of mapping) publishCopy(join(destination, item.localFile), join(github, item.assetFile));
for (const name of [names.githubInstaller, names.githubPortable]) checksum(join(github, name));
const githubAssets = readdirSync(github).sort().map(name => record(join(github, name)));
const manifest = {
  format: 'engineering-workbench-rust-release', version: config.version, identity: config.identifier, builtAt,
  architecture: 'x64', webview2: 'external-runtime', artifacts, portableFiles: payload,
  updater: { target: UPDATER_TARGET, signedVersion, signatureFile: names.installer + '.sig', manifestFile: 'latest.json' },
  github: { repository: GITHUB_REPOSITORY, tag: `v${config.version}`, uploadDirectory: 'github', mapping, assets: githubAssets },
};
writeJson(join(destination, 'release-manifest.json'), manifest);
publishCopy(join(destination, 'release-manifest.json'), join(github, 'release-manifest.json'));
writeFileSync(join(destination, '使用说明.txt'), '\ufeff' + readme, { flag: 'wx' });
// Keep environment-derived output paths and filesystem records out of CI logs.
console.log(JSON.stringify({ version: config.version, signedVersion, artifacts: [names.installer, names.portable], githubAssetCount: 7 }, null, 2));
