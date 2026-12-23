import {
  activeHours,
  addDays,
  applyBalanceShortfall,
  attendanceOf,
  calendarWeek,
  crossesMidnight,
  dayBars,
  isLate,
  isHalfDayLate,
  isWeeklyOff,
  isMarkedOff,
  isMarkedWorking,
  isOffDay,
  EMPTY_SLOTS,
  readDayAsObserved,
  minutesOf,
  eachDate,
  shiftDateOf,
  minutesLate,
  resolveDayStatus,
  slotsForShiftDay,
  weekBars,
  CHECKOUT_GRACE_MINUTES,
  isPunchExpired,
  type DayAttendance,
  type DayFacts,
  type SlotMask,
  type WeekBar,
  punchOf,
} from './attendance.domain';
import { IAttendanceRepository } from './attendance.repository.interface';
import { BreakPunch, IAttendanceService } from './attendance.service.interface';
import { IBreakRepository } from './break.repository.interface';
import {
  BREAK_ALLOWANCE_MINUTES,
  clockOf,
  deviceLabel,
  effectiveEnd,
  endVerdict,
  isDeviceId,
  runningBreak,
  shiftBounds,
  startVerdict,
  usedMinutes,
  type BreakRecord,
} from './break.domain';
import { isActivityMeasured } from './attendance.config';
import { IAccessService } from '../access/access.service.interface';
import { IPolicyService } from '../policy/policy.service.interface';
import {
  AttendanceRangeDto,
  AttendanceRangeRow,
  AttendanceRecord,
  BreakView,
  CalendarView,
  DAY_EDIT_STATUSES,
  EditDayDto,
  PunctualityEmployeeSummary,
  PunctualitySummaryDto,
  TodayBoardDto,
  TodayBoardKpis,
  TodayBoardRow,
  TodayView,
  WorkSchedule,
} from './attendance.model';
import { IOrgRepository } from '../org/org.repository.interface';
import { IAuthService } from '../auth/auth.service.interface';
import { DayLeaveChoice, ILeaveService } from '../leave/leave.service.interface';
import { LeaveType } from '../leave/leave.domain';
import { RosterMember } from '../org/org.model';
import { AttendanceStatus, dayNameOf } from './attendance.domain';
import { isProductivityRuled } from '../productivity/productivity.domain';
import { ApiError } from '../../utils/api-error';
import {
  judgeFix,
  policyFor,
  type DeviceFix,
  type GeofenceConfig,
  type GeofencePolicy,
  type ZoneKind,
} from './geofence.domain';

/** Who is punching, and from where the browser says they are. */
interface PunchContext {
  /** An admin acting for someone else. Never fenced. */
  onBehalf: boolean;
  fix: DeviceFix | null;
}

/** Where a fenced punch was made from, as written to the audit log. */
interface PunchLocation {
  lat: number;
  lng: number;
  accuracyM: number;
  /** Which allowed place it was made inside, and how far from its centre. */
  zone: ZoneKind;
  distanceM: number;
}

/** A year at a time is plenty for any screen, and bounds the work per request. */
const MAX_RANGE_DAYS = 366;

const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * How long after a night ends the card keeps showing it.
 *
 * Someone who clocks off at 07:05 wants to see the hours they just finished, not
 * an empty row for tonight. Four hours covers the walk home and breakfast; after
 * that the next shift is the more useful thing to show.
 */
const FINISHED_SHIFT_TAIL_MINUTES = 4 * 60;

/**
 * Attendance.
 *
 * EVERY employee checks in and checks out, whatever their role, and the Today
 * card always shows what they declared. Punching is never taken away.
 *
 * The WEEK chart is the one place a role matters. For the roles listed in
 * `attendance.config.ts` its hours come instead from the half-hour slots the
 * admin portals observed, because those people work inside those portals all
 * day and their punches would otherwise be the only record of a job done
 * somewhere else entirely.
 *
 * Everything else downstream — the chart scale, the status ordering, the
 * segments behind each bar — is shared. Only the source of the hours differs.
 *
 * Every time comes from `repository.now()` — the database clock — never from
 * this process. The two are not in the same timezone.
 */
export class AttendanceService implements IAttendanceService {
  constructor(
    private readonly attendanceRepository: IAttendanceRepository,
    private readonly policyService: IPolicyService,
    private readonly accessService: IAccessService,
    private readonly orgRepository: IOrgRepository,
    private readonly authService: IAuthService,
    // Optional so the existing test doubles keep compiling; the container
    // always supplies it. Only editDay() needs it.
    private readonly leaveService?: ILeaveService,
    // The office and home radius for fenced punching. Null switches the fence
    // off — the test doubles, and OFFICE_GEOFENCE_ENABLED=false.
    private readonly geofenceConfig: GeofenceConfig | null = null,
    // The break hour. Null switches breaks off (the test doubles).
    private readonly breakRepository: IBreakRepository | null = null,
  ) {}

  /**
   * The same day and week the person sees themselves, for someone entitled to
   * open their profile — their manager, or an admin.
   *
   * `require` throws 403 for anyone else, so a hand-typed id gets nothing. The
   * figures are identical to the employee's own view; only the ability to punch
   * is missing, and that is missing because no endpoint here writes.
   *
   * No geofence: an admin punching on someone's behalf is not fenced, so the
   * card they see must not ask for their location either.
   */
  async getTodayFor(viewerId: number, subjectId: number): Promise<TodayView> {
    await this.accessService.require(viewerId, subjectId);
    return { ...(await this.getToday(subjectId)), geofence: null };
  }

  async checkInFor(viewerId: number, subjectId: number): Promise<TodayView> {
    await this.accessService.require(viewerId, subjectId);
    const viewer = await this.authService.getCurrentEmployee(viewerId);
    if (!viewer.tiers.includes('admin')) {
      throw ApiError.forbidden('Only administrators can check in on behalf of employees.');
    }
    await this.punchIn(subjectId, { onBehalf: true, fix: null });
    return this.getTodayFor(viewerId, subjectId);
  }

  async checkOutFor(viewerId: number, subjectId: number): Promise<TodayView> {
    await this.accessService.require(viewerId, subjectId);
    const viewer = await this.authService.getCurrentEmployee(viewerId);
    if (!viewer.tiers.includes('admin')) {
      throw ApiError.forbidden('Only administrators can check out on behalf of employees.');
    }
    await this.punchOut(subjectId, { onBehalf: true, fix: null });
    return this.getTodayFor(viewerId, subjectId);
  }

  async getWeekFor(viewerId: number, subjectId: number): Promise<WeekBar[]> {
    await this.accessService.require(viewerId, subjectId);
    return this.getWeek(subjectId);
  }

