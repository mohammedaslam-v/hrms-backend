/**
 * Leave accrual and balance — pure functions, no database.
 *
 * Policy (Bambinos), per leave year in hrms_leave_years:
 *   · Earned Leave credited on the 1st of every month (2 in 2026; 1.25 from
 *     Jan 2027), accruing from the employee's joining month
 *   · Carry-forward into a new year is capped by carry_cap (0 from 2027: every
 *     year starts from zero)
 *   · The LEAVE year runs January–December. This is a different cycle from the
 *     financial year (April–March), which drives payroll and tax.
 *   · From 2027, optional holidays: a list of dates per year, of which each
 *     employee may take OPTIONAL_HOLIDAY_LIMIT as 'Holiday' leave. Paid, and
 *     never drawn from the Earned Leave balance.
 *   · Leave beyond the accumulated balance is loss of pay for that month, and
 *     the shortfall is SETTLED THERE — by the salary deduction. It is not
 *     carried forward as a debt, so each month starts from zero or better and
 *     the next month's credit is the employee's to spend in full.
 *
 * Nothing here is stored. Balance is recomputed from the accrual rule and the
 * approved requests every time it is shown, so it can never drift from the
 * transactions that produced it.
 */

export type LeaveType = 'Casual' | 'Sick' | 'Earned' | 'Unpaid' | 'Holiday';

/** Optional holidays an employee may take in one leave year. */
export const OPTIONAL_HOLIDAY_LIMIT = 3;

/** Paid but outside the balance: an optional holiday. */
export const isHolidayLeave = (leaveType: LeaveType): boolean => leaveType === 'Holiday';

/** Which half of the day a half-day request covers. */
export type HalfDaySession = 'first' | 'second';
export type LeaveStatus = 'Pending' | 'Approved' | 'Rejected' | 'Cancelled';

export interface LeaveRequestRecord {
  id: number;
  ref: string;
  leaveType: LeaveType;
  fromDate: string;
  toDate: string;
  /** Total working days in the request. */
  days: number;
  /**
   * How many of `days` are loss of pay. The remainder draws from the balance.
   * A request the balance could only partly cover is split rather than being
   * made wholly unpaid — the earned days the employee has are still used.
   */
  unpaidDays: number;
  status: LeaveStatus;
}

export const HALF_DAY_SESSION_LABEL: Record<HalfDaySession, string> = {
  first: 'Session 1 · first half',
  second: 'Session 2 · second half',
};

export interface ApprovalStep {
  by: number;
  name: string;
  at: string;
  note?: string | null;
  role?: 'manager' | 'senior_manager' | 'admin';
}

export interface ApprovalProgress {
  l1?: ApprovalStep | null;
  l2?: ApprovalStep | null;
}

const PROGRESS_REGEX = /<!--approvals:(\{.*?\})-->/;

export function parseApprovalProgress(decisionNote?: string | null): ApprovalProgress | null {
  if (!decisionNote) return null;
  const match = decisionNote.match(PROGRESS_REGEX);
  if (!match || !match[1]) return null;
  try {
    return JSON.parse(match[1]) as ApprovalProgress;
  } catch {
    return null;
  }
}

export function formatDecisionNote(
  existingNote: string | null | undefined,
  progress: ApprovalProgress,
  newAuditLine?: string | null,
): string {
  const cleanExisting = (existingNote || '').replace(PROGRESS_REGEX, '').trim();
  const metadata = `<!--approvals:${JSON.stringify(progress)}-->`;
  const lines: string[] = [];
  if (cleanExisting) lines.push(cleanExisting);
  if (newAuditLine && newAuditLine.trim()) lines.push(newAuditLine.trim());
  return lines.length > 0 ? `${metadata}\n${lines.join('\n')}` : metadata;
}

const TWO_LEVEL_DEPARTMENTS = new Set(['sales', 'tsm']);

/**
 * Department-scoped Level 2 senior approvers, in addition to the employee's
 * direct manager's manager (grandManagerId) or any administrator:
 *
 * - Sales: Rhea Diwan (id: 5, rhea@bambinos.live) — Head of Sales
 * - TSM: Jasprakash Johari (id: 37, johari.jas@gmail.com)
 */
const SENIOR_APPROVERS_BY_DEPARTMENT: Readonly<
  Record<string, { employeeIds: readonly number[]; emails: readonly string[] }>
> = {
  sales: { employeeIds: [5], emails: ['rhea@bambinos.live'] },
  tsm: { employeeIds: [37], emails: ['johari.jas@gmail.com'] },
};

