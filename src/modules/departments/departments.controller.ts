import { RequestHandler } from 'express';
import { AuthenticatedRequest } from '../../middlewares/auth.middleware';
import { ApiError } from '../../utils/api-error';
import { asyncHandler } from '../../utils/async-handler';
import { IDepartmentsService } from './departments.service.interface';

export class DepartmentsController {
  constructor(private readonly service: IDepartmentsService) {}

  getAll: RequestHandler = asyncHandler(async (req, res) => {
    const includeInactive = req.query.includeInactive === 'true' || req.query.includeInactive === '1';
    const departments = await this.service.getAll(includeInactive);
    res.json({ success: true, data: departments });
  });

  getAllRoles: RequestHandler = asyncHandler(async (req, res) => {
    const includeInactive = req.query.includeInactive === 'true' || req.query.includeInactive === '1';
    const roles = await this.service.getAllRoles(includeInactive);
    res.json({ success: true, data: roles });
  });

  getById: RequestHandler = asyncHandler(async (req, res) => {
    const id = this.parseId(req.params.id);
    const department = await this.service.getById(id);
    res.json({ success: true, data: department });
  });

  create: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const department = await this.service.create(employeeId, req.body ?? {});
    res.status(201).json({
      success: true,
      data: department,
      message: `Department "${department.name}" created successfully.`,
    });
  });

  update: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const id = this.parseId(req.params.id);
    const department = await this.service.update(employeeId, id, req.body ?? {});
    res.json({
      success: true,
      data: department,
      message: `Department "${department.name}" updated successfully.`,
    });
  });

  reassign: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const id = this.parseId(req.params.id);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawTarget = body.targetDepartmentId;
    const targetDepartmentId =
      rawTarget === null || rawTarget === undefined || rawTarget === ''
        ? null
        : this.parseId(String(rawTarget), 'targetDepartmentId');

    const result = await this.service.reassign(employeeId, id, {
      targetDepartmentId,
      deleteSource: Boolean(body.deleteSource),
    });

    res.json({
      success: true,
      data: result,
      message: `Reassigned ${result.movedEmployees} employee(s) and ${result.movedAdmins} admin(s).`,
    });
  });

  delete: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const id = this.parseId(req.params.id);

    let reassignToId: number | null | undefined;
    if (req.query.reassignTo !== undefined) {
      const raw = String(req.query.reassignTo).trim();
      reassignToId = raw === '' || raw === 'null' ? null : this.parseId(raw, 'reassignTo');
    }

    await this.service.delete(employeeId, id, reassignToId);
    res.json({
      success: true,
      message: 'Department deleted successfully.',
    });
  });

  private parseId(raw: string | string[] | undefined, field = 'id'): number {
    if (typeof raw !== 'string') {
      throw ApiError.badRequest(`${field} must be a positive integer`);
    }
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) {
      throw ApiError.badRequest(`${field} must be a positive integer`);
    }
    return id;
  }
}
