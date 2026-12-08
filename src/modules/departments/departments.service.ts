import { ApiError } from '../../utils/api-error';
import { IAuthService } from '../auth/auth.service.interface';
import {
  CreateDepartmentDto,
  Department,
  ReassignDepartmentDto,
  RoleOption,
  toDepartmentCode,
  UpdateDepartmentDto,
} from './departments.model';
import { IDepartmentsRepository } from './departments.repository.interface';
import { IDepartmentsService } from './departments.service.interface';

export class DepartmentsService implements IDepartmentsService {
  constructor(
    private readonly repository: IDepartmentsRepository,
    private readonly authService: IAuthService,
  ) {}

  private async assertAdmin(viewerId: number): Promise<void> {
    const viewer = await this.authService.getCurrentEmployee(viewerId);
    if (!viewer.tiers.includes('admin')) {
      throw ApiError.forbidden('Only administrators can manage departments.');
    }
  }

  async getAll(includeInactive = false): Promise<Department[]> {
    return this.repository.findAll(includeInactive);
  }

  async getAllRoles(includeInactive = false): Promise<RoleOption[]> {
    return this.repository.findAllRoles(includeInactive);
  }

  async getById(id: number): Promise<Department> {
    const department = await this.repository.findById(id);
    if (!department) {
      throw ApiError.notFound('Department not found.');
    }
    return department;
  }

  async create(viewerId: number, dto: CreateDepartmentDto): Promise<Department> {
    await this.assertAdmin(viewerId);

    const name = dto.name?.trim();
    if (!name) {
      throw ApiError.badRequest('Department name is required.');
    }

    const existingName = await this.repository.findByName(name);
    if (existingName) {
      throw ApiError.conflict(`Department "${existingName.name}" already exists.`);
    }

    const code = dto.code?.trim() ? toDepartmentCode(dto.code) : toDepartmentCode(name);
    if (dto.code?.trim()) {
      const existingCode = await this.repository.findByCode(code);
      if (existingCode) {
        throw ApiError.conflict(`Department code "${code}" is already in use.`);
      }
    }

    const color = dto.color?.trim() || null;
    if (color && !/^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/.test(color)) {
      throw ApiError.badRequest('Color must be a valid hex value (e.g. #3777FF).');
    }

    return this.repository.create({
      name,
      code,
      color,
      isActive: dto.isActive ?? true,
      sortOrder: dto.sortOrder ?? 100,
      roleIds: dto.roleIds,
    });
  }

  async update(viewerId: number, id: number, dto: UpdateDepartmentDto): Promise<Department> {
    await this.assertAdmin(viewerId);

    const existing = await this.repository.findById(id);
    if (!existing) {
      throw ApiError.notFound('Department not found.');
    }

    const updates: UpdateDepartmentDto = {};

    if (dto.name !== undefined) {
      const name = dto.name.trim();
      if (!name) {
        throw ApiError.badRequest('Department name cannot be empty.');
      }
      const dup = await this.repository.findByName(name);
      if (dup && dup.id !== id) {
        throw ApiError.conflict(`Department "${dup.name}" already exists.`);
      }
      updates.name = name;
    }

    if (dto.color !== undefined) {
      const color = dto.color ? dto.color.trim() : null;
      if (color && !/^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/.test(color)) {
        throw ApiError.badRequest('Color must be a valid hex value (e.g. #3777FF).');
      }
      updates.color = color;
    }

    if (dto.isActive !== undefined) {
      updates.isActive = Boolean(dto.isActive);
    }

    if (dto.sortOrder !== undefined) {
      const parsed = Number(dto.sortOrder);
      if (!Number.isFinite(parsed)) {
        throw ApiError.badRequest('Sort order must be a valid number.');
      }
      updates.sortOrder = Math.trunc(parsed);
    }

    if (dto.roleIds !== undefined) {
      if (!Array.isArray(dto.roleIds)) {
        throw ApiError.badRequest('roleIds must be an array of role IDs.');
      }
      updates.roleIds = dto.roleIds;
    }

    const updated = await this.repository.update(id, updates);
    if (!updated) {
      throw ApiError.notFound('Department not found.');
    }
    return updated;
  }

  async reassign(
    viewerId: number,
    id: number,
    dto: ReassignDepartmentDto,
  ): Promise<{ movedEmployees: number; movedAdmins: number; deleted: boolean }> {
    await this.assertAdmin(viewerId);

    const source = await this.repository.findById(id);
    if (!source) {
      throw ApiError.notFound('Source department not found.');
    }

    if (dto.targetDepartmentId !== null && dto.targetDepartmentId === id) {
      throw ApiError.badRequest('Target department cannot be the same as the source department.');
    }

    return this.repository.reassign(id, dto.targetDepartmentId, Boolean(dto.deleteSource));
  }

  async delete(viewerId: number, id: number, reassignToId?: number | null): Promise<void> {
    await this.assertAdmin(viewerId);

    const existing = await this.repository.findById(id);
    if (!existing) {
      throw ApiError.notFound('Department not found.');
    }

    if (reassignToId !== undefined && reassignToId !== null && reassignToId === id) {
      throw ApiError.badRequest('Cannot reassign to the same department being deleted.');
    }

    const deleted = await this.repository.delete(id, reassignToId);
    if (!deleted) {
      throw ApiError.notFound('Department not found.');
    }
  }
}
