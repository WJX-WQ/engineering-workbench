import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { Download, FileSpreadsheet, RefreshCw } from 'lucide-react';
import type { ListResult, Project } from '../../../../shared/types';
import type { SupplierStatement } from '../../../../shared/supplier-statement';
import { errorMessage, query } from '../../api';
import { useData, useResource } from '../../hooks/data';
import { Badge, Balance, Button, EmptyState, Field, FormError, PageHeader, Pagination, Panel, ResourceFeedback } from '../../components/ui';
import { money } from '../../lib/money';
import { invokeNative, isTauriDesktop } from '../../native';
import './supplier-statement.css';

function localToday() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}
export function SupplierStatementPage() {
  const { id } = useParams();
  const [params, setParams] = useSearchParams();
  const [today] = useState(localToday);
  const start = params.get('start_date') ?? `${today.slice(0, 7)}-01`;
  const end = params.get('end_date') ?? today;
  const project = params.get('project_id') ?? '';
  const [draft, setDraft] = useState({ start, end, project });
  const [page, setPage] = useState(1);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [exporting, setExporting] = useState(false);
  const activeExport = useRef(false);
  const { notify } = useData();
  const resource = useResource<SupplierStatement>(query(`/suppliers/${id}/statement`, { start_date: start, end_date: end, project_id: project || null }));
  const projects = useResource<ListResult<Project>>('/projects');
  const report = resource.data;
  const pageSize = 20;
  useEffect(() => { setDraft({ start, end, project }); setPage(1); setError(''); setSaved(''); }, [start, end, project, id]);
  useEffect(() => { if (report) setPage((value) => Math.min(value, Math.max(1, Math.ceil(report.rows.length / pageSize)))); }, [report]);
  function apply(event: FormEvent) {
    event.preventDefault();
    if (draft.start > draft.end) { setError('开始日期不能晚于结束日期，请调整后查询。'); return; }
    setError(''); setSaved(''); setPage(1);
    const next = new URLSearchParams({ start_date: draft.start, end_date: draft.end });
    if (draft.project) next.set('project_id', draft.project);
    setParams(next);
  }
  async function exportWorkbook() {
    if (!report || activeExport.current) return;
    activeExport.current = true; setExporting(true); setError(''); setSaved('');
    try {
      const result = await invokeNative<{ cancelled: boolean; path?: string }>('export_supplier_statement', {
        supplierId: report.supplier.id, startDate: report.filters.start_date, endDate: report.filters.end_date, projectId: report.filters.project_id,
      });
      if (result.cancelled) notify('已取消导出');
      else { setSaved(`对账单已保存：${result.path ?? ''}`); notify('Excel 对账单已导出'); }
    } catch (failure) { setError(errorMessage(failure)); }
    finally { activeExport.current = false; setExporting(false); }
  }
  const visible = report?.rows.slice((page - 1) * pageSize, page * pageSize) ?? [];
  return <>
    <PageHeader title={report ? `${report.supplier.name} · 对账单` : '材料商对账单'} icon={FileSpreadsheet} back={{ to: `/suppliers/${id}`, label: '返回材料商详情' }} description="按期间核对采购合同、实际付款和退款，查看逐笔欠款余额。" actions={<>
      <Button variant="secondary" disabled={resource.loading || exporting} onClick={resource.reload}><RefreshCw size={16} aria-hidden="true"/>重新核对</Button>
      <Button disabled={!report || exporting || !isTauriDesktop()} onClick={() => void exportWorkbook()}><Download size={16} aria-hidden="true"/>{exporting ? '正在导出…' : '导出 Excel'}</Button>
    </>}/>
    <Panel>
      <form className="filter-bar statement-filters" onSubmit={apply}>
        <Field label="开始日期" required><input type="date" required value={draft.start} max={draft.end || undefined} disabled={exporting} onChange={(event) => setDraft({ ...draft, start: event.target.value })}/></Field>
        <Field label="结束日期" required><input type="date" required value={draft.end} min={draft.start || undefined} disabled={exporting} onChange={(event) => setDraft({ ...draft, end: event.target.value })}/></Field>
        <Field label="所属项目"><select value={draft.project} disabled={exporting || projects.loading} onChange={(event) => setDraft({ ...draft, project: event.target.value })}><option value="">全部项目</option>{projects.data?.items.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
        <Button type="submit" variant="secondary" disabled={exporting}>查询对账单</Button>
      </form>
      {projects.error && <div className="inline-error" role="alert">项目筛选项加载失败。<Button variant="ghost" onClick={projects.reload}>重新加载项目</Button></div>}
      <FormError message={error}/>
      {saved && <p className="scope-note statement-result" role="status">{saved}</p>}
      {!isTauriDesktop() && <p className="scope-note">Excel 文件导出请使用桌面程序。</p>}
      {!report ? <ResourceFeedback resource={resource}/> : <>
        <div className="statement-period"><strong>{report.filters.start_date} 至 {report.filters.end_date}</strong><span>{report.filters.project_name || '全部项目'}</span><span>单位：元</span></div>
        <dl className="statement-summary" aria-label="对账汇总">
          <div><dt>期初欠款</dt><dd><Balance value={report.summary.opening_balance}/></dd></div>
          <div><dt>本期采购</dt><dd>{money(report.summary.purchase_total)}</dd></div>
          <div><dt>本期付款</dt><dd>{money(report.summary.payment_total)}</dd></div>
          <div><dt>本期退款</dt><dd>{money(report.summary.refund_total)}</dd></div>
          <div><dt>期末欠款</dt><dd><Balance value={report.summary.closing_balance}/></dd></div>
        </dl>
        <p className="scope-note statement-scope">{report.scope_note}</p>
        {!report.rows.length ? <EmptyState title="本期没有对账明细" description="期初与期末余额仍会保留；可调整期间或项目后重新查询。"/> : <>
          <div className="table-wrap"><table className="statement-table"><caption className="sr-only">材料商期间采购、付款、退款和逐笔欠款余额</caption><thead><tr><th>日期 / 业务</th><th>项目 / 合同</th><th>摘要</th><th className="numeric">采购</th><th className="numeric">付款</th><th className="numeric">退款</th><th className="numeric">欠款余额</th><th>追查</th></tr></thead><tbody>
            {visible.map((row) => <tr key={`${row.event_type}-${row.id}`}><td><div className="tabular-nums whitespace-nowrap">{row.date}</div><div className="mt-1"><Badge tone={row.event_type === 'purchase' ? 'blue' : row.event_type === 'refund' ? 'success' : 'neutral'}>{({ purchase: '采购合同', payment: '实际付款', refund: '实际退款' })[row.event_type]}</Badge></div></td><td><div>{row.project_name || '—'}</div><div className="muted text-xs mt-1">{[row.contract_number, row.contract_name].filter(Boolean).join(' · ') || '未关联合同'}</div></td><td><div className="note-cell">{row.description || '—'}</div></td><td className="numeric">{row.purchase_amount ? money(row.purchase_amount) : '—'}</td><td className="numeric">{row.payment_amount ? money(row.payment_amount) : '—'}</td><td className="numeric">{row.refund_amount ? money(row.refund_amount) : '—'}</td><td className="numeric"><Balance value={row.balance}/></td><td>{row.transaction_id ? <Link to={`/transactions/${row.transaction_id}/edit`}>查看流水</Link> : row.contract_id ? <Link to={`/contracts/${row.contract_id}`}>查看合同</Link> : '—'}</td></tr>)}
          </tbody></table></div>
          <Pagination total={report.rows.length} page={page} pageSize={pageSize} onChange={setPage}/>
          <p className="scope-note">汇总和 Excel 包含当前期间的全部 {report.rows.length} 条明细。</p>
        </>}
      </>}
    </Panel>
  </>;
}
