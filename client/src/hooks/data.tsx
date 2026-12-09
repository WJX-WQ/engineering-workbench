import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, errorMessage, subscribeApiMutations, type ApiMutation } from '../api';
import { isAbortError } from '../lib/abort';
import { createResourceLoader } from '../lib/resources';

type ResourceLoader = ReturnType<typeof createResourceLoader>;
const newLoader = () => createResourceLoader((path, signal) => api.get(path, signal));
interface DataContextValue { revision: number; refresh: () => void; notify: (message: string) => void; resources: ResourceLoader }
const DataContext = createContext<DataContextValue>({ revision: 0, refresh: () => {}, notify: () => {}, resources: newLoader() });

const dependencies: Record<string, readonly string[]> = {
  projects: ['projects', 'contracts', 'transactions', 'dashboard', 'suppliers'],
  contracts: ['contracts', 'payments', 'transactions', 'dashboard', 'suppliers', 'projects'],
  payments: ['payments', 'contracts', 'transactions', 'dashboard', 'suppliers', 'projects'],
  transactions: ['transactions', 'transaction-trash', 'contracts', 'dashboard', 'suppliers', 'projects'],
  'transaction-trash': ['transaction-trash', 'transactions', 'contracts', 'dashboard', 'suppliers', 'projects'],
  suppliers: ['suppliers', 'contracts', 'transactions', 'dashboard', 'material-prices', 'projects'],
  'material-prices': ['material-prices'],
  memos: ['memos'],
  'automatic-backup': ['automatic-backup'],
  'remote-backup': ['remote-backup'],
};
function resourceRoot(path: string): string {
  return path.replace(/^\//, '').split(/[/?]/, 1)[0] ?? '';
}
function invalidateMutation(resources: ResourceLoader, mutation: ApiMutation): void {
  const root = resourceRoot(mutation.path);
  const roots = dependencies[root];
  if (!roots) {
    resources.invalidate();
    return;
  }
  resources.invalidateWhere((path) => roots.includes(resourceRoot(path)));
}

export function DataProvider({ children }: { children: ReactNode }) {
  const [revision, setRevision] = useState(0);
  const [notice, setNotice] = useState('');
  const [resources] = useState(newLoader);
  const refresh = useCallback(() => { resources.invalidateSilently(); setRevision((value) => value + 1); }, [resources]);
  const notify = useCallback((message: string) => setNotice(message), []);
  const context = useMemo(() => ({ revision, refresh, notify, resources }), [revision, refresh, notify, resources]);
  useEffect(() => subscribeApiMutations((mutation) => invalidateMutation(resources, mutation)), [resources]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 4500);
    return () => window.clearTimeout(timer);
  }, [notice]);
  return <DataContext.Provider value={context}>{children}<div className="toast-region" role="status" aria-live="polite">{notice && <div className="toast">{notice}<button type="button" aria-label="关闭提示" onClick={() => setNotice('')}>关闭</button></div>}</div></DataContext.Provider>;
}
export const useData = () => useContext(DataContext);

export interface Resource<T> { data: T | undefined; loading: boolean; error: Error | undefined; reload: () => void }
interface ResourceState<T> { path: string | null; data?: T; error?: Error; loading: boolean }
export function useResource<T>(path: string | null): Resource<T> {
  const { revision, resources } = useData();
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<ResourceState<T>>({ path: null, loading: true });
  useEffect(() => {
    if (!path) return;
    const unsubscribe = resources.subscribe(path, () => setAttempt((value) => value + 1));
    return unsubscribe;
  }, [path, resources]);
  const key = `${path ?? ''}|${revision}|${attempt}`;
  useEffect(() => {
    if (!path) {
      setState({ path: null, loading: false });
      return;
    }
    const controller = new AbortController();
    setState((previous) => ({ path, data: previous.path === path ? previous.data : undefined, loading: true }));
    resources.get<T>(path, controller.signal).then((data) => {
      if (!controller.signal.aborted) setState({ path, data, loading: false });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted && !isAbortError(error)) setState({ path, error: error instanceof Error ? error : new Error(errorMessage(error)), loading: false });
    });
    return () => controller.abort();
    // key intentionally includes refresh/attempt, while path controls same-resource retention.
  }, [path, key, resources]);
  const reload = useCallback(() => {
    if (path) resources.invalidate(path);
  }, [path, resources]);
  const samePath = !!path && state.path === path;
  return {
    data: samePath ? state.data : undefined,
    error: samePath ? state.error : undefined,
    loading: !!path && (!samePath || state.loading),
    reload,
  };
}

export function useSave() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const active = useRef(false);
  const { notify } = useData();
  async function save(operation: () => Promise<unknown>, onSuccess: () => void, message = '已保存') {
    if (active.current) return;
    active.current = true;
    setPending(true);
    setError('');
    try {
      await operation();
      notify(message);
      onSuccess();
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setPending(false); active.current = false; }
  }
  return { pending, error, setError, save };
}

export function useDebounced<T>(value: T, delay = 250): T {
  const [result, setResult] = useState(value);
  useEffect(() => { const timer = window.setTimeout(() => setResult(value), delay); return () => window.clearTimeout(timer); }, [value, delay]);
  return result;
}
