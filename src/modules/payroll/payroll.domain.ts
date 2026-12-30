/**
 * Payroll rules: how one person's slip for one month is worked out, how it is
 * sealed for storage, and which state changes are allowed.
 *
 * Pure — no database, no clock, no request. The service gathers the inputs
 * (compensation, attendance LOP, loans, arrears, adjustments), calls
 * `computeSlip`, and stores what comes back. Everything that decides an amount
 * is here, so it can be read and tested in one place.
 *
 * With no adjustments, `computeSlip` gives exactly the figures
 * SalaryService.getMySalary builds today. That is what lets the saved slips
 * replace the live ones without anybody's pay moving.
 */

import type { IFieldCipher } from '../../shared/field-cipher';
import { COMPANY_CONFIG, computeTax, type HigherTdsReason } from '../salary/salary.domain';

// ───────────────────────────── months ─────────────────────────────

/** True for a YYYY-MM month key. */
export const isMonthKey = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);

/** Days in a YYYY-MM month. */
export function daysInMonth(month: string): number {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

// ─────────────────────────── adjustments ───────────────────────────

export const ADJUSTMENT_KINDS = [
  'incentive',
  'bonus',
  'other_earning',
  'other_deduction',
  'lop_override',
] as const;
export type AdjustmentKind = (typeof ADJUSTMENT_KINDS)[number];

export const isAdjustmentKind = (value: unknown): value is AdjustmentKind =>
  typeof value === 'string' && (ADJUSTMENT_KINDS as readonly string[]).includes(value);

/** An amount HR adds for one month: incentive, bonus, other earning or deduction. */
export interface AmountAdjustment {
  kind: Exclude<AdjustmentKind, 'lop_override'>;
  amount: number;
  label: string;
  note: string | null;
}

/** HR's replacement for the LOP days attendance gives. */
export interface LopOverrideAdjustment {
  kind: 'lop_override';
  lopDays: number;
  reason: string;
}

export type PayrollAdjustment = AmountAdjustment | LopOverrideAdjustment;

/** Largest single adjustment accepted: a typo guard, not a policy. */
export const MAX_ADJUSTMENT_AMOUNT = 10_000_000;

/**
 * Checks one adjustment as HR typed it. Returns the problem in words, or null
 * when it is fine. Amounts are whole rupees, LOP days whole or half days.
 */
export function adjustmentProblem(a: PayrollAdjustment, monthDays: number): string | null {
  if (a.kind === 'lop_override') {
    if (!Number.isFinite(a.lopDays) || a.lopDays < 0 || a.lopDays > monthDays) {
      return `LOP days must be between 0 and ${monthDays}.`;
    }
    if (Math.round(a.lopDays * 2) !== a.lopDays * 2) return 'LOP days must be whole or half days.';
    if (!a.reason.trim()) return 'Give a reason for changing the LOP days.';
    return null;
  }
  if (!Number.isInteger(a.amount) || a.amount <= 0) return 'Amount must be a whole number of rupees above 0.';
  if (a.amount > MAX_ADJUSTMENT_AMOUNT) return 'Amount is too large.';
  if (!a.label.trim()) return 'Give the amount a label.';
  if (a.label.length > 100) return 'Label must be 100 characters or fewer.';
  return null;
}

/** Most amount lines one person may have in a month: a typo guard. */
export const MAX_ADJUSTMENT_LINES = 30;

/**
 * Reads the Edit pay form as it arrives over HTTP:
 * `{ lopOverride: { lopDays, reason } | null, items: [{ kind, amount, label, note }] }`.
 *
 * Returns the adjustments in storage order (amounts first, the LOP override
 * last, so it is the one effectiveLopDays picks) and every problem found, in
 * words. The caller saves nothing unless `problems` is empty.
 */
export function parseAdjustmentBody(
  body: unknown,
  monthDays: number,
): { adjustments: PayrollAdjustment[]; problems: string[] } {
  const problems: string[] = [];
  const adjustments: PayrollAdjustment[] = [];
  const b = (body ?? {}) as { lopOverride?: unknown; items?: unknown };

  const items = b.items ?? [];
  if (!Array.isArray(items)) {
    return { adjustments: [], problems: ['items must be a list.'] };
  }
  if (items.length > MAX_ADJUSTMENT_LINES) {
    problems.push(`At most ${MAX_ADJUSTMENT_LINES} lines a month.`);
  }
  items.slice(0, MAX_ADJUSTMENT_LINES).forEach((raw, i) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const where = `Line ${i + 1}`;
    if (!isAdjustmentKind(r.kind) || r.kind === 'lop_override') {
      problems.push(`${where}: unknown kind.`);
      return;
    }
    const a: AmountAdjustment = {
      kind: r.kind,
      amount: typeof r.amount === 'number' ? r.amount : Number.NaN,
      label: typeof r.label === 'string' ? r.label.trim() : '',
      note: typeof r.note === 'string' && r.note.trim() ? r.note.trim().slice(0, 500) : null,
    };
    const problem = adjustmentProblem(a, monthDays);
    if (problem) problems.push(`${where}: ${problem}`);
    else adjustments.push(a);
  });

  if (b.lopOverride != null) {
    const r = b.lopOverride as Record<string, unknown>;
    const o: LopOverrideAdjustment = {
      kind: 'lop_override',
      lopDays: typeof r.lopDays === 'number' ? r.lopDays : Number.NaN,
      reason: typeof r.reason === 'string' ? r.reason.trim().slice(0, 500) : '',
    };
    const problem = adjustmentProblem(o, monthDays);
    if (problem) problems.push(`LOP days: ${problem}`);
    else adjustments.push(o);
  }

  return { adjustments, problems };
}

