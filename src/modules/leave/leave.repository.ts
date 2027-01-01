import { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { HalfDaySession, LeaveStatus, LeaveType } from './leave.domain';
import {
  ILeaveRepository,
  StoredLeaveRequest,
} from './leave.repository.interface';
import {
  ApplyLeaveDto,
  HolidayRecord,
  LeaveContext,
  LeaveYearConfig,
  OnLeaveEmployee,
  OptionalHolidayRecord,
} from './leave.model';
import { recordAudit } from '../../shared/audit';

interface LeaveYearRow extends RowDataPacket {
  leave_year: number;
  start_date: string;
  end_date: string;
  leave_per_month: string;
  annual_entitlement: string;
  carry_cap: string;
}

interface HolidayRow extends RowDataPacket {
  holiday_date: string;
  name: string;
}

interface ContextRow extends RowDataPacket {
  id: number;
  opening_leave: string;
  date_of_joining: string;
  date_of_leaving: string | null;
  weekly_off: string | null;
}

interface RequestRow extends RowDataPacket {
  id: number;
  employee_id: number;
  ref: string;
  leave_type: LeaveType;
  from_date: string;
  to_date: string;
  days: string;
  unpaid_days: string;
  is_half_day: number;
  half_day_session: HalfDaySession | null;
  status: LeaveStatus;
  reason: string;
  applied_on: string;
  decision_note?: string | null;
  decided_by_name: string | null;
  employee_name?: string | null;
  employee_code?: string | null;
  designation?: string | null;
  department?: string | null;
  manager_id?: number | null;
  direct_manager_name?: string | null;
  grand_manager_id?: number | null;
  grand_manager_name?: string | null;
  optional_holiday_id?: number | null;
  holiday_name?: string | null;
}

interface SumRow extends RowDataPacket {
  total: string | null;
}

const REQUEST_COLUMNS = `l.id, l.employee_id, l.ref, l.leave_type, l.from_date, l.to_date,
  l.days, l.unpaid_days, l.is_half_day, l.half_day_session,
  l.status, l.reason, l.applied_on, l.decision_note, d.full_name AS decided_by_name,
  e.full_name AS employee_name, e.employee_code, e.designation,
  COALESCE(dep.name, e.department) AS department, e.manager_id,
  m.full_name AS direct_manager_name, m.manager_id AS grand_manager_id, gm.full_name AS grand_manager_name,
  l.optional_holiday_id,
  (SELECT oh.name FROM hrms_optional_holidays oh WHERE oh.id = l.optional_holiday_id) AS holiday_name`;

const mapRequest = (row: RequestRow): StoredLeaveRequest => ({
  id: row.id,
  employeeId: row.employee_id,
  employeeName: row.employee_name ?? undefined,
  employeeCode: row.employee_code ?? undefined,
  designation: row.designation ?? null,
  department: row.department ?? null,
  managerId: row.manager_id != null && Number(row.manager_id) > 0 ? Number(row.manager_id) : null,
  directManagerName: row.direct_manager_name ?? null,
  grandManagerId: row.grand_manager_id != null && Number(row.grand_manager_id) > 0 ? Number(row.grand_manager_id) : null,
  grandManagerName: row.grand_manager_name ?? null,
  decisionNote: row.decision_note ?? null,
  ref: row.ref,
  leaveType: row.leave_type,
  fromDate: row.from_date,
  toDate: row.to_date,
  days: Number(row.days),
  unpaidDays: Number(row.unpaid_days),
  isHalfDay: row.is_half_day === 1,
  halfDaySession: row.half_day_session,
  status: row.status,
  reason: row.reason,
  appliedOn: row.applied_on,
  decidedBy: row.decided_by_name,
  optionalHolidayId: row.optional_holiday_id != null ? Number(row.optional_holiday_id) : null,
  holidayName: row.holiday_name ?? null,
});

export class LeaveRepository implements ILeaveRepository {
  constructor(private readonly pool: Pool) {}

  async findLeaveYearForDate(date: string): Promise<LeaveYearConfig | null> {
    const [rows] = await this.pool.execute<LeaveYearRow[]>(
      `SELECT leave_year, start_date, end_date, leave_per_month, annual_entitlement, carry_cap
         FROM hrms_leave_years
        WHERE ? BETWEEN start_date AND end_date`,
      [date],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      leaveYear: row.leave_year,
      startDate: row.start_date,
      endDate: row.end_date,
      leavePerMonth: Number(row.leave_per_month),
      annualEntitlement: Number(row.annual_entitlement),
      carryCap: Number(row.carry_cap),
    };
  }

  /**
   * Queried by date range rather than by financial-year key, because the leave
   * year (Jan–Dec) does not line up with the financial year. Normally returns
   * nothing: Bambinos declares no festival holidays, so the 24 days cover them.
   */
  async findHolidays(from: string, to: string): Promise<HolidayRecord[]> {
    const [rows] = await this.pool.execute<HolidayRow[]>(
      `SELECT holiday_date, name FROM hrms_holidays
        WHERE holiday_date BETWEEN ? AND ? ORDER BY holiday_date`,
      [from, to],
    );
    return rows.map((r) => ({ date: r.holiday_date, name: r.name }));
  }

  async findOptionalHolidays(leaveYear: number): Promise<OptionalHolidayRecord[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id, leave_year, name, holiday_date
         FROM hrms_optional_holidays
        WHERE leave_year = ? AND is_active = 1
        ORDER BY sort_order, holiday_date, id`,
      [leaveYear],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      leaveYear: Number(r.leave_year),
      name: String(r.name),
      date: r.holiday_date ? String(r.holiday_date).slice(0, 10) : null,
    }));
  }

  async findMarkedWorkingDates(employeeId: number, from: string, to: string): Promise<Set<string>> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT DATE_FORMAT(att_date, '%Y-%m-%d') AS d
         FROM hrms_attendance
        WHERE employee_id = ? AND att_date BETWEEN ? AND ?
          AND source = 'manual' AND status <> 'Weekly off'`,
      [employeeId, from, to],
    );
    return new Set(rows.map((r) => String(r.d)));
  }

  async findLeaveContext(employeeId: number): Promise<LeaveContext | null> {
    const [rows] = await this.pool.execute<ContextRow[]>(
      `SELECT id, opening_leave, date_of_joining, date_of_leaving, weekly_off
         FROM hrms_employees WHERE id = ?`,
      [employeeId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      employeeId: row.id,
      openingLeave: Number(row.opening_leave),
      dateOfJoining: row.date_of_joining,
      dateOfLeaving: row.date_of_leaving,
      // MariaDB returns a SET column as a comma-separated string.
      weeklyOff: row.weekly_off ? row.weekly_off.split(',').filter(Boolean) : [],
    };
  }

  async findLeaveContexts(employeeIds: number[]): Promise<Map<number, LeaveContext>> {
    const out = new Map<number, LeaveContext>();
    if (employeeIds.length === 0) return out;
    const [rows] = await this.pool.query<ContextRow[]>(
      `SELECT id, opening_leave, date_of_joining, date_of_leaving, weekly_off
         FROM hrms_employees WHERE id IN (${employeeIds.map(() => '?').join(',')})`,
      employeeIds,
    );
    for (const row of rows) {
      out.set(row.id, {
        employeeId: row.id,
        openingLeave: Number(row.opening_leave),
        dateOfJoining: row.date_of_joining,
        dateOfLeaving: row.date_of_leaving,
        weeklyOff: row.weekly_off ? row.weekly_off.split(',').filter(Boolean) : [],
      });
    }
    return out;
  }

  async sumAdjustmentsFor(employeeIds: number[], leaveYear: number): Promise<Map<number, number>> {
    const out = new Map<number, number>();
    if (employeeIds.length === 0) return out;
    const [rows] = await this.pool.query<(SumRow & { employee_id: number })[]>(
      `SELECT employee_id, SUM(days) AS total
         FROM hrms_leave_adjustments
        WHERE fy = ? AND employee_id IN (${employeeIds.map(() => '?').join(',')})
        GROUP BY employee_id`,
      [String(leaveYear), ...employeeIds],
    );
    for (const row of rows) out.set(row.employee_id, Number(row.total ?? 0));
    return out;
  }

  async findRequestsInYear(
    employeeId: number,
    yearStart: string,
    yearEnd: string,
  ): Promise<StoredLeaveRequest[]> {
    const [rows] = await this.pool.execute<RequestRow[]>(
      `SELECT ${REQUEST_COLUMNS}
         FROM hrms_leave_requests l
         LEFT JOIN hrms_employees e ON e.id = l.employee_id
         LEFT JOIN departments dep ON dep.id = e.department_id
         LEFT JOIN hrms_employees d ON d.id = l.decided_by
         LEFT JOIN hrms_employees m ON m.id = e.manager_id
         LEFT JOIN hrms_employees gm ON gm.id = m.manager_id
        WHERE l.employee_id = ? AND l.from_date <= ? AND l.to_date >= ?
        ORDER BY l.from_date DESC, l.id DESC`,
      [employeeId, yearEnd, yearStart],
    );
    return rows.map(mapRequest);
  }

  async sumAdjustments(employeeId: number, leaveYear: number): Promise<number> {
    const [rows] = await this.pool.execute<SumRow[]>(
      `SELECT SUM(days) AS total FROM hrms_leave_adjustments WHERE employee_id = ? AND fy = ?`,
      [employeeId, String(leaveYear)],
    );
    return Number(rows[0]?.total ?? 0);
  }

  async findOverlapping(
    employeeId: number,
    fromDate: string,
    toDate: string,
  ): Promise<StoredLeaveRequest | null> {
    const [rows] = await this.pool.execute<RequestRow[]>(
      `SELECT ${REQUEST_COLUMNS}
         FROM hrms_leave_requests l
         LEFT JOIN hrms_employees e ON e.id = l.employee_id
         LEFT JOIN departments dep ON dep.id = e.department_id
         LEFT JOIN hrms_employees d ON d.id = l.decided_by
         LEFT JOIN hrms_employees m ON m.id = e.manager_id
         LEFT JOIN hrms_employees gm ON gm.id = m.manager_id
        WHERE l.employee_id = ?
          AND l.status IN ('Pending','Approved')
          AND l.from_date <= ? AND l.to_date >= ?
        LIMIT 1`,
      [employeeId, toDate, fromDate],
    );
    return rows[0] ? mapRequest(rows[0]) : null;
  }

  async findOverlappingExcluding(
    employeeId: number,
    fromDate: string,
    toDate: string,
    excludeRequestId: number,
  ): Promise<StoredLeaveRequest | null> {
    const [rows] = await this.pool.execute<RequestRow[]>(
      `SELECT ${REQUEST_COLUMNS}
         FROM hrms_leave_requests l
         LEFT JOIN hrms_employees e ON e.id = l.employee_id
         LEFT JOIN departments dep ON dep.id = e.department_id
         LEFT JOIN hrms_employees d ON d.id = l.decided_by
         LEFT JOIN hrms_employees m ON m.id = e.manager_id
         LEFT JOIN hrms_employees gm ON gm.id = m.manager_id
        WHERE l.employee_id = ?
          AND l.status IN ('Pending','Approved')
          AND l.id != ?
          AND l.from_date <= ? AND l.to_date >= ?
        LIMIT 1`,
      [employeeId, excludeRequestId, toDate, fromDate],
    );
    return rows[0] ? mapRequest(rows[0]) : null;
  }

  async clearAttendanceForLeaveDates(
    employeeId: number,
    fromDate: string,
    toDate: string,
    leaveType: LeaveType,
    isHalfDay: boolean,
    adminId: number,
    ref: string,
  ): Promise<number> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT * FROM hrms_attendance
        WHERE employee_id = ?
          AND att_date BETWEEN ? AND ?`,
      [employeeId, fromDate, toDate],
    );

    if (!rows || rows.length === 0) return 0;

    let hasDeletedAt = false;
    try {
      const [cols] = await this.pool.query<RowDataPacket[]>(
        `SHOW COLUMNS FROM hrms_attendance LIKE 'deleted_at'`,
      );
      hasDeletedAt = cols && cols.length > 0;
    } catch {
      hasDeletedAt = false;
    }

    let clearedCount = 0;
    for (const row of rows) {
      if (!isHalfDay) {
        const prevPunch = row.login_at
          ? ` (previously punched ${String(row.login_at).slice(0, 5)}${row.logout_at ? ' - ' + String(row.logout_at).slice(0, 5) : ''})`
          : '';
        const note = `Cleared for approved leave ${ref}${prevPunch}`;

        if (hasDeletedAt) {
          await this.pool.query(
            `UPDATE hrms_attendance
                SET status = 'Leave',
                    leave_type = ?,
                    login_at = NULL,
                    logout_at = NULL,
                    active_hours = 0.00,
                    late_by_minutes = 0,
                    source = 'manual',
                    edited_by = ?,
                    edit_note = ?,
                    deleted_at = NOW()
              WHERE id = ?`,
            [leaveType, adminId, note, row.id],
          );
        } else {
          await this.pool.query(
            `UPDATE hrms_attendance
                SET status = 'Leave',
                    leave_type = ?,
                    login_at = NULL,
                    logout_at = NULL,
                    active_hours = 0.00,
                    late_by_minutes = 0,
                    source = 'manual',
                    edited_by = ?,
                    edit_note = ?
              WHERE id = ?`,
            [leaveType, adminId, note, row.id],
          );
        }

        await recordAudit(this.pool, {
          actorEmployeeId: adminId,
          action: 'attendance.soft_deleted_for_leave',
          entityType: 'hrms_attendance',
          entityId: row.id,
          before: row,
          after: {
            status: 'Leave',
            leave_type: leaveType,
            login_at: null,
            logout_at: null,
            active_hours: 0,
            late_by_minutes: 0,
            edit_note: note,
          },
        });
        clearedCount++;
      } else {
        await this.pool.query(
          `UPDATE hrms_attendance
              SET status = 'Half day',
                  leave_type = ?,
                  edited_by = ?,
                  edit_note = CONCAT(COALESCE(edit_note, ''), ' [Half day leave ${ref}]')
            WHERE id = ?`,
          [leaveType, adminId, row.id],
        );
      }
    }

    return clearedCount;
  }

  async updateApprovedLeave(
    requestId: number,
    updates: {
      fromDate: string;
      toDate: string;
      days: number;
      unpaidDays: number;
      isHalfDay: boolean;
      halfDaySession: HalfDaySession | null;
      leaveType: LeaveType;
      adminNote: string;
      adminName: string;
    },
  ): Promise<void> {
    const noteEntry = `[Admin Edit by ${updates.adminName} on ${new Date().toISOString().slice(0, 10)}]: ${updates.adminNote}`;
    await this.pool.execute(
      `UPDATE hrms_leave_requests
          SET from_date = ?,
              to_date = ?,
              days = ?,
              unpaid_days = ?,
              is_half_day = ?,
              half_day_session = ?,
              leave_type = ?,
              decision_note = CASE 
                WHEN decision_note IS NULL OR decision_note = '' THEN ?
                ELSE CONCAT(decision_note, '\n', ?)
              END
        WHERE id = ? AND status = 'Approved'`,
      [
        updates.fromDate,
        updates.toDate,
        updates.days,
        updates.unpaidDays,
        updates.isHalfDay ? 1 : 0,
        updates.isHalfDay ? updates.halfDaySession : null,
        updates.leaveType,
        noteEntry,
        noteEntry,
        requestId,
      ],
    );
  }

  async create(employeeId: number, dto: ApplyLeaveDto, days: number): Promise<StoredLeaveRequest> {
    const [result] = await this.pool.execute<ResultSetHeader>(
      `INSERT INTO hrms_leave_requests
         (ref, employee_id, leave_type, from_date, to_date, days, is_half_day, half_day_session,
          reason, optional_holiday_id, status, applied_on)
       VALUES ('', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', CURDATE())`,
      [
        employeeId,
        dto.leaveType,
        dto.fromDate,
        dto.toDate,
        days,
        dto.isHalfDay ? 1 : 0,
        dto.isHalfDay ? (dto.halfDaySession ?? null) : null,
        dto.reason,
        dto.leaveType === 'Holiday' ? (dto.optionalHolidayId ?? null) : null,
      ],
    );

    // The reference is derived from the row id, so it is unique without a counter.
    await this.pool.execute(
      `UPDATE hrms_leave_requests SET ref = CONCAT('LV-', LPAD(id, 5, '0')) WHERE id = ?`,
      [result.insertId],
    );

    const created = await this.findById(result.insertId);
    if (!created) throw new Error(`Leave request ${result.insertId} not found after insert`);
    return created;
  }

  async findById(requestId: number): Promise<StoredLeaveRequest | null> {
    const [rows] = await this.pool.execute<RequestRow[]>(
      `SELECT ${REQUEST_COLUMNS}
         FROM hrms_leave_requests l
         LEFT JOIN hrms_employees e ON e.id = l.employee_id
         LEFT JOIN departments dep ON dep.id = e.department_id
         LEFT JOIN hrms_employees d ON d.id = l.decided_by
         LEFT JOIN hrms_employees m ON m.id = e.manager_id
         LEFT JOIN hrms_employees gm ON gm.id = m.manager_id
        WHERE l.id = ?`,
      [requestId],
    );
    return rows[0] ? mapRequest(rows[0]) : null;
  }

  async cancel(requestId: number, byName: string): Promise<void> {
    await this.pool.execute(
      `UPDATE hrms_leave_requests
          SET status = 'Cancelled', decision_note = ?, decided_on = CURDATE()
        WHERE id = ? AND status = 'Pending'`,
      [`Cancelled by ${byName}`, requestId],
    );
  }

  async cancelApproved(requestId: number, note: string): Promise<void> {
    await this.pool.execute(
      `UPDATE hrms_leave_requests
          SET status = 'Cancelled',
              decision_note = CASE
                WHEN decision_note IS NULL OR decision_note = '' THEN ?
                ELSE CONCAT(decision_note, '\n', ?)
              END
        WHERE id = ? AND status = 'Approved'`,
      [note, note, requestId],
    );
  }

  async deleteRequest(requestId: number): Promise<void> {
    await this.pool.execute(`DELETE FROM hrms_leave_requests WHERE id = ?`, [requestId]);
  }

  async restoreAttendanceAfterLeaveDeleted(
    employeeId: number,
    fromDate: string,
    toDate: string,
    ref: string,
    adminId: number,
  ): Promise<{ removed: number; detached: number }> {
    // Two kinds of row carry an approved leave into attendance:
    //
    //  1. a manual marker with no punch — written by the attendance calendar
    //     edit, or by clearAttendanceForLeaveDates() when a leave was laid over
    //     a punched day. With the leave gone the marker says nothing true, and
    //     left behind it would turn the person's weekly off into a working day
    //     (isMarkedWorking), so it is removed. The day then derives from
    //     weekly off / holiday / absence as if the leave had never been.
    //
    //  2. a punched row that was labelled with the leave's type: a late half
    //     day, a missed check-out the system auto-closed as unpaid, a day the
    //     productivity rule marked unpaid. Each of those also wrote the request
    //     being deleted, so the label is a copy of it. The punch is real and
    //     stays; only the label comes off. Status is derived on read, so
    //     nothing else needs rewriting. Left behind, the label would make the
    //     reports count a loss of pay the calendar and salary no longer see.
    const [markers] = await this.pool.query<RowDataPacket[]>(
      `SELECT * FROM hrms_attendance
        WHERE employee_id = ?
          AND att_date BETWEEN ? AND ?
          AND source = 'manual'
          AND status IN ('Leave', 'Half day')
          AND login_at IS NULL`,
      [employeeId, fromDate, toDate],
    );

    for (const row of markers) {
      await this.pool.execute(`DELETE FROM hrms_attendance WHERE id = ?`, [row.id]);
      await recordAudit(this.pool, {
        actorEmployeeId: adminId,
        action: 'attendance.removed_for_deleted_leave',
        entityType: 'hrms_attendance',
        entityId: row.id,
        before: row,
        after: { deleted: true, leaveRef: ref },
      });
    }

    const [punched] = await this.pool.query<RowDataPacket[]>(
      `SELECT * FROM hrms_attendance
        WHERE employee_id = ?
          AND att_date BETWEEN ? AND ?
          AND status IN ('Leave', 'Half day')
          AND login_at IS NOT NULL
          AND leave_type IS NOT NULL`,
      [employeeId, fromDate, toDate],
    );

    const marker = `[Leave ${ref} deleted]`;
    for (const row of punched) {
      await this.pool.execute(
        `UPDATE hrms_attendance
            SET leave_type = NULL,
                edited_by = ?,
                edit_note = LEFT(CONCAT(COALESCE(edit_note, ''), ' ', ?), 255)
          WHERE id = ?`,
        [adminId, marker, row.id],
      );
      await recordAudit(this.pool, {
        actorEmployeeId: adminId,
        action: 'attendance.leave_detached',
        entityType: 'hrms_attendance',
        entityId: row.id,
        before: row,
        after: { leave_type: null, leaveRef: ref },
      });
    }

    return { removed: markers.length, detached: punched.length };
  }

  // ---------------------------------------------------------------- approvals

  async findPendingForEmployees(employeeIds?: number[]): Promise<StoredLeaveRequest[]> {
    if (employeeIds && employeeIds.length === 0) return [];
    const hasIds = Array.isArray(employeeIds) && employeeIds.length > 0;
    const placeholders = hasIds ? employeeIds.map(() => '?').join(',') : '';
    const where = hasIds
      ? `WHERE l.status = 'Pending' AND l.employee_id IN (${placeholders})`
      : `WHERE l.status = 'Pending'`;
    const params = hasIds ? employeeIds : [];
    const [rows] = await this.pool.query<RequestRow[]>(
      `SELECT ${REQUEST_COLUMNS}
         FROM hrms_leave_requests l
         LEFT JOIN hrms_employees e ON e.id = l.employee_id
         LEFT JOIN departments dep ON dep.id = e.department_id
         LEFT JOIN hrms_employees d ON d.id = l.decided_by
         LEFT JOIN hrms_employees m ON m.id = e.manager_id
         LEFT JOIN hrms_employees gm ON gm.id = m.manager_id
        ${where}
        ORDER BY l.from_date ASC, l.id ASC`,
      params,
    );
    return rows.map(mapRequest);
  }

  async findRequestsForEmployees(
    employeeIds: number[] | undefined,
    yearStart: string,
    yearEnd: string,
    limit?: number,
  ): Promise<StoredLeaveRequest[]> {
    if (employeeIds && employeeIds.length === 0) return [];
    const hasIds = Array.isArray(employeeIds) && employeeIds.length > 0;
    const placeholders = hasIds ? employeeIds.map(() => '?').join(',') : '';
    const where = hasIds
      ? `WHERE l.employee_id IN (${placeholders}) AND l.from_date <= ? AND l.to_date >= ?`
      : `WHERE l.from_date <= ? AND l.to_date >= ?`;
    const params: (number | string)[] = hasIds
      ? [...employeeIds, yearEnd, yearStart]
      : [yearEnd, yearStart];
    if (limit !== undefined) params.push(limit);
    const [rows] = await this.pool.query<RequestRow[]>(
      `SELECT ${REQUEST_COLUMNS}
         FROM hrms_leave_requests l
         LEFT JOIN hrms_employees e ON e.id = l.employee_id
         LEFT JOIN departments dep ON dep.id = e.department_id
         LEFT JOIN hrms_employees d ON d.id = l.decided_by
         LEFT JOIN hrms_employees m ON m.id = e.manager_id
         LEFT JOIN hrms_employees gm ON gm.id = m.manager_id
        ${where}
        ORDER BY l.from_date DESC, l.id DESC
        ${limit !== undefined ? 'LIMIT ?' : ''}`,
      params,
    );
    return rows.map(mapRequest);
  }

  async updatePendingProgress(requestId: number, note: string): Promise<void> {
    await this.pool.execute(
      `UPDATE hrms_leave_requests
          SET decision_note = ?
        WHERE id = ? AND status = 'Pending'`,
      [note, requestId],
    );
  }

  /**
   * The request keeps the type the employee chose. Any part the balance could
   * not cover is recorded in `unpaid_days` instead of relabelling the whole
   * request as Unpaid, so a partly-covered request still spends the earned days
   * the employee actually had.
   */
  async decide(
    requestId: number,
    decision: 'Approved' | 'Rejected',
    decidedBy: number,
    note: string | null,
    unpaidDays: number,
  ): Promise<void> {
    await this.pool.execute(
      `UPDATE hrms_leave_requests
          SET status = ?, decided_by = ?, decided_on = CURDATE(), decision_note = ?,
              unpaid_days = ?
        WHERE id = ? AND status = 'Pending'`,
      [decision, decidedBy, note, decision === 'Approved' ? unpaidDays : 0, requestId],
    );
  }


  async findOnLeaveToday(today: string): Promise<OnLeaveEmployee[]> {
    interface OnLeaveRow extends RowDataPacket {
      employee_id: number;
      full_name: string;
      employee_code: string;
      department: string | null;
      designation: string | null;
      leave_type: LeaveType;
      from_date: string;
      to_date: string;
      is_half_day: number;
      half_day_session: 'first' | 'second' | null;
    }

    const [rows] = await this.pool.query<OnLeaveRow[]>(
      `SELECT l.employee_id, e.full_name, e.employee_code, COALESCE(dep.name, e.department) AS department, e.designation,
              l.leave_type, l.from_date, l.to_date, l.is_half_day, l.half_day_session
         FROM hrms_leave_requests l
         JOIN hrms_employees e ON e.id = l.employee_id
         LEFT JOIN departments dep ON dep.id = e.department_id
        WHERE l.status = 'Approved'
          AND ? BETWEEN l.from_date AND l.to_date
        ORDER BY e.full_name ASC`,
      [today],
    );

    return rows.map((r) => ({
      employeeId: r.employee_id,
      fullName: r.full_name,
      employeeCode: r.employee_code,
      department: r.department,
      designation: r.designation,
      leaveType: r.leave_type,
      isHalfDay: r.is_half_day === 1,
      halfDaySession: r.half_day_session,
      fromDate: String(r.from_date).slice(0, 10),
      toDate: String(r.to_date).slice(0, 10),
    }));
  }

  async findAllManagers(): Promise<string[]> {
    try {
      const [rows] = await this.pool.query<RowDataPacket[]>(
        `SELECT DISTINCT full_name AS manager_name
           FROM hrms_employees
          WHERE (date_of_leaving IS NULL OR date_of_leaving >= CURDATE())
            AND (
              id IN (SELECT DISTINCT manager_id FROM hrms_employees WHERE manager_id IS NOT NULL)
              OR designation LIKE '%Manager%'
              OR designation LIKE '%Lead%'
              OR designation LIKE '%Head%'
              OR designation LIKE '%Director%'
              OR designation LIKE '%VP%'
              OR designation LIKE '%Chief%'
              OR designation LIKE '%Founder%'
            )
          ORDER BY full_name`,
      );
      return rows
        .map((r) => (r.manager_name ? String(r.manager_name).trim() : ''))
        .filter(Boolean);
    } catch {
      const [rows] = await this.pool.query<RowDataPacket[]>(
        `SELECT DISTINCT m.full_name AS manager_name
           FROM hrms_employees e
           JOIN hrms_employees m ON m.id = e.manager_id
          WHERE m.full_name IS NOT NULL AND TRIM(m.full_name) != ''
          ORDER BY m.full_name`,
      );
      return rows
        .map((r) => (r.manager_name ? String(r.manager_name).trim() : ''))
        .filter(Boolean);
    }
  }

  async recordAudit(
    actorEmployeeId: number,
    action: string,
    entityId: number,
    before: unknown,
    after: unknown,
  ): Promise<void> {
    await recordAudit(this.pool, {
      actorEmployeeId,
      action,
      entityType: 'hrms_leave_requests',
      entityId,
      before,
      after,
    });
  }
}
