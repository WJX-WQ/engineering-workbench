import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterEach } from 'node:test';
import { GITHUB_REPOSITORY } from './rust-release.mjs';
import { expectedGithubAssets, verifyGithubRelease } from './verify-github-rust-release.mjs';

const VERSION = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8')).version;
const TAG = `v${VERSION}`;
const directories = [];

afterEach(() => {
  for (const path of directories.splice(0)) {
    const absolute = resolve(path);
    assert.equal(resolve(absolute, '..'), resolve(tmpdir()), '只清理本测试创建的临时目录');
    rmSync(absolute, { recursive: true, force: true });
  }
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'verify-github-rust-'));
  directories.push(root);
  const github = join(root, 'github');
  mkdirSync(github);
  const manifest = {
    format: 'engineering-workbench-rust-release', version: VERSION,
    github: { repository: GITHUB_REPOSITORY, tag: TAG, uploadDirectory: 'github' },
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(root, 'release-manifest.json'), manifestBytes);
  for (const name of expectedGithubAssets(VERSION)) {
    writeFileSync(join(github, name), name === 'release-manifest.json' ? manifestBytes : Buffer.from(`test asset ${name}\n`));
  }
  return { root, github };
}

function assetJson(path, override = {}) {
  const bytes = readFileSync(path);
  return {
    name: basename(path),
    size: bytes.length,
    digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
    state: 'uploaded',
    ...override,
  };
}

function fetchMock(assets, { draft = true, prerelease = true, tag = TAG, pages = [], releasePages } = {}) {
  const calls = [];
  const releases = releasePages ?? [[{ id: 42, tag_name: tag, draft, prerelease }]];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    if (String(url).includes('/releases/tags/')) {
      return { ok: false, status: 404, json: async () => ({ message: 'Not Found' }) };
    }
    if (String(url).includes('/releases?')) {
      const requestUrl = new URL(String(url));
      const page = Number(requestUrl.searchParams.get('page') ?? '1');
      const requested = releases[page - 1] ?? [];
      const next = page < releases.length
        ? `https://api.github.test/repos/${GITHUB_REPOSITORY}/releases?per_page=100&page=${page + 1}`
        : undefined;
      return {
        ok: true, status: 200,
        json: async () => requested,
        headers: { get: name => name.toLowerCase() === 'link' && next ? `<${next}>; rel="next"` : null },
      };
    }
    const page = new URL(String(url)).searchParams.get('page');
    const requested = page ? pages[Number(page) - 2] : assets;
    const next = page ? undefined : pages.length ? `https://api.github.test/repos/${GITHUB_REPOSITORY}/releases/42/assets?per_page=100&page=2` : undefined;
    return {
      ok: true, status: 200,
      json: async () => requested,
      headers: { get: name => name.toLowerCase() === 'link' && next ? `<${next}>; rel="next"` : null },
    };
  };
  return { fetchImpl, calls };
}

function remoteAssets(github) {
  return expectedGithubAssets(VERSION).map(name => assetJson(join(github, name)));
}

const baseArgs = fixture => ({ releaseDirectory: fixture.root, tag: TAG, repository: GITHUB_REPOSITORY, token: 'test-token', apiBaseUrl: 'https://api.github.test', fetchImpl: undefined });

test('accepts exactly seven uploaded assets when GitHub digests match local bytes', async () => {
  const local = fixture();
  const { fetchImpl, calls } = fetchMock(remoteAssets(local.github));
  const result = await verifyGithubRelease({ ...baseArgs(local), fetchImpl });
  assert.equal(result.tag, TAG);
  assert.equal(result.releaseId, 42);
  assert.equal(result.draft, true);
  assert.equal(result.prerelease, true);
  assert.equal(result.assets.length, 7);
  assert.ok(calls.some(call => call.url.endsWith('/releases?per_page=100')));
  assert.ok(calls.every(call => !call.url.includes('/releases/tags/')));
  assert.ok(calls.every(call => call.options.headers.Authorization === 'Bearer test-token'));
});

test('retrieves draft Release by tag from a paginated releases list', async () => {
  const local = fixture();
  const other = { id: 41, tag_name: 'v2.0.0-beta.10', draft: false, prerelease: true };
  const draft = { id: 42, tag_name: TAG, draft: true, prerelease: true };
  const { fetchImpl } = fetchMock(remoteAssets(local.github), { releasePages: [[other], [draft]] });
  const result = await verifyGithubRelease({ ...baseArgs(local), fetchImpl });
  assert.equal(result.releaseId, 42);
  assert.equal(result.draft, true);
});

test('fails closed when the authenticated releases listing does not expose the draft', async () => {
  const local = fixture();
  const { fetchImpl } = fetchMock(remoteAssets(local.github), { releasePages: [[]] });
  await assert.rejects(
    verifyGithubRelease({ ...baseArgs(local), fetchImpl }),
    /草稿查询需要对仓库具有 push\/Contents 写入权限/,
  );
});

test('retrieves all assets from paginated GitHub API responses', async () => {
  const local = fixture();
  const assets = remoteAssets(local.github);
  const { fetchImpl } = fetchMock(assets.slice(0, 6), { pages: [assets.slice(6)] });
  const result = await verifyGithubRelease({ ...baseArgs(local), fetchImpl });
  assert.equal(result.assets.length, 7);
});

