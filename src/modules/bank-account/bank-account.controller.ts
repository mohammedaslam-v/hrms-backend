import { Request, RequestHandler } from 'express';
import { AuthenticatedRequest } from '../../middlewares/auth.middleware';
import { asyncHandler } from '../../utils/async-handler';
import { IBankAccountService } from './bank-account.service.interface';

const employeeIdFrom = (req: Request): number => Number(req.params.employeeId);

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
}
