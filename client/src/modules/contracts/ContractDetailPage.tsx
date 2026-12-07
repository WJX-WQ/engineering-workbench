import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Plus } from 'lucide-react';
import type { ContractDetail, Payment, Transaction } from '../../../../shared/types';
import { useResource } from '../../hooks/data';
import { Badge, Button, DeleteButton, EmptyState, Modal, PageHeader, Panel, ResourceFeedback } from '../../components/ui';
import { Attachment } from '../../components/attachments';
import { contractStatuses, contractTypes } from '../../lib/labels';
import { money } from '../../lib/money';
import { transactionLink } from '../../lib/format';
import { ContractForm } from './ContractForm';
import { ContractSummaryView } from './ContractComponents';
import { PaymentForm } from './PaymentForm';
import { PaymentsTable } from './PaymentsTable';
import { TransactionTable } from '../transactions/TransactionTable';
import { TransactionDialog } from '../transactions/TransactionForm';

export function ContractDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const resource = useResource<ContractDetail>(`/contracts/${id}`);
  const [editing, setEditing] = useState(false);
  const [paymentOpen, setPaymentOpen] = useState(false);
  const [payment, setPayment] = useState<Payment>();
  const [transaction, setTransaction] = useState<Transaction>();
  const contract = resource.data;
  const recordLink = contract ? transactionLink({ contract_id: contract.id, project_id: contract.project_id, supplier_id: contract.supplier_id, type: contract.type === 'construction' ? 'income' : 'expense' }) : '';
  return <><PageHeader title={contract?.name ?? '合同详情'} back={{ to: '/contracts', label: '返回合同管理' }} description={contract ? `${contract.number} · ${contractTypes[contract.type]}` : undefined} actions={contract && <><Link className="btn btn-primary" to={recordLink}>登记合同流水</Link><Button variant="secondary" onClick={() => setEditing(true)}>编辑合同</Button><DeleteButton path={`/contracts/${contract.id}`} title="删除合同" description="确认删除此合同及全部计划节点吗？已有流水的合同不可删除。" onDeleted={() => navigate('/contracts')}/></>}/>{!contract ? <Panel><ResourceFeedback resource={resource}/></Panel> : <div className="space-y-5"><Panel><div className="detail-heading"><h2>合同概况</h2><Badge tone={contract.status === 'active' ? 'blue' : contract.status === 'completed' ? 'success' : 'neutral'}>{contractStatuses[contract.status]}</Badge></div><dl className="detail-grid"><div><dt>合同金额</dt><dd className="text-lg font-semibold tabular-nums">{money(contract.amount)}</dd></div><div><dt>所属项目</dt><dd><Link to={`/projects/${contract.project_id}/ledger`}>{contract.project_name || `项目 ${contract.project_id}`}</Link></dd></div><div><dt>对方单位</dt><dd>{contract.counterparty}</dd></div><div><dt>关联材料商</dt><dd>{contract.supplier_id ? <Link to={`/suppliers/${contract.supplier_id}`}>{contract.supplier_name || '查看材料商'}</Link> : '未关联'}</dd></div><div><dt>甲方</dt><dd>{contract.party_a || '—'}</dd></div><div><dt>乙方</dt><dd>{contract.party_b || '—'}</dd></div><div><dt>签订日期</dt><dd>{contract.sign_date}</dd></div><div><dt>生效至到期</dt><dd>{contract.start_date} 至 {contract.end_date}</dd></div><div className="col-span-full"><dt>合同扫描件</dt><dd><Attachment url={contract.attachment_url}/></dd></div>{contract.note && <div className="col-span-full"><dt>备注</dt><dd className="whitespace-pre-wrap">{contract.note}</dd></div>}</dl><ContractSummaryView summary={contract.summary}/><p className="table-footnote">已收、已付来自全部关联合同流水；有计划节点时按节点合计计算应收、应付。</p></Panel><Panel title="收付款计划节点" actions={<Button onClick={() => { setPayment(undefined); setPaymentOpen(true); }}><Plus size={16}/>添加节点</Button>}>{contract.payments.length ? <PaymentsTable contract={contract} payments={contract.payments} onEdit={(value) => { setPayment(value); setPaymentOpen(true); }}/> : <EmptyState title="还没有计划节点" description="按合同约定设置首付款、进度款、尾款等计划，首页将提醒临近和逾期事项。" action={<Button variant="secondary" onClick={() => { setPayment(undefined); setPaymentOpen(true); }}>添加第一个节点</Button>}/>}<p className="table-footnote">实际日期与状态由关联流水自动计算；分次结算后，节点保留未结余额。</p></Panel><Panel title="关联流水" actions={<Link to={`/transactions?contract_id=${contract.id}`}>在财务记账中查看</Link>}>{contract.transactions.length ? <TransactionTable items={contract.transactions} onEdit={setTransaction}/> : <EmptyState title="此合同还没有流水" description="登记实际发生的收付款后，合同余额与节点状态会自动更新。" action={<Link className="btn btn-primary" to={recordLink}>登记合同流水</Link>}/>}</Panel></div>}{contract && editing && <Modal title="编辑合同" onClose={() => setEditing(false)} wide><ContractForm initial={contract} onSaved={() => setEditing(false)} onCancel={() => setEditing(false)}/></Modal>}{contract && paymentOpen && <Modal title={payment ? '编辑计划节点' : '添加计划节点'} onClose={() => setPaymentOpen(false)}><PaymentForm contractId={contract.id} initial={payment} defaultDirection={contract.type === 'construction' ? 'receivable' : 'payable'} onSaved={() => setPaymentOpen(false)} onCancel={() => setPaymentOpen(false)}/></Modal>}{transaction && <TransactionDialog initial={transaction} onClose={() => setTransaction(undefined)}/>}</>;
}
