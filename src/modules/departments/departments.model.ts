export interface RoleOption {
  id: number;
  code: string;
  name: string;
  isAccessLevel: boolean;
  isActive: boolean;
  sortOrder: number;
}

export interface DepartmentRoleMapping {
  id: number;
  departmentId: number;
  roleId: number;
  roleCode: string;
  roleName: string;
  isAccessLevel: boolean;
  isActive: boolean;
  sortOrder: number;
}

export interface Department {
  id: number;
  code: string;
  name: string;
  color: string | null;
  isActive: boolean;
  sortOrder: number;
  employeeCount: number;
  adminCount: number;
  roles: DepartmentRoleMapping[];
  createdAt: string;
  updatedAt: string | null;
}

export interface DepartmentSummary {
  id: number;
  code: string;
  name: string;
  color: string | null;
  isActive: boolean;
  sortOrder: number;
}

export interface CreateDepartmentDto {
  name: string;
  code?: string;
  color?: string | null;
  isActive?: boolean;
  sortOrder?: number;
  roleIds?: number[];
}

export interface UpdateDepartmentDto {
  name?: string;
  color?: string | null;
  isActive?: boolean;
  sortOrder?: number;
  roleIds?: number[];
}

export interface ReassignDepartmentDto {
  targetDepartmentId: number | null;
  deleteSource?: boolean;
}

/**
 * Generates an immutable uppercase code slug from a human-readable department name.
 * Used when HR creates a new department via CRUD or inline from Add Employee.
 */
export function toDepartmentCode(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
  return (cleaned || 'DEPT').slice(0, 50);
}
