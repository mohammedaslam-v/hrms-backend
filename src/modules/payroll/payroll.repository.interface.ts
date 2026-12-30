import type {
  ComputedSlip,
  PayrollAdjustment,
  RunStatus,
  RunTotals,
  SlipStatus,
} from './payroll.domain';

export interface PayrollEmployeeDbRow {
  id: number;
  employeeCode: string;
  fullName: string;
  designation: string;
  department: string;
  employmentType: string;
  workState: string;
  dateOfJoining: string;
  dateOfLeaving: string | null;
  bankName: string | null;
  accountNo: string | null;
  ifscCode: string | null;
}

export interface PayrollPayoutDbInfo {
  id: number;
  razorpayPayoutId: string | null;
  status: string;
  utr: string | null;
  failureReason: string | null;
}

/** One month's run. `totals` is decrypted; null before the first Refresh. */
export interface PayrollRunRow {
  id: number;
  month: string;
  status: RunStatus;
  employeeCount: number;
  totals: RunTotals | null;
  lastRefreshedAt: string | null;
  lastRefreshedByName: string | null;
  closedAt: string | null;
  closedByName: string | null;
}

/** One saved slip, figures decrypted. */
export interface PayrollSlipRow {
  id: number;
  employeeId: number;
  month: string;
  status: SlipStatus;
  isContractor: boolean;
  computed: ComputedSlip;
  payoutId: number | null;
  computedAt: string;
  paidAt: string | null;
  /** Set while the slip is on hold: why, who held it and when. */
  hold: SlipHold | null;
}

export interface SlipHold {
  reason: string;
  byName: string | null;
  at: string;
}

/** One live adjustment, decrypted. */
export interface StoredAdjustment {
  id: number;
  employeeId: number;
  adjustment: PayrollAdjustment;
  createdByName: string | null;
  createdAt: string;
}

/** A slip to write: what computeSlip returned, for one person. */
export interface SlipToSave {
  employeeId: number;
  isContractor: boolean;
  computed: ComputedSlip;
}

export type SaveAdjustmentsOutcome = 'saved' | 'closed' | 'not_editable';
export type CloseRunOutcome = 'closed' | 'not_open' | 'unpaid';
export type LockSlipForPayoutResult =
  | { ok: true; slip: PayrollSlipRow }
  | { ok: false; reason: 'no_run' | 'closed' | 'not_found' | 'not_payable'; status?: SlipStatus };

/**
 * What the salary module reads from payroll: HR's adjustments. Kept as its own
 * small contract so the salary service depends on two read methods, not on the
 * whole payroll store.
 */
export interface IPayrollAdjustmentReader {
  /** Live adjustments for one person's month, in the order they were saved. */
  adjustmentsFor(employeeId: number, month: string): Promise<PayrollAdjustment[]>;
  /** LOP days HR set by hand, by YYYY-MM, for the months asked. Months without one are absent. */
  lopOverridesFor(employeeId: number, months: string[]): Promise<Map<string, number>>;
  /** Saved slip for one person's month, or null when not refreshed yet. */
  findSlip?(employeeId: number, month: string): Promise<PayrollSlipRow | null>;
  /** Saved slips for one person across the given YYYY-MM months. */
  findSlipsForEmployee?(employeeId: number, months: string[]): Promise<PayrollSlipRow[]>;
}

/**
 * Payroll storage. Every amount is sealed and opened here, through the
 * payroll.domain helpers; callers only ever see plain figures.
 *
 * The write methods that touch more than one row run in one transaction and
 * re-check the rules that matter for money (run open, slip editable) under a
 * row lock, so two admins clicking at once cannot both win.
 */
export interface IPayrollRepository extends IPayrollAdjustmentReader {
  // roster
  findActiveEmployeesForMonth(startDate: string, endDate: string): Promise<PayrollEmployeeDbRow[]>;
  findEmployeesByIds(ids: number[]): Promise<PayrollEmployeeDbRow[]>;
  findPayoutsMapForMonth(monthDate: string): Promise<Map<number, PayrollPayoutDbInfo>>;

  // runs and slips
  findRun(month: string): Promise<PayrollRunRow | null>;
  findSlips(month: string): Promise<PayrollSlipRow[]>;
  findSlip(employeeId: number, month: string): Promise<PayrollSlipRow | null>;

  // adjustments
  findAdjustments(employeeId: number, month: string): Promise<StoredAdjustment[]>;
  findAdjustmentsForMonth(month: string): Promise<StoredAdjustment[]>;

  /**
   * Saves a Refresh in one transaction: creates the run if needed, refuses a
   * closed run (returns null), upserts every slip without touching processing
   * or paid ones, deletes drafts for people no longer on the roster, and
   * re-seals the month totals. Returns the run after saving.
   */
  saveRefresh(month: string, slips: SlipToSave[], rosterIds: number[], by: number): Promise<PayrollRunRow | null>;

  /**
   * Replaces one person's adjustments for the month (old ones are soft-deleted,
   * kept for the audit trail) and saves their recomputed slip, in one
   * transaction. Refuses a closed run, or a slip that is processing or paid.
   */
  saveAdjustments(
    employeeId: number,
    month: string,
    adjustments: PayrollAdjustment[],
    slip: SlipToSave | null,
    by: number,
  ): Promise<SaveAdjustmentsOutcome>;

  /**
   * Moves a slip between statuses when it is in one of `from` and the run is
   * open. True when it moved. `hold` is recorded with the move; any move
   * without one (a release) clears the previous hold reason.
   */
  setSlipStatus(
    employeeId: number,
    month: string,
    to: SlipStatus,
    from: SlipStatus[],
    hold?: { reason: string; by: number } | null,
  ): Promise<boolean>;

  /**
   * Atomically locks the run and slip under FOR UPDATE, verifies the run is
   * open and the slip is draft or failed, and transitions it to `processing`.
   * Prevents double-payout races before calling RazorpayX.
   */
  lockSlipForPayout(employeeId: number, month: string): Promise<LockSlipForPayoutResult>;

  /**
   * Undoes `lockSlipForPayout` when nothing reached the bank: moves the slip from
   * `processing` back to `to` (its status before the lock). True when it moved.
   */
  releaseSlipLock(slipId: number, to: 'draft' | 'failed'): Promise<boolean>;

  /** Records the hrms_payouts.id on the slip. */
  linkSlipPayout(slipId: number, payoutId: number): Promise<void>;

  /**
   * Applies a bank outcome (`paid` or `failed`) to the slip linked to `payoutId`.
   * Returns the affected slip metadata only when the status actually changed (idempotent).
   */
  markSlipPayoutOutcome(
    payoutId: number,
    outcome: 'paid' | 'failed',
  ): Promise<{ slipId: number; employeeId: number; month: string } | null>;

  /** Closes the run when it is open and every slip is paid or on hold. */
  closeRun(month: string, by: number): Promise<CloseRunOutcome>;

  /** One audit row. `after` must carry no amounts, labels or notes. */
  recordAudit(actor: number, action: string, entityType: string, entityId: number | null, after: unknown): Promise<void>;
}