/** Plain-text summary for the audit log: kinds and counts only, never amounts, labels or notes. */
export function adjustmentAuditSummary(adjustments: readonly PayrollAdjustment[]): {
  kinds: AdjustmentKind[];
  lopOverridden: boolean;
} {
  return {
    kinds: adjustments.filter((a) => a.kind !== 'lop_override').map((a) => a.kind),
    lopOverridden: adjustments.some((a) => a.kind === 'lop_override'),
  };
}

// ───────────────────────────── inputs ─────────────────────────────

/** The month's structure: payStructure()'s monthly figures. */
export interface MonthlyStructure {
  basicM: number;
  hraM: number;
  specialM: number;
  grossM: number;
  eePfM: number;
  erPfM: number;
  epsM: number;
  erEpfM: number;
  pfWage: number;
}

/** Everything computeSlip needs besides the adjustments. */
export interface SlipInputs {
  month: string;
  isContractor: boolean;
  /** Annual CTC (a contractor's yearly retainer). */
  ctc: number;
  structure: MonthlyStructure;
  /** True when HR saved their own components: PF is then their figure, pro-rated. */
  hasComponents: boolean;
  /** Professional tax for the month, already resolved by ptOf(). */
  professionalTax: number;
  /** Gross the year's TDS is projected on: grossA + variable pay + planned bonus. */
  annualTaxableGross: number;
  /** LOP days the attendance and leave records give. */
  attendanceLopDays: number;
  /** Arrears (+) or recovery (−) for earlier paid months, from arrearsOwed(). */
  arrears: number;
  loanEmi: number;
  /**
   * Set when the higher TDS rate applies (PAN inoperative or not on record):
   * contractors pay 20% instead of 1%, employees the higher of their normal TDS
   * and 20% of the month's pay.
   */
  higherTds?: HigherTdsReason | null;
}

// ───────────────────────────── result ─────────────────────────────

export interface SlipLine {
  label: string;
  amount: number;
}

/** Every amount on a slip. This is what is encrypted into payload_enc. */
export interface SlipFigures {
  basic: number;
  hra: number;
  special: number;
  arrears: number;
  incentive: number;
  bonus: number;
  otherEarnings: SlipLine[];
  gross: number;
  lopRate: number;
  lopAmount: number;
  employeePf: number;
  professionalTax: number;
  /** The regular monthly TDS. */
  tds: number;
  /** Extra TDS this month's one-off earnings cause. */
  oneOffTds: number;
  loanEmi: number;
  otherDeductions: SlipLine[];
  totalDeductions: number;
  netPay: number;
  /** Deductions that earnings could not cover. Above 0 means the slip cannot be paid. */
  shortfall: number;
  employerPf: number;
  eps: number;
  employerEpf: number;
  pfWage: number;
  /** Why TDS was taken at the higher rate this month, if it was. */
  higherTds?: HigherTdsReason | null;
}

