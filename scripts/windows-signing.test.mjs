import test from 'node:test';
import assert from 'node:assert/strict';
import { compareBundlePayloads, normalizedPePayload, windowsSigningOptions } from './windows-signing.mjs';

function peFile(marker = 'UNK') {
  const bytes = Buffer.alloc(0x300);
  bytes.write('MZ', 0, 'ascii');
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.write('PE\0\0', 0x80, 'binary');
  bytes.writeUInt16LE(0x8664, 0x84);
  bytes.writeUInt16LE(0, 0x86); // zero sections is sufficient for this bounded header fixture
  bytes.writeUInt16LE(240, 0x94);
  const optional = 0x98;
  bytes.writeUInt16LE(0x20b, optional);
  bytes.writeUInt32LE(16, optional + 108);
  bytes.write(`__TAURI_BUNDLE_TYPE_VAR_${marker}`, 0x200, 'ascii');
  return bytes;
}

function authenticode(bytes) {
  const signed = Buffer.concat([bytes, Buffer.from('CERTDATA')]);
  const optional = 0x98;
  const security = optional + 112 + 4 * 8;
  signed.writeUInt32LE(bytes.length, security);
  signed.writeUInt32LE(8, security + 4);
  signed.writeUInt32LE(0x12345678, optional + 64); // Authenticode-mutated checksum
  return signed;
}

test('requires pinned SHA-1 and publisher SHA-256 when Authenticode is enabled', () => {
  assert.throws(() => windowsSigningOptions({ WORKBENCH_REQUIRE_AUTHENTICODE: '1' }, 'C:/repo'), /WORKBENCH_WINDOWS_CERT_SHA1/);
  const options = windowsSigningOptions({
    WORKBENCH_REQUIRE_AUTHENTICODE: 'true',
    WORKBENCH_WINDOWS_CERT_SHA1: 'a'.repeat(40),
    WORKBENCH_WINDOWS_PUBLISHER_SHA256: 'b'.repeat(64),
  }, 'C:/repo');
  assert.equal(options.required, true);
  assert.equal(options.publisher, 'B'.repeat(64));
  assert.deepEqual(options.config.bundle.windows.signCommand.args.slice(-2), ['-InputFile', '%1']);
});

test('normalizes the PE certificate table and only accepts expected UNK to NSS marker difference', () => {
  const source = peFile('UNK');
  const installed = authenticode(peFile('NSS'));
  assert.equal(normalizedPePayload(installed).certificateBytes, 8);
  assert.deepEqual(compareBundlePayloads(source, installed), {
    differingOffsets: [0x200 + Buffer.byteLength('__TAURI_BUNDLE_TYPE_VAR_'), 0x201 + Buffer.byteLength('__TAURI_BUNDLE_TYPE_VAR_'), 0x202 + Buffer.byteLength('__TAURI_BUNDLE_TYPE_VAR_')],
    sourceMarker: 'UNK', installerMarker: 'NSS', sourceCertificateBytes: 0, installerCertificateBytes: 8,
  });
  const modified = Buffer.from(installed);
  modified[0x220] ^= 1;
  assert.throws(() => compareBundlePayloads(source, modified), /代码差异/);
});

test('rejects malformed PE headers and invalid certificate table offsets', () => {
  assert.throws(() => normalizedPePayload(Buffer.from('not a PE')));
  const invalid = authenticode(peFile());
  invalid.writeUInt32LE(0x2f8, 0x98 + 112 + 4 * 8);
  assert.throws(() => normalizedPePayload(invalid), /证书表位置或长度无效/);
});
