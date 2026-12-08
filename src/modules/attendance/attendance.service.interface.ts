import { DayAttendance, WeekBar } from './attendance.domain';
import { DeviceFix } from './geofence.domain';
import {
  AttendanceRangeDto,
  CalendarView,
  EditDayDto,
  PunctualitySummaryDto,
  TodayBoardDto,
  TodayView,
} from './attendance.model';

/** What the browser sends with a break button. */
export interface BreakPunch {
  fix: DeviceFix | null;
  /** The random id the browser keeps for itself. Null when it sent none. */
  deviceId: string | null;
  userAgent: string | null;
}

export interface IAttendanceService {
  /** The Today card for the signed-in person. Writes nothing. */
  getToday(employeeId: number, deviceId?: string | null): Promise<TodayView>;

  /**
   * Starts a break: checked in, inside the shift, time left of the hour, and —
   * when fenced — inside an allowed place. Remembers the device it started on.
   */
  startBreak(employeeId: number, punch: BreakPunch): Promise<TodayView>;

  /** Ends the running break — only from the device, and place, it started on. */
  endBreak(employeeId: number, punch: BreakPunch): Promise<TodayView>;

  /**
   * Records the arrival, stamped with the database clock.
   * Refuses when the day already has a check-in, and — for WFO — when `fix` is
   * missing, too vague, or outside the office geofence.
   */
  checkIn(employeeId: number, fix?: DeviceFix | null): Promise<TodayView>;

  /**
   * Records the departure and settles the day's active hours.
   * Refuses when there is no open check-in to close, and fences WFO as above.
   */
  checkOut(employeeId: number, fix?: DeviceFix | null): Promise<TodayView>;

  /**
   * The last seven days as chart bars. Days never punched are included with
   * their derived status, so the chart shows a week rather than only the days
   * somebody happened to record.
   */
  getWeek(employeeId: number): Promise<WeekBar[]>;

  /**
   * Somebody else's day and week, for a manager or admin who can already open
   * their profile. Read only by construction: there is no path here that
   * records a punch, because attendance is something a person declares for
   * themselves.
   */
  getTodayFor(viewerId: number, subjectId: number): Promise<TodayView>;
  checkInFor(viewerId: number, subjectId: number): Promise<TodayView>;
  checkOutFor(viewerId: number, subjectId: number): Promise<TodayView>;
  getWeekFor(viewerId: number, subjectId: number): Promise<WeekBar[]>;

  /**
   * Every day between two dates with its status resolved — the one place a
   * day's meaning is decided. Days with no punch are included, because a
   * weekly off, a day of leave and an absence are all facts about the week.
   */
  getDays(employeeId: number, from: string, to: string): Promise<DayAttendance[]>;

  /**
   * Any window of days (the month calendar) in the week chart's shape. The
   * subject is the viewer themselves, or someone they may open — checked by
   * the reporting tree exactly as the week is.
   */
  getCalendar(viewerId: number, subjectId: number, from: string, to: string): Promise<CalendarView>;

  /**
   * An admin correcting one past (or today's) day of someone else's: present
   * with times, or one of the leave kinds. Leave is written through the leave
   * module so balance and loss of pay follow. Returns what changed, in words.
   */
  editDay(viewerId: number, subjectId: number, date: string, dto: EditDayDto): Promise<{ message: string }>;

  getTodayBoard(viewerId: number): Promise<TodayBoardDto>;
  getAttendanceRange(
    viewerId: number,
    options: {
      from: string;
      to: string;
      employeeId?: number;
      department?: string;
      departmentId?: number;
      status?: string;
    },
  ): Promise<AttendanceRangeDto>;
  getPunctualitySummary(
    viewerId: number,
    options: {
      from: string;
      to: string;
      department?: string;
      departmentId?: number;
    },
  ): Promise<PunctualitySummaryDto>;
}