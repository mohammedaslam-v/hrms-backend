import type { HigherTdsReason } from "./salary.domain";
import type { PaidMonth } from "./salary.domain";

export interface LoanRow {
  id: number;
  employee_id: number;
  purpose: string;
  principal: number;
  emi: number;
  interest_rate: string | number;
  start_month: string;
  tenure_months: number;
  status: string;
}

export interface EmployeeSalaryMeta {
  id: number;
  code: string;
  name: string;
  title: string;
  department: string;
  dateOfJoining: string;
  dateOfLeaving: string | null;
  pan: string;
  uan: string;
  bankAccount: string;
  ifsc: string;
  workState: string;
  isContractor: boolean;
  /** Set when the higher TDS rate applies: PAN marked inoperative, or no valid PAN on record. */
  higherTds: HigherTdsReason | null;
}

export interface ISalaryRepository {
  findEmployeeMeta(employeeId: number): Promise<EmployeeSalaryMeta | null>;
  findActiveLoan(employeeId: number): Promise<LoanRow | null>;
  findActiveLoans(employeeId: number): Promise<LoanRow[]>;
  /**
   * Every month this person's salary was pushed (not failed or reversed), by
   * YYYY-MM. `snapshot` is null for a push made before snapshots were saved.
   */
  findSalaryPushes(employeeId: number): Promise<Map<string, PaidMonth | null>>;
}
