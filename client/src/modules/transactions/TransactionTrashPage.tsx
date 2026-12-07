import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ArchiveRestore, RefreshCw, Trash2 } from 'lucide-react';
import type { TransactionTrashEntry, TransactionTrashList } from '../../../../shared/transaction-trash';
import type { Transaction } from '../../../../shared/types';
import { api, query } from '../../api';
import { Attachment } from '../../components/attachments';
import { Badge, Button, EmptyState, FormError, Modal, PageHeader, Pagination, Panel, ResourceFeedback } from '../../components/ui';
import { useResource, useSave } from '../../hooks/data';
import { money } from '../../lib/money';
import './transaction-trash.css';

function timestamp(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString('zh-CN', { hour12: false });
}
function label(name: string | null | undefined, id: number | null, fallback: string): string {
  return id == null ? '未关联' : name || `${fallback} ${id}`;
}

function OriginalTransaction({ entry }: { entry: TransactionTrashEntry }) {
  const row = entry.transaction;
  return <>
    <p className="transaction-trash-confirm">确认原始内容后恢复。这笔流水将重新计入项目收支、合同节点和材料商余额。</p>
    <dl className="transaction-trash-fields" aria-label="删除前的流水内容">
      <div><dt>原流水编号</dt><dd>{entry.transaction_id}</dd></div>
      <div><dt>记账日期</dt><dd>{row.date}</dd></div>
      <div><dt>方向 / 类别</dt><dd>{row.type === 'income' ? '收入' : '支出'} / {row.category}</dd></div>
      <div><dt>金额</dt><dd className={`transaction-trash-amount ${row.type === 'income' ? 'income' : 'expense'}`}>{money(row.amount)}</dd></div>
      <div><dt>原项目</dt><dd>{label(row.project_name, row.project_id, '项目')}</dd></div>
      <div><dt>原合同</dt><dd>{label(row.contract_name, row.contract_id, '合同')}</dd></div>
      <div><dt>原材料商</dt><dd>{row.supplier_name || label(null, row.supplier_id, '材料商')}</dd></div>
      <div><dt>原收付款节点</dt><dd>{label(row.payment_name, row.payment_id, '节点')}</dd></div>
      <div className="transaction-trash-wide"><dt>对方单位</dt><dd>{row.counterparty || '未填写'}</dd></div>
      <div className="transaction-trash-wide"><dt>备注</dt><dd className="transaction-trash-note">{row.note || '未填写'}</dd></div>
      <div><dt>原创建时间</dt><dd><time dateTime={row.created_at}>{timestamp(row.created_at)}</time></dd></div>
      <div><dt>删除时间</dt><dd><time dateTime={entry.deleted_at}>{timestamp(entry.deleted_at)}</time></dd></div>
      <div className="transaction-trash-wide"><dt>原凭证</dt><dd>{row.voucher_url ? <Attachment url={row.voucher_url} kind="voucher"/> : '未上传凭证'}</dd></div>
    </dl>
    <p className="transaction-trash-rule">恢复时会重新核对原关联、节点剩余额度和凭证完整性。条件不满足时保留在回收站中，并显示具体原因。时间按本机时区显示。</p>
  </>;
}

function RestoreDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const detail = useResource<TransactionTrashEntry>(`/transaction-trash/${id}`);
  const saving = useSave();
  return <Modal title="查看并恢复流水" onClose={onClose} busy={saving.pending} wide>
    {!detail.data ? <ResourceFeedback resource={detail}/> : <OriginalTransaction entry={detail.data}/>}
    <FormError message={saving.error}/>
    <div className="form-actions">
      <Button variant="secondary" disabled={saving.pending} onClick={onClose}>取消</Button>
      <Button disabled={saving.pending || !detail.data || !!detail.error} onClick={() => void saving.save(
        () => api.post<Transaction>(`/transaction-trash/${id}/restore`, {}), onClose, '流水已恢复，相关余额已重新计算',
      )}><ArchiveRestore size={15} aria-hidden="true"/>{saving.pending ? '正在恢复…' : '确认恢复流水'}</Button>
    </div>
  </Modal>;
}