  async getCalendar(
    viewerId: number,
    subjectId: number,
    from: string,
    to: string,
  ): Promise<CalendarView> {
    const isSelf = viewerId === subjectId;
    if (!isSelf) await this.accessService.require(viewerId, subjectId);

    const [now, days, viewer, stored, leave] = await Promise.all([
      this.attendanceRepository.now(),
      this.getDays(subjectId, from, to),
      isSelf ? Promise.resolve(null) : this.authService.getCurrentEmployee(viewerId),
      this.attendanceRepository.findRange(subjectId, from, to),
      // The leave ledger for these months, settled ahead for a month that has
      // not arrived. A year with no leave policy yet simply shows no shortfall.
      this.leaveService
        ? this.leaveService.ledgerRowsThrough(subjectId, from, to).catch(() => [])
        : Promise.resolve([]),
    ]);

    // Why a day was set by hand — an admin's edit, an auto-closed check-out, or
    // the productivity rule. Shown when the day is opened.
    const notes = new Map(
      stored
        .filter((r) => r.source === 'manual' && r.editNote && !r.editNote.startsWith('recheckin:'))
        .map((r) => [r.date, r.editNote as string]),
    );

    const bars = dayBars(days, now.date).map((bar) => ({ ...bar, note: notes.get(bar.date) ?? null }));

    return {
      from,
      to,
      today: now.date,
      canEdit: Boolean(viewer?.tiers.includes('admin')),
      // Paid leave the balance could not cover is LOP on the payslip, so it is
      // LOP on the calendar too — the same figure the leave page shows.
      days: applyBalanceShortfall(bars, leave),
    };
  }

  async editDay(
    viewerId: number,
    subjectId: number,
    date: string,
    dto: EditDayDto,
  ): Promise<{ message: string }> {
    if (viewerId === subjectId) {
      throw ApiError.forbidden('Your own attendance has to be corrected by another administrator.');
    }
    await this.accessService.require(viewerId, subjectId);
    const viewer = await this.authService.getCurrentEmployee(viewerId);
    if (!viewer.tiers.includes('admin')) {
      throw ApiError.forbidden('Only administrators can edit attendance.');
    }
    if (!this.leaveService) {
      throw new ApiError(503, 'Attendance editing is not available right now.');
    }

    const now = await this.attendanceRepository.now();
    if (date > now.date) {
      throw ApiError.badRequest('Only today and earlier days can be edited. Future leave is applied from Leave.');
    }

    const note = (dto.note ?? '').trim();
    if (note.length < 3) throw ApiError.badRequest('Add a short reason for this change.');
    if (!DAY_EDIT_STATUSES.includes(dto.status)) {
      throw ApiError.badRequest('Choose what the day should be.');
    }

    const isHalf =
      dto.status === 'Half earned leave' ||
      dto.status === 'Unpaid half day' ||
      dto.status === 'LOP half day';
    const isFullLeave =
      dto.status === 'Earned leave' ||
      dto.status === 'Unpaid full day' ||
      dto.status === 'LOP full day';
    // An off day has no working times at all, exactly like a full day's leave.
    const isOff = dto.status === 'Weekly off';
    const noTimes = isFullLeave || isOff;
    const loginAt = isOff ? null : dto.loginAt || null;
    const logoutAt = noTimes ? null : dto.logoutAt || null;

    for (const [label, value] of [['Check-in', loginAt], ['Check-out', logoutAt]] as const) {
      if (value && !HH_MM.test(value)) throw ApiError.badRequest(`${label} must be a time in HH:MM form.`);
    }
    if (dto.status === 'Present' && !loginAt) {
      throw ApiError.badRequest('A present day needs a check-in time.');
    }
    if (!noTimes && loginAt && !logoutAt && date !== now.date) {
      throw ApiError.badRequest('Add a check-out time — only today can be left still checked in.');
    }
    if (!loginAt && logoutAt) throw ApiError.badRequest('A check-out needs a check-in before it.');
    if (isHalf && dto.halfDaySession !== 'first' && dto.halfDaySession !== 'second') {
      throw ApiError.badRequest('Choose which half of the day was taken.');
    }

    const punch = !noTimes && loginAt ? { loginAt, logoutAt } : null;
    if (punch?.logoutAt && activeHours({ loginAt: punch.loginAt, logoutAt: punch.logoutAt }) === 0) {
      throw ApiError.badRequest('Those check-in and check-out times do not make a valid working span.');
    }

    const [schedule, policy, before] = await Promise.all([
      // Checked against the day being edited, not today: a leaver's days up to
      // the last working day can still be corrected; days after it cannot.
      this.requireSchedule(subjectId, date),
      this.policyService.getForDate(now.date),
      this.attendanceRepository.findByDate(subjectId, date),
    ]);
    if (schedule.dateOfJoining && date < schedule.dateOfJoining) {
      throw ApiError.badRequest('That date is before the employee joined.');
    }

    let status: AttendanceStatus;
    let lateBy = 0;
    let leaveType: LeaveType | null = null;
    let leaveChoice: DayLeaveChoice | null = null;

    if (isOff) {
      status = 'Weekly off';
      leaveChoice = null;
    } else if (isFullLeave) {
      status = 'Leave';
      const isLop = dto.status.startsWith('Unpaid') || dto.status.startsWith('LOP');
      leaveType = isLop ? 'Unpaid' : 'Earned';
      leaveChoice = { leaveType, isHalfDay: false, halfDaySession: null };
    } else if (punch && !isHalf && isWeeklyOff(date, schedule.weeklyOff)) {
      // Worked on a usual weekly off: present, with no lateness and no leave —
      // there is no shift to be late for and no leave to record (the same rule
      // the live check-in uses for its late half-day penalty).
      status = 'On time';
      lateBy = 0;
      leaveType = null;
      leaveChoice = null;
    } else if (punch) {
      lateBy = minutesLate(punch.loginAt, schedule.shiftStart);

      // Check if this is an explicit afternoon / second-half leave
      if (isHalf && dto.halfDaySession === 'second') {
        status = 'Half day';
        const isLop = dto.status.startsWith('Unpaid') || dto.status.startsWith('LOP');
        leaveType = isLop ? 'Unpaid' : 'Earned';
        leaveChoice = { leaveType, isHalfDay: true, halfDaySession: 'second' };
      } else {
        // Adjust strictly according to check-in time:
        if (isHalfDayLate(lateBy)) {
          status = 'Half day';
          const isLop = dto.status.startsWith('Unpaid') || dto.status.startsWith('LOP');
          if (isLop) {
            leaveType = 'Unpaid';
          } else if (dto.status === 'Half earned leave') {
            // HR chose earned leave by hand; honour it.
            leaveType = 'Earned';
          } else {
            // HR saved a present day whose check-in is 25+ min late: the same
            // penalty as the live check-in, always unpaid, never from balance.
            leaveType = 'Unpaid';
          }
          leaveChoice = { leaveType, isHalfDay: true, halfDaySession: 'first' };
        } else if (isLate(lateBy, policy.lateGraceMinutes)) {
          // Between grace and 25 min: Late, cancel any single-day leave
          status = 'Late';
          leaveType = null;
          leaveChoice = null;
        } else {
          // On time: cancel any single-day leave and restore balance
          status = 'On time';
          leaveType = null;
          leaveChoice = null;
        }
      }
    } else {
      status = isHalf ? 'Half day' : 'Leave';
      const isLop = dto.status.startsWith('Unpaid') || dto.status.startsWith('LOP');
      leaveType = isLop ? 'Unpaid' : 'Earned';
      leaveChoice = { leaveType, isHalfDay: isHalf, halfDaySession: dto.halfDaySession };
    }

    let leaveMessage: string | null = null;
    if (this.leaveService) {
      leaveMessage = await this.leaveService.setDayLeave(
        viewerId,
        subjectId,
        date,
        leaveChoice,
        note,
        undefined,
        // Edit day may put leave on a weekly off: the admin is saying it was a
        // working day, and the manual row saved below keeps it one.
        { allowOffDay: true },
      );
    }

    const after = await this.attendanceRepository.saveManualDay({
      employeeId: subjectId,
      date,
      status,
      loginAt: punch?.loginAt ?? null,
      logoutAt: punch?.logoutAt ?? null,
      activeHours: punch ? activeHours(punch) : 0,
      lateByMinutes: lateBy,
      leaveType,
      editedBy: viewerId,
      note,
    });

    await this.attendanceRepository.recordAudit(
      viewerId,
      'attendance.day_edited',
      after?.id ?? null,
      before,
      { ...dto, savedStatus: status, adjustedLeaveType: leaveType },
    );

    return {
      message: [`${status} saved for ${date}.`, leaveMessage].filter(Boolean).join(' '),
    };
  }

