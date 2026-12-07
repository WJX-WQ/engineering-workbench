import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Plus, Search, Star, Tags } from 'lucide-react';
import type { ListResult, Supplier } from '../../../../shared/types';
import { api, query } from '../../api';
import { useDebounced, useResource, useSave } from '../../hooks/data';
import { Badge, Balance, Button, DeleteButton, EmptyState, Field, FormError, Modal, PageHeader, Panel, ResourceFeedback } from '../../components/ui';
import { supplierStatuses } from '../../lib/labels';
import { SupplierForm, supplierInput } from './SupplierForm';

export function SuppliersPage() {
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const [favorite, setFavorite] = useState(false);
  const [status, setStatus] = useState('');
  const q = useDebounced(search);
  const resource = useResource<ListResult<Supplier>>(query('/suppliers', { q, favorite: favorite ? 1 : '', status }));
  const [editing, setEditing] = useState<Supplier>();
  const [open, setOpen] = useState(params.has('create'));
  const saving = useSave();
  useEffect(() => { if (params.has('create')) { setEditing(undefined); setOpen(true); } }, [params]);
  useEffect(() => {
    const onCommand = (event: Event) => {
      const command = (event as CustomEvent<{ command?: string }>).detail?.command;
      if (command === 'new') { setEditing(undefined); setOpen(true); }
      if (command === 'search') document.querySelector<HTMLElement>('[data-desktop-search]')?.focus();
    };
    window.addEventListener('desktop-command', onCommand);
    return () => window.removeEventListener('desktop-command', onCommand);
  }, []);
  const close = () => { setOpen(false); if (params.has('create')) { const next = new URLSearchParams(params); next.delete('create'); setParams(next, { replace: true }); } };
  return <><PageHeader title="材料商" description="维护合作资料，查看采购合同、付款与应付余额。" actions={<div className="flex flex-wrap items-center gap-2"><Link className="btn btn-secondary" to="/suppliers/prices"><Tags size={16}/>材料价格目录</Link><Button onClick={() => { setEditing(undefined); setOpen(true); }}><Plus size={17}/>新建材料商</Button></div>}/><Panel><div className="filter-bar"><Field label="名称或品类"><span className="search-input"><Search size={16}/><input data-desktop-search type="search" placeholder="搜索材料商名称、钢材等品类" value={search} onChange={(event) => setSearch(event.target.value)}/></span></Field><Field label="合作状态"><select value={status} onChange={(event) => setStatus(event.target.value)}><option value="">全部状态</option><option value="active">合作中</option><option value="paused">暂停合作</option></select></Field><label className="checkbox-label filter-checkbox"><input type="checkbox" checked={favorite} onChange={(event) => setFavorite(event.target.checked)}/>只看常用</label>{(search || favorite || status) && <Button variant="ghost" onClick={() => { setSearch(''); setFavorite(false); setStatus(''); }}>清除筛选</Button>}</div><FormError message={saving.error}/>{!resource.data ? <ResourceFeedback resource={resource}/> : !resource.data.items.length ? <EmptyState title={q || favorite || status ? '没有符合条件的材料商' : '还没有材料商'} description={q || favorite || status ? '试试其他名称或品类，或清除筛选。' : '录入名称与供应品类后，即可在合同和记账中直接关联。'} action={q || favorite || status ? undefined : <Button onClick={() => { setEditing(undefined); setOpen(true); }}>新建材料商</Button>}/> : <><div className="table-wrap"><table><thead><tr><th className="w-16">常用</th><th>材料商名称 / 品类</th><th>联系人</th><th>联系电话</th><th>状态</th><th className="numeric">应付余额</th><th className="text-right">操作</th></tr></thead><tbody>{resource.data.items.map((supplier) => <tr key={supplier.id}><td><Button variant="ghost" disabled={saving.pending} onClick={() => saving.save(() => api.put(`/suppliers/${supplier.id}`, { ...supplierInput(supplier), is_favorite: supplier.is_favorite ? 0 : 1 }), () => {}, supplier.is_favorite ? '已取消常用' : '已设为常用')} aria-label={`${supplier.is_favorite ? '取消常用' : '设为常用'}：${supplier.name}`} aria-pressed={!!supplier.is_favorite}><Star size={17} className={supplier.is_favorite ? 'favorite-star' : ''} fill={supplier.is_favorite ? 'currentColor' : 'none'}/></Button></td><td><Link className="font-semibold" to={`/suppliers/${supplier.id}`}>{supplier.name}</Link><div className="muted text-xs mt-1">{supplier.category || '未填写品类'}</div></td><td>{supplier.contact || '—'}</td><td>{supplier.phone ? <a href={`tel:${supplier.phone}`}>{supplier.phone}</a> : '—'}</td><td><Badge tone={supplier.status === 'active' ? 'blue' : 'neutral'}>{supplierStatuses[supplier.status]}</Badge></td><td className="numeric"><Balance value={supplier.payable_balance}/></td><td><div className="row-actions"><Link to={`/suppliers/${supplier.id}`}>合作详情</Link><Button variant="ghost" onClick={() => { setEditing(supplier); setOpen(true); }}>编辑</Button><DeleteButton path={`/suppliers/${supplier.id}`} title="删除材料商" description={`确定删除“${supplier.name}”吗？已有合同或流水关联时不能删除。`}/></div></td></tr>)}</tbody></table></div><p className="table-footnote">共 {resource.data.total} 家。应付余额 = 采购合同总额 − 已付款净额；负数表示预付。</p></>}</Panel>{open && <Modal title={editing ? '编辑材料商' : '新建材料商'} onClose={close} wide><SupplierForm initial={editing} onSaved={close} onCancel={close}/></Modal>}</>;
}
