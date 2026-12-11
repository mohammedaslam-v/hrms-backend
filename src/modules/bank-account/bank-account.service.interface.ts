import type {
  ApproveBankChangeDto,
  BankAccountView,
  BankChangeRecord,
  BankChangeState,
  ChangeBankDetailsDto,
} from './bank-account.model';

export interface IBankAccountService {
  /** Admin: masked details, the latest change and its history. */
  getForAdmin(viewerId: number, employeeId: number): Promise<BankAccountView>;

  /** Admin + OTP: saves new details, logs them, starts the wait and emails the employee and HR. */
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
}
