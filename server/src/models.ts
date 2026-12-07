export type TransactionType = 'income' | 'expense';
export type ContractType = 'construction' | 'procurement' | 'subcontract' | 'lease';
export type Direction = 'receivable' | 'payable';
export type PaymentStatus = 'pending' | 'paid' | 'received' | 'overdue';
export type Category = '工程款' | '材料款' | '人工费' | '办公费' | '其他';
export interface ProjectRow { id: number; name: string; location: string; status: 'active' | 'completed'; note: string; created_at: string }
export interface SupplierRow { id: number; name: string; category: string; contact: string; phone: string; address: string; tax_no: string; bank_account: string; status: 'active' | 'paused'; note: string; is_favorite: number; created_at: string }
export interface ContractRow { id: number; number: string; name: string; type: ContractType; counterparty: string; party_a: string; party_b: string; amount: number; sign_date: string; start_date: string; end_date: string; status: 'active' | 'completed' | 'terminated'; project_id: number; supplier_id: number | null; attachment_url: string | null; note: string; created_at: string; project_name?: string; supplier_name?: string | null }
export interface TransactionRow { id: number; date: string; type: TransactionType; amount: number; category: Category; project_id: number; contract_id: number | null; supplier_id: number | null; payment_id: number | null; counterparty: string; note: string; voucher_url: string | null; created_at: string; project_name?: string; contract_name?: string | null; supplier_name?: string | null; payment_name?: string | null }
export interface PaymentRow { id: number; contract_id: number; name: string; direction: Direction; amount: number; planned_date: string; actual_date: string | null; status: PaymentStatus; created_at: string }
export interface Payment extends PaymentRow { settled_amount: number; remaining_amount: number }
export interface Supplier extends SupplierRow { purchase_total: number; paid_total: number; payable_balance: number }
export interface Summary { income: number; expense: number; balance: number }
export interface ContractSummary { received: number; paid: number; receivable_total: number; payable_total: number; receivable_balance: number; payable_balance: number }
export interface ProjectAnalysis {
  project: ProjectRow;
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
  contracts: Array<ContractRow & {
    received: number;
    paid: number;
    pending_receivable: number;
    pending_payable: number;
    payment_count: number;
    unallocated_count: number;
  }>;
}
export interface Reminder { contract_id: number; contract_name: string; counterparty: string; amount: number; date: string; status: string; payment_id?: number; project_id?: number; supplier_id?: number | null; direction?: Direction }
