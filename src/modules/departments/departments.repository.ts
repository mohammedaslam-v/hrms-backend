import { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { ApiError } from '../../utils/api-error';
import {
  CreateDepartmentDto,
  Department,
  DepartmentRoleMapping,
  DepartmentSummary,
  RoleOption,
  toDepartmentCode,
  UpdateDepartmentDto,
} from './departments.model';
import { IDepartmentsRepository } from './departments.repository.interface';

interface DepartmentRow extends RowDataPacket {
  id: number;
  code: string;
  name: string;
  color: string | null;
  is_active: number;
  sort_order: number;
  employee_count: number;
  admin_count: number;
  created_at: string;
  updated_at: string | null;
}

interface DepartmentSummaryRow extends RowDataPacket {
  id: number;
  code: string;
  name: string;
  color: string | null;
  is_active: number;
  sort_order: number;
}

interface RoleRow extends RowDataPacket {
  id: number;
  code: string;
  name: string;
  is_access_level: number;
  is_active: number;
  sort_order: number;
}

interface DepartmentRoleRow extends RowDataPacket {
  id: number;
  department_id: number;
  role_id: number;
  role_code: string;
  role_name: string;
  is_access_level: number;
  is_active: number;
  sort_order: number;
}

interface CountRow extends RowDataPacket {
  cnt: number;
}

function mapRoleRow(row: RoleRow): RoleOption {
  return {
    id: Number(row.id),
    code: String(row.code),
    name: String(row.name),
    isAccessLevel: Number(row.is_access_level) === 1,
    isActive: Number(row.is_active) === 1,
    sortOrder: Number(row.sort_order) || 0,
  };
}

function mapSummaryRow(row: DepartmentSummaryRow): DepartmentSummary {
  return {
    id: Number(row.id),
    code: String(row.code),
    name: String(row.name),
    color: row.color ? String(row.color) : null,
    isActive: Number(row.is_active) === 1,
    sortOrder: Number(row.sort_order) || 0,
  };
}

export class DepartmentsRepository implements IDepartmentsRepository {
  constructor(private readonly pool: Pool) {}

  private async loadRolesForDepartments(
    deptIds: number[],
    includeInactive = true,
  ): Promise<Map<number, DepartmentRoleMapping[]>> {
    const byDept = new Map<number, DepartmentRoleMapping[]>();
    if (deptIds.length === 0) return byDept;

    const activeFilter = includeInactive ? '' : 'AND dr.is_active = 1 AND r.is_active = 1';
    const placeholders = deptIds.map(() => '?').join(', ');
    const [rows] = await this.pool.query<DepartmentRoleRow[]>(
      `SELECT dr.id,
              dr.department_id,
              dr.role_id,
              r.code AS role_code,
              r.name AS role_name,
              r.is_access_level,
              dr.is_active,
              dr.sort_order
         FROM department_roles dr
         JOIN roles r ON r.id = dr.role_id
        WHERE dr.department_id IN (${placeholders})
          ${activeFilter}
        ORDER BY dr.sort_order ASC, r.sort_order ASC, r.id ASC`,
      deptIds,
    );

    for (const r of rows) {
      const deptId = Number(r.department_id);
      const list = byDept.get(deptId) ?? [];
      list.push({
        id: Number(r.id),
        departmentId: deptId,
        roleId: Number(r.role_id),
        roleCode: String(r.role_code),
        roleName: String(r.role_name),
        isAccessLevel: Number(r.is_access_level) === 1,
        isActive: Number(r.is_active) === 1,
        sortOrder: Number(r.sort_order) || 0,
      });
      byDept.set(deptId, list);
    }
    return byDept;
  }

  private async syncDepartmentRoles(
    conn: PoolConnection,
    departmentId: number,
    roleIds: number[],
  ): Promise<void> {
    const uniqueRoleIds = Array.from(new Set(roleIds.map((id) => Number(id)).filter((id) => id > 0)));

    if (uniqueRoleIds.length > 0) {
      const placeholders = uniqueRoleIds.map(() => '?').join(', ');
      const [validRows] = await conn.query<RowDataPacket[]>(
        `SELECT id, sort_order FROM roles WHERE id IN (${placeholders})`,
        uniqueRoleIds,
      );
      if (validRows.length !== uniqueRoleIds.length) {
        throw ApiError.badRequest('One or more selected roles do not exist.');
      }

      const sortById = new Map<number, number>();
      for (const r of validRows) {
        sortById.set(Number(r.id), Number(r.sort_order) || 0);
      }

      await conn.execute(
        `DELETE FROM department_roles
          WHERE department_id = ?
            AND role_id NOT IN (${placeholders})`,
        [departmentId, ...uniqueRoleIds],
      );

      for (let i = 0; i < uniqueRoleIds.length; i++) {
        const roleId = uniqueRoleIds[i];
        const sortOrder = sortById.get(roleId) ?? (i + 1) * 10;
        await conn.execute(
          `INSERT INTO department_roles (department_id, role_id, is_active, sort_order)
           VALUES (?, ?, 1, ?)
           ON DUPLICATE KEY UPDATE is_active = 1, sort_order = VALUES(sort_order)`,
          [departmentId, roleId, sortOrder],
        );
      }
    } else {
      await conn.execute(`DELETE FROM department_roles WHERE department_id = ?`, [departmentId]);
    }
  }

  async findAll(includeInactive = true): Promise<Department[]> {
    const whereClause = includeInactive ? '' : 'WHERE d.is_active = 1';
    const [rows] = await this.pool.query<DepartmentRow[]>(
      `SELECT d.id,
              d.code,
              d.name,
              d.color,
              d.is_active,
              d.sort_order,
              DATE_FORMAT(d.created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
              DATE_FORMAT(d.updated_at, '%Y-%m-%d %H:%i:%s') AS updated_at,
              (SELECT COUNT(*) FROM hrms_employees e
                WHERE e.department_id = d.id AND e.deleted_at IS NULL) AS employee_count,
              (SELECT COUNT(*) FROM admins a
                WHERE a.department_id = d.id AND a.deleted_at IS NULL) AS admin_count
         FROM departments d
         ${whereClause}
        ORDER BY d.sort_order ASC, d.name ASC, d.id ASC`,
    );

    const ids = rows.map((r) => Number(r.id));
    const rolesByDept = await this.loadRolesForDepartments(ids, includeInactive);

    return rows.map((row) => ({
      id: Number(row.id),
      code: String(row.code),
      name: String(row.name),
      color: row.color ? String(row.color) : null,
      isActive: Number(row.is_active) === 1,
      sortOrder: Number(row.sort_order) || 0,
      employeeCount: Number(row.employee_count) || 0,
      adminCount: Number(row.admin_count) || 0,
      roles: rolesByDept.get(Number(row.id)) ?? [],
      createdAt: String(row.created_at),
      updatedAt: row.updated_at ? String(row.updated_at) : null,
    }));
  }

  async findSummaries(includeInactive = false): Promise<DepartmentSummary[]> {
    const whereClause = includeInactive ? '' : 'WHERE is_active = 1';
    const [rows] = await this.pool.query<DepartmentSummaryRow[]>(
      `SELECT id, code, name, color, is_active, sort_order
         FROM departments
         ${whereClause}
        ORDER BY sort_order ASC, name ASC, id ASC`,
    );
    return rows.map(mapSummaryRow);
  }

  async findAllRoles(includeInactive = false): Promise<RoleOption[]> {
    const whereClause = includeInactive ? '' : 'WHERE is_active = 1';
    const [rows] = await this.pool.query<RoleRow[]>(
      `SELECT id, code, name, is_access_level, is_active, sort_order
         FROM roles
         ${whereClause}
        ORDER BY sort_order ASC, id ASC`,
    );
    return rows.map(mapRoleRow);
  }

  async findById(id: number): Promise<Department | null> {
    const [rows] = await this.pool.execute<DepartmentRow[]>(
      `SELECT d.id,
              d.code,
              d.name,
              d.color,
              d.is_active,
              d.sort_order,
              DATE_FORMAT(d.created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
              DATE_FORMAT(d.updated_at, '%Y-%m-%d %H:%i:%s') AS updated_at,
              (SELECT COUNT(*) FROM hrms_employees e
                WHERE e.department_id = d.id AND e.deleted_at IS NULL) AS employee_count,
              (SELECT COUNT(*) FROM admins a
                WHERE a.department_id = d.id AND a.deleted_at IS NULL) AS admin_count
         FROM departments d
        WHERE d.id = ?
        LIMIT 1`,
      [id],
    );
    const row = rows[0];
    if (!row) return null;

    const rolesByDept = await this.loadRolesForDepartments([Number(row.id)], true);
    return {
      id: Number(row.id),
      code: String(row.code),
      name: String(row.name),
      color: row.color ? String(row.color) : null,
      isActive: Number(row.is_active) === 1,
      sortOrder: Number(row.sort_order) || 0,
      employeeCount: Number(row.employee_count) || 0,
      adminCount: Number(row.admin_count) || 0,
      roles: rolesByDept.get(Number(row.id)) ?? [],
      createdAt: String(row.created_at),
      updatedAt: row.updated_at ? String(row.updated_at) : null,
    };
  }

  async findByName(name: string): Promise<DepartmentSummary | null> {
    const [rows] = await this.pool.execute<DepartmentSummaryRow[]>(
      `SELECT id, code, name, color, is_active, sort_order
         FROM departments
        WHERE LOWER(name) = LOWER(?)
        LIMIT 1`,
      [name.trim()],
    );
    return rows[0] ? mapSummaryRow(rows[0]) : null;
  }

  async findByCode(code: string): Promise<DepartmentSummary | null> {
    const [rows] = await this.pool.execute<DepartmentSummaryRow[]>(
      `SELECT id, code, name, color, is_active, sort_order
         FROM departments
        WHERE UPPER(code) = UPPER(?)
        LIMIT 1`,
      [code.trim()],
    );
    return rows[0] ? mapSummaryRow(rows[0]) : null;
  }

  async findRoleById(roleId: number): Promise<RoleOption | null> {
    const [rows] = await this.pool.execute<RoleRow[]>(
      `SELECT id, code, name, is_access_level, is_active, sort_order
         FROM roles
        WHERE id = ?
        LIMIT 1`,
      [roleId],
    );
    return rows[0] ? mapRoleRow(rows[0]) : null;
  }

  private async ensureUniqueCode(conn: PoolConnection, desiredCode: string): Promise<string> {
    const base = toDepartmentCode(desiredCode);
    let candidate = base;
    let suffix = 2;
    while (true) {
      const [rows] = await conn.query<RowDataPacket[]>(
        `SELECT id FROM departments WHERE UPPER(code) = UPPER(?) LIMIT 1`,
        [candidate],
      );
      if (rows.length === 0) return candidate;
      const suffixStr = `_${suffix}`;
      candidate = `${base.slice(0, 50 - suffixStr.length)}${suffixStr}`;
      suffix++;
    }
  }

  async create(dto: CreateDepartmentDto & { code: string }): Promise<Department> {
    const conn = await this.pool.getConnection();
    await conn.beginTransaction();
    try {
      const uniqueCode = await this.ensureUniqueCode(conn, dto.code);
      const [result] = await conn.execute<ResultSetHeader>(
        `INSERT INTO departments (code, name, color, is_active, sort_order)
         VALUES (?, ?, ?, ?, ?)`,
        [
          uniqueCode,
          dto.name.trim(),
          dto.color ?? null,
          dto.isActive === false ? 0 : 1,
          dto.sortOrder ?? 100,
        ],
      );
      const newId = Number(result.insertId);

      if (dto.roleIds !== undefined) {
        await this.syncDepartmentRoles(conn, newId, dto.roleIds);
      } else {
        // Every new department gets the baseline 'Admin' role mapping if none specified.
        const [adminRole] = await conn.query<RowDataPacket[]>(
          `SELECT id FROM roles WHERE code = 'Admin' LIMIT 1`,
        );
        if (adminRole[0]) {
          await this.syncDepartmentRoles(conn, newId, [Number(adminRole[0].id)]);
        }
      }

      await conn.commit();
      const created = await this.findById(newId);
      if (!created) {
        throw new Error(`Department ${newId} not found after insert`);
      }
      return created;
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }

  async update(id: number, dto: UpdateDepartmentDto): Promise<Department | null> {
    const conn = await this.pool.getConnection();
    await conn.beginTransaction();
    try {
      const assignments: string[] = [];
      const values: Array<string | number | null> = [];

      if (dto.name !== undefined) {
        assignments.push('name = ?');
        values.push(dto.name.trim());
      }
      if (dto.color !== undefined) {
        assignments.push('color = ?');
        values.push(dto.color ? dto.color.trim() : null);
      }
      if (dto.isActive !== undefined) {
        assignments.push('is_active = ?');
        values.push(dto.isActive ? 1 : 0);
      }
      if (dto.sortOrder !== undefined) {
        assignments.push('sort_order = ?');
        values.push(dto.sortOrder);
      }

      if (assignments.length > 0) {
        values.push(id);
        await conn.execute<ResultSetHeader>(
          `UPDATE departments SET ${assignments.join(', ')} WHERE id = ?`,
          values,
        );
      }

      if (dto.roleIds !== undefined) {
        await this.syncDepartmentRoles(conn, id, dto.roleIds);
      }

      await conn.commit();
      return this.findById(id);
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }

  async reassign(
    sourceId: number,
    targetDepartmentId: number | null,
    deleteSource: boolean,
  ): Promise<{ movedEmployees: number; movedAdmins: number; deleted: boolean }> {
    const conn = await this.pool.getConnection();
    await conn.beginTransaction();
    try {
      if (targetDepartmentId !== null) {
        const [targetRows] = await conn.query<RowDataPacket[]>(
          `SELECT id FROM departments WHERE id = ? LIMIT 1`,
          [targetDepartmentId],
        );
        if (targetRows.length === 0) {
          throw ApiError.notFound('Target department not found.');
        }
      }

      const [empRes] = await conn.execute<ResultSetHeader>(
        `UPDATE hrms_employees SET department_id = ? WHERE department_id = ?`,
        [targetDepartmentId, sourceId],
      );
      const [admRes] = await conn.execute<ResultSetHeader>(
        `UPDATE admins SET department_id = ? WHERE department_id = ?`,
        [targetDepartmentId, sourceId],
      );

      let deleted = false;
      if (deleteSource) {
        await conn.execute(`DELETE FROM department_roles WHERE department_id = ?`, [sourceId]);
        const [delRes] = await conn.execute<ResultSetHeader>(
          `DELETE FROM departments WHERE id = ?`,
          [sourceId],
        );
        deleted = delRes.affectedRows > 0;
      }

      await conn.commit();
      return {
        movedEmployees: empRes.affectedRows,
        movedAdmins: admRes.affectedRows,
        deleted,
      };
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }

  async delete(id: number, reassignToId?: number | null): Promise<boolean> {
    if (reassignToId !== undefined) {
      const result = await this.reassign(id, reassignToId, true);
      return result.deleted;
    }

    const [empCounts] = await this.pool.query<CountRow[]>(
      `SELECT COUNT(*) AS cnt FROM hrms_employees WHERE department_id = ?`,
      [id],
    );
    const [adminCounts] = await this.pool.query<CountRow[]>(
      `SELECT COUNT(*) AS cnt FROM admins WHERE department_id = ?`,
      [id],
    );

    const empCnt = Number(empCounts[0]?.cnt) || 0;
    const adminCnt = Number(adminCounts[0]?.cnt) || 0;

    if (empCnt > 0 || adminCnt > 0) {
      throw ApiError.conflict(
        `Cannot delete this department because ${empCnt} employee(s) and ${adminCnt} admin(s) are assigned to it. Reassign them or deactivate the department instead.`,
      );
    }

    const conn = await this.pool.getConnection();
    await conn.beginTransaction();
    try {
      await conn.execute(`DELETE FROM department_roles WHERE department_id = ?`, [id]);
      const [res] = await conn.execute<ResultSetHeader>(
        `DELETE FROM departments WHERE id = ?`,
        [id],
      );
      await conn.commit();
      return res.affectedRows > 0;
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }
}