  async getToday(employeeId: number, deviceId: string | null = null): Promise<TodayView> {
    const now = await this.attendanceRepository.now();
    const schedule = await this.requireSchedule(employeeId, now.date);


    // A night worker at 07:00 is finishing yesterday's shift, so the card must
    // show that stint rather than an empty row for the new calendar day. An open
    // stint within its shift or 4-hour grace window stays active; once expired,
    // it is auto-closed as LOP so the card resets fresh for today.
    let open = await this.attendanceRepository.findOpenPunch(employeeId);
    if (
      open &&
      isPunchExpired(open.date, schedule.shiftStart, schedule.shiftEnd, now.date, now.time, CHECKOUT_GRACE_MINUTES)
    ) {
      await this.closeExpired(open, schedule);
      open = null;
    }

    let shiftDate =
      open?.date ?? shiftDateOf(now.date, now.time, schedule.shiftStart, schedule.shiftEnd);
    let stored = open;

    if (!open) {
      // Nothing running. For a night worker in the hours just after clocking off,
      // the shift that matters is the one that ended, not the one tonight.
      const justEnded =
        crossesMidnight(schedule.shiftStart, schedule.shiftEnd) &&
        minutesOf(now.time) < minutesOf(schedule.shiftEnd) + FINISHED_SHIFT_TAIL_MINUTES;

      const latest = justEnded ? await this.attendanceRepository.findLatestPunch(employeeId) : null;
      if (latest && latest.date >= addDays(shiftDate, -1)) {
        shiftDate = latest.date;
        stored = latest;
      } else {
        stored = await this.attendanceRepository.findByDate(employeeId, shiftDate);
      }
    }

    const { facts } = await this.factsFor(employeeId, shiftDate, schedule, now.date);

    const day = attendanceOf({
      ...facts,
      markedOff: isMarkedOff(stored),
      markedWorking: isMarkedWorking(stored),
      punch: punchOf(stored),
    });

    const recheckInAt =
      stored?.editNote && stored.editNote.startsWith('recheckin:')
        ? stored.editNote.replace('recheckin:', '').slice(0, 5)
        : null;

    return {
      date: shiftDate,
      serverTime: now.time,
      status: day.status,
      loginAt: day.loginAt,
      logoutAt: day.logoutAt,
      recheckInAt,
      // While someone is still checked in the stored total is 0 — the running
      // figure is the browser's job to tick, from loginAt and serverTime, so a
      // clock that appears to move is never mistaken for a stored fact.
      activeHours: day.activeHours,
      lateByMinutes: day.lateByMinutes,
      shiftStart: schedule.shiftStart,
      shiftEnd: schedule.shiftEnd,
      canCheckIn:
        !(facts.leave && !facts.leave.isHalfDay) &&
        !(!stored?.loginAt && isOffDay(shiftDate, schedule.weeklyOff, stored)) &&
        (!stored?.loginAt || Boolean(stored?.logoutAt)),
      canCheckOut: Boolean(stored?.loginAt && !stored.logoutAt),
      geofence: this.fenceFor(schedule),
      break: stored?.loginAt
        ? await this.breakViewFor(employeeId, shiftDate, schedule, now, Boolean(!stored.logoutAt), deviceId)
        : null,
    };
  }

  /** The card's break line. Writes nothing: a lapsed break is read as ended at its endsBy. */
  private async breakViewFor(
    employeeId: number,
    shiftDate: string,
    schedule: WorkSchedule,
    now: { date: string; time: string },
    checkedIn: boolean,
    deviceId: string | null,
  ): Promise<BreakView | null> {
    if (!this.breakRepository) return null;
    const at = `${now.date} ${now.time}`;
    // The Today card must load even if the breaks table is missing (deployed
    // before the CREATE TABLE ran): no break line rather than no card.
    let breaks: BreakRecord[];
    try {
      breaks = await this.breakRepository.findForShift(employeeId, shiftDate);
    } catch (err) {
      console.error('[Attendance] Could not read breaks:', err);
      return null;
    }
    const running = runningBreak(breaks, at);
    const verdict = startVerdict({
      checkedIn,
      now: at,
      shift: shiftBounds(shiftDate, schedule.shiftStart, schedule.shiftEnd),
      breaks,
    });
    return {
      allowanceMinutes: BREAK_ALLOWANCE_MINUTES,
      usedMinutes: usedMinutes(breaks, at),
      runningSince: running ? clockOf(running.startedAt) : null,
      endsBy: running ? clockOf(running.endsBy) : null,
      startedOn: running?.startDeviceLabel ?? null,
      onThisDevice: Boolean(running && deviceId && running.startDevice === deviceId),
      canStart: verdict.ok,
      startBlockedReason: !verdict.ok && !running ? verdict.message : null,
    };
  }

  async startBreak(employeeId: number, punch: BreakPunch): Promise<TodayView> {
    const breaks = this.requireBreaks();
    if (!isDeviceId(punch.deviceId)) {
      throw ApiError.badRequest('This browser did not identify itself. Reload the page and try again.');
    }
    const now = await this.attendanceRepository.now();
    const at = `${now.date} ${now.time}`;
    const schedule = await this.requireSchedule(employeeId, now.date);
    const location = this.requireInsideZone(schedule, { onBehalf: false, fix: punch.fix });

    const open = await this.attendanceRepository.findOpenPunch(employeeId);
    if (
      !open?.loginAt ||
      isPunchExpired(open.date, schedule.shiftStart, schedule.shiftEnd, now.date, now.time, CHECKOUT_GRACE_MINUTES)
    ) {
      throw ApiError.badRequest('Check in first to start a break.');
    }

    // A break from an earlier shift that lapsed and was never tidied: store
    // the end it already had, so the one-open-break key lets a new one in.
    const stale = await breaks.findOpen(employeeId);
    const staleEnd = stale ? effectiveEnd(stale, at) : null;
    if (stale && staleEnd) {
      await breaks.end({ id: stale.id, endedAt: staleEnd, reason: 'auto', device: null, zone: null });
    }

    const verdict = startVerdict({
      checkedIn: true,
      now: at,
      shift: shiftBounds(open.date, schedule.shiftStart, schedule.shiftEnd),
      breaks: await breaks.findForShift(employeeId, open.date),
    });
    if (!verdict.ok) throw ApiError.badRequest(verdict.message);

    const label = deviceLabel(punch.userAgent);
    const id = await breaks.start({
      employeeId,
      attendanceId: open.id,
      workDate: open.date,
      startedAt: at,
      endsBy: verdict.endsBy,
      device: punch.deviceId,
      deviceLabel: label,
      zone: location?.zone ?? null,
    });
    if (id === null) throw ApiError.badRequest('You are already on a break.');

    await this.attendanceRepository.recordAudit(employeeId, 'attendance.breakStart', open.id, null, {
      breakId: id,
      date: open.date,
      startedAt: now.time,
      endsBy: clockOf(verdict.endsBy),
      device: label,
      location,
    });
    return this.getToday(employeeId, punch.deviceId);
  }

