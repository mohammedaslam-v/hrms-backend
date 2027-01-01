import { RequestHandler } from 'express';
import { HalfDaySession, LeaveType } from './leave.domain';
import { IAuthService } from '../auth/auth.service.interface';
import { ILeaveService } from './leave.service.interface';
import { AuthenticatedRequest } from '../../middlewares/auth.middleware';
import { ApplyLeaveDto } from './leave.model';
import { ApiError } from '../../utils/api-error';
import { asyncHandler } from '../../utils/async-handler';

const LEAVE_TYPES: LeaveType[] = ['Casual', 'Sick', 'Earned', 'Unpaid', 'Holiday'];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export class LeaveController {
  constructor(
    private readonly leaveService: ILeaveService,
    private readonly authService: IAuthService,
  ) {}


  getOnLeaveToday: RequestHandler = asyncHandler(async (_req, res) => {
    res.json({ success: true, data: await this.leaveService.getOnLeaveToday() });
  });

  getMine: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    res.json({ success: true, data: await this.leaveService.getMyLeave(employeeId) });
  });

  preview: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const fromDate = this.readDate(req.query.from, 'from');
    const toDate = this.readDate(req.query.to, 'to');
    const leaveType = this.readType(req.query.type);
    const isHalfDay = req.query.halfDay === 'true';
    const excludeRequestId = req.query.excludeRequestId ? Number(req.query.excludeRequestId) : undefined;

    res.json({
      success: true,
      data: await this.leaveService.preview(employeeId, fromDate, toDate, leaveType, isHalfDay, excludeRequestId),
    });
  });

  apply: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const dto = this.toApplyDto(req.body);
    res.status(201).json({ success: true, data: await this.leaveService.apply(employeeId, dto) });
  });

  cancel: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const requestId = this.readId(req.params.id);

    // The cancellation note records who acted, so read the signed-in name.
    const me = await this.authService.getCurrentEmployee(employeeId);
    res.json({
      success: true,
      data: await this.leaveService.cancel(employeeId, requestId, me.fullName),
    });
  });

  getForEmployee: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId: viewerId } = req as AuthenticatedRequest;
    const subjectId = this.readId(req.params.id);
    const data = await this.leaveService.getForEmployee(viewerId, subjectId);
    res.json({ success: true, data });
  });

  previewForEmployee: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId: viewerId } = req as AuthenticatedRequest;
    const subjectId = this.readId(req.params.id);
    const fromDate = this.readDate(req.query.from, "from");
    const toDate = this.readDate(req.query.to, "to");
    const leaveType = this.readType(req.query.type);
    const isHalfDay = req.query.halfDay === "true";
    const excludeRequestId = req.query.excludeRequestId ? Number(req.query.excludeRequestId) : undefined;

    const data = await this.leaveService.previewForEmployee(
      viewerId,
      subjectId,
      fromDate,
      toDate,
      leaveType,
      isHalfDay,
      excludeRequestId,
    );
    res.json({ success: true, data });
  });

  applyForEmployee: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId: viewerId } = req as AuthenticatedRequest;
    const subjectId = this.readId(req.params.id);
    const dto = this.toApplyDto(req.body);

    const data = await this.leaveService.applyForEmployee(viewerId, subjectId, dto);
    res.status(201).json({ success: true, data });
  });

  cancelForEmployee: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId: viewerId } = req as AuthenticatedRequest;
    const subjectId = this.readId(req.params.id);
    const requestId = this.readId(req.params.requestId);

    const me = await this.authService.getCurrentEmployee(viewerId);
    const data = await this.leaveService.cancelForEmployee(
      viewerId,
      subjectId,
      requestId,
      me.fullName,
    );
    res.json({ success: true, data });
  });

  // ---------------------------------------------------------------- parsing

  private readDate(raw: unknown, field: string): string {
    if (typeof raw !== 'string' || !ISO_DATE.test(raw)) {
      throw ApiError.badRequest(`${field} must be a date in YYYY-MM-DD form.`);
    }
    return raw;
  }

  private readType(raw: unknown): LeaveType {
    if (typeof raw !== 'string' || !LEAVE_TYPES.includes(raw as LeaveType)) {
      throw ApiError.badRequest(`Leave type must be one of: ${LEAVE_TYPES.join(', ')}.`);
    }
    return raw as LeaveType;
  }

  private readId(raw: unknown): number {
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) {
      throw ApiError.badRequest('id must be a positive integer');
    }
    return id;
  }

  private toApplyDto(body: unknown): ApplyLeaveDto {
    const b = (body ?? {}) as Record<string, unknown>;
    return {
      leaveType: this.readType(b.leaveType),
      fromDate: this.readDate(b.fromDate, 'fromDate'),
      toDate: this.readDate(b.toDate, 'toDate'),
      isHalfDay: b.isHalfDay === true,
      halfDaySession:
        b.halfDaySession === 'first' || b.halfDaySession === 'second' ? b.halfDaySession : null,
      reason: typeof b.reason === 'string' ? b.reason.trim() : '',
      optionalHolidayId:
        Number.isInteger(Number(b.optionalHolidayId)) && Number(b.optionalHolidayId) > 0
          ? Number(b.optionalHolidayId)
          : null,
    };
  }

  // ---------------------------------------------------------------- approvals

  getApprovals: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const view = await this.leaveService.getApprovals(employeeId);
    res.json({ success: true, data: view });
  });

  editApproved: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const requestId = this.readId(req.params.id);

    const fromDate = typeof body.fromDate === 'string' ? body.fromDate.trim() : '';
    const toDate = typeof body.toDate === 'string' ? body.toDate.trim() : '';
    const isHalfDay = Boolean(body.isHalfDay);
    const halfDaySession =
      body.halfDaySession === 'first' || body.halfDaySession === 'second'
        ? (body.halfDaySession as HalfDaySession)
        : null;
    const leaveType = body.leaveType as LeaveType;
    const adminNote = typeof body.adminNote === 'string' ? body.adminNote.trim() : '';

    const result = await this.leaveService.editApproved(employeeId, {
      requestId,
      fromDate,
      toDate,
      isHalfDay,
      halfDaySession,
      leaveType,
      adminNote,
    });

    res.json({ success: true, data: result });
  });

  deleteRequest: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const requestId = this.readId(req.params.id);
    const note = typeof body.note === 'string' ? body.note.trim() : '';

    const result = await this.leaveService.deleteRequest(employeeId, requestId, note);
    res.json({ success: true, data: result });
  });

  decide: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const body = (req.body ?? {}) as Record<string, unknown>;

    const requestId = this.readId(req.params.id);
    const decision = body.decision === 'Rejected' ? 'Rejected' : body.decision === 'Approved' ? 'Approved' : null;
    if (!decision) {
      throw ApiError.badRequest('decision must be Approved or Rejected.');
    }
    const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim() : undefined;

    const result = await this.leaveService.decide(employeeId, { requestId, decision, note });
    res.json({ success: true, data: result });
  });
}
