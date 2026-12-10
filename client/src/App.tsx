import { Component, Suspense, lazy, useEffect, useState, type ErrorInfo, type ReactNode } from 'react';
import { Link, NavLink, Outlet, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { BookOpen, Building2, CircleHelp, DatabaseBackup, FileSignature, FolderKanban, LayoutDashboard, Minus, NotebookPen, Square, UsersRound, WalletCards, X } from 'lucide-react';
import { Button, EmptyState, LoadingState, PageHeader, Panel } from './components/ui';
import { HelpDialog } from './components/HelpDialog';
import { DashboardPage } from './modules/dashboard/DashboardPage';
import { useData } from './hooks/data';
import { errorMessage } from './api';
import { isTauriDesktop, windowAction, type WindowAction } from './native';
import { UpdateActivityDialog } from './components/UpdateActivityDialog';
import { updates } from './updates';

const TransactionTrashPage = lazy(() => import('./modules/transactions/TransactionTrashPage').then((module) => ({ default: module.TransactionTrashPage })));
const SupplierStatementPage = lazy(() => import('./modules/suppliers/SupplierStatementPage').then((module) => ({ default: module.SupplierStatementPage })));
const TransactionsPage = lazy(() => import('./modules/transactions/TransactionsPage').then((module) => ({ default: module.TransactionsPage })));
const NewTransactionPage = lazy(() => import('./modules/transactions/TransactionPages').then((module) => ({ default: module.NewTransactionPage })));
const EditTransactionPage = lazy(() => import('./modules/transactions/TransactionPages').then((module) => ({ default: module.EditTransactionPage })));
const ProjectsPage = lazy(() => import('./modules/projects/ProjectsPage').then((module) => ({ default: module.ProjectsPage })));
const LedgerPage = lazy(() => import('./modules/projects/LedgerPage').then((module) => ({ default: module.LedgerPage })));
const ContractsPage = lazy(() => import('./modules/contracts/ContractsPage').then((module) => ({ default: module.ContractsPage })));
const ContractDetailPage = lazy(() => import('./modules/contracts/ContractDetailPage').then((module) => ({ default: module.ContractDetailPage })));
const SuppliersPage = lazy(() => import('./modules/suppliers/SuppliersPage').then((module) => ({ default: module.SuppliersPage })));
const SupplierDetailPage = lazy(() => import('./modules/suppliers/SupplierDetailPage').then((module) => ({ default: module.SupplierDetailPage })));
const MaterialPricesPage = lazy(() => import('./modules/suppliers/MaterialPricesPage').then((module) => ({ default: module.MaterialPricesPage })));
const MemosPage = lazy(() => import('./modules/memos/MemosPage').then((module) => ({ default: module.MemosPage })));
const MemoEditorPage = lazy(() => import('./modules/memos/MemoEditorPage').then((module) => ({ default: module.MemoEditorPage })));
const DataBackupPage = lazy(() => import('./modules/settings/DataBackupPage').then((module) => ({ default: module.DataBackupPage })));

const navigation = [
  { to: '/', label: '工作台', icon: LayoutDashboard, command: 'dashboard' },
  { to: '/transactions', label: '财务记账', icon: WalletCards, command: 'transactions' },
  { to: '/ledger', label: '项目账本', icon: BookOpen, command: 'ledger' },
  { to: '/contracts', label: '合同管理', icon: FileSignature, command: 'contracts' },
  { to: '/suppliers', label: '材料商', icon: UsersRound, command: 'suppliers' },
  { to: '/projects', label: '项目管理', icon: FolderKanban, command: 'projects' },
  { to: '/memos', label: '备忘录', icon: NotebookPen, command: 'memos' },
] as const;

const routeForCommand: Record<string, string> = {
  dashboard: '/',
  transactions: '/transactions',
  ledger: '/ledger',
  contracts: '/contracts',
  suppliers: '/suppliers',
  projects: '/projects',
  memos: '/memos',
};

function DesktopTitlebar() {
  const desktop = typeof window !== 'undefined' && window.desktop?.isDesktop;
  const tauri = isTauriDesktop();
  const { notify } = useData();
  const act = (action: WindowAction) => { void windowAction(action).catch((error: unknown) => notify(errorMessage(error))); };
  return <header className="desktop-titlebar" aria-label="桌面标题栏">
    <Link className="titlebar-brand" to="/" aria-label="工程工作台首页"><Building2 size={18} strokeWidth={1.8} aria-hidden="true"/><span>工程工作台</span></Link>
    <span className="titlebar-workspace">本地账套</span>
    <span className="titlebar-drag-space" aria-hidden="true" onMouseDown={tauri ? (event) => { if (event.button === 0) { event.preventDefault(); act(event.detail === 2 ? 'toggle_maximize' : 'start_dragging'); } } : undefined}/>
    {!desktop && <span className="desktop-preview-badge">浏览器预览</span>}
    {tauri ? <div className="titlebar-reserved titlebar-controls" aria-label="窗口操作">
      <button type="button" className="titlebar-window-button" aria-label="最小化窗口" title="最小化" onClick={() => act('minimize')}><Minus size={15} aria-hidden="true"/></button>
      <button type="button" className="titlebar-window-button" aria-label="最大化或还原窗口" title="最大化或还原" onClick={() => act('toggle_maximize')}><Square size={13} aria-hidden="true"/></button>
      <button type="button" className="titlebar-window-button titlebar-close" aria-label="关闭窗口" title="关闭" onClick={() => act('close')}><X size={16} aria-hidden="true"/></button>
    </div> : <span className="titlebar-reserved" aria-hidden="true"/>}
  </header>;
}

function Sidebar({ onHelp }: { onHelp: () => void }) {
  const location = useLocation();
  return <aside className="desktop-sidebar" aria-label="模块导航">
    <div className="sidebar-caption">业务模块</div>
    <nav aria-label="主导航">
      {navigation.map(({ to, label, icon: Icon }) => {
        const projectLedger = /^\/projects\/\d+\/ledger(?:\/|$)/.test(location.pathname);
        const active = to === '/' ? location.pathname === '/' : to === '/ledger' ? location.pathname === to || projectLedger : (location.pathname === to || location.pathname.startsWith(`${to}/`)) && !(to === '/projects' && projectLedger);
        return <Link key={to} to={to} className={`sidebar-nav-item${active ? ' active' : ''}`} aria-current={active ? 'page' : undefined}><Icon size={17} strokeWidth={1.8} aria-hidden="true"/><span>{label}</span></Link>;
      })}
    </nav>
    <div className="sidebar-divider" />
    <div className="sidebar-caption">本地工具</div>
    <NavLink to="/settings" className={({ isActive }) => `sidebar-nav-item${isActive ? ' active' : ''}`}><DatabaseBackup size={17} strokeWidth={1.8} aria-hidden="true"/><span>数据与备份</span></NavLink>
    <button type="button" className="sidebar-nav-item sidebar-button" onClick={onHelp}><CircleHelp size={17} strokeWidth={1.8} aria-hidden="true"/><span>使用帮助</span></button>
    <div className="sidebar-account"><span className="sidebar-account-dot" aria-hidden="true"/><div><strong>本地账套</strong><small>离线运行</small></div></div>
  </aside>;
}

function DesktopStatusbar() {
  const desktop = typeof window !== 'undefined' && window.desktop?.isDesktop;
  return <footer className="desktop-statusbar" aria-label="本地状态栏"><span className="statusbar-state"><span className="status-dot" aria-hidden="true"/>{desktop ? '本地运行' : '浏览器预览'}</span><span className="statusbar-message">当前账本在本机</span><span className="statusbar-hint">F1 使用帮助</span></footer>;
}

function Layout() {
  const location = useLocation();
  const navigate = useNavigate();
  const { refresh, notify } = useData();
  const [helpOpen, setHelpOpen] = useState(false);
  useEffect(() => {
    const label = navigation.find((item) => item.to !== '/' && location.pathname.startsWith(item.to))?.label ?? (location.pathname === '/' ? '工作台' : location.pathname === '/settings' ? '数据与备份' : '工程台账');
    document.title = `${label} · 工程工作台`;
    document.getElementById('main-content')?.scrollTo({ top: 0, left: 0 });
  }, [location.pathname]);

  useEffect(() => {
    const execute = (rawCommand: string) => {
      const command = typeof rawCommand === 'string' ? rawCommand : '';
      if (!command || updates.blocking()) return;
      if (command.startsWith('navigate:')) {
        const destination = routeForCommand[command.slice('navigate:'.length)];
        if (destination) navigate(destination);
        return;
      }
      if (command === 'help') {
        setHelpOpen(true);
        return;
      }
      if (command === 'refresh') {
        refresh();
        notify('已刷新当前工作区');
        return;
      }
      if (command === 'new' || command === 'search') {
        if (document.querySelector('dialog[open]')) return;
        window.dispatchEvent(new CustomEvent('desktop-command', { detail: { command } }));
      }
    };
    const unsubscribe = typeof window.desktop?.onCommand === 'function' ? window.desktop.onCommand(execute) : undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.key === 'Process' || event.repeat) return;
      if (window.desktop?.isDesktop && !isTauriDesktop()) return;
      const key = event.key.toLowerCase();
      const modifier = event.ctrlKey || event.metaKey;
      let command = '';
      if (modifier && key === 'n') command = 'new';
      else if (modifier && key === 'f') command = 'search';
      else if (modifier && key === 'r') command = 'refresh';
      else if (key === 'f1') command = 'help';
      else if (event.altKey && /^[1-7]$/.test(key)) command = `navigate:${navigation[Number(key) - 1].command}`;
      if (!command) return;
      event.preventDefault();
      execute(command);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      try { unsubscribe?.(); } catch { /* preload cleanup must never break unmount */ }
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [navigate, notify, refresh]);

  return <div className="app-shell"><a className="skip-link" href="#main-content">跳到主要内容</a><DesktopTitlebar/><div className="app-body"><Sidebar onHelp={() => setHelpOpen(true)}/><section className="desktop-workspace"><main id="main-content" className="app-main"><Suspense fallback={<LoadingState label="正在打开工作区…"/>}><Outlet/></Suspense></main></section></div><DesktopStatusbar/>{helpOpen && <HelpDialog onClose={() => setHelpOpen(false)}/>}<UpdateActivityDialog/></div>;
}

function NotFoundPage() { return <><PageHeader title="页面不存在"/><Panel><EmptyState title="没有找到这个页面" description="请检查地址，或通过左侧导航返回对应工作区。" action={<Link className="btn btn-primary" to="/">返回工作台</Link>}/></Panel></>; }

export class AppErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(_error: Error, _info: ErrorInfo) { /* 保留错误边界，避免页面渲染失败时空白。 */ }
  render() { return this.state.failed ? <main className="error-shell"><PageHeader title="页面暂时无法显示"/><p className="error-shell-copy">请重新加载页面。如仍无法显示，请检查本地服务运行状态。</p><Button onClick={() => window.location.reload()}>重新加载</Button></main> : this.props.children; }
}

