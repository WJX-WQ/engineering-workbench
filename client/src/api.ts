import type { UploadResult } from '../../shared/types';
import { abortReason, isAbortError, withAbortSignal } from './lib/abort';
import { invokeNative, isTauriDesktop, uploadNativeAttachment } from './native';

export class ApiError extends Error {
  constructor(message: string, public status: number, public details?: unknown) {
    super(message);
    this.name = 'ApiError';
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError || error instanceof Error) return error.message;
  return '操作未完成，请稍后重试。';
}

function nativeApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error && typeof error === 'object' && 'error' in error) {
    const failure = error as { status?: unknown; error?: unknown; details?: unknown };
    return new ApiError(typeof failure.error === 'string' ? failure.error : '本地请求失败，请重试。', typeof failure.status === 'number' ? failure.status : 0, failure.details);
  }
  return new ApiError(error instanceof Error ? error.message : typeof error === 'string' ? error : '本地请求失败，请重试。', 0);
}

export async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  if (options.signal?.aborted) throw abortReason(options.signal);
  if (isTauriDesktop()) {
    try {
      if (options.body != null && typeof options.body !== 'string') throw new ApiError('本地请求内容格式不正确，请重试。', 400);
      const body = options.body == null ? null : JSON.parse(options.body as string);
      return await withAbortSignal(() => invokeNative<T>('api_request', { method: (options.method ?? 'GET').toUpperCase(), path, body }), options.signal);
    } catch (error) {
      if (options.signal?.aborted) throw abortReason(options.signal);
      if (isAbortError(error)) throw error;
      throw nativeApiError(error);
    }
  }
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      ...options,
      headers: {
        Accept: 'application/json',
        ...(options.body && !(options.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
        ...options.headers,
      },
    });
  } catch (error) {
    if (options.signal?.aborted) throw abortReason(options.signal);
    if (isAbortError(error)) throw error;
    throw new ApiError('无法连接服务，请检查服务是否启动后重试。', 0);
  }
  if (response.status === 204) return undefined as T;
  const contentType = response.headers.get('content-type') ?? '';
  let body: unknown;
  if (contentType.includes('application/json')) {
    try { body = await response.json(); } catch (error) {
      if (options.signal?.aborted) throw abortReason(options.signal);
      if (isAbortError(error)) throw error;
      throw new ApiError('服务返回的数据无法读取，请重试。', response.status);
    }
  }
  if (!response.ok) {
    const failure = body as { error?: unknown; details?: unknown } | undefined;
    throw new ApiError(typeof failure?.error === 'string' ? failure.error : `请求失败（${response.status}），请重试。`, response.status, failure?.details);
  }
  if (!contentType.includes('application/json')) throw new ApiError('服务响应格式不正确，请检查 API 服务。', response.status);
  if (options.signal?.aborted) throw abortReason(options.signal);
  return body as T;
}

export const api = {
  get: <T,>(path: string, signal?: AbortSignal) => request<T>(path, { signal }),
  post: <T,>(path: string, body: unknown) => request<T>(path, { method: 'POST', body: JSON.stringify(body) }),
  put: <T,>(path: string, body: unknown) => request<T>(path, { method: 'PUT', body: JSON.stringify(body) }),
  delete: async (path: string): Promise<void> => { await request<void>(path, { method: 'DELETE' }); },
  upload: async (file: File, kind: 'voucher' | 'contract', signal?: AbortSignal) => {
    if (isTauriDesktop()) {
      try { return await uploadNativeAttachment(file, kind, signal); }
      catch (error) {
        if (signal?.aborted) throw abortReason(signal);
        if (isAbortError(error)) throw error;
        throw nativeApiError(error);
      }
    }
    const body = new FormData();
    body.append('file', file);
    body.append('kind', kind);
    return request<UploadResult>('/uploads', { method: 'POST', body, signal });
  },
};

export function query(path: string, values: Record<string, string | number | null | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== null && value !== undefined && value !== '') params.set(key, String(value));
  }
  return params.size ? `${path}?${params.toString()}` : path;
}