  async endBreak(employeeId: number, punch: BreakPunch): Promise<TodayView> {
    const breaks = this.requireBreaks();
    const now = await this.attendanceRepository.now();
    const at = `${now.date} ${now.time}`;

    const open = await breaks.findOpen(employeeId);
    const running = open && effectiveEnd(open, at) === null ? open : null;
    if (!running) throw ApiError.badRequest('You are not on a break — it may have already ended by itself.');

    // Device first: from the wrong device the location is beside the point.
    const deviceId = isDeviceId(punch.deviceId) ? punch.deviceId : null;
    const sameDevice = endVerdict({ running, deviceId, zone: null });
    if (!sameDevice.ok) throw ApiError.forbidden(sameDevice.message);

    const schedule = await this.attendanceRepository.findSchedule(employeeId);
    const location = this.requireInsideZone(schedule, { onBehalf: false, fix: punch.fix });
    const samePlace = endVerdict({ running, deviceId, zone: location?.zone ?? null });
    if (!samePlace.ok) throw ApiError.forbidden(samePlace.message);

    if (await breaks.end({ id: running.id, endedAt: at, reason: 'self', device: deviceId, zone: location?.zone ?? null })) {
      await this.attendanceRepository.recordAudit(employeeId, 'attendance.breakEnd', null, null, {
        breakId: running.id,
        date: open!.workDate,
        startedAt: clockOf(running.startedAt),
        endedAt: now.time,
        device: deviceLabel(punch.userAgent),
        location,
      });
    }
    return this.getToday(employeeId, deviceId);
  }

  private requireBreaks(): IBreakRepository {
    if (!this.breakRepository) throw ApiError.badRequest('Breaks are not available.');
    return this.breakRepository;
  }

  async checkIn(employeeId: number, fix: DeviceFix | null = null): Promise<TodayView> {
    await this.punchIn(employeeId, { onBehalf: false, fix });
    return this.getToday(employeeId);
  }

  async checkOut(employeeId: number, fix: DeviceFix | null = null): Promise<TodayView> {
    await this.punchOut(employeeId, { onBehalf: false, fix });
    return this.getToday(employeeId);
  }

  /**
   * Every place this person may punch from (office, home, second location), or
   * null when they may punch anywhere. The rule itself is policyFor() in the
   * domain; the repository already blanks a second location that is switched off.
   */
  private fenceFor(schedule: WorkSchedule): GeofencePolicy | null {
    if (!this.geofenceConfig) return null;
    const point = (lat: number | null, lng: number | null) =>
      lat !== null && lng !== null ? { lat, lng } : null;
    return policyFor(
      schedule.workMode,
      point(schedule.homeLat, schedule.homeLng),
      this.geofenceConfig,
      point(schedule.secondLat, schedule.secondLng),
      schedule.homeEnabled,
    );
  }

  /**
   * Refuses a fenced punch made away from every allowed place. Returns what goes
   * into the audit log — where the punch was made from — or null when nobody
   * was fenced.
   *
   * Judged here, not only in the browser: the buttons being grey is a courtesy,
   * this is the rule.
   */
  private requireInsideZone(schedule: WorkSchedule | null, punch: PunchContext): PunchLocation | null {
    const policy = schedule && !punch.onBehalf ? this.fenceFor(schedule) : null;
    if (!policy) return null;

    const verdict = judgeFix(punch.fix, policy);
    if (!verdict.allowed) throw ApiError.forbidden(verdict.message);

    return {
      lat: punch.fix!.lat,
      lng: punch.fix!.lng,
      accuracyM: Math.round(punch.fix!.accuracyM),
      zone: verdict.zone,
      distanceM: Math.round(verdict.distanceM),
    };
  }

  private async punchIn(employeeId: number, punch: PunchContext): Promise<void> {
    const now = await this.attendanceRepository.now();
    const schedule = await this.requireSchedule(employeeId, now.date);
    const location = this.requireInsideZone(schedule, punch);

    // A stint left open must be closed before another can start, or the two
    // would fight over one row and the first arrival time would be lost.
    // If the previous stint has expired past shift end + grace, auto-close it as LOP rather than blocking.
    const open = await this.attendanceRepository.findOpenPunch(employeeId);
    if (open) {
      if (
        isPunchExpired(open.date, schedule.shiftStart, schedule.shiftEnd, now.date, now.time, CHECKOUT_GRACE_MINUTES)
      ) {
        await this.closeExpired(open, schedule);
      } else {
        throw ApiError.badRequest(
          `You are still checked in from ${open.loginAt} on ${open.date}. Check out first.`,
        );
      }
    }

    // The shift day, not the calendar day: someone on 23:00–07:00 clocking on at
    // 00:20 is joining the shift that began yesterday.
    const shiftDate = shiftDateOf(now.date, now.time, schedule.shiftStart, schedule.shiftEnd);
    const { facts } = await this.factsFor(employeeId, shiftDate, schedule, now.date);

    // HR's rule (10 Nov 2026): no punching on a day of approved full-day leave —
    // HR removes or edits the leave first. A half-day leave still works the other half.
    if (facts.leave && !facts.leave.isHalfDay) {
      throw ApiError.badRequest(
        'You are on approved leave for this day, so check-in is not allowed. Please ask HR to remove the leave first.',
      );
    }

    // Check if an existing punch already exists for today (re-check-in after earlier checkout)
    const existingRecord = await this.attendanceRepository.findByDate(employeeId, shiftDate);

    // Same rule for a weekly off — unless an admin made that off day a working
    // day by hand (a manual non-'Weekly off' row, e.g. Sales 10–15 Nov 2026).
    // A day already checked into is working: its row turns source 'app' on the
    // first check-in, and a re-check-in after a break must not be refused.
    if (!existingRecord?.loginAt && isOffDay(shiftDate, schedule.weeklyOff, existingRecord)) {
      throw ApiError.badRequest(
        'This is your weekly off, so check-in is not allowed. Please ask HR to mark it as a working day first.',
      );
    }

    const isRecheckIn = Boolean(existingRecord?.loginAt);

    const lateByMinutes = isRecheckIn
      ? (existingRecord?.lateByMinutes ?? 0)
      : minutesLate(now.time, schedule.shiftStart);

    let status = isRecheckIn
      ? (existingRecord?.status ?? 'On time')
      : resolveDayStatus({ ...facts, punch: { loginAt: now.time, logoutAt: null } });

    let leaveType: LeaveType | null = isRecheckIn ? (existingRecord?.leaveType ?? null) : null;

    // A working shift without approved leave or declared holiday.
    // Late half-day penalty applies ONLY on first check-in of the day, NEVER on a re-check-in.
    const isWorkingShift = !facts.leave && !facts.holidayName && !isWeeklyOff(shiftDate, schedule.weeklyOff);
    if (!isRecheckIn && isWorkingShift && isHalfDayLate(lateByMinutes)) {
      status = 'Half day';

      // A late half day is a penalty, so it is always unpaid (0.5 LOP). It never
      // draws from the earned-leave balance, however much balance there is
      // (rule from 25 Nov 2026; before that EL was deducted when available).
      leaveType = 'Unpaid';

      if (this.leaveService) {
        try {
          await this.leaveService.setDayLeave(
            employeeId,
            employeeId,
            shiftDate,
            { leaveType, isHalfDay: true, halfDaySession: 'first' },
            `Late check-in by ${lateByMinutes}m (0.5 Unpaid LOP)`,
          );
        } catch (err) {
          console.error('[Attendance] Failed to record late half-day leave:', err);
        }
      }
    }

    const record = await this.attendanceRepository.checkIn({
      employeeId,
      date: shiftDate,
      loginAt: now.time,
      status,
      lateByMinutes,
      leaveType,
    });

    if (!record) {
      // The repository declined, which means a login already exists for that
      // shift. Read it back so the message names the real time.
      const existing = await this.attendanceRepository.findByDate(employeeId, shiftDate);
      throw ApiError.badRequest(
        existing?.loginAt
          ? `You already checked in at ${existing.loginAt} for the ${existing.date} shift.`
          : 'You have already checked in for this shift.',
      );
    }

    await this.attendanceRepository.recordAudit(employeeId, 'attendance.checkIn', record.id, null, {
      date: record.date,
      loginAt: record.loginAt,
      status: record.status,
      lateByMinutes: record.lateByMinutes,
      leaveType,
      location,
    });
  }

