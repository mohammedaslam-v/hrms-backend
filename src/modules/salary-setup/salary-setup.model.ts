import type { HigherTdsReason, PanStatus, SalaryComponents } from '../salary/salary.domain';

/**
 * Salary setup: one admin screen listing every current employee with their
 * pay, editable in the row and saved one row or many at a time.
 *
 * Every save is a new revision in hrms_employee_compensation (the same store
 * and encryption as the salary popup on My page), dated from the row's
 * "Effective from" — so past months keep the pay they were worked at.
 */

/** Who the row is about. */
export interface SalarySetupEmployee {
  employeeId: number;
  employeeCode: string;
  fullName: string;
  designation: string | null;
  department: string | null;
  category: string | null;
  workState: string;
  dateOfJoining: string | null;
  /**
   * Paid a flat retainer (CTC ÷ 12) with 1% TDS — no Basic/HRA split, PF, PT or
   * gratuity. Same rule as payroll: "contract" in employment type, designation
   * or department.
   */
  isContractor: boolean;
}

/**
 * The latest saved revision, as the row is prefilled with it. It may be dated
 * after today (saved for next month): `startsLater` says so, and payroll keeps
 * using the earlier one until that date.
 */
export interface SalarySetupCurrent {
  startsLater: boolean;
  effectiveFrom: string;
  ctc: number;
  variablePay: number;
  bonus: number;
  revisionNote: string | null;
  /** Monthly components HR set by hand; null means the formula applies. */
  components: SalaryComponents | null;
  /** A dummy figure awaiting the real one. */
  isPlaceholder: boolean;
}

export interface SalarySetupRow extends SalarySetupEmployee {
  current: SalarySetupCurrent | null;
}

export interface SalarySetupView {
  rows: SalarySetupRow[];
  /** The viewer's own id: their row is shown read-only (nobody sets their own pay). */
  viewerId: number;
  today: string;
}

/** One row as the page sends it. */
export interface SalarySetupInput {
  employeeId: number;
  effectiveFrom: string;
  ctc: number;
  variablePay?: number;
  bonus?: number;
  revisionNote?: string | null;
  /** Null (or absent) = use the formula; otherwise HR's own monthly figures. */
  components?: SalaryComponents | null;
}

export interface SalarySetupResult {
  employeeId: number;
  ok: boolean;
  error?: string;
}

/** The most rows one save may carry — the whole company, with room to grow. */
export const MAX_ROWS_PER_SAVE = 500;

// ───────────────────────────── appraisals ─────────────────────────────

/**
 * What a revision was, on the timeline: the first pay on record ("joining"),
 * an appraisal entered on the Appraisals tab, or any other salary update
 * (Salary setup, a correction).
 */
export type TimelineKind = 'joining' | 'appraisal' | 'revision';

/** One step in someone's pay history, newest first on the page. */
export interface AppraisalTimelineEntry {
  effectiveFrom: string;
  ctc: number;
  previousCtc: number | null;
  increase: number | null;
  increasePct: number | null;
  kind: TimelineKind;
  note: string | null;
  /** Who saved it, by name, when known. */
  enteredBy: string | null;
  /** Dated after today: agreed, not started. */
  startsLater: boolean;
  isPlaceholder: boolean;
}

export interface AppraisalEmployeeRow extends SalarySetupEmployee {
  /** Pay in force today; null when none has started. */
  currentCtc: number | null;
  currentSince: string | null;
  /** The latest appraisal whose date has arrived; a future one is not "last" yet. */
  lastAppraisal: { effectiveFrom: string; increasePct: number | null } | null;
  /** The next appraisal saved with a date still ahead, if any. */
  upcomingAppraisal: { effectiveFrom: string; increasePct: number | null } | null;
  /** Appraisals that have taken effect. */
  appraisalCount: number;
  timeline: AppraisalTimelineEntry[];
}

export interface AppraisalsView {
  rows: AppraisalEmployeeRow[];
  viewerId: number;
  today: string;
  /** The months an appraisal may start in (YYYY-MM), inclusive. */
  earliestMonth: string;
  latestMonth: string;
}

/** One appraisal as the page sends it. It always starts on the 1st of a month. */
export interface AppraisalInput {
  employeeId: number;
  /** YYYY-MM */
  effectiveMonth: string;
  newCtc: number;
  note?: string | null;
}

// ───────────────────────────── PAN status ─────────────────────────────

/** One person's PAN and the status HR marked after checking the Income Tax portal. */
export interface PanStatusRow {
  employeeId: number;
  employeeCode: string;
  fullName: string;
  designation: string | null;
  department: string | null;
  category: string | null;
  isContractor: boolean;
  /** The PAN on record (HR needs it to check the portal); null when none. */
  pan: string | null;
  /** False when the PAN is missing or not in the right shape — the higher TDS rate then applies. */
  hasValidPan: boolean;
  /** Null = not checked yet. */
  panStatus: PanStatus | null;
  checkedAt: string | null;
  checkedBy: string | null;
  /** Whether payroll takes the higher TDS rate for them, and why. */
  higherTds: HigherTdsReason | null;
}

export interface PanStatusView {
  rows: PanStatusRow[];
  viewerId: number;
}

/** One change from the page: a status, or null to go back to "not checked". */
export interface PanStatusInput {
  employeeId: number;
  status: PanStatus | null;
}
