import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createUpdateManifest, GITHUB_REPOSITORY, releaseNames, UPDATER_TARGET, verifyUpdaterSignature } from './rust-release.mjs';
import { compareBundlePayloads } from './windows-signing.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TAURI_CONFIG = JSON.parse(readFileSync(join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8'));
const VERSION = TAURI_CONFIG.version;
const NAMES = releaseNames(VERSION);
const IDENTITY = 'cn.engineering.workbench.rust.beta';
const STEM = `工程工作台-Rust-${VERSION}-x64`;
const PORTABLE_EXE = '工程工作台-Rust.exe';
const PAYLOAD = [PORTABLE_EXE, 'portable.flag', '使用说明.txt'];
const HELP = `离线校验 Rust Beta 发布，不启动应用、不安装、不写注册表。\n\n用法：node scripts/verify-rust-release.mjs --release ABSOLUTE_DIRECTORY [--require-authenticode]\n\n校验当前配置版本 ${VERSION}；新建 test-results/rust-release/verify-* 保存解包文件、工具日志和 report.json。\n发布目录仅被读取。所用 7-Zip EXE/DLL 复制到证据目录，不修改 vendor 或已有发布。\n--require-authenticode 要求安装器和便携 EXE 具有有效 SHA-256 Authenticode、时间戳、代码签名 EKU 和匹配的发布者证书指纹（WORKBENCH_WINDOWS_PUBLISHER_SHA256）。\n`;

