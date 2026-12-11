import { Request, RequestHandler } from 'express';
import { AuthenticatedRequest } from '../../middlewares/auth.middleware';
import { ApiError } from '../../utils/api-error';
import { asyncHandler } from '../../utils/async-handler';
import { IPayoutService } from './payout.service.interface';

export class PayoutController {
  constructor(private readonly payoutService: IPayoutService) {}

  private adminIdFrom(req: Request): number {
    const employeeId = (req as AuthenticatedRequest).employeeId;
    if (!Number.isInteger(employeeId) || employeeId <= 0) {
      throw new ApiError(401, 'Sign in to continue.');
    }
    return employeeId;
  }

  pushSalaryPayouts: RequestHandler = asyncHandler(async (req, res) => {
    const adminId = this.adminIdFrom(req);
    const { month, employeeIds, mode, challengeId, otp } = req.body ?? {};

    if (!month || !Array.isArray(employeeIds) || employeeIds.length === 0) {
      throw ApiError.badRequest('month (YYYY-MM-01) and non-empty employeeIds array are required.');
    }

    const result = await this.payoutService.pushSalaryPayouts(
      { month, employeeIds, mode, challengeId, otp },
      adminId,
    );

    res.status(200).json({ success: true, data: result });
  });

  pushSingleSalary: RequestHandler = asyncHandler(async (req, res) => {
    const adminId = this.adminIdFrom(req);
    const { employeeId, month, mode, challengeId, otp } = req.body ?? {};

    if (!employeeId || !month) {
      throw ApiError.badRequest('employeeId and month (YYYY-MM-01) are required.');
    }

    const result = await this.payoutService.pushSingleSalaryPayout(
      {
        employeeId: Number(employeeId),
        month: String(month),
        mode,
        challengeId,
        otp,
      },
      adminId,
    );

    res.status(200).json({ success: true, data: result });
  });

  requestOtp: RequestHandler = asyncHandler(async (req, res) => {
    const adminId = this.adminIdFrom(req);
    const result = await this.payoutService.requestPayoutOtp(adminId, req.ip ?? null);
    res.status(200).json({ success: true, data: result });
  });

  pushLoanDisbursement: RequestHandler = asyncHandler(async (req, res) => {
    const adminId = this.adminIdFrom(req);
    const { loanId, challengeId, otp, mode } = req.body ?? {};

    if (!loanId) {
      throw ApiError.badRequest('loanId is required.');
    }

    const result = await this.payoutService.pushLoanDisbursement(
      { loanId: Number(loanId), challengeId, otp, mode },
      adminId,
    );

    res.status(200).json({ success: true, data: result });
  });

  pushReimbursementDisbursement: RequestHandler = asyncHandler(async (req, res) => {
    const adminId = this.adminIdFrom(req);
    const { claimId, approvedAmount, challengeId, otp, mode } = req.body ?? {};

    if (!claimId) {
      throw ApiError.badRequest('claimId is required.');
    }

    const result = await this.payoutService.pushReimbursementDisbursement(
      { claimId: Number(claimId), approvedAmount, challengeId, otp, mode },
      adminId,
    );

    res.status(200).json({ success: true, data: result });
  });

  importCsv: RequestHandler = asyncHandler(async (req, res) => {
    const adminId = this.adminIdFrom(req);
    const { csvContent } = req.body ?? {};
    if (!csvContent || typeof csvContent !== 'string') {
      throw ApiError.badRequest('csvContent string is required.');
    }

    const result = await this.payoutService.reconcileFromCsv(csvContent, adminId);
    res.status(200).json({ success: true, data: result });
  });

  handleWebhook: RequestHandler = asyncHandler(async (req, res) => {
    const event = req.body?.event || 'payout.updated';
    const payload = req.body?.payload || req.body;
    const signature = req.get('x-razorpay-signature') ?? undefined;
    const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;

    const result = await this.payoutService.processWebhook(event, payload, signature, rawBody);
    res.status(200).json({ success: true, result });
  });
}
