import {
  CreateDepartmentDto,
  Department,
  ReassignDepartmentDto,
  RoleOption,
  UpdateDepartmentDto,
} from './departments.model';

export interface IDepartmentsService {
  getAll(includeInactive?: boolean): Promise<Department[]>;
  getAllRoles(includeInactive?: boolean): Promise<RoleOption[]>;
  getById(id: number): Promise<Department>;
  create(viewerId: number, dto: CreateDepartmentDto): Promise<Department>;
  update(viewerId: number, id: number, dto: UpdateDepartmentDto): Promise<Department>;
  reassign(
    viewerId: number,
    id: number,
    dto: ReassignDepartmentDto,
  ): Promise<{ movedEmployees: number; movedAdmins: number; deleted: boolean }>;
  delete(viewerId: number, id: number, reassignToId?: number | null): Promise<void>;
}
