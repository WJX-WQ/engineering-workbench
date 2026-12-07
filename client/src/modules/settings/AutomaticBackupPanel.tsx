import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Clock3, LoaderCircle, RefreshCw, Save } from 'lucide-react';
import { api, errorMessage } from '../../api';
import { Badge, Button, EmptyState, ErrorState, Field, LoadingState, Panel } from '../../components/ui';
import { isTauriDesktop } from '../../native';
import type { AutomaticBackupSchedule, AutomaticBackupSettings, AutomaticBackupState } from '../../../../shared/automatic-backup';
import './automatic-backup.css';

const defaults = (): AutomaticBackupSettings => ({ enabled: false, schedule: 'daily', intervalHours: 6, retentionCount: 7 });
function sameSettings(a: AutomaticBackupSettings, b: AutomaticBackupSettings): boolean {
  return a.enabled === b.enabled && a.schedule === b.schedule && a.intervalHours === b.intervalHours && a.retentionCount === b.retentionCount;
}
function dateLabel(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false });
}

export function AutomaticBackupPanel() {
  const desktop = isTauriDesktop();
  const [state, setState] = useState<AutomaticBackupState>();
  const [settings, setSettings] = useState<AutomaticBackupSettings>(defaults);
  const [loading, setLoading] = useState(desktop);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [action, setAction] = useState<'save' | 'refresh' | ''>('');
  const operation = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    if (!desktop) return () => { mounted.current = false; };
    const abort = new AbortController();
    api.get<AutomaticBackupState>('/automatic-backup', abort.signal).then((result) => {
      if (!abort.signal.aborted) { setState(result); setSettings(result.settings); }
    }).catch((failure: unknown) => { if (!abort.signal.aborted) setLoadError(errorMessage(failure)); })
      .finally(() => { if (!abort.signal.aborted) setLoading(false); });
    return () => { mounted.current = false; abort.abort(); };
  }, [desktop]);

  useEffect(() => {
    if (!desktop || !state || action) return;
    const abort = new AbortController();
    const timer = window.setInterval(() => {
      api.get<AutomaticBackupState>('/automatic-backup', abort.signal).then((result) => {
        if (!abort.signal.aborted) setState(result);
      }).catch((failure: unknown) => { if (!abort.signal.aborted) setError(errorMessage(failure)); });
    }, state.busy ? 2000 : 15000);
    return () => { window.clearInterval(timer); abort.abort(); };
  }, [desktop, Boolean(state), state?.busy, action]);

  async function refresh(resetForm = false) {
    if (operation.current) return;
    operation.current = true;
    setAction('refresh'); setError('');
    try {
      const result = await api.get<AutomaticBackupState>('/automatic-backup');
      if (!mounted.current) return;
      setState(result); setLoadError('');
      if (resetForm) setSettings(result.settings);
    } catch (failure: unknown) {
      if (mounted.current) setError(errorMessage(failure));
    } finally {
      operation.current = false;
      if (mounted.current) { setAction(''); setLoading(false); }
    }
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (operation.current || state?.busy) return;
    operation.current = true;
    setAction('save'); setError(''); setNotice('');
    try {
      const result = await api.put<AutomaticBackupState>('/automatic-backup/config', settings);
      if (!mounted.current) return;
      setState(result); setSettings(result.settings);
      setNotice(result.settings.enabled ? '自动备份设置已保存。程序运行期间会按周期检查并创建备份。' : '自动备份已关闭。');
    } catch (failure: unknown) {
      if (mounted.current) setError(errorMessage(failure));
    } finally {
      operation.current = false;
      if (mounted.current) setAction('');
    }
  }

  const dirty = Boolean(state && !sameSettings(settings, state.settings));
  const disabled = Boolean(action || state?.busy);
  const lastRun = state?.lastRun;
  return <Panel title="自动本地备份" icon={Clock3} className="automatic-backup-panel" actions={state && <Badge tone={state.busy ? 'blue' : state.settings.enabled ? 'success' : 'neutral'}>{state.busy ? '正在备份' : state.settings.enabled ? '已启用' : '未启用'}</Badge>}>
    {!desktop ? <EmptyState compact title="请在桌面程序中设置" description="自动本地备份随桌面程序运行，在数据与备份中设置周期和保留数量。"/> : loading ? <LoadingState label="正在读取自动备份设置…"/> : loadError && !state ? <><ErrorState error={new Error(loadError)} onRetry={() => void refresh(true)}/>{error && <p className="form-error automatic-backup-load-error" role="alert">{error}</p>}</> : state && <>
      <div className="automatic-backup-layout">
        <form className="automatic-backup-form" onSubmit={(event) => void save(event)}>
          <p className="automatic-backup-intro">程序运行时，自动保存当前账本的数据库和附件。</p>
          <fieldset disabled={disabled}>
            <legend className="sr-only">自动备份设置</legend>
            <label className="automatic-backup-enable"><input type="checkbox" checked={settings.enabled} onChange={(event) => { setSettings({ ...settings, enabled: event.target.checked }); setNotice(''); }}/><span>启用自动本地备份</span></label>
            <div className="automatic-backup-fields">
              <Field label="备份周期" className="automatic-backup-schedule">
                <select value={settings.schedule} onChange={(event) => { setSettings({ ...settings, schedule: event.target.value as AutomaticBackupSchedule }); setNotice(''); }}>
                  <option value="daily">每天首次运行时</option>
                  <option value="interval">按固定间隔</option>
                </select>
              </Field>
              <Field label="间隔（小时）" hint="1–168 小时">
                <input type="number" min={1} max={168} step={1} required disabled={settings.schedule !== 'interval'} value={settings.intervalHours} onChange={(event) => { setSettings({ ...settings, intervalHours: Number(event.target.value) }); setNotice(''); }}/>
              </Field>
              <Field label="保留最近（份）" hint="1–100 份">
                <input type="number" min={1} max={100} step={1} required value={settings.retentionCount} onChange={(event) => { setSettings({ ...settings, retentionCount: Number(event.target.value) }); setNotice(''); }}/>
              </Field>
            </div>
            <p className="automatic-backup-policy">{settings.schedule === 'daily' ? '按电脑当地日期，每天在程序运行期间创建首份成功备份。' : '从最近一次成功备份的开始时间计算间隔；首次启用后在下一次检查时执行。'} 程序关闭期间不运行，重新打开后检查是否到期；失败后至少等待 5 分钟再试。</p>
            <p className="automatic-backup-policy">超过保留数量后，仅清理本账本校验通过的自动副本。手工备份、未完成或被修改的副本会保留。</p>
            <div className="automatic-backup-actions"><Button type="submit" disabled={!dirty || disabled}>{action === 'save' ? <LoaderCircle size={15} className="loading-icon" aria-hidden="true"/> : <Save size={15} aria-hidden="true"/>}{action === 'save' ? '正在保存…' : '保存自动备份设置'}</Button>{dirty && <span className="automatic-backup-unsaved">有未保存的更改</span>}</div>
          </fieldset>
        </form>
        <div className="automatic-backup-status">
          <div className="automatic-backup-status-heading"><h3>执行状态</h3><Button variant="ghost" disabled={Boolean(action)} onClick={() => void refresh()}><RefreshCw size={14} aria-hidden="true"/>{action === 'refresh' ? '正在刷新…' : '刷新状态'}</Button></div>
          <dl>
            <div><dt>上次成功</dt><dd className="tabular-nums">{state.lastSuccess ? dateLabel(state.lastSuccess.completedAt) : '尚无成功备份'}</dd></div>
            <div><dt>最近执行</dt><dd>{lastRun ? <><span className="tabular-nums">{dateLabel(lastRun.completedAt || lastRun.startedAt)}</span><span className={lastRun.status === 'failed' ? 'automatic-backup-failed' : ''}>{lastRun.status === 'running' ? '正在创建并校验副本' : lastRun.status === 'success' ? '成功，校验通过' : '失败'}</span></> : '尚未执行'}</dd></div>
            <div><dt>保存目录</dt><dd className="automatic-backup-path" title={state.directory}>{state.directory}</dd></div>
          </dl>
          {lastRun?.status === 'failed' && <p className="automatic-backup-failed" role="status">{lastRun.message}</p>}
          {lastRun?.warning && <p className="automatic-backup-warning" role="status">{lastRun.warning}</p>}
          {state.lastSuccess?.path && <details className="automatic-backup-location"><summary>查看最近成功副本位置</summary><p className="automatic-backup-path">{state.lastSuccess.path}</p></details>}
          <p className="automatic-backup-policy">副本保存在本机，异地副本可使用远程备份另行创建。恢复时，在空账本中导入所需的副本目录。</p>
        </div>
      </div>
      {(notice || error) && <div className="automatic-backup-feedback">{notice && <p className="settings-success" role="status">{notice}</p>}{error && <p className="form-error" role="alert">{error}</p>}</div>}
    </>}
  </Panel>;
}
