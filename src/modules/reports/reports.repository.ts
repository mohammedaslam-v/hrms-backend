import { Pool, RowDataPacket } from 'mysql2/promise';
import type { IdentityRow } from './reports.identity';
import {
  IReportsRepository,
  RawBreakRow,
  RawEmployeeRow,
  RawLoanRow,
  RawCompensationRevision,
  RawProductivityShortDay,
} from './reports.repository.interface';
import { readFigures, StoredCompensationColumns } from '../compensation/compensation.domain';
import { IFieldCipher } from '../../shared/field-cipher';

export class ReportsRepository implements IReportsRepository {
  private columnCache = new Map<string, boolean>();

  constructor(
    private readonly pool: Pool,
    // Compensation figures are stored encrypted; see findCompensationHistory.
    private readonly cipher: IFieldCipher,
  ) {}

  async hasColumn(tableName: string, columnName: string): Promise<boolean> {
    const key = `${tableName}.${columnName}`;
    if (this.columnCache.has(key)) return this.columnCache.get(key)!;
    try {
      const [rows] = await this.pool.query<RowDataPacket[]>(
        `SHOW COLUMNS FROM ?? LIKE ?`,
        [tableName, columnName],
      );
      const exists = rows.length > 0;
      this.columnCache.set(key, exists);
      return exists;
    } catch {
      return false;
    }
  }

  private async buildEmployeeSelect(): Promise<string> {
    const hasGender = await this.hasColumn('hrms_employees', 'gender');
    const hasConfDate = await this.hasColumn('hrms_employees', 'confirmation_date');
    const hasExp = await this.hasColumn('hrms_employees', 'total_experience');
    const hasPfNo = await this.hasColumn('hrms_employees', 'pf_number');

    const genderSql = hasGender ? 'e.gender' : 'NULL AS gender';
    const confDateSql = hasConfDate ? 'e.confirmation_date' : 'NULL AS confirmation_date';
    const expSql = hasExp ? 'e.total_experience' : 'NULL AS total_experience';
    const pfNoSql = hasPfNo ? 'e.pf_number' : 'NULL AS pf_number';

    return `
      e.id,
      e.employee_code,
      e.full_name,
      e.work_email,
      e.phone,
      e.designation,
      e.department_id,
      COALESCE(d.name, e.department) AS department,
      e.date_of_joining,
      e.date_of_leaving,
      ${genderSql},
      ${confDateSql},
      ${expSql},
      ${pfNoSql},
      e.employment_type,
      e.work_mode,
      e.work_state,
      e.pan,
      e.uan,
      e.date_of_birth,
      e.bank_name,
      e.account_no,
      e.ifsc_code,
      e.manager_id,
      m.employee_code AS manager_code,
      m.full_name AS manager_name,
      e.is_notice_serving,
      e.last_working_day,
      e.resignation_date,
      e.resignation_reason,
      e.opening_leave,
      e.weekly_off,
      e.shift_start,
      e.shift_end
    `;
  }

  async findActiveEmployees(department?: string): Promise<RawEmployeeRow[]> {
    const selectFields = await this.buildEmployeeSelect();
    const hasStatus = await this.hasColumn('hrms_employees', 'status');
    const hasIsActive = await this.hasColumn('hrms_employees', 'is_active');

    const params: any[] = [];
    let sql = `
      SELECT ${selectFields}
        FROM hrms_employees e
        LEFT JOIN departments d ON d.id = e.department_id
        LEFT JOIN hrms_employees m ON m.id = e.manager_id
       WHERE e.deleted_at IS NULL
         AND (e.date_of_leaving IS NULL OR e.date_of_leaving > CURRENT_DATE())
    `;
    // Same rule as the org roster (org.repository stillHere): an exit dated
    // today or earlier is already an exit, so "All active employees" agrees
    // with the dashboard headcount and the team directory on the same day.

    if (hasStatus) {
      sql += " AND (e.status IS NULL OR LOWER(e.status) = 'active')";
    }
    if (hasIsActive) {
      sql += " AND (e.is_active IS NULL OR e.is_active = 1)";
    }

    if (department && department !== 'ALL') {
      const deptId = Number(department);
      if (Number.isInteger(deptId) && deptId > 0 && String(deptId) === String(department).trim()) {
        sql += ' AND e.department_id = ?';
        params.push(deptId);
      } else {
        sql += ' AND COALESCE(d.name, e.department) = ?';
        params.push(department);
      }
    }
    sql += ' ORDER BY e.id ASC';

    const [rows] = await this.pool.query<RowDataPacket[]>(sql, params);
    return rows as RawEmployeeRow[];
  }

