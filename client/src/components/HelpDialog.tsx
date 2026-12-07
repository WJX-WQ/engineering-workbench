import { Keyboard, X } from 'lucide-react';
import { Button, Modal } from './ui';

const shortcuts = [
  ['Ctrl + N', '在当前模块新建'],
  ['Ctrl + F', '聚焦当前搜索或筛选'],
  ['Ctrl + R', '刷新当前工作区'],
  ['Alt + 1 … 7', '切换七个业务模块'],
  ['F1', '打开本帮助'],
];

export function HelpDialog({ onClose }: { onClose: () => void }) {
  return <Modal title="使用帮助" onClose={onClose} wide>
    <div className="help-dialog-content">
      <section className="help-section" aria-labelledby="help-workflow-title">
        <div className="help-section-heading"><Keyboard size={18} aria-hidden="true"/><h3 id="help-workflow-title">常用操作</h3></div>
        <p className="muted">工程工作台是本地桌面账套。先选择项目，再登记真实发生的收入或支出；合同节点和材料商余额会跟随流水重新汇总。</p>
        <p className="muted">在“备忘录”中记录工作事项，可选择所属项目；使用标题、正文或项目名称搜索。记录保存在本机，并随数据库一起备份。</p>
        <dl className="shortcut-list">
          {shortcuts.map(([key, description]) => <div key={key}><dt><kbd>{key}</kbd></dt><dd>{description}</dd></div>)}
        </dl>
      </section>
      <section className="help-section" aria-labelledby="help-recovery-title">
        <h3 id="help-recovery-title">遇到问题</h3>
        <p className="muted">加载失败时可点击“重新加载”，保存失败会保留表单内容。删除流水、项目、材料商或备忘录前会要求确认；附件在桌面程序中交给系统默认程序打开。</p>
      </section>
      <div className="help-dialog-footer"><Button variant="secondary" onClick={onClose}><X size={15}/>关闭</Button></div>
    </div>
  </Modal>;
}