test('rejects a remote digest mismatch', async () => {
  const local = fixture();
  const assets = remoteAssets(local.github);
  assets[0] = { ...assets[0], digest: `sha256:${'0'.repeat(64)}` };
  const { fetchImpl } = fetchMock(assets);
  await assert.rejects(verifyGithubRelease({ ...baseArgs(local), fetchImpl }), /digest 与本地文件不一致/);
});

test('fails closed when GitHub does not return a SHA-256 digest', async () => {
  const local = fixture();
  const assets = remoteAssets(local.github);
  assets[0] = { ...assets[0], digest: null };
  const { fetchImpl } = fetchMock(assets);
  await assert.rejects(verifyGithubRelease({ ...baseArgs(local), fetchImpl }), /拒绝放行/);
});

test('rejects missing, extra, duplicate, or incomplete remote assets', async () => {
  const local = fixture();
  let remote = remoteAssets(local.github);
  const { fetchImpl: missing } = fetchMock(remote.slice(1));
  await assert.rejects(verifyGithubRelease({ ...baseArgs(local), fetchImpl: missing }), /必须恰好有七项/);
  remote = [...remote.slice(0, 6), remote[0]];
  const { fetchImpl: duplicate } = fetchMock(remote);
  await assert.rejects(verifyGithubRelease({ ...baseArgs(local), fetchImpl: duplicate }), /重复资产/);
  remote = remoteAssets(local.github).map((asset, index) => index === 0 ? { ...asset, state: 'starter' } : asset);
  const { fetchImpl: incomplete } = fetchMock(remote);
  await assert.rejects(verifyGithubRelease({ ...baseArgs(local), fetchImpl: incomplete }), /尚未完成上传/);
});

test('rejects releases that are not the expected draft prerelease', async () => {
  const local = fixture();
  const assets = remoteAssets(local.github);
  for (const options of [{ draft: false }, { prerelease: false }, { tag: 'v2.0.0-beta.10' }]) {
    const { fetchImpl } = fetchMock(assets, options);
    await assert.rejects(verifyGithubRelease({ ...baseArgs(local), fetchImpl }));
  }
});

test('rejects an extra local asset before querying GitHub', async () => {
  const local = fixture();
  writeFileSync(join(local.github, 'unexpected.txt'), 'not a release asset');
  let called = false;
  const fetchImpl = async () => { called = true; throw new Error('must not be called'); };
  await assert.rejects(verifyGithubRelease({ ...baseArgs(local), fetchImpl }), /恰好包含七项/);
  assert.equal(called, false);
});

test('rejects a manifest or asset replaced after its file handle is opened', async () => {
  for (const targetKind of ['manifest', 'asset']) {
    const local = fixture();
    const target = targetKind === 'manifest'
      ? join(local.root, 'release-manifest.json')
      : join(local.github, expectedGithubAssets(VERSION)[0]);
    const originalLstat = fs.lstatSync;
    let swapped = false;
    let called = false;
    fs.lstatSync = function (path, ...args) {
      if (String(path) === target && !swapped) {
        swapped = true;
        // Keep the opened original alive while replacing its directory entry.
        renameSync(target, `${target}.original`);
        writeFileSync(target, 'replacement that must not be trusted');
      }
      return originalLstat(path, ...args);
    };
    syncBuiltinESMExports();
    try {
      const fetchImpl = async () => { called = true; throw new Error('must not be called'); };
      await assert.rejects(verifyGithubRelease({ ...baseArgs(local), fetchImpl }), /必须是普通文件/);
      assert.equal(swapped, true);
      assert.equal(called, false);
    } finally {
      fs.lstatSync = originalLstat;
      syncBuiltinESMExports();
    }
  }
});

test('rejects distinct 64-bit file IDs that would compare equal as Numbers', async () => {
  const local = fixture();
  const target = join(local.root, 'release-manifest.json');
  const originalLstat = fs.lstatSync;
  const originalFstat = fs.fstatSync;
  const openedId = 9007199254740992n;
  const replacedId = openedId + 1n;
  assert.equal(Number(openedId), Number(replacedId));
  let called = false;
  fs.fstatSync = function (fd, options) {
    assert.equal(options?.bigint, true, '句柄文件身份必须保留 64 位精度');
    const metadata = originalFstat(fd, options);
    metadata.ino = openedId;
    return metadata;
  };
  fs.lstatSync = function (path, options) {
    const metadata = originalLstat(path, options);
    if (String(path) === target) {
      assert.equal(options?.bigint, true, '路径文件身份必须保留 64 位精度');
      metadata.ino = replacedId;
    }
    return metadata;
  };
  syncBuiltinESMExports();
  try {
    const fetchImpl = async () => { called = true; throw new Error('must not be called'); };
    await assert.rejects(verifyGithubRelease({ ...baseArgs(local), fetchImpl }), /必须是普通文件/);
    assert.equal(called, false);
  } finally {
    fs.lstatSync = originalLstat;
    fs.fstatSync = originalFstat;
    syncBuiltinESMExports();
  }
});

test('rejects a tag that differs from the checked-out Tauri version', async () => {
  const local = fixture();
  const { fetchImpl } = fetchMock(remoteAssets(local.github));
  await assert.rejects(verifyGithubRelease({ ...baseArgs(local), tag: 'v2.0.0-beta.10', fetchImpl }), /tag 必须与当前 Tauri 版本/);
});
