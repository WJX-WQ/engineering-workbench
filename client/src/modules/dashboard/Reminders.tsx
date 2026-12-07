import { useId, useState } from 'react';
import { Link } from 'react-router-dom';
import type { Dashboard, Reminder } from '../../../../shared/types';
import { Badge, EmptyState } from '../../components/ui';
import { money } from '../../lib/money';
import { transactionLink } from '../../lib/format';

type ReminderKind = keyof Dashboard['reminders'];
const tabs: { value: ReminderKind; label: string }[] = [{ value: 'expiring', label: '到期合同' }, { value: 'payable', label: '待付款' }, { value: 'receivable', label: '待收款' }];

export function Reminders({ reminders, today }: { reminders: Dashboard['reminders']; today: string }) {
  const [active, setActive] = useState<ReminderKind>('payable');
  const id = useId();
  const items = reminders[active];
  function recordLink(item: Reminder) {
    return transactionLink({ type: item.direction === 'receivable' ? 'income' : 'expense', project_id: item.project_id, contract_id: item.contract_id, supplier_id: item.supplier_id, payment_id: item.payment_id, amount: item.amount });
  }
  return <><div className="reminder-tabs" role="tablist" aria-label="合同提醒类型">{tabs.map((tab, index) => <button type="button" key={tab.value} role="tab" id={`${id}-${tab.value}-tab`} aria-selected={active === tab.value} aria-controls={`${id}-${tab.value}`} tabIndex={active === tab.value ? 0 : -1} onClick={() => setActive(tab.value)} onKeyDown={(event) => { let next = index; if (event.key === 'ArrowRight') next = (index + 1) % tabs.length; else if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length; else if (event.key === 'Home') next = 0; else if (event.key === 'End') next = tabs.length - 1; else return; event.preventDefault(); setActive(tabs[next].value); document.getElementById(`${id}-${tabs[next].value}-tab`)?.focus(); }}><span>{tab.label}</span><span className="tab-count">{reminders[tab.value].length}</span></button>)}</div><div id={`${id}-${active}`} role="tabpanel" aria-labelledby={`${id}-${active}-tab`} tabIndex={0} className="reminder-list region-scroll">{items.length ? items.map((item) => { const overdue = active !== 'expiring' && item.date < today; return <div className="reminder-item" key={`${item.contract_id}-${item.payment_id ?? 'contract'}`}><div className="min-w-0 flex-1"><Link className="font-semibold truncate block" to={`/contracts/${item.contract_id}`} title={item.contract_name}>{item.contract_name}</Link><div className="mt-1 text-xs muted truncate" title={item.counterparty}>{item.counterparty || '未填写对方单位'}</div><div className={`mt-2 text-xs flex flex-wrap items-center gap-2 ${overdue ? 'expense' : 'muted'}`}><span>{active === 'expiring' ? '到期' : '计划'} {item.date}</span><Badge tone={overdue ? 'danger' : active === 'expiring' ? 'blue' : 'neutral'}>{overdue ? '已逾期' : active === 'expiring' ? '30 天内到期' : '7 天内待结'}</Badge></div></div><div className="reminder-action"><strong className={`tabular-nums ${overdue ? 'expense' : ''}`}>{money(item.amount)}</strong>{item.payment_id ? <Link className="btn btn-secondary" to={recordLink(item)}>去记账</Link> : <Link className="text-sm" to={`/contracts/${item.contract_id}`}>查看合同</Link>}</div></div>; }) : <EmptyState compact title={active === 'expiring' ? '暂无临近到期合同' : active === 'payable' ? '暂无待付款提醒' : '暂无待收款提醒'} description={active === 'expiring' ? '履行中合同到期前 30 天会显示在这里。' : '未来 7 天内到期及历史逾期的未结节点会显示在这里。'}/>}</div></>;
}
