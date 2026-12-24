import type { SalaryComponents } from '../salary/salary.domain';
import { ctcChange } from '../compensation/compensation.domain';
import type { CompensationRecord } from '../compensation/compensation.model';
import type { AppraisalInput, AppraisalTimelineEntry, SalarySetupInput } from './salary-setup.model';

/** Above this a figure is a typo (an extra zero), not a salary. */
export const MAX_ANNUAL_CTC = 100_000_000;
/** A save may be dated at most this far ahead. */
const MAX_DAYS_AHEAD = 366;
/** Monthly parts × 12 may differ from the CTC by this much — rounding, not a mistake. */
const CTC_ROUNDING_SLACK = 12;

export interface CleanSalaryInput {
  employeeId: number;
  effectiveFrom: string;
  ctc: number;
  variablePay: number;
  bonus: number;
  revisionNote: string | null;
  components: SalaryComponents | null;
}

export type CleanResult = { ok: true; value: CleanSalaryInput } | { ok: false; error: string };

const isWholeRupees = (n: unknown): n is number =>
  typeof n === 'number' && Number.isFinite(n) && Number.isInteger(n) && n >= 0;

/** A real calendar date in YYYY-MM-DD (2026-02-30 is not). */
export function isRealDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const COMPONENT_LABELS: Record<Exclude<keyof SalaryComponents, 'professionalTaxM'>, string> = {
  basicM: 'Basic',
  hraM: 'HRA',
  specialM: 'Special allowance',
  employerPfM: 'Employer PF',
  gratuityM: 'Gratuity',
  employeePfM: 'Employee PF',
};

function cleanComponents(raw: unknown, ctc: number): { ok: true; value: SalaryComponents | null } | { ok: false; error: string } {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw !== 'object') return { ok: false, error: 'Salary components are not valid.' };
  const c = raw as Record<string, unknown>;

  for (const [key, label] of Object.entries(COMPONENT_LABELS)) {
    if (!isWholeRupees(c[key])) return { ok: false, error: `${label} must be a whole amount of zero or more.` };
  }
  const pt = c.professionalTaxM;
  if (pt !== null && pt !== undefined && !(isWholeRupees(pt) && pt <= 2500)) {
    return { ok: false, error: 'Professional tax must be between 0 and 2,500 a month.' };
  }

  const value: SalaryComponents = {
    basicM: c.basicM as number,
    hraM: c.hraM as number,
    specialM: c.specialM as number,
    employerPfM: c.employerPfM as number,
    gratuityM: c.gratuityM as number,
    employeePfM: c.employeePfM as number,
    professionalTaxM: pt === null || pt === undefined ? null : (pt as number),
  };
  if (value.basicM <= 0) return { ok: false, error: 'Basic must be more than zero.' };

  const yearly = (value.basicM + value.hraM + value.specialM + value.employerPfM + value.gratuityM) * 12;
  if (Math.abs(yearly - ctc) > CTC_ROUNDING_SLACK) {
    return {
      ok: false,
      error: `Basic + HRA + Special + Employer PF + Gratuity come to ₹${yearly.toLocaleString('en-IN')} a year, not the CTC of ₹${ctc.toLocaleString('en-IN')}.`,
    };
  }
  return { ok: true, value };
}

/**
 * One row from the page, checked and tidied before anything is written.
 * Pure: who may save it (admin, not their own row) is the service's job.
 */
export function cleanSalaryInput(raw: Partial<SalarySetupInput> | null | undefined, today: string): CleanResult {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Row is empty.' };

  const employeeId = Number(raw.employeeId);
  if (!Number.isInteger(employeeId) || employeeId <= 0) return { ok: false, error: 'Employee is missing.' };

  if (!isRealDate(raw.effectiveFrom)) return { ok: false, error: 'Effective from must be a real date.' };
  if (raw.effectiveFrom > addDays(today, MAX_DAYS_AHEAD)) {
    return { ok: false, error: 'Effective from can be at most a year ahead.' };
  }

  const ctc = raw.ctc;
  if (!isWholeRupees(ctc) || ctc <= 0) return { ok: false, error: 'Annual CTC must be a whole amount above zero.' };
  if (ctc > MAX_ANNUAL_CTC) return { ok: false, error: 'Annual CTC looks too large — check for an extra zero.' };

  const variablePay = raw.variablePay ?? 0;
  const bonus = raw.bonus ?? 0;
  if (!isWholeRupees(variablePay)) return { ok: false, error: 'Variable pay must be a whole amount of zero or more.' };
  if (!isWholeRupees(bonus)) return { ok: false, error: 'Bonus must be a whole amount of zero or more.' };

  const note = typeof raw.revisionNote === 'string' ? raw.revisionNote.trim() : '';
  if (note.length > 255) return { ok: false, error: 'Note can be at most 255 characters.' };

  const components = cleanComponents(raw.components, ctc);
  if (!components.ok) return components;

  return {
    ok: true,
    value: {
      employeeId,
      effectiveFrom: raw.effectiveFrom,
      ctc,
      variablePay,
      bonus,
      revisionNote: note || null,
      components: components.value,
    },
  };
}