export const SPECIAL_SENIOR_APPROVER_IDS: readonly number[] = Object.values(
  SENIOR_APPROVERS_BY_DEPARTMENT,
).flatMap((entry) => entry.employeeIds);

export const SPECIAL_SENIOR_APPROVER_EMAILS: readonly string[] = Object.values(
  SENIOR_APPROVERS_BY_DEPARTMENT,
).flatMap((entry) => entry.emails);

function normalizeDepartment(department?: string | null): string {
  return (department ?? '').trim().toLowerCase();
}

export function isSeniorApproverForDepartment(
  employeeId: number,
  department?: string | null,
  email?: string | null,
): boolean {
  const entry = SENIOR_APPROVERS_BY_DEPARTMENT[normalizeDepartment(department)];
  if (!entry) return false;
  if (entry.employeeIds.includes(employeeId)) return true;
  if (email && entry.emails.includes(email.trim().toLowerCase())) return true;
  return false;
}

export function isSpecialSeniorApprover(employeeId: number, email?: string | null): boolean {
  if (SPECIAL_SENIOR_APPROVER_IDS.includes(employeeId)) return true;
  if (email && SPECIAL_SENIOR_APPROVER_EMAILS.includes(email.trim().toLowerCase())) return true;
  return false;
}

/**
 * People whose OWN leave skips the two-level flow and is decided by HR/admins
 * only — not by their reporting manager. Kept by id, like the list above.
 *
 * Rhea Diwan (id: 5) — Head of Sales. She is the senior Level 2 approver for
 * Sales, so routing her own leave through those same levels made no sense.
 */
export const ADMIN_ONLY_LEAVE_EMPLOYEE_IDS: readonly number[] = [5];

/**
 * Employees in a two-level department who are themselves the Level 1 head
 * (Kanishka Chawla, id: 23 — Head of Teacher Success, reporting to Jasprakash id: 37)
 * so their own leave uses standard single-level reporting-manager/HR approval.
 */
export const SINGLE_LEVEL_SELF_LEAVE_EMPLOYEE_IDS: readonly number[] = [23];

export const isAdminOnlyLeave = (employeeId?: number | null): boolean =>
  employeeId !== null && employeeId !== undefined && ADMIN_ONLY_LEAVE_EMPLOYEE_IDS.includes(employeeId);

/**
 * Sales & TSM: departments whose leave goes up two levels, and whose people
 * their manager's manager (and the department's designated senior approver)
 * also sees on the Activities tab.
 * Operations uses standard single-level reporting-manager approval.
 */
export function isTwoLevelDepartment(department?: string | null): boolean {
  return TWO_LEVEL_DEPARTMENTS.has(normalizeDepartment(department));
}

export function isTwoLevelLeave(request: {
  employeeId?: number | null;
  department?: string | null;
  managerId?: number | null;
  grandManagerId?: number | null;
}): boolean {
  // Admin-only people are decided in one step by HR, whatever their department.
  if (isAdminOnlyLeave(request.employeeId)) return false;
  if (
    request.employeeId !== null &&
    request.employeeId !== undefined &&
    SINGLE_LEVEL_SELF_LEAVE_EMPLOYEE_IDS.includes(request.employeeId)
  ) {
    return false;
  }
  if (!isTwoLevelDepartment(request.department)) return false;
  return Boolean(request.managerId);
}

export interface LedgerInput {
  openingLeave: number;
  /** Needed to attribute a request's days to the months they fall in. */
  weeklyOff: string[];
  holidays: ReadonlySet<string>;
  /** Unused leave carries into the new year only up to this many days. */
  carryCap: number;
  dateOfJoining: string;
  dateOfLeaving: string | null;
  yearStart: string;
  leavePerMonth: number;
  /** Month to compute up to, inclusive. Defaults to the current month. */
  uptoMonth: string;
  requests: LeaveRequestRecord[];
  adjustments: number;
}

export interface LedgerRow {
  month: string;
  /** Monthly accrual posted on the 1st. Zero before joining / after leaving. */
  credit: number;
  /** Paid-type leave days falling in this month. They draw on the balance. */
  taken: number;
  /** Days from requests the employee explicitly chose as Unpaid. */
  unpaid: number;
  /** Loss of pay incurred in this month — the amount the balance went short by. */
  lop: number;
  /** Running balance at month end. Never negative: a shortfall is paid off as LOP. */
  closing: number;
}

