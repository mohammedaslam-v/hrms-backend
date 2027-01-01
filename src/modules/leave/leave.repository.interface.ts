import { HalfDaySession, LeaveRequestRecord, LeaveType } from './leave.domain';
import {
  ApplyLeaveDto,
  HolidayRecord,
  LeaveContext,
  LeaveYearConfig,
  OnLeaveEmployee,
  OptionalHolidayRecord,
} from './leave.model';

export interface StoredLeaveRequest extends LeaveRequestRecord {
  employeeId: number;
  employeeName?: string;
  employeeCode?: string;
  designation?: string | null;
  department?: string | null;
  managerId?: number | null;
  directManagerName?: string | null;
  grandManagerId?: number | null;
  grandManagerName?: string | null;
  decisionNote?: string | null;
  isHalfDay: boolean;
  halfDaySession: 'first' | 'second' | null;
  reason: string;
  appliedOn: string;
  decidedBy: string | null;
  /** 'Holiday' requests: which optional holiday, and its name. */
  optionalHolidayId?: number | null;
  holidayName?: string | null;
}

export interface ILeaveRepository {
  /** The leave year (Jan–Dec) containing the given date. */
  findLeaveYearForDate(date: string): Promise<LeaveYearConfig | null>;

  /** Declared closures in the range. Normally empty — see the repository note. */
  findHolidays(from: string, to: string): Promise<HolidayRecord[]>;

  /** The leave year's active optional holidays, in list order. */
  findOptionalHolidays(leaveYear: number): Promise<OptionalHolidayRecord[]>;

  findLeaveContext(employeeId: number): Promise<LeaveContext | null>;

  /** The same, for a whole report's worth of people in one read. */
  findLeaveContexts(employeeIds: number[]): Promise<Map<number, LeaveContext>>;

  /**
   * Dates an admin set by hand to anything but 'Weekly off' (the attendance
   * rule isMarkedWorking). On a usual weekly off such a row makes it a
   * working day, so leave can be recorded on it.
   */
  findMarkedWorkingDates(employeeId: number, from: string, to: string): Promise<Set<string>>;

  /** Requests overlapping the leave year, in date order. */
  findRequestsInYear(
    employeeId: number,
    yearStart: string,
    yearEnd: string,
  ): Promise<StoredLeaveRequest[]>;

  /** Signed sum of encashment / lapse / correction entries for the year. */
  sumAdjustments(employeeId: number, leaveYear: number): Promise<number>;

  /** The same, per person, for many people in one read. Missing = 0. */
  sumAdjustmentsFor(employeeIds: number[], leaveYear: number): Promise<Map<number, number>>;

  /** A pending or approved request touching the same dates blocks a new one. */
  /** Checks for overlap with other pending or approved requests of the employee, excluding the given request. */
  findOverlappingExcluding(
    employeeId: number,
    fromDate: string,
    toDate: string,
    excludeRequestId: number,
  ): Promise<StoredLeaveRequest | null>;

  /** Clears/soft-deletes any marked attendance on past dates covered by approved leave. */
  clearAttendanceForLeaveDates(
    employeeId: number,
    fromDate: string,
    toDate: string,
    leaveType: LeaveType,
    isHalfDay: boolean,
    adminId: number,
    ref: string,
  ): Promise<number>;

  /** Updates an approved leave request with adjusted dates, duration, type, half-day, and admin note. */
  updateApprovedLeave(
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
  ): Promise<void>;

  findOverlapping(
    employeeId: number,
    fromDate: string,
    toDate: string,
  ): Promise<StoredLeaveRequest | null>;

  create(employeeId: number, dto: ApplyLeaveDto, days: number): Promise<StoredLeaveRequest>;

  findById(requestId: number): Promise<StoredLeaveRequest | null>;

  cancel(requestId: number, byName: string): Promise<void>;

  // ---------------------------------------------------------------- approvals


  /** Pending requests belonging to the given employees, oldest first. */
  findPendingForEmployees(employeeIds?: number[]): Promise<StoredLeaveRequest[]>;

  /** Requests overlapping the period, most recent first. No limit = all of them. */
  findRequestsForEmployees(
    employeeIds: number[] | undefined,
    yearStart: string,
    yearEnd: string,
    limit?: number,
  ): Promise<StoredLeaveRequest[]>;

  /**
   * Withdraws an APPROVED request — an admin correcting a day that was not in
   * fact taken. The note is appended to the decision trail, never replacing it.
   */
  cancelApproved(requestId: number, note: string): Promise<void>;

  /**
   * Removes the request row for good. The caller writes the audit snapshot
   * first — once this runs, the row exists nowhere else.
   */
  deleteRequest(requestId: number): Promise<void>;

  /**
   * Undoes what an approved leave wrote to `hrms_attendance` on its dates, so
   * each day derives again from punches, weekly off and holidays alone.
   * Returns how many marker rows were removed and how many punched rows had
   * their leave type detached.
   */
  restoreAttendanceAfterLeaveDeleted(
    employeeId: number,
    fromDate: string,
    toDate: string,
    ref: string,
    adminId: number,
  ): Promise<{ removed: number; detached: number }>;

  /**
   * Records the decision, including how many of the days the balance could not
   * cover. Those become loss of pay; the rest still draw from the balance.
   */
  decide(
    requestId: number,
    decision: 'Approved' | 'Rejected',
    decidedBy: number,
    note: string | null,
    unpaidDays: number,
  ): Promise<void>;

  /** Updates the decision note and preserves pending status for multi-level approval progress. */
  updatePendingProgress(requestId: number, note: string): Promise<void>;

  findOnLeaveToday(today: string): Promise<OnLeaveEmployee[]>;

  /** All reporting managers and department leads in the company. */
  findAllManagers(): Promise<string[]>;

  recordAudit(
    actorEmployeeId: number,
    action: string,
    entityId: number,
    before: unknown,
    after: unknown,
  ): Promise<void>;
}
