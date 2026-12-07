import { useEffect, useRef } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { NotebookPen, Pencil, Plus } from 'lucide-react';
import type { ListResult, Memo, Project } from '../../../../shared/types';
import { query } from '../../api';
import { useDebounced, useResource } from '../../hooks/data';
import { Button, DeleteButton, EmptyState, Field, PageHeader, Pagination, Panel, ResourceFeedback } from '../../components/ui';
import './memos.css';

const dateTime = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
export function memoTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : dateTime.format(date);
}

export function MemosPage() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const search = useRef<HTMLInputElement>(null);
  const keyword = params.get('q') ?? '';
  const projectId = params.get('project_id') ?? '';
  const page = Math.max(1, Math.trunc(Number(params.get('page')) || 1));
  const pageSize = 20;
  const debounced = useDebounced(keyword);
  const projects = useResource<ListResult<Project>>('/projects');
  const resource = useResource<ListResult<Memo>>(query('/memos', { q: debounced, project_id: projectId, page, page_size: pageSize }));
  const selected = resource.data?.items.find((memo) => String(memo.id) === params.get('selected')) ?? resource.data?.items[0];
  const filtered = Boolean(keyword || projectId);
  const createLink = query('/memos/new', { project_id: projectId });

  function patch(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value); else next.delete(key);
    if (key !== 'selected') next.delete('selected');
    if (key !== 'page' && key !== 'selected') next.delete('page');
    setParams(next, { replace: key === 'q' });
  }

  useEffect(() => {
    const command = (event: Event) => {
      const name = (event as CustomEvent<{ command?: string }>).detail?.command;
      if (name === 'new') navigate(createLink);
      if (name === 'search') search.current?.focus();
    };
    window.addEventListener('desktop-command', command);
    return () => window.removeEventListener('desktop-command', command);
  }, [navigate, createLink]);

  useEffect(() => {
    if (resource.data && page > 1 && resource.data.total <= (page - 1) * pageSize) {
      const next = new URLSearchParams(params);
      next.set('page', String(Math.max(1, Math.ceil(resource.data.total / pageSize))));
      next.delete('selected');
      setParams(next, { replace: true });
    }
  }, [resource.data, page, params, setParams]);

  return <>
    <PageHeader title="备忘录" icon={NotebookPen} description="记录工作事项、现场情况和沟通要点，可关联项目，按最近修改排序。" actions={<Link className="btn btn-primary" to={createLink}><Plus size={16} aria-hidden="true"/>新建备忘录</Link>}/>
    <Panel className="memos-panel">
      <div className="filter-bar memo-filters">
        <Field label="搜索备忘录"><input ref={search} data-desktop-search type="search" maxLength={100} value={keyword} onChange={(event) => patch('q', event.target.value)} placeholder="搜索标题、正文或项目名称"/></Field>
        <Field label="所属项目"><select aria-label="所属项目" value={projectId} onChange={(event) => patch('project_id', event.target.value)}><option value="">全部项目</option>{projects.data?.items.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select></Field>
        {filtered && <Button variant="ghost" onClick={() => setParams({})}>清除筛选</Button>}
      </div>
      {projects.error && <div className="inline-error" role="alert">项目列表加载失败。<Button variant="ghost" onClick={projects.reload}>重试</Button></div>}
      {!resource.data ? <ResourceFeedback resource={resource}/> : !resource.data.items.length ? <EmptyState title={filtered ? '没有符合条件的备忘录' : '还没有备忘录'} description={filtered ? '试试其他关键词，或清除项目筛选。' : '把要跟进的事情、现场记录或会议要点记在这里。无需先创建项目。'} action={filtered ? <Button variant="secondary" onClick={() => setParams({})}>清除筛选</Button> : <Link className="btn btn-primary" to={createLink}><Plus size={16} aria-hidden="true"/>新建备忘录</Link>}/> : <>
        <div className="memo-workspace">
          <section className="memo-index" aria-label="备忘录列表">
            <div className="memo-index-heading"><h2>全部记录</h2><span className="muted">{resource.data.total} 条</span></div>
            <ul className="memo-items">{resource.data.items.map((memo) => <li key={memo.id}>
              <button type="button" className={`memo-item${selected?.id === memo.id ? ' selected' : ''}`} aria-pressed={selected?.id === memo.id} onClick={() => patch('selected', String(memo.id))}>
                <strong>{memo.title}</strong>
                <span className="memo-item-excerpt">{memo.content || '暂无正文'}</span>
                <span className="memo-item-meta"><span title={memo.project_name ?? '未关联项目'}>{memo.project_name ?? '未关联项目'}</span><time dateTime={memo.updated_at}>{memoTime(memo.updated_at)}</time></span>
              </button>
            </li>)}</ul>
          </section>
          {selected && <article key={selected.id} className="memo-reader" aria-labelledby="memo-reader-title">
            <div className="memo-reader-heading"><div className="memo-reader-title"><h2 id="memo-reader-title">{selected.title}</h2><p className="muted">{selected.project_id ? <Link to={`/projects/${selected.project_id}/ledger`}>{selected.project_name}</Link> : '未关联项目'}</p></div><div className="memo-reader-actions"><Link className="btn btn-secondary" to={`/memos/${selected.id}/edit?${params}`}><Pencil size={14} aria-hidden="true"/>编辑</Link><DeleteButton key={selected.id} path={`/memos/${selected.id}`} title="删除备忘录" description={`确认删除“${selected.title}”吗？删除后无法恢复。`}/></div></div>
            <dl className="memo-dates"><div><dt>创建</dt><dd><time dateTime={selected.created_at}>{memoTime(selected.created_at)}</time></dd></div><div><dt>修改</dt><dd><time dateTime={selected.updated_at}>{memoTime(selected.updated_at)}</time></dd></div></dl>
            {selected.content ? <div className="memo-body">{selected.content}</div> : <p className="memo-no-content muted">暂无正文。点击“编辑”补充内容。</p>}
          </article>}
        </div>
        <Pagination total={resource.data.total} page={page} pageSize={pageSize} onChange={(next) => patch('page', String(next))}/>
      </>}
    </Panel>
  </>;
}