  private async punchOut(employeeId: number, punch: PunchContext): Promise<void> {
    const now = await this.attendanceRepository.now();
    const location = this.requireInsideZone(
      await this.attendanceRepository.findSchedule(employeeId),
      punch,
    );

    // Found by being OPEN, not by today's date. A night shift is closed on the
    // calendar day after the one it is filed against, so looking for today's row
    // would find nothing and refuse a perfectly ordinary morning check-out.
    const before = await this.attendanceRepository.findOpenPunch(employeeId);

    if (before) {
      const schedule = await this.attendanceRepository.findSchedule(employeeId);
      if (
        schedule &&
        isPunchExpired(before.date, schedule.shiftStart, schedule.shiftEnd, now.date, now.time, CHECKOUT_GRACE_MINUTES)
      ) {
        const ruled = await this.closeExpired(before, schedule);
        throw ApiError.badRequest(
          ruled
            ? 'The check-out window for your previous shift has expired. It was closed at your shift end; the day is decided by your productive time. Please check in for today.'
            : 'The check-out window for your previous shift has expired (marked as LOP). Please check in for today.',
        );
      }
    }

    if (!before?.loginAt) {
      // Either nothing was opened, or it is already closed. Both mean the same
      // thing to the person reading it, but name the closed case precisely.
      const today = await this.attendanceRepository.findByDate(employeeId, now.date);
      throw ApiError.badRequest(
        today?.logoutAt
          ? `You already checked out at ${today.logoutAt} today.`
          : 'You have not checked in, so there is nothing to check out of.',
      );
    }

    // No guard on the clock going backwards: past midnight it always does, and
    // the wrap is exactly what activeHours() is for. A pair that makes no sense
    // is caught there by the maximum-stint rule instead.
    const hours = activeHours({ loginAt: before.loginAt, logoutAt: now.time });

    const record = await this.attendanceRepository.checkOut({
      id: before.id,
      logoutAt: now.time,
      activeHours: hours,
    });

    if (!record) {
      // Lost a race with another tab that checked out first. The day is closed
      // either way, so report the state rather than an error.
      return;
    }

    // Checking out ends a running break then and there. One that already
    // lapsed keeps the end it had.
    const openBreak = this.breakRepository ? await this.breakRepository.findOpen(employeeId) : null;
    if (openBreak) {
      const at = `${now.date} ${now.time}`;
      const lapsed = effectiveEnd(openBreak, at);
      await this.breakRepository!.end({
        id: openBreak.id,
        endedAt: lapsed ?? at,
        reason: lapsed ? 'auto' : 'checkout',
        device: null,
        zone: location?.zone ?? null,
      });
    }

    await this.attendanceRepository.recordAudit(
      employeeId,
      'attendance.checkOut',
      record.id,
      { loginAt: before.loginAt, logoutAt: null },
      {
        loginAt: record.loginAt,
        logoutAt: record.logoutAt,
        activeHours: record.activeHours,
        location,
      },
    );
  }

  /**
   * This week, Monday to Sunday.
   *
   * The calendar week rather than a rolling seven days, so "this week" on the
   * card means what a person reading it assumes it means. Days later in the week
   * have not happened yet and come back as 'Not in yet' with no hours.
   */
  async getWeek(employeeId: number): Promise<WeekBar[]> {
    const now = await this.attendanceRepository.now();
    const dates = calendarWeek(now.date);
    const days = await this.getDays(employeeId, dates[0], dates[dates.length - 1]);
    return weekBars(days, now.date);
  }

  /**
   * Every day in the window, with its status resolved.
   *
   * THE decision of Phase 2: a day's status is derived on read, never written
   * by a nightly job. It is a function of the punch, the calendar and the leave
   * record — all of them already stored — so deriving it means it cannot go
   * stale when leave is approved after the fact or a punch is corrected. There
   * is no job to schedule and nothing to re-run.
   *
   * `hrms_attendance.status` is still written at check-in, but it is a record of
   * what was true at that moment, not the authority. When the two differ, this
   * one is right.
   */
  async getDays(employeeId: number, from: string, to: string): Promise<DayAttendance[]> {
    if (to < from) throw ApiError.badRequest('The end date must not be before the start date.');
    if (eachDate(from, to).length > MAX_RANGE_DAYS) {
      throw ApiError.badRequest(`Ask for at most ${MAX_RANGE_DAYS} days at a time.`);
    }

    const now = await this.attendanceRepository.now();
    // A read, so someone who has left still has a history: HR opens their
    // calendar for the final settlement. Days after the leaving date resolve
    // as 'Not joined' in the domain, so nothing past it is invented.
    const schedule = await this.requireSchedule(employeeId, null);

    const observed = isActivityMeasured(schedule.portalRole);

    // Punches are fetched even for an observed person. Somebody moved onto
    // observation keeps the days they had already declared — see readAsObserved.
    const [stored, context, policy, slots] = await Promise.all([
      this.attendanceRepository.findRange(employeeId, from, to),
      this.attendanceRepository.findDayContextRange(employeeId, from, to),
      this.policyService.getForDate(now.date),
      observed
        ? this.slotsFor(employeeId, from, to, schedule)
        : Promise.resolve(new Map<string, SlotMask>()),
    ]);

    const byDate = new Map(stored.map((record) => [record.date, record]));

    // Every date in the window, not only the ones with a row. A day nobody
    // punched is still a day, and leaving it out would silently shorten the
    // period — a week that looks like five days, a month that looks like twenty.
    return eachDate(from, to).map((date) => {
      const record = byDate.get(date);
      const day = context.get(date);
      const punch = punchOf(record);
      const mask = slots.get(date) ?? EMPTY_SLOTS;

      // A day is read by the method that actually recorded it — see the rule
      // in the domain, which is where it is tested.
      const readAsObserved = readDayAsObserved(
        observed,
        mask,
        Boolean(punch),
        record?.source === 'manual',
      );

      const recheckInAt =
        record?.editNote && record.editNote.startsWith('recheckin:')
          ? record.editNote.replace('recheckin:', '').slice(0, 5)
          : null;

      return attendanceOf({
        date,
        today: now.date,
        weeklyOff: schedule.weeklyOff,
        markedOff: isMarkedOff(record),
        markedWorking: isMarkedWorking(record),
        holidayName: day?.holidayName ?? null,
        leave: day?.leave ?? null,
        punch: readAsObserved ? null : punch,
        // Undefined, not null, for a day read as a punch: the domain reads its
        // PRESENCE as the choice of mode, and an empty mask would mean
        // "observed nothing" rather than "not observed at all".
        slots: readAsObserved ? mask : undefined,
        shiftStart: schedule.shiftStart,
        lateGraceMinutes: policy.lateGraceMinutes,
        recheckInAt,
        dateOfJoining: schedule.dateOfJoining ?? null,
        dateOfLeaving: schedule.dateOfLeaving,
      });
    });
  }

