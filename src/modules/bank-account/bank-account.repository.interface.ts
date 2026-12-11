import type { BankChangeRecord, BankDetailsRecord, NewBankChange } from './bank-account.model';

export interface IBankAccountRepository {
  findBankDetails(employeeId: number): Promise<BankDetailsRecord | null>;

  /**
   * Saves the new details and, when money would move, records the change, in
   * one transaction. Also forgets the Razorpay fund account, so the next payout
   * creates one for the new account instead of paying the old one.
   * Returns the change id, or null when only the bank name changed.
   */
  applyChange(
    record: BankDetailsRecord,
    next: { bankName: string; accountNo: string; ifscCode: string },
    change: NewBankChange | null,
  ): Promise<number | null>;

  /** Each employee's most recent change, if they have one. */
  findLatestChanges(employeeIds: readonly number[], waitHours: number): Promise<Map<number, BankChangeRecord>>;

  findHistory(employeeId: number, waitHours: number, limit: number): Promise<BankChangeRecord[]>;

  /** Approves only if still unapproved, not made by the approver, and still waiting. */
  approveChange(changeId: number, approverId: number, waitHours: number): Promise<boolean>;

  recordAudit(actor: number, action: string, employeeId: number, after: unknown): Promise<void>;
}
