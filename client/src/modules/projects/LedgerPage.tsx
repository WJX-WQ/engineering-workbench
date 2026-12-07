import { useEffect, useRef } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { BookOpen, Plus } from 'lucide-react';
import { categories, type ListResult, type Project, type ProjectAnalysis, type ProjectLedger } from '../../../../shared/types';
import { query } from '../../api';
import { useResource } from '../../hooks/data';
import { Badge, Button, EmptyState, Field, PageHeader, Pagination, Panel, ResourceFeedback, SummaryStrip } from '../../components/ui';
import { transactionLink } from '../../lib/format';
import { projectStatuses } from '../../lib/labels';
import { TransactionTable } from '../transactions/TransactionTable';
import { ProjectAnalysisView } from './ProjectAnalysisView';
import './project-ledger.css';

export function LedgerPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const projects = useResource<ListResult<Project>>('/projects');
  const projectId = id || params.get('project_id') || String(projects.data?.items[0]?.id ?? '');
  const category = params.get('category') ?? '';
  const month = params.get('month') ?? '';
  const pageNumber = Number(params.get('page') ?? 1);
  const page = Number.isSafeInteger(pageNumber) && pageNumber > 0 ? pageNumber : 1;
  const analysis = useResource<ProjectAnalysis>(projectId ? `/projects/${projectId}/analysis` : null);
  const details = useResource<ProjectLedger>(projectId ? query(`/projects/${projectId}/ledger`, { category, month, page, page_size: 20 }) : null);
  const detailSection = useRef<HTMLDivElement>(null);
  const recordLink = transactionLink({ project_id: projectId, type: 'expense', from: 'ledger' });

  useEffect(() => {
    const onCommand = (event: Event) => {
      const command = (event as CustomEvent<{ command?: string }>).detail?.command;
      if (projectId && command === 'new') navigate(recordLink);
      if (command === 'search') document.querySelector<HTMLElement>('[data-desktop-search]')?.focus();
    };
    window.addEventListener('desktop-command', onCommand);
    return () => window.removeEventListener('desktop-command', onCommand);
  }, [projectId, navigate, recordLink]);

  function patch(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value); else next.delete(key);
    if (key !== 'page') next.delete('page');
    setParams(next);
  }
  function clearDetails() {
    const next = new URLSearchParams(params);
    ['category', 'month', 'page'].forEach((key) => next.delete(key));
    setParams(next);
  }
  const project = analysis.data?.project;
  return <>
    <PageHeader title="项目账本" icon={BookOpen} description="查看项目全周期收支、费用构成和合同计划；日常录入与修改在财务记账中完成。" actions={projectId && <><Link className="btn btn-secondary" to={query('/transactions', { project_id: projectId })}>查看财务流水</Link><Link className="btn btn-primary" to={recordLink}><Plus size={16} aria-hidden="true"/>为此项目记账</Link></>}/>
    {!projects.data ? <Panel><ResourceFeedback resource={projects}/></Panel> : !projects.data.items.length ? <Panel><EmptyState title="还没有可查看的项目" description="创建项目后，即可查看累计收支、费用分类及合同待收待付。" action={<Link className="btn btn-primary" to="/projects?create=1">新建项目</Link>}/></Panel> : <div className="ledger-stack">
      <Panel><div className="ledger-project-bar">
        <Field label="选择项目"><select data-desktop-search value={projectId} onChange={(event) => navigate(`/ledger?project_id=${event.target.value}`)}>{projects.data.items.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
        {project && <div className="ledger-project-info"><Badge tone={project.status === 'active' ? 'blue' : 'neutral'}>{projectStatuses[project.status]}</Badge><span>{project.location || '未填写项目地点'}</span></div>}
        <Link className="ledger-manage-link" to="/projects">管理项目</Link>
      </div></Panel>
      {analysis.data ? <ProjectAnalysisView analysis={analysis.data} month={month} onMonth={(value) => { patch('month', value); detailSection.current?.scrollIntoView({ block: 'start' }); }}/>: <Panel><ResourceFeedback resource={analysis}/></Panel>}
      <div ref={detailSection} className="ledger-detail-section" role="region" aria-label="项目流水明细">
        <Panel title="流水明细" actions={<span className="ledger-caption">只读核对 · 在财务记账中修改</span>}>
          <div className="filter-bar">
            <Field label="收支类别"><select value={category} onChange={(event) => patch('category', event.target.value)}><option value="">全部类别</option>{categories.map((value) => <option key={value}>{value}</option>)}</select></Field>
            <Field label="记账月份"><input type="month" value={month} onChange={(event) => patch('month', event.target.value)}/></Field>
            {(category || month) && <Button variant="ghost" onClick={clearDetails}>清除筛选</Button>}
            <span className="ledger-filter-hint">筛选仅影响本区明细及本区汇总</span>
          </div>
          {!details.data ? <ResourceFeedback resource={details}/> : <>
            <SummaryStrip summary={details.data.summary}/>
            {details.data.items.length ? <TransactionTable items={details.data.items} readOnly/> : <EmptyState compact title={category || month ? '没有符合筛选条件的流水' : '此项目还没有流水'} description={category || month ? '调整类别或月份，或清除筛选查看全部明细。' : '前往财务记账录入第一笔收支，项目分析会自动更新。'} action={category || month ? <Button variant="secondary" onClick={clearDetails}>清除明细筛选</Button> : <Link className="btn btn-primary" to={recordLink}>为此项目记账</Link>}/>}
            <Pagination total={details.data.total} page={page} onChange={(value) => patch('page', String(value))}/>
          </>}
        </Panel>
      </div>
    </div>}
  </>;
}
