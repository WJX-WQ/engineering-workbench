import { useEffect, useRef, useState, type FormEvent } from 'react';
import { CloudUpload, Eye, EyeOff, HardDriveDownload, LoaderCircle, PlugZap, RefreshCw, Save, ShieldCheck } from 'lucide-react';
import { api, errorMessage } from '../../api';
import { Badge, Button, ErrorState, Field, LoadingState, Panel } from '../../components/ui';
import type { RemoteBackupConnectionResult, RemoteBackupProfile, RemoteBackupProvider, RemoteBackupRecord, RemoteBackupSettings, RemoteBackupState } from '../../../../shared/remote-backup';

const providerName = (provider: RemoteBackupProvider) => provider === 's3' ? 'S3 对象存储' : 'WebDAV';
const initialSettings = (): RemoteBackupSettings => ({
  provider: 'webdav',
  webdav: { endpoint: '', prefix: 'engineering-workbench', username: '', password: '', hasPassword: false },
  s3: { endpoint: '', prefix: 'engineering-workbench', bucket: '', region: 'us-east-1', accessKeyId: '', secretAccessKey: '', hasSecretAccessKey: false, forcePathStyle: true },
});
function normalize(settings: RemoteBackupSettings): RemoteBackupSettings {
  const defaults = initialSettings();
  return { provider: settings.provider, webdav: { ...defaults.webdav, ...settings.webdav, password: settings.webdav.password ?? '' }, s3: { ...defaults.s3, ...settings.s3, secretAccessKey: settings.s3.secretAccessKey ?? '' } };
}
function sameIdentity(provider: RemoteBackupProvider, current: RemoteBackupProfile, saved?: RemoteBackupProfile): boolean {
  if (!saved || current.endpoint.trim().replace(/\/+$/, '') !== saved.endpoint.trim().replace(/\/+$/, '')) return false;
  return provider === 'webdav'
    ? current.username === saved.username
    : current.bucket === saved.bucket && current.region === saved.region && current.accessKeyId === saved.accessKeyId && current.forcePathStyle === saved.forcePathStyle;
}
function sizeLabel(bytes: number): string {
  if (!bytes) return '—';
  return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
function dateLabel(date: string): string {
  const parsed = new Date(date);
  return Number.isNaN(parsed.getTime()) ? date : parsed.toLocaleString('zh-CN', { hour12: false });
}

export function RemoteBackupPanel() {
  const [state, setState] = useState<RemoteBackupState>();
  const [settings, setSettings] = useState<RemoteBackupSettings>(initialSettings);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [action, setAction] = useState<'save' | 'test' | 'backup' | ''>('');
  const [showSecret, setShowSecret] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const operationRef = useRef(false);

  async function load(resetForm = false) {
    const result = await api.get<RemoteBackupState>('/remote-backup');
    setState(result);
    if (resetForm) setSettings(normalize(result.settings));
    return result;
  }
  useEffect(() => {
    let active = true;
    api.get<RemoteBackupState>('/remote-backup').then((result) => {
      if (active) { setState(result); setSettings(normalize(result.settings)); setLoadError(''); }
    }).catch((failure: unknown) => { if (active) setLoadError(errorMessage(failure)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!state?.busy || action) return;
    const timer = window.setInterval(() => { void load().catch((failure: unknown) => setError(errorMessage(failure))); }, 2000);
    return () => window.clearInterval(timer);
  }, [state?.busy, action]);

  const provider = settings.provider;
  const profile = settings[provider];
  const savedProfile = state?.settings[provider];
  const inheritedSecret = sameIdentity(provider, profile, savedProfile)
    && Boolean(provider === 'webdav' ? savedProfile?.hasPassword : savedProfile?.hasSecretAccessKey);
  const dirty = Boolean(state) && JSON.stringify(settings) !== JSON.stringify(normalize(state!.settings));
  const busy = Boolean(action || state?.busy);
  const configured = Boolean(state?.settings[state.settings.provider].endpoint);
  const latestSuccess = state?.history.find((record) => record.status === 'success');

  function updateProfile(key: keyof RemoteBackupProfile, value: string | boolean) {
    setSettings((current) => ({ ...current, [provider]: { ...current[provider], [key]: value } }));
    setNotice(''); setError('');
  }
  function changeProvider(value: RemoteBackupProvider) {
    setSettings((current) => ({ ...current, provider: value }));
    setShowSecret(false); setNotice(''); setError('');
  }
  async function operate(kind: 'save' | 'test' | 'backup') {
    if (operationRef.current || busy) return;
    if (kind !== 'backup' && !formRef.current?.reportValidity()) return;
    operationRef.current = true;
    setAction(kind); setError(''); setNotice('');
    try {
      if (kind === 'save') {
        const result = await api.put<RemoteBackupState>('/remote-backup/config', settings);
        setState(result); setSettings(normalize(result.settings)); setShowSecret(false);
        setNotice('远程备份配置已保存。可以先测试连接，再立即备份。');
      } else if (kind === 'test') {
        const result = await api.post<RemoteBackupConnectionResult>('/remote-backup/test', settings);
        setNotice(`${result.message}（${dateLabel(result.checkedAt)}）`);
      } else {
        const result = await api.post<RemoteBackupRecord>('/remote-backup/run', {});
        setNotice(`远程备份已完成：${result.fileName}，${sizeLabel(result.bytes)}。`);
      }
    } catch (failure: unknown) { setError(errorMessage(failure)); }
    finally {
      // Recover history and busy state even when an upload has failed.
      try { await load(); } catch (failure: unknown) { setError((current) => current || errorMessage(failure)); }
      operationRef.current = false; setAction('');
    }
  }
  function save(event: FormEvent) { event.preventDefault(); void operate('save'); }

  return <Panel title="远程备份" icon={CloudUpload} className="remote-backup-panel" actions={<Badge tone={busy ? 'blue' : 'neutral'}>{busy ? '任务进行中' : configured ? `已保存 · ${providerName(state!.settings.provider)}` : '尚未配置'}</Badge>}>
    {loading ? <LoadingState label="正在读取远程备份配置…"/> : loadError ? <ErrorState error={new Error(loadError)} onRetry={() => { setLoadError(''); setLoading(true); void load(true).catch((failure: unknown) => setLoadError(errorMessage(failure))).finally(() => setLoading(false)); }}/> : <>
      <div className="remote-backup-layout">
        <form ref={formRef} onSubmit={save} className="remote-backup-form" aria-label="远程备份配置">
          <fieldset disabled={busy}>
            <legend className="field-label">备份位置</legend>
            <div className="remote-backup-providers">
              <label><input type="radio" name="remote-provider" value="webdav" checked={provider === 'webdav'} onChange={() => changeProvider('webdav')}/><span>WebDAV 网盘 / NAS</span></label>
              <label><input type="radio" name="remote-provider" value="s3" checked={provider === 's3'} onChange={() => changeProvider('s3')}/><span>S3 对象存储</span></label>
            </div>
            <p className="remote-backup-provider-hint">{provider === 'webdav' ? '支持坚果云、NAS 等 WebDAV 服务，请填写服务提供的 WebDAV 地址。' : '支持 AWS S3、MinIO 及兼容 S3 的对象存储，请填写 S3 API 地址。'}</p>
            <div className="remote-backup-fields">
              <Field label={provider === 'webdav' ? 'WebDAV 服务地址' : 'S3 服务地址'} required className="remote-backup-wide" hint="使用 HTTPS 地址；本机测试可使用 http://127.0.0.1。">
                <input type="url" required maxLength={2048} autoComplete="off" placeholder={provider === 'webdav' ? 'https://dav.example.com/dav/' : 'https://s3.example.com'} value={profile.endpoint} onChange={(event) => updateProfile('endpoint', event.target.value)}/>
              </Field>
              {provider === 'webdav' ? <>
                <Field label="账号" hint="服务允许匿名访问时可留空。"><input maxLength={256} autoComplete="off" value={profile.username ?? ''} onChange={(event) => updateProfile('username', event.target.value)}/></Field>
                <Field label="密码 / 应用授权码" required={Boolean(profile.username) && !inheritedSecret} hint={inheritedSecret ? '已加密保存，留空沿用。' : '填写网盘或 NAS 的应用授权码。'}>
                  <span className="remote-backup-secret"><input type={showSecret ? 'text' : 'password'} required={Boolean(profile.username) && !inheritedSecret} maxLength={4096} autoComplete="new-password" placeholder={inheritedSecret ? '已保存，留空不修改' : ''} value={profile.password ?? ''} onChange={(event) => updateProfile('password', event.target.value)}/><button type="button" aria-label={showSecret ? '隐藏密码' : '显示密码'} aria-pressed={showSecret} onClick={() => setShowSecret(!showSecret)}>{showSecret ? <EyeOff size={16} aria-hidden="true"/> : <Eye size={16} aria-hidden="true"/>}</button></span>
                </Field>
              </> : <>
                <Field label="存储桶 Bucket" required><input required maxLength={63} autoComplete="off" placeholder="workbench-backups" value={profile.bucket ?? ''} onChange={(event) => updateProfile('bucket', event.target.value)}/></Field>
                <Field label="区域 Region" required hint="使用服务商指定的区域。"><input required maxLength={64} autoComplete="off" placeholder="us-east-1" value={profile.region ?? ''} onChange={(event) => updateProfile('region', event.target.value)}/></Field>
                <Field label="访问密钥 Access Key ID" required><input required maxLength={256} autoComplete="off" value={profile.accessKeyId ?? ''} onChange={(event) => updateProfile('accessKeyId', event.target.value)}/></Field>
                <Field label="密钥 Secret Access Key" required={!inheritedSecret} hint={inheritedSecret ? '已加密保存，留空沿用。' : '填写与 Access Key ID 对应的密钥。'}>
                  <span className="remote-backup-secret"><input type={showSecret ? 'text' : 'password'} required={!inheritedSecret} maxLength={4096} autoComplete="new-password" placeholder={inheritedSecret ? '已保存，留空不修改' : ''} value={profile.secretAccessKey ?? ''} onChange={(event) => updateProfile('secretAccessKey', event.target.value)}/><button type="button" aria-label={showSecret ? '隐藏密钥' : '显示密钥'} aria-pressed={showSecret} onClick={() => setShowSecret(!showSecret)}>{showSecret ? <EyeOff size={16} aria-hidden="true"/> : <Eye size={16} aria-hidden="true"/>}</button></span>
                </Field>
              </>}
              <Field label={provider === 'webdav' ? '备份子目录' : '对象前缀'} className="remote-backup-wide" hint="可留空。每次生成独立 ZIP 文件，保留之前的备份。"><input maxLength={512} autoComplete="off" placeholder="engineering-workbench" value={profile.prefix} onChange={(event) => updateProfile('prefix', event.target.value)}/></Field>
              {provider === 's3' && <label className="remote-backup-check remote-backup-wide"><input type="checkbox" checked={profile.forcePathStyle ?? true} onChange={(event) => updateProfile('forcePathStyle', event.target.checked)}/><span>使用路径样式访问（MinIO 等服务常用；AWS S3 可取消）</span></label>}
            </div>
          </fieldset>
          <div className="remote-backup-form-actions">
            <Button type="submit" variant="secondary" disabled={busy || !dirty}><Save size={15} aria-hidden="true"/>{action === 'save' ? '正在保存…' : '保存配置'}</Button>
            <Button variant="secondary" disabled={busy} onClick={() => void operate('test')}>{action === 'test' ? <LoaderCircle size={15} className="loading-icon" aria-hidden="true"/> : <PlugZap size={15} aria-hidden="true"/>}{action === 'test' ? '正在测试…' : '测试连接'}</Button>
            {dirty && <span className="remote-backup-unsaved">配置有修改，保存后用于备份。</span>}
          </div>
        </form>
        <aside className="remote-backup-summary" aria-label="远程备份说明与操作">
          <h3>备份当前账套</h3>
          <p>数据库、凭证及合同附件一并保存为 ZIP，内含文件校验清单。</p>
          <dl>
            <div><dt>执行方式</dt><dd>手动备份</dd></div>
            <div><dt>单份上限</dt><dd>256 MB</dd></div>
            <div><dt>最近成功</dt><dd>{latestSuccess ? dateLabel(latestSuccess.completedAt) : '还没有成功备份'}</dd></div>
          </dl>
          <Button disabled={busy || dirty || !configured} onClick={() => void operate('backup')}>{action === 'backup' ? <LoaderCircle size={16} className="loading-icon" aria-hidden="true"/> : <CloudUpload size={16} aria-hidden="true"/>}{action === 'backup' ? '正在创建并上传…' : '立即远程备份'}</Button>
          {state?.busy && !action && <p role="status">已有远程任务正在执行，完成后自动更新。</p>}
          <p className="remote-backup-storage"><ShieldCheck size={15} aria-hidden="true"/><span>{state?.credentialStorage || '凭据加密保存'}。更换电脑或 Windows 用户后，请重新填写密码和密钥。</span></p>
          <p className="remote-backup-restore"><HardDriveDownload size={15} aria-hidden="true"/><span>恢复时，从网盘或对象存储下载 ZIP，解压后使用桌面程序的“导入旧版备份”导入空账本。</span></p>
        </aside>
      </div>
      <div className="remote-backup-feedback" aria-live="polite" aria-atomic="true">{notice && <p className="settings-success" role="status">{notice}</p>}{error && <p className="form-error" role="alert">{error}</p>}</div>
      <div className="remote-backup-history-heading"><h3>最近备份记录</h3><Button variant="ghost" disabled={busy} onClick={() => { void load().then(() => setError('')).catch((failure: unknown) => setError(errorMessage(failure))); }}><RefreshCw size={14} aria-hidden="true"/>刷新记录</Button></div>
      {state?.history.length ? <div className="table-wrap remote-backup-history"><table aria-label="最近远程备份记录"><thead><tr><th>结果 / 时间</th><th>备份位置</th><th>文件 / 详情</th><th className="numeric">大小</th></tr></thead><tbody>{state.history.map((record) => <tr key={record.id}>
        <td><Badge tone={record.status === 'success' ? 'success' : 'danger'}>{record.status === 'success' ? '成功' : '失败'}</Badge><span className="remote-backup-record-sub tabular-nums">{dateLabel(record.completedAt)}</span></td>
        <td>{providerName(record.provider)}<span className="remote-backup-record-sub remote-backup-path" title={record.remotePath}>{record.remotePath || '—'}</span></td>
        <td><span className="remote-backup-filename">{record.fileName || '未生成备份文件'}</span>{record.status === 'failed' ? <span className="remote-backup-record-sub danger-text">{record.message}</span> : <details className="remote-backup-digest"><summary>SHA-256 校验值</summary><code>{record.sha256}</code></details>}</td>
        <td className="numeric">{sizeLabel(record.bytes)}</td>
      </tr>)}</tbody></table></div> : <p className="remote-backup-history-empty">还没有远程备份记录。保存配置并测试连接后，可创建第一份备份。</p>}
    </>}
  </Panel>;
}
