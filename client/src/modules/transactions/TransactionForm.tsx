import { useEffect, useId, useLayoutEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { categories, type Contract, type ContractDetail, type ListResult, type Payment, type Project, type Supplier, type Transaction, type TransactionInput, type TransactionType } from '../../../../shared/types';
import { api } from '../../api';
import { useResource, useSave } from '../../hooks/data';
import { Button, EmptyState, Field, FormActions, FormError, Modal, ResourceFeedback } from '../../components/ui';
import { UploadField } from '../../components/attachments';
import { businessDate, validDate } from '../../lib/format';
import { money, moneyInput, parseMoney } from '../../lib/money';
import { paymentStatuses } from '../../lib/labels';

export type TransactionSeed = Partial<TransactionInput> & { id?: number };
interface Props { initial?: TransactionSeed; onSaved: () => void; onCancel: () => void; onBusyChange?: (busy: boolean) => void }

export function TransactionForm({ initial, onSaved, onCancel, onBusyChange }: Props) {
  const projects = useResource<ListResult<Project>>('/projects');
  const contracts = useResource<ListResult<Contract>>('/contracts');
  const suppliers = useResource<ListResult<Supplier>>('/suppliers');
  const [type, setType] = useState<TransactionType>(initial?.type ?? 'expense');
  const [date, setDate] = useState(initial?.date ?? businessDate());
  const [amount, setAmount] = useState(moneyInput(initial?.amount));
  const [category, setCategory] = useState<TransactionInput['category']>(initial?.category ?? '工程款');
  const [projectId, setProjectId] = useState(String(initial?.project_id ?? ''));
  const [contractId, setContractId] = useState(String(initial?.contract_id ?? ''));
  const [supplierId, setSupplierId] = useState(String(initial?.supplier_id ?? ''));
  const [paymentId, setPaymentId] = useState(String(initial?.payment_id ?? ''));
  const [counterparty, setCounterparty] = useState(initial?.counterparty ?? '');
  const [note, setNote] = useState(initial?.note ?? '');
  const [voucher, setVoucher] = useState(initial?.voucher_url ?? null);
  const [uploading, setUploading] = useState(false);
  const detail = useResource<ContractDetail>(contractId ? `/contracts/${contractId}` : null);
  const saving = useSave();
  const busy = saving.pending || uploading;
  useLayoutEffect(() => { onBusyChange?.(busy); }, [onBusyChange, busy]);
  const typeName = useId();
  const direction = type === 'income' ? 'receivable' : 'payable';
  const available = (payment: Payment) => payment.remaining_amount + (initial?.id && initial.payment_id === payment.id ? initial.amount ?? 0 : 0);

  useEffect(() => {
    const contract = detail.data;
    if (!contract) return;
    setProjectId(String(contract.project_id));
    if (contract.supplier_id) setSupplierId(String(contract.supplier_id));
    if (paymentId) {
      const payment = contract.payments.find((item) => item.id === Number(paymentId));
      if (!payment || payment.direction !== direction) setPaymentId('');
      else if (initial?.amount === undefined && !amount) setAmount(moneyInput(available(payment)));
    }
  }, [detail.data, direction, paymentId]);

  function chooseContract(value: string) {
    setContractId(value);
    setPaymentId('');
    const contract = contracts.data?.items.find((item) => item.id === Number(value));
    if (contract) {
      setProjectId(String(contract.project_id));
      setSupplierId(String(contract.supplier_id ?? ''));
      setCounterparty(contract.counterparty);
    }
  }
  function choosePayment(value: string) {
    setPaymentId(value);
    const payment = detail.data?.payments.find((item) => item.id === Number(value));
    if (payment) setAmount(moneyInput(available(payment)));
  }
  function chooseType(value: TransactionType) {
    if (value !== type) setPaymentId('');
    setType(value);
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    void saving.save(async () => {
      if (!validDate(date)) throw new Error('请选择有效的记账日期。');
      if (!projectId) throw new Error('请选择所属项目。');
      const cents = parseMoney(amount);
      if (contractId && !detail.data) throw new Error('合同信息尚未加载，请稍后重试。');
      if (paymentId) {
        const payment = detail.data?.payments.find((item) => item.id === Number(paymentId));
        if (!payment || payment.direction !== direction) throw new Error('收付款节点与当前收支方向不符，请重新选择。');
        if (cents > available(payment)) throw new Error(`金额不能超过该节点本次可记账金额 ${money(available(payment))}。`);
      }
      const body: TransactionInput = { date, type, amount: cents, category, project_id: Number(projectId), contract_id: contractId ? Number(contractId) : null, supplier_id: supplierId ? Number(supplierId) : null, payment_id: paymentId ? Number(paymentId) : null, counterparty: counterparty.trim(), note: note.trim(), voucher_url: voucher };
      return initial?.id ? api.put<Transaction>(`/transactions/${initial.id}`, body) : api.post<Transaction>('/transactions', body);
    }, onSaved, initial?.id ? '流水已更新，相关汇总已刷新' : '记账成功，相关汇总已刷新');
  }

  if (!projects.data) return <ResourceFeedback resource={projects}/>;
  if (!projects.data.items.length) return <EmptyState title="先创建一个项目" description="每一笔收支都必须归属项目。项目创建后即可登记收入或支出。" action={<Link className="btn btn-primary" to="/projects?create=1">前往新建项目</Link>}/>;
  if (!contracts.data) return <ResourceFeedback resource={contracts}/>;
  if (!suppliers.data) return <ResourceFeedback resource={suppliers}/>;
  const selectedPayment = detail.data?.payments.find((item) => item.id === Number(paymentId));
  const matchingPayments = detail.data?.payments.filter((payment) => payment.direction === direction && (available(payment) > 0 || payment.id === Number(paymentId))) ?? [];
  return <form onSubmit={submit}><fieldset disabled={saving.pending || uploading}><div className="transaction-form-layout"><div className="form-grid transaction-entry-fields"><div className="col-span-full"><span className="field-label">收支方向</span><div className="direction-switch mt-2"><label className={type === 'income' ? 'selected income-choice' : ''}><input type="radio" name={typeName} value="income" checked={type === 'income'} onChange={() => chooseType('income')}/>收入</label><label className={type === 'expense' ? 'selected expense-choice' : ''}><input type="radio" name={typeName} value="expense" checked={type === 'expense'} onChange={() => chooseType('expense')}/>支出</label></div></div><Field label="记账日期" required><input type="date" required value={date} onChange={(event) => setDate(event.target.value)}/></Field><Field label="金额（元）" required hint={selectedPayment ? `本次可记账 ${money(available(selectedPayment))}${initial?.payment_id === selectedPayment.id ? '（已含原流水金额）' : ''}` : '最多两位小数，输入实际发生金额'}><input autoFocus inputMode="decimal" required placeholder="0.00" value={amount} onChange={(event) => setAmount(event.target.value)} maxLength={18}/></Field><Field label="收支类别" required><select value={category} onChange={(event) => setCategory(event.target.value as TransactionInput['category'])}>{categories.map((value) => <option key={value}>{value}</option>)}</select></Field><Field label="所属项目" required hint={contractId ? '已随关联合同同步' : undefined}><select required disabled={!!contractId} value={projectId} onChange={(event) => setProjectId(event.target.value)}><option value="">请选择项目</option>{projects.data.items.map((project) => <option key={project.id} value={project.id}>{project.name}{project.status === 'completed' ? '（已完工）' : ''}</option>)}</select></Field><Field label="关联合同" className="col-span-full" hint="选择合同会同步项目与材料商；更换合同会清除原节点。"><select value={contractId} onChange={(event) => chooseContract(event.target.value)}><option value="">不关联合同</option>{contracts.data.items.map((contract) => <option key={contract.id} value={contract.id}>{contract.number} · {contract.name}{contract.project_name ? ` / ${contract.project_name}` : ''}</option>)}</select></Field>{contractId && <div className="col-span-full">{!detail.data ? <ResourceFeedback resource={detail}/> : <Field label={type === 'income' ? '关联收款节点' : '关联付款节点'} hint={matchingPayments.length ? '可分多次结算，累计金额不能超过节点计划。' : `合同暂无可用的${type === 'income' ? '收款' : '付款'}节点，可不选节点直接记账。`}><select value={paymentId} onChange={(event) => choosePayment(event.target.value)}><option value="">不关联节点</option>{matchingPayments.map((payment) => <option key={payment.id} value={payment.id}>{payment.name || '未命名节点'} · {payment.planned_date} · 可记 {money(available(payment))} · {paymentStatuses[payment.status]}</option>)}</select></Field>}</div>}<Field label="关联材料商" hint={detail.data?.supplier_id ? '该合同的材料商已自动关联' : '材料款、预付或退款均可关联材料商'}><select disabled={!!detail.data?.supplier_id} value={supplierId} onChange={(event) => { setSupplierId(event.target.value); const supplier = suppliers.data?.items.find((item) => item.id === Number(event.target.value)); if (supplier && !counterparty) setCounterparty(supplier.name); }}><option value="">不关联材料商</option>{suppliers.data.items.map((supplier) => <option key={supplier.id} value={supplier.id}>{supplier.name}</option>)}</select></Field><Field label="对方单位 / 个人"><input maxLength={200} value={counterparty} onChange={(event) => setCounterparty(event.target.value)}/></Field></div><div className="form-grid transaction-support-fields"><Field label="备注" className="col-span-full"><textarea rows={3} maxLength={2000} placeholder="用途、批次或其他说明" value={note} onChange={(event) => setNote(event.target.value)}/></Field><div className="col-span-full"><UploadField value={voucher} onChange={setVoucher} kind="voucher" onBusy={setUploading}/></div></div></div></fieldset><FormError message={saving.error}/><FormActions pending={saving.pending} disabled={uploading || (!!contractId && !detail.data)} onCancel={onCancel} label={initial?.id ? '保存修改' : type === 'income' ? '保存收入' : '保存支出'}/></form>;
}

export function TransactionDialog({ initial, onClose }: { initial?: TransactionSeed; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  return <Modal title={initial?.id ? '修改流水' : initial?.type === 'income' ? '记一笔收入' : '记一笔支出'} onClose={onClose} busy={busy} wide><TransactionForm initial={initial} onSaved={onClose} onCancel={onClose} onBusyChange={setBusy}/></Modal>;
}