/** The plain parts of a slip (stored as columns) beside its encrypted figures. */
export interface ComputedSlip {
  monthDays: number;
  payableDays: number;
  lopDays: number;
  lopOverridden: boolean;
  figures: SlipFigures;
}

// ─────────────────────────── calculation ───────────────────────────

const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);

/** The latest LOP override wins; without one, attendance decides. */
export function effectiveLopDays(
  attendanceLopDays: number,
  adjustments: readonly PayrollAdjustment[],
  monthDays: number,
): { lopDays: number; overridden: boolean } {
  const overrides = adjustments.filter((a): a is LopOverrideAdjustment => a.kind === 'lop_override');
  const raw = overrides.length ? overrides[overrides.length - 1].lopDays : attendanceLopDays;
  return {
    lopDays: Math.min(monthDays, Math.max(0, raw)),
    overridden: overrides.length > 0,
  };
}

/** Contractors have a flat TDS (1%, u/s 194C) on everything paid. */
export const CONTRACTOR_TDS_RATE = COMPANY_CONFIG.contractorTdsRate;

/** TDS when a PAN is inoperative or missing (20%). */
export const INOPERATIVE_PAN_TDS_RATE = COMPANY_CONFIG.inoperativePanTdsRate;

/** A contractor's flat rate: 1%, or 20% when their PAN is inoperative or missing. */
export const contractorRateFor = (higherTds: HigherTdsReason | null | undefined): number =>
  higherTds ? INOPERATIVE_PAN_TDS_RATE : CONTRACTOR_TDS_RATE;

/**
 * Extra tax a one-off payment causes for the year: tax on (the year's income
 * + the one-off) minus tax on the year's income alone. Taken in full in the
 * month it is paid, the usual treatment for incentives and bonuses. Zero while
 * both stay under the rebate.
 */
export function oneOffTdsFor(annualTaxableGross: number, oneOff: number): number {
  if (oneOff <= 0) return 0;
  return Math.max(0, computeTax(annualTaxableGross + oneOff).total - computeTax(annualTaxableGross).total);
}

/**
 * One person's slip for one month.
 *
 * Employees: Basic, HRA and Special are pro-rated by payable days; PF is on
 * the Basic earned (or HR's own PF, pro-rated); PF is never charged on
 * incentive, bonus or other earnings. Contractors: the retainer is pro-rated,
 * a flat 1% TDS on the whole gross, no PF, PT or gratuity.
 */
