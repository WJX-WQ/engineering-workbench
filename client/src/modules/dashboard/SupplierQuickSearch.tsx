import { memo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Search, Star } from 'lucide-react';
import type { ListResult, Supplier } from '../../../../shared/types';
import { query } from '../../api';
import { useDebounced, useResource } from '../../hooks/data';
import { Balance, EmptyState, ResourceFeedback } from '../../components/ui';

export const SupplierQuickSearch = memo(function SupplierQuickSearch({ initialSuppliers }: { initialSuppliers: Supplier[] }) {
  const [search, setSearch] = useState('');
  const [favorite, setFavorite] = useState(false);
  const q = useDebounced(search);
  const filtered = !!q || favorite;
  const resource = useResource<ListResult<Supplier>>(filtered ? query('/suppliers', { q, favorite: favorite ? 1 : '' }) : null);
  const suppliers = filtered ? resource.data?.items : initialSuppliers;
  return <section className="panel dashboard-suppliers"><div className="supplier-quick-heading"><h2>材料商速查</h2><label className="search-input quick-search"><Search size={16}/><input data-desktop-search aria-label="搜索材料商名称或品类" type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索名称或品类"/></label><label className="checkbox-label"><input type="checkbox" checked={favorite} onChange={(event) => setFavorite(event.target.checked)}/>只看常用</label><Link className="ml-auto text-sm whitespace-nowrap" to="/suppliers">管理材料商</Link></div><div className="region-scroll min-h-0">{filtered && !resource.data ? <ResourceFeedback resource={resource}/> : suppliers?.length ? <div className="table-wrap"><table className="compact-table quick-suppliers-table"><thead><tr><th>材料商名称</th><th>供应品类</th><th>联系电话</th><th className="numeric">应付余额</th></tr></thead><tbody>{suppliers.map((supplier) => <tr key={supplier.id}><td><Link className="inline-flex gap-2 items-center font-medium" to={`/suppliers/${supplier.id}`}>{supplier.name}{!!supplier.is_favorite && <Star size={13} className="favorite-star" fill="currentColor" aria-label="常用材料商"/>}</Link></td><td>{supplier.category || '未填写'}</td><td>{supplier.phone ? <a href={`tel:${supplier.phone}`}>{supplier.phone}</a> : <span className="muted">未填写</span>}</td><td className="numeric"><Balance value={supplier.payable_balance}/></td></tr>)}</tbody></table></div> : <EmptyState compact title={q || favorite ? '没有匹配的材料商' : '还没有材料商'} description={q || favorite ? '换一个名称或品类，或取消只看常用。' : '录入材料商后，可在这里快速查找联系电话与应付余额。'} action={q || favorite ? undefined : <Link to="/suppliers?create=1" className="btn btn-secondary">新建材料商</Link>}/>}</div></section>;
});
