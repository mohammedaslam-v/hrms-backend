/** An employee's bank details as stored. `accountNo` is the full number: never send it to a screen. */
export interface BankDetailsRecord {
  employeeId: number;
  employeeCode: string;
  fullName: string;
  workEmail: string | null;
  /** The linked `admins` row, which mirrors the bank columns for the legacy portal. */
  adminId: number | null;
  bankName: string | null;
  accountNo: string | null;
  ifscCode: string | null;
}

/**
 * One row of `hrms_bank_changes`. Holds only the last four digits: the history
 * must be readable without ever exposing a full account number.
 *
 * `holdUntil` and `onHold` are worked out by the database (NOW() against
 * changed_at), so they agree with every other timestamp in the table.
 */
export interface BankChangeRecord {
  id: number;
  employeeId: number;
  changedBy: number;
  changedByName: string | null;
  changedAt: string;
  oldBankName: string | null;
  newBankName: string | null;
  oldLast4: string | null;
  newLast4: string | null;
  oldIfsc: string | null;
  newIfsc: string | null;
  approvedBy: number | null;
  approvedByName: string | null;
  approvedAt: string | null;
  holdUntil: string;
  onHold: boolean;
}

/** What the screen is told about the latest change, for a badge or a blocked Pay button. */
export interface BankChangeState {
  changeId: number;
  changedAt: string;
  changedByName: string | null;
  holdUntil: string;
  onHold: boolean;
  approvedByName: string | null;
  approvedAt: string | null;
  oldLast4: string | null;
  newLast4: string | null;
  /** The viewer may approve it early: it is on hold and they did not make the change. */
  canApprove: boolean;
}

export interface BankAccountView {
  employeeId: number;
  fullName: string;
  employeeCode: string;
  bankName: string | null;
  /** `XXXX 1234`. The full number comes only from the logged reveal. */
  accountNoMasked: string | null;
  ifscCode: string | null;
  latestChange: BankChangeState | null;
  history: BankChangeState[];
  waitHours: number;
}

export interface ChangeBankDetailsDto {
  bankName: string;
  accountNo: string;
  ifscCode: string;
  challengeId?: string;
  otp?: string;
}

export interface ApproveBankChangeDto {
  challengeId?: string;
  otp?: string;
}

export interface NewBankChange {
  employeeId: number;
  changedBy: number;
  oldBankName: string | null;
  newBankName: string;
  oldLast4: string | null;
  newLast4: string;
  oldIfsc: string | null;
  newIfsc: string;
}
