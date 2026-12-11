import type { BankChangeRecord, BankChangeState } from './bank-account.model';

/** Wait before a changed account can be paid, unless a second admin approves it sooner. */
export const DEFAULT_BANK_CHANGE_WAIT_HOURS = 48;

const IFSC = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const ACCOUNT = /^\d{6,20}$/;

export interface CleanBankInput {
  bankName: string;
  accountNo: string;
  ifscCode: string;
}

/** Normalises what an admin typed, or says what is wrong with it. */
export function cleanBankInput(input: {
  bankName?: unknown;
  accountNo?: unknown;
  ifscCode?: unknown;
}): CleanBankInput | { error: string } {
  const bankName = typeof input.bankName === 'string' ? input.bankName.trim().replace(/\s+/g, ' ') : '';
  const accountNo = typeof input.accountNo === 'string' ? input.accountNo.replace(/\s+/g, '') : '';
  const ifscCode = typeof input.ifscCode === 'string' ? input.ifscCode.trim().toUpperCase() : '';

  if (bankName.length < 2 || bankName.length > 100) return { error: 'Enter the bank name.' };
  if (!ACCOUNT.test(accountNo)) return { error: 'Account number must be 6 to 20 digits.' };
  if (!IFSC.test(ifscCode)) return { error: 'IFSC must look like ABCD0123456 (11 characters, fifth is 0).' };
  return { bankName, accountNo, ifscCode };
}

/**
 * Whether money would go somewhere new. A bank-name spelling fix is not: the
 * account number and IFSC are what the bank routes on.
 */
export const movesMoney = (
  current: { accountNo: string | null; ifscCode: string | null },
  next: { accountNo: string; ifscCode: string },
): boolean =>
  (current.accountNo ?? '').replace(/\s+/g, '') !== next.accountNo ||
  (current.ifscCode ?? '').trim().toUpperCase() !== next.ifscCode;

/** A second admin, never the one who made the change, may approve while it is still on hold. */
export const canApproveChange = (change: BankChangeRecord, viewerId: number): boolean =>
  change.onHold && change.approvedAt === null && change.changedBy !== viewerId;

export const toChangeState = (change: BankChangeRecord, viewerId: number): BankChangeState => ({
  changeId: change.id,
  changedAt: change.changedAt,
  changedByName: change.changedByName,
  holdUntil: change.holdUntil,
  onHold: change.onHold,
  approvedByName: change.approvedByName,
  approvedAt: change.approvedAt,
  oldLast4: change.oldLast4,
  newLast4: change.newLast4,
  canApprove: canApproveChange(change, viewerId),
});

/**
 * Shown on Payroll as "Bank changed this cycle": the change is still on hold,
 * or it happened during the month being paid.
 */
export const isChangeInCycle = (change: BankChangeRecord, payMonth: string): boolean =>
  change.onHold || change.changedAt.slice(0, 7) >= payMonth;

/** Why a payment to this employee must wait, or null when it may go. */
export function bankHoldBlocker(change: BankChangeRecord | null | undefined): string | null {
  if (!change || !change.onHold) return null;
  const until = change.holdUntil.slice(0, 16);
  return `Bank account was changed on ${change.changedAt.slice(0, 16)}. It can be paid after ${until}, or sooner if a second admin approves the change.`;
}