export interface LeaveLedger {
  opening: number;
  credited: number;
  taken: number;
  lop: number;
  pending: number;
  adjustments: number;
  balance: number;
  /**
   * What can actually be applied for: the balance after everything already
   * approved, including leave in months that have not arrived, minus requests
   * still pending. See settleAhead.
   */
  available: number;
  /**
   * Loss of pay already decided for months ahead — approved leave the balance
   * will not cover when those months are settled. Not yet in `lop`.
   */
  upcomingLop: number;
  rows: LedgerRow[];
  lastLeaveOn: string | null;
}

// ---------------------------------------------------------------- date helpers
// Dates are plain YYYY-MM-DD strings throughout, so nothing here can be shifted
// by a timezone.

export const monthKeyOf = (date: string): string => date.slice(0, 7);

export const parseDate = (date: string): Date => {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
};

export const toIso = (date: Date): string => date.toISOString().slice(0, 10);

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

export const dayNameOf = (date: string): string => DAY_NAMES[parseDate(date).getUTCDay()];

export function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  const end = parseDate(to).getTime();
  const cursor = parseDate(from);
  // Guard against a reversed or absurd range producing an unbounded loop.
  for (let i = 0; cursor.getTime() <= end && i < 1000; i++) {
    out.push(toIso(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

export function addMonths(monthKey: string, count: number): string {
  const [y, m] = monthKey.split('-').map(Number);
  const total = y * 12 + (m - 1) + count;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`;
}

/** Every month of the leave year up to and including `upto`. */
export function leaveYearMonths(yearStart: string, upto: string): string[] {
  const out: string[] = [];
  let month = monthKeyOf(yearStart);
  for (let i = 0; i < 12; i++) {
    out.push(month);
    if (month === upto) break;
    month = addMonths(month, 1);
  }
  return out;
}

// ---------------------------------------------------------------- day counting

/**
 * Days actually deducted by a request. Weekly offs and declared holidays are
 * skipped, which is why Friday-to-Monday is 3 days and not 4 for someone who is
 * off on Sunday. Employees check this, so it is per-employee: weekly offs differ.
 */
export function workingDaysBetween(
  from: string,
  to: string,
  weeklyOff: string[],
  holidays: ReadonlySet<string>,
  /**
   * Usual weekly offs made working days by hand (an admin's manual attendance
   * row, e.g. Sales 10–15 Nov 2026). They count, so leave can be taken on them.
   */
  workingDates: ReadonlySet<string> = new Set(),
): number {
  if (to < from) return 0;
  const off = new Set(weeklyOff);
  return eachDay(from, to).filter(
    (d) => !holidays.has(d) && (!off.has(dayNameOf(d)) || workingDates.has(d)),
  ).length;
}

// ---------------------------------------------------------------- the ledger

/**
 * Spread a request's days across the months it spans.
 *
 * The stored `days` is authoritative (it already accounts for half-days), so the
 * per-month working days are used only as weights and then scaled to match it.
 */
export function daysByMonth(
  request: LeaveRequestRecord,
  weeklyOff: string[],
  holidays: ReadonlySet<string>,
): Map<string, number> {
  const out = new Map<string, number>();
  const off = new Set(weeklyOff);

  for (const day of eachDay(request.fromDate, request.toDate)) {
    if (off.has(dayNameOf(day)) || holidays.has(day)) continue;
    const month = monthKeyOf(day);
    out.set(month, (out.get(month) ?? 0) + 1);
  }

  const counted = [...out.values()].reduce((sum, n) => sum + n, 0);
  if (counted === 0) {
    // Days were stored, yet every date reads as an off day: leave taken on a
    // weekly off that was made a working day by hand. The stored days still
    // count, in the month(s) the request falls in, rather than vanishing.
    if (request.days > 0) {
      const months = [...new Set(eachDay(request.fromDate, request.toDate).map(monthKeyOf))];
      for (const month of months) out.set(month, roundDays(request.days / months.length));
    }
    return out;
  }

  // Scale so a half-day request contributes 0.5, not 1.
  const scale = request.days / counted;
  for (const [month, n] of out) out.set(month, roundDays(n * scale));
  return out;
}

/**
 * Walks the leave year month by month, applying each month's credit and the
 * leave taken in it.
 *
 * Why a simulation rather than one subtraction: whether a day is paid depends on
 * the balance in the month it falls in, so a request spanning a month boundary
 * can be part paid and part loss of pay.
 *
 * Each month is settled on its own. A shortfall is that month's loss of pay and
 * is recovered through the salary deduction, so it does not follow the employee
 * into the next month: the balance floors at zero and next month's credit is
 * theirs in full.
 */
export function computeLedger(input: LedgerInput): LeaveLedger {
  const joinDate = (input.dateOfJoining ?? '').trim();
  const joinMonth = joinDate ? monthKeyOf(joinDate) : monthKeyOf(input.yearStart);
  const leaveMonth = input.dateOfLeaving ? monthKeyOf(input.dateOfLeaving) : null;

  const approved = input.requests.filter((r) => r.status === 'Approved');

  // Paid-type days draw on the balance; explicitly Unpaid days never do.
  const paidByMonth = new Map<string, number>();
  const unpaidByMonth = new Map<string, number>();

  for (const request of approved) {
    // Optional holidays are paid and have their own limit; the balance never sees them.
    if (isHolidayLeave(request.leaveType)) continue;
    const target = request.leaveType === 'Unpaid' ? unpaidByMonth : paidByMonth;
    for (const [month, days] of daysByMonth(request, input.weeklyOff, input.holidays)) {
      target.set(month, roundDays((target.get(month) ?? 0) + days));
    }
  }

  // Carry-forward is capped by policy, and adjustments (encashment, lapse,
  // corrections) are applied at the start of the year.
  const opening = Math.min(input.openingLeave, input.carryCap);
  let running = roundDays(opening + input.adjustments);

  const rows: LedgerRow[] = [];
  let credited = 0;
  let takenTotal = 0;
  let lopTotal = 0;

  for (const month of leaveYearMonths(input.yearStart, input.uptoMonth)) {
    const onPayroll = month >= joinMonth && (!leaveMonth || month <= leaveMonth);
    const credit = onPayroll ? input.leavePerMonth : 0;
    const taken = paidByMonth.get(month) ?? 0;
    const unpaid = unpaidByMonth.get(month) ?? 0;

    // What the month has to spend, before this month's leave is taken out.
    const spendable = roundDays(running + credit);

    // Days taken beyond what the month could cover are this month's loss of pay,
    // recovered from salary. Days the employee chose as unpaid are LOP outright.
    const covered = Math.min(taken, Math.max(0, spendable));
    const shortfall = roundDays(taken - covered);
    const lop = roundDays(shortfall + unpaid);

    // Only the covered days come off the balance. The shortfall is settled by
    // the salary deduction, so it is not carried into the next month as a debt —
    // a balance below zero here can only come from an adjustment, never a LOP.
    running = roundDays(spendable - covered);

    credited = roundDays(credited + credit);
    takenTotal = roundDays(takenTotal + taken);
    lopTotal = roundDays(lopTotal + lop);

    // Months before joining or after leaving contribute nothing, so they are
    // left out of the statement rather than shown as empty rows.
    if (onPayroll) rows.push({ month, credit, taken, unpaid, lop, closing: running });
  }

  const pending = input.requests
    .filter((r) => r.status === 'Pending' && r.leaveType !== 'Unpaid' && !isHolidayLeave(r.leaveType))
    .reduce((sum, r) => sum + r.days, 0);

  const lastLeaveOn =
    approved.length > 0
      ? approved.reduce(
          (latest, r) => (r.fromDate > latest ? r.fromDate : latest),
          approved[0].fromDate,
        )
      : null;

  return {
    opening,
    credited,
    taken: takenTotal,
    lop: lopTotal,
    pending: roundDays(pending),
    adjustments: input.adjustments,
    balance: running,
    available: roundDays(running - pending),
    upcomingLop: 0,
    rows,
    lastLeaveOn,
  };
}

/**
 * The last month the ledger has to walk for every approved paid request to be
 * settled: the later of `uptoMonth` and the month the furthest such request
 * ends in, never past the leave year.
 */
export function settlementMonth(
  requests: LeaveRequestRecord[],
  uptoMonth: string,
  yearEnd: string,
): string {
  let last = uptoMonth;
  for (const r of requests) {
    if (r.status !== 'Approved' || r.leaveType === 'Unpaid' || isHolidayLeave(r.leaveType)) continue;
    const month = monthKeyOf(r.toDate);
    if (month > last) last = month;
  }
  const end = monthKeyOf(yearEnd);
  return last > end ? end : last;
}

/**
 * The ledger as of today, with what is already approved for the months ahead
 * settled as well.
 *
 * Leave is approved whether or not the balance can pay for it — the approver
 * is shown the cost — and each month is settled when it arrives. So a person
 * with one day in hand and twelve approved for next month would otherwise read
 * "1 day available" until the month turned. `credited`, `taken`, `lop`,
 * `balance` and `rows` stay as of today, since those months' credits have not
 * been posted; only `available` and `upcomingLop` look ahead, using the same
 * simulation the apply form's cost preview uses.
 */
export function settleAhead(input: LedgerInput, yearEnd: string): LeaveLedger {
  const ledger = computeLedger(input);
  const through = settlementMonth(input.requests, input.uptoMonth, yearEnd);
  if (through === input.uptoMonth) return ledger;

  const ahead = computeLedger({ ...input, uptoMonth: through });
  return {
    ...ledger,
    available: roundDays(Math.max(0, ahead.balance - ahead.pending)),
    upcomingLop: roundDays(ahead.lop - ledger.lop),
  };
}

/**
 * What a proposed request would cost, by running the same simulation with the
 * request added. Returns the extra loss of pay it would create and the balance
 * it would leave behind — the only honest answer, because whether a day is paid
 * now depends on the month it falls in, not on today's balance alone.
 */
const SHORT_MONTH_NAMES = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
] as const;

export function formatMonthRange(monthKeys: string[]): string {
  if (monthKeys.length === 0) return '';
  const names = monthKeys.map((m) => {
    const num = parseInt(m.slice(5, 7), 10);
    return SHORT_MONTH_NAMES[num - 1] ?? m;
  });
  if (names.length === 1) return names[0];
  return `${names[0]}–${names[names.length - 1]}`;
}

export function projectRequest(
  input: LedgerInput,
  proposed: LeaveRequestRecord,
): {
  lopDays: number;
  balanceAfter: number;
  paidDays: number;
  futureCredit: number;
  futureMonths: string[];
  beforeBalance: number;
} {
  // Walk far enough to reach the request. Leave booked for a future month is
  // only credited and deducted once the simulation gets there — without this a
  // request wholly in a later month would appear to cost nothing.
  const horizon =
    monthKeyOf(proposed.toDate) > input.uptoMonth ? monthKeyOf(proposed.toDate) : input.uptoMonth;

  const before = computeLedger({ ...input, uptoMonth: horizon });
  const after = computeLedger({
    ...input,
    uptoMonth: horizon,
    requests: [...input.requests, { ...proposed, status: 'Approved' }],
  });

  const futureRows = before.rows.filter((r) => r.month > input.uptoMonth);
  const futureCredit = roundDays(futureRows.reduce((sum, r) => sum + r.credit, 0));
  const futureMonths = futureRows.map((r) => r.month);

  const lopDays = roundDays(Math.max(0, after.lop - before.lop));
  return {
    lopDays,
    balanceAfter: after.balance,
    paidDays: roundDays(proposed.days - lopDays),
    futureCredit,
    futureMonths,
    beforeBalance: before.balance,
  };
}

/**
 * Leave figures to two decimal places: half days need one, a 1.25 monthly
 * credit needs two. Rounding every step stops floats drifting over a year of sums.
 */
export const roundDays = (n: number): number => Math.round(n * 100) / 100;


// ---------------------------------------------------------------- optional holidays

/** Pending and approved Holiday requests, the ones that count toward the limit. */
export const activeHolidayRequests = <T extends { leaveType: LeaveType; status: LeaveStatus }>(requests: T[]): T[] =>
  requests.filter((r) => isHolidayLeave(r.leaveType) && (r.status === 'Pending' || r.status === 'Approved'));

/**
 * Why a Holiday request cannot be made, or null when it can. One full day, on
 * the holiday's own date (or, for an undated one such as Diwali, on a date the
 * employee picks inside the leave year), at most once per holiday and at most
 * OPTIONAL_HOLIDAY_LIMIT a year. A weekly off is allowed: some people work them.
 */
export function optionalHolidayProblem(input: {
  holiday: { id: number; name: string; date: string | null } | undefined;
  fromDate: string;
  toDate: string;
  isHalfDay: boolean;
  yearStart: string;
  yearEnd: string;
  /** This employee's pending/approved Holiday requests in the year. */
  taken: { optionalHolidayId?: number | null }[];
}): string | null {
  const { holiday, fromDate, toDate } = input;
  if (!holiday) return 'Choose which holiday you are taking.';
  if (input.isHalfDay) return 'An optional holiday is taken as a full day.';
  if (fromDate !== toDate) return 'An optional holiday is a single day.';
  if (holiday.date && fromDate !== holiday.date) return `${holiday.name} falls on ${holiday.date}.`;
  if (fromDate < input.yearStart || fromDate > input.yearEnd) {
    return `Pick a date for ${holiday.name} within this leave year.`;
  }
  if (input.taken.some((t) => t.optionalHolidayId === holiday.id)) {
    return `You have already applied for ${holiday.name}.`;
  }
  if (input.taken.length >= OPTIONAL_HOLIDAY_LIMIT) {
    return `You have already used all ${OPTIONAL_HOLIDAY_LIMIT} optional holidays this year.`;
  }
  return null;
}
