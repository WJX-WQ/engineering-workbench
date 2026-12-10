import { useEffect, useState } from 'react';
import { BadgeInfo, Database, DatabaseBackup, FolderOpen, HardDriveDownload, Keyboard, Monitor, RefreshCw } from 'lucide-react';
import { Button, EmptyState, ErrorState, LoadingState, PageHeader, Panel } from '../../components/ui';
import type { DesktopInfo } from '../../types/desktop';
import { AutomaticBackupPanel } from './AutomaticBackupPanel';
import { RemoteBackupPanel } from './RemoteBackupPanel';
import { UpdatePanel } from './UpdatePanel';

const isDesktop = () => Boolean(window.desktop?.isDesktop);

export function DataBackupPage() {
  const [info, setInfo] = useState<DesktopInfo>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'directory' | 'backup' | 'import' | ''>('');
  const [backupResult, setBackupResult] = useState('');

  useEffect(() => {
    let active = true;
    if (!isDesktop() || !window.desktop?.getInfo) {
      setLoading(false);
      return;
    }
    window.desktop.getInfo().then((value) => {
      if (active) setInfo(value);
    }).catch((failure: unknown) => {
      if (active) setError(failure instanceof Error ? failure.message : '无法读取桌面程序信息。');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, []);

  async function openDirectory() {
    if (!window.desktop?.isDesktop || !window.desktop.openDataDirectory) return;
    setBusy('directory');
    setError('');
    try {
      await window.desktop.openDataDirectory();
    } catch (failure: unknown) {
      setError(failure instanceof Error ? failure.message : '数据目录无法打开，请稍后重试。');
    } finally {
      setBusy('');
    }
  }

  async function backup() {
    if (!window.desktop?.isDesktop || !window.desktop.backup) return;
    setBusy('backup');
    setError('');
    setBackupResult('');
    try {
      const result = await window.desktop.backup();
      if (result.cancelled) setBackupResult('已取消备份。');
      else if (result.path) setBackupResult(`备份已保存：${result.path}`);
      else setBackupResult('备份已完成。');
    } catch (failure: unknown) {
      setError(failure instanceof Error ? failure.message : '备份未完成，请稍后重试。');
    } finally {
      setBusy('');
    }
  }

  async function importData() {
    if (!window.desktop?.importData) return;
    setBusy('import');
    setError('');
    setBackupResult('');
    try {
      const result = await window.desktop.importData();
      if (result.cancelled) setBackupResult('已取消导入。');
      else window.location.reload();
    } catch (failure: unknown) {
      setError(failure instanceof Error ? failure.message : '导入未完成，请检查备份后重试。');
    } finally {
      setBusy('');
    }
  }

  const browserPreview = !isDesktop();
  return <>
    <PageHeader title="数据与备份" icon={DatabaseBackup} description="管理本地账套，创建本地备份或上传至 WebDAV、S3。" actions={<Button variant="secondary" onClick={() => window.location.reload()}><RefreshCw size={15}/>重新加载信息</Button>}/>
    <div className="settings-grid">
      <Panel title="本地账套" icon={Database}>
        {loading ? <LoadingState label="正在读取桌面程序信息…"/> : error ? <ErrorState error={new Error(error)} onRetry={() => window.location.reload()}/> : browserPreview ? <EmptyState title="当前是浏览器预览" description="打开数据目录和本地备份需要桌面程序，请使用桌面测试窗口。"/> : <div className="settings-info-list">
          <div className="settings-info-row"><Database size={16} aria-hidden="true"/><span>数据目录</span><strong title={info?.dataDirectory}>{info?.dataDirectory || '未返回数据目录'}</strong></div>
          <div className="settings-info-row"><BadgeInfo size={16} aria-hidden="true"/><span>程序版本</span><strong>{info?.version || '未返回版本'}</strong></div>
          <div className="settings-info-row"><Monitor size={16} aria-hidden="true"/><span>运行平台</span><strong>{info?.platform || 'Windows'}</strong></div>
          <div className="settings-actions"><Button variant="secondary" disabled={busy !== ''} onClick={() => void openDirectory()}><FolderOpen size={16}/>{busy === 'directory' ? '正在打开…' : '打开数据目录'}</Button></div>
        </div>}
      </Panel>
      <Panel title="本地备份" icon={HardDriveDownload}>
        <div className="settings-action-panel">
          <div><h3>将当前账套备份到本机</h3><p className="muted">选择本机保存文件夹，备份包含数据库和附件。</p></div>
          <Button disabled={browserPreview || busy !== ''} onClick={() => void backup()}><HardDriveDownload size={16}/>{busy === 'backup' ? '正在备份…' : '立即本地备份'}</Button>
          {browserPreview && <p className="settings-disabled-note" role="status">本地备份请使用桌面程序；远程备份可在下方操作。</p>}
          {window.desktop?.importData && <><div><h3>导入旧版备份</h3><p className="muted">请先在旧版创建备份；仅能导入空账本，导入后刷新当前页面。</p></div><Button variant="secondary" disabled={busy !== ''} onClick={() => void importData()}><FolderOpen size={16}/>{busy === 'import' ? '正在导入…' : '导入旧版备份'}</Button></>}
          {backupResult && <p className="settings-success" role="status">{backupResult}</p>}
          {error && <p className="form-error" role="alert">{error}</p>}
        </div>
      </Panel>
      <UpdatePanel disabled={busy !== ''}/>
      <AutomaticBackupPanel/>
      <RemoteBackupPanel/>
      <Panel title="快捷键" icon={Keyboard}>
        <div className="settings-shortcuts">
          <div><kbd>Ctrl + N</kbd><span>当前模块新建</span></div>
          <div><kbd>Ctrl + F</kbd><span>聚焦当前搜索</span></div>
          <div><kbd>Ctrl + R</kbd><span>刷新当前工作区</span></div>
          <div><kbd>Alt + 1 … 7</kbd><span>切换业务模块</span></div>
          <div><kbd>F1</kbd><span>打开使用帮助</span></div>
        </div>
      </Panel>
    </div>
  </>;
}
