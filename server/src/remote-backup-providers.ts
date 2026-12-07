import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { IncomingHttpHeaders } from 'node:http';
import { ApiError } from './validation.js';
import type { RemoteBackupProfile, RemoteBackupProvider, RemoteBackupSettings } from './remote-backup-types.js';

export const DEFAULT_REMOTE_BACKUP_SETTINGS: RemoteBackupSettings = {
  provider: 'webdav',
  webdav: { endpoint: '', prefix: 'engineering-workbench', username: '', password: '', hasPassword: false },
  s3: { endpoint: '', prefix: 'engineering-workbench', bucket: '', region: 'us-east-1', accessKeyId: '', secretAccessKey: '', hasSecretAccessKey: false, forcePathStyle: true },
};
const CONTROL = /[\u0000-\u001f\u007f]/;
const emptyHash = createHash('sha256').update('').digest('hex');

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError(400, '远程备份设置格式无效');
  return value as Record<string, unknown>;
}
function text(value: unknown, fallback = '', maximum = 2048, trim = true): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.length > maximum || CONTROL.test(value)) throw new ApiError(400, '远程备份设置含有无效字段');
  return trim ? value.trim() : value;
}
export function encodeRemoteSegment(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}
function decodedSegment(value: string): string {
  let decoded: string;
  try { decoded = decodeURIComponent(value); } catch { throw new ApiError(400, '远程备份路径编码无效'); }
  // Reject both direct traversal and encoded separators that a proxy could decode a second time.
  if (!decoded || decoded === '.' || decoded === '..' || /[\\/]/.test(decoded) || CONTROL.test(decoded) || /%(?:2e|2f|5c|00)/i.test(decoded)) {
    throw new ApiError(400, '远程备份路径不能含有路径穿越或分隔符编码');
  }
  return decoded;
}
export function normalizeEndpoint(value: string): string {
  if (!/^https?:\/\//i.test(value) || /[\\?#]/.test(value) || CONTROL.test(value)) throw new ApiError(400, '远程地址必须是没有查询、片段和用户信息的 HTTPS URL');
  let url: URL;
  try { url = new URL(value); } catch { throw new ApiError(400, '远程备份地址无效'); }
  if (url.username || url.password || !url.hostname) throw new ApiError(400, '远程地址不能包含用户信息');
  const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new ApiError(400, '远程备份仅允许 HTTPS，HTTP 仅可用于本机回环测试');
  // Examine the original path before WHATWG URL normalization can erase dot segments.
  const rawPath = value.match(/^https?:\/\/[^/]+(\/.*)?$/i)?.[1] ?? '';
  const trimmed = rawPath.replace(/^\/+|\/+$/g, '');
  const segments = trimmed ? trimmed.split('/').map(decodedSegment) : [];
  return `${url.origin}${segments.length ? `/${segments.map(encodeRemoteSegment).join('/')}` : ''}`;
}
function normalizePrefix(value: unknown): string {
  const prefix = text(value, 'engineering-workbench', 1024);
  if (!prefix) return '';
  if (prefix.startsWith('/') || prefix.endsWith('/') || /[\\?#]/.test(prefix)) throw new ApiError(400, '远程备份前缀必须为相对目录');
  // Prefix is a user-facing decoded path. Percent escapes are refused to avoid ambiguous keys.
  const parts = prefix.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.includes('%') || CONTROL.test(part))) throw new ApiError(400, '远程备份前缀不能包含路径穿越或编码路径');
  return parts.join('/');
}
function sameIdentity(provider: RemoteBackupProvider, left: RemoteBackupProfile, right: RemoteBackupProfile): boolean {
  if (left.endpoint !== right.endpoint) return false;
  if (provider === 'webdav') return (left.username ?? '') === (right.username ?? '');
  return left.bucket === right.bucket && left.region === right.region && left.accessKeyId === right.accessKeyId && left.forcePathStyle === right.forcePathStyle;
}

/** Empty secrets only merge for the same canonical target and account; prefix is not an identity. */
export function normalizeRemoteSettings(input: unknown, previous = DEFAULT_REMOTE_BACKUP_SETTINGS, allowEmptyActive = false): RemoteBackupSettings {
  const body = record(input);
  if (body.provider !== 'webdav' && body.provider !== 's3') throw new ApiError(400, '请选择 WebDAV 或 S3 备份服务');
  const profiles = {} as Pick<RemoteBackupSettings, 'webdav' | 's3'>;
  for (const provider of ['webdav', 's3'] as const) {
    const source = body[provider] === undefined ? {} : record(body[provider]);
    const rawEndpoint = text(source.endpoint);
    const endpoint = rawEndpoint ? normalizeEndpoint(rawEndpoint) : '';
    const profile: RemoteBackupProfile = { endpoint, prefix: normalizePrefix(source.prefix) };
    if (provider === 'webdav') {
      profile.username = text(source.username, '', 1024);
      profile.password = text(source.password, '', 8192, false);
      if (profile.password === '' && sameIdentity(provider, profile, previous[provider])) profile.password = previous[provider].password ?? '';
      // Anonymous DAV has no credential to persist or send.
      if (!profile.username) profile.password = '';
      profile.hasPassword = Boolean(profile.password);
    } else {
      profile.bucket = text(source.bucket, '', 63);
      profile.region = text(source.region, 'us-east-1', 128) || 'us-east-1';
      profile.accessKeyId = text(source.accessKeyId, '', 1024);
      profile.secretAccessKey = text(source.secretAccessKey, '', 8192, false);
      if (source.forcePathStyle !== undefined && typeof source.forcePathStyle !== 'boolean') throw new ApiError(400, 'S3 路径风格选项无效');
      profile.forcePathStyle = source.forcePathStyle === undefined ? true : source.forcePathStyle;
      if (profile.secretAccessKey === '' && sameIdentity(provider, profile, previous[provider])) profile.secretAccessKey = previous[provider].secretAccessKey ?? '';
      profile.hasSecretAccessKey = Boolean(profile.secretAccessKey);
    }
    if (endpoint) {
      if (provider === 'webdav' && profile.username && !profile.password) throw new ApiError(400, '请填写当前 WebDAV 目标的密码');
      if (provider === 's3') {
        if (!profile.bucket || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(profile.bucket) || profile.bucket.includes('..')) throw new ApiError(400, 'S3 bucket 名称无效');
        if (!/^[a-zA-Z0-9-]+$/.test(profile.region ?? '')) throw new ApiError(400, 'S3 region 无效');
        if (!profile.accessKeyId || !profile.secretAccessKey) throw new ApiError(400, '请填写当前 S3 目标的访问密钥');
        if (endpoint.startsWith('http:') && profile.forcePathStyle === false) throw new ApiError(400, '本机 HTTP S3 测试必须使用路径风格，虚拟主机风格仅支持 HTTPS');
      }
    } else if (provider === body.provider && !allowEmptyActive) throw new ApiError(400, '请填写当前备份服务的 endpoint');
    // A blank unselected profile is valid, but cannot carry credentials to an unspecified target.
    if (!endpoint) {
      if (provider === 'webdav') { profile.password = ''; profile.hasPassword = false; }
      else { profile.secretAccessKey = ''; profile.hasSecretAccessKey = false; }
    }
    profiles[provider] = profile;
  }
  return { provider: body.provider, ...profiles };
}

export function publicRemoteSettings(settings: RemoteBackupSettings): RemoteBackupSettings {
  return {
    provider: settings.provider,
    webdav: { endpoint: settings.webdav.endpoint, prefix: settings.webdav.prefix, username: settings.webdav.username ?? '', password: '', hasPassword: Boolean(settings.webdav.password) },
    s3: { endpoint: settings.s3.endpoint, prefix: settings.s3.prefix, bucket: settings.s3.bucket ?? '', region: settings.s3.region ?? 'us-east-1', accessKeyId: settings.s3.accessKeyId ?? '', secretAccessKey: '', hasSecretAccessKey: Boolean(settings.s3.secretAccessKey), forcePathStyle: settings.s3.forcePathStyle !== false },
  };
}

export function remoteObjectUrl(provider: RemoteBackupProvider, profile: RemoteBackupProfile, name: string, prefix = profile.prefix): URL {
  const url = new URL(profile.endpoint);
  const segments = url.pathname.split('/').filter(Boolean).map(decodedSegment);
  if (provider === 's3') {
    if (profile.forcePathStyle === false) url.hostname = `${profile.bucket}.${url.hostname}`;
    else segments.push(profile.bucket!);
  }
  segments.push(...prefix.split('/').filter(Boolean));
  if (name) segments.push(name);
  url.pathname = `/${segments.map(encodeRemoteSegment).join('/')}`;
  return url;
}

/** AWS Signature V4, including the real encoded path, host port and complete payload digest. */
export function s3Authorization(method: string, url: URL, headers: Record<string, string>, payloadSha256: string, profile: RemoteBackupProfile, now = new Date()): Record<string, string> {
  const timestamp = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = timestamp.slice(0, 8);
  const signed: Record<string, string> = { ...headers, host: url.host, 'x-amz-content-sha256': payloadSha256, 'x-amz-date': timestamp };
  const names = Object.keys(signed).map(name => name.toLowerCase()).sort();
  const canonicalHeaders = names.map(name => `${name}:${signed[name].trim().replace(/\s+/g, ' ')}\n`).join('');
  const canonical = `${method}\n${url.pathname}\n\n${canonicalHeaders}\n${names.join(';')}\n${payloadSha256}`;
  const scope = `${day}/${profile.region}/s3/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${timestamp}\n${scope}\n${createHash('sha256').update(canonical).digest('hex')}`;
  const dateKey = createHmac('sha256', `AWS4${profile.secretAccessKey}`).update(day).digest();
  const regionKey = createHmac('sha256', dateKey).update(profile.region!).digest();
  const serviceKey = createHmac('sha256', regionKey).update('s3').digest();
  const signingKey = createHmac('sha256', serviceKey).update('aws4_request').digest();
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  return { ...signed, authorization: `AWS4-HMAC-SHA256 Credential=${profile.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` };
}

type Payload = Buffer | { path: string; bytes: number; sha256: string };
type Response = { status: number; headers: IncomingHttpHeaders; body: Buffer };

function remoteError(status: number): ApiError {
  if (status >= 300 && status < 400) return new ApiError(502, '远程服务返回重定向；为保护凭据，未跟随跳转');
  if (status === 401 || status === 403) return new ApiError(502, '远程备份认证失败或没有所需读写权限');
  if (status === 409 || status === 412) return new ApiError(409, '远程文件已存在或有并发写入，未覆盖远程数据');
  return new ApiError(502, '远程备份服务未完成请求，请检查目标目录和权限');
}

export class RemoteBackupTransport {
  constructor(private readonly provider: RemoteBackupProvider, private readonly profile: RemoteBackupProfile, private readonly timeoutMs = 20_000) {}

  private request(method: string, url: URL, payload?: Payload, conditional = false): Promise<Response> {
    const size = payload === undefined ? 0 : Buffer.isBuffer(payload) ? payload.length : payload.bytes;
    const digest = payload === undefined ? emptyHash : Buffer.isBuffer(payload) ? createHash('sha256').update(payload).digest('hex') : payload.sha256.toLowerCase();
    let headers: Record<string, string> = { host: url.host };
    if (payload !== undefined) headers = { ...headers, 'content-length': String(size), 'content-type': Buffer.isBuffer(payload) ? 'application/octet-stream' : 'application/zip' };
    if (conditional) headers['if-none-match'] = '*';
    if (this.provider === 's3') headers = s3Authorization(method, url, headers, digest, this.profile);
    else if (this.profile.username) headers.authorization = `Basic ${Buffer.from(`${this.profile.username}:${this.profile.password}`, 'utf8').toString('base64')}`;
    return new Promise((resolveResult, reject) => {
      let settled = false;
      let stream: ReturnType<typeof createReadStream> | undefined;
      const client = url.protocol === 'https:' ? https : http;
      const request = client.request(url, { method, headers }, response => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 64 * 1024) { response.destroy(); finish(new ApiError(502, '远程服务响应过大')); return; }
          chunks.push(chunk);
        });
        response.on('error', () => finish(new ApiError(502, '远程服务响应中断')));
        response.on('end', () => finish(undefined, { status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }));
      });
      const timer = setTimeout(() => { request.destroy(); finish(new ApiError(504, '远程备份请求超时，请检查网络或服务状态')); }, this.timeoutMs);
      function finish(error?: ApiError, value?: Response) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stream?.destroy();
        if (error) { request.destroy(); reject(error); } else resolveResult(value!);
      }
      request.on('error', () => finish(new ApiError(502, '无法连接远程备份服务，请检查地址、网络和服务状态')));
      if (payload === undefined) request.end();
      else if (Buffer.isBuffer(payload)) request.end(payload);
      else {
        stream = createReadStream(payload.path);
        stream.on('error', () => { request.destroy(); finish(new ApiError(500, '无法读取已验证的本地备份文件')); });
        stream.pipe(request);
      }
    });
  }

  private async ensureDavPrefix(): Promise<void> {
    if (this.provider !== 'webdav' || !this.profile.prefix) return;
    const parts = this.profile.prefix.split('/');
    for (let index = 1; index <= parts.length; index++) {
      const url = remoteObjectUrl('webdav', this.profile, '', parts.slice(0, index).join('/'));
      const result = await this.request('MKCOL', url);
      if (![200, 201, 204, 405].includes(result.status)) throw remoteError(result.status);
    }
  }
  private async absent(url: URL): Promise<void> {
    const response = await this.request('HEAD', url);
    if (response.status === 404) return;
    if (response.status >= 200 && response.status < 300) throw new ApiError(409, '远程同名文件已存在，未覆盖远程数据');
    throw remoteError(response.status);
  }
  private async verifyLength(url: URL, bytes: number): Promise<void> {
    const response = await this.request('HEAD', url);
    if (response.status < 200 || response.status >= 300) throw remoteError(response.status);
    const length = response.headers['content-length'];
    if (typeof length !== 'string' || !/^\d+$/.test(length) || Number(length) !== bytes) throw new ApiError(502, '远程文件长度校验失败，备份尚未确认成功');
  }

  async test(): Promise<void> {
    await this.ensureDavPrefix();
    const name = `.workbench-probe-${randomUUID()}.tmp`;
    const url = remoteObjectUrl(this.provider, this.profile, name);
    const payload = randomBytes(48);
    let owned = false;
    let failure: unknown;
    try {
      await this.absent(url);
      const put = await this.request('PUT', url, payload, true);
      if (put.status < 200 || put.status >= 300) throw remoteError(put.status);
      owned = true;
      await this.verifyLength(url, payload.length);
      const get = await this.request('GET', url);
      if (get.status < 200 || get.status >= 300) throw remoteError(get.status);
      if (!get.body.equals(payload)) throw new ApiError(502, '远程探针内容校验失败，无法确认可靠读写');
    } catch (error) { failure = error; }
    finally {
      if (owned) {
        try {
          const deleted = await this.request('DELETE', url);
          if (deleted.status < 200 || deleted.status >= 300) throw remoteError(deleted.status);
        } catch (error) { failure ??= error; }
      }
    }
    if (failure) throw failure;
  }

  async upload(path: string, bytes: number, sha256: string, name: string): Promise<string> {
    await this.ensureDavPrefix();
    const url = remoteObjectUrl(this.provider, this.profile, name);
    await this.absent(url);
    const response = await this.request('PUT', url, { path, bytes, sha256 }, true);
    if (response.status < 200 || response.status >= 300) throw remoteError(response.status);
    await this.verifyLength(url, bytes);
    // This identifier is deliberately free of endpoint URLs and credentials.
    return [this.provider === 's3' ? this.profile.bucket : '', this.profile.prefix, name].filter(Boolean).join('/');
  }
}
