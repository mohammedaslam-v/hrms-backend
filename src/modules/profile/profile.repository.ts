import { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { ApiError } from '../../utils/api-error';
import { recordAudit } from '../../shared/audit';
import { toDepartmentCode } from '../departments/departments.model';
import { readEmployeeCategory } from '../../shared/employee-category';
import { IProfileRepository } from './profile.repository.interface';
import {
  AutoReassignActor,
  istToday,
  reassignOpenSupportTickets,
  SYSTEM_ADMIN_ID,
} from './ticket-auto-reassign';
import {
  DismissEmployeeDto,
  RejoinEmployeeDto,
  DocumentKey,
  HomeLocation,
  LocationSlot,
  ProfileDocument,
  ProfileRecord,
  UpdatePersonalDetailsDto,
  WorkMode,
} from './profile.model';

interface ProfileRow extends RowDataPacket {
  employee_id: number;
  admin_id: number | null;
  employee_code: string;
  full_name: string;
  work_email: string;
  designation: string | null;
  department: string | null;
  department_id: number | null;
  department_code: string | null;
  department_color: string | null;
  role_id: number | null;
  portal_role_code: string | null;
  portal_role_name: string | null;
  employment_type: string | null;
  category: string | null;
  work_mode: WorkMode;
  work_state: string;
  shift_start: string;
  shift_end: string;
  weekly_off: string | null;
  date_of_joining: string;
  date_of_leaving: string | null;
  manager_id: number | null;
  manager_name: string | null;
  mobile: string | null;
  personal_email: string | null;
  date_of_birth: string | null;
  emergency_mobile: string | null;
  emergency_contact_name: string | null;
  emergency_contact_relation: string | null;
  profile_gate_exempt: number | null;
  city: string | null;
  linkedin_profile: string | null;
  resume: string | null;
  aadhar_upload: string | null;
  pan_upload: string | null;
  permanent_address_proof: string | null;
  temp_address_proof: string | null;
  aadhar_number: string | null;
  pan_number: string | null;
  confirmation_date: string | null;
  uan: string | null;
  pf_number: string | null;
  bank_name: string | null;
  ifsc_code: string | null;
  account_no: string | null;
  hrms_role?: "employee" | "admin";
  is_manager_override?: number;
  has_active_reports?: number;
  opening_leave?: string | number;

  is_login_disabled: number | boolean;
  login_disabled_at: string | null;
  is_salary_stopped: number | boolean;
  salary_stopped_at: string | null;
  salary_stop_reason: string | null;
  resignation_date: string | null;
  resignation_reason: string | null;
  is_notice_serving: number | boolean;
  last_working_day: string | null;
  is_rehire_eligible: number | boolean;
  exit_notes: string | null;
  deleted_at: string | null;
  // DECIMAL(9,6) — mysql2 returns DECIMAL as a string so no digit is lost.
  home_lat: string | null;
  home_lng: string | null;
  home_location_set_at: string | null;
  home_location_set_by: number | null;
  home_location_set_by_name: string | null;
  home_location_enabled: number | null;
  second_location_enabled: number | null;
  second_lat: string | null;
  second_lng: string | null;
  second_location_set_at: string | null;
  second_location_set_by: number | null;
  second_location_set_by_name: string | null;
}

/**
 * The columns behind each saved place. A fixed map, never built from input,
 * so the slot can be named in SQL safely.
 */
const SLOT_COLUMNS: Record<LocationSlot, { lat: string; lng: string; at: string; by: string }> = {
  home: { lat: 'home_lat', lng: 'home_lng', at: 'home_location_set_at', by: 'home_location_set_by' },
  second: {
    lat: 'second_lat',
    lng: 'second_lng',
    at: 'second_location_set_at',
    by: 'second_location_set_by',
  },
};

/** A saved place out of its four columns, or null when it is not saved. */
const toLocation = (
  lat: string | null,
  lng: string | null,
  at: string | null,
  byId: number | null,
  byName: string | null,
): HomeLocation | null =>
  lat !== null && lng !== null
    ? { lat: Number(lat), lng: Number(lng), setAt: at ? String(at) : null, setById: byId, setByName: byName }
    : null;

const DOCUMENT_COLUMNS: { key: DocumentKey; label: string; column: keyof ProfileRow; numberColumn?: keyof ProfileRow }[] = [
  { key: 'pan', label: 'PAN card', column: 'pan_upload', numberColumn: 'pan_number' },
  { key: 'aadhaar', label: 'Aadhaar card', column: 'aadhar_upload', numberColumn: 'aadhar_number' },
  { key: 'resume', label: 'Resume', column: 'resume' },
  { key: 'permanentAddress', label: 'Permanent address proof', column: 'permanent_address_proof' },
  { key: 'temporaryAddress', label: 'Current address proof', column: 'temp_address_proof' },
];

export class ProfileRepository implements IProfileRepository {
  constructor(private readonly pool: Pool) {}

  async findProfile(employeeId: number): Promise<ProfileRecord | null> {
    const [rows] = await this.pool.execute<ProfileRow[]>(
      `SELECT e.id                       AS employee_id,
              e.admin_id,
              e.employee_code,
              e.full_name,
              e.work_email,
              e.designation,
              e.department_id,
              COALESCE(d.name, e.department) AS department,
              d.code                    AS department_code,
              d.color                   AS department_color,
              COALESCE(e.role_id, a.role_id) AS role_id,
              r.code                    AS portal_role_code,
              r.name                    AS portal_role_name,
              COALESCE(e.employment_type, "Employee") AS employment_type,
              e.category,
              e.work_mode,
              e.work_state,
              e.shift_start,
              e.shift_end,
              e.weekly_off,
              e.date_of_joining,
              e.date_of_leaving,
              e.confirmation_date,
              e.uan,
              e.pf_number,
              COALESCE(e.bank_name, a.bank_name) AS bank_name,
              COALESCE(e.ifsc_code, a.ifsc_code) AS ifsc_code,
              COALESCE(e.account_no, a.account_no) AS account_no,
              e.manager_id,
              m.full_name                AS manager_name,
              COALESCE(a.mobile, e.phone) AS mobile,
              a.personal_email,
              COALESCE(a.date_of_birth, e.date_of_birth) AS date_of_birth,
              -- HRMS's own value wins; admins is the legacy fallback, the same
              -- way bank_name, ifsc_code and account_no above resolve.
              COALESCE(e.emergency_contact_number, a.emergency_mobile) AS emergency_mobile,
              e.emergency_contact_name,
              e.emergency_contact_relation,
              e.profile_gate_exempt,
              a.city,
              a.linkedin_profile,
              a.resume,
              a.aadhar_upload,
              a.pan_upload,
              a.permanent_address_proof,
              a.temp_address_proof,
              a.aadhar_number,
              COALESCE(a.pan, e.pan)     AS pan_number,
              e.is_login_disabled,
              e.login_disabled_at,
              e.is_salary_stopped,
              e.salary_stopped_at,
              e.salary_stop_reason,
              e.resignation_date,
              e.resignation_reason,
              e.is_notice_serving,
              e.last_working_day,
              e.is_rehire_eligible,
              e.exit_notes,
              e.deleted_at,
              e.hrms_role,
              e.is_manager_override,
              e.opening_leave,
              EXISTS(SELECT 1 FROM hrms_employees rep WHERE rep.manager_id = e.id AND rep.deleted_at IS NULL) AS has_active_reports,
              e.home_lat,
              e.home_lng,
              e.home_location_set_at,
              e.home_location_set_by,
              hs.full_name               AS home_location_set_by_name,
              e.home_location_enabled,
              e.second_location_enabled,
              e.second_lat,
              e.second_lng,
              e.second_location_set_at,
              e.second_location_set_by,
              ss.full_name               AS second_location_set_by_name
         FROM hrms_employees e
         LEFT JOIN admins a          ON a.id = e.admin_id AND a.deleted_at IS NULL
         LEFT JOIN departments d     ON d.id = e.department_id
         LEFT JOIN roles r           ON r.id = COALESCE(e.role_id, a.role_id)
         LEFT JOIN hrms_employees m  ON m.id = e.manager_id
         LEFT JOIN hrms_employees hs ON hs.id = e.home_location_set_by
         LEFT JOIN hrms_employees ss ON ss.id = e.second_location_set_by
        WHERE e.id = ?`,
      [employeeId],
    );

    const row = rows[0];
    if (!row) return null;
    const profile = this.mapProfile(row);
    try {
      const [customDocs] = await this.pool.execute<RowDataPacket[]>(
        `SELECT doc_key, doc_name, doc_number, file_path
           FROM hrms_employee_documents
          WHERE employee_id = ?
          ORDER BY id ASC`,
        [employeeId],
      );
      for (const cd of customDocs) {
        profile.documents.push({
          key: cd.doc_key,
          label: cd.doc_name,
          path: cd.file_path || '',
          docNumber: cd.doc_number || null,
        });
        if (cd.doc_key === 'aadhaar' && !profile.aadharNumber && cd.doc_number) {
          profile.aadharNumber = cd.doc_number;
        }
        if (cd.doc_key === 'pan' && !profile.panNumber && cd.doc_number) {
          profile.panNumber = cd.doc_number;
        }
      }
    } catch {
      // Custom docs table might not exist yet
    }
    return profile;
  }

  async findByEmployeeCode(employeeCode: string): Promise<{ id: number; fullName: string } | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id, full_name FROM hrms_employees WHERE employee_code = ? LIMIT 1`,
      [employeeCode],
    );
    if (!rows.length) return null;
    return { id: Number(rows[0].id), fullName: String(rows[0].full_name) };
  }

  async updateDocument(
    employeeId: number,
    adminId: number | null,
    key: DocumentKey,
    filePath?: string | null,
    docNumber?: string | null,
    label?: string | null,
    addedBy?: number,
  ): Promise<void> {
    const columnMap: Record<string, { fileCol?: string; numCol?: string }> = {
      pan: { fileCol: 'pan_upload', numCol: 'pan' },
      aadhaar: { fileCol: 'aadhar_upload', numCol: 'aadhar_number' },
      resume: { fileCol: 'resume' },
      permanentAddress: { fileCol: 'permanent_address_proof' },
      temporaryAddress: { fileCol: 'temp_address_proof' },
    };

    const target = columnMap[key];
    if (target) {
      if (adminId) {
        const updates: string[] = [];
        const values: (string | null | number)[] = [];

        if (target.fileCol && filePath !== undefined) {
          updates.push(`${target.fileCol} = ?`);
          values.push(filePath || null);
        }
        if (target.numCol && docNumber !== undefined) {
          updates.push(`${target.numCol} = ?`);
          values.push(docNumber ? docNumber.trim() : null);
        }

        if (updates.length > 0) {
          values.push(adminId);
          await this.pool.execute(
            `UPDATE admins SET ${updates.join(', ')} WHERE id = ?`,
            values,
          );
        }
      }

      if (key === 'pan' && docNumber !== undefined) {
        // A different PAN has not been checked yet: its status starts again.
        // pan_status is assigned first, so it compares with the PAN before the change.
        const newPan = docNumber ? docNumber.trim() : null;
        await this.pool.execute(
          `UPDATE hrms_employees SET pan_status = IF(pan <=> ?, pan_status, NULL), pan = ? WHERE id = ?`,
          [newPan, newPan, employeeId],
        );
      }
      return;
    }

    try {
      if (filePath === null && docNumber === null) {
        await this.pool.execute(
          `DELETE FROM hrms_employee_documents WHERE employee_id = ? AND doc_key = ?`,
          [employeeId, key],
        );
      } else {
        const docName = label?.trim() || key;
        await this.pool.execute(
          `INSERT INTO hrms_employee_documents
             (employee_id, doc_key, doc_name, doc_number, file_path, added_by)
           VALUES (?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE
             doc_name = VALUES(doc_name),
             doc_number = VALUES(doc_number),
             file_path = COALESCE(VALUES(file_path), file_path),
             updated_at = CURRENT_TIMESTAMP`,
          [
            employeeId,
            key,
            docName,
            docNumber ? docNumber.trim() : null,
            filePath || null,
            addedBy || employeeId,
          ],
        );
      }
    } catch (err: any) {
      if (err.code === 'ER_NO_SUCH_TABLE') {
        console.warn('hrms_employee_documents table not created yet');
      } else {
        throw err;
      }
    }
  }

  async findDocumentPath(employeeId: number, key: DocumentKey): Promise<string | null> {
    const columnMap: Record<string, string> = {
      pan: 'a.pan_upload',
      aadhaar: 'a.aadhar_upload',
      resume: 'a.resume',
      permanentAddress: 'a.permanent_address_proof',
      temporaryAddress: 'a.temp_address_proof',
    };
    const col = columnMap[key];
    if (col) {
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT ${col} AS doc_path
           FROM hrms_employees e
           JOIN admins a ON a.id = e.admin_id
          WHERE e.id = ?`,
        [employeeId],
      );
      const path = rows[0]?.doc_path as string | null;
      return path ? path.trim() : null;
    }

    try {
      const [rows] = await this.pool.execute<RowDataPacket[]>(
        `SELECT file_path AS doc_path
           FROM hrms_employee_documents
          WHERE employee_id = ? AND doc_key = ?`,
        [employeeId, key],
      );
      const path = rows[0]?.doc_path as string | null;
      return path ? path.trim() : null;
    } catch {
      return null;
    }
  }


  /** Resolves the acting HR employee into an admin_id + display name for ticket audit notes. */
  private async resolveActor(actorEmployeeId?: number): Promise<AutoReassignActor> {
    if (!actorEmployeeId) {
      return { adminId: SYSTEM_ADMIN_ID, name: 'System' };
    }
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT e.admin_id, e.full_name, a.name AS admin_name
         FROM hrms_employees e
         LEFT JOIN admins a ON a.id = e.admin_id
        WHERE e.id = ?
        LIMIT 1`,
      [actorEmployeeId],
    );
    const row = rows[0];
    if (!row) {
      return { adminId: SYSTEM_ADMIN_ID, name: 'System' };
    }
    return {
      adminId: (row.admin_id as number | null) ?? SYSTEM_ADMIN_ID,
      name: String(row.full_name || row.admin_name || 'System').trim() || 'System',
    };
  }

  /**
   * Synchronises the lifecycle status of an employee with the linked admins and
   * customerserviceagents records in the main portal.
   *
   * - active = false: in one transaction sets admins.deleted_at = NOW(),
   *   customerserviceagents.status = 'Inactive', and reassigns open support tickets.
   * - active = true: sets admins.deleted_at = NULL and customerserviceagents.status = 'Active'
   */
  private async syncAdminAccountState(
    adminId: number | null,
    active: boolean,
    actor?: AutoReassignActor,
  ): Promise<void> {
    if (!adminId) return;

    if (active) {
      await this.pool.execute(
        'UPDATE admins SET deleted_at = NULL, updated_at = NOW() WHERE id = ?',
        [adminId],
      );
      await this.pool.execute(
        'UPDATE customerserviceagents csa ' +
        'JOIN admins a ON a.customerserviceagent_id = csa.id ' +
        'SET csa.status = \'Active\', csa.deleted_at = NULL ' +
        'WHERE a.id = ?',
        [adminId],
      );
      return;
    }

    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.execute(
        'UPDATE admins SET deleted_at = NOW(), updated_at = NOW() WHERE id = ? AND deleted_at IS NULL',
        [adminId],
      );
      await conn.execute(
        'UPDATE customerserviceagents csa ' +
        'JOIN admins a ON a.customerserviceagent_id = csa.id ' +
        'SET csa.status = \'Inactive\', csa.deleted_at = COALESCE(csa.deleted_at, NOW()) ' +
        'WHERE a.id = ?',
        [adminId],
      );
      await reassignOpenSupportTickets(conn, { adminId, actor });
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  async updateLoginDisabled(employeeId: number, disabled: boolean, actorEmployeeId?: number): Promise<void> {
    const [empRows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT admin_id FROM hrms_employees WHERE id = ?`,
      [employeeId],
    );
    const adminId = (empRows[0]?.admin_id as number) ?? null;

    await this.pool.execute(
      `UPDATE hrms_employees
          SET is_login_disabled = ?,
              login_disabled_at = CASE WHEN ? = 1 THEN NOW() ELSE NULL END
        WHERE id = ?`,
      [disabled ? 1 : 0, disabled ? 1 : 0, employeeId],
    );

    if (disabled) {
      await this.pool.execute(
        `UPDATE hrms_sessions
            SET revoked_at = NOW(),
                revoked_reason = 'login_disabled_by_admin'
          WHERE employee_id = ? AND revoked_at IS NULL`,
        [employeeId],
      );
      const actor = await this.resolveActor(actorEmployeeId);
      await this.syncAdminAccountState(adminId, false, actor);
    } else {
      await this.syncAdminAccountState(adminId, true);
    }
  }

  async dismissEmployee(employeeId: number, dto: DismissEmployeeDto, actorEmployeeId?: number): Promise<void> {
    const lastWorking = dto.lastWorkingDay ? dto.lastWorkingDay.slice(0, 10) : null;
    const resignation = dto.resignationDate ? dto.resignationDate.slice(0, 10) : null;

    await this.pool.execute(
      `UPDATE hrms_employees
          SET resignation_date = ?,
              resignation_reason = ?,
              is_notice_serving = ?,
              last_working_day = ?,
              date_of_leaving = ?,
              is_rehire_eligible = ?,
              exit_notes = ?
        WHERE id = ?`,
      [
        resignation,
        dto.resignationReason?.trim() || null,
        dto.isNoticeServing ? 1 : 0,
        lastWorking,
        lastWorking,
        dto.isRehireEligible ? 1 : 0,
        dto.exitNotes?.trim() || null,
        employeeId,
      ],
    );

    const [empRows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT admin_id FROM hrms_employees WHERE id = ?`,
      [employeeId],
    );
    const adminId = (empRows[0]?.admin_id as number) ?? null;
    const todayStr = istToday();

    if (!lastWorking || lastWorking <= todayStr) {
      await this.pool.execute(
        `UPDATE hrms_sessions
            SET revoked_at = NOW(),
                revoked_reason = 'employee_dismissed_by_admin'
          WHERE employee_id = ? AND revoked_at IS NULL`,
        [employeeId],
      );
      const actor = await this.resolveActor(actorEmployeeId);
      await this.syncAdminAccountState(adminId, false, actor);
    }
  }

  async rejoinEmployee(employeeId: number, dto: RejoinEmployeeDto, actorEmployeeId: number): Promise<void> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT admin_id, date_of_joining, date_of_leaving, last_working_day, resignation_date,
              resignation_reason, is_notice_serving, is_rehire_eligible, exit_notes,
              is_salary_stopped, salary_stop_reason, is_login_disabled
         FROM hrms_employees
        WHERE id = ?`,
      [employeeId],
    );
    const before = rows[0];
    if (!before) return;

    const newJoining =
      dto.mode === 'new_stint' && dto.rejoinDate ? dto.rejoinDate.slice(0, 10) : before.date_of_joining;

    // One statement, so a half-done rejoin (exit cleared but still locked out,
    // or the reverse) cannot happen.
    await this.pool.execute(
      `UPDATE hrms_employees
          SET date_of_joining = ?,
              date_of_leaving = NULL,
              last_working_day = NULL,
              resignation_date = NULL,
              resignation_reason = NULL,
              is_notice_serving = 0,
              is_rehire_eligible = 1,
              exit_notes = NULL,
              is_salary_stopped = 0,
              salary_stopped_at = NULL,
              salary_stop_reason = NULL,
              is_login_disabled = 0,
              login_disabled_at = NULL
        WHERE id = ?`,
      [newJoining, employeeId],
    );

    // Back into the admin panel and ticket pool the exit took them out of.
    await this.syncAdminAccountState((before.admin_id as number) ?? null, true);

    // The previous stint is not kept anywhere else once the columns are
    // cleared, so this row is its only record.
    const { admin_id: _adminId, ...previous } = before;
    await recordAudit(this.pool, {
      actorEmployeeId,
      action: 'employee.rejoined',
      entityType: 'hrms_employee',
      entityId: employeeId,
      before: previous,
      after: {
        mode: dto.mode,
        date_of_joining: newJoining,
        note: dto.note?.trim() || null,
      },
    });
  }

  async updateSalaryStopped(employeeId: number, stopped: boolean, reason?: string | null): Promise<void> {
    await this.pool.execute(
      `UPDATE hrms_employees
          SET is_salary_stopped = ?,
              salary_stopped_at = CASE WHEN ? = 1 THEN NOW() ELSE NULL END,
              salary_stop_reason = ?
        WHERE id = ?`,
      [
        stopped ? 1 : 0,
        stopped ? 1 : 0,
        stopped ? (reason?.trim() || null) : null,
        employeeId,
      ],
    );
  }

  async updateWorkMode(employeeId: number, workMode: string): Promise<void> {
    await this.pool.execute(
      `UPDATE hrms_employees SET work_mode = ? WHERE id = ?`,
      [workMode, employeeId],
    );
  }

    async updatePersonalDetails(employeeId: number, dto: UpdatePersonalDetailsDto, actorEmployeeId?: number): Promise<void> {
    const [empRows] = await this.pool.execute<any[]>(
      `SELECT id, admin_id FROM hrms_employees WHERE id = ?`,
      [employeeId],
    );
    if (!empRows.length) return;
    const adminId = empRows[0].admin_id;

    const empUpdates: string[] = [];
    const empValues: any[] = [];

    if (dto.employeeCode !== undefined) {
      empUpdates.push(`employee_code = ?`);
      empValues.push(dto.employeeCode?.trim() ? dto.employeeCode.trim().toUpperCase() : null);
    }
    if (dto.fullName !== undefined) {
      empUpdates.push(`full_name = ?`);
      empValues.push(dto.fullName?.trim() || null);
    }
    if (dto.designation !== undefined) {
      empUpdates.push(`designation = ?`);
      empValues.push(dto.designation?.trim() || null);
    }
    if (dto.category !== undefined) {
      empUpdates.push(`category = ?`);
      empValues.push(dto.category?.trim() || null);
    }
    let resolvedDeptId: number | null | undefined = undefined;
    let resolvedDeptName: string | null | undefined = undefined;

    if (dto.newDepartmentName !== undefined && dto.newDepartmentName !== null && dto.newDepartmentName.trim() !== '') {
      const cleanNewDept = dto.newDepartmentName.trim();
      const [existingDept] = await this.pool.query<RowDataPacket[]>(
        `SELECT id, name, is_active FROM departments WHERE LOWER(name) = LOWER(?) LIMIT 1`,
        [cleanNewDept],
      );
      if (existingDept[0]) {
        resolvedDeptId = Number(existingDept[0].id);
        resolvedDeptName = String(existingDept[0].name);
        if (Number(existingDept[0].is_active) === 0) {
          await this.pool.execute(`UPDATE departments SET is_active = 1 WHERE id = ?`, [resolvedDeptId]);
        }
      } else {
        const baseCode = toDepartmentCode(cleanNewDept);
        let uniqueCode = baseCode;
        let suffix = 2;
        while (true) {
          const [dupCode] = await this.pool.query<RowDataPacket[]>(
            `SELECT id FROM departments WHERE UPPER(code) = UPPER(?) LIMIT 1`,
            [uniqueCode],
          );
          if (dupCode.length === 0) break;
          const suffixStr = `_${suffix}`;
          uniqueCode = `${baseCode.slice(0, 50 - suffixStr.length)}${suffixStr}`;
          suffix++;
        }
        const [deptIns] = await this.pool.execute<ResultSetHeader>(
          `INSERT INTO departments (code, name, color, is_active, sort_order) VALUES (?, ?, NULL, 1, 100)`,
          [uniqueCode, cleanNewDept],
        );
        resolvedDeptId = Number(deptIns.insertId);
        resolvedDeptName = cleanNewDept;
      }
    } else if (dto.departmentId !== undefined) {
      if (dto.departmentId === null) {
        resolvedDeptId = null;
        resolvedDeptName = null;
      } else {
        const [deptRows] = await this.pool.query<RowDataPacket[]>(
          `SELECT id, name FROM departments WHERE id = ? LIMIT 1`,
          [dto.departmentId],
        );
        if (!deptRows[0]) {
          throw ApiError.badRequest('Selected department does not exist.');
        }
        resolvedDeptId = Number(deptRows[0].id);
        resolvedDeptName = String(deptRows[0].name);
      }
    } else if (dto.department !== undefined) {
      const cleanDept = dto.department?.trim() || null;
      if (!cleanDept) {
        resolvedDeptId = null;
        resolvedDeptName = null;
      } else {
        const [deptRows] = await this.pool.query<RowDataPacket[]>(
          `SELECT id, name FROM departments WHERE LOWER(name) = LOWER(?) LIMIT 1`,
          [cleanDept],
        );
        if (deptRows[0]) {
          resolvedDeptId = Number(deptRows[0].id);
          resolvedDeptName = String(deptRows[0].name);
        } else {
          resolvedDeptId = null;
          resolvedDeptName = cleanDept;
        }
      }
    }

    if (resolvedDeptId !== undefined || resolvedDeptName !== undefined) {
      empUpdates.push(`department_id = ?`, `department = ?`);
      empValues.push(resolvedDeptId ?? null, resolvedDeptName ?? null);
    }

    let resolvedRoleId: number | null | undefined = undefined;
    let resolvedRoleCode: string | null | undefined = undefined;
    if (dto.roleId !== undefined) {
      if (dto.roleId === null) {
        resolvedRoleId = null;
        resolvedRoleCode = null;
      } else {
        const [roleRows] = await this.pool.query<RowDataPacket[]>(
          `SELECT id, code FROM roles WHERE id = ? LIMIT 1`,
          [dto.roleId],
        );
        if (!roleRows[0]) {
          throw ApiError.badRequest('Selected portal role does not exist.');
        }
        resolvedRoleId = Number(roleRows[0].id);
        resolvedRoleCode = String(roleRows[0].code);
      }
      empUpdates.push(`role_id = ?`);
      empValues.push(resolvedRoleId);
    }

    // Ensure department_roles maps the employee's department + role if both are known
    const effectiveDeptId = resolvedDeptId !== undefined ? resolvedDeptId : null;
    if (effectiveDeptId && resolvedRoleId) {
      await this.pool.execute(
        `INSERT INTO department_roles (department_id, role_id, is_active, sort_order)
         VALUES (?, ?, 1, 100)
         ON DUPLICATE KEY UPDATE is_active = 1`,
        [effectiveDeptId, resolvedRoleId],
      );
    }
    if (dto.email !== undefined) {
      empUpdates.push(`work_email = ?`);
      empValues.push(dto.email?.trim() || null);
    }
    if (dto.mobile !== undefined) {
      empUpdates.push(`phone = ?`);
      empValues.push(dto.mobile?.trim() || null);
    }
    if (dto.dateOfBirth !== undefined) {
      empUpdates.push(`date_of_birth = ?`);
      empValues.push(dto.dateOfBirth?.trim() || null);
    }
    if (dto.pan !== undefined) {
      const newPan = dto.pan?.trim() ? dto.pan.trim().toUpperCase() : null;
      // A different PAN has not been checked yet: its status starts again.
      // Assigned before `pan`, so it compares with the PAN before the change.
      empUpdates.push(`pan_status = IF(pan <=> ?, pan_status, NULL)`);
      empValues.push(newPan);
      empUpdates.push(`pan = ?`);
      empValues.push(newPan);
    }
    if (dto.workLocation !== undefined) {
      empUpdates.push(`work_state = ?`);
      empValues.push(dto.workLocation?.trim() || null);
    }
    if (dto.shiftStart !== undefined) {
      empUpdates.push(`shift_start = ?`);
      const s = dto.shiftStart?.trim() || "10:00:00";
      empValues.push(s.length === 5 ? `${s}:00` : s);
    }
    if (dto.shiftEnd !== undefined) {
      empUpdates.push(`shift_end = ?`);
      const s = dto.shiftEnd?.trim() || "19:00:00";
      empValues.push(s.length === 5 ? `${s}:00` : s);
    }
    if (dto.weeklyOff !== undefined) {
      let daysStr = "";
      if (Array.isArray(dto.weeklyOff)) {
        daysStr = dto.weeklyOff.filter(Boolean).join(",");
      } else if (typeof dto.weeklyOff === "string") {
        daysStr = dto.weeklyOff.trim();
      }
      empUpdates.push(`weekly_off = ?`);
      empValues.push(daysStr || "Sun");
    }
    if (dto.dateOfJoining !== undefined) {
      empUpdates.push(`date_of_joining = ?`);
      empValues.push(dto.dateOfJoining?.trim() || null);
    }
    if (dto.managerId !== undefined) {
      const mId = dto.managerId ? Number(dto.managerId) : null;
      empUpdates.push(`manager_id = ?`);
      empValues.push(mId && mId > 0 ? mId : null);
    }
    if (dto.role !== undefined && dto.role !== null) {
      if (dto.role === "admin") {
        empUpdates.push(`hrms_role = 'admin', is_manager_override = 1`);
      } else if (dto.role === "manager") {
        empUpdates.push(`hrms_role = 'employee', is_manager_override = 1`);
      } else {
        empUpdates.push(`hrms_role = 'employee', is_manager_override = 0`);
      }
    }
    if ((dto as any).leaveBalanceDiff !== undefined && !isNaN(Number((dto as any).leaveBalanceDiff))) {
      const diff = Number((dto as any).leaveBalanceDiff);
      empUpdates.push(`opening_leave = GREATEST(0, ROUND(opening_leave + ?, 1))`);
      empValues.push(diff);
    }

    if (dto.confirmationDate !== undefined) {
      empUpdates.push(`confirmation_date = ?`);
      empValues.push(dto.confirmationDate?.trim() ? dto.confirmationDate.trim().slice(0, 10) : null);
    }
    if (dto.dateOfLeaving !== undefined) {
      const leavingVal = dto.dateOfLeaving?.trim() ? dto.dateOfLeaving.trim().slice(0, 10) : null;
      empUpdates.push(`date_of_leaving = ?`);
      empValues.push(leavingVal);

      if (adminId) {
        const todayStr = istToday();
        if (leavingVal && leavingVal <= todayStr) {
          await this.pool.execute(
            `UPDATE hrms_sessions
                SET revoked_at = NOW(),
                    revoked_reason = 'employee_left'
              WHERE employee_id = ? AND revoked_at IS NULL`,
            [employeeId],
          );
          const actor = await this.resolveActor(actorEmployeeId);
          await this.syncAdminAccountState(adminId, false, actor);
        } else if (!leavingVal || leavingVal > todayStr) {
          const [checkDisabled] = await this.pool.execute<RowDataPacket[]>(
            `SELECT is_login_disabled FROM hrms_employees WHERE id = ?`,
            [employeeId],
          );
          if (!checkDisabled[0]?.is_login_disabled) {
            await this.syncAdminAccountState(adminId, true);
          }
        }
      }
    }
    if (dto.uan !== undefined) {
      empUpdates.push(`uan = ?`);
      empValues.push(dto.uan?.trim() || null);
    }
    if (dto.pfNumber !== undefined) {
      empUpdates.push(`pf_number = ?`);
      empValues.push(dto.pfNumber?.trim() || null);
    }
    if (dto.bankName !== undefined) {
      empUpdates.push(`bank_name = ?`);
      empValues.push(dto.bankName?.trim() || null);
    }
    if (dto.ifscCode !== undefined) {
      empUpdates.push(`ifsc_code = ?`);
      empValues.push(dto.ifscCode?.trim() ? dto.ifscCode.trim().toUpperCase() : null);
    }
    if (dto.accountNo !== undefined) {
      empUpdates.push(`account_no = ?`);
      empValues.push(dto.accountNo?.trim() || null);
    }
    // Emergency contact is written here and nowhere else. `admins` has only a
    // number and no column for the name or the relationship, and this portal
    // does not alter that table — the read COALESCEs over it instead.
    if (dto.emergencyContactName !== undefined) {
      empUpdates.push(`emergency_contact_name = ?`);
      empValues.push(dto.emergencyContactName?.trim() || null);
    }
    if (dto.emergencyContactNumber !== undefined) {
      empUpdates.push(`emergency_contact_number = ?`);
      empValues.push(dto.emergencyContactNumber?.trim() || null);
    }
    if (dto.emergencyContactRelation !== undefined) {
      empUpdates.push(`emergency_contact_relation = ?`);
      empValues.push(dto.emergencyContactRelation?.trim() || null);
    }

    if (empUpdates.length > 0) {
      empUpdates.push(`updated_at = NOW()`);
      empValues.push(employeeId);
      await this.pool.execute(
        `UPDATE hrms_employees SET ${empUpdates.join(', ')} WHERE id = ?`,
        empValues,
      );
    }

    if (adminId) {
      const adminUpdates: string[] = [];
      const adminValues: any[] = [];

      if (dto.fullName !== undefined) {
        adminUpdates.push(`name = ?`);
        adminValues.push(dto.fullName?.trim() || null);
      }
      if (dto.email !== undefined) {
        adminUpdates.push(`email = ?`);
        adminValues.push(dto.email?.trim() || null);
      }
      if (dto.mobile !== undefined) {
        adminUpdates.push(`mobile = ?`);
        adminValues.push(dto.mobile?.trim() || null);
      }
      if (dto.dateOfBirth !== undefined) {
        adminUpdates.push(`date_of_birth = ?`);
        adminValues.push(dto.dateOfBirth?.trim() || null);
      }
      if (dto.pan !== undefined) {
        adminUpdates.push(`pan = ?`);
        adminValues.push(dto.pan?.trim() ? dto.pan.trim().toUpperCase() : null);
      }
      if (dto.aadhar !== undefined) {
        adminUpdates.push(`aadhar_number = ?`);
        adminValues.push(dto.aadhar?.trim() || null);
      }
      if (dto.bankName !== undefined) {
        adminUpdates.push(`bank_name = ?`);
        adminValues.push(dto.bankName?.trim() || null);
      }
      if (dto.ifscCode !== undefined) {
        adminUpdates.push(`ifsc_code = ?`);
        adminValues.push(dto.ifscCode?.trim() ? dto.ifscCode.trim().toUpperCase() : null);
      }
      if (dto.accountNo !== undefined) {
        adminUpdates.push(`account_no = ?`);
        adminValues.push(dto.accountNo?.trim() || null);
      }
      if (resolvedDeptId !== undefined) {
        adminUpdates.push(`department_id = ?`);
        adminValues.push(resolvedDeptId);
      }
      if (resolvedRoleId !== undefined) {
        adminUpdates.push(`role_id = ?`, `role = ?`);
        adminValues.push(resolvedRoleId, resolvedRoleCode ?? null);
      }

      if (adminUpdates.length > 0) {
        adminUpdates.push(`updated_at = NOW()`);
        adminValues.push(adminId);
        await this.pool.execute(
          `UPDATE admins SET ${adminUpdates.join(', ')} WHERE id = ?`,
          adminValues,
        );
      }
    }

    if (dto.pan !== undefined) {
      try {
        await this.pool.execute(
          `UPDATE hrms_employee_documents SET doc_number = ? WHERE employee_id = ? AND doc_key = 'pan'`,
          [dto.pan?.trim() ? dto.pan.trim().toUpperCase() : null, employeeId]
        );
      } catch {}
    }
    if (dto.aadhar !== undefined) {
      try {
        const [res]: any = await this.pool.execute(
          `UPDATE hrms_employee_documents SET doc_number = ? WHERE employee_id = ? AND doc_key = 'aadhaar'`,
          [dto.aadhar?.trim() || null, employeeId]
        );
        if (res && res.affectedRows === 0 && !adminId && dto.aadhar?.trim()) {
          await this.pool.execute(
            `INSERT INTO hrms_employee_documents (employee_id, doc_key, doc_name, doc_number, file_path)
             VALUES (?, 'aadhaar', 'Aadhaar Card', ?, '')`,
            [employeeId, dto.aadhar.trim()]
          );
        }
      } catch {}
    }
  }

