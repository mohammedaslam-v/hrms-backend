import { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { AttendanceStatus, eachDate, EMPTY_SLOTS, type SlotMask } from './attendance.domain';
import { LeaveType } from '../leave/leave.domain';
import { IAttendanceRepository } from './attendance.repository.interface';
import {
  AttendanceRecord,
  CheckInInput,
  CheckOutInput,
  DatabaseNow,
  DayContext,
  ManualDayInput,
  WorkSchedule,
} from './attendance.model';
import { recordAudit } from '../../shared/audit';

interface NowRow extends RowDataPacket {
  d: string;
  t: string;
}

interface ScheduleRow extends RowDataPacket {
  shift_start: string;
  shift_end: string;
  weekly_off: string | null;
  date_of_joining: string | null;
  date_of_leaving: string | null;
  /** Selected by findSchedule only. */
  department?: string | null;
  portal_role: string | null;
  work_mode: string | null;
  // DECIMAL(9,6). mysql2 returns DECIMAL as a string so no digit is lost.
  home_lat: string | null;
  home_lng: string | null;
  home_location_enabled: number | null;
  second_lat: string | null;
  second_lng: string | null;
}

/** A DECIMAL column as a number, or null when empty. */
const coordinate = (value: string | null): number | null =>
  value === null || value === '' ? null : Number(value);

interface ActivityRow extends RowDataPacket {
  act_date: string;
  // BIGINT UNSIGNED. mysql2 hands back a string once the value exceeds what a
  // double holds safely, so it is parsed as BigInt rather than trusted as a
  // number — bit 47 alone is 1.4e14, and the arithmetic must stay exact.
  slot_mask: string | number;
}

interface ContextRow extends RowDataPacket {
  holiday_name: string | null;
  leave_type: LeaveType | null;
  is_half_day: number | null;
}

interface HolidayRow extends RowDataPacket {
  holiday_date: string;
  name: string;
}

interface LeaveSpanRow extends RowDataPacket {
  from_date: string;
  to_date: string;
  leave_type: LeaveType;
  is_half_day: number;
}

interface AttendanceRow extends RowDataPacket {
  id: number;
  employee_id: number;
  att_date: string;
  status: AttendanceStatus;
  login_at: string | null;
  logout_at: string | null;
  active_hours: string;
  late_by_minutes: number;
  leave_type: LeaveType | null;
  holiday_name: string | null;
  source: 'app' | 'manual' | 'import';
  edited_by: number | null;
  edit_note: string | null;
}

const COLUMNS = `id, employee_id, att_date, status, login_at, logout_at,
  active_hours, late_by_minutes, leave_type, holiday_name, source, edited_by, edit_note`;

/**
 * A unique-key collision — here, two check-ins racing for the same day. It is
 * an expected outcome rather than a fault, so it is matched precisely and any
 * other database error is rethrown.
 */
const isDuplicateKey = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  (error as { code?: string }).code === 'ER_DUP_ENTRY';

const mapRecord = (row: AttendanceRow): AttendanceRecord => ({
  id: row.id,
  employeeId: row.employee_id,
  date: row.att_date,
  status: row.status,
  // TIME comes back as HH:MM:SS; the whole module works in HH:MM.
  loginAt: row.login_at ? row.login_at.slice(0, 5) : null,
  logoutAt: row.logout_at ? row.logout_at.slice(0, 5) : null,
  // DECIMAL arrives as a string from the driver.
  activeHours: Number(row.active_hours),
  lateByMinutes: row.late_by_minutes,
  leaveType: row.leave_type,
  holidayName: row.holiday_name,
  source: row.source,
  editedBy: row.edited_by,
  editNote: row.edit_note,
});

export class AttendanceRepository implements IAttendanceRepository {
  constructor(private readonly pool: Pool) {}

  async now(): Promise<DatabaseNow> {
    const [rows] = await this.pool.query<NowRow[]>('SELECT CURDATE() AS d, CURTIME() AS t');
    return { date: rows[0].d, time: rows[0].t.slice(0, 5) };
  }

  async findSchedule(employeeId: number): Promise<WorkSchedule | null> {
    const [rows] = await this.pool.execute<ScheduleRow[]>(
      `SELECT e.shift_start, e.shift_end, e.weekly_off, e.date_of_joining, e.date_of_leaving,
              COALESCE(d.name, e.department) AS department,
              COALESCE(a.role, e.designation) AS portal_role, e.work_mode, e.home_lat, e.home_lng, e.home_location_enabled,
              -- Only while an admin has it switched on; off means "not a place".
              IF(e.second_location_enabled = 1, e.second_lat, NULL) AS second_lat,
              IF(e.second_location_enabled = 1, e.second_lng, NULL) AS second_lng
         FROM hrms_employees e
         LEFT JOIN departments d ON d.id = e.department_id
         LEFT JOIN admins a ON a.id = e.admin_id AND a.deleted_at IS NULL
        WHERE e.id = ?`,
      [employeeId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      shiftStart: row.shift_start.slice(0, 5),
      shiftEnd: row.shift_end.slice(0, 5),
      // MariaDB returns a SET column as a comma-separated string.
      weeklyOff: row.weekly_off ? row.weekly_off.split(',').filter(Boolean) : [],
      dateOfJoining: row.date_of_joining,
      dateOfLeaving: row.date_of_leaving,
      department: row.department ?? null,
      portalRole: row.portal_role,
      workMode: row.work_mode,
      homeLat: coordinate(row.home_lat),
      homeLng: coordinate(row.home_lng),
      homeEnabled: row.home_location_enabled === null ? true : Boolean(row.home_location_enabled),
      secondLat: coordinate(row.second_lat),
      secondLng: coordinate(row.second_lng),
    };
  }

  /**
   * Observed half-hour slots, keyed by calendar date.
   *
   * Calendar date, deliberately — folding a night onto the day its shift started
   * is the domain's job, and it needs both days to do it. Dates with no row are
   * simply absent; the caller reads a missing date as "nothing was seen".
   */
  async findActivitySlots(
    employeeId: number,
    from: string,
    to: string,
  ): Promise<Map<string, SlotMask>> {
    const [rows] = await this.pool.execute<ActivityRow[]>(
      `SELECT a.act_date, a.slot_mask
         FROM hrms_activity_day a
         JOIN hrms_employees e ON e.admin_id = a.admin_id
        WHERE e.id = ? AND a.act_date BETWEEN ? AND ?`,
      [employeeId, from, to],
    );

    const byDate = new Map<string, SlotMask>();
    for (const row of rows) {
      byDate.set(row.act_date, row.slot_mask ? BigInt(row.slot_mask) : EMPTY_SLOTS);
    }
    return byDate;
  }

  // ----------------------------------------------------------- roster reads
  //
  // One query per concern for a whole roster, rather than four queries per
  // person. Every one of these returns a map keyed by employee id, and a
  // missing key means "no row", never an error — a roster always contains
  // people who did nothing today.
  //
  // `?` cannot bind a list in mysql2, so the ids are inlined. They come from
  // org.findRoster and are database-generated integers, never user input, and
  // each one is coerced with Number() before it reaches the string.

  private static idList(employeeIds: number[]): string {
    return employeeIds.map((id) => Number(id)).filter(Number.isInteger).join(',');
  }

  async findSchedulesFor(employeeIds: number[]): Promise<Map<number, WorkSchedule>> {
    const byId = new Map<number, WorkSchedule>();
    if (employeeIds.length === 0) return byId;

    const [rows] = await this.pool.query<(ScheduleRow & { id: number })[]>(
      `SELECT e.id, e.shift_start, e.shift_end, e.weekly_off, e.date_of_joining, e.date_of_leaving,
              a.role AS portal_role, e.work_mode, e.home_lat, e.home_lng, e.home_location_enabled,
              -- Only while an admin has it switched on; off means "not a place".
              IF(e.second_location_enabled = 1, e.second_lat, NULL) AS second_lat,
              IF(e.second_location_enabled = 1, e.second_lng, NULL) AS second_lng
         FROM hrms_employees e
         LEFT JOIN admins a ON a.id = e.admin_id AND a.deleted_at IS NULL
        WHERE e.id IN (${AttendanceRepository.idList(employeeIds)})`,
    );

    for (const row of rows) {
      byId.set(row.id, {
        shiftStart: row.shift_start.slice(0, 5),
        shiftEnd: row.shift_end.slice(0, 5),
        weeklyOff: row.weekly_off ? row.weekly_off.split(',').filter(Boolean) : [],
        dateOfJoining: row.date_of_joining,
        dateOfLeaving: row.date_of_leaving,
        portalRole: row.portal_role,
        workMode: row.work_mode,
        homeLat: coordinate(row.home_lat),
        homeLng: coordinate(row.home_lng),
        homeEnabled: row.home_location_enabled === null ? true : Boolean(row.home_location_enabled),
        secondLat: coordinate(row.second_lat),
        secondLng: coordinate(row.second_lng),
      });
    }
    return byId;
  }

  async findByDateFor(
    employeeIds: number[],
    date: string,
  ): Promise<Map<number, AttendanceRecord>> {
    const byId = new Map<number, AttendanceRecord>();
    if (employeeIds.length === 0) return byId;

    const [rows] = await this.pool.query<AttendanceRow[]>(
      `SELECT ${COLUMNS}
         FROM hrms_attendance
        WHERE att_date = ? AND employee_id IN (${AttendanceRepository.idList(employeeIds)})`,
      [date],
    );

    for (const row of rows) byId.set(row.employee_id, mapRecord(row));
    return byId;
  }

  async findActivitySlotsFor(
    employeeIds: number[],
    from: string,
    to: string,
  ): Promise<Map<number, Map<string, SlotMask>>> {
    const byEmployee = new Map<number, Map<string, SlotMask>>();
    if (employeeIds.length === 0) return byEmployee;

    const [rows] = await this.pool.query<(ActivityRow & { employee_id: number })[]>(
      `SELECT e.id AS employee_id, a.act_date, a.slot_mask
         FROM hrms_activity_day a
         JOIN hrms_employees e ON e.admin_id = a.admin_id
        WHERE a.act_date BETWEEN ? AND ?
          AND e.id IN (${AttendanceRepository.idList(employeeIds)})`,
      [from, to],
    );

    for (const row of rows) {
      let days = byEmployee.get(row.employee_id);
      if (!days) {
        days = new Map<string, SlotMask>();
        byEmployee.set(row.employee_id, days);
      }
      days.set(row.act_date, row.slot_mask ? BigInt(row.slot_mask) : EMPTY_SLOTS);
    }
    return byEmployee;
  }

  async findDayContextFor(
    employeeIds: number[],
    date: string,
  ): Promise<Map<number, DayContext>> {
    const byId = new Map<number, DayContext>();
    if (employeeIds.length === 0) return byId;

    // The holiday is company-wide, so it is read once rather than per person.
    const [holidayRows] = await this.pool.execute<HolidayRow[]>(
      `SELECT holiday_date, name FROM hrms_holidays WHERE holiday_date = ? LIMIT 1`,
      [date],
    );
    const holidayName = holidayRows[0]?.name ?? null;

    const [leaveRows] = await this.pool.query<
      (LeaveSpanRow & { employee_id: number })[]
    >(
      `SELECT employee_id, from_date, to_date, leave_type, is_half_day
         FROM hrms_leave_requests
        WHERE status = 'Approved'
          AND ? BETWEEN from_date AND to_date
          AND employee_id IN (${AttendanceRepository.idList(employeeIds)})`,
      [date],
    );

    const leaveByEmployee = new Map<number, { type: LeaveType; isHalfDay: boolean }>();
    for (const row of leaveRows) {
      leaveByEmployee.set(row.employee_id, {
        type: row.leave_type,
        isHalfDay: row.is_half_day === 1,
      });
    }

    for (const id of employeeIds) {
      byId.set(id, { holidayName, leave: leaveByEmployee.get(id) ?? null });
    }
    return byId;
  }

  async findDayContext(employeeId: number, date: string): Promise<DayContext> {
    // Both facts in one round trip. The holiday side is a company-wide lookup
    // and normally finds nothing — Bambinos declares none — while the leave side
    // is the one that matters, because leave must beat absence.
    const [rows] = await this.pool.query<ContextRow[]>(
      `SELECT
         (SELECT h.name FROM hrms_holidays h WHERE h.holiday_date = ? LIMIT 1) AS holiday_name,
         l.leave_type,
         l.is_half_day
       FROM (SELECT 1) one
       LEFT JOIN hrms_leave_requests l
         ON l.employee_id = ?
        AND l.status      = 'Approved'
        AND ? BETWEEN l.from_date AND l.to_date
       LIMIT 1`,
      [date, employeeId, date],
    );

    const row = rows[0];
    return {
      holidayName: row?.holiday_name ?? null,
      leave: row?.leave_type
        ? { type: row.leave_type, isHalfDay: row.is_half_day === 1 }
        : null,
    };
  }

  async findDayContextRange(
    employeeId: number,
    from: string,
    to: string,
  ): Promise<Map<string, DayContext>> {
    const [holidays] = await this.pool.execute<HolidayRow[]>(
      `SELECT holiday_date, name FROM hrms_holidays WHERE holiday_date BETWEEN ? AND ?`,
      [from, to],
    );

    // Requests are stored as spans, so one row can cover several of the days we
    // are asking about — expanded below rather than joined per day.
    const [leave] = await this.pool.execute<LeaveSpanRow[]>(
      `SELECT from_date, to_date, leave_type, is_half_day
         FROM hrms_leave_requests
        WHERE employee_id = ? AND status = 'Approved'
          AND from_date <= ? AND to_date >= ?`,
      [employeeId, to, from],
    );

    const context = new Map<string, DayContext>();
    const at = (date: string): DayContext => {
      const existing = context.get(date);
      if (existing) return existing;
      const fresh: DayContext = { holidayName: null, leave: null };
      context.set(date, fresh);
      return fresh;
    };

    for (const row of holidays) at(row.holiday_date).holidayName = row.name;

    for (const row of leave) {
      // Clamp the span to the window before walking it, so a year-long request
      // cannot make this loop longer than the range asked for.
      const start = row.from_date > from ? row.from_date : from;
      const end = row.to_date < to ? row.to_date : to;
      for (const date of eachDate(start, end)) {
        at(date).leave = { type: row.leave_type, isHalfDay: row.is_half_day === 1 };
      }
    }

    return context;
  }

  async findByDate(employeeId: number, date: string): Promise<AttendanceRecord | null> {
    const [rows] = await this.pool.execute<AttendanceRow[]>(
      `SELECT ${COLUMNS} FROM hrms_attendance WHERE employee_id = ? AND att_date = ?`,
      [employeeId, date],
    );
    return rows[0] ? mapRecord(rows[0]) : null;
  }

  async findOpenPunch(employeeId: number): Promise<AttendanceRecord | null> {
    // A two-day window: long enough to cover a night shift closed the next
    // morning, short enough that a stint nobody closed last week is left alone
    // for HR to correct rather than silently absorbed into tonight.
    const [rows] = await this.pool.execute<AttendanceRow[]>(
      `SELECT ${COLUMNS}
         FROM hrms_attendance
        WHERE employee_id = ?
          AND login_at  IS NOT NULL
          AND logout_at IS NULL
          AND status NOT IN ('Leave', 'Holiday')
          -- No leave_type filter: a late check-in with no balance is 'Half day'
          -- + Unpaid and is still a running punch that must be closable. A day
          -- auto-closed as LOP is status 'Leave', already excluded above.
          AND att_date >= DATE_SUB(CURDATE(), INTERVAL 2 DAY)
        ORDER BY att_date DESC
        LIMIT 1`,
      [employeeId],
    );
    return rows[0] ? mapRecord(rows[0]) : null;
  }

  async findLatestPunch(employeeId: number): Promise<AttendanceRecord | null> {
    const [rows] = await this.pool.execute<AttendanceRow[]>(
      `SELECT ${COLUMNS}
         FROM hrms_attendance
        WHERE employee_id = ?
          AND login_at IS NOT NULL
          AND att_date >= DATE_SUB(CURDATE(), INTERVAL 2 DAY)
        ORDER BY att_date DESC
        LIMIT 1`,
      [employeeId],
    );
    return rows[0] ? mapRecord(rows[0]) : null;
  }

  async findRange(employeeId: number, from: string, to: string): Promise<AttendanceRecord[]> {
    const [rows] = await this.pool.execute<AttendanceRow[]>(
      `SELECT ${COLUMNS}
         FROM hrms_attendance
        WHERE employee_id = ? AND att_date BETWEEN ? AND ?
        ORDER BY att_date ASC`,
      [employeeId, from, to],
    );
    return rows.map(mapRecord);
  }

  async checkIn(input: CheckInInput): Promise<AttendanceRecord | null> {
    // One row per person per day, guaranteed by uq_att_employee_date. Claiming
    // that row happens in two steps, each unambiguous under concurrency.
    //
    // Why not one INSERT … ON DUPLICATE KEY UPDATE: the driver connects with
    // CLIENT_FOUND_ROWS, so `affectedRows` reports rows *matched* rather than
    // changed — it is 1 whether the row was created or left untouched, and
    // `changedRows` is 0 either way. Neither counter can tell us which branch
    // ran, so the statement cannot report whether this call was the check-in.
    // Measured against MariaDB 10.4, not assumed.

    // 1. A row may already exist for the day without a login — written by the
    //    calendar as Weekly off or Leave. Claiming it is an UPDATE whose WHERE
    //    carries the rule, so InnoDB's row lock serialises two racing callers
    //    and only the first one matches.
    const [claimed] = await this.pool.execute<ResultSetHeader>(
      `UPDATE hrms_attendance
          SET login_at = ?, status = ?, late_by_minutes = ?, leave_type = ?, source = 'app'
        WHERE employee_id = ? AND att_date = ? AND login_at IS NULL`,
      [input.loginAt, input.status, input.lateByMinutes, input.leaveType ?? null, input.employeeId, input.date],
    );
    if (claimed.affectedRows === 1) {
      return this.findByDate(input.employeeId, input.date);
    }

    // 2. An employee who already checked out earlier today is checking back in.
    //    Clear logout_at and reset active_hours so the punch session is active again,
    //    and record the re-check-in time in edit_note.
    const recheckTime = input.loginAt.slice(0, 5);
    const [reopened] = await this.pool.execute<ResultSetHeader>(
      `UPDATE hrms_attendance
          SET logout_at = NULL, active_hours = 0.00, source = 'app', edit_note = ?
        WHERE employee_id = ? AND att_date = ? AND login_at IS NOT NULL AND logout_at IS NOT NULL`,
      [`recheckin:${recheckTime}`, input.employeeId, input.date],
    );
    if (reopened.affectedRows === 1) {
      return this.findByDate(input.employeeId, input.date);
    }

    // 2. No row for the day at all. Insert one — and let the unique key decide
    //    the race: whoever loses gets a duplicate-key error, which is the
    //    correct answer of "somebody already checked in".
    try {
      await this.pool.execute<ResultSetHeader>(
        `INSERT INTO hrms_attendance
           (employee_id, att_date, status, login_at, late_by_minutes, leave_type, source)
         VALUES (?, ?, ?, ?, ?, ?, 'app')`,
        [input.employeeId, input.date, input.status, input.loginAt, input.lateByMinutes, input.leaveType ?? null],
      );
    } catch (error) {
      if (isDuplicateKey(error)) return null;
      throw error;
    }

    return this.findByDate(input.employeeId, input.date);
  }

  async checkOut(input: CheckOutInput): Promise<AttendanceRecord | null> {
    // Addressed by row id, because a night shift is closed on the calendar day
    // after the one it is filed against. `logout_at IS NULL` stays in the WHERE
    // so two tabs racing to check out cannot both succeed — no row matched means
    // somebody else closed it first.
    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE hrms_attendance
          SET logout_at = ?, active_hours = ?
        WHERE id = ? AND login_at IS NOT NULL AND logout_at IS NULL`,
      [input.logoutAt, input.activeHours, input.id],
    );

    if (result.affectedRows === 0) return null;

    const [rows] = await this.pool.execute<AttendanceRow[]>(
      `SELECT ${COLUMNS} FROM hrms_attendance WHERE id = ?`,
      [input.id],
    );
    return rows[0] ? mapRecord(rows[0]) : null;
  }

  async saveManualDay(input: ManualDayInput): Promise<AttendanceRecord | null> {
    // One row per person per day (uq_attendance_day), so an upsert is exact.
    // affectedRows is not read — see the CLIENT_FOUND_ROWS note in checkIn().
    await this.pool.execute(
      `INSERT INTO hrms_attendance
         (employee_id, att_date, status, login_at, logout_at, active_hours,
          late_by_minutes, leave_type, source, edited_by, edit_note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?)
       ON DUPLICATE KEY UPDATE
         status = VALUES(status),
         login_at = VALUES(login_at),
         logout_at = VALUES(logout_at),
         active_hours = VALUES(active_hours),
         late_by_minutes = VALUES(late_by_minutes),
         leave_type = VALUES(leave_type),
         source = 'manual',
         edited_by = VALUES(edited_by),
         edit_note = VALUES(edit_note)`,
      [
        input.employeeId,
        input.date,
        input.status,
        input.loginAt,
        input.logoutAt,
        input.activeHours,
        input.lateByMinutes,
        input.leaveType,
        input.editedBy,
        input.note.slice(0, 255),
      ],
    );
    return this.findByDate(input.employeeId, input.date);
  }

  recordAudit(
    actorEmployeeId: number,
    action: string,
    entityId: number | null,
    before: unknown,
    after: unknown,
  ): Promise<void> {
    return recordAudit(this.pool, {
      actorEmployeeId,
      action,
      entityType: 'hrms_attendance',
      entityId,
      before,
      after,
    });
  }
  async findRangeFor(
    employeeIds: number[],
    from: string,
    to: string,
  ): Promise<AttendanceRecord[]> {
    if (employeeIds.length === 0) return [];
    const [rows] = await this.pool.query<AttendanceRow[]>(
      `SELECT ${COLUMNS}
         FROM hrms_attendance
        WHERE employee_id IN (${AttendanceRepository.idList(employeeIds)})
          AND att_date BETWEEN ? AND ?
        ORDER BY att_date DESC, employee_id ASC`,
      [from, to],
    );
    return rows.map(mapRecord);
  }

  async findHolidaysBetween(from: string, to: string): Promise<Map<string, string>> {
    const [rows] = await this.pool.execute<HolidayRow[]>(
      `SELECT holiday_date, name FROM hrms_holidays WHERE holiday_date BETWEEN ? AND ?`,
      [from, to],
    );
    const map = new Map<string, string>();
    for (const row of rows) {
      const d = typeof row.holiday_date === 'string' ? row.holiday_date.slice(0, 10) : new Date(row.holiday_date).toISOString().slice(0, 10);
      map.set(d, row.name);
    }
    return map;
  }

  async findApprovedLeavesBetween(
    employeeIds: number[],
    from: string,
    to: string,
  ): Promise<{ employeeId: number; fromDate: string; toDate: string; leaveType: LeaveType; isHalfDay: boolean }[]> {
    if (employeeIds.length === 0) return [];
    const [rows] = await this.pool.query<(LeaveSpanRow & { employee_id: number })[]>(
      `SELECT employee_id, from_date, to_date, leave_type, is_half_day
         FROM hrms_leave_requests
        WHERE status = 'Approved'
          AND to_date >= ? AND from_date <= ?
          AND employee_id IN (${AttendanceRepository.idList(employeeIds)})`,
      [from, to],
    );
    return rows.map((r) => ({
      employeeId: r.employee_id,
      fromDate: typeof r.from_date === 'string' ? r.from_date.slice(0, 10) : new Date(r.from_date).toISOString().slice(0, 10),
      toDate: typeof r.to_date === 'string' ? r.to_date.slice(0, 10) : new Date(r.to_date).toISOString().slice(0, 10),
      leaveType: r.leave_type,
      isHalfDay: r.is_half_day === 1,
    }));
  }
}
