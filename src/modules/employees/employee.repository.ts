import { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import bcrypt from 'bcryptjs';
import { IEmployeeRepository } from './employee.repository.interface';
import {
  CreateEmployeeDto,
  CreateEmployeeRequestDto,
  CreateEmployeeResult,
  DepartmentMetaOption,
  DepartmentRoleMetaOption,
  Employee,
  EmployeeMetaDto,
  EmployeeStatus,
  ManagerOption,
  RoleMetaOption,
  UpdateEmployeeDto,
} from './employee.model';
import { toDepartmentCode } from '../departments/departments.model';
import { ApiError } from '../../utils/api-error';
import type { SalaryComponents } from '../salary/salary.domain';
import { sealFigures } from '../compensation/compensation.domain';
import { IFieldCipher } from '../../shared/field-cipher';
import { EMPLOYEE_CATEGORIES, parseEmployeeCategory } from '../../shared/employee-category';

/**
 * Written to `admins.mobile` when nobody supplied a phone number.
 *
 * Shared by every such row, so it can never be treated as evidence that two
 * records are the same person — see the duplicate check in
 * createEmployeeTransaction.
 */
const PLACEHOLDER_PHONE = '0000000000';

/**
 * Departments whose people take leads. Only their agent rows are created with
 * `sales_active = 1`: the CSR, presales and cold-calling assignment lists offer
 * every agent with sales_active = 1, so anyone else must start at 0.
 */
const LEAD_TAKING_DEPARTMENTS = new Set(['sales', 'presales']);

const isLeadTaking = (department: string | null | undefined): boolean =>
  LEAD_TAKING_DEPARTMENTS.has(String(department ?? '').trim().toLowerCase());

/**
 * One `customerserviceagents` row — the record the old portal hangs an agent
 * on, and which `admins.customerserviceagent_id` points at. sales_team and
 * subteam are left empty: they name a senior manager, not a department, and
 * are set in the admin panel.
 */
async function insertAgent(
  connection: PoolConnection,
  agent: {
    name: string;
    mobile: string;
    email: string | null;
    personalEmail: string | null;
    dateOfBirth: string | null;
    dateOfJoining: string | null;
    salesActive: boolean;
  },
): Promise<number> {
  const [result] = await connection.execute<ResultSetHeader>(
    `INSERT INTO customerserviceagents (
       name, mobile, status, email, personal_email, country, sales_active,
       date_of_birth, date_of_joining, created_at, updated_at
     ) VALUES (?, ?, 'Active', ?, ?, 'IN', ?, ?, ?, NOW(), NOW())`,
    [
      agent.name,
      agent.mobile,
      agent.email,
      agent.personalEmail,
      agent.salesActive ? 1 : 0,
      agent.dateOfBirth,
      agent.dateOfJoining,
    ],
  );
  return result.insertId;
}

/**
 * Strips formatting, spaces, and leading zeros from a phone number for matching.
 * Returns null if the number has fewer than 7 digits or is composed entirely of zeros.
 */
function cleanPhoneDigits(phone?: string | null): string | null {
  if (!phone) return null;
  const digits = phone.replace(/[^0-9]/g, '').replace(/^0+/, '');
  if (digits.length < 7 || /^0+$/.test(digits)) return null;
  return digits;
}

/**
 * Components from the form, checked before anything is saved.
 *
 * The form keeps them balanced, but payroll reads them straight onto payslips,
 * so a payload that does not add up to the CTC must be refused here rather than
 * discovered on someone's salary. ₹12 a year of slack covers rounding a CTC
 * that does not divide evenly by twelve.
 */
function validComponents(
  ctc: number,
  c: SalaryComponents | undefined,
): SalaryComponents | null {
  if (!c) return null;
  const money = [c.basicM, c.hraM, c.specialM, c.employerPfM, c.gratuityM, c.employeePfM];
  if (money.some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0)) {
    throw ApiError.badRequest('Salary components must all be zero or more.');
  }
  if (c.professionalTaxM != null && (!Number.isFinite(c.professionalTaxM) || c.professionalTaxM < 0)) {
    throw ApiError.badRequest('Professional tax must be zero or more.');
  }
  const monthlyCtc = c.basicM + c.hraM + c.specialM + c.employerPfM + c.gratuityM;
  if (Math.abs(monthlyCtc * 12 - Number(ctc)) > 12) {
    throw ApiError.badRequest(
      `The salary components add up to ₹${(monthlyCtc * 12).toLocaleString('en-IN')} a year, ` +
        `not the CTC of ₹${Number(ctc).toLocaleString('en-IN')}.`,
    );
  }
  return c;
}

