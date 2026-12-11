import test from 'node:test';
import assert from 'node:assert/strict';
import { createUpdateManifest, GITHUB_REPOSITORY, releaseAssetUrl, releaseNames, releaseSigningEnvironment, releaseVersion, UPDATER_TARGET, verifyUpdaterSignature, withoutSigningSecrets } from './rust-release.mjs';

// Public test vectors from tauri-plugin-updater 2.14.1, src/updater.rs offline_tests.
// Payload `test` was signed with a throwaway key by the upstream tests. No private keys here.
const encode = value => Buffer.from(value).toString('base64');
const publicKey = encode('untrusted comment: minisign public key: A49EF4746FA6E6D7\nRWTX5qZvdPSepDGWg2bz8n6ArQnBMwgQK1geVosorcbLzcunD+KJ+cYe');
const signatureText = 'untrusted comment: signature from tauri secret key\nRUTX5qZvdPSepPF2zsjvP/L/TQtBLRnWRvaq+4omK1UEugtQp/USrGiI1v762sDy3id3aor7bRC9ETyeot6lMHHrWoZ5hjUM1Qc=\ntrusted comment: timestamp:1791649051\tfile:payload\tversion:2.0.0\nDDq2CLOEl5cQmC2eJRHlnZPVViOZsu1CjpPKQoei4A/XBfkDqGO0B+QMrcrHgEQ5qV3mne75tdFWhJpqUXh9AA==';
const signature = encode(signatureText);
const unversionedPublicKey = encode('untrusted comment: minisign public key E7620F1842B4E81F\nRWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3');
const unversionedSignature = encode('untrusted comment: signature from minisign secret key\nRUQf6LRCGA9i559r3g7V1qNyJDApGip8MfqcadIgT9CuhV3EMhHoN1mGTkUidF/z7SrlQgXdy8ofjb7bNJJylDOocrCo8KLzZwo=\ntrusted comment: timestamp:1633700835\tfile:test\tprehashed\nwLMDjy9FLAuxZ3q4NlEvkgtyhrr0gtTu6KC4KBJdITbbOeAi1zBIYo0v4iTgt8jJpIidRJnp94ABQkJAgAooBQ==');

test('beta.10 assets and URLs use exact GitHub discovery names', () => {
  assert.deepEqual(releaseNames('2.0.0-beta.10'), {
    installer: '工程工作台-Rust-2.0.0-beta.10-x64-setup.exe', portable: '工程工作台-Rust-2.0.0-beta.10-x64-免安装.zip',
    githubInstaller: 'engineering-workbench-rust-2.0.0-beta.10-windows-x64-setup.exe',
    githubSignature: 'engineering-workbench-rust-2.0.0-beta.10-windows-x64-setup.exe.sig',
    githubPortable: 'engineering-workbench-rust-2.0.0-beta.10-windows-x64-portable.zip',
  });
  assert.equal(releaseAssetUrl('2.0.0-beta.10', 'latest.json'), `https://github.com/${GITHUB_REPOSITORY}/releases/download/v2.0.0-beta.10/latest.json`);
  for (const version of ['v2.0.0', '2.0', '../2.0.0', '2.0.0-beta.01', '02.0.0', '2.0.0\n']) assert.throws(() => releaseVersion(version));
  assert.throws(() => releaseAssetUrl('2.0.0', '../evil.exe'));
});

test('upstream Tauri CLI version-bound signature verifies using the configured public key', () => {
  assert.deepEqual(verifyUpdaterSignature(Buffer.from('test'), signature + '\n', publicKey, '2.0.0'), { signature, signedVersion: '2.0.0' });
});

test('wrong version, modified package, modified trusted comment and wrong key are rejected', () => {
  assert.throws(() => verifyUpdaterSignature(Buffer.from('test'), signature, publicKey, '2.0.1'), /版本不一致/);
  assert.throws(() => verifyUpdaterSignature(Buffer.from('tampered'), signature, publicKey, '2.0.0'), /安装包签名验证失败/);
  assert.throws(() => verifyUpdaterSignature(Buffer.from('test'), encode(signatureText.replace('version:2.0.0', 'version:2.0.1')), publicKey, '2.0.1'), /版本注释验证失败/);
  assert.throws(() => verifyUpdaterSignature(Buffer.from('test'), signature, unversionedPublicKey, '2.0.0'), /公钥不匹配/);
  assert.throws(() => verifyUpdaterSignature(Buffer.from('test'), unversionedSignature, unversionedPublicKey, '2.0.0'), /唯一的 version 字段/);
});