async updateEmploymentType(employeeId: number, employmentType: string): Promise<void> {
    await this.pool.execute(
      `UPDATE hrms_employees SET employment_type = ? WHERE id = ?`,
      [employmentType, employeeId],
    );
  }

  async deleteEmployee(employeeId: number, adminId: number | null, actorEmployeeId?: number): Promise<void> {
    await this.pool.execute(
      `UPDATE hrms_employees SET deleted_at = NOW() WHERE id = ?`,
      [employeeId],
    );

    if (adminId) {
      const actor = await this.resolveActor(actorEmployeeId);
      await this.syncAdminAccountState(adminId, false, actor);
    }

    await this.pool.execute(
      `UPDATE hrms_sessions
          SET revoked_at = NOW(),
              revoked_reason = 'employee_deleted_by_admin'
        WHERE employee_id = ? AND revoked_at IS NULL`,
      [employeeId],
    );
  }

  async deactivateExpiredLeavers(): Promise<number> {
    const todayStr = istToday();
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT e.id AS employee_id, e.admin_id
         FROM hrms_employees e
         JOIN admins a ON a.id = e.admin_id
         LEFT JOIN customerserviceagents csa ON csa.id = a.customerserviceagent_id AND csa.deleted_at IS NULL
        WHERE e.deleted_at IS NULL
          AND e.date_of_leaving IS NOT NULL
          AND e.date_of_leaving <= ?
          AND (a.deleted_at IS NULL OR csa.status = 'Active')`,
      [todayStr],
    );

    let processed = 0;
    for (const row of rows) {
      const employeeId = Number(row.employee_id);
      const adminId = row.admin_id ? Number(row.admin_id) : null;
      if (!adminId) continue;

      await this.pool.execute(
        `UPDATE hrms_sessions
            SET revoked_at = NOW(),
                revoked_reason = 'employee_left'
          WHERE employee_id = ? AND revoked_at IS NULL`,
        [employeeId],
      );
      await this.syncAdminAccountState(adminId, false, { adminId: SYSTEM_ADMIN_ID, name: 'System' });
      processed++;
    }
    return processed;
  }

  private mapProfile(row: ProfileRow): ProfileRecord {
    return {
      employeeId: row.employee_id,
      adminId: row.admin_id,
      employeeCode: row.employee_code,
      fullName: row.full_name,
      workEmail: row.work_email,
      designation: row.designation,
      department: row.department,
      departmentId: row.department_id != null ? Number(row.department_id) : null,
      departmentCode: row.department_code ?? null,
      departmentColor: row.department_color ?? null,
      roleId: row.role_id != null ? Number(row.role_id) : null,
      portalRoleCode: row.portal_role_code ?? null,
      portalRoleName: row.portal_role_name ?? null,
      employmentType: (() => {
        const raw = ((row.employment_type as string) || "").toLowerCase();
        if (raw.includes("contract") || Boolean(row.designation && row.designation.toLowerCase().includes("contract")) || Boolean(row.department && row.department.toLowerCase().includes("contract"))) return "Contractor";
        if (raw.includes("probation")) return "Probation";
        return "Employee";
      })(),
      isContractor: ((row.employment_type as string) || "").toLowerCase().includes("contract") ||
        Boolean(row.designation && row.designation.toLowerCase().includes("contract")) ||
        Boolean(row.department && row.department.toLowerCase().includes("contract")),
      category: readEmployeeCategory(row.category),
      workMode: row.work_mode,
      workState: row.work_state,
      shiftStart: row.shift_start.slice(0, 5),
      shiftEnd: row.shift_end.slice(0, 5),
      weeklyOff: row.weekly_off ? row.weekly_off.split(',').filter(Boolean) : [],
      dateOfJoining: row.date_of_joining,
      dateOfLeaving: row.date_of_leaving ? String(row.date_of_leaving).slice(0, 10) : null,
      confirmationDate: row.confirmation_date ? String(row.confirmation_date).slice(0, 10) : null,
      uan: this.text(row.uan),
      pfNumber: this.text(row.pf_number),
      bankName: this.text(row.bank_name),
      ifscCode: this.text(row.ifsc_code),
      accountNo: this.text(row.account_no),
      managerId: row.manager_id,
      managerName: row.manager_name,
      hrmsRole: row.hrms_role,
      isManagerOverride: row.is_manager_override === 1,
      role: row.hrms_role === "admin" ? "admin" : (row.is_manager_override === 1 || row.has_active_reports === 1 ? "manager" : "employee"),
      mobile: this.text(row.mobile),
      personalEmail: this.text(row.personal_email),
      dateOfBirth: this.text(row.date_of_birth),
      emergencyMobile: this.text(row.emergency_mobile),
      emergencyContactName: this.text(row.emergency_contact_name),
      emergencyContactRelation: this.text(row.emergency_contact_relation),
      profileGateExempt: Boolean(row.profile_gate_exempt),
      city: this.text(row.city),
      panNumber: this.text(row.pan_number),
      aadharNumber: this.text(row.aadhar_number),
      linkedinProfile: this.text(row.linkedin_profile),
      documents: this.mapDocuments(row),

      isLoginDisabled: Boolean(row.is_login_disabled),
      loginDisabledAt: row.login_disabled_at ? String(row.login_disabled_at) : null,
      isSalaryStopped: Boolean(row.is_salary_stopped),
      salaryStoppedAt: row.salary_stopped_at ? String(row.salary_stopped_at) : null,
      salaryStopReason: this.text(row.salary_stop_reason ?? null),
      resignationDate: row.resignation_date ? String(row.resignation_date) : null,
      resignationReason: this.text(row.resignation_reason ?? null),
      isNoticeServing: row.is_notice_serving === undefined ? true : Boolean(row.is_notice_serving),
      lastWorkingDay: row.last_working_day ? String(row.last_working_day) : null,
      isRehireEligible: row.is_rehire_eligible === undefined ? true : Boolean(row.is_rehire_eligible),
      exitNotes: this.text(row.exit_notes ?? null),
      deletedAt: row.deleted_at ? String(row.deleted_at) : null,
      homeLocation: toLocation(
        row.home_lat,
        row.home_lng,
        row.home_location_set_at,
        row.home_location_set_by,
        row.home_location_set_by_name,
      ),
      homeLocationEnabled: row.home_location_enabled === null ? true : Boolean(row.home_location_enabled),
      secondLocationEnabled: Boolean(row.second_location_enabled),
      secondLocation: toLocation(
        row.second_lat,
        row.second_lng,
        row.second_location_set_at,
        row.second_location_set_by,
        row.second_location_set_by_name,
      ),
    };
  }

  /**
   * Saves (or, with null, clears) a saved place and stamps who did it.
   * The time is the database clock's — NOW() — never this process's.
   */
  async saveLocation(
    employeeId: number,
    slot: LocationSlot,
    point: { lat: number; lng: number } | null,
    setBy: number,
  ): Promise<void> {
    const c = SLOT_COLUMNS[slot];
    await this.pool.execute(
      point
        ? `UPDATE hrms_employees
              SET ${c.lat} = ?, ${c.lng} = ?, ${c.at} = NOW(), ${c.by} = ?, updated_at = NOW()
            WHERE id = ?`
        : `UPDATE hrms_employees
              SET ${c.lat} = NULL, ${c.lng} = NULL, ${c.at} = NULL, ${c.by} = NULL, updated_at = NOW()
            WHERE id = ?`,
      point ? [point.lat, point.lng, setBy, employeeId] : [employeeId],
    );
  }

  /** HR's two on/off switches. The saved coordinates are kept either way. */
  async setLocationsEnabled(employeeId: number, homeEnabled: boolean, secondEnabled: boolean): Promise<void> {
    await this.pool.execute(
      `UPDATE hrms_employees
          SET home_location_enabled = ?, second_location_enabled = ?, updated_at = NOW()
        WHERE id = ?`,
      [homeEnabled ? 1 : 0, secondEnabled ? 1 : 0, employeeId],
    );
  }

  async findHomeLocationStatus(
    employeeId: number,
  ): Promise<{ workMode: string | null; saved: boolean; enabled: boolean } | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT work_mode, home_lat IS NOT NULL AS saved, home_location_enabled AS enabled
         FROM hrms_employees WHERE id = ?`,
      [employeeId],
    );
    const row = rows[0];
    return row
      ? { workMode: row.work_mode, saved: Boolean(row.saved), enabled: row.enabled === null || Boolean(row.enabled) }
      : null;
  }

  private mapDocuments(row: ProfileRow): ProfileDocument[] {
    const documents: ProfileDocument[] = [];
    for (const { key, label, column, numberColumn } of DOCUMENT_COLUMNS) {
      const path = this.text(row[column] as string | null);
      const docNumber = numberColumn ? this.text(row[numberColumn] as string | null) : null;
      if (path || docNumber) {
        documents.push({
          key,
          label,
          path: path || '',
          docNumber: docNumber || null,
        });
      }
    }
    return documents;
  }

  private text(value: any): string | null {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) {
      const y = value.getFullYear();
      const m = String(value.getMonth() + 1).padStart(2, "0");
      const d = String(value.getDate()).padStart(2, "0");
      return `${y}-${m}-${d}`;
    }
    const trimmed = String(value).trim();
    return trimmed === '' ? null : trimmed;
  }
}