export function computeSlip(inputs: SlipInputs, adjustments: readonly PayrollAdjustment[]): ComputedSlip {
  const monthDays = daysInMonth(inputs.month);
  const { lopDays, overridden } = effectiveLopDays(inputs.attendanceLopDays, adjustments, monthDays);
  const payableDays = Math.max(0, monthDays - lopDays);
  const factor = monthDays > 0 ? payableDays / monthDays : 1;

  const amounts = adjustments.filter((a): a is AmountAdjustment => a.kind !== 'lop_override');
  const incentive = sum(amounts.filter((a) => a.kind === 'incentive').map((a) => a.amount));
  const bonus = sum(amounts.filter((a) => a.kind === 'bonus').map((a) => a.amount));
  const otherEarnings = amounts
    .filter((a) => a.kind === 'other_earning')
    .map((a) => ({ label: a.label, amount: a.amount }));
  const otherDeductions = amounts
    .filter((a) => a.kind === 'other_deduction')
    .map((a) => ({ label: a.label, amount: a.amount }));
  const oneOff = incentive + bonus + sum(otherEarnings.map((l) => l.amount));
  const otherDeductionTotal = sum(otherDeductions.map((l) => l.amount));

  const s = inputs.structure;
  const monthlyGross = inputs.isContractor ? Math.round(inputs.ctc / 12) : s.grossM;
  const lopRate = monthDays > 0 ? Math.round((monthlyGross / monthDays) * 100) / 100 : 0;
  const lopAmount = Math.round(lopRate * lopDays);

  let basic: number;
  let hra: number;
  let special: number;
  let employeePf: number;
  let professionalTax: number;
  let tds: number;
  let oneOffTds: number;
  let employer = { employerPf: s.erPfM, eps: s.epsM, employerEpf: s.erEpfM, pfWage: s.pfWage };

  if (inputs.isContractor) {
    basic = Math.round(monthlyGross * factor);
    hra = 0;
    special = 0;
    employeePf = 0;
    professionalTax = 0;
    // The flat rate on the month's gross including arrears; the one-off part
    // (incentive, bonus, other earnings) at the same rate, on its own line.
    const rate = contractorRateFor(inputs.higherTds);
    tds = Math.round((basic + inputs.arrears) * rate);
    oneOffTds = Math.round(oneOff * rate);
    employer = { employerPf: 0, eps: 0, employerEpf: 0, pfWage: 0 };
  } else {
    basic = Math.round(s.basicM * factor);
    hra = Math.round(s.hraM * factor);
    special = Math.round(s.specialM * factor);
    employeePf = inputs.hasComponents
      ? Math.round(s.eePfM * factor)
      : Math.round(Math.min(basic, COMPANY_CONFIG.pfCeiling) * COMPANY_CONFIG.pfRate);
    professionalTax = inputs.professionalTax;
    tds = computeTax(inputs.annualTaxableGross).monthly;
    oneOffTds = oneOffTdsFor(inputs.annualTaxableGross, oneOff);
    if (inputs.higherTds) {
      // PAN inoperative or missing: the higher of the normal TDS and 20% of
      // what is paid this month — salary (with arrears) and one-offs alike.
      tds = Math.max(tds, Math.round(Math.max(0, basic + hra + special + inputs.arrears) * INOPERATIVE_PAN_TDS_RATE));
      oneOffTds = Math.max(oneOffTds, Math.round(oneOff * INOPERATIVE_PAN_TDS_RATE));
    }
  }

  const gross = basic + hra + special + inputs.arrears + oneOff;
  const totalDeductions = employeePf + professionalTax + tds + oneOffTds + inputs.loanEmi + otherDeductionTotal;
  const raw = gross - totalDeductions;

  return {
    monthDays,
    payableDays,
    lopDays,
    lopOverridden: overridden,
    figures: {
      basic,
      hra,
      special,
      arrears: inputs.arrears,
      incentive,
      bonus,
      otherEarnings,
      gross,
      lopRate,
      lopAmount,
      employeePf,
      professionalTax,
      tds,
      oneOffTds,
      loanEmi: inputs.loanEmi,
      otherDeductions,
      totalDeductions,
      netPay: Math.max(0, raw),
      shortfall: Math.max(0, -raw),
      ...employer,
      higherTds: inputs.higherTds ?? null,
    },
  };
}

// ─────────────────────────── month totals ───────────────────────────

export interface RunTotals {
  gross: number;
  net: number;
  /** Employee + employer PF. */
  pf: number;
  pt: number;
  /** Regular + one-off TDS. */
  tds: number;
  /** Incentive + bonus + other earnings. */
  incentives: number;
}

export function totalsOf(slips: readonly SlipFigures[]): RunTotals {
  const t: RunTotals = { gross: 0, net: 0, pf: 0, pt: 0, tds: 0, incentives: 0 };
  for (const f of slips) {
    t.gross += f.gross;
    t.net += f.netPay;
    t.pf += f.employeePf + f.employerPf;
    t.pt += f.professionalTax;
    t.tds += f.tds + f.oneOffTds;
    t.incentives += f.incentive + f.bonus + sum(f.otherEarnings.map((l) => l.amount));
  }
  return t;
}

// ───────────────────────────── statuses ─────────────────────────────

export const SLIP_STATUSES = ['draft', 'processing', 'paid', 'failed', 'on_hold'] as const;
export type SlipStatus = (typeof SLIP_STATUSES)[number];
export type RunStatus = 'open' | 'closed';

