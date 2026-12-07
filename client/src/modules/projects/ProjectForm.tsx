import { useState, type FormEvent } from 'react';
import type { Project } from '../../../../shared/types';
import { api } from '../../api';
import { useSave } from '../../hooks/data';
import { Field, FormActions, FormError } from '../../components/ui';

export function ProjectForm({ initial, onSaved, onCancel }: { initial?: Project; onSaved: () => void; onCancel: () => void }) {
  const [values, setValues] = useState({ name: initial?.name ?? '', location: initial?.location ?? '', status: initial?.status ?? 'active', note: initial?.note ?? '' });
  const saving = useSave();
  function submit(event: FormEvent) {
    event.preventDefault();
    void saving.save(async () => {
      if (!values.name.trim()) throw new Error('请填写项目名称。');
      const body = { ...values, name: values.name.trim() };
      return initial ? api.put(`/projects/${initial.id}`, body) : api.post('/projects', body);
    }, onSaved, initial ? '项目已更新' : '项目已创建，可以开始记账');
  }
  return <form onSubmit={submit}><fieldset disabled={saving.pending}><div className="form-grid"><Field label="项目名称" required className="col-span-full"><input autoFocus required maxLength={150} value={values.name} onChange={(event) => setValues({ ...values, name: event.target.value })} placeholder="例如：办公楼改造工程"/></Field><Field label="项目地点"><input value={values.location} maxLength={300} onChange={(event) => setValues({ ...values, location: event.target.value })}/></Field><Field label="项目状态"><select value={values.status} onChange={(event) => setValues({ ...values, status: event.target.value as Project['status'] })}><option value="active">进行中</option><option value="completed">已完工</option></select></Field><Field label="备注" className="col-span-full"><textarea rows={3} value={values.note} maxLength={2000} onChange={(event) => setValues({ ...values, note: event.target.value })}/></Field></div></fieldset><FormError message={saving.error}/><FormActions pending={saving.pending} onCancel={onCancel} label={initial ? '保存修改' : '创建项目'}/></form>;
}
