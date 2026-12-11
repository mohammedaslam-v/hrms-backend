import type { SlipInputs } from "../payroll/payroll.domain";
import { MySalaryView } from "./salary.model";

export interface ISalaryService {
  getMySalary(viewerId: number, subjectId: number, monthKey?: string): Promise<MySalaryView>;

  /**
   * Everything payroll needs to work out one person's slip for a month, gathered
   * the same way the salary page gathers it. Null when they were not employed
   * that month (or have no employee record).
   *
   * No access check: PayrollService checks that the caller is an admin first.
   */
  slipInputsFor(
    employeeId: number,
    month: string,
  ): Promise<{ inputs: SlipInputs; isPlaceholderPay: boolean } | null>;
}