interface EmployeeRow extends RowDataPacket {
  id: number;
  employee_code: string;
  first_name: string;
  last_name: string;
  email: string;
  phone: string | null;
  department: string | null;
  designation: string | null;
  date_of_joining: string;
  status: EmployeeStatus;
  created_at: string;
  updated_at: string;
}

const EMPLOYEE_COLUMNS = `id, employee_code, first_name, last_name, email, phone,
  department, designation, date_of_joining, status, created_at, updated_at`;

const UPDATE_COLUMN_MAP: Record<keyof UpdateEmployeeDto, string> = {
  firstName: 'first_name',
  lastName: 'last_name',
  email: 'email',
  phone: 'phone',
  department: 'department',
  designation: 'designation',
  dateOfJoining: 'date_of_joining',
  status: 'status',
};

const mapEmployeeRow = (row: EmployeeRow): Employee => ({
  id: row.id,
  employeeCode: row.employee_code,
  firstName: row.first_name,
  lastName: row.last_name,
  email: row.email,
  phone: row.phone,
  department: row.department,
  designation: row.designation,
  dateOfJoining: row.date_of_joining,
  status: row.status,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export class EmployeeRepository implements IEmployeeRepository {
  constructor(
    private readonly pool: Pool,
    // Salary figures go into hrms_employee_compensation encrypted.
    private readonly cipher: IFieldCipher,
  ) {}

  async getMeta(): Promise<EmployeeMetaDto> {
    const [deptRows] = await this.pool.query<RowDataPacket[]>(
      `SELECT id, code, name, color
         FROM departments
        WHERE is_active = 1
        ORDER BY sort_order ASC, name ASC, id ASC`,
    );
    const departmentOptions: DepartmentMetaOption[] = deptRows.map((r) => ({
      id: Number(r.id),
      code: String(r.code),
      name: String(r.name),
      color: r.color ? String(r.color) : null,
    }));
    const departments = departmentOptions.map((d) => d.name);

    const [roleRows] = await this.pool.query<RowDataPacket[]>(
      `SELECT id, code, name, is_access_level
         FROM roles
        WHERE is_active = 1
        ORDER BY sort_order ASC, id ASC`,
    );
    const roles: RoleMetaOption[] = roleRows.map((r) => ({
      id: Number(r.id),
      code: String(r.code),
      name: String(r.name),
      isAccessLevel: Number(r.is_access_level) === 1,
    }));

    const [deptRoleRows] = await this.pool.query<RowDataPacket[]>(
      `SELECT dr.id, dr.department_id, dr.role_id, r.code AS role_code, r.name AS role_name, r.is_access_level
         FROM department_roles dr
         JOIN roles r ON r.id = dr.role_id
         JOIN departments d ON d.id = dr.department_id
        WHERE dr.is_active = 1 AND r.is_active = 1 AND d.is_active = 1
        ORDER BY dr.department_id ASC, dr.sort_order ASC, r.sort_order ASC, r.id ASC`,
    );
    const departmentRoles: DepartmentRoleMetaOption[] = deptRoleRows.map((r) => ({
      id: Number(r.id),
      departmentId: Number(r.department_id),
      roleId: Number(r.role_id),
      roleCode: String(r.role_code),
      roleName: String(r.role_name),
      isAccessLevel: Number(r.is_access_level) === 1,
    }));

    const [managerRows] = await this.pool.query<RowDataPacket[]>(
      `SELECT e.id, e.full_name, e.employee_code, e.department_id,
              COALESCE(d.name, e.department) AS department, e.designation
         FROM hrms_employees e
         LEFT JOIN departments d ON d.id = e.department_id
        WHERE (e.date_of_leaving IS NULL OR e.date_of_leaving >= CURDATE())
          AND (e.deleted_at IS NULL)
        ORDER BY e.full_name`,
    );
    const managers: ManagerOption[] = managerRows.map((r) => ({
      id: Number(r.id),
      name: String(r.full_name),
      employeeCode: String(r.employee_code),
      department: r.department ? String(r.department) : null,
      departmentId: r.department_id ? Number(r.department_id) : null,
      designation: r.designation ? String(r.designation) : null,
    }));

    const [maxCodeRows] = await this.pool.query<RowDataPacket[]>(
      `SELECT COALESCE(MAX(CAST(employee_code AS UNSIGNED)), 0) AS max_code
       FROM hrms_employees
       WHERE employee_code REGEXP '^[0-9]+$' AND deleted_at IS NULL`,
    );
    const maxNumeric = Number(maxCodeRows[0]?.max_code || 0);
    const nextEmployeeCode = String(Math.max(762, maxNumeric + 1));

    return {
      departments,
      departmentOptions,
      categories: EMPLOYEE_CATEGORIES,
      roles,
      departmentRoles,
      managers,
      workStates: ['Karnataka', 'Maharashtra', 'Telangana', 'Delhi', 'Tamil Nadu'],
      workModes: ['WFH', 'WFO', 'Hybrid'],
      esopVestingOptions: ['4 yr · 1 yr cliff', '3 yr · no cliff', 'Custom'],
      nextEmployeeCode,
    };
  }

  async createEmployeeTransaction(
    dto: CreateEmployeeRequestDto,
    creatorId: number,
  ): Promise<CreateEmployeeResult> {
    // Checked before the transaction opens: a bad payload should not take a
    // connection, lock rows, or leave anything half-written.
    const components = validComponents(dto.ctc, dto.components);
    const resolvedCategory = dto.category !== undefined ? (parseEmployeeCategory(dto.category) ?? null) : null;

    const connection = await this.pool.getConnection();
    await connection.beginTransaction();

    try {
      // 1. Is this person already here?
      //
      // `deleted_at IS NULL` on both admin checks is deliberate. `admins` soft
      // deletes, and the Laravel portal signs in with
      // `WHERE email = ? AND deleted_at IS NULL`, so a closed row cannot
      // collide with a new one. Without the filter an account closed years ago
      // was enough to refuse a rehire, and the message pointed HR at a record
      // they could not see or reopen.
      const incomingEmail = dto.workEmail.trim().toLowerCase();
      // Check both email and personal_email so portal accounts under official or personal addresses are matched
      const [byEmail] = await connection.query<RowDataPacket[]>(
        `SELECT id, name, email, personal_email, mobile, customerserviceagent_id, role, role_id, department_id FROM admins
          WHERE (email = ? OR personal_email = ?) AND deleted_at IS NULL LIMIT 1 FOR UPDATE`,
        [incomingEmail, incomingEmail],
      );

      // The mobile matters as much as the email, and is the better signal: one
      // person has several addresses but usually one phone.
      // Suffix/clean-digits match handles any international country code (+91, +971, +65, etc.) and spaces.
      const cleanPhone = cleanPhoneDigits(dto.phone);
      let byPhoneRow: RowDataPacket | null = null;
      if (cleanPhone) {
        const [byPhone] = await connection.query<RowDataPacket[]>(
          `SELECT id, name, email, personal_email, mobile, customerserviceagent_id, role, role_id, department_id FROM admins
            WHERE deleted_at IS NULL
              AND LENGTH(REGEXP_REPLACE(mobile, '[^0-9]', '')) >= 7
              AND (
                REGEXP_REPLACE(mobile, '[^0-9]', '') = ?
                OR REGEXP_REPLACE(mobile, '[^0-9]', '') LIKE CONCAT('%', ?)
                OR ? LIKE CONCAT('%', REGEXP_REPLACE(mobile, '[^0-9]', ''))
              )
            LIMIT 1 FOR UPDATE`,
          [cleanPhone, cleanPhone, cleanPhone],
        );
        byPhoneRow = byPhone[0] ?? null;
      }

      // Email and mobile pointing at two different live accounts means the
      // form describes nobody we can safely pick. Refuse rather than guess.
      if (byEmail[0] && byPhoneRow && byPhoneRow.id !== byEmail[0].id) {
        throw ApiError.conflict(
          `The email belongs to ${byEmail[0].name} but the phone belongs to ` +
            `${byPhoneRow.name} (${byPhoneRow.email}). Check which person this is.`,
        );
      }

      // An existing portal login is normal, not a duplicate. CSRs and SSMs are
      // onboarded in the old admin portal first and added to HRMS afterwards,
      // so a live admin with no employee record gets linked — never a second
      // admin row, which is how 164 duplicates were made on 1 October. Only an
      // admin that is already somebody's employee record is a real conflict.
      const existingAdmin = byEmail[0] ?? byPhoneRow;
      let linkAdminId: number | null = null;
      if (existingAdmin) {
        const [linked] = await connection.query<RowDataPacket[]>(
          `SELECT employee_code, full_name FROM hrms_employees
            WHERE admin_id = ? LIMIT 1 FOR UPDATE`,
          [existingAdmin.id],
        );
        if (linked[0]) {
          throw ApiError.conflict(
            `${existingAdmin.name} (${existingAdmin.email}) is already in HRMS as ` +
              `${linked[0].full_name}, ${linked[0].employee_code}.`,
          );
        }
        linkAdminId = Number(existingAdmin.id);

        // If the existing admin row has no personal_email, and the incoming email is a personal email
        // or differs from their official portal email, backfill personal_email so both systems stay in sync.
        const existingPersonal = (existingAdmin.personal_email ?? '').trim();
        if (!existingPersonal && incomingEmail !== existingAdmin.email?.toLowerCase()) {
          await connection.execute(
            `UPDATE admins SET personal_email = ?, updated_at = NOW() WHERE id = ?`,
            [incomingEmail, existingAdmin.id],
          );
        }
      }

      // hrms_employees keeps no soft delete — a leaver keeps their row with
      // date_of_leaving set — and work_email is the HRMS login, so it has to
      // stay unique whatever the person's status. A returning employee is a
      // reactivation of this record, not a second one, so say so.
      const [existingEmp] = await connection.query<RowDataPacket[]>(
        `SELECT id, full_name, date_of_leaving FROM hrms_employees
          WHERE work_email = ? FOR UPDATE`,
        [dto.workEmail],
      );
      const priorEmp = existingEmp[0];
      if (priorEmp) {
        throw ApiError.conflict(
          priorEmp.date_of_leaving
            ? `${priorEmp.full_name} already has an employee record on this work email, ` +
              `marked as having left on ${priorEmp.date_of_leaving}. Reactivate that record ` +
              `rather than creating a second one.`
            : `An employee with work email ${dto.workEmail} already exists.`,
        );
      }

      if (dto.employeeCode && dto.employeeCode.trim()) {
        const [byCode] = await connection.query<RowDataPacket[]>(
          `SELECT id, full_name FROM hrms_employees WHERE employee_code = ? LIMIT 1 FOR UPDATE`,
          [dto.employeeCode.trim().toUpperCase()],
        );
        if (byCode[0]) {
          throw ApiError.conflict(
            `Employee code ${dto.employeeCode.trim().toUpperCase()} is already assigned to ${byCode[0].full_name}.`,
          );
        }
      }

      // 2. Resolve department (existing ID, inline "Other" new name, or legacy name string)
      let resolvedDeptId: number | null = null;
      let resolvedDeptName: string | null = null;
      let resolvedDeptCode: string | null = null;

      const newDeptName = dto.newDepartmentName?.trim();
      if (newDeptName) {
        const [existingDept] = await connection.query<RowDataPacket[]>(
          `SELECT id, code, name, is_active FROM departments WHERE LOWER(name) = LOWER(?) LIMIT 1 FOR UPDATE`,
          [newDeptName],
        );
        if (existingDept[0]) {
          resolvedDeptId = Number(existingDept[0].id);
          resolvedDeptCode = String(existingDept[0].code);
          resolvedDeptName = String(existingDept[0].name);
          if (Number(existingDept[0].is_active) === 0) {
            await connection.execute(`UPDATE departments SET is_active = 1 WHERE id = ?`, [resolvedDeptId]);
          }
        } else {
          const baseCode = toDepartmentCode(newDeptName);
          let uniqueCode = baseCode;
          let suffix = 2;
          while (true) {
            const [dupCode] = await connection.query<RowDataPacket[]>(
              `SELECT id FROM departments WHERE UPPER(code) = UPPER(?) LIMIT 1`,
              [uniqueCode],
            );
            if (dupCode.length === 0) break;
            const suffixStr = `_${suffix}`;
            uniqueCode = `${baseCode.slice(0, 50 - suffixStr.length)}${suffixStr}`;
            suffix++;
          }
          const [deptInsert] = await connection.execute<ResultSetHeader>(
            `INSERT INTO departments (code, name, color, is_active, sort_order)
             VALUES (?, ?, NULL, 1, 100)`,
            [uniqueCode, newDeptName],
          );
          resolvedDeptId = Number(deptInsert.insertId);
          resolvedDeptCode = uniqueCode;
          resolvedDeptName = newDeptName;
        }
      } else if (dto.departmentId !== undefined && dto.departmentId !== null) {
        const [deptRows] = await connection.query<RowDataPacket[]>(
          `SELECT id, code, name FROM departments WHERE id = ? LIMIT 1`,
          [dto.departmentId],
        );
        if (!deptRows[0]) {
          throw ApiError.badRequest('Selected department does not exist.');
        }
        resolvedDeptId = Number(deptRows[0].id);
        resolvedDeptCode = String(deptRows[0].code);
        resolvedDeptName = String(deptRows[0].name);
      } else if (dto.department && dto.department.trim()) {
        const cleanDept = dto.department.trim();
        const [deptRows] = await connection.query<RowDataPacket[]>(
          `SELECT id, code, name FROM departments WHERE LOWER(name) = LOWER(?) LIMIT 1`,
          [cleanDept],
        );
        if (deptRows[0]) {
          resolvedDeptId = Number(deptRows[0].id);
          resolvedDeptCode = String(deptRows[0].code);
          resolvedDeptName = String(deptRows[0].name);
        } else {
          resolvedDeptName = cleanDept;
        }
      }

      // 3. Resolve portal role (roles table) — saved on hrms_employees.role_id and admins.role/role_id
      let resolvedRoleId: number | null = null;
      let resolvedRoleCode: string | null = null;
      if (dto.roleId !== undefined && dto.roleId !== null) {
        const [roleRows] = await connection.query<RowDataPacket[]>(
          `SELECT id, code FROM roles WHERE id = ? LIMIT 1`,
          [dto.roleId],
        );
        if (!roleRows[0]) {
          throw ApiError.badRequest('Selected portal role does not exist.');
        }
        resolvedRoleId = Number(roleRows[0].id);
        resolvedRoleCode = String(roleRows[0].code);
      } else if (!existingAdmin) {
        const fallbackCode = dto.hrmsRole === 'admin' ? 'Admin' : 'CSR';
        const [roleRows] = await connection.query<RowDataPacket[]>(
          `SELECT id, code FROM roles WHERE code = ? LIMIT 1`,
          [fallbackCode],
        );
        if (roleRows[0]) {
          resolvedRoleId = Number(roleRows[0].id);
          resolvedRoleCode = String(roleRows[0].code);
        } else {
          resolvedRoleCode = fallbackCode;
        }
      } else {
        resolvedRoleId = existingAdmin.role_id ? Number(existingAdmin.role_id) : null;
        resolvedRoleCode = existingAdmin.role ? String(existingAdmin.role) : null;
      }

      // Ensure department_roles contains this combination when both are chosen (covers inline "Other" depts)
      if (resolvedDeptId && resolvedRoleId) {
        await connection.execute(
          `INSERT INTO department_roles (department_id, role_id, is_active, sort_order)
           VALUES (?, ?, 1, 100)
           ON DUPLICATE KEY UPDATE is_active = 1`,
          [resolvedDeptId, resolvedRoleId],
        );
      }

      const leadTaking =
        resolvedDeptCode === 'SALES' ||
        resolvedDeptCode === 'PRESALES' ||
        isLeadTaking(resolvedDeptName);

      // 4. A portal account: reuse the existing one, or create it.
      let adminId: number;
      let tempPassword: string | null = null;
      if (linkAdminId !== null) {
        adminId = linkAdminId;
        // Re-enable soft-deleted account and keep department_id / explicitly chosen role_id in sync
        const adminUpdates: string[] = [`deleted_at = NULL`, `updated_at = NOW()`];
        const adminParams: Array<string | number | null> = [];
        if (resolvedDeptId !== null) {
          adminUpdates.push(`department_id = ?`);
          adminParams.push(resolvedDeptId);
        }
        if (dto.roleId !== undefined && dto.roleId !== null && resolvedRoleId !== null && resolvedRoleCode !== null) {
          adminUpdates.push(`role = ?`, `role_id = ?`);
          adminParams.push(resolvedRoleCode, resolvedRoleId);
        }
        adminParams.push(adminId);
        await connection.execute(
          `UPDATE admins SET ${adminUpdates.join(', ')} WHERE id = ?`,
          adminParams,
        );
        await connection.execute(
          `UPDATE customerserviceagents csa
           JOIN admins a ON a.customerserviceagent_id = csa.id
           SET csa.status = 'Active', csa.deleted_at = NULL
           WHERE a.id = ?`,
          [adminId],
        );
        // An existing login with no agent record gets one, so every HRMS
        // employee has the agent id the old portal hangs its data on.
        if (!existingAdmin?.customerserviceagent_id) {
          const agentId = await insertAgent(connection, {
            name: String(existingAdmin?.name ?? dto.fullName),
            mobile: String(existingAdmin?.mobile || dto.phone || PLACEHOLDER_PHONE),
            email: existingAdmin?.email ?? null,
            personalEmail: existingAdmin?.personal_email ?? null,
            dateOfBirth: dto.dateOfBirth || null,
            dateOfJoining: dto.dateOfJoining || null,
            salesActive: leadTaking,
          });
          await connection.execute(
            `UPDATE admins SET customerserviceagent_id = ?, updated_at = NOW() WHERE id = ?`,
            [agentId, adminId],
          );
        }
      } else {
        tempPassword = 'Bambinos@2026';
        const passwordHash = await bcrypt.hash(tempPassword, 10);
        const isBambinosEmail = /@bambinos\.live$/i.test(incomingEmail);
        const personalEmail = isBambinosEmail ? null : incomingEmail;

        // The agent row first: admins.customerserviceagent_id points at it.
        const agentId = await insertAgent(connection, {
          name: dto.fullName,
          mobile: dto.phone || PLACEHOLDER_PHONE,
          email: dto.workEmail,
          personalEmail,
          dateOfBirth: dto.dateOfBirth || null,
          dateOfJoining: dto.dateOfJoining || null,
          salesActive: leadTaking,
        });

        const [adminResult] = await connection.execute<ResultSetHeader>(
          `INSERT INTO admins (
            name, email, personal_email, mobile, password, date_of_birth, pan, role, role_id,
            department_id, customerserviceagent_id, paid_booking_access, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NOW(), NOW())`,
          [
            dto.fullName,
            dto.workEmail,
            personalEmail,
            dto.phone || PLACEHOLDER_PHONE,
            passwordHash,
            dto.dateOfBirth || null,
            dto.pan ? dto.pan.toUpperCase() : null,
            resolvedRoleCode || (dto.hrmsRole === 'admin' ? 'Admin' : 'CSR'),
            resolvedRoleId,
            resolvedDeptId,
            agentId,
          ],
        );
        adminId = adminResult.insertId;
      }

      // 4. Employee code: custom provided or derived sequential code starting at 762
      let employeeCode: string;
      if (dto.employeeCode && dto.employeeCode.trim()) {
        employeeCode = dto.employeeCode.trim().toUpperCase();
      } else {
        const [maxRows] = await connection.query<RowDataPacket[]>(
          `SELECT COALESCE(MAX(CAST(employee_code AS UNSIGNED)), 0) AS max_code
           FROM hrms_employees
           WHERE employee_code REGEXP '^[0-9]+$' AND deleted_at IS NULL
           FOR UPDATE`,
        );
        const maxNumeric = Number(maxRows[0]?.max_code || 0);
        employeeCode = String(Math.max(762, maxNumeric + 1));
      }

      // 5. Insert master profile into hrms_employees
      const weeklyOffStr = (dto.weeklyOff && dto.weeklyOff.length > 0)
        ? dto.weeklyOff.join(',')
        : 'Sun';

      const [empResult] = await connection.execute<ResultSetHeader>(
        `INSERT INTO hrms_employees (
          admin_id, employee_code, full_name, work_email, phone, manager_id,
          department, department_id, designation, employment_type, category, work_mode, work_state,
          shift_start, shift_end, weekly_off, date_of_joining, date_of_leaving,
          date_of_birth, pan, uan, opening_leave, hrms_role, role_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())`,
        [
          adminId,
          employeeCode,
          dto.fullName,
          dto.workEmail,
          dto.phone || null,
          dto.managerId || null,
          resolvedDeptName || null,
          resolvedDeptId,
          dto.title || 'Associate',
          dto.employmentType || 'Employee',
          resolvedCategory,
          dto.workMode || 'WFO',
          dto.workState || 'Karnataka',
          dto.shiftStart || '10:00:00',
          dto.shiftEnd || '19:00:00',
          weeklyOffStr,
          dto.dateOfJoining,
          dto.dateOfLeaving || null,
          dto.dateOfBirth || null,
          dto.pan ? dto.pan.toUpperCase() : null,
          dto.uan || null,
          dto.openingLeave ?? 0.0,
          dto.hrmsRole || 'employee',
          resolvedRoleId,
        ],
      );
      const employeeId = empResult.insertId;

      // 6. Insert initial compensation record — figures encrypted, the plain
      // columns left empty.
      await connection.execute(
        `INSERT INTO hrms_employee_compensation (
          employee_id, effective_from, payload_enc, is_placeholder, created_by, created_at
        ) VALUES (?, ?, ?, 0, ?, NOW())`,
        [
          employeeId,
          dto.dateOfJoining,
          sealFigures(
            employeeId,
            {
              ctc: dto.ctc,
              variablePay: dto.variablePay || 0,
              bonus: dto.bonus || 0,
              esopUnits: dto.esopUnits || 0,
              esopVestedPct: 0,
              revisionNote: 'Initial joining offer',
              components: components ?? null,
            },
            this.cipher,
          ),
          creatorId,
        ],
      );

      await connection.commit();

      return {
        employeeId,
        adminId,
        employeeCode,
        fullName: dto.fullName,
        workEmail: dto.workEmail,
        temporaryPassword: tempPassword,
        linkedExistingAccount: linkAdminId !== null,
      };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async findAll(): Promise<Employee[]> {
    const [rows] = await this.pool.query<EmployeeRow[]>(
      `SELECT ${EMPLOYEE_COLUMNS} FROM employees ORDER BY id`,
    );
    return rows.map(mapEmployeeRow);
  }

  async findById(id: number): Promise<Employee | null> {
    const [rows] = await this.pool.execute<EmployeeRow[]>(
      `SELECT ${EMPLOYEE_COLUMNS} FROM employees WHERE id = ?`,
      [id],
    );
    return rows[0] ? mapEmployeeRow(rows[0]) : null;
  }

  async findByEmail(email: string): Promise<Employee | null> {
    const [rows] = await this.pool.execute<EmployeeRow[]>(
      `SELECT ${EMPLOYEE_COLUMNS} FROM employees WHERE email = ?`,
      [email],
    );
    return rows[0] ? mapEmployeeRow(rows[0]) : null;
  }

  async create(data: CreateEmployeeDto): Promise<Employee> {
    const [result] = await this.pool.execute<ResultSetHeader>(
      `INSERT INTO employees
        (employee_code, first_name, last_name, email, phone, department, designation, date_of_joining, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        data.employeeCode,
        data.firstName,
        data.lastName,
        data.email,
        data.phone,
        data.department,
        data.designation,
        data.dateOfJoining,
        data.status,
      ],
    );
    const created = await this.findById(result.insertId);
    if (!created) {
      throw new Error(`Employee ${result.insertId} not found after insert`);
    }
    return created;
  }

  async update(id: number, data: UpdateEmployeeDto): Promise<Employee | null> {
    const assignments: string[] = [];
    const values: (string | number | null)[] = [];

    for (const [key, column] of Object.entries(UPDATE_COLUMN_MAP)) {
      const value = data[key as keyof UpdateEmployeeDto];
      if (value !== undefined) {
        assignments.push(`${column} = ?`);
        values.push(value);
      }
    }

    if (assignments.length === 0) {
      return this.findById(id);
    }

    values.push(id);
    await this.pool.execute<ResultSetHeader>(
      `UPDATE employees SET ${assignments.join(', ')} WHERE id = ?`,
      values,
    );
    return this.findById(id);
  }

  async delete(id: number): Promise<boolean> {
    const [result] = await this.pool.execute<ResultSetHeader>(
      `DELETE FROM employees WHERE id = ?`,
      [id],
    );
    return result.affectedRows > 0;
  }
}
