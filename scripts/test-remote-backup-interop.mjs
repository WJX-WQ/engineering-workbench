#!/usr/bin/env node
/** Read-only reverse interoperability check: Node must decrypt Rust's saved DPAPI envelope. */
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { DpapiRemoteBackupVault } from '../server/src/remote-backup-vault.ts';
import { normalizeRemoteSettings } from '../server/src/remote-backup-providers.ts';

const [metadataPath, evidencePath] = process.argv.slice(2);
assert(metadataPath && evidencePath, 'Usage: node --import tsx scripts/test-remote-backup-interop.mjs <preview.json> <native-evidence.json>');
const metadata = JSON.parse(await readFile(metadataPath, 'utf8'));
const native = JSON.parse(await readFile(evidencePath, 'utf8'));
assert.equal(native.ok, true);
const directory = resolve(native.root);
const childPath = relative(resolve(metadata.root), directory);
assert(childPath.startsWith('native-') && !childPath.includes('..') && !childPath.includes('/') && !childPath.includes('\\'));
const envelope = JSON.parse(await readFile(join(directory, 'data', 'remote-backup-settings.json'), 'utf8'));
assert.equal(envelope.format, 'engineering-workbench-remote-config');
assert.equal(envelope.version, 1);
const plaintext = await new DpapiRemoteBackupVault().unprotect(envelope.protected);
const settings = normalizeRemoteSettings(JSON.parse(plaintext));
assert.equal(settings.provider, 's3');
assert.equal(settings.webdav.password, metadata.settings.webdav.password);
assert.equal(settings.s3.secretAccessKey, metadata.settings.s3.secretAccessKey);
const evidence = { ok: true, check: 'Node decrypted Rust-saved DPAPI config; both provider credentials and wire schema compatible', checkedAt: new Date().toISOString(), directory };
await writeFile(join(dirname(evidencePath), 'interop-evidence.json'), JSON.stringify(evidence, null, 2));
console.log(JSON.stringify(evidence, null, 2));
