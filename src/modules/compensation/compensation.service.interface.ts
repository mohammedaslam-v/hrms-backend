import { CompensationRecord } from './compensation.model';

export interface ICompensationService {
  /**
   * What this employee is paid today, or null when nothing is on record.
   *
   * Null is a real answer rather than an error — most records have not been
   * loaded yet, and a card that says so is better than a request that fails.
   */
  getCurrent(employeeId: number): Promise<CompensationRecord | null>;

  /**
   * What each of these people is paid today, keyed by employee. Absent from the
   * map when nothing has taken effect for them yet.
   */
  getCurrentForMany(employeeIds: number[]): Promise<Map<number, CompensationRecord>>;

  /**
   * What each of these people was paid on `onDate` (YYYY-MM-DD), keyed by
   * employee. Absent when nothing had taken effect for them by then.
   */
  getOnDateForMany(employeeIds: number[], onDate: string): Promise<Map<number, CompensationRecord>>;

  /**
   * Every revision for each of these people, newest effective date first —
   * future-dated ones included. Salary setup needs the latest saved figure
   * even when it has not started yet; pay itself must use getOnDateForMany.
   */
  getHistoryForMany(employeeIds: number[]): Promise<Map<number, CompensationRecord[]>>;

  /**
   * The revision payroll pays a month (YYYY-MM) at: the one in force on the
   * month's last day (see compensationForMonth), plus the person's whole
   * history, newest first, for anything that needs to compare revisions.
   */
  getForMonth(
    employeeId: number,
    month: string,
  ): Promise<{ applies: CompensationRecord | null; history: CompensationRecord[] }>;
  recordRevision(
    record: Omit<CompensationRecord, 'id' | 'createdAt'>,
    createdBy: number,
  ): Promise<CompensationRecord>;
}
