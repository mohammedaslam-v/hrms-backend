/**
 * How a bank account number is shown to anyone other than its owner.
 *
 * Shared because several modules hand account numbers to the screen (payroll,
 * profile, salary slips) and they must all hide them the same way. Only the
 * last four digits ever leave the backend unmasked; the full number is read
 * through the bank-account module's logged "reveal".
 */
export const accountLast4 = (accountNo: string | null | undefined): string | null => {
  const digits = (accountNo ?? '').replace(/\s+/g, '');
  return digits ? digits.slice(-4) : null;
};

/** `XXXX 1234`, or null when there is no account on file. */
export const maskAccount = (accountNo: string | null | undefined): string | null => {
  const last4 = accountLast4(accountNo);
  return last4 ? `XXXX ${last4}` : null;
};