/** Refresh may recalculate it; HR may edit, hold or adjust it. */
export const isSlipEditable = (status: SlipStatus): boolean =>
  status === 'draft' || status === 'failed' || status === 'on_hold';

/** May be pushed to the bank now. On hold must be released first. */
export const isSlipPayable = (status: SlipStatus): boolean => status === 'draft' || status === 'failed';

/** The month can close once nobody is waiting to be paid. */
export const canCloseMonth = (statuses: readonly SlipStatus[]): boolean =>
  statuses.every((s) => s === 'paid' || s === 'on_hold');

export const HOLD_REASON_MIN = 3;
export const HOLD_REASON_MAX = 500;

/** The trimmed reason from a hold request body, or a message saying what is wrong with it. */
export function parseHoldReason(body: unknown): { reason: string } | { problem: string } {
  const raw = body && typeof body === 'object' ? (body as { reason?: unknown }).reason : undefined;
  const reason = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : '';
  if (reason.length < HOLD_REASON_MIN) return { problem: 'Enter a reason for the hold.' };
  if (reason.length > HOLD_REASON_MAX) return { problem: `Keep the reason under ${HOLD_REASON_MAX} characters.` };
  return { reason };
}

/**
 * Resigned: the last working day is already behind us. Someone serving notice
 * (leaving date today or later) is still active, as everywhere else in HRMS.
 * `today` is YYYY-MM-DD in IST.
 */
export const isResigned = (dateOfLeaving: string | null, today: string): boolean =>
  dateOfLeaving != null && dateOfLeaving.slice(0, 10) < today;

/** Today as YYYY-MM-DD in India. */
export const istToday = (now: Date = new Date()): string =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);

/** Why a slip may not be paid, or null when it may. */
export function payBlocker(status: SlipStatus, figures: SlipFigures, isPlaceholderPay: boolean): string | null {
  if (!isSlipPayable(status)) return `This slip is ${status.replace('_', ' ')}.`;
  if (isPlaceholderPay) return 'Salary is still a placeholder. Enter the real compensation first.';
  if (figures.shortfall > 0) return `Deductions are ₹${figures.shortfall} more than earnings.`;
  if (figures.netPay <= 0) return 'Net pay is ₹0.';
  return null;
}

/**
 * Whether the slip about to be paid still matches a fresh calculation. Any
 * amount that differs means attendance, compensation, a loan or an
 * adjustment changed after the last Refresh.
 */
export const isSlipStale = (saved: SlipFigures, fresh: SlipFigures): boolean =>
  slipFiguresToJson(saved) !== slipFiguresToJson(fresh);

// ─────────────────────────── encryption ───────────────────────────

/*
 * The cipher contexts bind each ciphertext to its row's owner and month, so a
 * payload copied onto another row fails to decrypt. Readers and writers use
 * these functions only, so they cannot disagree.
 */
export const slipCipherContext = (employeeId: number, month: string): string =>
  `hrms_payroll_slips:${employeeId}:${month}`;
export const adjustmentCipherContext = (employeeId: number, month: string): string =>
  `hrms_payroll_adjustments:${employeeId}:${month}`;
export const runCipherContext = (month: string): string => `hrms_payroll_runs:${month}`;

const num = (value: unknown, field: string): number => {
  const n = Number(value);
  if (value === null || value === undefined || value === '' || !Number.isFinite(n)) {
    throw new Error(`Payroll payload: ${field} is not a number.`);
  }
  return n;
};

const str = (value: unknown, field: string): string => {
  if (typeof value !== 'string') throw new Error(`Payroll payload: ${field} is not text.`);
  return value;
};

const lines = (value: unknown, field: string): SlipLine[] => {
  if (!Array.isArray(value)) throw new Error(`Payroll payload: ${field} is not a list.`);
  return value.map((l, i) => ({
    label: str((l as SlipLine).label, `${field}[${i}].label`),
    amount: num((l as SlipLine).amount, `${field}[${i}].amount`),
  }));
};

