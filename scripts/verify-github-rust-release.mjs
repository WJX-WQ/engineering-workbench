import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GITHUB_REPOSITORY, releaseNames } from './rust-release.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const TAURI_CONFIG = JSON.parse(readFileSync(join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8'));

export function expectedGithubAssets(version) {
  const names = releaseNames(version);
  return [
    names.githubInstaller,
    names.githubSignature,
    names.githubPortable,
    'latest.json',
    `${names.githubInstaller}.sha256`,
    `${names.githubPortable}.sha256`,
    'release-manifest.json',
  ].sort();
}

function readRegularFile(path, message) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    const metadata = lstatSync(path, { bigint: true });
    assert.ok(metadata.isFile() && !metadata.isSymbolicLink(), message);
    assert.ok(opened.isFile() && opened.dev === metadata.dev && opened.ino === metadata.ino, message);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function fileRecord(path) {
  const bytes = readRegularFile(path, `发布资产必须是普通文件：${basename(path)}`);
  return {
    name: basename(path),
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

function localAssets(releaseDirectory, version) {
  const inputStat = lstatSync(releaseDirectory);
  assert.ok(inputStat.isDirectory() && !inputStat.isSymbolicLink(), '--release 必须是普通发布目录');
  const root = realpathSync(releaseDirectory);
  const rootStat = lstatSync(root);
  assert.ok(rootStat.isDirectory() && !rootStat.isSymbolicLink(), '--release 解析后必须是普通目录');
  const manifestPath = join(root, 'release-manifest.json');
  const manifestBytes = readRegularFile(manifestPath, '本地发布清单必须是普通文件');
  const manifest = JSON.parse(manifestBytes.toString('utf8').replace(/^\uFEFF/, ''));
  assert.equal(manifest.format, 'engineering-workbench-rust-release', '本地发布清单格式错误');
  assert.equal(manifest.version, version, '本地发布清单版本不匹配');
  assert.equal(manifest.github?.repository, GITHUB_REPOSITORY, '本地发布清单仓库不匹配');
  assert.equal(manifest.github?.tag, `v${version}`, '本地发布清单 tag 不匹配');
  assert.equal(manifest.github?.uploadDirectory, 'github', '本地发布清单上传目录错误');

  const uploadDirectory = join(root, 'github');
  const uploadStat = lstatSync(uploadDirectory);
  assert.ok(uploadStat.isDirectory() && !uploadStat.isSymbolicLink(), 'GitHub 资产目录必须是普通目录');
  const actualNames = readdirSync(uploadDirectory).sort();
  const expectedNames = expectedGithubAssets(version);
  assert.deepEqual(actualNames, expectedNames, '本地 GitHub 资产必须恰好包含七项预期文件');
  return expectedNames.map(name => fileRecord(join(uploadDirectory, name)));
}

async function requestJson(fetchImpl, url, token) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'engineering-workbench-rust-release-verifier',
      },
    });
  } catch {
    throw new Error('GitHub API 请求失败（网络、TLS 或重定向错误）');
  }
  if (!response.ok) throw new Error(`GitHub API 请求失败：HTTP ${response.status}`);
  try {
    return { body: await response.json(), response };
  } catch {
    throw new Error('GitHub API 返回了无效 JSON');
  }
}

function nextPage(linkHeader) {
  if (!linkHeader) return undefined;
  for (const part of linkHeader.split(',')) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="next"/i);
    if (match) return match[1];
  }
  return undefined;
}

async function findRemoteReleaseByTag({ fetchImpl, token, apiBaseUrl, repository, tag }) {
  const [owner, repo] = repository.split('/');
  const baseOrigin = new URL(apiBaseUrl).origin;
  let url = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases?per_page=100`;
  const matches = [];
  let complete = false;
  for (let page = 0; url && page < 20; page += 1) {
    const { body, response } = await requestJson(fetchImpl, url, token);
    assert.ok(Array.isArray(body), 'GitHub releases 响应格式错误');
    matches.push(...body.filter(release => release?.tag_name === tag));
    assert.ok(matches.length <= 1, `GitHub 中存在多个同 tag Release：${tag}`);
    const next = nextPage(response.headers?.get?.('link'));
    if (!next) {
      complete = true;
      break;
    }
    assert.equal(new URL(next).origin, baseOrigin, 'GitHub API 分页链接跨越预期 origin');
    url = next;
  }
  assert.ok(complete, 'GitHub releases 分页超过安全上限');
  assert.equal(matches.length, 1, `未在授权可见的 releases 列表中找到 ${tag}；草稿查询需要对仓库具有 push/Contents 写入权限`);
  return matches[0];
}

async function allRemoteAssets({ fetchImpl, token, apiBaseUrl, repository, releaseId }) {
  const [owner, repo] = repository.split('/');
  let url = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/${releaseId}/assets?per_page=100`;
  const baseOrigin = new URL(apiBaseUrl).origin;
  const assets = [];
  for (let page = 0; url && page < 20; page += 1) {
    const { body, response } = await requestJson(fetchImpl, url, token);
    assert.ok(Array.isArray(body), 'GitHub release assets 响应格式错误');
    assets.push(...body);
    const next = nextPage(response.headers?.get?.('link'));
    if (!next) return assets;
    assert.equal(new URL(next).origin, baseOrigin, 'GitHub API 分页链接跨越预期 origin');
    url = next;
  }
  assert.fail('GitHub release assets 分页超过安全上限');
}