function options(args) {
  if (args.length === 1 && args[0] === '--help') return { help: true };
  assert.ok(args.length === 2 || args.length === 3, HELP);
  assert.equal(args[0], '--release', HELP);
  assert.ok(isAbsolute(args[1]), '--release 必须是绝对路径');
  assert.ok(args.length === 2 || args[2] === '--require-authenticode', HELP);
  return { release: realpathSync(args[1]), requireAuthenticode: args[2] === '--require-authenticode' };
}
function json(path) { return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')); }
function digest(path) {
  const metadata = lstatSync(path);
  assert.ok(metadata.isFile() && !metadata.isSymbolicLink(), `必须是普通文件：${path}`);
  const bytes = readFileSync(path);
  return { file: basename(path), bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex').toUpperCase() };
}
function names(path) { return readdirSync(path).sort(); }
function sameNames(actual, expected, label) { assert.deepEqual([...actual].sort(), [...expected].sort(), label); }
function safeName(name) {
  assert.ok(typeof name === 'string' && name.length > 0 && name === basename(name) && !/[\\/:\x00]/.test(name) && !['.', '..'].includes(name), `无效清单文件名：${name}`);
  return name;
}
function records(value, expected, label) {
  assert.ok(Array.isArray(value), `${label} 必须是数组`);
  const normalized = value.map(record => {
    assert.ok(record && typeof record === 'object', `${label} 项无效`);
    const file = safeName(record.file);
    assert.ok(Number.isSafeInteger(record.bytes) && record.bytes >= 0, `${file} 大小无效`);
    assert.match(record.sha256 ?? '', /^[A-F0-9]{64}$/, `${file} SHA256 无效`);
    return { file, bytes: record.bytes, sha256: record.sha256 };
  });
  sameNames(normalized.map(record => record.file), expected, `${label} 文件集合错误`);
  return normalized.sort((a, b) => a.file.localeCompare(b.file));
}
function walk(root, relative = '') {
  const found = [];
  for (const name of readdirSync(join(root, relative))) {
    const rel = relative ? `${relative}/${name}` : name;
    const metadata = lstatSync(join(root, rel));
    assert.ok(!metadata.isSymbolicLink(), `解包内容不允许链接：${rel}`);
    if (metadata.isDirectory()) found.push(...walk(root, rel));
    else { assert.ok(metadata.isFile(), `解包内容不是普通文件：${rel}`); found.push(rel); }
  }
  return found.sort();
}
function pe(path, expectedMachine) {
  const binary = readFileSync(path);
  assert.equal(binary.subarray(0, 2).toString('ascii'), 'MZ', `不是 PE：${path}`);
  const offset = binary.readUInt32LE(0x3c);
  assert.ok(offset >= 64 && offset + 24 <= binary.length, 'PE 头偏移无效');
  assert.equal(binary.subarray(offset, offset + 4).toString('hex'), '50450000', 'PE 签名错误');
  const machine = binary.readUInt16LE(offset + 4);
  if (expectedMachine !== undefined) assert.equal(machine, expectedMachine, '应用必须是 x64 PE');
  return { file: basename(path), machine: `0x${machine.toString(16)}`, bytes: binary.length };
}
function quote(value) { return `'${value.replaceAll("'", "''")}'`; }

const config = options(process.argv.slice(2));
if (config.help) { console.log(HELP); process.exit(0); }
assert.equal(process.platform, 'win32', '成品校验需要 Windows（仅离线读取 PE 版本资源）');
assert.ok(lstatSync(config.release).isDirectory(), '--release 必须是发布目录');
const parent = join(ROOT, 'test-results', 'rust-release');
mkdirSync(parent, { recursive: true });
const evidence = mkdtempSync(join(parent, 'verify-'));
const reportPath = join(evidence, 'report.json');
const report = { format: 'engineering-workbench-rust-release-verification', expectedVersion: VERSION, release: config.release, evidence, startedAt: new Date().toISOString(), mode: 'offline-no-install-no-app-launch', requireAuthenticode: config.requireAuthenticode, checks: [], ok: false };
function save() { writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n'); }
function check(name, action) {
  const entry = { name, status: 'running' }; report.checks.push(entry); save();
  try { entry.details = action(); entry.status = 'passed'; save(); return entry.details; }
  catch (error) { entry.status = 'failed'; entry.error = { message: error.message, stack: error.stack }; save(); throw error; }
}
function run(command, args, label) {
  const stdout = join(evidence, `${label}.stdout.log`), stderr = join(evidence, `${label}.stderr.log`);
  const out = openSync(stdout, 'wx'), err = openSync(stderr, 'wx');
  let result;
  try { result = spawnSync(command, args, { cwd: evidence, stdio: ['ignore', out, err], windowsHide: true, timeout: 120000 }); }
  finally { closeSync(out); closeSync(err); }
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${label} 返回 ${result.status}；查看 ${stdout} / ${stderr}`);
  return { stdout, stderr, exitCode: result.status };
}
function verifyAuthenticode(path, label) {
  const pin = process.env.WORKBENCH_WINDOWS_PUBLISHER_SHA256?.trim().toUpperCase();
  assert.match(pin ?? '', /^[A-F0-9]{64}$/, '--require-authenticode 需要 WORKBENCH_WINDOWS_PUBLISHER_SHA256（证书 DER SHA-256）');
  const logs = run('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(ROOT, 'scripts', 'check-rust-authenticode.ps1'), '-InputFile', path, '-RequireValid', '-ExpectedPublisherSha256', pin], `authenticode-${label}`);
  const value = JSON.parse(readFileSync(logs.stdout, 'utf8').replace(/^\uFEFF/, ''));
  assert.equal(value.valid, true, `${label} Authenticode 无效`);
  assert.equal(value.publisherSha256, pin, `${label} 发布者证书指纹不匹配`);
  assert.equal(value.codeSigningEku, true, `${label} 缺少代码签名 EKU`);
  assert.equal(value.timestamped, true, `${label} 缺少 RFC3161 时间戳`);
  return { file: value.file, publisherSha256: value.publisherSha256, timestamped: value.timestamped, codeSigningEku: value.codeSigningEku, signToolExitCode: value.signToolExitCode };
}
function archiveEntries(tool, archive, label) {
  const log = run(tool, ['l', '-slt', '-sccUTF-8', archive], `${label}-list`);
  const text = readFileSync(log.stdout, 'utf8').replace(/\r/g, '');
  const divider = text.indexOf('\n----------\n');
  assert.ok(divider >= 0, `${label} 未返回预期的 7-Zip 技术列表`);
  const entries = text.slice(divider + '\n----------\n'.length).trim().split(/\n\s*\n/).filter(Boolean).map(block => {
    const props = Object.fromEntries(block.split('\n').filter(line => line.includes(' = ')).map(line => { const i = line.indexOf(' = '); return [line.slice(0, i), line.slice(i + 3)]; }));
    const path = (props.Path ?? '').replaceAll('\\', '/');
    assert.ok(path && !path.startsWith('/') && !path.includes(':') && !path.includes('\x00') && !path.split('/').some(part => part === '..' || part === '.'), `${label} 包含不安全路径：${path}`);
    assert.ok(!props['Symbolic Link'] && !props['Hard Link'], `${label} 包含链接：${path}`);
    const size = Number(props.Size ?? 0);
    assert.ok(Number.isSafeInteger(size) && size >= 0, `${label} 文件大小无效：${path}`);
    return { path, size, folder: props.Folder === '+' || /D/.test(props.Attributes ?? '') };
  });
  assert.ok(entries.length > 0 && entries.length < 500, `${label} 文件数量异常`);
  assert.ok(entries.reduce((sum, entry) => sum + entry.size, 0) < 512 * 1024 * 1024, `${label} 解包大小异常`);
  return entries;
}
save();
try {
  const manifest = check('发布清单、成品 SHA256 与目录内容', () => {
    const value = json(join(config.release, 'release-manifest.json'));
    assert.equal(value.format, 'engineering-workbench-rust-release');
    assert.equal(value.version, VERSION); assert.equal(value.identity, IDENTITY);
    assert.equal(value.architecture, 'x64'); assert.equal(value.webview2, 'external-runtime');
    assert.ok(Number.isFinite(Date.parse(value.builtAt)), 'builtAt 无效');
    const artifacts = records(value.artifacts, [`${STEM}-setup.exe`, `${STEM}-免安装.zip`], 'artifacts');
    for (const expected of artifacts) {
      assert.deepEqual(digest(join(config.release, expected.file)), expected, `${expected.file} 与发布清单不符`);
      assert.equal(readFileSync(join(config.release, `${expected.file}.sha256`), 'utf8').trim(), `${expected.sha256}  ${expected.file}`, 'SHA256 边车文件不符');
    }
    sameNames(names(config.release), ['portable', 'github', 'latest.json', `${STEM}-setup.exe.sig`, 'release-manifest.json', '使用说明.txt', ...artifacts.flatMap(item => [item.file, `${item.file}.sha256`])], '发布目录存在缺失或额外文件');
    return { artifacts, portableFiles: records(value.portableFiles, PAYLOAD, 'portableFiles'), updater: value.updater, github: value.github };
  });
  check('GitHub 上传资产、版本绑定签名与更新清单', () => {
    const expectedMapping = [
      { localFile: NAMES.installer, assetFile: NAMES.githubInstaller },
      { localFile: NAMES.installer + '.sig', assetFile: NAMES.githubSignature },
      { localFile: NAMES.portable, assetFile: NAMES.githubPortable },
      { localFile: 'latest.json', assetFile: 'latest.json' },
    ];
    assert.deepEqual(manifest.updater, { target: UPDATER_TARGET, signedVersion: VERSION, signatureFile: NAMES.installer + '.sig', manifestFile: 'latest.json' });
    assert.equal(manifest.github?.repository, GITHUB_REPOSITORY);
    assert.equal(manifest.github?.tag, `v${VERSION}`);
    assert.equal(manifest.github?.uploadDirectory, 'github');
    assert.deepEqual(manifest.github?.mapping, expectedMapping);
    const upload = join(config.release, 'github');
    const expectedNames = [...expectedMapping.map(item => item.assetFile), `${NAMES.githubInstaller}.sha256`, `${NAMES.githubPortable}.sha256`];
    const assets = records(manifest.github?.assets, expectedNames, 'github.assets');
    sameNames(names(upload), [...expectedNames, 'release-manifest.json'], 'GitHub 上传目录不完整或包含额外文件');
    for (const expected of assets) assert.deepEqual(digest(join(upload, expected.file)), expected, `${expected.file} 与 GitHub 清单不符`);
    for (const item of expectedMapping) assert.deepEqual(readFileSync(join(config.release, item.localFile)), readFileSync(join(upload, item.assetFile)), `${item.assetFile} 与本地成品字节不一致`);
    assert.deepEqual(readFileSync(join(config.release, 'release-manifest.json')), readFileSync(join(upload, 'release-manifest.json')), 'GitHub 发布清单与本地清单不一致');
    for (const file of [NAMES.githubInstaller, NAMES.githubPortable]) {
      const actual = digest(join(upload, file));
      assert.equal(readFileSync(join(upload, file + '.sha256'), 'utf8').trim(), `${actual.sha256}  ${file}`, 'GitHub SHA256 边车文件不符');
    }
    const verified = verifyUpdaterSignature(readFileSync(join(upload, NAMES.githubInstaller)), readFileSync(join(upload, NAMES.githubSignature), 'utf8'), TAURI_CONFIG.plugins?.updater?.pubkey, VERSION);
    const latest = json(join(upload, 'latest.json'));
    assert.equal(latest.version, VERSION);
    assert.deepEqual(latest, createUpdateManifest({ version: VERSION, signature: verified.signature, notes: latest.notes, pubDate: latest.pub_date }), 'latest.json 版本、签名、平台或下载 URL 不匹配');
    return { assets, signedVersion: verified.signedVersion, target: UPDATER_TARGET, url: latest.platforms[UPDATER_TARGET].url };
  });
  const portable = join(config.release, 'portable');
  const portableManifest = check('便携源清单、标记与纯净载荷', () => {
    const value = json(join(portable, 'portable-manifest.json'));
    assert.equal(value.format, 'engineering-workbench-rust-portable'); assert.equal(value.version, VERSION); assert.equal(value.identity, IDENTITY);
    const files = records(value.files, PAYLOAD, '便携 files');
    assert.deepEqual(files, manifest.portableFiles, '两份清单的便携载荷不一致');
    sameNames(names(portable), [...PAYLOAD, 'portable-manifest.json'], '便携目录存在缺失或额外文件（不得分发账本、附件或凭据）');
    for (const expected of files) assert.deepEqual(digest(join(portable, expected.file)), expected);
    assert.equal(readFileSync(join(portable, 'portable.flag'), 'utf8'), 'EngineeringWorkbenchRustBeta\r\n');
    assert.deepEqual(readFileSync(join(portable, '使用说明.txt')), readFileSync(join(config.release, '使用说明.txt')));
    const readme = readFileSync(join(portable, '使用说明.txt'), 'utf8');
    for (const term of [VERSION, 'WebView2', '备忘录', 'WebDAV', 'S3']) assert.ok(readme.includes(term), `使用说明缺少 ${term}`);
    return { files, manifest: digest(join(portable, 'portable-manifest.json')), pe: pe(join(portable, PORTABLE_EXE), 0x8664) };
  });
  const tool = check('隔离复制 7-Zip 工具', () => {
    const vendor = join(ROOT, 'node_modules/.pnpm/electron-winstaller@5.4.0_supports-color@8.1.1/node_modules/electron-winstaller/vendor');
    const directory = join(evidence, 'tools'); mkdirSync(directory);
    const exe = join(directory, '7z.exe'), dll = join(directory, '7z.dll');
    // New byte files avoid copying workspace ACL/integrity labels from vendor.
    writeFileSync(exe, readFileSync(join(vendor, '7z-x64.exe')), { flag: 'wx' });
    writeFileSync(dll, readFileSync(join(vendor, '7z-x64.dll')), { flag: 'wx' });
    return { exe, files: [digest(exe), digest(dll)] };
  });
  const extractedZip = join(evidence, 'zip-extracted');
  check('ZIP 技术列表、解压清单和逐文件哈希', () => {
    const archive = join(config.release, `${STEM}-免安装.zip`);
    const entries = archiveEntries(tool.exe, archive, 'zip');
    sameNames(entries.map(entry => entry.path), [...PAYLOAD, 'portable-manifest.json'], 'ZIP 中存在缺失或额外内容');
    mkdirSync(extractedZip);
    run(tool.exe, ['x', '-y', '-sccUTF-8', `-o${extractedZip}`, archive], 'zip-extract');
    sameNames(walk(extractedZip), [...PAYLOAD, 'portable-manifest.json'], 'ZIP 解包文件集合错误');
    for (const expected of [...portableManifest.files, portableManifest.manifest]) assert.deepEqual(digest(join(extractedZip, expected.file)), expected);
    return { entries, directory: extractedZip };
  });
  const extractedNsis = join(evidence, 'nsis-extracted');
  const installedExe = check('NSIS 离线解包与应用载荷', () => {
    const archive = join(config.release, `${STEM}-setup.exe`);
    const entries = archiveEntries(tool.exe, archive, 'nsis');
    assert.ok(!entries.some(entry => /(^|\/)(data|uploads|webview2-cache)(\/|$)|workbench\.sqlite|remote-backup.*\.json/i.test(entry.path)), '安装包含有业务数据或本机配置');
    mkdirSync(extractedNsis);
    run(tool.exe, ['x', '-y', '-sccUTF-8', `-o${extractedNsis}`, archive], 'nsis-extract');
    const files = walk(extractedNsis);
    const candidates = files.filter(file => basename(file).toLowerCase() === 'engineering-workbench.exe');
    assert.equal(candidates.length, 1, 'NSIS 必须且只能包含一份 engineering-workbench.exe');
    const executable = join(extractedNsis, candidates[0]);
    return { executable, files, pe: pe(executable, 0x8664) };
  });
  check('安装与便携 EXE 仅有 Tauri UNK→NSS 三字节差异', () => {
    const source = readFileSync(join(portable, PORTABLE_EXE)), target = readFileSync(installedExe.executable);
    const result = compareBundlePayloads(source, target);
    return { source: digest(join(portable, PORTABLE_EXE)), target: digest(installedExe.executable), ...result };
  });
  check('安装器、安装载荷和便携 EXE 的版本资源', () => {
    const paths = [join(config.release, `${STEM}-setup.exe`), installedExe.executable, join(portable, PORTABLE_EXE)];
    const command = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false); @(${paths.map(path => `$v=[System.Diagnostics.FileVersionInfo]::GetVersionInfo(${quote(path)}); [PSCustomObject]@{Path=${quote(path)};ProductVersion=$v.ProductVersion;FileVersion=$v.FileVersion;ProductName=$v.ProductName}`).join('; ')}) | ConvertTo-Json -Depth 4`;
    const logs = run('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], 'pe-versions');
    const versions = JSON.parse(readFileSync(logs.stdout, 'utf8').replace(/^\uFEFF/, ''));
    assert.equal(versions.length, 3);
    for (const version of versions) {
      assert.equal(version.ProductVersion, VERSION, `ProductVersion 不匹配：${version.Path}`);
      assert.ok(['2.0.0', '2.0.0.0', VERSION].includes(version.FileVersion), `FileVersion 不匹配：${version.Path}`);
      assert.equal(version.ProductName, '工程工作台 Rust Beta', `ProductName 不匹配：${version.Path}`);
    }
    return { versions, log: logs.stdout };
  });
  check('安装器与便携 EXE Authenticode', () => {
    if (!config.requireAuthenticode) return { skipped: true, reason: '未请求 --require-authenticode' };
    return {
      installer: verifyAuthenticode(join(config.release, `${STEM}-setup.exe`), 'installer'),
      installedPayload: verifyAuthenticode(installedExe.executable, 'installed-payload'),
      portable: verifyAuthenticode(join(portable, PORTABLE_EXE), 'portable'),
    };
  });
  report.ok = true;
} catch (error) {
  report.error = { message: error.message, stack: error.stack };
  process.exitCode = 1;
} finally {
  report.finishedAt = new Date().toISOString(); save();
  console.log(JSON.stringify({ ok: report.ok, version: VERSION, report: reportPath, evidence }, null, 2));
}
