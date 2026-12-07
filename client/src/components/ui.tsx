import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ArrowDownLeft, ArrowLeft, ArrowUpRight, ChevronLeft, ChevronRight, FileText, FolderOpen, LoaderCircle, RotateCw, Save, Scale, Trash2, X, type LucideIcon } from 'lucide-react';
import { ApiError, api } from '../api';
import { useSave, type Resource } from '../hooks/data';
import { money } from '../lib/money';
import type { Summary } from '../../../shared/types';

export function Button({ variant = 'primary', className = '', type = 'button', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'danger' | 'ghost' }) {
  return <button type={type} className={`btn btn-${variant} ${className}`} {...props} />;
}
export function PageHeader({ title, description, back, actions, icon: Icon = FileText }: { title: string; description?: string; back?: { to: string; label: string }; actions?: ReactNode; icon?: LucideIcon }) {
  return <header className="page-header"><div className="min-w-0">{back && <Link className="back-link" to={back.to}><ArrowLeft size={15} aria-hidden="true"/>{back.label}</Link>}<div className="page-title-row"><Icon size={22} className="page-title-icon" aria-hidden="true"/><h1>{title}</h1></div>{description && <p className="page-description">{description}</p>}</div>{actions && <div className="page-header-actions">{actions}</div>}</header>;
}
export function Panel({ title, actions, children, className = '', icon: Icon }: { title?: string; actions?: ReactNode; children: ReactNode; className?: string; icon?: LucideIcon }) {
  return <section className={`panel ${className}`}>{title && <div className="panel-heading"><h2>{Icon && <Icon size={16} aria-hidden="true"/>}{title}</h2>{actions}</div>}{children}</section>;
}
export function EmptyState({ title = '还没有记录', description, action, compact = false }: { title?: string; description: string; action?: ReactNode; compact?: boolean }) {
  return <div className={`empty-state ${compact ? 'compact' : ''}`}><FolderOpen size={compact ? 22 : 28} className="empty-state-icon" aria-hidden="true"/><p className="font-semibold text-ink">{title}</p><p>{description}</p>{action && <div className="mt-3 flex justify-center gap-2">{action}</div>}</div>;
}
export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (error instanceof ApiError && error.status === 404) return <EmptyState title="记录不存在" description="这条记录可能已被删除，请返回列表查看。" action={<Link className="btn btn-secondary" to="/">返回工作台</Link>}/>;
  const message = error instanceof Error ? error.message : '加载失败，请重试。';
  return <div className="error-state" role="alert"><p>{message}</p>{onRetry && <Button variant="secondary" onClick={onRetry}><RotateCw size={15} aria-hidden="true"/>重新加载</Button>}</div>;
}
export function LoadingState({ label = '正在加载数据…' }: { label?: string }) {
  return <div className="loading-state" role="status"><span className="flex items-center gap-2"><LoaderCircle size={17} className="loading-icon"/>{label}</span><div className="skeleton-line"/><div className="skeleton-line w-3/4"/><div className="skeleton-line w-1/2"/></div>;
}
export function ResourceFeedback<T>({ resource }: { resource: Resource<T> }) {
  return resource.error ? <ErrorState error={resource.error} onRetry={resource.reload}/> : <LoadingState/>;
}
export function Field({ label, required, hint, children, className = '' }: { label: string; required?: boolean; hint?: string; children: ReactNode; className?: string }) {
  return <label className={`field ${className}`}><span className="field-label">{label}{required && <span className="required-mark" aria-hidden="true"> *</span>}</span>{children}{hint && <span className="field-hint">{hint}</span>}</label>;
}
export function FormError({ message }: { message: string }) { return message ? <div className="form-error" role="alert">{message}</div> : null; }
export function FormActions({ pending, onCancel, label = '保存', disabled = false }: { pending: boolean; onCancel?: () => void; label?: string; disabled?: boolean }) {
  return <div className="form-actions">{onCancel && <Button variant="secondary" disabled={pending} onClick={onCancel}>取消</Button>}<Button type="submit" disabled={pending || disabled}>{pending ? <LoaderCircle size={15} className="loading-icon" aria-hidden="true"/> : <Save size={15} aria-hidden="true"/>}{pending ? '正在保存…' : label}</Button></div>;
}
export function Modal({ title, children, onClose, busy = false, wide = false }: { title: string; children: ReactNode; onClose: () => void; busy?: boolean; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog?.showModal();
    return () => { dialog?.close(); previousFocus?.focus(); };
  }, []);
  return <dialog ref={ref} className={`modal ${wide ? 'modal-wide' : ''}`} aria-labelledby={titleId} onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}><div className="modal-heading"><h2 id={titleId}>{title}</h2><Button variant="ghost" disabled={busy} onClick={onClose} aria-label="关闭对话框"><X size={20}/></Button></div><div className="modal-content">{children}</div></dialog>;
}
export function DeleteButton({ path, title, description, onDeleted, label = '删除' }: { path: string; title: string; description: string; onDeleted?: () => void; label?: string }) {
  const [open, setOpen] = useState(false);
  const saving = useSave();
  return <><Button variant="ghost" className="danger-text" onClick={() => setOpen(true)}><Trash2 size={14} aria-hidden="true"/>{label}</Button>{open && <Modal title={title} onClose={() => setOpen(false)} busy={saving.pending}><p className="max-w-prose leading-7">{description}</p><FormError message={saving.error}/><div className="form-actions"><Button variant="secondary" disabled={saving.pending} onClick={() => setOpen(false)}>取消</Button><Button variant="danger" disabled={saving.pending} onClick={() => saving.save(() => api.delete(path), () => { setOpen(false); onDeleted?.(); }, path.startsWith('/transactions/') ? '已移入流水回收站，可在财务记账中恢复' : '已删除')}>{saving.pending ? '正在删除…' : '确认删除'}</Button></div></Modal>}</>;
}
export function Pagination({ total, page, pageSize = 20, onChange }: { total: number; page: number; pageSize?: number; onChange: (page: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return <div className="pagination"><span>共 {total} 条{total > 0 ? `，第 ${page} / ${pages} 页` : ''}</span><div className="flex items-center gap-2"><Button variant="secondary" disabled={page <= 1} onClick={() => onChange(page - 1)} aria-label="上一页"><ChevronLeft size={16}/>上一页</Button><Button variant="secondary" disabled={page >= pages} onClick={() => onChange(page + 1)} aria-label="下一页">下一页<ChevronRight size={16}/></Button></div></div>;
}
export function SummaryStrip({ summary, month }: { summary: Summary; month?: string }) {
  return <div className="summary-strip" aria-label={month ? `${month} 收支汇总` : '当前筛选汇总'}><div><span><ArrowDownLeft size={13} aria-hidden="true"/>{month ? '本月收入' : '收入合计'}</span><strong className="income">{money(summary.income)}</strong></div><div><span><ArrowUpRight size={13} aria-hidden="true"/>{month ? '本月支出' : '支出合计'}</span><strong className="expense">{money(summary.expense)}</strong></div><div><span><Scale size={13} aria-hidden="true"/>{month ? '本月结余' : '收支结余'}</span><strong className={summary.balance < 0 ? 'expense' : ''}>{money(summary.balance)}</strong></div></div>;
}
export function Badge({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'success' | 'danger' | 'blue' }) { return <span className={`badge badge-${tone}`}>{children}</span>; }
export function Balance({ value }: { value: number }) { return <span className={`tabular-nums ${value < 0 ? 'income' : ''}`}>{money(value)}{value < 0 && <span className="ml-2 text-xs">预付</span>}</span>; }
