import { PayoutStatus } from '../payout/payout.model';
import type { BankChangeState } from '../bank-account/bank-account.model';
import type { AmountAdjustment, SlipFigures, SlipStatus } from './payroll.domain';

/** A row's state on the Payroll page. Not calculated = on the roster, no slip saved yet. */
export type PayrollRowStatus = 'not_calculated' | SlipStatus;

export interface PayrollEmployeeItem {
  employeeId: number;
  employeeCode: string;
  fullName: string;
  designation: string;
  department: string;
  employmentType: string;
  workState: string;
  dateOfJoining: string;
  dateOfLeaving: string | null;
  /** Last working day is already past (IST). Serving notice still counts as active. */
  resigned: boolean;
  bankName: string | null;
  /** Masked, `XXXX 1234`. */
  accountNo: string | null;
  ifscCode: string | null;

  status: PayrollRowStatus;
  monthDays: number | null;
  payableDays: number | null;
  lopDays: number;
  /** HR set the LOP days by hand. */
  lopOverridden: boolean;
  /** Live adjustments (incentive, bonus, other lines, LOP override) on this month. */
  adjustmentCount: number;
  /** Every amount on the saved slip; null when not calculated. */
  figures: SlipFigures | null;
  /** Why it cannot be paid now, in words; null when it can. */
  payBlocker: string | null;
  /** "Bank changed this cycle": still waiting, or changed during this pay month. */
  bankChange: BankChangeState | null;
  isPlaceholderPay: boolean;
  /** Why the slip is on hold, who held it and when; null unless on hold. */
  hold: { reason: string; byName: string | null; at: string } | null;

  // Flat copies of `figures` (0 when not calculated), kept so the current page
  // keeps working until the frontend moves to `figures`. `tds` is regular +
  // one-off TDS, so the columns still add up to `totalDeductions`.
  basic: number;
  hra: number;
  special: number;
  /** Arrears (+) or recovery (−) for months already paid. Included in gross. */
  arrears: number;
  gross: number;
  lopAmount: number;
  employeePf: number;
  professionalTax: number;
  tds: number;
  loanEmi: number;
  totalDeductions: number;
  netPay: number;
  employerPf: number;

  payoutId?: number;
  razorpayPayoutId?: string | null;
  payoutStatus: PayoutStatus | 'not_pushed';
  utr?: string | null;
  failureReason?: string | null;
}

export interface PayrollKpis {
  onPayroll: number;
  /** `onPayroll` split by whether the person still works here. */
  activeCount: number;
  resignedCount: number;
  grossPayout: number;
  netDisbursement: number;
  disbursedAmount: number;
  pendingDisbursement: number;
  pfRemittance: number;
  tdsDeposit: number;
  /** Incentive + bonus + other earnings. */
  incentives: number;
}

export interface PayrollRunView {
  status: 'open' | 'closed';
  employeeCount: number;
  lastRefreshedAt: string | null;
  lastRefreshedByName: string | null;
  closedAt: string | null;
  closedByName: string | null;
  /** Every roster person has a slip and each is paid or on hold. */
  canClose: boolean;
}

export interface PayrollMonthView {
  month: string; // YYYY-MM-01
  monthKey: string; // YYYY-MM
  monthLabel: string;
  /** When the month was last refreshed; '' before the first Refresh. */
  lastCalculatedAt: string;
  /** Null until the month is refreshed for the first time. */
  run: PayrollRunView | null;
  kpis: PayrollKpis;
  employees: PayrollEmployeeItem[];
  availableMonths: { monthKey: string; monthDate: string; label: string }[];
  /** False while salary payouts are switched off (SALARY_PUSH_ENABLED); the page disables Pay. */
  salaryPushEnabled: boolean;
  /** Why Pay is off, when it is. */
  salaryPushOffReason: string | null;
}

export interface PayrollRefreshError {
  employeeId: number;
  name: string;
  message: string;
}

export interface PayrollRefreshResult extends PayrollMonthView {
  errors: PayrollRefreshError[];
}

export interface PayrollAdjustmentItem extends AmountAdjustment {
  id: number;
  createdByName: string | null;
  createdAt: string;
}

/** What the Edit pay modal opens with. */
export interface PayrollAdjustmentsView {
  employeeId: number;
  monthKey: string;
  /** LOP days attendance and leave give, before any override. */
  attendanceLopDays: number;
  lopOverride: { lopDays: number; reason: string } | null;
  items: PayrollAdjustmentItem[];
  row: PayrollEmployeeItem;
  /** False when the month is closed or the slip is processing or paid. */
  editable: boolean;
}

/** The modal's live preview: the slip as saved now, and as it would be. */
export interface PayrollPreview {
  before: SlipFigures | null;
  after: SlipFigures;
  lopDays: number;
  payableDays: number;
}
