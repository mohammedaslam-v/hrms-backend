import type { SalarySetupEmployee } from './salary-setup.model';

export interface ISalarySetupRepository {
  /**
   * Everyone who works here today or has a joining date ahead — leavers and
   * deleted rows excluded. Ordered by name, as the page shows them.
   */
  findCurrentEmployees(today: string): Promise<SalarySetupEmployee[]>;
}