// ───────────────────────────── appraisals ─────────────────────────────

/** 'YYYY-MM' plus `delta` months. */
export function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return d.toISOString().slice(0, 7);
}

/**
 * The months an appraisal may start in. From last month — December's payroll
 * is processed in January, so a December appraisal may still be entered then —
 * up to a year ahead. Further back would need arrears for months already paid.
 */
export function appraisalMonthRange(today: string): { earliestMonth: string; latestMonth: string } {
  const thisMonth = today.slice(0, 7);
  return { earliestMonth: shiftMonth(thisMonth, -1), latestMonth: shiftMonth(thisMonth, 12) };
}

export interface CleanAppraisal {
  employeeId: number;
  /** Always the 1st: payroll pays a month at one salary. */
  effectiveFrom: string;
  newCtc: number;
  note: string | null;
}

export type CleanAppraisalResult = { ok: true; value: CleanAppraisal } | { ok: false; error: string };

/** The appraisal form, checked. Pure: who may save it is the service's job. */
export function cleanAppraisalInput(raw: Partial<AppraisalInput> | null | undefined, today: string): CleanAppraisalResult {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Nothing to save.' };

  const employeeId = Number(raw.employeeId);
  if (!Number.isInteger(employeeId) || employeeId <= 0) return { ok: false, error: 'Choose the employee.' };

  const month = raw.effectiveMonth;
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    return { ok: false, error: 'Choose the month the appraisal starts.' };
  }
  const { earliestMonth, latestMonth } = appraisalMonthRange(today);
  if (month < earliestMonth) {
    return { ok: false, error: 'An appraisal can start at the earliest last month — older months are already processed.' };
  }
  if (month > latestMonth) return { ok: false, error: 'An appraisal can start at most a year ahead.' };

  const newCtc = raw.newCtc;
  if (!isWholeRupees(newCtc) || newCtc <= 0) return { ok: false, error: 'New annual CTC must be a whole amount above zero.' };
  if (newCtc > MAX_ANNUAL_CTC) return { ok: false, error: 'New annual CTC looks too large — check for an extra zero.' };

  const note = typeof raw.note === 'string' ? raw.note.trim() : '';
  if (note.length > 255) return { ok: false, error: 'Note can be at most 255 characters.' };

  return { ok: true, value: { employeeId, effectiveFrom: `${month}-01`, newCtc, note: note || null } };
}

/**
 * Someone's pay history as the timeline shows it, newest first. Each step
 * compares with the step before it; placeholders (dummy figures) are shown but
 * never used as the "before" of a real change.
 */
export function buildTimeline(
  history: CompensationRecord[],
  today: string,
  nameOf: (employeeId: number) => string | null,
): AppraisalTimelineEntry[] {
  const oldestFirst = [...history].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
  let previousReal: CompensationRecord | null = null;
  const entries: AppraisalTimelineEntry[] = [];

  oldestFirst.forEach((r, i) => {
    const previousCtc = previousReal ? previousReal.ctc : null;
    entries.push({
      effectiveFrom: r.effectiveFrom,
      ctc: r.ctc,
      previousCtc,
      ...ctcChange(previousCtc, r.ctc),
      kind: r.revisionKind === 'appraisal' ? 'appraisal' : i === 0 ? 'joining' : 'revision',
      note: r.revisionNote,
      enteredBy: r.createdBy ? nameOf(r.createdBy) : null,
      startsLater: r.effectiveFrom > today,
      isPlaceholder: Boolean(r.isPlaceholder),
    });
    if (!r.isPlaceholder) previousReal = r;
  });

  return entries.reverse();
}
