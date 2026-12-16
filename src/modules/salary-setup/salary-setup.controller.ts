import { RequestHandler } from 'express';
import { AuthenticatedRequest } from '../../middlewares/auth.middleware';
import { asyncHandler } from '../../utils/async-handler';
import { ISalarySetupService } from './salary-setup.service.interface';

export class SalarySetupController {
  constructor(private readonly service: ISalarySetupService) {}

  list: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    res.json({ success: true, data: await this.service.list(employeeId) });
  });

  save: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const results = await this.service.save(employeeId, req.body?.rows);
    const saved = results.filter((r) => r.ok).length;
    res.json({
      success: true,
      message: `${saved} of ${results.length} saved.`,
      data: { results },
    });
  });
}
