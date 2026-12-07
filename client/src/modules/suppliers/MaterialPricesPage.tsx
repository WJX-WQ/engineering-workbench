import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ChevronDown, ChevronUp, Clock3, Edit3, History, PackageSearch, Plus, RotateCcw, Search } from 'lucide-react';
import type { ListResult, MaterialPrice, MaterialPriceHistoryResult, MaterialPriceInput, MaterialPriceListResult, Supplier } from '../../../../shared/types';
import { api, query } from '../../api';
import { useDebounced, useResource, useSave } from '../../hooks/data';
import { businessDate } from '../../lib/format';
import { formatMoney, moneyInput, parseMoney } from '../../lib/money';
import { Badge, Button, DeleteButton, EmptyState, Field, FormActions, FormError, Modal, PageHeader, Panel, Pagination, ResourceFeedback } from '../../components/ui';
import './material-prices.css';

const PAGE_SIZE = 50;
const taxLabels: Record<MaterialPrice['tax_status'], string> = { included: '含税', excluded: '未税', unspecified: '未注明' };
const sortLabels = { quote_date_desc: '报价日期：最新', price_asc: '单价：从低到高', price_desc: '单价：从高到低', material_asc: '材料名称：A–Z' } as const;
type SortValue = keyof typeof sortLabels;

type PriceFormState = {
  supplier_id: string;
  material_name: string;
  category: string;
  specification: string;
  brand: string;
  unit: string;
  unit_price: string;
  quote_date: string;
  tax_status: MaterialPrice['tax_status'];
  notes: string;
};

function initialValues(price?: MaterialPrice, defaultSupplierId = ''): PriceFormState {
  return price ? {
    supplier_id: String(price.supplier_id), material_name: price.material_name, category: price.category,
    specification: price.specification, brand: price.brand, unit: price.unit,
    unit_price: moneyInput(price.unit_price), quote_date: price.quote_date,
    tax_status: price.tax_status, notes: price.notes,
  } : {
    supplier_id: defaultSupplierId, material_name: '', category: '', specification: '', brand: '', unit: '', unit_price: '',
    quote_date: businessDate(), tax_status: 'unspecified', notes: '',
  };
}

function toInput(values: PriceFormState): MaterialPriceInput {
  return {
    supplier_id: Number(values.supplier_id), material_name: values.material_name.trim(), category: values.category.trim(),
    specification: values.specification.trim(), brand: values.brand.trim(), unit: values.unit.trim(),
    unit_price: parseMoney(values.unit_price), quote_date: values.quote_date, tax_status: values.tax_status,
    notes: values.notes.trim(),
  };
}

