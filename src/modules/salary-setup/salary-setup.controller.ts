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

  listAppraisals: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    res.json({ success: true, data: await this.service.listAppraisals(employeeId) });
  });

  saveAppraisal: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const row = await this.service.saveAppraisal(employeeId, req.body);
    res.json({ success: true, message: `Appraisal saved for ${row.fullName}.`, data: row });
  });

  listPanStatuses: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const subject = Number(req.query.employeeId) || undefined;
    res.json({ success: true, data: await this.service.listPanStatuses(employeeId, subject) });
  });

  savePanStatuses: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const results = await this.service.savePanStatuses(employeeId, req.body?.rows);
    const saved = results.filter((r) => r.ok).length;
    res.json({ success: true, message: `${saved} of ${results.length} saved.`, data: { results } });
  });
}
