import { Pool, RowDataPacket } from 'mysql2/promise';
import { readEmployeeCategory } from '../../shared/employee-category';
import type { SalarySetupEmployee } from './salary-setup.model';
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
}