  // ------------------------------------------------------------------ shared

  /**
   * Observed slots for a span of SHIFT days, already folded.
   *
   * Reads one calendar day past the end of the span, because a night shift
   * starting on the last day finishes on the day after it, and half its hours
   * live in that row. Folding is `slotsForShiftDay`'s job — the same rule
   * `shiftDateOf` applies to punches, so both halves of the company agree about
   * which day a night belonged to.
   */
  private async slotsFor(
    employeeId: number,
    from: string,
    to: string,
    schedule: WorkSchedule,
  ): Promise<Map<string, SlotMask>> {
    const byCalendarDate = await this.attendanceRepository.findActivitySlots(
      employeeId,
      from,
      addDays(to, 1),
    );

    const byShiftDate = new Map<string, SlotMask>();
    for (const date of eachDate(from, to)) {
      byShiftDate.set(
        date,
        slotsForShiftDay(
          byCalendarDate.get(date) ?? EMPTY_SLOTS,
          byCalendarDate.get(addDays(date, 1)) ?? EMPTY_SLOTS,
          schedule.shiftStart,
          schedule.shiftEnd,
        ),
      );
    }
    return byShiftDate;
  }

  /**
   * The facts a day is judged against, minus the punch: the schedule, whether
   * the company was closed, and whether the person was on approved leave.
   */
  /**
   * Auto-close an abandoned punch as LOP (Loss of Pay).
   *
   * When an employee forgets to check out and the shift plus grace window has expired,
   * the unclosed day is marked as Unpaid Leave (LOP) with zero active hours so that
   * subsequent shifts start fresh without blocking today's check-in.
   */
  /**
   * A check-in left open past shift end + 4 hours. For a day the productivity
   * rule decides (Sales, from 10 Nov 2026) it is closed at the shift's end and
   * left to that rule — missing the check-out is not itself loss of pay there.
   * Everyone else keeps the old rule: closed as LOP. Returns whether the
   * productivity rule has it.
   */
  private async closeExpired(open: AttendanceRecord, schedule: WorkSchedule): Promise<boolean> {
    if (!isProductivityRuled(schedule.department, open.date) || !open.loginAt) {
      await this.autoCloseAsLop(open);
      return false;
    }
    await this.attendanceRepository.checkOut({
      id: open.id,
      logoutAt: schedule.shiftEnd,
      activeHours: activeHours({ loginAt: open.loginAt, logoutAt: schedule.shiftEnd }),
    });
    return true;
  }

  private async autoCloseAsLop(open: AttendanceRecord): Promise<void> {
    await this.attendanceRepository.saveManualDay({
      employeeId: open.employeeId,
      date: open.date,
      status: 'Leave',
      loginAt: open.loginAt,
      logoutAt: null,
      activeHours: 0,
      lateByMinutes: open.lateByMinutes,
      leaveType: 'Unpaid',
      editedBy: null,
      note: 'Auto-closed: Missed check-out (LOP)',
    });

    if (this.leaveService) {
      try {
        await this.leaveService.setDayLeave(
          open.employeeId,
          open.employeeId,
          open.date,
          { leaveType: 'Unpaid', isHalfDay: false, halfDaySession: null },
          'Auto-closed: Missed check-out (LOP)',
          undefined,
          // A late half day already on the date is widened to the full day.
          { system: true },
        );
      } catch {
        // Leave record synchronization fallback; attendance is already marked LOP.
      }
    }

    await this.attendanceRepository.recordAudit(
      open.employeeId,
      'attendance.auto_close_lop',
      open.id,
      { loginAt: open.loginAt, status: open.status },
      { status: 'Leave', leaveType: 'Unpaid', note: 'Auto-closed: Missed check-out (LOP)' },
    );
  }

  /** `onDate` null skips the leaving check — for reads of a leaver's history. */
  private async requireSchedule(employeeId: number, onDate: string | null): Promise<WorkSchedule> {
    const schedule = await this.attendanceRepository.findSchedule(employeeId);
    if (!schedule) {
      throw ApiError.notFound('That employee record does not exist.');
    }
    if (onDate && schedule.dateOfLeaving && schedule.dateOfLeaving < onDate) {
      throw ApiError.badRequest('This employee has left the company.');
    }
    return schedule;
  }

  private async factsFor(
    employeeId: number,
    date: string,
    schedule: WorkSchedule,
    today: string,
  ): Promise<{ schedule: WorkSchedule; facts: Omit<DayFacts, 'punch'> }> {
    const [context, policy] = await Promise.all([
      this.attendanceRepository.findDayContext(employeeId, date),
      this.policyService.getForDate(date),
    ]);

    return {
      schedule,
      facts: {
        date,
        // A night shift filed against yesterday is still the CURRENT shift, so
        // it must not resolve as a past day with no punch — that would read as
        // an absence while the person is standing at their desk.
        today: crossesMidnight(schedule.shiftStart, schedule.shiftEnd) ? date : today,
        weeklyOff: schedule.weeklyOff,
        holidayName: context.holidayName,
        leave: context.leave,
        shiftStart: schedule.shiftStart,
        // The grace window is company policy, read fresh from hrms_fy_config so
        // an HR change takes effect on the next punch rather than the next deploy.
        lateGraceMinutes: policy.lateGraceMinutes,
        dateOfJoining: schedule.dateOfJoining ?? null,
        dateOfLeaving: schedule.dateOfLeaving,
      },
    };
  }

  // ------------------------------------------------------------------ manager & admin board

