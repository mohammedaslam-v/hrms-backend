import type { PanStatus } from '../salary/salary.domain';
import type { PanStatusRow, SalarySetupEmployee } from './salary-setup.model';

export interface ISalarySetupRepository {
  /**
   * Everyone who works here today or has a joining date ahead — leavers and
   * deleted rows excluded. Ordered by name, as the page shows them.
   */
  findCurrentEmployees(today: string): Promise<SalarySetupEmployee[]>;

  /**
   * PAN and PAN status for everyone current, or for one person (current or
   * not) when `employeeId` is given.
   */
  findPanStatuses(today: string, employeeId?: number): Promise<PanStatusRow[]>;

  /** Saves what HR marked, who marked it and when, and writes the audit line. */
  setPanStatus(employeeId: number, status: PanStatus | null, by: number): Promise<void>;
}
