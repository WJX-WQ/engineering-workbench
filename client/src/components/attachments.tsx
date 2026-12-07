import { useEffect, useRef, useState } from 'react';
import { ExternalLink, FileText, Upload } from 'lucide-react';
import { api, errorMessage } from '../api';
import { getAttachmentSrc } from '../native';
import { Button, FormError, Modal } from './ui';

export function Attachment({ url, kind = 'contract', compact = false }: { url: string | null | undefined; kind?: 'contract' | 'voucher'; compact?: boolean }) {
  const [preview, setPreview] = useState(false);
  const [error, setError] = useState('');
  const [previewError, setPreviewError] = useState('');
  useEffect(() => { setPreview(false); setError(''); setPreviewError(''); }, [url]);
  if (!url) return compact ? <span className="muted">—</span> : <span className="muted">未上传附件</span>;
  const src = getAttachmentSrc(url);
  if (!src) return <FormError message="附件地址无效，请重新上传。"/>;
  const image = /\.(png|jpe?g|webp)$/i.test(url);
  const relativeUrl = url;
  const label = kind === 'voucher' ? '查看凭证' : '查看合同扫描件';
  const desktop = typeof window !== 'undefined' && window.desktop?.isDesktop;
  async function openInDesktop() {
    if (!window.desktop?.openAttachment) return;
    setError('');
    try { await window.desktop.openAttachment(relativeUrl); }
    catch (failure: unknown) { setError(errorMessage(failure)); }
  }
  return <span className="attachment">
    {desktop ? <Button variant="ghost" onClick={() => void openInDesktop()}><FileText size={14}/>{label}<ExternalLink size={12}/></Button> : <a href={src} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1"><FileText size={14}/>{label}<ExternalLink size={12}/></a>}
    {desktop && error && <FormError message={error}/>}
    {image && <><Button variant="ghost" onClick={() => { setPreviewError(''); setPreview(true); }} aria-label={kind === 'voucher' ? '预览凭证' : '预览合同扫描件'}>预览</Button>{preview && <Modal title={kind === 'voucher' ? '凭证预览' : '合同扫描件预览'} onClose={() => setPreview(false)} wide>{previewError ? <FormError message={previewError}/> : <img src={src} alt={kind === 'voucher' ? '已上传的记账凭证' : '已上传的合同扫描件'} className="attachment-preview" onError={() => setPreviewError('附件无法读取，请尝试交给系统程序打开，或重新上传。')}/>}<div className="mt-3">{desktop ? <Button variant="ghost" onClick={() => void openInDesktop()}>交给系统默认程序打开</Button> : <a href={src} target="_blank" rel="noreferrer">在新窗口打开原文件</a>}</div></Modal>}</>}
  </span>;
}

export function UploadField({ value, onChange, kind, onBusy }: { value: string | null; onChange: (url: string | null) => void; kind: 'voucher' | 'contract'; onBusy?: (busy: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const activeUpload = useRef<AbortController | null>(null);
  useEffect(() => () => { activeUpload.current?.abort(); activeUpload.current = null; }, []);
  async function upload(file: File | undefined) {
    if (!file || activeUpload.current) return;
    setError('');
    if (file.size > 10 * 1024 * 1024) { setError('文件超过 10 MB，请压缩后上传。'); return; }
    const controller = new AbortController();
    activeUpload.current = controller;
    setBusy(true); onBusy?.(true);
    try {
      const result = await api.upload(file, kind, controller.signal);
      if (!controller.signal.aborted) onChange(result.url);
    } catch (failure) {
      if (!controller.signal.aborted) setError(errorMessage(failure));
    } finally {
      if (activeUpload.current === controller) {
        activeUpload.current = null;
        setBusy(false); onBusy?.(false);
      }
    }
  }
  return <div className="upload-field"><span className="field-label">{kind === 'voucher' ? '记账凭证' : '合同扫描件'}</span><p className="field-hint">{kind === 'voucher' ? '支持 PNG、JPG、WebP 图片' : '支持 PDF、PNG、JPG、WebP'}，单文件不超过 10 MB</p><div className="flex flex-wrap items-center gap-3"><label className={`btn btn-secondary upload-button ${busy ? 'is-disabled' : ''}`}><Upload size={16}/>{busy ? '正在上传…' : value ? '更换文件' : '上传文件'}<input type="file" aria-label={kind === 'voucher' ? '上传记账凭证' : '上传合同扫描件'} disabled={busy} accept={kind === 'voucher' ? 'image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp' : 'application/pdf,image/png,image/jpeg,image/webp,.pdf,.png,.jpg,.jpeg,.webp'} onChange={(event) => { void upload(event.currentTarget.files?.[0]); event.currentTarget.value = ''; }}/></label>{value && <><Attachment url={value} kind={kind}/><Button variant="ghost" disabled={busy} onClick={() => onChange(null)}>移除附件</Button></>}</div><FormError message={error}/></div>;
}