function PriceForm({ initial, suppliers, defaultSupplierId, onBusyChange, onSaved, onCancel }: { initial?: MaterialPrice; suppliers: Supplier[]; defaultSupplierId: string; onBusyChange: (busy: boolean) => void; onSaved: () => void; onCancel: () => void }) {
  const [values, setValues] = useState<PriceFormState>(() => initialValues(initial, defaultSupplierId));
  const saving = useSave();
  useEffect(() => { onBusyChange(saving.pending); }, [onBusyChange, saving.pending]);
  const set = <K extends keyof PriceFormState>(key: K, value: PriceFormState[K]) => setValues((current) => ({ ...current, [key]: value }));
  function submit(event: FormEvent) {
    event.preventDefault();
    void saving.save(async () => {
      if (!values.supplier_id) throw new Error('请选择材料商。');
      if (!values.material_name.trim()) throw new Error('请填写材料名称。');
      if (!values.unit.trim()) throw new Error('请填写计价单位，例如 吨、米或件。');
      if (!values.quote_date) throw new Error('请选择报价日期。');
      return initial ? api.put(`/material-prices/${initial.id}`, toInput(values)) : api.post('/material-prices', toInput(values));
    }, onSaved, initial ? '材料价格已更新' : '材料价格已保存');
  }
  return <form className="material-price-form" onSubmit={submit}>
    <fieldset disabled={saving.pending}>
      <div className="price-form-grid">
        <Field label="材料商" required><select autoFocus={!initial} value={values.supplier_id} onChange={(event) => set('supplier_id', event.target.value)}><option value="">请选择材料商</option>{suppliers.map((supplier) => <option key={supplier.id} value={supplier.id}>{supplier.name}</option>)}</select></Field>
        <Field label="材料名称" required><input autoFocus={!!initial} required maxLength={150} value={values.material_name} onChange={(event) => set('material_name', event.target.value)} placeholder="例如：螺纹钢 HRB400"/></Field>
        <Field label="材料类别"><input maxLength={100} value={values.category} onChange={(event) => set('category', event.target.value)} placeholder="钢材、混凝土…"/></Field>
        <Field label="规格型号"><input maxLength={150} value={values.specification} onChange={(event) => set('specification', event.target.value)} placeholder="例如：Φ20"/></Field>
        <Field label="品牌"><input maxLength={100} value={values.brand} onChange={(event) => set('brand', event.target.value)}/></Field>
        <Field label="计价单位" required><input required maxLength={30} value={values.unit} onChange={(event) => set('unit', event.target.value)} placeholder="吨 / 米 / 件"/></Field>
        <Field label="单价（元）" required hint="保存为整数分，最多两位小数"><input required inputMode="decimal" value={values.unit_price} onChange={(event) => set('unit_price', event.target.value)} placeholder="0.00"/></Field>
        <Field label="报价日期" required><input required type="date" value={values.quote_date} onChange={(event) => set('quote_date', event.target.value)}/></Field>
        <Field label="税价口径" required><select value={values.tax_status} onChange={(event) => set('tax_status', event.target.value as PriceFormState['tax_status'])}><option value="included">含税</option><option value="excluded">未税</option><option value="unspecified">未注明</option></select></Field>
        <Field label="备注" className="col-span-full"><textarea rows={3} maxLength={2000} value={values.notes} onChange={(event) => set('notes', event.target.value)} placeholder="来源、有效期或报价条件"/></Field>
      </div>
    </fieldset>
    <FormError message={saving.error}/>
    <FormActions pending={saving.pending} onCancel={onCancel} label={initial ? '保存修改' : '保存报价'}/>
  </form>;
}

function centsFromFilter(value: string): { cents?: string; error?: string } {
  const clean = value.trim();
  if (!clean) return {};
  if (!/^\d+(?:\.\d{1,2})?$/.test(clean)) return { error: '价格筛选请输入非负金额，最多保留两位小数。' };
  const [whole, fraction = ''] = clean.split('.');
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  if (cents > 9_000_000_000_000n) return { error: '价格筛选超过允许范围（900 亿元）。' };
  return { cents: String(cents) };
}