/** Verify all uploaded assets against the local release bytes while the release is still a draft. */
export async function verifyGithubRelease({
  releaseDirectory,
  tag,
  token,
  repository = GITHUB_REPOSITORY,
  apiBaseUrl = 'https://api.github.com',
  fetchImpl = globalThis.fetch,
} = {}) {
  assert.ok(typeof releaseDirectory === 'string' && releaseDirectory.length > 0, '必须指定 --release 发布目录');
  assert.ok(typeof tag === 'string' && tag === `v${TAURI_CONFIG.version}` && /^v2\./.test(tag), '发布 tag 必须与当前 Tauri 版本完全一致');
  assert.ok(typeof token === 'string' && token.trim(), '必须提供 GitHub token');
  assert.match(repository, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'GitHub 仓库格式无效');
  assert.equal(typeof fetchImpl, 'function', 'fetch 实现无效');
  const apiBase = apiBaseUrl.replace(/\/+$/, '');
  assert.equal(new URL(apiBase).protocol, 'https:', 'GitHub API 必须使用 HTTPS');

  const local = localAssets(releaseDirectory, TAURI_CONFIG.version);
  const release = await findRemoteReleaseByTag({ fetchImpl, token, apiBaseUrl: apiBase, repository, tag });
  assert.ok(Number.isSafeInteger(release?.id) && release.id > 0, 'GitHub Release ID 无效');
  assert.equal(release.tag_name, tag, 'GitHub Release tag 不匹配');
  assert.equal(release.draft, true, 'GitHub Release 必须仍处于 draft 状态');
  assert.equal(release.prerelease, true, 'GitHub Release 必须标记为 prerelease');

  const remote = await allRemoteAssets({ fetchImpl, token, apiBaseUrl: apiBase, repository, releaseId: release.id });
  assert.equal(remote.length, local.length, 'GitHub Release 资产必须恰好有七项');
  const remoteByName = new Map();
  for (const asset of remote) {
    assert.ok(asset && typeof asset.name === 'string' && asset.name.length > 0, 'GitHub Release 资产名称无效');
    assert.ok(!remoteByName.has(asset.name), `GitHub Release 中有重复资产：${asset.name}`);
    remoteByName.set(asset.name, asset);
  }

  const verified = local.map(expected => {
    const asset = remoteByName.get(expected.name);
    assert.ok(asset, `GitHub Release 缺少资产：${expected.name}`);
    assert.equal(asset.state, 'uploaded', `${expected.name} 尚未完成上传`);
    assert.equal(asset.size, expected.size, `${expected.name} 上传大小与本地不一致`);
    assert.match(asset.digest ?? '', /^sha256:[a-fA-F0-9]{64}$/, `${expected.name} 缺少有效的 GitHub SHA-256 digest；拒绝放行`);
    assert.equal(asset.digest.slice('sha256:'.length).toLowerCase(), expected.sha256, `${expected.name} GitHub digest 与本地文件不一致`);
    return { name: expected.name, size: expected.size, sha256: expected.sha256 };
  });
  return { tag, repository, releaseId: release.id, draft: true, prerelease: true, assets: verified };
}

function parseArgs(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    assert.ok(['--release', '--tag', '--repo'].includes(key), `未知参数：${key}`);
    assert.ok(index + 1 < args.length && !args[index + 1].startsWith('--'), `${key} 缺少值`);
    const value = args[++index];
    assert.ok(options[key] === undefined, `${key} 只能指定一次`);
    options[key] = value;
  }
  assert.ok(options['--release'] && resolve(options['--release']) === options['--release'], '--release 必须是绝对路径');
  assert.ok(options['--tag'], '必须指定 --tag');
  return { releaseDirectory: options['--release'], tag: options['--tag'], repository: options['--repo'] ?? GITHUB_REPOSITORY };
}

async function main() {
  try {
    const options = parseArgs(process.argv.slice(2));
    const result = await verifyGithubRelease({ ...options, token: process.env.GITHUB_TOKEN });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'GitHub Release 校验失败');
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
