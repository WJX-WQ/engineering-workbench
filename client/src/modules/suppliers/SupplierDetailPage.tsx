import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { FileSpreadsheet, Plus, Star, Tags } from 'lucide-react';
import type { SupplierDetail, Transaction } from '../../../../shared/types';
import { api } from '../../api';
import { useResource, useSave } from '../../hooks/data';
import { Badge, Balance, Button, DeleteButton, EmptyState, FormError, Modal, PageHeader, Panel, ResourceFeedback } from '../../components/ui';
import { supplierStatuses } from '../../lib/labels';
import { money } from '../../lib/money';
import { transactionLink } from '../../lib/format';
import { SupplierForm, supplierInput } from './SupplierForm';
import { ContractsTable } from '../contracts/ContractComponents';
import { TransactionTable } from '../transactions/TransactionTable';
import { TransactionDialog } from '../transactions/TransactionForm';

export function SupplierDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const resource = useResource<SupplierDetail>(`/suppliers/${id}`);
  const [editing, setEditing] = useState(false);
  const [transaction, setTransaction] = useState<Transaction>();
  const saving = useSave();
  const supplier = resource.data;
  return <><PageHeader title={supplier?.name ?? '材料商详情'} back={{ to: '/suppliers', label: '返回材料商' }} description={supplier?.category || undefined} actions={supplier && <><Link className="btn btn-primary" to={transactionLink({ type: 'expense', supplier_id: supplier.id })}>登记付款</Link><Link className="btn btn-secondary" to={`/suppliers/${supplier.id}/statement`}><FileSpreadsheet size={16}/>材料商对账单</Link><Link className="btn btn-secondary" to={`/suppliers/prices?supplier_id=${supplier.id}`}><Tags size={16}/>查看报价</Link><Button variant="secondary" onClick={() => setEditing(true)}>编辑资料</Button><DeleteButton path={`/suppliers/${supplier.id}`} title="删除材料商" description="确认删除此材料商吗？已关联合同或流水的材料商不可删除。" onDeleted={() => navigate('/suppliers')}/></>}/>{!supplier ? <Panel><ResourceFeedback resource={resource}/></Panel> : <div className="space-y-5"><Panel><div className="detail-heading"><h2>合作资料</h2><div className="flex gap-2 items-center"><Badge tone={supplier.status === 'active' ? 'blue' : 'neutral'}>{supplierStatuses[supplier.status]}</Badge><Button variant="ghost" disabled={saving.pending} aria-pressed={!!supplier.is_favorite} onClick={() => saving.save(() => api.put(`/suppliers/${supplier.id}`, { ...supplierInput(supplier), is_favorite: supplier.is_favorite ? 0 : 1 }), () => {}, supplier.is_favorite ? '已取消常用' : '已设为常用')}><Star size={16} className={supplier.is_favorite ? 'favorite-star' : ''} fill={supplier.is_favorite ? 'currentColor' : 'none'}/>{supplier.is_favorite ? '已设为常用' : '设为常用'}</Button></div></div><FormError message={saving.error}/><dl className="detail-grid"><div><dt>供应品类</dt><dd>{supplier.category || '未填写'}</dd></div><div><dt>联系人</dt><dd>{supplier.contact || '—'}</dd></div><div><dt>联系电话</dt><dd>{supplier.phone ? <a href={`tel:${supplier.phone}`}>{supplier.phone}</a> : '—'}</dd></div><div><dt>联系地址</dt><dd>{supplier.address || '—'}</dd></div><div><dt>税号</dt><dd>{supplier.tax_no || '—'}</dd></div><div><dt>银行账号</dt><dd>{supplier.bank_account || '—'}</dd></div>{supplier.note && <div className="col-span-full"><dt>备注</dt><dd className="whitespace-pre-wrap">{supplier.note}</dd></div>}</dl><div className="summary-strip"><div><span>采购合同总额</span><strong>{money(supplier.summary.purchase_total)}</strong></div><div><span>已付款净额</span><strong>{money(supplier.summary.paid_total)}</strong></div><div><span>应付余额</span><strong><Balance value={supplier.summary.payable_balance}/></strong></div></div><p className="table-footnote">应付余额 = 采购合同总额 − 已付款净额（支出减退款）；负数表示预付。</p></Panel><Panel title="关联合同" actions={<Link className="btn btn-secondary" to={`/contracts?supplier_id=${supplier.id}&create=1`}><Plus size={16}/>新建合同</Link>}>{supplier.contracts.length ? <ContractsTable items={supplier.contracts}/> : <EmptyState title="还没有关联合同" description="创建采购合同时关联此材料商，合同金额会计入采购总额。" action={<Link to={`/contracts?supplier_id=${supplier.id}&create=1`}>新建关联合同</Link>}/>}</Panel><Panel title="合作流水" actions={<Link to={`/transactions?supplier_id=${supplier.id}`}>在财务记账中查看</Link>}>{supplier.transactions.length ? <TransactionTable items={supplier.transactions} onEdit={setTransaction}/> : <EmptyState title="还没有合作流水" description="登记付款、预付或退款时关联此材料商，即可追溯每一笔往来。" action={<Link className="btn btn-primary" to={transactionLink({ type: 'expense', supplier_id: supplier.id })}>登记材料商付款</Link>}/>}</Panel></div>}{supplier && editing && <Modal title="编辑材料商" onClose={() => setEditing(false)} wide><SupplierForm initial={supplier} onSaved={() => setEditing(false)} onCancel={() => setEditing(false)}/></Modal>}{transaction && <TransactionDialog initial={transaction} onClose={() => setTransaction(undefined)}/>}</>;
}
