import type { BankRequestStatus } from './bank-account.domain';
import type {
  BankChangeRecord,
  BankDetailsRecord,
  BankRequestRecord,
  NewBankChange,
  NewBankRequest,
} from './bank-account.model';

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

  // ── change requests ──

  /** Saves a waiting request; the full account number is stored encrypted. */
  createRequest(req: NewBankRequest): Promise<number>;

  findRequest(requestId: number): Promise<BankRequestRecord | null>;

  /** The employee's open request, else their most recent one. */
  findLatestRequest(employeeId: number): Promise<BankRequestRecord | null>;

  listRequests(filter: { status: BankRequestStatus | null; limit: number }): Promise<BankRequestRecord[]>;

  /** First of two approvals. False if someone got there first or the approver may not. */
  recordFirstApproval(requestId: number, approverId: number): Promise<boolean>;

  /**
   * Final approval: marks the request approved and applies it to the employee
   * (logging the change as already approved), in one transaction.
   * Null when the request was no longer waiting or the approver may not.
   */
  completeRequest(
    request: BankRequestRecord,
    approverId: number,
    record: BankDetailsRecord,
    change: NewBankChange | null,
  ): Promise<{ changeId: number | null } | null>;

  rejectRequest(requestId: number, rejectedBy: number, reason: string): Promise<boolean>;

  /** Only the person who made it, and only while waiting. */
  cancelRequest(requestId: number, requestedBy: number): Promise<boolean>;
}
