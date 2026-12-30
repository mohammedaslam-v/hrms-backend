import type { PayrollCsvType } from './payroll.csv';
import {
  PayrollAdjustmentsView,
  PayrollEmployeeItem,
  PayrollMonthView,
  PayrollPreview,
  PayrollRefreshResult,
  PayrollRunView,
} from './payroll.model';

/** Every method is admin-only and checks that first. Months are YYYY-MM. */
export interface IPayrollService {
  /** The saved month. Before the first Refresh, `run` is null and the list is empty. */
  getPayrollMonthView(viewerId: number, monthKey?: string): Promise<PayrollMonthView>;

  /** Recalculates every draft, failed and on-hold slip of the month and saves them. */
  refreshMonth(viewerId: number, monthKey: string): Promise<PayrollRefreshResult>;

  getAdjustments(viewerId: number, employeeId: number, monthKey: string): Promise<PayrollAdjustmentsView>;

  /** Works the slip out with the form's adjustments, saving nothing. */
  previewAdjustments(viewerId: number, employeeId: number, monthKey: string, body: unknown): Promise<PayrollPreview>;

  /** Replaces the person's adjustments for the month and saves their recalculated slip. */
  saveAdjustments(viewerId: number, employeeId: number, monthKey: string, body: unknown): Promise<PayrollEmployeeItem>;

  /** Body `{ reason }`: required, 3–500 characters. */
  holdSlip(viewerId: number, employeeId: number, monthKey: string, body: unknown): Promise<PayrollEmployeeItem>;
  releaseSlip(viewerId: number, employeeId: number, monthKey: string): Promise<PayrollEmployeeItem>;

  closeMonth(viewerId: number, monthKey: string): Promise<{ run: PayrollRunView }>;

  exportCsv(
    viewerId: number,
    monthKey: string,
    type: PayrollCsvType,
  ): Promise<{ filename: string; content: string }>;
}
