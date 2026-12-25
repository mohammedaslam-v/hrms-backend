import { Request, RequestHandler } from 'express';
import { AuthenticatedRequest } from '../../middlewares/auth.middleware';
import { asyncHandler } from '../../utils/async-handler';
import { IBankAccountService } from './bank-account.service.interface';

const employeeIdFrom = (req: Request): number => Number(req.params.employeeId);
const requestIdFrom = (req: Request): number => Number(req.params.requestId);

export class BankAccountController {
  constructor(private readonly service: IBankAccountService) {}

  get: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    res.json({ success: true, data: await this.service.getForAdmin(employeeId, employeeIdFrom(req)) });
  });

  change: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const { bankName, accountNo, ifscCode, challengeId, otp } = req.body ?? {};
    const data = await this.service.change(employeeId, employeeIdFrom(req), {
      bankName,
      accountNo,
      ifscCode,
      challengeId,
      otp,
    });
    res.json({ success: true, data });
  });

  approve: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const { challengeId, otp } = req.body ?? {};
    const data = await this.service.approve(employeeId, employeeIdFrom(req), { challengeId, otp });
    res.json({ success: true, data });
  });

  reveal: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    res.json({ success: true, data: await this.service.reveal(employeeId, employeeIdFrom(req)) });
  });

  // ── the employee's own account ──

  getMine: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    res.json({ success: true, data: await this.service.getMine(employeeId) });
  });

  requestMyOtp: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    res.json({ success: true, data: await this.service.requestMyOtp(employeeId, req.ip ?? null) });
  });

  submitMine: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const { bankName, accountNo, ifscCode, challengeId, otp } = req.body ?? {};
    const data = await this.service.submitMine(employeeId, { bankName, accountNo, ifscCode, challengeId, otp });
    res.json({ success: true, data });
  });

  cancelMine: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    res.json({ success: true, data: await this.service.cancelMine(employeeId, requestIdFrom(req)) });
  });

  // ── admin: requests ──

  listRequests: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    res.json({ success: true, data: await this.service.listRequests(employeeId, status) });
  });

  countAwaitingMe: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    res.json({ success: true, data: await this.service.countAwaitingMe(employeeId) });
  });

  approveRequest: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const { challengeId, otp } = req.body ?? {};
    const data = await this.service.approveRequest(employeeId, requestIdFrom(req), { challengeId, otp });
    res.json({ success: true, data });
  });

  rejectRequest: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const { reason } = req.body ?? {};
    res.json({ success: true, data: await this.service.rejectRequest(employeeId, requestIdFrom(req), reason) });
  });

  cancelRequest: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    res.json({ success: true, data: await this.service.cancelRequest(employeeId, requestIdFrom(req)) });
  });
}
