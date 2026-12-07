import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useBlocker, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { NotebookPen } from 'lucide-react';
import type { ListResult, Memo, MemoInput, Project } from '../../../../shared/types';
import { api, query } from '../../api';
import { useResource, useSave } from '../../hooks/data';
import { Button, Field, FormActions, FormError, PageHeader, Panel, ResourceFeedback } from '../../components/ui';
import './memos.css';

function MemoForm({ initial, projectId, onSaved, onCancel }: { initial?: Memo; projectId: string; onSaved: (memo: Memo) => void; onCancel: () => void }) {
  const [values, setValues] = useState({ title: initial?.title ?? '', content: initial?.content ?? '', project_id: initial?.project_id ? String(initial.project_id) : projectId });
  const title = useRef<HTMLInputElement>(null);
  const projects = useResource<ListResult<Project>>('/projects');
  const saving = useSave();
  const [discarding, setDiscarding] = useState(false);
  const initialValues = { title: initial?.title ?? '', content: initial?.content ?? '', project_id: initial?.project_id ? String(initial.project_id) : projectId };
  const dirty = Object.keys(values).some((key) => values[key as keyof typeof values] !== initialValues[key as keyof typeof values]);
  const allowLeave = useRef(false);
  const location = useLocation();
  const [leaving, setLeaving] = useState(false);
  useEffect(() => { allowLeave.current = false; setLeaving(false); }, [location.key]);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => dirty && !allowLeave.current && `${currentLocation.pathname}${currentLocation.search}` !== `${nextLocation.pathname}${nextLocation.search}`);

  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => { if (dirty) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [dirty]);
  useEffect(() => { title.current?.focus(); }, []);
  useEffect(() => {
    const command = (event: Event) => {
      const name = (event as CustomEvent<{ command?: string }>).detail?.command;
      if (name === 'search' || name === 'new') title.current?.focus();
    };
    window.addEventListener('desktop-command', command);
    return () => window.removeEventListener('desktop-command', command);
  }, []);

  function submit(event: FormEvent) {
    event.preventDefault();
    let result: Memo;
    void saving.save(async () => {
      if (!values.title.trim()) throw new Error('请填写备忘录标题。');
      const body: MemoInput = { title: values.title.trim(), content: values.content.trim(), project_id: values.project_id ? Number(values.project_id) : null };
      result = initial ? await api.put<Memo>(`/memos/${initial.id}`, body) : await api.post<Memo>('/memos', body);
    }, () => { allowLeave.current = true; setLeaving(true); onSaved(result); }, initial ? '备忘录已更新' : '备忘录已保存');
  }

  return <form onSubmit={submit} className="memo-form">
    <fieldset disabled={saving.pending || leaving}>
      <div className="memo-form-top"><Field label="标题" required><input ref={title} required maxLength={120} value={values.title} onChange={(event) => setValues({ ...values, title: event.target.value })} placeholder="例如：周五现场验收准备事项"/></Field><Field label="所属项目" hint="可选，不关联项目也能保存。"><select aria-label="所属项目" value={values.project_id} onChange={(event) => setValues({ ...values, project_id: event.target.value })}><option value="">不关联项目</option>{!projects.data && values.project_id && <option value={values.project_id}>{initial?.project_name ?? '正在加载所选项目…'}</option>}{projects.data?.items.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select></Field></div>
      {projects.error && <div className="inline-error" role="alert">项目列表加载失败，已填写的内容会保留。<Button variant="ghost" onClick={projects.reload}>重试</Button></div>}
      <Field label="正文" className="memo-content-field"><textarea aria-label="正文" rows={14} maxLength={10000} value={values.content} onChange={(event) => setValues({ ...values, content: event.target.value })} placeholder="记录具体事项、沟通内容或现场情况，支持换行。"/><span className="memo-character-count muted">{values.content.length.toLocaleString('zh-CN')} / 10,000 字</span></Field>
    </fieldset>
    <FormError message={saving.error}/>
    {(discarding || blocker.state === 'blocked') && <div className="memo-discard" role="alert"><span>有尚未保存的内容，确定放弃吗？</span><Button variant="secondary" disabled={saving.pending || leaving} onClick={() => { setDiscarding(false); if (blocker.state === 'blocked') blocker.reset(); }}>继续编辑</Button><Button variant="danger" disabled={saving.pending || leaving} onClick={() => { allowLeave.current = true; setLeaving(true); if (blocker.state === 'blocked') blocker.proceed(); else onCancel(); }}>放弃修改</Button></div>}
    <FormActions pending={saving.pending || leaving} onCancel={() => dirty ? setDiscarding(true) : onCancel()} label={initial ? '保存修改' : '保存备忘录'}/>
  </form>;
}

export function MemoEditorPage() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const resource = useResource<Memo>(id ? `/memos/${id}` : null);
  const loadedMemo = useRef<Memo | undefined>(undefined);
  if (loadedMemo.current && String(loadedMemo.current.id) !== id) loadedMemo.current = undefined;
  if (!loadedMemo.current && resource.data && String(resource.data.id) === id) loadedMemo.current = resource.data;
  const memo = loadedMemo.current;
  const backParams = new URLSearchParams(params);
  if (id) backParams.set('selected', id);
  const back = `/memos${backParams.size ? `?${backParams}` : ''}`;
  const projectId = /^[1-9]\d*$/.test(params.get('project_id') ?? '') && Number.isSafeInteger(Number(params.get('project_id'))) ? params.get('project_id')! : '';
  return <>
    <PageHeader title={id ? '编辑备忘录' : '新建备忘录'} icon={NotebookPen} description="填写标题即可保存，正文和所属项目可按需补充。"/>
    <Panel className="form-page memo-editor-panel">{!id || memo ? <MemoForm key={id ?? `new-${projectId}`} initial={memo} projectId={id ? '' : projectId} onSaved={(memo) => navigate(query('/memos', { selected: memo.id }))} onCancel={() => navigate(back)}/> : <><ResourceFeedback resource={resource}/><div className="memo-error-back"><Link className="btn btn-secondary" to={back}>返回备忘录</Link></div></>}</Panel>
  </>;
}
