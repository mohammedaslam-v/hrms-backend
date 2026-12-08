import {
  CreateDepartmentDto,
  Department,
  DepartmentSummary,
  RoleOption,
  UpdateDepartmentDto,
} from './departments.model';

export interface IDepartmentsRepository {
  findAll(includeInactive?: boolean): Promise<Department[]>;
  findSummaries(includeInactive?: boolean): Promise<DepartmentSummary[]>;
  findAllRoles(includeInactive?: boolean): Promise<RoleOption[]>;
  findById(id: number): Promise<Department | null>;
  findByName(name: string): Promise<DepartmentSummary | null>;
  findByCode(code: string): Promise<DepartmentSummary | null>;
  findRoleById(roleId: number): Promise<RoleOption | null>;
  create(dto: CreateDepartmentDto & { code: string }): Promise<Department>;
  update(id: number, dto: UpdateDepartmentDto): Promise<Department | null>;
  reassign(
    sourceId: number,
    targetDepartmentId: number | null,
    deleteSource: boolean,
  ): Promise<{ movedEmployees: number; movedAdmins: number; deleted: boolean }>;
  delete(id: number, reassignToId?: number | null): Promise<boolean>;
}
