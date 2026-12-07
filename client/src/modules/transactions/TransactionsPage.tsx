import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Plus, Trash2, WalletCards } from 'lucide-react';
import { categories, type ListResult, type Project, type Transaction, type TransactionList } from '../../../../shared/types';
import { query } from '../../api';
import { useResource } from '../../hooks/data';
import { Button, EmptyState, Field, PageHeader, Pagination, Panel, ResourceFeedback, SummaryStrip } from '../../components/ui';
import { TransactionDialog } from './TransactionForm';
import { TransactionTable } from './TransactionTable';

export function TransactionsPage() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const [editing, setEditing] = useState<Transaction>();
  const projects = useResource<ListResult<Project>>('/projects');
  const page = Math.max(1, Math.trunc(Number(params.get('page')) || 1));
  const pageSize = 20;
  const filters = { project_id: params.get('project_id'), category: params.get('category'), month: params.get('month'), type: params.get('type'), contract_id: params.get('contract_id'), supplier_id: params.get('supplier_id'), payment_id: params.get('payment_id') };
  const resource = useResource<TransactionList>(query('/transactions', { ...filters, page, page_size: pageSize }));
  useEffect(() => {
    const onCommand = (event: Event) => {
      const command = (event as CustomEvent<{ command?: string }>).detail?.command;
      if (command === 'new') navigate('/transactions/new?type=expense');
      if (command === 'search') document.querySelector<HTMLElement>('[data-desktop-search]')?.focus();
    };
    window.addEventListener('desktop-command', onCommand);
    return () => window.removeEventListener('desktop-command', onCommand);
  }, [navigate]);
  function patch(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value); else next.delete(key);
    if (key !== 'page') next.delete('page');
    setParams(next);
  }
  useEffect(() => {
    if (resource.data && page > 1 && resource.data.total <= (page - 1) * pageSize) patch('page', String(Math.max(1, Math.ceil(resource.data.total / pageSize))));
  }, [resource.data]);
  const filtered = Object.values(filters).some(Boolean);
  const linked = filters.contract_id || filters.supplier_id || filters.payment_id;
  return <><PageHeader title="财务记账" icon={WalletCards} description="统一登记、修改收支和管理凭证，支持跨项目筛选；项目全周期分析请查看项目账本。" actions={<><Link className="btn btn-secondary" to="/transactions/trash"><Trash2 size={16}/>流水回收站</Link><Link className="btn btn-secondary" to="/transactions/new?type=income"><Plus size={16}/>记收入</Link><Link className="btn btn-primary" to="/transactions/new?type=expense"><Plus size={16}/>记支出</Link></>}/><Panel><div className="filter-bar"><Field label="所属项目"><select data-desktop-search value={filters.project_id ?? ''} onChange={(event) => patch('project_id', event.target.value)}><option value="">全部项目</option>{projects.data?.items.map((project) => <option value={project.id} key={project.id}>{project.name}</option>)}</select></Field><Field label="收支类别"><select value={filters.category ?? ''} onChange={(event) => patch('category', event.target.value)}><option value="">全部类别</option>{categories.map((category) => <option key={category}>{category}</option>)}</select></Field><Field label="记账月份"><input type="month" value={filters.month ?? ''} onChange={(event) => patch('month', event.target.value)}/></Field><Field label="收支方向"><select value={filters.type ?? ''} onChange={(event) => patch('type', event.target.value)}><option value="">全部方向</option><option value="income">收入</option><option value="expense">支出</option></select></Field>{filtered && <Button variant="ghost" onClick={() => setParams({})}>清除筛选</Button>}</div>{projects.error && <div className="inline-error" role="alert">项目筛选项加载失败。<Button variant="ghost" onClick={projects.reload}>重试</Button></div>}{linked && <div className="scope-note">当前仅显示{filters.contract_id ? '指定合同' : filters.supplier_id ? '指定材料商' : '指定节点'}的关联流水。<Button variant="ghost" onClick={() => { const next = new URLSearchParams(params); ['contract_id', 'supplier_id', 'payment_id', 'page'].forEach((key) => next.delete(key)); setParams(next); }}>清除关联筛选</Button></div>}{!resource.data ? <ResourceFeedback resource={resource}/> : <><SummaryStrip summary={resource.data.summary}/>{!resource.data.items.length ? <EmptyState title={filtered ? '没有符合条件的流水' : '还没有收支记录'} description={filtered ? '调整项目、类别或月份后再查看。' : '先创建项目，再登记真实发生的收入或支出。'} action={filtered ? <Button variant="secondary" onClick={() => setParams({})}>清除筛选</Button> : <Link className="btn btn-primary" to="/transactions/new?type=expense">登记第一笔流水</Link>}/> : <TransactionTable items={resource.data.items} onEdit={setEditing}/>}<Pagination total={resource.data.total} page={page} pageSize={pageSize} onChange={(value) => patch('page', String(value))}/></>}</Panel>{editing && <TransactionDialog initial={editing} onClose={() => setEditing(undefined)}/>}</>;
}
