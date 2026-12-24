import type {
  AppraisalEmployeeRow,
  AppraisalsView,
  SalarySetupInput,
  SalarySetupResult,
  SalarySetupView,
} from './salary-setup.model';

export interface ISalarySetupService {
  /** Every current employee with their latest saved pay. Admins only. */
  list(viewerId: number): Promise<SalarySetupView>;

  /**
   * Saves each row as a new pay revision. Rows succeed or fail on their own —
   * one bad figure does not stop the others — and the result says which.
   */
  save(viewerId: number, rows: unknown): Promise<SalarySetupResult[]>;

  /** Every current employee with their pay history as a timeline. Admins only. */
  listAppraisals(viewerId: number): Promise<AppraisalsView>;

  /**
   * Records one appraisal: a new CTC from the 1st of the chosen month, marked
   * as an appraisal so that month's payslip shows it. Returns the person's row
   * with the updated timeline.
   */
  saveAppraisal(viewerId: number, input: unknown): Promise<AppraisalEmployeeRow>;
}

export type { SalarySetupInput };