export function App() {
  return <Routes><Route element={<Layout/>}><Route index element={<DashboardPage/>}/><Route path="transactions" element={<TransactionsPage/>}/><Route path="transactions/trash" element={<TransactionTrashPage/>}/><Route path="transactions/new" element={<NewTransactionPage/>}/><Route path="transactions/:id/edit" element={<EditTransactionPage/>}/><Route path="ledger" element={<LedgerPage/>}/><Route path="projects" element={<ProjectsPage/>}/><Route path="projects/:id/ledger" element={<LedgerPage/>}/><Route path="contracts" element={<ContractsPage/>}/><Route path="contracts/:id" element={<ContractDetailPage/>}/><Route path="suppliers" element={<SuppliersPage/>}/><Route path="suppliers/prices" element={<MaterialPricesPage/>}/><Route path="suppliers/:id/statement" element={<SupplierStatementPage/>}/><Route path="suppliers/:id" element={<SupplierDetailPage/>}/><Route path="memos" element={<MemosPage/>}/><Route path="memos/new" element={<MemoEditorPage/>}/><Route path="memos/:id/edit" element={<MemoEditorPage/>}/><Route path="settings" element={<DataBackupPage/>}/><Route path="*" element={<NotFoundPage/>}/></Route></Routes>;
}
