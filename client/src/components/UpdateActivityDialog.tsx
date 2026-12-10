import { useEffect, useState, useSyncExternalStore } from 'react';
import { Button, Modal } from './ui';
import { windowAction } from '../native';
import { updateActivity, updates } from '../updates';

export function UpdateActivityDialog() {
  const progress = useSyncExternalStore(updateActivity.subscribe, updateActivity.getSnapshot);
  const [closeError, setCloseError] = useState('');
  useEffect(() => {
    if (!updates.supported()) return;
    let active = true;
    let stop: (() => void) | undefined;
    void updates.listen().then(async (unsubscribe) => {
      if (!active) { unsubscribe(); return; }
      stop = unsubscribe;
      await updates.state();
    }).catch(() => { /* The settings panel reports bridge errors and allows retry. */ });
    return () => { active = false; stop?.(); };
  }, []);
  if (!progress || progress.phase === 'error') return null;
  const restart = progress.phase === 'restart-required';
  const downloading = progress.phase === 'downloading';
  const percent = progress.total ? Math.min(100, Math.floor(progress.downloaded / progress.total * 100)) : undefined;
  const mb = (value: number) => `${(value / 1024 / 1024).toFixed(1)} MB`;
  const title = restart ? '请重新打开程序' : downloading ? '正在下载更新' : progress.phase === 'backing-up' ? '正在备份账本与附件' : '正在启动安装器';
  async function close() {
    try { await windowAction('close'); }
    catch (error) { setCloseError(error instanceof Error ? error.message : '请通过标题栏关闭程序后重新打开。'); }
  }
  return <Modal title={title} busy onClose={() => {}}>
    <div className="update-progress" role="status" aria-live="polite">
      <p>{restart ? progress.message : downloading ? '下载与签名校验期间请保持程序打开。完成后会创建更新前备份，再退出并启动安装器。' : progress.phase === 'backing-up' ? '正在保存数据库快照与附件，请保持程序打开。' : '请等待安装器完成，随后重新打开程序。'}</p>
      {downloading && <><progress aria-label="更新下载进度" max={100} value={percent}/><p>{mb(progress.downloaded)}{progress.total ? ` / ${mb(progress.total)}` : ''}{percent !== undefined ? `（${percent}%）` : ''}</p></>}
      {closeError && <p className="form-error" role="alert">{closeError}</p>}
    </div>
    {restart && <div className="form-actions"><Button onClick={() => void close()}>退出程序</Button></div>}
  </Modal>;
}