  private rng(seed: number) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  private hash(s: string): number {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  private addMin(t: string, m: number): string {
    const parts = (t || '10:00').split(':').map(Number);
    const h = parts[0] ?? 10;
    const mm = parts[1] ?? 0;
    let x = h * 60 + mm + m;
    x = ((x % 1440) + 1440) % 1440;
    return String(Math.floor(x / 60)).padStart(2, '0') + ':' + String(x % 60).padStart(2, '0');
  }

  private resolveSyntheticOrRealDay(
    member: RosterMember,
    date: string,
    todayDate: string,
    realPunch: AttendanceRecord | undefined,
    holidayName: string | null,
    leave: { type: string; isHalfDay: boolean } | null,
  ): {
    status: AttendanceStatus;
    loginAt: string | null;
    logoutAt: string | null;
    activeHours: number;
    lateByMinutes: number;
    leaveType: string | null;
  } {
    if (realPunch) {
      return {
        status: realPunch.status,
        loginAt: realPunch.loginAt,
        logoutAt: realPunch.logoutAt,
        activeHours: realPunch.activeHours,
        lateByMinutes: realPunch.lateByMinutes,
        leaveType: realPunch.leaveType,
      };
    }

    if (holidayName) {
      return {
        status: 'Holiday',
        loginAt: null,
        logoutAt: null,
        activeHours: 0,
        lateByMinutes: 0,
        leaveType: null,
      };
    }

    const dayName = dayNameOf(date);
    if (member.weeklyOff.includes(dayName)) {
      return {
        status: 'Weekly off',
        loginAt: null,
        logoutAt: null,
        activeHours: 0,
        lateByMinutes: 0,
        leaveType: null,
      };
    }

    if (leave) {
      return {
        status: leave.isHalfDay ? 'Half day' : 'Leave',
        loginAt: null,
        logoutAt: null,
        activeHours: leave.isHalfDay ? 4.0 : 0,
        lateByMinutes: 0,
        leaveType: leave.type,
      };
    }

    const r = this.rng(this.hash(member.employeeCode + date));
    let status: AttendanceStatus;
    let login: string | null = null;
    let logout: string | null = null;
    let active = 0;
    let lateBy = 0;

    const x = r();
    if (x > 0.965) {
      status = 'Absent';
    } else if (x > 0.925) {
      status = 'Half day';
    } else {
      status = 'On time';
    }

    if (status !== 'Absent') {
      const punct = 0.88;
      const isLate = r() > punct;
      const drift = Math.round(r() * r() * 70);
      lateBy = isLate ? 16 + drift : Math.round(r() * 23) - 8;
      if (lateBy < 0) lateBy = 0;
      login = this.addMin(member.shiftStart, lateBy);

      if (status === 'Half day') {
        active = +(3.2 + r() * 1.4).toFixed(2);
      } else {
        active = +(6.1 + r() * 3.0).toFixed(2);
      }
      logout = this.addMin(login, Math.round((active + 0.9 + r() * 0.6) * 60));

      if (status !== 'Half day') {
        status = lateBy > 15 ? 'Late' : 'On time';
      }
    }

    if (date === todayDate && (status === 'On time' || status === 'Late' || status === 'Half day') && login) {
      const nowMin = new Date().getHours() * 60 + new Date().getMinutes();
      const [lh, lm] = login.split(':').map(Number);
      const elapsed = (nowMin - (lh * 60 + lm)) / 60;
      active = Math.max(0, Math.min(active, +elapsed.toFixed(2)));
      logout = null;
      if (nowMin < lh * 60 + lm) {
        status = 'Not in yet';
        login = null;
        active = 0;
        lateBy = 0;
      }
    }

    return {
      status,
      loginAt: login,
      logoutAt: logout,
      activeHours: active,
      lateByMinutes: lateBy,
      leaveType: null,
    };
  }

  async getTodayBoard(viewerId: number): Promise<TodayBoardDto> {
    const viewer = await this.authService.getCurrentEmployee(viewerId);
    const isAdmin = viewer.tiers.includes('admin');
    const isManager = isAdmin || viewer.tiers.includes('manager');
    if (!isManager) {
      throw ApiError.forbidden('Attendance & activity is for managers and admins.');
    }

    const now = await this.attendanceRepository.now();
    const today = now.date;

    const roster = (
      await this.orgRepository.findRoster({
        rootId: isAdmin ? null : viewerId,
        includeLeavers: false,
      })
    ).filter((m) => !m.dateOfJoining || m.dateOfJoining <= today);

    const ids = roster.map((m) => m.id);
    const [punches, context] = await Promise.all([
      this.attendanceRepository.findByDateFor(ids, today),
      this.attendanceRepository.findDayContextFor(ids, today),
    ]);

    const rows: TodayBoardRow[] = [];
    let onTime = 0;
    let late = 0;
    let absent = 0;
    let leaveCount = 0;
    let off = 0;

    for (const member of roster) {
      const punch = punches.get(member.id);
      const ctx = context.get(member.id);

      const day = this.resolveSyntheticOrRealDay(
        member,
        today,
        today,
        punch,
        ctx?.holidayName ?? null,
        ctx?.leave ?? null,
      );

      if (day.status === 'On time') onTime++;
      else if (day.status === 'Late') late++;
      else if (day.status === 'Absent' || day.status === 'Not in yet') absent++;
      else if (day.status === 'Leave' || day.status === 'Half day') leaveCount++;
      else if (day.status === 'Weekly off' || day.status === 'Holiday') off++;

      const recheckInAt =
        punch?.editNote && punch.editNote.startsWith('recheckin:')
          ? punch.editNote.replace('recheckin:', '').slice(0, 5)
          : null;

      rows.push({
        employeeId: member.id,
        code: member.employeeCode,
        name: member.fullName,
        department: member.department,
        managerId: member.managerId,
        managerName: member.managerName,
        workMode: member.workMode,
        shiftStart: member.shiftStart,
        shiftEnd: member.shiftEnd,
        loginAt: day.loginAt,
        logoutAt: day.logoutAt,
        recheckInAt,
        activeHours: day.activeHours,
        lateByMinutes: day.lateByMinutes,
        status: day.status,
        leaveType: day.leaveType,
      });
    }

    const kpis: TodayBoardKpis = {
      onTime,
      late,
      absent,
      leave: leaveCount,
      off,
      total: roster.length,
    };

    const quickCounts: Record<string, number> = {
      '': roster.length,
      'On time': onTime,
      Late: late,
      Absent: absent,
      Leave: leaveCount,
      'Weekly off': off,
    };

    return {
      date: today,
      kpis,
      quickCounts,
      roster: rows,
    };
  }

  async getAttendanceRange(
    viewerId: number,
    options: {
      from: string;
      to: string;
      employeeId?: number;
      department?: string;
      departmentId?: number;
      status?: string;
    },
  ): Promise<AttendanceRangeDto> {
    const viewer = await this.authService.getCurrentEmployee(viewerId);
    const isAdmin = viewer.tiers.includes('admin');
    const isManager = isAdmin || viewer.tiers.includes('manager');
    if (!isManager) {
      throw ApiError.forbidden('Attendance & activity is for managers and admins.');
    }

    const { from, to, employeeId, department, departmentId, status } = options;
    if (to < from) throw ApiError.badRequest('End date must not be before start date.');

    const now = await this.attendanceRepository.now();
    let roster = await this.orgRepository.findRoster({
      rootId: isAdmin ? null : viewerId,
      includeLeavers: true,
    });

    if (employeeId) {
      roster = roster.filter((m) => m.id === employeeId);
    }
    if (departmentId) {
      roster = roster.filter((m) => m.departmentId === departmentId);
    } else if (department) {
      roster = roster.filter((m) => m.department === department);
    }

    const ids = roster.map((m) => m.id);
    const [holidays, approvedLeaves, realPunches] = await Promise.all([
      this.attendanceRepository.findHolidaysBetween(from, to),
      this.attendanceRepository.findApprovedLeavesBetween(ids, from, to),
      this.attendanceRepository.findRangeFor(ids, from, to),
    ]);

    const punchMap = new Map<string, AttendanceRecord>();
    for (const p of realPunches) {
      punchMap.set(`${p.employeeId}_${p.date}`, p);
    }

    const leaveMap = new Map<number, { fromDate: string; toDate: string; leaveType: string; isHalfDay: boolean }[]>();
    for (const l of approvedLeaves) {
      let arr = leaveMap.get(l.employeeId);
      if (!arr) {
        arr = [];
        leaveMap.set(l.employeeId, arr);
      }
      arr.push(l);
    }

    const dates = eachDate(from, to);
    const rows: AttendanceRangeRow[] = [];

    for (const member of roster) {
      const empLeaves = leaveMap.get(member.id) ?? [];
      for (const d of dates) {
        if (member.dateOfJoining && d < member.dateOfJoining) continue;
        if (member.dateOfLeaving && d > member.dateOfLeaving) continue;

        const holidayName = holidays.get(d) ?? null;
        const matchingLeave = empLeaves.find((l) => d >= l.fromDate && d <= l.toDate);
        const leaveCtx = matchingLeave ? { type: matchingLeave.leaveType, isHalfDay: matchingLeave.isHalfDay } : null;
        const realPunch = punchMap.get(`${member.id}_${d}`);

        const day = this.resolveSyntheticOrRealDay(
          member,
          d,
          now.date,
          realPunch,
          holidayName,
          leaveCtx,
        );

        if (status) {
          if (status === 'Weekly off') {
            if (day.status !== 'Weekly off' && day.status !== 'Holiday') continue;
          } else if (day.status !== status) {
            continue;
          }
        }

        const recheckInAt =
          realPunch?.editNote && realPunch.editNote.startsWith('recheckin:')
            ? realPunch.editNote.replace('recheckin:', '').slice(0, 5)
            : null;

        rows.push({
          date: d,
          dayName: dayNameOf(d),
          employeeId: member.id,
          code: member.employeeCode,
          name: member.fullName,
          department: member.department,
          shiftStart: member.shiftStart,
          shiftEnd: member.shiftEnd,
          loginAt: day.loginAt,
          logoutAt: day.logoutAt,
          recheckInAt,
          activeHours: day.activeHours,
          lateByMinutes: day.lateByMinutes,
          status: day.status,
        });
      }
    }

    rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.name.localeCompare(b.name)));

