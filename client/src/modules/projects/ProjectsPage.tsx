import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { FolderKanban, Plus } from 'lucide-react';
import type { ListResult, Project } from '../../../../shared/types';
import { useResource } from '../../hooks/data';
import { Badge, Button, DeleteButton, EmptyState, Modal, PageHeader, Panel, ResourceFeedback } from '../../components/ui';
import { projectStatuses } from '../../lib/labels';
import { ProjectForm } from './ProjectForm';

export function ProjectsPage() {
  const resource = useResource<ListResult<Project>>('/projects');
  const [params, setParams] = useSearchParams();
  const [open, setOpen] = useState(params.has('create'));
  const [editing, setEditing] = useState<Project>();
  useEffect(() => { if (params.has('create')) { setEditing(undefined); setOpen(true); } }, [params]);
  useEffect(() => {
    const onCommand = (event: Event) => {
      if ((event as CustomEvent<{ command?: string }>).detail?.command === 'new') { setEditing(undefined); setOpen(true); }
    };
    window.addEventListener('desktop-command', onCommand);
    return () => window.removeEventListener('desktop-command', onCommand);
  }, []);
  const close = () => { setOpen(false); if (params.has('create')) { const next = new URLSearchParams(params); next.delete('create'); setParams(next, { replace: true }); } };
  return <><PageHeader title="项目管理" icon={FolderKanban} description="项目是合同与每一笔收支的归属。" actions={<Button onClick={() => { setEditing(undefined); setOpen(true); }}><Plus size={17}/>新建项目</Button>}/><Panel>{!resource.data ? <ResourceFeedback resource={resource}/> : !resource.data.items.length ? <EmptyState title="先创建第一个项目" description="记账和签订合同都需要选择项目。创建后，即可在项目账本中汇总收支。" action={<Button onClick={() => { setEditing(undefined); setOpen(true); }}>新建项目</Button>}/> : <div className="table-wrap"><table><thead><tr><th>项目名称</th><th>地点</th><th>状态</th><th>备注</th><th className="text-right">操作</th></tr></thead><tbody>{resource.data.items.map((project) => <tr key={project.id}><td><Link className="font-semibold" to={`/projects/${project.id}/ledger`}>{project.name}</Link></td><td>{project.location || '—'}</td><td><Badge tone={project.status === 'active' ? 'blue' : 'success'}>{projectStatuses[project.status]}</Badge></td><td className="note-cell">{project.note || '—'}</td><td><div className="row-actions"><Link to={`/projects/${project.id}/ledger`}>查看账本</Link><Button variant="ghost" onClick={() => { setEditing(project); setOpen(true); }}>编辑</Button><DeleteButton path={`/projects/${project.id}`} title="删除项目" description={`确定删除“${project.name}”吗？已有关联合同或流水的项目无法删除。`}/></div></td></tr>)}</tbody></table></div>}</Panel>{open && <Modal title={editing ? '编辑项目' : '新建项目'} onClose={close}><ProjectForm initial={editing} onSaved={close} onCancel={close}/></Modal>}</>;
}
