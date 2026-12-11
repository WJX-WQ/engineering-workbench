import assert from 'node:assert/strict';
import { join } from 'node:path';

export function windowsSigningOptions(env, root) {
  const required = /^(1|true)$/i.test(env.WORKBENCH_REQUIRE_AUTHENTICODE ?? '');
  const thumbprint = env.WORKBENCH_WINDOWS_CERT_SHA1?.trim().toUpperCase();
  const publisher = env.WORKBENCH_WINDOWS_PUBLISHER_SHA256?.trim().toUpperCase();
  if (!required && !thumbprint) return undefined;
  assert.match(thumbprint ?? '', /^[A-F0-9]{40}$/, 'Authenticode 签名需要 WORKBENCH_WINDOWS_CERT_SHA1（CurrentUser/My 中的证书）');
  assert.match(publisher ?? '', /^[A-F0-9]{64}$/, 'Authenticode 签名需要 WORKBENCH_WINDOWS_PUBLISHER_SHA256 证书指纹');
  return {
    required, publisher,
    config: { bundle: { windows: { signCommand: { cmd: 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts', 'sign-rust-windows.ps1'), '-InputFile', '%1'] } } } },
  };
}

/** Remove only the PE Authenticode certificate table and its documented mutable fields.
 * Keep executable sections, overlay and alignment bytes so code changes cannot hide here. */
export function normalizedPePayload(input) {
  const bytes = Buffer.from(input);
  assert.ok(bytes.length >= 64 && bytes.subarray(0, 2).toString() === 'MZ', '无效 PE 文件');
  const pe = bytes.readUInt32LE(0x3c);
  assert.ok(pe >= 64 && pe + 24 <= bytes.length && bytes.subarray(pe, pe + 4).equals(Buffer.from([80, 69, 0, 0])), '无效 PE 头');
  const optional = pe + 24;
  const optionalSize = bytes.readUInt16LE(pe + 20);
  const magic = bytes.readUInt16LE(optional);
  assert.ok(magic === 0x20b || magic === 0x10b, '不支持的 PE 格式');
  const directories = optional + (magic === 0x20b ? 112 : 96);
  const security = directories + 4 * 8;
  assert.ok(optional + optionalSize <= bytes.length && security + 8 <= optional + optionalSize, 'PE 数据目录越界');
  const count = bytes.readUInt32LE(directories - 4);
  assert.ok(count >= 5, 'PE 缺少 security directory');
  const offset = bytes.readUInt32LE(security), size = bytes.readUInt32LE(security + 4);
  assert.ok((offset === 0 && size === 0) || (offset % 8 === 0 && size >= 8 && offset >= optional + optionalSize && offset + size === bytes.length), 'PE 证书表位置或长度无效');
  if (size) {
    const sections = bytes.readUInt16LE(pe + 6);
    const sectionTable = optional + optionalSize;
    assert.ok(sectionTable + sections * 40 <= offset, 'PE section table 越界');
    for (let i = 0; i < sections; i++) {
      const entry = sectionTable + i * 40;
      assert.ok(bytes.readUInt32LE(entry + 20) + bytes.readUInt32LE(entry + 16) <= offset, 'PE 证书表与可执行节重叠');
    }
  }
  const payload = bytes.subarray(0, size ? offset : bytes.length);
  payload.fill(0, optional + 64, optional + 68); // OptionalHeader.CheckSum
  payload.fill(0, security, security + 8); // IMAGE_DIRECTORY_ENTRY_SECURITY
  return { payload, certificateBytes: size };
}

export function compareBundlePayloads(portable, installed) {
  const source = normalizedPePayload(portable), target = normalizedPePayload(installed);
  assert.equal(source.payload.length, target.payload.length, '去除证书后安装与便携 EXE 长度不同');
  const offsets = [];
  for (let i = 0; i < source.payload.length; i++) {
    if (source.payload[i] !== target.payload[i]) { offsets.push(i); assert.ok(offsets.length <= 3, 'EXE 存在预期 bundle marker 之外的代码差异'); }
  }
  assert.equal(offsets.length, 3, 'EXE 差异不是三字节 bundle marker');
  assert.deepEqual(offsets, [offsets[0], offsets[0] + 1, offsets[0] + 2], 'EXE 差异不连续');
  const prefix = '__TAURI_BUNDLE_TYPE_VAR_';
  assert.ok(offsets[0] >= prefix.length);
  assert.equal(source.payload.subarray(offsets[0] - prefix.length, offsets[0] + 3).toString(), prefix + 'UNK');
  assert.equal(target.payload.subarray(offsets[0] - prefix.length, offsets[0] + 3).toString(), prefix + 'NSS');
  return { differingOffsets: offsets, sourceMarker: 'UNK', installerMarker: 'NSS', sourceCertificateBytes: source.certificateBytes, installerCertificateBytes: target.certificateBytes };
}
