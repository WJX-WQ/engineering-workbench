import { useState, type FormEvent } from 'react';
import type { Direction, Payment } from '../../../../shared/types';
import { api } from '../../api';
import { useSave } from '../../hooks/data';
import { Field, FormActions, FormError } from '../../components/ui';
import { businessDate, validDate } from '../../lib/format';
import { money, moneyInput, parseMoney } from '../../lib/money';
import { paymentStatuses } from '../../lib/labels';

export function PaymentForm({ contractId, initial, defaultDirection, onSaved, onCancel }: { contractId: number; initial?: Payment; defaultDirection: Direction; onSaved: () => void; onCancel: () => void }) {
  const [name, setName] = useState(initial?.name ?? '');
  const [direction, setDirection] = useState<Direction>(initial?.direction ?? defaultDirection);
  const [amount, setAmount] = useState(moneyInput(initial?.amount));
  const [plannedDate, setPlannedDate] = useState(initial?.planned_date ?? businessDate());
  const saving = useSave();
  function submit(event: FormEvent) {
    event.preventDefault();
    void saving.save(async () => {
      const cents = parseMoney(amount);
      if (initial && cents < initial.settled_amount) throw new Error(`计划金额不能低于已结算金额 ${money(initial.settled_amount)}。`);
      if (!validDate(plannedDate)) throw new Error('请选择有效的计划日期。');
      const body = { name: name.trim(), direction, amount: cents, planned_date: plannedDate };
      return initial ? api.put(`/payments/${initial.id}`, body) : api.post(`/contracts/${contractId}/payments`, body);
    }, onSaved, initial ? '计划节点已更新' : '计划节点已添加');
  }
  return <form onSubmit={submit}><fieldset disabled={saving.pending}><div className="form-grid"><Field label="节点名称" className="col-span-full"><input autoFocus maxLength={150} value={name} placeholder="例如：首付款、进度款、尾款" onChange={(event) => setName(event.target.value)}/></Field><Field label="收付方向" required hint={initial?.settled_amount ? '已有流水，不能更改收付方向' : undefined}><select disabled={!!initial?.settled_amount} value={direction} onChange={(event) => setDirection(event.target.value as Direction)}><option value="receivable">应收款</option><option value="payable">应付款</option></select></Field><Field label="计划日期" required><input type="date" required value={plannedDate} onChange={(event) => setPlannedDate(event.target.value)}/></Field><Field label="计划金额（元）" required className="col-span-full"><input inputMode="decimal" required maxLength={18} value={amount} placeholder="0.00" onChange={(event) => setAmount(event.target.value)}/></Field></div>{initial && <div className="derived-note mt-4">已结算 {money(initial.settled_amount)} · {paymentStatuses[initial.status]} · 实际结清日期：{initial.actual_date || '尚未结清'}<br/>结算金额、状态与实际日期由关联流水自动计算。</div>}</fieldset><FormError message={saving.error}/><FormActions pending={saving.pending} onCancel={onCancel} label={initial ? '保存节点' : '添加节点'}/></form>;
}
