import { Request, RequestHandler } from 'express';
import { AuthenticatedRequest } from '../../middlewares/auth.middleware';
import { asyncHandler } from '../../utils/async-handler';
import { type PayrollCsvType } from './payroll.csv';
import { IPayrollService } from './payroll.service.interface';

/** `YYYY-MM` from a query, body or path value; '' when absent. Accepts `YYYY-MM-01` too. */
const monthFrom = (value: unknown): string => (typeof value === 'string' ? value.slice(0, 7) : '');

/** The :employeeId path segment; NaN when it is not a number (the service rejects it). */
const employeeIdFrom = (req: Request): number => Number(req.params.employeeId);

export class PayrollController {
  constructor(private readonly payrollService: IPayrollService) {}

  getPayrollView: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const month = monthFrom(req.query.month) || undefined;
    const data = await this.payrollService.getPayrollMonthView(employeeId, month);
    res.json({ success: true, data });
  });

  /** POST /payroll/refresh, and the older POST /payroll/calculate the current page calls. */
  refresh: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const data = await this.payrollService.refreshMonth(employeeId, monthFrom(req.body?.month));
    res.json({ success: true, data });
  });

  getAdjustments: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const data = await this.payrollService.getAdjustments(employeeId, employeeIdFrom(req), monthFrom(req.params.month));
    res.json({ success: true, data });
  });

  preview: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const data = await this.payrollService.previewAdjustments(
      employeeId,
      employeeIdFrom(req),
      monthFrom(req.params.month),
      req.body,
    );
    res.json({ success: true, data });
  });

  saveAdjustments: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const data = await this.payrollService.saveAdjustments(
      employeeId,
      employeeIdFrom(req),
      monthFrom(req.params.month),
      req.body,
    );
    res.json({ success: true, data });
  });

  hold: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const data = await this.payrollService.holdSlip(
      employeeId,
      employeeIdFrom(req),
      monthFrom(req.params.month),
      req.body,
    );
    res.json({ success: true, data });
  });

  release: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const data = await this.payrollService.releaseSlip(employeeId, employeeIdFrom(req), monthFrom(req.params.month));
    res.json({ success: true, data });
  });

  close: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const data = await this.payrollService.closeMonth(employeeId, monthFrom(req.params.month));
    res.json({ success: true, data });
  });

  exportCsv: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const type = String(req.params.type ?? '') as PayrollCsvType;
    const { filename, content } = await this.payrollService.exportCsv(
      employeeId,
      monthFrom(req.params.month),
      type,
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(content);
  });
}
