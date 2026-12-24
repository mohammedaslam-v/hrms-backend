import { Pool, RowDataPacket } from 'mysql2/promise';
import { readEmployeeCategory } from '../../shared/employee-category';
import { recordAudit } from '../../shared/audit';
import { PAN_SQL, higherTdsReason, isValidPan, readPanStatus, type PanStatus } from '../salary/salary.domain';
import type { PanStatusRow, SalarySetupEmployee } from './salary-setup.model';
import type { ISalarySetupRepository } from './salary-setup.repository.interface';

interface EmployeeRow extends RowDataPacket {
  id: number;
  employee_code: string;
  full_name: string;
  designation: string | null;
  department: string | null;
  category: string | null;
  work_state: string | null;
  date_of_joining: string | null;
  employment_type: string | null;
}

/** Same test payroll and the salary page use. */
const mentionsContract = (...values: (string | null)[]) =>
  values.some((v) => (v || '').toLowerCase().includes('contract'));

interface PanRow extends RowDataPacket {
  id: number;
  employee_code: string;
  full_name: string;
  designation: string | null;
  department: string | null;
  category: string | null;
  employment_type: string | null;
  pan: string | null;
  pan_status: string | null;
  pan_status_checked_at: string | null;
  checked_by_name: string | null;
}

export class SalarySetupRepository implements ISalarySetupRepository {
  constructor(private readonly pool: Pool) {}

  async findCurrentEmployees(today: string): Promise<SalarySetupEmployee[]> {
    const [rows] = await this.pool.execute<EmployeeRow[]>(
      `SELECT e.id, e.employee_code, e.full_name, e.designation,
              COALESCE(d.name, e.department) AS department, e.category, e.work_state,
              DATE_FORMAT(e.date_of_joining, '%Y-%m-%d') AS date_of_joining, e.employment_type
         FROM hrms_employees e
         LEFT JOIN departments d ON d.id = e.department_id
        WHERE (e.date_of_leaving IS NULL OR e.date_of_leaving >= ?)
          AND e.deleted_at IS NULL
        ORDER BY e.full_name ASC, e.id ASC`,
      [today],
    );
    return rows.map((r) => ({
      employeeId: Number(r.id),
      employeeCode: String(r.employee_code),
      fullName: String(r.full_name),
      designation: r.designation ? String(r.designation) : null,
      department: r.department ? String(r.department) : null,
      category: readEmployeeCategory(r.category),
      workState: String(r.work_state || 'Karnataka'),
      dateOfJoining: r.date_of_joining ? String(r.date_of_joining) : null,
      isContractor: mentionsContract(r.employment_type, r.designation, r.department),
    }));
  }

  async findPanStatuses(today: string, employeeId?: number): Promise<PanStatusRow[]> {
    const who = employeeId
      ? 'e.id = ?'
      : '(e.date_of_leaving IS NULL OR e.date_of_leaving >= ?) AND e.deleted_at IS NULL';
    const [rows] = await this.pool.execute<PanRow[]>(
      `SELECT e.id, e.employee_code, e.full_name, e.designation,
              COALESCE(d.name, e.department) AS department, e.category, e.employment_type,
              ${PAN_SQL} AS pan, e.pan_status,
              DATE_FORMAT(e.pan_status_checked_at, '%Y-%m-%d %H:%i') AS pan_status_checked_at,
              c.full_name AS checked_by_name
         FROM hrms_employees e
         LEFT JOIN departments d ON d.id = e.department_id
         LEFT JOIN admins a ON a.id = e.admin_id AND a.deleted_at IS NULL
         LEFT JOIN hrms_employees c ON c.id = e.pan_status_checked_by
        WHERE ${who}
        ORDER BY e.full_name ASC, e.id ASC`,
      [employeeId ?? today],
    );
    return rows.map((r) => {
      const pan = r.pan ? String(r.pan).toUpperCase() : null;
      const panStatus = readPanStatus(r.pan_status);
      return {
        employeeId: Number(r.id),
        employeeCode: String(r.employee_code),
        fullName: String(r.full_name),
        designation: r.designation ? String(r.designation) : null,
        department: r.department ? String(r.department) : null,
        category: readEmployeeCategory(r.category),
        isContractor: mentionsContract(r.employment_type, r.designation, r.department),
        pan,
        hasValidPan: isValidPan(pan),
        panStatus,
        checkedAt: r.pan_status_checked_at ? String(r.pan_status_checked_at) : null,
        checkedBy: r.checked_by_name ? String(r.checked_by_name) : null,
        higherTds: higherTdsReason(pan, panStatus),
      };
    });
  }

  async setPanStatus(employeeId: number, status: PanStatus | null, by: number): Promise<void> {
    const [before] = await this.pool.execute<RowDataPacket[]>(
      'SELECT pan_status FROM hrms_employees WHERE id = ?',
      [employeeId],
    );
    await this.pool.execute(
      `UPDATE hrms_employees
          SET pan_status = ?,
              pan_status_checked_at = IF(? IS NULL, NULL, NOW()),
              pan_status_checked_by = IF(? IS NULL, NULL, ?)
        WHERE id = ?`,
      [status, status, status, by, employeeId],
    );
    // The status only — never the PAN itself.
    await recordAudit(this.pool, {
      actorEmployeeId: by,
      action: 'employee.panStatus',
      entityType: 'hrms_employees',
      entityId: employeeId,
      before: { panStatus: readPanStatus(before[0]?.pan_status) },
      after: { panStatus: status },
    });
  }
}