export function MaterialPricesPage() {
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState(params.get('q') ?? '');
  const [supplierId, setSupplierId] = useState(params.get('supplier_id') ?? '');
  const [category, setCategory] = useState('');
  const [specification, setSpecification] = useState('');
  const [brand, setBrand] = useState('');
  const [unit, setUnit] = useState('');
  const [taxStatus, setTaxStatus] = useState<'' | MaterialPrice['tax_status']>('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [priceMin, setPriceMin] = useState('');
  const [priceMax, setPriceMax] = useState('');
  const [sort, setSort] = useState<SortValue>('quote_date_desc');
  const [latest, setLatest] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [pagination, setPagination] = useState({ key: '', page: 1 });
  const [editing, setEditing] = useState<MaterialPrice>();
  const [formOpen, setFormOpen] = useState(params.has('create'));
  const [formBusy, setFormBusy] = useState(false);
  const [historyFor, setHistoryFor] = useState<MaterialPrice | null>(null);
  const textFilters = useDebounced(useMemo(() => ({ q: search, category, specification, brand, unit, priceMin, priceMax }), [search, category, specification, brand, unit, priceMin, priceMax]));
  const q = textFilters.q;
  const suppliers = useResource<ListResult<Supplier>>('/suppliers');
  const minPrice = centsFromFilter(priceMin);
  const maxPrice = centsFromFilter(priceMax);
  const priceFilterError = minPrice.error || maxPrice.error || (minPrice.cents !== undefined && maxPrice.cents !== undefined && BigInt(minPrice.cents) > BigInt(maxPrice.cents) ? '最低单价不能高于最高单价。' : '');
  const filters = {
    q, supplier_id: supplierId, category: textFilters.category, specification: textFilters.specification, brand: textFilters.brand, unit: textFilters.unit, tax_status: taxStatus,
    date_from: dateFrom, date_to: dateTo, price_min: centsFromFilter(textFilters.priceMin).cents, price_max: centsFromFilter(textFilters.priceMax).cents,
    latest: latest ? '1' : '', sort,
  };
  const filterKey = query('/material-prices', filters);
  const page = pagination.key === filterKey ? pagination.page : 1;
  const setPage = (next: number) => setPagination({ key: filterKey, page: next });
  const path = priceFilterError ? null : query('/material-prices', { ...filters, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE });
  const resource = useResource<MaterialPriceListResult>(path);
  const history = useResource<MaterialPriceHistoryResult>(historyFor ? `/material-prices/${historyFor.id}/history` : null);
  const filtered = !!(q || supplierId || category || specification || brand || unit || taxStatus || dateFrom || dateTo || priceMin || priceMax || latest);
  const supplierName = useMemo(() => suppliers.data?.items.find((item) => String(item.id) === supplierId)?.name, [supplierId, suppliers.data]);
  useEffect(() => { setPagination((current) => current.key === filterKey ? current : { key: filterKey, page: 1 }); }, [filterKey]);
  useEffect(() => { if (params.has('create')) { setEditing(undefined); setFormOpen(true); } }, [params]);
  useEffect(() => { setSupplierId(params.get('supplier_id') ?? ''); }, [params]);
  useEffect(() => {
    const onCommand = (event: Event) => {
      const command = (event as CustomEvent<{ command?: string }>).detail?.command;
      if (command === 'new') { setFormBusy(false); setEditing(undefined); setFormOpen(true); }
      if (command === 'search') document.querySelector<HTMLElement>('[data-desktop-search]')?.focus();
    };
    window.addEventListener('desktop-command', onCommand);
    return () => window.removeEventListener('desktop-command', onCommand);
  }, []);
  const closeForm = () => { setFormBusy(false); setFormOpen(false); setEditing(undefined); if (params.has('create')) { const next = new URLSearchParams(params); next.delete('create'); setParams(next, { replace: true }); } };
  const clearFilters = () => { setSearch(''); setSupplierId(''); setCategory(''); setSpecification(''); setBrand(''); setUnit(''); setTaxStatus(''); setDateFrom(''); setDateTo(''); setPriceMin(''); setPriceMax(''); setLatest(false); setSort('quote_date_desc'); const next = new URLSearchParams(params); next.delete('supplier_id'); next.delete('q'); setParams(next, { replace: true }); };
  const openNew = () => { setFormBusy(false); setEditing(undefined); setFormOpen(true); };
  return <div className="material-prices">
    <PageHeader title="材料价格目录" icon={PackageSearch} back={{ to: '/suppliers', label: '返回材料商' }} description="记录供应商报价，按材料、规格和税价口径检索可比历史。" actions={<Button onClick={openNew}><Plus size={16}/>新建报价</Button>}/>
    <Panel className="material-price-filter-panel">
      <div className="material-price-filter-head"><div><h2>报价查询</h2><p>只在相同规格、单位与税价口径下比较，不混合不同计价条件。</p></div><Button variant="ghost" onClick={() => setAdvanced((value) => !value)} aria-expanded={advanced}>{advanced ? <ChevronUp size={16}/> : <ChevronDown size={16}/>}高级筛选</Button></div>
      <div className="material-price-filters">
        <Field label="全字段搜索"><span className="search-input"><Search size={16}/><input data-desktop-search type="search" value={search} placeholder="材料、品类、规格、品牌、备注、材料商或联系人" onChange={(event) => setSearch(event.target.value)}/></span></Field>
        <Field label="材料商"><select value={supplierId} onChange={(event) => setSupplierId(event.target.value)}><option value="">全部材料商</option>{suppliers.data?.items.map((supplier) => <option key={supplier.id} value={supplier.id}>{supplier.name}</option>)}</select></Field>
        <Field label="报价日期从"><input type="date" value={dateFrom} onChange={(event) => setDateFrom(event.target.value)}/></Field>
        <Field label="报价日期至"><input type="date" value={dateTo} onChange={(event) => setDateTo(event.target.value)}/></Field>
      </div>
      {advanced && <div className="material-price-filters material-price-advanced">
        <Field label="材料类别（精确匹配）"><input value={category} onChange={(event) => setCategory(event.target.value)} placeholder="精确匹配，例如：钢材"/></Field>
        <Field label="规格型号（精确匹配）"><input value={specification} onChange={(event) => setSpecification(event.target.value)} placeholder="精确匹配，例如：Φ20"/></Field>
        <Field label="品牌（精确匹配）"><input value={brand} onChange={(event) => setBrand(event.target.value)} placeholder="精确匹配品牌"/></Field>
        <Field label="计价单位（精确匹配）"><input value={unit} onChange={(event) => setUnit(event.target.value)} placeholder="精确匹配：吨 / 米 / 件"/></Field>
        <Field label="税价口径"><select value={taxStatus} onChange={(event) => setTaxStatus(event.target.value as typeof taxStatus)}><option value="">全部口径</option><option value="included">含税</option><option value="excluded">未税</option><option value="unspecified">未注明</option></select></Field>
        <Field label="最低单价（元）"><input inputMode="decimal" value={priceMin} onChange={(event) => setPriceMin(event.target.value)} placeholder="不设下限"/></Field>
        <Field label="最高单价（元）"><input inputMode="decimal" value={priceMax} onChange={(event) => setPriceMax(event.target.value)} placeholder="不设上限"/></Field>
      </div>}
      <div className="material-price-filter-actions"><div className="material-price-latest"><label className="checkbox-label"><input type="checkbox" checked={latest} onChange={(event) => setLatest(event.target.checked)}/>每组只看最新报价</label><span className="latest-filter-note">按材料商、名称、规格、品牌、单位和税价口径先取每组最新日期，再应用日期与价格筛选；不会回溯旧报价。</span></div><Field label="排序"><select value={sort} onChange={(event) => setSort(event.target.value as SortValue)}>{Object.entries(sortLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></Field>{filtered && <Button variant="ghost" onClick={clearFilters}><RotateCcw size={15}/>清除筛选</Button>}</div>
      {priceFilterError && <div className="inline-error" role="alert">{priceFilterError}</div>}
      {suppliers.error && <div className="inline-error" role="alert">材料商筛选项加载失败。<Button variant="ghost" onClick={suppliers.reload}>重试</Button></div>}{supplierName && <div className="scope-note">当前仅显示“{supplierName}”的报价。<Link to={`/suppliers/${supplierId}`}>返回材料商详情</Link></div>}
    </Panel>
    <Panel className="material-price-results" title="报价记录" actions={resource.data && <span className="price-result-count">共 {resource.data.total} 条 · {resource.data.summary.supplier_count} 家材料商 · {resource.data.summary.material_count} 种材料</span>}>
      {priceFilterError ? <div className="price-query-blocked" role="status">修正价格范围后才会显示报价结果。</div> : !resource.data ? <ResourceFeedback resource={resource}/> : !resource.data.items.length ? <EmptyState title={filtered ? '没有符合条件的报价' : '还没有材料报价'} description={filtered ? '请放宽筛选条件，或清除筛选后重试。' : '保存第一条供应商报价后，这里会形成可检索的材料价格目录。'} action={!filtered ? <Button onClick={openNew}><Plus size={16}/>新建报价</Button> : undefined}/> : <><div className="table-wrap material-price-table-wrap"><table className="material-price-table"><thead><tr><th>材料 / 规格</th><th>材料商</th><th>类别 / 品牌</th><th className="numeric">单价</th><th>税价 / 单位</th><th>报价日期</th><th className="text-right">操作</th></tr></thead><tbody>{resource.data.items.map((price) => <tr key={price.id}><td><strong>{price.material_name}</strong><span className="table-subline">{price.specification || '未填写规格'}</span></td><td><Link to={`/suppliers/${price.supplier_id}`}>{price.supplier_name}</Link></td><td><span>{price.category || '—'}</span><span className="table-subline">{price.brand || '未填写品牌'}</span></td><td className="numeric"><strong>{formatMoney(price.unit_price)}</strong></td><td><span>{price.unit}</span><span className="table-subline"><Badge tone={price.tax_status === 'included' ? 'success' : price.tax_status === 'excluded' ? 'blue' : 'neutral'}>{taxLabels[price.tax_status]}</Badge></span></td><td className="tabular-nums">{price.quote_date}</td><td><div className="row-actions"><Button variant="ghost" onClick={() => setHistoryFor(price)}><History size={15}/>历史</Button><Button variant="ghost" onClick={() => { setEditing(price); setFormOpen(true); }}><Edit3 size={15}/>编辑</Button><DeleteButton path={`/material-prices/${price.id}`} title="删除材料报价" description={`确认删除“${price.material_name}”的这条报价吗？删除后不会影响财务流水。`} label="删除"/></div></td></tr>)}</tbody></table></div><Pagination total={resource.data.total} page={page} pageSize={PAGE_SIZE} onChange={setPage}/></>}
    </Panel>
    {formOpen && <Modal title={editing ? '编辑材料报价' : '新建材料报价'} onClose={closeForm} busy={formBusy} wide>{!suppliers.data ? <ResourceFeedback resource={suppliers}/> : suppliers.data.items.length === 0 ? <EmptyState title="尚无材料商" description="请先建立材料商资料，再录入对应报价。" action={<Link className="btn btn-secondary" to="/suppliers">前往维护材料商</Link>}/> : <PriceForm initial={editing} suppliers={suppliers.data.items} defaultSupplierId={supplierId} onBusyChange={setFormBusy} onSaved={closeForm} onCancel={closeForm}/>}</Modal>}
    {historyFor && <Modal title={`${historyFor.material_name} · 历史报价`} onClose={() => setHistoryFor(null)} wide><div className="history-intro"><Clock3 size={17}/><span>仅展示同一材料商、材料、规格、品牌、单位和税价口径的历史记录，不跨条件比较。</span></div>{!history.data ? <ResourceFeedback resource={history}/> : !history.data.items.length ? <EmptyState title="暂无历史报价" description="这条报价还没有其他历史记录。"/> : <div className="table-wrap"><table className="material-price-history"><thead><tr><th>材料商</th><th>报价日期</th><th className="numeric">单价</th><th>单位</th><th>税价口径</th><th>备注</th></tr></thead><tbody>{history.data.items.map((item) => <tr key={item.id}><td>{item.supplier_name}</td><td className="tabular-nums">{item.quote_date}</td><td className="numeric">{formatMoney(item.unit_price)}</td><td>{item.unit}</td><td>{taxLabels[item.tax_status]}</td><td className="note-cell">{item.notes || '—'}</td></tr>)}</tbody></table></div>}</Modal>}
  </div>;
}
