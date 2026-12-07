import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import type { Contract, ContractDetail, ContractInput, ListResult, Project, Supplier } from '../../../../shared/types';
import { api } from '../../api';
import { useResource, useSave } from '../../hooks/data';
import { EmptyState, Field, FormActions, FormError, ResourceFeedback } from '../../components/ui';
import { UploadField } from '../../components/attachments';
import { contractStatuses, contractTypes } from '../../lib/labels';
import { businessDate, validDate } from '../../lib/format';
import { moneyInput, parseMoney } from '../../lib/money';

function inputFor(contract: Contract): ContractInput {
  return { number: contract.number, name: contract.name, type: contract.type, counterparty: contract.counterparty, party_a: contract.party_a, party_b: contract.party_b, amount: contract.amount, sign_date: contract.sign_date, start_date: contract.start_date, end_date: contract.end_date, status: contract.status, project_id: contract.project_id, supplier_id: contract.supplier_id, attachment_url: contract.attachment_url, note: contract.note };
}
export function ContractForm({ initial, onSaved, onCancel, projectId, supplierId }: { initial?: Contract; onSaved: () => void; onCancel: () => void; projectId?: number; supplierId?: number }) {
  const projects = useResource<ListResult<Project>>('/projects');
  const suppliers = useResource<ListResult<Supplier>>('/suppliers');
  const existing = useResource<ContractDetail>(initial ? `/contracts/${initial.id}` : null);
  const [values, setValues] = useState<ContractInput>(initial ? inputFor(initial) : { number: '', name: '', type: supplierId ? 'procurement' : 'construction', counterparty: '', party_a: '', party_b: '', amount: 0, sign_date: businessDate(), start_date: businessDate(), end_date: '', status: 'active', project_id: projectId ?? 0, supplier_id: supplierId ?? null, attachment_url: null, note: '' });
  const [amount, setAmount] = useState(moneyInput(initial?.amount));
  const [uploading, setUploading] = useState(false);
  const saving = useSave();
  const set = <K extends keyof ContractInput>(key: K, value: ContractInput[K]) => setValues((current) => ({ ...current, [key]: value }));
  const locked = !!existing.data?.transactions.length;
  function submit(event: FormEvent) {
    event.preventDefault();
    void saving.save(async () => {
      if (!values.project_id) throw new Error('请选择所属项目。');
      if (!values.number.trim() || !values.name.trim() || !values.counterparty.trim()) throw new Error('请填写合同编号、名称和对方单位。');
      if (![values.sign_date, values.start_date, values.end_date].every(validDate)) throw new Error('请填写有效的签订、生效与到期日期。');
      if (values.end_date < values.start_date) throw new Error('到期日期不能早于生效日期。');
      const body: ContractInput = { ...values, number: values.number.trim(), name: values.name.trim(), counterparty: values.counterparty.trim(), amount: parseMoney(amount) };
      return initial ? api.put(`/contracts/${initial.id}`, body) : api.post('/contracts', body);
    }, onSaved, initial ? '合同已更新' : '合同已创建，可继续设置收付款节点');
  }
  if (!projects.data) return <ResourceFeedback resource={projects}/>;
  if (!projects.data.items.length) return <EmptyState title="先创建一个项目" description="合同必须归属一个项目。请先创建项目，再登记合同。" action={<Link to="/projects?create=1" className="btn btn-primary">前往新建项目</Link>}/>;
  if (!suppliers.data) return <ResourceFeedback resource={suppliers}/>;
  if (initial && !existing.data) return <ResourceFeedback resource={existing}/>;
  return <form onSubmit={submit}><fieldset disabled={saving.pending || uploading}><div className="form-grid"><Field label="合同编号" required><input autoFocus required maxLength={100} value={values.number} onChange={(event) => set('number', event.target.value)}/></Field><Field label="合同类型" required><select value={values.type} onChange={(event) => set('type', event.target.value as Contract['type'])}>{Object.entries(contractTypes).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></Field><Field label="合同名称" required className="col-span-full"><input required maxLength={200} value={values.name} onChange={(event) => set('name', event.target.value)}/></Field><Field label="所属项目" required hint={locked ? '已有流水，项目归属不可更改' : undefined}><select required disabled={locked} value={values.project_id || ''} onChange={(event) => set('project_id', Number(event.target.value))}><option value="">请选择项目</option>{projects.data.items.map((project) => <option value={project.id} key={project.id}>{project.name}</option>)}</select></Field><Field label="关联材料商" hint={locked ? '已有流水，材料商关联不可更改' : '采购合同可关联材料商，自动汇入应付账款'}><select value={values.supplier_id ?? ''} disabled={locked} onChange={(event) => { const id = event.target.value ? Number(event.target.value) : null; set('supplier_id', id); const supplier = suppliers.data?.items.find((item) => item.id === id); if (supplier && !values.counterparty) set('counterparty', supplier.name); }}><option value="">不关联材料商</option>{suppliers.data.items.map((supplier) => <option value={supplier.id} key={supplier.id}>{supplier.name}</option>)}</select></Field><Field label="对方单位" required><input required maxLength={200} value={values.counterparty} onChange={(event) => set('counterparty', event.target.value)}/></Field><Field label="合同金额（元）" required hint="最多保留两位小数"><input inputMode="decimal" required maxLength={18} value={amount} placeholder="0.00" onChange={(event) => setAmount(event.target.value)}/></Field><Field label="甲方"><input maxLength={200} value={values.party_a} onChange={(event) => set('party_a', event.target.value)}/></Field><Field label="乙方"><input maxLength={200} value={values.party_b} onChange={(event) => set('party_b', event.target.value)}/></Field><Field label="签订日期" required><input type="date" required value={values.sign_date} onChange={(event) => set('sign_date', event.target.value)}/></Field><Field label="生效日期" required><input type="date" required value={values.start_date} onChange={(event) => set('start_date', event.target.value)}/></Field><Field label="到期日期" required><input type="date" required min={values.start_date || undefined} value={values.end_date} onChange={(event) => set('end_date', event.target.value)}/></Field><Field label="合同状态"><select value={values.status} onChange={(event) => set('status', event.target.value as Contract['status'])}>{Object.entries(contractStatuses).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></Field><Field label="备注" className="col-span-full"><textarea rows={3} maxLength={2000} value={values.note} onChange={(event) => set('note', event.target.value)}/></Field><div className="col-span-full"><UploadField value={values.attachment_url} onChange={(url) => set('attachment_url', url)} kind="contract" onBusy={setUploading}/></div></div></fieldset><FormError message={saving.error}/><FormActions pending={saving.pending} disabled={uploading} onCancel={onCancel} label={initial ? '保存修改' : '创建合同'}/></form>;
}
