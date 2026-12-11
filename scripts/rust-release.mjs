import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export const GITHUB_REPOSITORY = 'WJX-WQ/engineering-workbench';
export const UPDATER_TARGET = 'windows-x86_64';
export const LOCAL_SIGNING_KEY = 'F:/EngineeringWorkbench-Secrets/engineering-workbench-updater.key';
const SIGNING_VARIABLES = ['TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PATH', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD', 'TAURI_PRIVATE_KEY', 'TAURI_PRIVATE_KEY_PATH', 'TAURI_KEY_PASSWORD', 'WORKBENCH_WINDOWS_PFX_BASE64', 'WORKBENCH_WINDOWS_PFX_PASSWORD'];
const TAURI_SIGNING_VARIABLES = ['TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PATH', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD', 'TAURI_PRIVATE_KEY', 'TAURI_PRIVATE_KEY_PATH', 'TAURI_KEY_PASSWORD'];

export function releaseVersion(value) {
  assert.ok(typeof value === 'string' && value.length <= 128, '发布版本无效');
  assert.match(value, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/, '发布版本必须是完整 SemVer，不能带 v 前缀');
  const prerelease = value.split('+')[0].split('-').slice(1).join('-');
  for (const part of prerelease.split('.')) assert.ok(!/^0\d+$/.test(part), 'SemVer 预发布数字不能有前导零');
  return value;
}

export function releaseNames(version) {
  releaseVersion(version);
  const local = `工程工作台-Rust-${version}-x64`;
  const github = `engineering-workbench-rust-${version}-windows-x64`;
  return {
    installer: `${local}-setup.exe`, portable: `${local}-免安装.zip`,
    githubInstaller: `${github}-setup.exe`, githubSignature: `${github}-setup.exe.sig`, githubPortable: `${github}-portable.zip`,
  };
}

export function releaseAssetUrl(version, name) {
  releaseVersion(version);
  assert.ok(typeof name === 'string' && /^[0-9A-Za-z.+_-]+$/.test(name), 'GitHub 资产文件名无效');
  return `https://github.com/${GITHUB_REPOSITORY}/releases/download/v${version}/${name}`;
}

export function withoutSigningSecrets(base) {
  const env = { ...base };
  for (const name of Object.keys(env)) if (SIGNING_VARIABLES.includes(name.toUpperCase())) delete env[name];
  return env;
}

/** Only Tauri bundling receives the signing environment. Key contents are never read here. */
export function releaseSigningEnvironment(base, { allowLocalFallback = false, fallbackPath = LOCAL_SIGNING_KEY } = {}) {
  const env = withoutSigningSecrets(base);
  for (const [name, value] of Object.entries(base)) if (TAURI_SIGNING_VARIABLES.includes(name.toUpperCase())) env[name.toUpperCase()] = value;
  const key = env.TAURI_SIGNING_PRIVATE_KEY;
  const keyPath = env.TAURI_SIGNING_PRIVATE_KEY_PATH;
  assert.ok(!(key && keyPath), '请只设置 TAURI_SIGNING_PRIVATE_KEY 或 TAURI_SIGNING_PRIVATE_KEY_PATH 之一');
  if (keyPath) {
    assert.ok(isAbsolute(keyPath) && existsSync(keyPath) && lstatSync(keyPath).isFile() && !lstatSync(keyPath).isSymbolicLink(), 'TAURI_SIGNING_PRIVATE_KEY_PATH 必须指向已有的绝对路径普通文件');
    // tauri build/bundle accepts a path through PRIVATE_KEY; signer sign uses PRIVATE_KEY_PATH.
    env.TAURI_SIGNING_PRIVATE_KEY = keyPath;
  }
  delete env.TAURI_SIGNING_PRIVATE_KEY_PATH;
  const inCI = Boolean(env.CI && !/^(false|0)$/i.test(env.CI));
  if (!env.TAURI_SIGNING_PRIVATE_KEY && allowLocalFallback && !inCI && existsSync(fallbackPath)) {
    assert.ok(isAbsolute(fallbackPath) && lstatSync(fallbackPath).isFile() && !lstatSync(fallbackPath).isSymbolicLink(), '本地更新私钥必须是受保护目录内的普通文件');
    env.TAURI_SIGNING_PRIVATE_KEY = fallbackPath;
  }
  assert.ok(env.TAURI_SIGNING_PRIVATE_KEY?.trim(), '更新包签名需要 TAURI_SIGNING_PRIVATE_KEY（密钥值或绝对路径）；本地 dist 也可使用受保护的默认私钥路径。CI 必须显式注入 secret。');
  // Never prompt or block a build for a password. Encrypted keys require an explicit env value.
  env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ??= '';
  for (const name of ['TAURI_PRIVATE_KEY', 'TAURI_PRIVATE_KEY_PATH', 'TAURI_KEY_PASSWORD']) delete env[name];
  return env;
}

function base64(value, label) {
  assert.ok(typeof value === 'string' && value.length > 0, `${label} 不能为空`);
  const bytes = Buffer.from(value, 'base64');
  assert.equal(bytes.toString('base64'), value, `${label} 不是规范 Base64`);
  return bytes;
}
function boxed(value, label) {
  assert.ok(typeof value === 'string' && value.trim(), `${label} 不能为空`);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(base64(value.trim(), label));
  return text.trimEnd().split(/\r?\n/);
}

/** Match the plugin's minisign verification, including the authenticated version field.
 * Sources: tauri-cli v2.13.0 helpers/updater_signature.rs; minisign-verify 0.3.0.
 * This verifies public release bytes only; no private signing material is used.
 */
export function verifyUpdaterSignature(payload, encodedSignature, encodedPublicKey, version) {
  releaseVersion(version);
  const publicLines = boxed(encodedPublicKey, '更新公钥');
  assert.equal(publicLines.length, 2, '更新公钥格式无效');
  assert.ok(publicLines[0].startsWith('untrusted comment: '), '更新公钥注释无效');
  const key = base64(publicLines[1], '更新公钥数据');
  assert.equal(key.length, 42, '更新公钥长度无效');
  assert.ok(['Ed', 'ED'].includes(key.subarray(0, 2).toString('ascii')), '不支持的更新公钥算法');
  const signatureLines = boxed(encodedSignature, '更新签名');
  assert.equal(signatureLines.length, 4, '更新签名格式无效');
  assert.ok(signatureLines[0].startsWith('untrusted comment: '), '更新签名注释无效');
  assert.ok(signatureLines[2].startsWith('trusted comment: '), '更新签名缺少受签名保护的注释');
  const envelope = base64(signatureLines[1], '更新签名数据');
  assert.equal(envelope.length, 74, '更新签名长度无效');
  const algorithm = envelope.subarray(0, 2).toString('ascii');
  assert.equal(algorithm, 'ED', '更新仅接受预哈希 Minisign 签名；旧版 Ed 签名不受当前 updater 支持');
  assert.deepEqual(envelope.subarray(2, 10), key.subarray(2, 10), '更新签名与应用公钥不匹配');
  const publicKey = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), key.subarray(10)]), type: 'spki', format: 'der' });
  const signature = envelope.subarray(10);
  const bytes = Buffer.from(payload);
  const signedPayload = createHash('blake2b512').update(bytes).digest();
  assert.ok(verify(null, signedPayload, publicKey, signature), '安装包签名验证失败');
  const comment = signatureLines[2].slice('trusted comment: '.length);
  const globalSignature = base64(signatureLines[3], '更新注释签名');
  assert.equal(globalSignature.length, 64, '更新注释签名长度无效');
  assert.ok(verify(null, Buffer.concat([signature, Buffer.from(comment)]), publicKey, globalSignature), '更新签名的版本注释验证失败');
  // Read the version only after the global signature authenticates the trusted comment.
  const versions = comment.split('\t').filter(field => field.startsWith('version:')).map(field => field.slice('version:'.length));
  assert.equal(versions.length, 1, '更新签名必须包含唯一的 version 字段；请用当前 CLI 重建，或 signer sign --app-version VERSION 重新签名');
  assert.equal(versions[0].replace(/^v/, ''), version, '更新签名绑定版本与发布版本不一致');
  return { signature: encodedSignature.trim(), signedVersion: version };
}

export function createUpdateManifest({ version, signature, notes, pubDate }) {
  const names = releaseNames(version);
  assert.ok(typeof notes === 'string' && notes.trim(), '请准备当前版本的更新说明');
  assert.ok(typeof pubDate === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(pubDate) && Number.isFinite(Date.parse(pubDate)), 'pub_date 必须是 RFC3339 时间');
  assert.ok(typeof signature === 'string' && signature.trim(), '更新清单缺少安装包签名');
  return {
    version, notes: notes.trim(), pub_date: new Date(pubDate).toISOString(),
    platforms: { [UPDATER_TARGET]: { signature: signature.trim(), url: releaseAssetUrl(version, names.githubInstaller) } },
  };
}
