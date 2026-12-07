export type TransactionType = 'income' | 'expense';
export type ContractType = 'construction' | 'procurement' | 'subcontract' | 'lease';
export type Direction = 'receivable' | 'payable';
export type PaymentStatus = 'pending' | 'paid' | 'received' | 'overdue';
export const categories = ['工程款','材料款','人工费','办公费','其他'] as const;
export type Category = typeof categories[number];
export interface Project { id:number; name:string; location:string; status:'active'|'completed'; note:string; created_at:string }
export interface Memo { id:number; title:string; content:string; project_id:number|null; project_name:string|null; created_at:string; updated_at:string }
export type MemoInput = Pick<Memo,'title'|'content'|'project_id'>;
export interface Summary { income:number; expense:number; balance:number }
export interface Transaction { id:number; date:string; type:TransactionType; amount:number; category:Category; project_id:number; contract_id:number|null; supplier_id:number|null; payment_id:number|null; counterparty:string; note:string; voucher_url:string|null; created_at:string; project_name?:string; contract_name?:string|null; supplier_name?:string|null; payment_name?:string|null }
export type TransactionInput = Omit<Transaction,'id'|'created_at'|'project_name'|'contract_name'|'supplier_name'|'payment_name'>;
export interface Contract { id:number; number:string; name:string; type:ContractType; counterparty:string; party_a:string; party_b:string; amount:number; sign_date:string; start_date:string; end_date:string; status:'active'|'completed'|'terminated'; project_id:number; supplier_id:number|null; attachment_url:string|null; note:string; created_at:string; project_name?:string; supplier_name?:string|null }
export type ContractInput = Omit<Contract,'id'|'created_at'|'project_name'|'supplier_name'>;
export interface Payment { id:number; contract_id:number; name:string; direction:Direction; amount:number; planned_date:string; actual_date:string|null; status:PaymentStatus; created_at:string; settled_amount:number; remaining_amount:number }
export interface ContractSummary { received:number; paid:number; receivable_total:number; payable_total:number; receivable_balance:number; payable_balance:number }
export interface ContractDetail extends Contract { summary:ContractSummary; payments:Payment[]; transactions:Transaction[] }
export interface Supplier { id:number; name:string; category:string; contact:string; phone:string; address:string; tax_no:string; bank_account:string; status:'active'|'paused'; note:string; is_favorite:number; created_at:string; purchase_total:number; paid_total:number; payable_balance:number }
export type SupplierInput = Omit<Supplier,'id'|'created_at'|'purchase_total'|'paid_total'|'payable_balance'>;
export interface SupplierDetail extends Supplier { summary:{purchase_total:number;paid_total:number;payable_balance:number}; contracts:Contract[]; transactions:Transaction[] }
export interface ListResult<T> {items:T[];total:number}
export interface TransactionList extends ListResult<Transaction> {summary:Summary}
export interface ProjectLedger extends TransactionList {project:Project}
export interface ProjectAnalysis {
  project: Project;
  summary: Summary;
  transaction_count: number;
  expense_categories: Array<{ category: Category; amount: number; count: number }>;
  monthly: Array<Summary & { month: string; count: number }>;
  pending: {
    receivable: number;
    payable: number;
    overdue_receivable: number;
    overdue_payable: number;
    receivable_count: number;
    payable_count: number;
    unscheduled_contracts: number;
    unallocated_transactions: number;
  };
  contracts: Array<Contract & {
    received: number;
    paid: number;
    pending_receivable: number;
    pending_payable: number;
    payment_count: number;
    unallocated_count: number;
  }>;
}
export interface Reminder {contract_id:number;contract_name:string;counterparty:string;amount:number;date:string;status:string;payment_id?:number;project_id?:number;supplier_id?:number|null;direction?:Direction}
export interface Dashboard {today:string;month:string;summary:Summary;recent_transactions:Transaction[];reminders:{expiring:Reminder[];payable:Reminder[];receivable:Reminder[]};suppliers:Supplier[]}
export interface UploadResult {url:string;original_name:string}

export type MaterialPriceTaxStatus = 'included'|'excluded'|'unspecified';
export interface MaterialPrice {
  id:number;
  supplier_id:number;
  supplier_name:string;
  material_name:string;
  category:string;
  specification:string;
  brand:string;
  unit:string;
  unit_price:number;
  quote_date:string;
  tax_status:MaterialPriceTaxStatus;
  notes:string;
  created_at:string;
  updated_at:string;
}
export type MaterialPriceInput = Omit<MaterialPrice,'id'|'supplier_name'|'created_at'|'updated_at'>;
export interface MaterialPriceListResult {
  items:MaterialPrice[];
  total:number;
  summary:{supplier_count:number;material_count:number};
}
export interface MaterialPriceHistoryResult {items:MaterialPrice[];total:number}
