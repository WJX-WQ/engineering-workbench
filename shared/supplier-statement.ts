export interface SupplierStatementRow {
  id: number;
  event_type: 'purchase' | 'payment' | 'refund';
  date: string;
  project_name: string;
  contract_number: string;
  contract_name: string;
  description: string;
  purchase_amount: number;
  payment_amount: number;
  refund_amount: number;
  balance: number;
  transaction_id: number | null;
  contract_id: number | null;
}
export interface SupplierStatement {
  supplier: { id: number; name: string; contact: string; phone: string };
  filters: { start_date: string; end_date: string; project_id: number | null; project_name: string };
  summary: { opening_balance: number; purchase_total: number; payment_total: number; refund_total: number; closing_balance: number };
  rows: SupplierStatementRow[];
  scope_note: string;
}
