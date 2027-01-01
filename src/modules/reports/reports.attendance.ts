import { IAttendanceRepository } from '../attendance/attendance.repository.interface';
import { isActivityMeasured } from '../attendance/attendance.config';
import {
  activeHours,
  activeHoursFromSlots,
  addDays,
  applyBalanceShortfall,
  BALANCE_SHORTFALL_NOTE,
  countSlots,
  dayNameOf,
  EMPTY_SLOTS,
  isMarkedOff,
  isMarkedWorking,
  isWeeklyOff,
  readDayAsObserved,
  resolveDayStatus,
  slotsForShiftDay,
  type AttendanceStatus,
  type MonthSettlement,
  type SlotMask,
  punchOf,
  lateOf,
} from '../attendance/attendance.domain';

/**
 * The reports say 'No login' where the domain says 'Absent'. They record what
 * the system saw, not a verdict: someone with no punch may still have been
 * working, and HR decides that. A working day with no login and no leave is
 * 'No login' once the shift has started; before then it is 'Not in yet'.
 */
export type ReportDayStatus = Exclude<AttendanceStatus, 'Absent'> | 'No login';

/** The current date and HH:MM in India, whatever zone the server runs in. */
export function istNow(at: Date = new Date()): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    time: `${get('hour')}:${get('minute')}`,
  };
}

/**
 * One day of one person's attendance, as the reports need it.
 *
 * Reports used to print `10:04` for everybody on every day — a literal in the
 * row builder, with no query behind it. This is the replacement: the same facts
 * My Page derives from, assembled once for a whole date range and handed to
 * every attendance report, so the five of them cannot disagree about who was
 * late.
 */
export interface AttendanceDay {
  employeeId: number;
  date: string;
  dayName: string;
  shiftStart: string;
  shiftEnd: string;
  loginAt: string | null;
  logoutAt: string | null;
  activeHours: number;
  lateByMinutes: number;
  status: ReportDayStatus;
  /** True when the hours came from observed slots rather than a punch. */
  fromActivity: boolean;
  leaveType?: string | null;
  editNote?: string | null;
  source?: string;
  editedBy?: number | null;
}

