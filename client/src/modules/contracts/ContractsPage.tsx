import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { FileSignature, Plus, Search } from 'lucide-react';
import type { Contract, ListResult, Project } from '../../../../shared/types';
import { query } from '../../api';
import { useDebounced, useResource } from '../../hooks/data';
import { Button, EmptyState, Field, Modal, PageHeader, Panel, ResourceFeedback } from '../../components/ui';
import { contractStatuses, contractTypes } from '../../lib/labels';
import { ContractForm } from './ContractForm';
import { ContractsTable } from './ContractComponents';

export function ContractsPage() {
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const [type, setType] = useState('');
  const [status, setStatus] = useState('');
  const [projectId, setProjectId] = useState(params.get('project_id') ?? '');
  const q = useDebounced(search);
  const resource = useResource<ListResult<Contract>>(query('/contracts', { q, type, status, project_id: projectId, supplier_id: params.get('supplier_id') }));
  const projects = useResource<ListResult<Project>>('/projects');
  const [open, setOpen] = useState(params.has('create'));
  const [editing, setEditing] = useState<Contract>();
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
  const filtered = !!(q || type || status || projectId || params.get('supplier_id'));
  return <><PageHeader title="合同管理" icon={FileSignature} description="管理合同、收付款计划与扫描件，关联实际流水。" actions={<Button onClick={() => { setEditing(undefined); setOpen(true); }}><Plus size={17}/>新建合同</Button>}/><Panel><div className="filter-bar"><Field label="合同搜索"><span className="search-input"><Search size={16}/><input data-desktop-search type="search" value={search} placeholder="编号、合同名称或对方单位" onChange={(event) => setSearch(event.target.value)}/></span></Field><Field label="合同类型"><select value={type} onChange={(event) => setType(event.target.value)}><option value="">全部类型</option>{Object.entries(contractTypes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></Field><Field label="合同状态"><select value={status} onChange={(event) => setStatus(event.target.value)}><option value="">全部状态</option>{Object.entries(contractStatuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></Field><Field label="所属项目"><select value={projectId} onChange={(event) => setProjectId(event.target.value)}><option value="">全部项目</option>{projects.data?.items.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select></Field>{filtered && <Button variant="ghost" onClick={() => { setSearch(''); setType(''); setStatus(''); setProjectId(''); const next = new URLSearchParams(params); next.delete('supplier_id'); next.delete('project_id'); setParams(next); }}>清除筛选</Button>}</div>{projects.error && <div className="inline-error" role="alert">项目筛选项加载失败。<Button variant="ghost" onClick={projects.reload}>重试</Button></div>}{params.get('supplier_id') && <div className="scope-note">仅显示所选材料商的合同。<Link to={`/suppliers/${params.get('supplier_id')}`}>返回材料商详情</Link></div>}{!resource.data ? <ResourceFeedback resource={resource}/> : resource.data.items.length ? <><ContractsTable items={resource.data.items} onEdit={(contract) => { setEditing(contract); setOpen(true); }}/><p className="table-footnote">共 {resource.data.total} 份合同。点击合同名称查看计划节点与收付款明细。</p></> : <EmptyState title={filtered ? '没有符合条件的合同' : '还没有合同'} description={filtered ? '调整搜索词、项目、类型或状态后再查看。' : '创建合同后，可添加收付款节点并关联实际流水。'} action={filtered ? undefined : <Button onClick={() => { setEditing(undefined); setOpen(true); }}>新建合同</Button>}/>}</Panel>{open && <Modal title={editing ? '编辑合同' : '新建合同'} onClose={close} wide><ContractForm initial={editing} projectId={projectId ? Number(projectId) : undefined} supplierId={params.get('supplier_id') ? Number(params.get('supplier_id')) : undefined} onSaved={close} onCancel={close}/></Modal>}</>;
}
