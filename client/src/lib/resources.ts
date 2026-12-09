import { abortReason, withAbortSignal } from './abort';

type LoadResource = (path: string, signal: AbortSignal) => Promise<unknown>;
type Invalidation = string | ((path: string) => boolean);
type ResourceListener = () => void;
interface Entry {
  controller: AbortController;
  promise: Promise<unknown>;
  readers: number;
  settled: boolean;
  expiresAt: number;
}

/** Small, provider-scoped cache. All mutations and explicit refreshes invalidate it. */
export function createResourceLoader(load: LoadResource, { maxEntries = 64, ttlMs = 30_000, now = Date.now } = {}) {
  const entries = new Map<string, Entry>();
  const listeners = new Map<string, Set<ResourceListener>>();
  function notify(path: string): void {
    listeners.get(path)?.forEach((listener) => listener());
  }
  function matches(path: string, invalidation: Invalidation | undefined): boolean {
    return invalidation === undefined || (typeof invalidation === 'string' ? invalidation === path : invalidation(path));
  }
  function invalidate(path?: Invalidation, notifyListeners = true) {
    const paths = new Set([...entries.keys(), ...listeners.keys()]);
    for (const key of paths) {
      if (!matches(key, path)) continue;
      const entry = entries.get(key);
      if (entry) {
        entries.delete(key);
        if (!entry.settled && !entry.readers) entry.controller.abort();
      }
      if (notifyListeners) notify(key);
    }
  }
  function trim() {
    for (const [key, entry] of entries) {
      if (entries.size <= maxEntries) break;
      if (entry.settled && !entry.readers) entries.delete(key);
    }
  }
  function get<T>(path: string, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(abortReason(signal));
    let entry = entries.get(path);
    if (entry?.settled && entry.expiresAt <= now()) {
      entries.delete(path);
      entry = undefined;
    }
    if (!entry) {
      const controller = new AbortController();
      const created: Entry = { controller, promise: Promise.resolve(), readers: 0, settled: false, expiresAt: 0 };
      created.promise = Promise.resolve().then(() => load(path, controller.signal)).then((data) => {
        created.settled = true;
        created.expiresAt = now() + ttlMs;
        trim();
        return data;
      }, (error: unknown) => {
        created.settled = true;
        if (entries.get(path) === created) entries.delete(path);
        throw error;
      });
      entries.set(path, created);
      entry = created;
      trim();
    }
    const current = entry;
    current.readers += 1;
    return withAbortSignal(() => current.promise as Promise<T>, signal).finally(() => {
      current.readers -= 1;
      // React StrictMode re-subscribes in the same turn; do not start the query twice.
      queueMicrotask(() => {
        if (!current.readers && !current.settled) {
          if (entries.get(path) === current) entries.delete(path);
          current.controller.abort();
        }
        trim();
      });
    });
  }
  return {
    get,
    invalidate: (path?: Invalidation) => invalidate(path),
    invalidateWhere: (predicate: (path: string) => boolean) => invalidate(predicate),
    invalidateSilently: () => invalidate(undefined, false),
    subscribe: (path: string, listener: ResourceListener) => {
      const group = listeners.get(path) ?? new Set<ResourceListener>();
      group.add(listener);
      listeners.set(path, group);
      return () => {
        group.delete(listener);
        if (!group.size && listeners.get(path) === group) listeners.delete(path);
      };
    },
  };
}
