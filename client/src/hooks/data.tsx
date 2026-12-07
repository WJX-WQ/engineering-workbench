import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, errorMessage } from '../api';
import { isAbortError } from '../lib/abort';
import { createResourceLoader } from '../lib/resources';

type ResourceLoader = ReturnType<typeof createResourceLoader>;
const newLoader = () => createResourceLoader((path, signal) => api.get(path, signal));
interface DataContextValue { revision: number; refresh: () => void; notify: (message: string) => void; resources: ResourceLoader }
const DataContext = createContext<DataContextValue>({ revision: 0, refresh: () => {}, notify: () => {}, resources: newLoader() });

export function DataProvider({ children }: { children: ReactNode }) {
  const [revision, setRevision] = useState(0);
  const [notice, setNotice] = useState('');
  const [resources] = useState(newLoader);
  const refresh = useCallback(() => { resources.invalidate(); setRevision((value) => value + 1); }, [resources]);
  const notify = useCallback((message: string) => setNotice(message), []);
  const context = useMemo(() => ({ revision, refresh, notify, resources }), [revision, refresh, notify, resources]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 4500);
    return () => window.clearTimeout(timer);
  }, [notice]);
  return <DataContext.Provider value={context}>{children}<div className="toast-region" role="status" aria-live="polite">{notice && <div className="toast">{notice}<button type="button" aria-label="关闭提示" onClick={() => setNotice('')}>关闭</button></div>}</div></DataContext.Provider>;
}
export const useData = () => useContext(DataContext);

export interface Resource<T> { data: T | undefined; loading: boolean; error: Error | undefined; reload: () => void }
export function useResource<T>(path: string | null): Resource<T> {
  const { revision, resources } = useData();
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify([path, revision, attempt]);
  const [state, setState] = useState<{ key: string; data?: T; error?: Error; loading: boolean }>({ key: '', loading: true });
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    setState({ key, loading: true });
    resources.get<T>(path, controller.signal).then((data) => {
      if (!controller.signal.aborted) setState({ key, data, loading: false });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted && !isAbortError(error)) setState({ key, error: error instanceof Error ? error : new Error(errorMessage(error)), loading: false });
    });
    return () => controller.abort();
  }, [path, key, resources]);
  const reload = useCallback(() => {
    if (path) resources.invalidate(path);
    setAttempt((value) => value + 1);
  }, [path, resources]);
  return {
    data: path && state.key === key ? state.data : undefined,
    error: path && state.key === key ? state.error : undefined,
    loading: !!path && (state.key !== key || state.loading),
    reload,
  };
}

export function useSave() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const active = useRef(false);
  const { refresh, notify } = useData();
  async function save(operation: () => Promise<unknown>, onSuccess: () => void, message = '已保存') {
    if (active.current) return;
    active.current = true;
    setPending(true);
    setError('');
    try {
      await operation();
      refresh();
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
