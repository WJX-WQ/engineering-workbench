import { Suspense, lazy, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowDownLeft, ArrowUpRight, ClipboardPenLine, Clock3, LayoutDashboard, PackageSearch } from 'lucide-react';
import type { Dashboard, Transaction } from '../../../../shared/types';
import { useResource } from '../../hooks/data';
import { Button, EmptyState, LoadingState, Modal, PageHeader, Panel, ResourceFeedback, SummaryStrip } from '../../components/ui';
import { money } from '../../lib/money';
import type { TransactionSeed } from '../transactions/TransactionForm';
import { Reminders } from './Reminders';
import { SupplierQuickSearch } from './SupplierQuickSearch';

const LazyTransactionForm = lazy(() => import('../transactions/TransactionForm').then((module) => ({ default: module.TransactionForm })));
function TransactionDialog({ initial, onClose }: { initial?: TransactionSeed; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  return <Modal title={initial?.type === 'income' ? '记一笔收入' : '记一笔支出'} onClose={onClose} busy={busy} wide><Suspense fallback={<LoadingState label="正在打开记账表单…"/>}><LazyTransactionForm initial={initial} onSaved={onClose} onCancel={onClose} onBusyChange={setBusy}/></Suspense></Modal>;
}

export function DashboardPage() {
  const resource = useResource<Dashboard>('/dashboard');
  const [form, setForm] = useState<TransactionSeed | null>(null);
  const data = resource.data;
  useEffect(() => {
    const onCommand = (event: Event) => {
      const command = (event as CustomEvent<{ command?: string }>).detail?.command;
      if (command === 'new') setForm({ type: 'expense' });
      if (command === 'search') document.querySelector<HTMLElement>('[data-desktop-search]')?.focus();
    };
    window.addEventListener('desktop-command', onCommand);
    return () => window.removeEventListener('desktop-command', onCommand);
  }, []);
  return <><PageHeader title="工作台" icon={LayoutDashboard} actions={<><Link className="btn btn-secondary" to="/suppliers/prices"><PackageSearch size={16} aria-hidden="true"/>查材料价格</Link><span className="text-sm muted tabular-nums">{data ? `${data.today} · 本月 ${data.month}` : '工程收支与合同台账'}</span></>}/>{!data ? <Panel><ResourceFeedback resource={resource}/></Panel> : <div className="dashboard-board"><section className="panel dashboard-accounting"><div className="panel-heading"><h2><ClipboardPenLine size={17} aria-hidden="true"/>快捷记账</h2><div className="flex items-center gap-2"><Button variant="secondary" className="income-button" onClick={() => setForm({ type: 'income' })}><ArrowDownLeft size={17}/>记收入</Button><Button onClick={() => setForm({ type: 'expense' })}><ArrowUpRight size={17}/>记支出</Button></div></div><SummaryStrip summary={data.summary} month={data.month}/><div className="recent-heading"><h3><Clock3 size={14} aria-hidden="true"/>最近 5 笔流水</h3><Link to="/transactions">查看全部</Link></div><div className="region-scroll min-h-0">{data.recent_transactions.length ? <div className="table-wrap"><table className="compact-table recent-table"><thead className="sr-only"><tr><th>日期</th><th>收支说明</th><th>金额</th><th>操作</th></tr></thead><tbody>{data.recent_transactions.map((transaction: Transaction) => <tr key={transaction.id}><td className="tabular-nums whitespace-nowrap muted">{transaction.date}</td><td><div className="truncate font-medium" title={`${transaction.project_name || ''} · ${transaction.counterparty || transaction.category}`}>{transaction.counterparty || transaction.category}</div><div className="text-xs muted truncate" title={transaction.project_name}>{transaction.type === 'income' ? '收入' : '支出'} · {transaction.category}{transaction.project_name ? ` · ${transaction.project_name}` : ''}</div></td><td className={`numeric font-semibold ${transaction.type === 'income' ? 'income' : 'expense'}`}>{transaction.type === 'income' ? '+' : '−'}{money(transaction.amount)}</td><td className="text-right"><Button variant="ghost" onClick={() => setForm(transaction)} aria-label={`修改 ${transaction.date} ${transaction.counterparty || transaction.category} 流水`}>修改</Button></td></tr>)}</tbody></table></div> : <EmptyState compact title="本账本还没有流水" description="点击上方“记收入”或“记支出”，登记第一笔实际收支。"/>}</div></section><section className="panel dashboard-reminders"><div className="panel-heading"><h2>合同待办提醒</h2><Link className="text-sm" to="/contracts">合同管理</Link></div><Reminders reminders={data.reminders} today={data.today}/></section><SupplierQuickSearch initialSuppliers={data.suppliers}/></div>}{form && <TransactionDialog initial={form} onClose={() => setForm(null)}/>}</>;
}
