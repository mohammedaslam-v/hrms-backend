import type {
  ApproveBankChangeDto,
  BankAccountView,
  BankChangeRecord,
  BankChangeState,
  BankRequestView,
  ChangeBankDetailsDto,
  MyBankView,
  RequestDecisionDto,
} from './bank-account.model';

export interface IBankAccountService {
  /** Admin: masked details, the latest change and its history. */
  getForAdmin(viewerId: number, employeeId: number): Promise<BankAccountView>;

  /**
   * Admin + OTP, for someone else: a new account becomes a request two other
   * admins must approve. A bank-name-only fix is saved at once.
   */
  change(viewerId: number, employeeId: number, dto: ChangeBankDetailsDto): Promise<BankAccountView>;

  /** A second admin + OTP: lets the new account be paid before the wait ends. */
  approve(viewerId: number, employeeId: number, dto: ApproveBankChangeDto): Promise<BankAccountView>;

  /** Admin: the full number, once, and the look is logged. */
  reveal(viewerId: number, employeeId: number): Promise<{ accountNo: string | null }>;

  /** Latest change per employee, for Payroll's badge and Pay button. */
  latestChanges(employeeIds: readonly number[]): Promise<Map<number, BankChangeRecord>>;

  toState(change: BankChangeRecord, viewerId: number): BankChangeState;

  /** Throws 409 while the employee's account is waiting after a change. Called before any money moves. */
  assertPayable(employeeId: number): Promise<void>;

  // ── the employee's own account ──

  /** Masked details, the open or latest request, and whether today is locked (days 1–6). */
  getMine(viewerId: number): Promise<MyBankView>;

  /** Emails the employee a step-up code for submitting a request. */
  requestMyOtp(viewerId: number, ipAddress: string | null): Promise<{ challengeId: string; sentTo: string }>;

  /** Employee + OTP: asks for a new account; one admin approves. Refused on days 1–6. */
  submitMine(viewerId: number, dto: ChangeBankDetailsDto): Promise<MyBankView>;

  cancelMine(viewerId: number, requestId: number): Promise<MyBankView>;

  // ── admin: requests ──

  listRequests(viewerId: number, status: string | null): Promise<BankRequestView[]>;

  /** Waiting requests this admin may approve, for the pop-up. */
  countAwaitingMe(viewerId: number): Promise<{ count: number }>;

  /** Admin + OTP. The final approval applies the new account at once. */
  approveRequest(viewerId: number, requestId: number, dto: RequestDecisionDto): Promise<BankRequestView>;

  /** Admin, with a written reason. */
  rejectRequest(viewerId: number, requestId: number, reason: string): Promise<BankRequestView>;

  /** The admin who entered it withdraws it. */
  cancelRequest(viewerId: number, requestId: number): Promise<BankRequestView>;
}