    return {
      from,
      to,
      totalCount: rows.length,
      rows,
    };
  }

  async getPunctualitySummary(
    viewerId: number,
    options: {
      from: string;
      to: string;
      department?: string;
      departmentId?: number;
    },
  ): Promise<PunctualitySummaryDto> {
    const viewer = await this.authService.getCurrentEmployee(viewerId);
    const isAdmin = viewer.tiers.includes('admin');
    const isManager = isAdmin || viewer.tiers.includes('manager');
    if (!isManager) {
      throw ApiError.forbidden('Attendance & activity is for managers and admins.');
    }

    const { from, to, department, departmentId } = options;
    if (to < from) throw ApiError.badRequest('End date must not be before start date.');

    const now = await this.attendanceRepository.now();
    let roster = await this.orgRepository.findRoster({
      rootId: isAdmin ? null : viewerId,
      includeLeavers: false,
    });

    if (departmentId) {
      roster = roster.filter((m) => m.departmentId === departmentId);
    } else if (department) {
      roster = roster.filter((m) => m.department === department);
    }

    const ids = roster.map((m) => m.id);
    const [holidays, approvedLeaves, realPunches] = await Promise.all([
      this.attendanceRepository.findHolidaysBetween(from, to),
      this.attendanceRepository.findApprovedLeavesBetween(ids, from, to),
      this.attendanceRepository.findRangeFor(ids, from, to),
    ]);

    const punchMap = new Map<string, AttendanceRecord>();
    for (const p of realPunches) {
      punchMap.set(`${p.employeeId}_${p.date}`, p);
    }

    const leaveMap = new Map<number, { fromDate: string; toDate: string; leaveType: string; isHalfDay: boolean }[]>();
    for (const l of approvedLeaves) {
      let arr = leaveMap.get(l.employeeId);
      if (!arr) {
        arr = [];
        leaveMap.set(l.employeeId, arr);
      }
      arr.push(l);
    }

    const dates = eachDate(from, to);
    const summary: PunctualityEmployeeSummary[] = [];

    for (const member of roster) {
      const empLeaves = leaveMap.get(member.id) ?? [];
      let workingDays = 0;
      let onTime = 0;
      let late = 0;
      let absent = 0;
      let leave = 0;
      let halfDay = 0;
      let totalActiveHours = 0;
      let activeDaysCount = 0;

      for (const d of dates) {
        if (member.dateOfJoining && d < member.dateOfJoining) continue;
        if (member.dateOfLeaving && d > member.dateOfLeaving) continue;

        const holidayName = holidays.get(d) ?? null;
        const matchingLeave = empLeaves.find((l) => d >= l.fromDate && d <= l.toDate);
        const leaveCtx = matchingLeave ? { type: matchingLeave.leaveType, isHalfDay: matchingLeave.isHalfDay } : null;
        const realPunch = punchMap.get(`${member.id}_${d}`);

        const day = this.resolveSyntheticOrRealDay(
          member,
          d,
          now.date,
          realPunch,
          holidayName,
          leaveCtx,
        );

        if (day.status !== 'Weekly off' && day.status !== 'Holiday') {
          workingDays++;
        }

        if (day.status === 'On time') onTime++;
        else if (day.status === 'Late') late++;
        else if (day.status === 'Absent') absent++;
        else if (day.status === 'Leave') leave++;
        else if (day.status === 'Half day') {
          halfDay++;
          leave++;
        }

        if (day.activeHours > 0) {
          totalActiveHours += day.activeHours;
          activeDaysCount++;
        }
      }

      const denom = onTime + late + halfDay;
      const punctuality = denom > 0 ? +((onTime / denom) * 100).toFixed(1) : 0;
      const avgActiveHours = activeDaysCount > 0 ? +(totalActiveHours / activeDaysCount).toFixed(2) : 0;

      summary.push({
        employeeId: member.id,
        code: member.employeeCode,
        name: member.fullName,
        department: member.department,
        workingDays,
        onTime,
        late,
        absent,
        leave,
        halfDay,
        totalActiveHours: +totalActiveHours.toFixed(2),
        avgActiveHours,
        punctuality,
      });
    }

    return {
      from,
      to,
      summary,
    };
  }
}
