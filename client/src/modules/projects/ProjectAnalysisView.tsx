import { Link } from 'react-router-dom';
import { BarChart3, CalendarDays, FileSignature, Scale } from 'lucide-react';
import type { ProjectAnalysis } from '../../../../shared/types';
import { Badge, EmptyState, Panel } from '../../components/ui';
import { contractStatuses, contractTypes } from '../../lib/labels';
import { money } from '../../lib/money';

export function ProjectAnalysisView({ analysis, month, onMonth }: { analysis: ProjectAnalysis; month: string; onMonth: (month: string) => void }) {
  const { summary, pending } = analysis;
  return <>
    <div className="ledger-overview">
      <Panel title="项目累计收支" icon={Scale} actions={<span className="ledger-caption">全部实际流水 · {analysis.transaction_count} 笔</span>}>
        <dl className="ledger-totals" aria-label="项目全周期汇总">
          <div><dt>累计收入</dt><dd className="income">{money(summary.income)}</dd></div>
          <div><dt>累计支出</dt><dd className="expense">{money(summary.expense)}</dd></div>
          <div><dt>收支结余</dt><dd className={summary.balance < 0 ? 'expense' : ''}>{money(summary.balance)}</dd></div>
        </dl>
        <p className="ledger-explanation">覆盖此项目全部实际流水，不受下方明细筛选影响。收支结余为现金收支差额。</p>
      </Panel>
      <Panel title="合同待收待付" actions={<span className="ledger-caption">包含全部合同状态</span>}>
        <dl className="ledger-totals ledger-pending" aria-label="合同节点待收待付">
          <div><dt>节点待收 · {pending.receivable_count} 项</dt><dd>{money(pending.receivable)}</dd><p className={pending.overdue_receivable ? 'expense' : 'muted'}>其中逾期 {money(pending.overdue_receivable)}</p></div>
          <div><dt>节点待付 · {pending.payable_count} 项</dt><dd>{money(pending.payable)}</dd><p className={pending.overdue_payable ? 'expense' : 'muted'}>其中逾期 {money(pending.overdue_payable)}</p></div>
        </dl>
        <p className="ledger-explanation">按已登记节点减去关联该节点的实际收付款计算。</p>
      </Panel>
    </div>
    {(pending.unscheduled_contracts > 0 || pending.unallocated_transactions > 0) && <p className="ledger-scope-note" role="note">
      {pending.unscheduled_contracts > 0 && <span>{pending.unscheduled_contracts} 份合同尚未登记节点，未计入待收待付。</span>}
      {pending.unallocated_transactions > 0 && <span>{pending.unallocated_transactions} 笔合同流水未关联节点，已计入实际收支，未自动抵扣节点余额。</span>}
    </p>}
    <div className="ledger-breakdown">
      <Panel title="费用分类" icon={BarChart3} actions={<span className="ledger-caption">全周期实际支出</span>}>
        <ul className="ledger-category-list" aria-label="项目费用分类">
          {analysis.expense_categories.map((entry) => <li key={entry.category}>
            <div className="ledger-category-label"><span>{entry.category}</span><strong>{money(entry.amount)}</strong></div>
            <progress value={entry.amount} max={summary.expense || 1} aria-label={`${entry.category}占总支出比例`}/>
            <span className="ledger-category-count">{entry.count} 笔 · {summary.expense ? (entry.amount / summary.expense * 100).toFixed(1) : '0.0'}%</span>
          </li>)}
        </ul>
        {!summary.expense && <p className="ledger-explanation">此项目尚无实际支出。</p>}
      </Panel>
      <Panel title="月度收支" icon={CalendarDays} actions={<span className="ledger-caption">点击月份查看明细</span>}>
        {analysis.monthly.length ? <div className="table-wrap ledger-months"><table aria-label="项目月度收支"><thead><tr><th>月份</th><th className="numeric">收入</th><th className="numeric">支出</th><th className="numeric">结余</th><th className="numeric">笔数</th></tr></thead><tbody>
          {analysis.monthly.map((entry) => <tr key={entry.month} className={month === entry.month ? 'ledger-selected-month' : ''}><td><button type="button" className="ledger-month-link" aria-label={`查看${entry.month}流水`} aria-pressed={month === entry.month} onClick={() => onMonth(entry.month)}>{entry.month}</button></td><td className="numeric income">{money(entry.income)}</td><td className="numeric expense">{money(entry.expense)}</td><td className={`numeric ${entry.balance < 0 ? 'expense' : ''}`}>{money(entry.balance)}</td><td className="numeric">{entry.count}</td></tr>)}
        </tbody></table></div> : <EmptyState compact title="还没有月度收支" description="录入实际流水后，自动按记账月份汇总。"/>}
      </Panel>
    </div>
    <Panel className="ledger-contract-section" title="关联合同" icon={FileSignature} actions={<span className="ledger-caption">共 {analysis.contracts.length} 份</span>}>
      {analysis.contracts.length ? <div className="table-wrap ledger-contracts"><table aria-label="项目关联合同"><thead><tr><th>合同 / 状态</th><th className="numeric">实际已收</th><th className="numeric">实际已付</th><th className="numeric">节点待收</th><th className="numeric">节点待付</th><th>计划登记</th><th>追查</th></tr></thead><tbody>
        {analysis.contracts.map((contract) => <tr key={contract.id}>
          <td><Link className="font-semibold" to={`/contracts/${contract.id}`}>{contract.name}</Link><div className="ledger-contract-meta"><Badge tone={contract.status === 'active' ? 'blue' : 'neutral'}>{contractStatuses[contract.status]}</Badge><span>{contractTypes[contract.type]} · {contract.number}</span></div><div className="muted">{contract.counterparty}</div></td>
          <td className="numeric income">{money(contract.received)}</td><td className="numeric expense">{money(contract.paid)}</td><td className="numeric">{money(contract.pending_receivable)}</td><td className="numeric">{money(contract.pending_payable)}</td>
          <td>{contract.payment_count ? `${contract.payment_count} 个节点` : <span className="muted">未登记节点</span>}{contract.unallocated_count > 0 && <div className="ledger-contract-warning">{contract.unallocated_count} 笔未关联节点</div>}</td>
          <td><Link to={`/contracts/${contract.id}`}>查看合同与节点</Link></td>
        </tr>)}
      </tbody></table></div> : <EmptyState compact title="此项目尚未关联合同" description="实际流水仍计入项目收支；待收待付在合同中登记计划节点后显示。" action={<Link className="btn btn-secondary" to="/contracts">前往合同管理</Link>}/>}
      <p className="ledger-explanation">已收、已付包含全部合同流水；待收、待付只统计节点的未结清金额，无节点的合同不以合同金额替代。</p>
    </Panel>
  </>;
}