  async findProductivityShortDays(from: string, to: string): Promise<RawProductivityShortDay[]> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT employee_id, DATE_FORMAT(work_date, '%Y-%m-%d') AS work_date,
              panel_minutes, activity_minutes, outcome
         FROM hrms_productivity_days
        WHERE work_date BETWEEN ? AND ?
          AND outcome IN ('earned', 'unpaid')
        ORDER BY work_date ASC, employee_id ASC`,
      [from, to],
    );
    return rows as RawProductivityShortDay[];
  }

  async findAllEmployees(): Promise<RawEmployeeRow[]> {
    const selectFields = await this.buildEmployeeSelect();
    const [rows] = await this.pool.query<RowDataPacket[]>(`
      SELECT ${selectFields}
        FROM hrms_employees e
        LEFT JOIN departments d ON d.id = e.department_id
        LEFT JOIN hrms_employees m ON m.id = e.manager_id
       WHERE e.deleted_at IS NULL
       ORDER BY e.id ASC
    `);
    return rows as RawEmployeeRow[];
  }

  async findIdentities(): Promise<IdentityRow[]> {
    const [rows] = await this.pool.query<RowDataPacket[]>(`
      SELECT e.id, e.employee_code, e.full_name, e.designation,
             COALESCE(d.name, e.department) AS department, e.manager_id,
             m.full_name AS manager_name
        FROM hrms_employees e
        LEFT JOIN departments d ON d.id = e.department_id
        LEFT JOIN hrms_employees m ON m.id = e.manager_id
    `);
    return rows.map((r) => ({
      id: Number(r.id),
      employee_code: r.employee_code,
      full_name: r.full_name,
      designation: r.designation,
      department: r.department,
      manager_id: r.manager_id === null ? null : Number(r.manager_id),
      manager_name: r.manager_name,
    }));
  }

  async findBreaks(from: string, to: string): Promise<RawBreakRow[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT employee_id,
              DATE_FORMAT(work_date, '%Y-%m-%d')        AS work_date,
              DATE_FORMAT(started_at, '%Y-%m-%d %H:%i') AS started_at,
              DATE_FORMAT(ended_at, '%Y-%m-%d %H:%i')   AS ended_at,
              DATE_FORMAT(ends_by, '%Y-%m-%d %H:%i')    AS ends_by,
              end_reason
         FROM hrms_attendance_breaks
        WHERE work_date BETWEEN ? AND ?
        ORDER BY employee_id, work_date, started_at`,
      [from, to],
    );
    return rows.map((r) => ({
      employee_id: Number(r.employee_id),
      work_date: r.work_date,
      started_at: r.started_at,
      ended_at: r.ended_at,
      ends_by: r.ends_by,
      end_reason: r.end_reason,
    }));
  }

  async findLoans(): Promise<RawLoanRow[]> {
    const [rows] = await this.pool.query<RowDataPacket[]>(`
      SELECT l.id,
             l.employee_id,
             e.employee_code,
             e.full_name AS employee_name,
             COALESCE(d.name, e.department) AS department,
             e.work_state,
             e.date_of_joining,
             l.principal,
             l.emi,
             l.tenure_months,
             l.start_month,
             l.status,
             l.purpose,
             l.disbursed_at
        FROM hrms_employee_loans l
        JOIN hrms_employees e ON e.id = l.employee_id
        LEFT JOIN departments d ON d.id = e.department_id
       ORDER BY l.id ASC
    `);
    return rows as RawLoanRow[];
  }

  async findRecentJoinees(from: string, to: string, department?: string): Promise<RawEmployeeRow[]> {
    const selectFields = await this.buildEmployeeSelect();
    const params: any[] = [from, to];
    let sql = `
      SELECT ${selectFields}
        FROM hrms_employees e
        LEFT JOIN departments d ON d.id = e.department_id
        LEFT JOIN hrms_employees m ON m.id = e.manager_id
       WHERE e.deleted_at IS NULL
         AND e.date_of_joining >= ?
         AND e.date_of_joining <= ?
    `;
    if (department && department !== 'ALL') {
      const deptId = Number(department);
      if (Number.isInteger(deptId) && deptId > 0 && String(deptId) === String(department).trim()) {
        sql += ' AND e.department_id = ?';
        params.push(deptId);
      } else {
        sql += ' AND COALESCE(d.name, e.department) = ?';
        params.push(department);
      }
    }
    sql += ' ORDER BY e.date_of_joining DESC';

    const [rows] = await this.pool.query<RowDataPacket[]>(sql, params);
    return rows as RawEmployeeRow[];
  }

  async findRecentResignees(from: string, to: string, department?: string): Promise<RawEmployeeRow[]> {
    const selectFields = await this.buildEmployeeSelect();
    const params: any[] = [from, to, from, to, from, to];
    let sql = `
      SELECT ${selectFields}
        FROM hrms_employees e
        LEFT JOIN departments d ON d.id = e.department_id
        LEFT JOIN hrms_employees m ON m.id = e.manager_id
       WHERE e.deleted_at IS NULL
         AND (
           (e.last_working_day >= ? AND e.last_working_day <= ?)
           OR (e.date_of_leaving >= ? AND e.date_of_leaving <= ?)
           OR (e.resignation_date >= ? AND e.resignation_date <= ?)
           OR e.is_notice_serving = 1
         )
    `;
    if (department && department !== 'ALL') {
      const deptId = Number(department);
      if (Number.isInteger(deptId) && deptId > 0 && String(deptId) === String(department).trim()) {
        sql += ' AND e.department_id = ?';
        params.push(deptId);
      } else {
        sql += ' AND COALESCE(d.name, e.department) = ?';
        params.push(department);
      }
    }
    sql += ' ORDER BY COALESCE(e.last_working_day, e.date_of_leaving, e.resignation_date) DESC';

    const [rows] = await this.pool.query<RowDataPacket[]>(sql, params);
    return rows as RawEmployeeRow[];
  }

  /**
   * Real revisions only: a placeholder is not an appraisal, and counting it
   * would report a dummy figure as somebody's pay and the real one as a hike.
   * The figures are decrypted here, so the report code sees plain numbers.
   */
  async findCompensationHistory(): Promise<RawCompensationRevision[]> {
    const [rows] = await this.pool.query<(RowDataPacket & StoredCompensationColumns)[]>(`
      SELECT c.id,
             c.employee_id,
             e.employee_code,
             e.full_name AS employee_name,
             e.date_of_joining,
             c.effective_from,
             c.created_at,
             c.payload_enc,
             c.ctc,
             c.variable_pay,
             c.bonus,
             c.revision_note
        FROM hrms_employee_compensation c
        JOIN hrms_employees e ON e.id = c.employee_id
       WHERE e.deleted_at IS NULL
         AND c.is_placeholder = 0
       ORDER BY c.employee_id ASC, c.effective_from DESC, c.id DESC
    `);
    return rows.map((row) => {
      const figures = readFigures(row, this.cipher);
      return {
        id: row.id,
        employee_id: row.employee_id,
        employee_code: row.employee_code,
        employee_name: row.employee_name,
        date_of_joining: row.date_of_joining,
        effective_from: row.effective_from,
        ctc: figures.ctc,
        variable_pay: figures.variablePay,
        bonus: figures.bonus,
        revision_note: figures.revisionNote,
        created_at: row.created_at,
      };
    });
  }
}
