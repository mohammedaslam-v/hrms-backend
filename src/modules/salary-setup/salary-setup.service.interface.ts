import type { SalarySetupInput, SalarySetupResult, SalarySetupView } from './salary-setup.model';

export interface ISalarySetupService {
  /** Every current employee with their latest saved pay. Admins only. */
  list(viewerId: number): Promise<SalarySetupView>;

  /**
   * Saves each row as a new pay revision. Rows succeed or fail on their own —
   * one bad figure does not stop the others — and the result says which.
   */
  save(viewerId: number, rows: unknown): Promise<SalarySetupResult[]>;
}

export type { SalarySetupInput };
