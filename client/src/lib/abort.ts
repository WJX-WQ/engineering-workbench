/** Keep stale IPC replies from reaching consumers even though native commands cannot be interrupted. */
export function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('请求已取消。', 'AbortError');
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function withAbortSignal<T>(operation: () => Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  if (!signal) return operation();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    const finish = (callback: () => void) => {
      signal.removeEventListener('abort', onAbort);
      if (!signal.aborted) callback();
    };
    try {
      operation().then(
        (value) => finish(() => resolve(value)),
        (error: unknown) => finish(() => reject(error)),
      );
    } catch (error) {
      finish(() => reject(error));
    }
  });
}
