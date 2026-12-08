import { Request, RequestHandler } from 'express';
import { BreakPunch, IAttendanceService } from './attendance.service.interface';
import { AuthenticatedRequest } from '../../middlewares/auth.middleware';
import { ApiError } from '../../utils/api-error';
import { asyncHandler } from '../../utils/async-handler';
import { parseDeviceFix } from './geofence.domain';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The subject is always the session. There is no route for punching someone
 * else in — an attendance record only means anything if the person made it.
 */
export class AttendanceController {
  constructor(private readonly attendanceService: IAttendanceService) {}

  getToday: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    res.json({
      success: true,
      data: await this.attendanceService.getToday(employeeId, this.readDevice(req)),
    });
  });

  startBreak: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    res.status(201).json({
      success: true,
      data: await this.attendanceService.startBreak(employeeId, this.breakPunch(req)),
    });
  });

  endBreak: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    res.json({
      success: true,
      data: await this.attendanceService.endBreak(employeeId, this.breakPunch(req)),
    });
  });

  getWeek: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    res.json({ success: true, data: await this.attendanceService.getWeek(employeeId) });
  });

  /** Any window of days, with each day's status resolved. */
  getDays: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const from = this.readDate(req.query.from, 'from');
    const to = this.readDate(req.query.to, 'to');
    res.json({ success: true, data: await this.attendanceService.getDays(employeeId, from, to) });
  });

  /** Somebody else's day. Access is resolved in the service, not here. */
  getTodayForEmployee: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId: viewerId } = req as AuthenticatedRequest;
    const subjectId = this.readId(req.params.employeeId);
    res.json({ success: true, data: await this.attendanceService.getTodayFor(viewerId, subjectId) });
  });

  getWeekForEmployee: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId: viewerId } = req as AuthenticatedRequest;
    const subjectId = this.readId(req.params.employeeId);
    res.json({ success: true, data: await this.attendanceService.getWeekFor(viewerId, subjectId) });
  });

  /** A month (or any window) for the calendar card — your own or someone else's. */
  getCalendar: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId: viewerId } = req as AuthenticatedRequest;
    const subjectId =
      req.params.employeeId === undefined ? viewerId : this.readId(req.params.employeeId);
    const from = this.readDate(req.query.from, 'from');
    const to = this.readDate(req.query.to, 'to');
    res.json({
      success: true,
      data: await this.attendanceService.getCalendar(viewerId, subjectId, from, to),
    });
  });

  /** Admin correction of one day. Every rule lives in the service. */
  editDay: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId: viewerId } = req as AuthenticatedRequest;
    const subjectId = this.readId(req.params.employeeId);
    const date = this.readDate(req.params.date, 'date');
    const body = req.body ?? {};
    res.json({
      success: true,
      data: await this.attendanceService.editDay(viewerId, subjectId, date, {
        status: body.status,
        loginAt: typeof body.loginAt === 'string' ? body.loginAt : null,
        logoutAt: typeof body.logoutAt === 'string' ? body.logoutAt : null,
        halfDaySession:
          body.halfDaySession === 'first' || body.halfDaySession === 'second'
            ? body.halfDaySession
            : null,
        note: typeof body.note === 'string' ? body.note : '',
      }),
    });
  });

  checkInForEmployee: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId: viewerId } = req as AuthenticatedRequest;
    const subjectId = this.readId(req.params.employeeId);
    res.status(201).json({
      success: true,
      data: await this.attendanceService.checkInFor(viewerId, subjectId),
    });
  });

  checkOutForEmployee: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId: viewerId } = req as AuthenticatedRequest;
    const subjectId = this.readId(req.params.employeeId);
    res.json({
      success: true,
      data: await this.attendanceService.checkOutFor(viewerId, subjectId),
    });
  });

  getTodayBoard: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    res.json({ success: true, data: await this.attendanceService.getTodayBoard(employeeId) });
  });

  getRange: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const from = this.readDate(req.query.from, 'from');
    const to = this.readDate(req.query.to, 'to');
    const targetEmpId = req.query.employeeId ? this.readId(req.query.employeeId) : undefined;
    const department = req.query.department ? String(req.query.department) : undefined;
    const departmentId = req.query.departmentId ? this.readId(req.query.departmentId) : undefined;
    const status = req.query.status ? String(req.query.status) : undefined;

    res.json({
      success: true,
      data: await this.attendanceService.getAttendanceRange(employeeId, {
        from,
        to,
        employeeId: targetEmpId,
        department,
        departmentId,
        status,
      }),
    });
  });

  getSummary: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const from = this.readDate(req.query.from, 'from');
    const to = this.readDate(req.query.to, 'to');
    const department = req.query.department ? String(req.query.department) : undefined;
    const departmentId = req.query.departmentId ? this.readId(req.query.departmentId) : undefined;

    res.json({
      success: true,
      data: await this.attendanceService.getPunctualitySummary(employeeId, {
        from,
        to,
        department,
        departmentId,
      }),
    });
  });

  checkIn: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    res.status(201).json({
      success: true,
      data: await this.attendanceService.checkIn(employeeId, parseDeviceFix(req.body)),
    });
  });

  checkOut: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    res.json({
      success: true,
      data: await this.attendanceService.checkOut(employeeId, parseDeviceFix(req.body)),
    });
  });

  /** The browser's own random id, sent as X-Device-Id. Checked in the service. */
  private readDevice(req: Request): string | null {
    const raw = req.get('x-device-id');
    return raw ? raw.slice(0, 64) : null;
  }

  private breakPunch(req: Request): BreakPunch {
    return {
      fix: parseDeviceFix(req.body),
      deviceId: this.readDevice(req),
      userAgent: req.get('user-agent') ?? null,
    };
  }

  private readId(raw: unknown): number {
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) {
      throw ApiError.badRequest('employeeId must be a positive integer');
    }
    return id;
  }

  private readDate(raw: unknown, field: string): string {
    if (typeof raw !== 'string' || !ISO_DATE.test(raw)) {
      throw ApiError.badRequest(`${field} must be a date in YYYY-MM-DD form.`);
    }
    return raw;
  }
}
