import { RequestHandler } from 'express';
import { IProfileService } from './profile.service.interface';
import { AuthenticatedRequest } from '../../middlewares/auth.middleware';
import { ApiError } from '../../utils/api-error';
import { asyncHandler } from '../../utils/async-handler';
import { DismissEmployeeDto, RejoinEmployeeDto, DocumentKey, SaveDocumentDto, ToggleSalaryDto } from './profile.model';

export class ProfileController {
  constructor(private readonly profileService: IProfileService) {}

  kickPendingExits(): void {
    this.profileService.kickPendingExits?.();
  }

  getMine: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    res.json({ success: true, data: await this.profileService.getProfile(employeeId, employeeId) });
  });

  getOne: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const subjectId = this.readId(req.params.id);
    res.json({ success: true, data: await this.profileService.getProfile(employeeId, subjectId) });
  });

  saveDocument: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const subjectId = req.params.id ? this.readId(req.params.id) : employeeId;
    const body = (req.body ?? {}) as SaveDocumentDto;

    const saved = await this.profileService.saveDocument(employeeId, subjectId, body);
    res.json({ success: true, data: saved });
  });

  deleteDocument: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const subjectId = req.params.id ? this.readId(req.params.id) : employeeId;
    const key = req.params.key as DocumentKey;

    await this.profileService.deleteDocument(employeeId, subjectId, key);
    res.json({ success: true, message: 'Document deleted successfully.' });
  });

  downloadDocument: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const subjectId = req.params.id ? this.readId(req.params.id) : employeeId;
    const key = req.params.key as DocumentKey;

    const file = await this.profileService.getDocumentFile(employeeId, subjectId, key);
    if (file.kind === 'redirect') {
      return res.redirect(file.url);
    }

    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `inline; filename="${file.filename}"`);
    res.send(file.buffer);
  });

  toggleLogin: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const subjectId = this.readId(req.params.id);
    const disabled = Boolean(req.body?.disabled);

    const result = await this.profileService.toggleLogin(employeeId, subjectId, disabled);
    res.json({
      success: true,
      message: disabled ? 'Employee login has been disabled.' : 'Employee login has been enabled.',
      data: result,
    });
  });

  dismissEmployee: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const subjectId = this.readId(req.params.id);
    const body = (req.body ?? {}) as DismissEmployeeDto;

    if (!body.lastWorkingDay) {
      throw ApiError.badRequest('Last working day is required.');
    }

    await this.profileService.dismissEmployee(employeeId, subjectId, body);
    res.json({
      success: true,
      message: 'Employee exit details recorded successfully.',
    });
  });

  rejoinEmployee: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const subjectId = this.readId(req.params.id);
    const body = (req.body ?? {}) as RejoinEmployeeDto;

    const result = await this.profileService.rejoinEmployee(employeeId, subjectId, body);
    res.json({
      success: true,
      message: 'Employee rejoined. Login and salary are active again.',
      data: result,
    });
  });

  toggleSalary: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const subjectId = this.readId(req.params.id);
    const body = (req.body ?? {}) as ToggleSalaryDto;

    const result = await this.profileService.toggleSalary(employeeId, subjectId, body);
    res.json({
      success: true,
      message: body.stopped ? 'Salary disbursement stopped.' : 'Salary disbursement resumed.',
      data: result,
    });
  });

  /** GET /profile/me/home-location — drives the "save your home location" reminder. */
  getHomeLocationStatus: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    res.json({ success: true, data: await this.profileService.getHomeLocationStatus(employeeId) });
  });

  /** GET /profile/:id/locations — admin only, checked in the service. */
  getLocations: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const subjectId = this.readId(req.params.id);
    res.json({ success: true, data: await this.profileService.getLocations(employeeId, subjectId) });
  });

  /** PUT /profile/:id/locations { homeEnabled, home, secondEnabled, second } — admin only. */
  saveLocations: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const subjectId = this.readId(req.params.id);
    const body = req.body ?? {};
    if (typeof body.homeEnabled !== 'boolean' || typeof body.secondEnabled !== 'boolean') {
      throw ApiError.badRequest('homeEnabled and secondEnabled must be true or false.');
    }
    const point = (p: unknown) =>
      p && typeof p === 'object'
        ? { lat: (p as Record<string, unknown>).lat, lng: (p as Record<string, unknown>).lng }
        : null;
    const data = await this.profileService.saveLocations(employeeId, subjectId, {
      homeEnabled: body.homeEnabled,
      home: point(body.home),
      secondEnabled: body.secondEnabled,
      second: point(body.second),
    });
    res.json({ success: true, message: 'Locations saved.', data });
  });

    updatePersonalDetails: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const subjectId = req.params.id && req.params.id !== "me" ? this.readId(req.params.id) : employeeId;
    const dto = req.body || {};

    const result = await this.profileService.updatePersonalDetails(employeeId, subjectId, dto);
    res.json({
      success: true,
      message: "Personal details updated successfully.",
      data: result,
    });
  });

updateWorkMode: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const subjectId = this.readId(req.params.id);
    const workMode = String(req.body?.workMode || "WFO");

    const result = await this.profileService.updateWorkMode(employeeId, subjectId, workMode);
    res.json({
      success: true,
      message: `Work mode updated to ${result.workMode}.`,
      data: result,
    });
  });

  updateEmploymentType: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const subjectId = this.readId(req.params.id);
    const employmentType = String(req.body?.employmentType || "Employee");

    const result = await this.profileService.updateEmploymentType(employeeId, subjectId, employmentType);
    res.json({
      success: true,
      message: `Employment type updated to ${result.employmentType}.`,
      data: result,
    });
  });

  deleteEmployee: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const subjectId = this.readId(req.params.id);

    await this.profileService.deleteEmployee(employeeId, subjectId);
    res.json({
      success: true,
      message: 'Employee record deleted successfully.',
    });
  });

  updateCompensation: RequestHandler = asyncHandler(async (req, res) => {
    const { employeeId } = req as AuthenticatedRequest;
    const subjectId = req.params.id ? this.readId(req.params.id) : employeeId;

    const result = await this.profileService.updateCompensation(
      employeeId,
      subjectId,
      req.body,
    );

    res.json({
      success: true,
      message: "Compensation updated successfully.",
      data: result,
    });
  });

  private readId(raw: unknown): number {
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) {
      throw ApiError.badRequest('id must be a positive integer');
    }
    return id;
  }
}
