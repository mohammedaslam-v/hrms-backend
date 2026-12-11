import { env } from '../config/env';

/**
 * Whether salary may be sent to the bank from Payroll.
 *
 * Off on a real Razorpay setup until SALARY_PUSH_ENABLED=true: salary must not
 * go out before Razorpay's confirmations (the signed webhook) can reach us,
 * or rows would sit on "Processing" with nobody told the money left.
 * Mock mode (no real money) is always allowed, so local testing works.
 *
 * Shared because Payouts enforces it and Payroll shows it on the page.
 */
export function isSalaryPushAllowed(opts?: {
  enabled?: boolean;
  razorpayMode?: 'live' | 'test' | 'mock';
  keysConfigured?: boolean;
}): boolean {
  const mode = opts?.razorpayMode ?? env.razorpay.mode;
  const hasKeys = opts?.keysConfigured ?? Boolean(env.razorpay.key && env.razorpay.secret);
  const mock = mode === 'mock' || !hasKeys;
  return mock || (opts?.enabled ?? env.payroll.salaryPushEnabled);
}

export const SALARY_PUSH_OFF_MESSAGE =
  'Salary payments are switched off until Razorpay confirmations are set up. Everything else on Payroll still works.';