const SLIP_NUMBER_FIELDS = [
  'basic', 'hra', 'special', 'arrears', 'incentive', 'bonus', 'gross', 'lopRate', 'lopAmount',
  'employeePf', 'professionalTax', 'tds', 'oneOffTds', 'loanEmi', 'totalDeductions', 'netPay',
  'shortfall', 'employerPf', 'eps', 'employerEpf', 'pfWage',
] as const;

/** Fixed key order, so two equal slips give the same text (isSlipStale relies on it). */
export function slipFiguresToJson(f: SlipFigures): string {
  const out: Record<string, unknown> = {};
  for (const k of SLIP_NUMBER_FIELDS) out[k] = f[k];
  out.otherEarnings = f.otherEarnings.map((l) => ({ label: l.label, amount: l.amount }));
  out.otherDeductions = f.otherDeductions.map((l) => ({ label: l.label, amount: l.amount }));
  // Only written when set, so a slip without it reads back as the same text.
  if (f.higherTds) out.higherTds = f.higherTds;
  return JSON.stringify(out);
}

/** Strict: an amount that comes back missing or NaN stops the request instead of paying 0. */
export function slipFiguresFromJson(json: string): SlipFigures {
  const raw = JSON.parse(json) as Record<string, unknown>;
  const f = {} as Record<string, unknown>;
  for (const k of SLIP_NUMBER_FIELDS) f[k] = num(raw[k], k);
  f.otherEarnings = lines(raw.otherEarnings, 'otherEarnings');
  f.otherDeductions = lines(raw.otherDeductions, 'otherDeductions');
  f.higherTds = raw.higherTds === 'inoperative' || raw.higherTds === 'missing' ? raw.higherTds : null;
  return f as unknown as SlipFigures;
}

export const sealSlip = (employeeId: number, month: string, f: SlipFigures, cipher: IFieldCipher): string =>
  cipher.encrypt(slipFiguresToJson(f), slipCipherContext(employeeId, month));

export const openSlip = (employeeId: number, month: string, stored: string, cipher: IFieldCipher): SlipFigures =>
  slipFiguresFromJson(cipher.decrypt(stored, slipCipherContext(employeeId, month)));

/** The encrypted part of an adjustment. The kind stays in its own plain column. */
export function adjustmentToJson(a: PayrollAdjustment): string {
  return a.kind === 'lop_override'
    ? JSON.stringify({ lopDays: a.lopDays, reason: a.reason })
    : JSON.stringify({ amount: a.amount, label: a.label, note: a.note });
}

export function adjustmentFromJson(kind: AdjustmentKind, json: string): PayrollAdjustment {
  const raw = JSON.parse(json) as Record<string, unknown>;
  if (kind === 'lop_override') {
    return { kind, lopDays: num(raw.lopDays, 'lopDays'), reason: str(raw.reason, 'reason') };
  }
  return {
    kind,
    amount: num(raw.amount, 'amount'),
    label: str(raw.label, 'label'),
    note: raw.note == null ? null : str(raw.note, 'note'),
  };
}

export const sealAdjustment = (
  employeeId: number,
  month: string,
  a: PayrollAdjustment,
  cipher: IFieldCipher,
): string => cipher.encrypt(adjustmentToJson(a), adjustmentCipherContext(employeeId, month));

export const openAdjustment = (
  employeeId: number,
  month: string,
  kind: AdjustmentKind,
  stored: string,
  cipher: IFieldCipher,
): PayrollAdjustment => adjustmentFromJson(kind, cipher.decrypt(stored, adjustmentCipherContext(employeeId, month)));

const TOTAL_FIELDS = ['gross', 'net', 'pf', 'pt', 'tds', 'incentives'] as const;

export const sealTotals = (month: string, t: RunTotals, cipher: IFieldCipher): string =>
  cipher.encrypt(JSON.stringify(Object.fromEntries(TOTAL_FIELDS.map((k) => [k, t[k]]))), runCipherContext(month));

export function openTotals(month: string, stored: string, cipher: IFieldCipher): RunTotals {
  const raw = JSON.parse(cipher.decrypt(stored, runCipherContext(month))) as Record<string, unknown>;
  return Object.fromEntries(TOTAL_FIELDS.map((k) => [k, num(raw[k], k)])) as unknown as RunTotals;
}