export function TransactionTrashPage() {
  const [params, setParams] = useSearchParams();
  const [selected, setSelected] = useState<number>();
  const rawPage = Number(params.get('page') || '1');
  const page = Number.isSafeInteger(rawPage) && rawPage > 0 ? rawPage : 1;
  const pageSize = 20;
  const resource = useResource<TransactionTrashList>(query('/transaction-trash', { page, page_size: pageSize }));
  function changePage(next: number) {
    const updated = new URLSearchParams(params);
    if (next > 1) updated.set('page', String(next)); else updated.delete('page');
    setParams(updated);
  }
  useEffect(() => {
    if (resource.data && page > 1 && resource.data.total <= (page - 1) * pageSize) {
      const last = Math.max(1, Math.ceil(resource.data.total / pageSize));
      const updated = new URLSearchParams(params);
      if (last > 1) updated.set('page', String(last)); else updated.delete('page');
      setParams(updated, { replace: true });
    }
  }, [resource.data, page, params, setParams]);
  return <div className="transaction-trash-page">
    <PageHeader title="流水回收站" icon={Trash2} back={{ to: '/transactions', label: '返回财务记账' }}
      description="查看删除前的内容，确认后恢复原流水。仅显示尚未恢复的记录。"
      actions={<Button variant="secondary" onClick={resource.reload} disabled={resource.loading}><RefreshCw size={15} aria-hidden="true"/>刷新</Button>}/>
    <Panel>
      <p className="transaction-trash-scope">从支持回收站的版本起，删除的流水会保留在此处。恢复沿用原流水编号与原始内容。</p>
      {!resource.data ? <ResourceFeedback resource={resource}/> : !resource.data.items.length ?
        <EmptyState title="回收站中没有流水" description="尚未删除流水，或已有记录均已恢复。" action={<Link className="btn btn-secondary" to="/transactions">返回财务记账</Link>}/> : <>
          <div className="table-wrap transaction-trash-table"><table aria-label="已删除且尚未恢复的流水">
            <thead><tr><th>记账日期 / 原编号</th><th>方向 / 类别</th><th>原项目 / 对方单位</th><th>删除时间</th><th className="numeric">金额</th><th className="text-right">操作</th></tr></thead>
            <tbody>{resource.data.items.map((entry) => {
              const row = entry.transaction;
              return <tr key={entry.id}>
                <td><span className="tabular-nums">{row.date}</span><span className="transaction-trash-subline">流水 {entry.transaction_id}</span></td>
                <td><Badge tone={row.type === 'income' ? 'success' : 'danger'}>{row.type === 'income' ? '收入' : '支出'}</Badge><span className="transaction-trash-subline">{row.category}</span></td>
                <td><strong>{row.project_name || `项目 ${row.project_id}`}</strong><span className="transaction-trash-subline">{row.counterparty || '未填写对方单位'}</span></td>
                <td><time dateTime={entry.deleted_at} className="tabular-nums">{timestamp(entry.deleted_at)}</time></td>
                <td className={`numeric transaction-trash-amount ${row.type === 'income' ? 'income' : 'expense'}`}>{row.type === 'income' ? '+' : '−'}{money(row.amount)}</td>
                <td><div className="row-actions"><Button variant="secondary" onClick={() => setSelected(entry.id)} aria-label={`查看并恢复原流水 ${entry.transaction_id}`}><ArchiveRestore size={15} aria-hidden="true"/>查看并恢复</Button></div></td>
              </tr>;
            })}</tbody>
          </table></div>
          <Pagination total={resource.data.total} page={page} pageSize={pageSize} onChange={changePage}/>
        </>}
    </Panel>
    {selected !== undefined && <RestoreDialog key={selected} id={selected} onClose={() => setSelected(undefined)}/>}
  </div>;
}
