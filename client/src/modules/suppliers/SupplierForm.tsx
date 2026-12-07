import { useState, type FormEvent } from 'react';
import type { Supplier, SupplierInput } from '../../../../shared/types';
import { api } from '../../api';
import { useSave } from '../../hooks/data';
import { Field, FormActions, FormError } from '../../components/ui';

export function supplierInput(supplier: Supplier): SupplierInput {
  return { name: supplier.name, category: supplier.category, contact: supplier.contact, phone: supplier.phone, address: supplier.address, tax_no: supplier.tax_no, bank_account: supplier.bank_account, status: supplier.status, note: supplier.note, is_favorite: supplier.is_favorite };
}
export function SupplierForm({ initial, onSaved, onCancel }: { initial?: Supplier; onSaved: () => void; onCancel: () => void }) {
  const [values, setValues] = useState<SupplierInput>(initial ? supplierInput(initial) : { name: '', category: '', contact: '', phone: '', address: '', tax_no: '', bank_account: '', status: 'active', note: '', is_favorite: 0 });
  const saving = useSave();
  const set = <K extends keyof SupplierInput>(key: K, value: SupplierInput[K]) => setValues((current) => ({ ...current, [key]: value }));
  function submit(event: FormEvent) {
    event.preventDefault();
    void saving.save(async () => {
      if (!values.name.trim()) throw new Error('请填写材料商名称。');
      const body = { ...values, name: values.name.trim(), category: values.category.replace(/，/g, ',').split(',').map((value) => value.trim()).filter(Boolean).join(',') };
      return initial ? api.put(`/suppliers/${initial.id}`, body) : api.post('/suppliers', body);
    }, onSaved, initial ? '材料商已更新' : '材料商已创建');
  }
  return <form onSubmit={submit}><fieldset disabled={saving.pending}><div className="form-grid"><Field label="材料商名称" required><input autoFocus required maxLength={150} value={values.name} onChange={(event) => set('name', event.target.value)}/></Field><Field label="供应品类" hint="多个品类用逗号分隔，如：钢材,水泥"><input value={values.category} maxLength={300} onChange={(event) => set('category', event.target.value)}/></Field><Field label="联系人"><input value={values.contact} maxLength={100} onChange={(event) => set('contact', event.target.value)}/></Field><Field label="联系电话"><input type="tel" value={values.phone} maxLength={60} onChange={(event) => set('phone', event.target.value)}/></Field><Field label="联系地址" className="col-span-full"><input value={values.address} maxLength={500} onChange={(event) => set('address', event.target.value)}/></Field><Field label="税号"><input value={values.tax_no} maxLength={100} onChange={(event) => set('tax_no', event.target.value)}/></Field><Field label="银行账号"><input value={values.bank_account} maxLength={150} onChange={(event) => set('bank_account', event.target.value)}/></Field><Field label="合作状态"><select value={values.status} onChange={(event) => set('status', event.target.value as SupplierInput['status'])}><option value="active">合作中</option><option value="paused">暂停合作</option></select></Field><div className="flex items-center"><label className="checkbox-label"><input type="checkbox" checked={!!values.is_favorite} onChange={(event) => set('is_favorite', event.target.checked ? 1 : 0)}/>设为常用材料商</label></div><Field label="备注" className="col-span-full"><textarea rows={3} maxLength={2000} value={values.note} onChange={(event) => set('note', event.target.value)}/></Field></div></fieldset><FormError message={saving.error}/><FormActions pending={saving.pending} onCancel={onCancel} label={initial ? '保存修改' : '创建材料商'}/></form>;
}
