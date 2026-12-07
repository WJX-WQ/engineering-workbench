import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import type { Transaction } from '../../../../shared/types';
import { useResource } from '../../hooks/data';
import { DeleteButton, PageHeader, Panel, ResourceFeedback } from '../../components/ui';
import { TransactionForm, type TransactionSeed } from './TransactionForm';

function positive(value: string | null): number | undefined {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}
export function NewTransactionPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const initial: TransactionSeed = { type: params.get('type') === 'income' ? 'income' : 'expense', project_id: positive(params.get('project_id')), contract_id: positive(params.get('contract_id')) ?? null, supplier_id: positive(params.get('supplier_id')) ?? null, payment_id: positive(params.get('payment_id')) ?? null, amount: positive(params.get('amount')) };
  const backToLedger = params.get('from') === 'ledger' && initial.project_id;
  const back = initial.contract_id ? `/contracts/${initial.contract_id}` : initial.supplier_id ? `/suppliers/${initial.supplier_id}` : backToLedger ? `/projects/${initial.project_id}/ledger` : '/transactions';
  return <><PageHeader title={initial.type === 'income' ? '登记收入' : '登记支出'} description="按实际发生日期记账，保存后自动更新节点与余额。" back={{ to: back, label: initial.contract_id ? '返回合同详情' : initial.supplier_id ? '返回材料商详情' : backToLedger ? '返回项目账本' : '返回财务记账' }}/><Panel className="form-page"><TransactionForm key={params.toString()} initial={initial} onSaved={() => navigate(back)} onCancel={() => navigate(back)}/></Panel></>;
}
export function EditTransactionPage() {
  const { id } = useParams();
  const resource = useResource<Transaction>(`/transactions/${id}`);
  const navigate = useNavigate();
  return <><PageHeader title="修改流水" back={{ to: '/transactions', label: '返回财务记账' }} actions={resource.data && <DeleteButton path={`/transactions/${id}`} title="删除流水" description="流水将移入回收站，并重新计算关联合同、节点与材料商余额。可在财务记账的流水回收站中恢复，确认删除吗？" onDeleted={() => navigate('/transactions')}/>}/><Panel className="form-page">{resource.data ? <TransactionForm key={resource.data.id} initial={resource.data} onSaved={() => navigate('/transactions')} onCancel={() => navigate('/transactions')}/> : <ResourceFeedback resource={resource}/>}</Panel><p className="mt-4 text-sm muted"><Link to="/transactions">查看全部流水</Link></p></>;
}
