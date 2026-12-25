import type { BankRequestSource, BankRequestStatus } from './bank-account.domain';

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
  /** A change waiting for admin approval, if any. */
  pendingRequest: BankRequestView | null;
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

/**
 * One row of `hrms_bank_change_requests`. The new full account number is held
 * encrypted and is decrypted only to apply an approved request; this record
 * carries the last four digits.
 */
export interface BankRequestRecord {
  id: number;
  employeeId: number;
  employeeName: string;
  employeeCode: string;
  department: string | null;
  source: BankRequestSource;
  requestedBy: number;
  requestedByName: string | null;
  requestedAt: string;
  status: BankRequestStatus;
  oldBankName: string | null;
  oldLast4: string | null;
  oldIfsc: string | null;
  newBankName: string;
  newLast4: string;
  newIfsc: string;
  approvalsNeeded: number;
  firstApprovedBy: number | null;
  firstApprovedByName: string | null;
  firstApprovedAt: string | null;
  finalApprovedBy: number | null;
  finalApprovedByName: string | null;
  finalApprovedAt: string | null;
  rejectedBy: number | null;
  rejectedByName: string | null;
  rejectedAt: string | null;
  rejectReason: string | null;
}

export interface NewBankRequest {
  employeeId: number;
  source: BankRequestSource;
  requestedBy: number;
  oldBankName: string | null;
  oldLast4: string | null;
  oldIfsc: string | null;
  newBankName: string;
  newAccountNo: string;
  newLast4: string;
  newIfsc: string;
  approvalsNeeded: number;
}

/** What a screen is told about a request. Never a full account number. */
export interface BankRequestView {
  requestId: number;
  employeeId: number;
  employeeName: string;
  employeeCode: string;
  department: string | null;
  /** 'employee' = the person asked for it; 'admin' = an admin entered it for them. */
  source: BankRequestSource;
  requestedByName: string | null;
  requestedAt: string;
  status: BankRequestStatus;
  oldBankName: string | null;
  oldLast4: string | null;
  oldIfsc: string | null;
  newBankName: string;
  newLast4: string;
  newIfsc: string;
  approvalsNeeded: number;
  approvals: { name: string | null; at: string }[];
  rejectedByName: string | null;
  rejectedAt: string | null;
  rejectReason: string | null;
  /** The viewer may approve it now. */
  canApprove: boolean;
  /** Why not, when the viewer is an admin and the request is waiting. */
  approveBlockedReason: string | null;
  /** The viewer may reject it (an admin who neither made it nor owns the account). */
  canReject: boolean;
  /** The viewer made it and it is still waiting, so they may withdraw it. */
  canCancel: boolean;
}

/** The signed-in employee's own account, masked, and their request if one is open. */
export interface MyBankView {
  bankName: string | null;
  accountNoMasked: string | null;
  ifscCode: string | null;
  /** Their open request, or the latest decided one (so a rejection is seen). */
  request: BankRequestView | null;
  /** Null when they may submit today; otherwise why not. */
  lockedReason: string | null;
}

export interface RequestDecisionDto {
  challengeId?: string;
  otp?: string;
}
