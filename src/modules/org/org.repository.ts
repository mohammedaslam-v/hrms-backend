import { Pool, RowDataPacket } from 'mysql2/promise';
import { IOrgRepository } from './org.repository.interface';
import { RosterMember, RosterScope, TeamMember } from './org.model';
import { WorkMode } from '../profile/profile.model';
import { readEmployeeCategory } from '../../shared/employee-category';
import { REPORTING_TREE_CTE, reportingTreeCte, reportingTreeParams } from './reporting-tree.sql';

interface TreeRow extends RowDataPacket {
  id: number;
  employee_code: string;
  full_name: string;
  designation: string | null;
}

interface RosterRow extends TreeRow {
  department: string | null;
  department_id: number | null;
  department_code: string | null;
  department_color: string | null;
  role_id: number | null;
  portal_role_code: string | null;
  portal_role_name: string | null;
  manager_id: number | null;
  manager_name: string | null;
  work_mode: WorkMode;
  shift_start: string;
  shift_end: string;
  weekly_off: string | null;
  date_of_joining: string;
  date_of_leaving: string | null;
  employment_type: 'Employee' | 'Probation' | 'Contractor' | null;
  category: string | null;
}

/**
 * Who still counts as on the payroll. `date_of_leaving` is what the exit form
 * writes, and the day HR records is the day the person is gone: the exit flow
 * already revokes their sessions when that day is today or earlier, so the
 * roster must drop them on the same day. The directory's Active filter and
 * the reports' active-employee list apply this same rule — a different
 * comparison in any one of them shows a different headcount.
 */
const stillHere = (includeLeavers: boolean, hasDeleted: boolean): string => {
  const notDeleted = hasDeleted ? 'e.deleted_at IS NULL' : '1 = 1';
  const leavingClause = includeLeavers ? '1 = 1' : '(e.date_of_leaving IS NULL OR e.date_of_leaving > CURDATE())';
  return `${notDeleted} AND ${leavingClause}`;
};

interface ExistsRow extends RowDataPacket {
  found: number;
}

export class OrgRepository implements IOrgRepository {
  private hasDeletedCol: boolean | null = null;

  constructor(private readonly pool: Pool) {}

  private async checkDeletedCol(): Promise<boolean> {
    if (this.hasDeletedCol !== null) return this.hasDeletedCol;
    try {
      const [rows] = await this.pool.query<RowDataPacket[]>(
        "SHOW COLUMNS FROM hrms_employees LIKE 'deleted_at'"
      );
      this.hasDeletedCol = rows.length > 0;
    } catch {
      this.hasDeletedCol = false;
    }
    return this.hasDeletedCol;
  }

  async findReportingTree(managerId: number, includeLeavers = false): Promise<TeamMember[]> {
    const hasDeleted = await this.checkDeletedCol();
    const [rows] = await this.pool.execute<TreeRow[]>(
      `${REPORTING_TREE_CTE}
       SELECT DISTINCT e.id, e.employee_code, e.full_name, e.designation
         FROM hrms_employees e
         JOIN tree ON tree.id = e.id
        WHERE ${stillHere(includeLeavers, hasDeleted)}
        ORDER BY e.full_name`,
      reportingTreeParams(managerId),
    );

    return rows.map((row) => ({
      id: row.id,
      employeeCode: row.employee_code,
      fullName: row.full_name,
      designation: row.designation,
    }));
  }

  async findRoster(scope: RosterScope): Promise<RosterMember[]> {
    const includeLeavers = scope.includeLeavers ?? false;
    const hasDeleted = await this.checkDeletedCol();

    const columns = `e.id, e.employee_code, e.full_name, e.designation,
              e.department_id,
              COALESCE(d.name, e.department) AS department,
              d.code AS department_code,
              d.color AS department_color,
              COALESCE(e.role_id, a.role_id) AS role_id,
              r.code AS portal_role_code,
              r.name AS portal_role_name,
              e.manager_id,
              m.full_name AS manager_name,
              e.work_mode, e.shift_start, e.shift_end, e.weekly_off,
              e.date_of_joining, e.date_of_leaving, e.employment_type, e.category`;

    const [rows] = scope.rootId === null
      ? await this.pool.execute<RosterRow[]>(
          `SELECT ${columns}
             FROM hrms_employees e
             LEFT JOIN departments d ON d.id = e.department_id
             LEFT JOIN admins a ON a.id = e.admin_id AND a.deleted_at IS NULL
             LEFT JOIN roles r ON r.id = COALESCE(e.role_id, a.role_id)
             LEFT JOIN hrms_employees m ON m.id = e.manager_id
            WHERE ${stillHere(includeLeavers, hasDeleted)}
            ORDER BY e.full_name`,
        )
      : await this.pool.execute<RosterRow[]>(
          `${reportingTreeCte(scope.maxDepth)}
           SELECT DISTINCT ${columns}
             FROM hrms_employees e
             JOIN tree ON tree.id = e.id
             LEFT JOIN departments d ON d.id = e.department_id
             LEFT JOIN admins a ON a.id = e.admin_id AND a.deleted_at IS NULL
             LEFT JOIN roles r ON r.id = COALESCE(e.role_id, a.role_id)
             LEFT JOIN hrms_employees m ON m.id = e.manager_id
            WHERE ${stillHere(includeLeavers, hasDeleted)}
            ORDER BY e.full_name`,
          reportingTreeParams(scope.rootId),
        );

    return rows.map((row) => ({
      id: row.id,
      employeeCode: row.employee_code,
      fullName: row.full_name,
      designation: row.designation,
      department: row.department,
      departmentId: row.department_id != null ? Number(row.department_id) : null,
      departmentCode: row.department_code ?? null,
      departmentColor: row.department_color ?? null,
      roleId: row.role_id != null ? Number(row.role_id) : null,
      portalRoleCode: row.portal_role_code ?? null,
      portalRoleName: row.portal_role_name ?? null,
      managerId: row.manager_id ? Number(row.manager_id) : null,
      managerName: row.manager_name,
      workMode: row.work_mode,
      shiftStart: row.shift_start.slice(0, 5),
      shiftEnd: row.shift_end.slice(0, 5),
      weeklyOff: row.weekly_off ? row.weekly_off.split(',').filter(Boolean) : [],
      dateOfJoining: row.date_of_joining,
      dateOfLeaving: row.date_of_leaving,
      employmentType: row.employment_type ?? null,
      category: readEmployeeCategory(row.category),
    }));
  }

  async isInReportingTree(managerId: number, employeeId: number): Promise<boolean> {
    const [rows] = await this.pool.execute<ExistsRow[]>(
      `${REPORTING_TREE_CTE}
       SELECT 1 AS found FROM tree WHERE tree.id = ? LIMIT 1`,
      [...reportingTreeParams(managerId), employeeId],
    );
    return rows.length > 0;
  }
}
