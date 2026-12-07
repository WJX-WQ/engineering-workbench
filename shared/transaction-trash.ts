import type { ListResult, Transaction } from './types';

/** Pending deletion only; id identifies the archive, transaction_id the original row. */
export interface TransactionTrashEntry {
  id: number;
  transaction_id: number;
  deleted_at: string;
  transaction: Transaction;
}
export type TransactionTrashList = ListResult<TransactionTrashEntry>;
