import { useEffect, useState } from 'react';
import { ArrowUpCircle, Download, ExternalLink, RefreshCw } from 'lucide-react';
import { Badge, Button, Modal, Panel } from '../../components/ui';
import { updates } from '../../updates';
import type { UpdateInfo, UpdateProgress } from '../../types/updates';

const failureMessage = (error: unknown) => error instanceof Error ? error.message : '更新操作未完成，请稍后重试。';
const bytes = (value: number) => `${(value / 1024 / 1024).toFixed(1)} MB`;

export function UpdatePanel({ disabled = false }: { disabled?: boolean }) {
  const [info, setInfo] = useState<UpdateInfo>();
  const [progress, setProgress] = useState<UpdateProgress | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [subscribed, setSubscribed] = useState(false);
  const desktop = updates.supported();
  const busy = Boolean(progress && progress.phase !== 'error');
  const release = info?.release;

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    let stop: (() => void) | undefined;
    void updates.listen((value) => {
      if (!active) return;
      setProgress(value);
      if (value.phase === 'error') setError(value.message || '更新失败，请重试。');
    }).then(async (unsubscribe) => {
      if (!active) { unsubscribe(); return; }
      stop = unsubscribe;
      setSubscribed(true);
      const value = await updates.state();
      if (active) { setInfo(value); setProgress(value.progress); }
    }).catch((failure: unknown) => { if (active) setError(failureMessage(failure)); });
    return () => { active = false; stop?.(); };
  }, [desktop]);

  async function check() {
    setChecking(true); setError('');
    try { const value = await updates.check(); setInfo(value); setProgress(value.progress); }
    catch (failure) { setError(failureMessage(failure)); }
    finally { setChecking(false); }
  }
  async function install() {
    if (disabled || busy) return;
    setConfirm(false); setError('');
    setProgress({ phase: 'downloading', downloaded: 0, total: null });
    try { await updates.install(); }
    catch (failure) {
      setError(failureMessage(failure));
      try { const value = await updates.state(); setInfo(value); setProgress(value.progress); }
      catch { setProgress({ phase: 'error', downloaded: 0, total: null }); }
    }
  }
  async function open(action: () => Promise<void>) {
    try { await action(); } catch (failure) { setError(failureMessage(failure)); }
  }
  const percent = progress?.total && progress.total > 0 ? Math.min(100, Math.floor(progress.downloaded / progress.total * 100)) : undefined;
  const progressLabel = progress?.phase === 'backing-up' ? '正在创建更新前备份，请保持程序打开…'
    : progress?.phase === 'installing' ? '正在启动安装器，程序即将退出…'
    : `正在下载并校验签名：${bytes(progress?.downloaded || 0)}${progress?.total ? ` / ${bytes(progress.total)}` : ''}`;

  return <Panel title="程序更新" icon={ArrowUpCircle} className="update-panel">
    <div className="settings-action-panel">
      <div className="update-version-row"><div><h3>{info ? `当前版本 ${info.currentVersion}` : '工程工作台 Rust Beta'}</h3><p className="muted">从 GitHub 检查 Beta 与正式版本，下载前由你确认。</p></div>{info && <Badge>{info.portable ? '便携版' : '安装版'}</Badge>}</div>
      {!desktop ? <p className="settings-disabled-note">请在 Rust 桌面程序中检查和安装更新。</p> : <>
        <div className="settings-actions"><Button variant="secondary" disabled={checking || busy || !subscribed} onClick={() => void check()}><RefreshCw size={15} className={checking ? 'loading-icon' : ''} aria-hidden="true"/>{checking ? '正在检查…' : '检查更新'}</Button><Button variant="ghost" disabled={busy} onClick={() => void open(updates.openRelease)}><ExternalLink size={15} aria-hidden="true"/>GitHub 版本页</Button></div>
        {release ? <div className="update-release">
          <div className="update-version-row"><h3>发现新版本 {release.version}</h3><Badge tone="blue">可更新</Badge></div>
          {release.publishedAt && <p className="muted">发布时间：{new Date(release.publishedAt).toLocaleString('zh-CN')}</p>}
          {release.notes && <details className="update-notes"><summary>查看更新说明</summary><p>{release.notes}</p></details>}
          {info?.portable ? <><p className="muted">下载 ZIP 后先退出程序，再解压替换程序文件。保留原目录的 data 文件夹、附件和备份；请先创建一份本地备份。</p><Button disabled={busy || !release.portableAvailable} onClick={() => void open(updates.openPortable)}><Download size={15} aria-hidden="true"/>下载便携版 ZIP</Button>{!release.portableAvailable && <p className="settings-disabled-note">此版本尚未提供便携包，请稍后重试或打开版本页。</p>}</>
            : <><p className="muted">安装包通过签名校验后，程序会先备份账本与附件，再退出并启动安装器。</p><Button disabled={disabled || busy || checking || !release.canInstall || !subscribed} onClick={() => setConfirm(true)}><Download size={15} aria-hidden="true"/>{busy ? '更新进行中…' : '下载并安装更新'}</Button>{!release.canInstall && <p className="settings-disabled-note">此版本尚未提供完整的签名更新包，请稍后重试或打开版本页。</p>}</>}
        </div> : info?.checkedAt && <p className="settings-success" role="status">当前已是最新可用版本。</p>}
        {busy && <div className="update-progress" role="status" aria-live="polite"><p>{progressLabel}</p>{progress?.phase === 'downloading' && <progress aria-label="更新下载进度" value={percent} max={100}/>}</div>}
        {info?.checkedAt && <p className="muted update-last-checked">上次检查：{new Date(info.checkedAt).toLocaleString('zh-CN')}</p>}
      </>}
      {error && <p className="form-error" role="alert">{error}</p>}
    </div>
    {confirm && <Modal title={`安装 ${release?.version || '新版本'}`} onClose={() => setConfirm(false)}>
      <p className="leading-7">请先保存正在编辑的内容。点击继续后将下载并校验安装包，创建更新前备份，然后退出程序并打开安装器。</p>
      <p className="muted leading-7">账本与附件会保留在原位置。更新前备份保存在数据目录同级的 update-backups 文件夹。</p>
      <div className="form-actions"><Button variant="secondary" onClick={() => setConfirm(false)}>取消</Button><Button disabled={disabled || busy} onClick={() => void install()}><Download size={15} aria-hidden="true"/>继续下载并安装</Button></div>
    </Modal>}
  </Panel>;
}