/** Every day in [from, to] inclusive, as ISO dates. */
export function datesBetween(from: string, to: string, cap = 400): string[] {
  const out: string[] = [];
  const cursor = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (cursor <= end && out.length < cap) {
    out.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

/**
 * Five bulk queries for the whole report, not five per person per day.
 *
 * A month for 175 people is 5,425 cells; fetching them one at a time is the
 * difference between a report that renders and one that times out.
 */
export async function loadAttendanceDays(
  attendance: IAttendanceRepository,
  employeeIds: number[],
  from: string,
  to: string,
  today: string,
  lateGraceMinutes: number,
  /** HH:MM in India now — decides whether today's shift has started. */
  nowTime: string,
): Promise<Map<number, Map<string, AttendanceDay>>> {
  const byEmployee = new Map<number, Map<string, AttendanceDay>>();
  if (employeeIds.length === 0) return byEmployee;

  const [schedules, punches, slots, holidays, leaves] = await Promise.all([
    attendance.findSchedulesFor(employeeIds),
    attendance.findRangeFor(employeeIds, from, to),
    // One calendar day past the end, as the calendar reads them: a night
    // shift starting on the last day finishes on the day after it.
    attendance.findActivitySlotsFor(employeeIds, from, addDays(to, 1)),
    attendance.findHolidaysBetween(from, to),
    attendance.findApprovedLeavesBetween(employeeIds, from, to),
  ]);

  // Punches indexed by person and day. A night shift is filed against the day
  // it started, which is what att_date already holds.
  const punchBy = new Map<string, (typeof punches)[number]>();
  for (const p of punches) punchBy.set(`${p.employeeId}|${p.date}`, p);

  const dates = datesBetween(from, to);

  for (const employeeId of employeeIds) {
    const schedule = schedules.get(employeeId);
    const shiftStart = schedule?.shiftStart ?? '10:00';
    const shiftEnd = schedule?.shiftEnd ?? '19:00';
    const weeklyOff = schedule?.weeklyOff ?? ['Sun'];

    // Whose hours come from observed slots rather than punches. The same rule
    // My Page uses, read from admins.role rather than stored per employee.
    const measured = isActivityMeasured(schedule?.portalRole ?? null);
    const slotsForEmployee = slots.get(employeeId);

    const days = new Map<string, AttendanceDay>();

    for (const date of dates) {
      // Someone who had not joined yet or has already left has no attendance
      // outside their employment window, rather than a run of absences.
      if (schedule?.dateOfJoining && date < schedule.dateOfJoining) continue;
      if (schedule?.dateOfLeaving && date > schedule.dateOfLeaving) continue;

      // A row in hrms_attendance is not necessarily a punch: the calendar
      // writes rows for Leave and Weekly off with login_at NULL. Only a row
      // with a login time counts as somebody having turned up.
      const record = punchBy.get(`${employeeId}|${date}`) ?? null;
      const punch = punchOf(record);

      // Read by the method that recorded the day — the calendar's rule, from
      // the domain, applied to the same folded slots the calendar folds. An
      // observed person with a punch and no slots is read from the punch; one
      // with neither is read from the (empty) slots, which is an absence.
      const mask: SlotMask = measured
        ? slotsForShiftDay(
            slotsForEmployee?.get(date) ?? EMPTY_SLOTS,
            slotsForEmployee?.get(addDays(date, 1)) ?? EMPTY_SLOTS,
            shiftStart,
            shiftEnd,
          )
        : EMPTY_SLOTS;
      const readAsObserved = readDayAsObserved(measured, mask, Boolean(punch), record?.source === 'manual');

      const leave = leaves.find(
        (l) => l.employeeId === employeeId && date >= l.fromDate && date <= l.toDate,
      );

      const resolved = resolveDayStatus({
        date,
        today,
        weeklyOff,
        markedOff: isMarkedOff(record),
        markedWorking: isMarkedWorking(record),
        holidayName: holidays.get(date) ?? null,
        leave: leave ? { type: leave.leaveType, isHalfDay: leave.isHalfDay } : null,
        punch: readAsObserved ? null : punch,
        // Undefined, not null, for a day read as a punch — see getDays().
        slots: readAsObserved ? mask : undefined,
        shiftStart,
        lateGraceMinutes,
      });
      // Today only stays 'Not in yet' until the shift starts; days to come
      // keep it.
      const shiftStarted = date === today && nowTime >= shiftStart.slice(0, 5);
      const status: ReportDayStatus =
        resolved === 'Absent' || (resolved === 'Not in yet' && shiftStarted)
          ? 'No login'
          : resolved;

      // Hours follow whichever source the person is measured by. A punch still
      // supplies the login and logout times either way — somebody on activity
      // who also pressed check in has both.
      const hours = readAsObserved
        ? activeHoursFromSlots(mask)
        : punch
          ? activeHours({ loginAt: punch.loginAt, logoutAt: punch.logoutAt })
          : 0;

      days.set(date, {
        employeeId,
        date,
        dayName: dayNameOf(date),
        shiftStart,
        shiftEnd,
        loginAt: punch?.loginAt ?? null,
        logoutAt: punch?.logoutAt ?? null,
        activeHours: hours,
        lateByMinutes:
          punch && !isWeeklyOff(date, weeklyOff)
            ? Math.max(0, lateOf(punch, shiftStart))
            : 0,
        status,
        fromActivity: readAsObserved && countSlots(mask) > 0,
        // The approved request decides the leave type, as on the calendar
        // (attendanceOf). The row's own label is a copy written beside the
        // request and can be stale or differ from it; it is never read here.
        leaveType:
          (status === 'Leave' || status === 'Half day') && leave ? leave.leaveType : null,
        editNote: record?.editNote ?? null,
        source: record?.source ?? 'app',
        editedBy: record?.editedBy ?? null,
      });
    }

    byEmployee.set(employeeId, days);
  }

  return byEmployee;
}

/**
 * Paid leave the balance could not cover, shown as unpaid — the same reading
 * the calendar gives. A request is approved as Earned whether or not the
 * balance can pay for it; the ledger settles that month by month and the
 * shortfall is deducted from salary. Without this the reports counted such a
 * day as EL while the calendar and the payslip called it LOP.
 *
 * Walks the person's days in date order, the earlier days being the ones the
 * balance paid for. The day's note says why, so the LOP report can show it.
 */
export function settleLeaveShortfall(days: AttendanceDay[], months: MonthSettlement[]): AttendanceDay[] {
  const settled = applyBalanceShortfall(days, months);
  return settled.map((day, i) =>
    day.leaveType === 'Unpaid' && days[i].leaveType !== 'Unpaid'
      ? { ...day, editNote: day.editNote ?? BALANCE_SHORTFALL_NOTE }
      : day,
  );
}

/**
 * Which deduction, if any, one day is — read exactly as the calendar paints
 * its tiles, so the summary's LOP columns, the LOP report's list and the
 * calendar legend always add up to the same figure:
 *
 *   - a past working day with no login at all: a full day (the calendar's
 *     'Not marked · LOP')
 *   - an unpaid full day of leave: a full day
 *   - an unpaid half day — a late check-in charged as one, or a half-day
 *     unpaid request: a half day
 *
 * The status is the derived one, so the approved leave request decides what
 * the day is, never a note on the attendance row. A missed check-out whose
 * request was only ever widened to a half day is half a day here too, because
 * that is what the payslip deducts. Anything else — an off day, a holiday, a
 * day still to come, a worked day with a stale unpaid label — is not a
 * deduction.
 */
export function lopOf(day: AttendanceDay): 'half' | 'full' | null {
  if (day.status === 'No login') return 'full';
  if (day.leaveType !== 'Unpaid') return null;
  if (day.status === 'Leave') return 'full';
  if (day.status === 'Half day') return 'half';
  return null;
}

/**
 * The Status cell of the day-by-day report. Unpaid leave is named as LOP, so
 * HR can tell a paid day off from a deduction without opening the calendar:
 * 'Leave' and 'Half day' are paid; 'LOP full day' and 'LOP half day' are not.
 * 'No login' stays as it is — it is a full-day LOP too (see lopOf), but HR
 * reads "nobody logged in" differently from "leave was taken unpaid".
 */
export function attendanceStatusLabel(day: AttendanceDay): string {
  if (isOptionalHolidayDay(day)) return 'Holiday';
  if (day.leaveType === 'Unpaid') {
    if (day.status === 'Leave') return 'LOP full day';
    if (day.status === 'Half day') return 'LOP half day';
  }
  return day.status;
}

/** An optional holiday the person took: paid, and counted with holidays, not leave. */
export const isOptionalHolidayDay = (day: AttendanceDay): boolean =>
  day.status === 'Leave' && day.leaveType === 'Holiday';

/** The text a deduction is explained with, when the row itself does not say. */
export const isMissedCheckout = (day: AttendanceDay): boolean =>
  Boolean(day.editNote?.includes('Missed check-out')) ||
  (day.status === 'Leave' && day.leaveType === 'Unpaid' && Boolean(day.loginAt) && !day.logoutAt && day.activeHours === 0);

/**
 * How much paid leave one day drew from the balance: 1 for a full day, 0.5 for
 * a half day, 0 otherwise. Unpaid never draws, so it is never counted here.
 */
export function paidLeaveOf(day: AttendanceDay): number {
  if (!day.leaveType || day.leaveType === 'Unpaid' || day.leaveType === 'Holiday') return 0;
  if (day.status === 'Leave') return 1;
  if (day.status === 'Half day') return 0.5;
  return 0;
}

/** `10:00–19:00`, from the person's own schedule rather than a constant. */
export const shiftLabel = (day: AttendanceDay): string =>
  `${day.shiftStart.slice(0, 5)}–${day.shiftEnd.slice(0, 5)}`;

/** Times render as HH:MM; a dash reads better than an empty cell in a report. */
export const timeLabel = (time: string | null): string =>
  time ? time.slice(0, 5) : '—';