test('malformed signatures fail before any release output is possible', () => {
  for (const value of ['', 'not a signature', signature.slice(0, -3), encode(signatureText + '\nextra')]) assert.throws(() => verifyUpdaterSignature(Buffer.from('test'), value, publicKey, '2.0.0'));
  assert.throws(() => verifyUpdaterSignature(Buffer.from('test'), signature, encode('invalid'), '2.0.0'));
  const legacy = signatureText.split('\n');
  const envelope = Buffer.from(legacy[1], 'base64');
  envelope[1] = 0x64; // Ed legacy, instead of ED prehashed.
  legacy[1] = envelope.toString('base64');
  assert.throws(() => verifyUpdaterSignature(Buffer.from('test'), encode(legacy.join('\n')), publicKey, '2.0.0'), /仅接受预哈希/);
});

test('updater manifest uses the version-specific signed installer and RFC3339 date', () => {
  const manifest = createUpdateManifest({ version: '2.0.0', signature, notes: '  发布说明\n', pubDate: '2026-12-10T13:30:00+08:00' });
  assert.deepEqual(manifest, {
    version: '2.0.0', notes: '发布说明', pub_date: '2026-12-10T05:30:00.000Z',
    platforms: { [UPDATER_TARGET]: { signature, url: `https://github.com/${GITHUB_REPOSITORY}/releases/download/v2.0.0/engineering-workbench-rust-2.0.0-windows-x64-setup.exe` } },
  });
  assert.throws(() => createUpdateManifest({ version: '2.0.0', signature, notes: '', pubDate: '2026-12-10T13:30:00Z' }));
  assert.throws(() => createUpdateManifest({ version: '2.0.0', signature, notes: '说明', pubDate: 'tomorrow' }));
  assert.throws(() => createUpdateManifest({ version: '2.0.0', signature: '', notes: '说明', pubDate: '2026-12-10T13:30:00Z' }));
});

test('only bundling environment carries signing credentials; inputs are not mutated', () => {
  const base = { Path: 'tools', CI: 'true', TAURI_SIGNING_PRIVATE_KEY: 'in-memory-placeholder', TAURI_SIGNING_PRIVATE_KEY_PASSWORD: 'placeholder-password', TAURI_PRIVATE_KEY: 'deprecated', WORKBENCH_WINDOWS_PFX_BASE64: 'pfx-placeholder', WORKBENCH_WINDOWS_PFX_PASSWORD: 'pfx-password-placeholder' };
  const signing = releaseSigningEnvironment(base);
  assert.equal(signing.TAURI_SIGNING_PRIVATE_KEY, base.TAURI_SIGNING_PRIVATE_KEY);
  assert.equal(signing.TAURI_SIGNING_PRIVATE_KEY_PASSWORD, base.TAURI_SIGNING_PRIVATE_KEY_PASSWORD);
  assert.equal(signing.WORKBENCH_WINDOWS_PFX_BASE64, undefined);
  assert.equal(signing.WORKBENCH_WINDOWS_PFX_PASSWORD, undefined);
  assert.equal(signing.TAURI_PRIVATE_KEY, undefined);
  assert.deepEqual(withoutSigningSecrets(base), { Path: 'tools', CI: 'true' });
  assert.equal(base.TAURI_PRIVATE_KEY, 'deprecated');
  const lowerCase = { tauri_signing_private_key: 'lowercase-placeholder', tauri_signing_private_key_password: 'password-placeholder', Path: 'tools' };
  assert.deepEqual(withoutSigningSecrets(lowerCase), { Path: 'tools' });
  assert.equal(releaseSigningEnvironment(lowerCase).TAURI_SIGNING_PRIVATE_KEY, lowerCase.tauri_signing_private_key);
});

test('local dist fallback is a path only, is opt-in, and is disabled in CI', () => {
  // An ordinary executable is sufficient to test path transport; it is never read or signed.
  const fallbackPath = process.execPath;
  const signing = releaseSigningEnvironment({}, { allowLocalFallback: true, fallbackPath });
  assert.equal(signing.TAURI_SIGNING_PRIVATE_KEY, fallbackPath);
  assert.equal(signing.TAURI_SIGNING_PRIVATE_KEY_PASSWORD, '');
  assert.throws(() => releaseSigningEnvironment({}, { fallbackPath }), /签名需要/);
  assert.throws(() => releaseSigningEnvironment({ CI: 'true' }, { allowLocalFallback: true, fallbackPath }), /签名需要/);
  assert.equal(releaseSigningEnvironment({ TAURI_SIGNING_PRIVATE_KEY_PATH: process.execPath }).TAURI_SIGNING_PRIVATE_KEY, process.execPath);
  assert.throws(() => releaseSigningEnvironment({ TAURI_SIGNING_PRIVATE_KEY_PATH: 'relative.key' }), /绝对路径普通文件/);
  assert.throws(() => releaseSigningEnvironment({ TAURI_SIGNING_PRIVATE_KEY: 'secret-placeholder', TAURI_SIGNING_PRIVATE_KEY_PATH: process.execPath }), /之一/);
});
