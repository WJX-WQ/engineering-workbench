import type { ContractType, Direction, PaymentStatus } from '../../../shared/types';
export const contractTypes: Record<ContractType, string> = { construction: '施工合同', procurement: '采购合同', subcontract: '分包合同', lease: '租赁合同' };
export const contractStatuses = { active: '履行中', completed: '已完成', terminated: '已终止' };
export const projectStatuses = { active: '进行中', completed: '已完工' };
export const supplierStatuses = { active: '合作中', paused: '暂停合作' };
export const paymentStatuses: Record<PaymentStatus, string> = { pending: '待结算', paid: '已付清', received: '已收齐', overdue: '已逾期' };
export const directions: Record<Direction, string> = { receivable: '收款', payable: '付款' };
