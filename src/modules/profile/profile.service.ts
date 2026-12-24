import fs from 'fs';
import path from 'path';
import {
  buildKey,
  contentTypeFor,
  getObject,
  isRemoteKey,
  putObject,
  removeObject,
} from '../../utils/object-storage';
import { env } from '../../config/env';
import { canSeeCompensation, canSeePersonalDetails } from '../access/access.domain';
import { maskAccount } from '../../shared/bank-mask';
import { parseEmployeeCategory } from '../../shared/employee-category';
import { vestedUnits } from '../compensation/compensation.domain';
import { ICompensationService } from '../compensation/compensation.service.interface';
import { FeedbackRecord } from '../feedback/feedback.model';
import { IFeedbackService } from '../feedback/feedback.service.interface';
import { GoalView } from '../goals/goals.model';
import { ProjectRecord } from '../projects/projects.model';
import { IProjectsService } from '../projects/projects.service.interface';
import { IGoalsService } from '../goals/goals.service.interface';
import { IProfileRepository } from './profile.repository.interface';
import { IAccessService } from '../access/access.service.interface';
import { ILeaveService } from '../leave/leave.service.interface';
import { IProfileService } from './profile.service.interface';
import {
  CompensationView,
  DismissEmployeeDto,
  RejoinEmployeeDto,
  DocumentFileResult,
  DocumentKey,
  EmployeeLocations,
  HomeLocationStatus,
  LocationSlot,
  SaveLocationsDto,
  ProfileDocument,
  ProfileRecord,
  ProfileView,
  SaveDocumentDto,
  ToggleSalaryDto,
  UpdateCompensationDto,
  UpdatePersonalDetailsDto,
} from './profile.model';
import { ApiError } from '../../utils/api-error';
import { isValidPoint, needsHomeLocation, type GeoPoint } from '../attendance/geofence.domain';

const SLOT_NAME: Record<LocationSlot, string> = { home: 'home location', second: 'second location' };

/**
 * A latitude/longitude pair as typed, as a point.
 *
 *   null       — both empty (clear it)
 *   GeoPoint   — rounded to 6 decimals (~0.11 m), which is all DECIMAL(9,6)
 *                keeps anyway
 *
 * Half a location (one field without the other) is refused, as is anything
 * off the planet.
 */
function toPoint(lat: unknown, lng: unknown, slot: LocationSlot): GeoPoint | null {
  const empty = (v: unknown) => v === null || v === undefined || String(v).trim() === '';
  if (empty(lat) && empty(lng)) return null;
  if (empty(lat) || empty(lng)) {
    throw ApiError.badRequest(`Enter both latitude and longitude for the ${SLOT_NAME[slot]}.`);
  }

  const point = { lat: Number(lat), lng: Number(lng) };
  if (!isValidPoint(point)) {
    throw ApiError.badRequest(
      `The ${SLOT_NAME[slot]} must be a latitude between -90 and 90 and a longitude between -180 and 180.`,
    );
  }
  const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
  return { lat: round6(point.lat), lng: round6(point.lng) };
}

/**
 * The home location out of a personal-details body, and off it — undefined
 * when neither field was sent (not being changed).
 */
function takeHomeLocation(dto: UpdatePersonalDetailsDto): GeoPoint | null | undefined {
  const { homeLat, homeLng } = dto;
  delete dto.homeLat;
  delete dto.homeLng;
  if (homeLat === undefined && homeLng === undefined) return undefined;
  return toPoint(homeLat, homeLng, 'home');
}

const toCompensationView = (
  record: NonNullable<Awaited<ReturnType<ICompensationService['getCurrent']>>>,
): CompensationView => ({
  effectiveFrom: record.effectiveFrom,
  ctc: record.ctc,
  variablePay: record.variablePay,
  bonus: record.bonus,
  esopUnits: record.esopUnits,
  esopVestedPct: record.esopVestedPct,
  esopVestedUnits: vestedUnits(record),
  revisionNote: record.revisionNote,
  isPlaceholder: record.isPlaceholder ?? false,
});

const DOCUMENT_LABELS: Record<DocumentKey, string> = {
  pan: 'PAN card',
  aadhaar: 'Aadhaar card',
  // No column for this on `admins`, so the file is recorded only against the
  // HRMS document row — which is what the columnMap in the repository omitting
  // it already arranges.
  photo: 'Passport size photo',
  resume: 'Resume',
  permanentAddress: 'Permanent address proof',
  temporaryAddress: 'Current address proof',
};

export class ProfileService implements IProfileService {
  private pendingExitsRun: Promise<number> | null = null;
  private lastExitKick = 0;

  constructor(
    private readonly profileRepository: IProfileRepository,
    private readonly accessService: IAccessService,
    private readonly leaveService: ILeaveService,
    private readonly compensationService: ICompensationService,
    private readonly goalsService: IGoalsService,
    private readonly projectsService: IProjectsService,
    private readonly feedbackService: IFeedbackService,
  ) {}

  async getProfile(viewerId: number, subjectId: number): Promise<ProfileView> {
    const record = await this.profileRepository.findProfile(subjectId);
    if (!record) {
      throw ApiError.notFound('That employee record does not exist.');
    }

    const access = await this.accessService.require(viewerId, subjectId);

    const [leaveBalance, compensation, goals, projects, feedback] = await Promise.all([
      this.leaveBalanceOf(subjectId),
      canSeeCompensation(access) ? this.compensationService.getCurrent(subjectId) : null,
      this.goalsService.getForEmployee(subjectId),
      this.projectsService.getForEmployee(subjectId),
      this.feedbackService.getVisibleTo(subjectId, access),
    ]);

    return this.toView(record, access, leaveBalance, compensation, goals, projects, feedback);
  }

  async saveDocument(
    viewerId: number,
    subjectId: number,
    dto: SaveDocumentDto,
  ): Promise<ProfileDocument> {
    const access = await this.accessService.require(viewerId, subjectId);
    if (access !== 'self' && access !== 'admin') {
      throw ApiError.forbidden('Only the employee or an admin may update documents.');
    }

    const isStandard = Boolean(DOCUMENT_LABELS[dto.key as DocumentKey]);
    const label = isStandard ? DOCUMENT_LABELS[dto.key as DocumentKey] : (dto.label?.trim() || dto.key);

    if (!dto.key || (!isStandard && !dto.label?.trim() && !dto.key)) {
      throw ApiError.badRequest('A document name is required.');
    }

    const record = await this.profileRepository.findProfile(subjectId);
    if (!record) {
      throw ApiError.notFound('That employee record does not exist.');
    }

    let filePath: string | null | undefined = undefined;

    if (dto.fileBase64) {
      const matches = dto.fileBase64.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
      let buffer: Buffer;
      let ext = 'pdf';

      if (matches && matches.length === 3) {
        const mime = matches[1].toLowerCase();
        if (mime.includes('pdf')) ext = 'pdf';
        else if (mime.includes('png')) ext = 'png';
        else if (mime.includes('jpeg') || mime.includes('jpg')) ext = 'jpg';
        buffer = Buffer.from(matches[2], 'base64');
      } else {
        buffer = Buffer.from(dto.fileBase64, 'base64');
        if (dto.fileName && dto.fileName.includes('.')) {
          ext = dto.fileName.split('.').pop()!.toLowerCase();
        }
      }

      if (buffer.length > 10 * 1024 * 1024) {
        throw ApiError.badRequest('Document file must not exceed 10 MB.');
      }

      const safeExt = ['pdf', 'png', 'jpg', 'jpeg'].includes(ext) ? ext : 'pdf';
      const key = buildKey('documents', subjectId, dto.key, safeExt);
      await putObject(key, buffer, contentTypeFor(safeExt));

      filePath = key;
    }

    let docNumber = dto.docNumber ? dto.docNumber.trim() : undefined;
    if (dto.key === 'pan' && docNumber) {
      docNumber = docNumber.toUpperCase();
    }

    await this.profileRepository.updateDocument(
      subjectId,
      record.adminId,
      dto.key,
      filePath,
      docNumber,
      label,
      viewerId,
    );

    return {
      key: dto.key,
      label,
      path: filePath || '',
      docNumber: docNumber || null,
    };
  }

  async deleteDocument(
    viewerId: number,
    subjectId: number,
    key: DocumentKey,
  ): Promise<void> {
    const access = await this.accessService.require(viewerId, subjectId);
    if (access !== 'self' && access !== 'admin') {
      throw ApiError.forbidden('Only the employee or an admin may remove documents.');
    }

    if (!key) {
      throw ApiError.badRequest('A valid document key is required.');
    }

    const record = await this.profileRepository.findProfile(subjectId);
    if (!record) {
      throw ApiError.notFound('That employee record does not exist.');
    }

    try {
      const existingPath = await this.profileRepository.findDocumentPath(subjectId, key);
      // Only ever remove something this app wrote. A legacy path pointing into
      // the Laravel portal's own uploads is shared, and deleting it would take
      // the document out of the old admin too.
      if (existingPath && !existingPath.startsWith('http')) {
        if (isRemoteKey(existingPath) || existingPath.includes('uploads/documents')) {
          await removeObject(existingPath);
        }
      }
    } catch {}

    await this.profileRepository.updateDocument(
      subjectId,
      record.adminId,
      key,
      null,
      null,
    );
  }

  /**
   * The bytes of a document, never a link to them.
   *
   * Returning a path stopped working once files moved to Cloud Storage, and
   * returning a bucket URL would hand out something that bypasses the access
   * check above — so the object is fetched here and streamed by the route.
   *
   * Three shapes of stored value, because three eras wrote them:
   *   · `hrms/…`          — written by this app, in the bucket
   *   · `uploads/…`       — written by this app before the move, on disk
   *   · `http(s)://…`     — a link the old Laravel portal stored
   */
  async getDocumentFile(
    viewerId: number,
    subjectId: number,
    key: DocumentKey,
  ): Promise<DocumentFileResult> {
    const access = await this.accessService.require(viewerId, subjectId);
    if (!canSeePersonalDetails(access)) {
      throw ApiError.forbidden('Documents are visible to the employee and HR only.');
    }

    const relPath = await this.profileRepository.findDocumentPath(subjectId, key);
    if (!relPath) {
      throw ApiError.notFound('Document not found for this employee.');
    }

    if (relPath.startsWith('http://') || relPath.startsWith('https://')) {
      return { kind: 'redirect', url: relPath };
    }

    const filename = path.basename(relPath);
    const ext = filename.split('.').pop() ?? '';

    if (isRemoteKey(relPath)) {
      try {
        return {
          kind: 'buffer',
          buffer: await getObject(relPath),
          contentType: contentTypeFor(ext),
          filename,
        };
      } catch {
        throw ApiError.notFound('The document file is no longer in storage.');
      }
    }

    // Legacy disk paths. env.legacyFileRoots covers documents the Laravel portal
    // wrote next to itself; it is empty unless configured, so on the server these
    // simply do not match rather than pointing at somebody's dev laptop.
    const candidatePaths = [
      path.resolve(process.cwd(), relPath),
      path.resolve(process.cwd(), 'uploads', filename),
      path.resolve(process.cwd(), 'uploads/documents', filename),
      ...env.legacyFileRoots.map((root) => path.resolve(root, relPath)),
    ];

    for (const p of candidatePaths) {
      if (fs.existsSync(p)) {
        return {
          kind: 'buffer',
          buffer: await fs.promises.readFile(p),
          contentType: contentTypeFor(ext),
          filename,
        };
      }
    }

    throw ApiError.notFound('The document file is not found on disk.');
  }

  async toggleLogin(
    viewerId: number,
    subjectId: number,
    disabled: boolean,
  ): Promise<{ isLoginDisabled: boolean }> {
    const access = await this.accessService.require(viewerId, subjectId);
    if (access !== 'admin') {
      throw ApiError.forbidden('Only administrators can enable or disable employee login.');
    }
    if (viewerId === subjectId) {
      throw ApiError.badRequest('Administrators cannot disable their own login.');
    }

    const record = await this.profileRepository.findProfile(subjectId);
    if (!record) {
      throw ApiError.notFound('That employee record does not exist.');
    }

    await this.profileRepository.updateLoginDisabled(subjectId, disabled, viewerId);
    return { isLoginDisabled: disabled };
  }

  async dismissEmployee(
    viewerId: number,
    subjectId: number,
    dto: DismissEmployeeDto,
  ): Promise<void> {
    const access = await this.accessService.require(viewerId, subjectId);
    if (access !== 'admin') {
      throw ApiError.forbidden('Only administrators can dismiss employees.');
    }
    if (viewerId === subjectId) {
      throw ApiError.badRequest('Administrators cannot dismiss their own account.');
    }

    if (!dto.lastWorkingDay) {
      throw ApiError.badRequest('Last working day is required.');
    }

    const record = await this.profileRepository.findProfile(subjectId);
    if (!record) {
      throw ApiError.notFound('That employee record does not exist.');
    }

    await this.profileRepository.dismissEmployee(subjectId, dto, viewerId);
  }

  async rejoinEmployee(
    viewerId: number,
    subjectId: number,
    dto: RejoinEmployeeDto,
  ): Promise<{ dateOfJoining: string }> {
    const access = await this.accessService.require(viewerId, subjectId);
    if (access !== 'admin') {
      throw ApiError.forbidden('Only administrators can rejoin an employee.');
    }
    if (viewerId === subjectId) {
      throw ApiError.badRequest('Administrators cannot rejoin their own account.');
    }
    if (dto.mode !== 'new_stint' && dto.mode !== 'withdrawn') {
      throw ApiError.badRequest('Choose whether this is a rejoin after a break or a withdrawn exit.');
    }

    const record = await this.profileRepository.findProfile(subjectId);
    if (!record) {
      throw ApiError.notFound('That employee record does not exist.');
    }
    const leftOn = record.dateOfLeaving ? String(record.dateOfLeaving).slice(0, 10) : null;
    if (!leftOn) {
      throw ApiError.badRequest('This employee has no exit recorded, so there is nothing to rejoin.');
    }

    let dateOfJoining = String(record.dateOfJoining).slice(0, 10);
    if (dto.mode === 'new_stint') {
      const rejoin = (dto.rejoinDate ?? '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(rejoin)) {
        throw ApiError.badRequest('Enter the date they rejoin.');
      }
      // A rejoin on or before the old leaving date is not a new stint — the
      // two would overlap. That case is a withdrawn exit.
      if (rejoin <= leftOn) {
        throw ApiError.badRequest(
          `The rejoin date must be after the last working day (${leftOn}). If they never actually left, choose "Exit withdrawn".`,
        );
      }
      dateOfJoining = rejoin;
    }

    await this.profileRepository.rejoinEmployee(subjectId, dto, viewerId);
    return { dateOfJoining };
  }

  async toggleSalary(
    viewerId: number,
    subjectId: number,
    dto: ToggleSalaryDto,
  ): Promise<{ isSalaryStopped: boolean }> {
    const access = await this.accessService.require(viewerId, subjectId);
    if (access !== 'admin') {
      throw ApiError.forbidden('Only administrators can stop or resume employee salary.');
    }
    if (viewerId === subjectId) {
      throw ApiError.badRequest('Administrators cannot stop their own salary.');
    }

    const record = await this.profileRepository.findProfile(subjectId);
    if (!record) {
      throw ApiError.notFound('That employee record does not exist.');
    }

    await this.profileRepository.updateSalaryStopped(subjectId, dto.stopped, dto.reason);
    return { isSalaryStopped: dto.stopped };
  }

  async updateWorkMode(
    viewerId: number,
    subjectId: number,
    workMode: string,
  ): Promise<{ workMode: string }> {
    const access = await this.accessService.require(viewerId, subjectId);
    if (access !== "admin") {
      throw ApiError.forbidden("Only administrators can update work mode.");
    }

    const record = await this.profileRepository.findProfile(subjectId);
    if (!record) {
      throw ApiError.notFound("That employee record does not exist.");
    }

    const validModes = ["WFH", "WFO", "Hybrid"];
    const normalized = validModes.find((m) => m.toLowerCase() === workMode.trim().toLowerCase());
    if (!normalized) {
      throw ApiError.badRequest("Invalid work mode. Must be WFH, WFO, or Hybrid.");
    }

    await this.profileRepository.updateWorkMode(subjectId, normalized);
    return { workMode: normalized };
  }

    async updatePersonalDetails(
    viewerId: number,
    subjectId: number,
    dto: UpdatePersonalDetailsDto,
  ): Promise<ProfileView> {
    const access = await this.accessService.require(viewerId, subjectId);
    if (access !== "self" && access !== "admin") {
      throw ApiError.forbidden("Only the employee or an administrator can update personal details.");
    }

    const record = await this.profileRepository.findProfile(subjectId);
    if (!record) {
      throw ApiError.notFound("That employee record does not exist.");
    }

    if (dto.email !== undefined && dto.email !== null) {
      const cleanEmail = dto.email.trim();
      if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        throw ApiError.badRequest("Please enter a valid email address.");
      }
      dto.email = cleanEmail;
    }

    if (dto.pan && dto.pan.trim() && !/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/i.test(dto.pan.trim())) {
      throw ApiError.badRequest("PAN must be 10 alphanumeric characters (e.g. ABCDE1234F).");
    }

    if (dto.aadhar && dto.aadhar.trim()) {
      const cleanAadhar = dto.aadhar.replace(/\s+/g, "");
      if (!/^\d{12}$/.test(cleanAadhar)) {
        throw ApiError.badRequest("Aadhaar must be exactly 12 numeric digits.");
      }
      dto.aadhar = cleanAadhar;
    }

    if (dto.dateOfBirth && dto.dateOfBirth.trim() && !/^\d{4}-\d{2}-\d{2}$/.test(dto.dateOfBirth.trim())) {
      throw ApiError.badRequest("Date of birth must be a valid date format (YYYY-MM-DD).");
    }

    // Home location: the employee sets it ONCE, while it is empty. After that
    // only HR/admin may change or clear it. "Locked" is not stored anywhere — it
    // is simply "a location is already saved". (The second location is not
    // here at all: only an admin sets it, from the Team directory's popup.)
    const home = takeHomeLocation(dto);
    if (home !== undefined && access === "self") {
      if (record.homeLocation) {
        throw ApiError.forbidden(
          "Your home location is already saved and can only be set once. Ask HR to change it.",
        );
      }
      if (home === null) {
        throw ApiError.badRequest("Enter your home location's latitude and longitude.");
      }
    }

    // Bank details change only through /bank-accounts (OTP, record, alerts,
    // wait before payment). The form may still send them back unchanged; a
    // value that differs is refused rather than silently dropped.
    const bankDiffers =
      (dto.accountNo !== undefined && (dto.accountNo ?? "").replace(/\s+/g, "") !== (record.accountNo ?? "")) ||
      (dto.ifscCode !== undefined && (dto.ifscCode ?? "").trim().toUpperCase() !== (record.ifscCode ?? "").toUpperCase()) ||
      (dto.bankName !== undefined && (dto.bankName ?? "").trim() !== (record.bankName ?? ""));
    if (access === "admin" && bankDiffers) {
      throw ApiError.badRequest('Bank details are changed with "Change bank account", which needs a code from your email.');
    }
    delete dto.bankName;
    delete dto.ifscCode;
    delete dto.accountNo;

    let targetLeaveBalance: number | undefined;
    if (access !== "admin") {
      delete dto.employeeCode;
      delete dto.fullName;
      delete dto.designation;
      delete dto.department;
      delete dto.departmentId;
      delete dto.newDepartmentName;
      delete dto.roleId;
      delete dto.category;
      delete dto.shiftStart;
      delete dto.shiftEnd;
      delete dto.weeklyOff;
      delete dto.dateOfJoining;
      delete dto.leaveBalance;
      delete dto.managerId;
      delete dto.role;
      delete dto.confirmationDate;
      delete dto.dateOfLeaving;
      delete dto.uan;
      delete dto.pfNumber;
      delete dto.bankName;
      delete dto.ifscCode;
      delete dto.accountNo;
    } else {
      if (dto.employeeCode !== undefined && dto.employeeCode !== null) {
        const cleanCode = dto.employeeCode.trim().toUpperCase();
        if (!cleanCode) {
          throw ApiError.badRequest("Employee code cannot be empty.");
        }
        const existing = await this.profileRepository.findByEmployeeCode(cleanCode);
        if (existing && existing.id !== subjectId) {
          throw ApiError.conflict(`Employee code ${cleanCode} is already assigned to ${existing.fullName}.`);
        }
        dto.employeeCode = cleanCode;
      }
      if (dto.fullName !== undefined && dto.fullName !== null) {
        const cleanName = dto.fullName.trim();
        if (!cleanName) {
          throw ApiError.badRequest("Full name cannot be empty.");
        }
        dto.fullName = cleanName;
      }
      if (dto.designation !== undefined && dto.designation !== null) {
        dto.designation = dto.designation.trim() || null;
      }
      if (dto.department !== undefined && dto.department !== null) {
        dto.department = dto.department.trim() || null;
      }
      if (dto.category !== undefined) {
        dto.category = parseEmployeeCategory(dto.category) ?? null;
      }
      if (dto.dateOfJoining && dto.dateOfJoining.trim() && !/^\d{4}-\d{2}-\d{2}$/.test(dto.dateOfJoining.trim())) {
        throw ApiError.badRequest("Date of joining must be a valid date format (YYYY-MM-DD).");
      }
      if (dto.confirmationDate && dto.confirmationDate.trim() && !/^\d{4}-\d{2}-\d{2}$/.test(dto.confirmationDate.trim())) {
        throw ApiError.badRequest("Confirmation date must be a valid date format (YYYY-MM-DD).");
      }
      if (dto.dateOfLeaving && dto.dateOfLeaving.trim() && !/^\d{4}-\d{2}-\d{2}$/.test(dto.dateOfLeaving.trim())) {
        throw ApiError.badRequest("Date of leaving must be a valid date format (YYYY-MM-DD).");
      }
      if (dto.managerId !== undefined && dto.managerId !== null && Number(dto.managerId) === subjectId) {
        throw ApiError.badRequest("An employee cannot be their own reporting manager.");
      }
      if (dto.leaveBalance !== undefined && dto.leaveBalance !== null) {
        const parsed = Number(dto.leaveBalance);
        if (isNaN(parsed) || parsed < 0) {
          throw ApiError.badRequest("Leave balance must be a non-negative number.");
        }
        targetLeaveBalance = parsed;
        delete dto.leaveBalance;
      }
    }

    await this.profileRepository.updatePersonalDetails(subjectId, dto, viewerId);
    if (targetLeaveBalance !== undefined) {
      // Compute the diff after date_of_joining / date_of_leaving changes are saved
      // so leave credits are anchored to the updated joining month.
      const currentBalance = await this.leaveBalanceOf(subjectId);
      const diff = targetLeaveBalance - currentBalance;
      if (Math.abs(diff) >= 0.05) {
        await this.profileRepository.updatePersonalDetails(subjectId, { leaveBalanceDiff: diff } as any);
      }
    }
    if (home !== undefined) {
      await this.profileRepository.saveLocation(subjectId, "home", home, viewerId);
    }
    return this.getProfile(viewerId, subjectId);
  }

  /** For the reminder shown on every visit until the home location is saved. */
  async getHomeLocationStatus(employeeId: number): Promise<HomeLocationStatus> {
    const status = await this.profileRepository.findHomeLocationStatus(employeeId);
    if (!status) throw ApiError.notFound("That employee record does not exist.");
    // HR switched home off: it does not count, so there is nothing to ask for.
    return { required: needsHomeLocation(status.workMode) && status.enabled, saved: status.saved };
  }

  /** Admin only: what the Team directory's Locations popup opens with. */
  async getLocations(viewerId: number, subjectId: number): Promise<EmployeeLocations> {
    const record = await this.requireAdminFor(viewerId, subjectId);
    return {
      employeeId: record.employeeId,
      fullName: record.fullName,
      workMode: record.workMode,
      officeAlwaysAllowed: record.workMode === "WFO",
      homeEnabled: record.homeLocationEnabled,
      home: record.homeLocation,
      secondEnabled: record.secondLocationEnabled,
      second: record.secondLocation,
    };
  }

  /**
   * Admin only: the popup's Save — both places and their switches, in one go.
   *
   *   - A place counts only while its switch is on. Off keeps the saved point,
   *     so switching back on restores it.
   *   - A place switched ON needs both coordinates — an "on" place with nowhere
   *     on the map would block a WFH employee from checking in at all.
   *   - Both OFF: WFH is not location-checked at all; WFO keeps the office.
   *
   * Everything is validated before anything is written.
   */
  async saveLocations(
    viewerId: number,
    subjectId: number,
    dto: SaveLocationsDto,
  ): Promise<EmployeeLocations> {
    await this.requireAdminFor(viewerId, subjectId);

    const home = toPoint(dto.home?.lat, dto.home?.lng, "home");
    const second = toPoint(dto.second?.lat, dto.second?.lng, "second");
    if (dto.homeEnabled && !home) {
      throw ApiError.badRequest("Enter the first location's latitude and longitude, or switch it off.");
    }
    if (dto.secondEnabled && !second) {
      throw ApiError.badRequest("Enter the second location's latitude and longitude, or switch it off.");
    }

    await this.profileRepository.saveLocation(subjectId, "home", home, viewerId);
    await this.profileRepository.saveLocation(subjectId, "second", second, viewerId);
    await this.profileRepository.setLocationsEnabled(subjectId, dto.homeEnabled, dto.secondEnabled);
    return this.getLocations(viewerId, subjectId);
  }

  private async requireAdminFor(viewerId: number, subjectId: number): Promise<ProfileRecord> {
    const access = await this.accessService.require(viewerId, subjectId);
    if (access !== "admin") {
      throw ApiError.forbidden("Only administrators can manage check-in locations.");
    }
    const record = await this.profileRepository.findProfile(subjectId);
    if (!record) throw ApiError.notFound("That employee record does not exist.");
    return record;
  }

async updateEmploymentType(
    viewerId: number,
    subjectId: number,
    employmentType: string,
  ): Promise<{ employmentType: string; isContractor: boolean }> {
    const access = await this.accessService.require(viewerId, subjectId);
    if (access !== "admin") {
      throw ApiError.forbidden("Only administrators can update employment types.");
    }

    const record = await this.profileRepository.findProfile(subjectId);
    if (!record) {
      throw ApiError.notFound("That employee record does not exist.");
    }

    const normalized = employmentType.trim();
    await this.profileRepository.updateEmploymentType(subjectId, normalized);
    const isContractor = normalized.toLowerCase().includes("contract");
    return { employmentType: normalized, isContractor };
  }

  async deleteEmployee(
    viewerId: number,
    subjectId: number,
  ): Promise<void> {
    const access = await this.accessService.require(viewerId, subjectId);
    if (access !== 'admin') {
      throw ApiError.forbidden('Only administrators can delete employee profiles.');
    }
    if (viewerId === subjectId) {
      throw ApiError.badRequest('Administrators cannot delete their own account.');
    }

    const record = await this.profileRepository.findProfile(subjectId);
    if (!record) {
      throw ApiError.notFound('That employee record does not exist.');
    }

    await this.profileRepository.deleteEmployee(subjectId, record.adminId, viewerId);
  }

  /** Throttled sweep for future date_of_leaving / last_working_day exits arriving today. */
  kickPendingExits(): void {
    const at = Date.now();
    if (at - this.lastExitKick < 5 * 60_000) return;
    this.lastExitKick = at;
    this.deactivateExpiredLeavers()
      .then((count) => {
        if (count > 0) console.log(`[ProfileService] Deactivated ${count} expired leaver(s) and reassigned open tickets.`);
      })
      .catch((err) => console.error('[ProfileService] Pending exit sweep failed:', err));
  }

  deactivateExpiredLeavers(): Promise<number> {
    if (!this.pendingExitsRun) {
      this.pendingExitsRun = this.profileRepository.deactivateExpiredLeavers().finally(() => {
        this.pendingExitsRun = null;
      });
    }
    return this.pendingExitsRun;
  }

  private async leaveBalanceOf(employeeId: number): Promise<number> {
    const leave = await this.leaveService.getMyLeave(employeeId);
    return leave.ledger.balance;
  }

  private toView(
    record: ProfileRecord,
    access: 'self' | 'manager' | 'admin',
    leaveBalance: number,
    compensation: Awaited<ReturnType<ICompensationService['getCurrent']>>,
    goals: GoalView[],
    projects: ProjectRecord[],
    feedback: FeedbackRecord[],
  ): ProfileView {
    const personal = canSeePersonalDetails(access);

    return {
      access,
      isSelf: access === 'self',

      employeeId: record.employeeId,
      employeeCode: record.employeeCode,
      fullName: record.fullName,
      workEmail: record.workEmail,
      designation: record.designation,
      department: record.department,
      departmentId: record.departmentId,
      departmentCode: record.departmentCode,
      departmentColor: record.departmentColor,
      roleId: record.roleId,
      portalRoleCode: record.portalRoleCode,
      portalRoleName: record.portalRoleName,
      employmentType: record.employmentType,
      isContractor: record.isContractor,
      category: record.category,
      workMode: record.workMode,
      workState: record.workState,
      shiftStart: record.shiftStart,
      shiftEnd: record.shiftEnd,
      weeklyOff: record.weeklyOff,
      dateOfJoining: record.dateOfJoining,
      dateOfLeaving: record.dateOfLeaving,
      confirmationDate: record.confirmationDate,
      uan: personal || access === 'admin' ? record.uan : null,
      pfNumber: personal || access === 'admin' ? record.pfNumber : null,
      bankName: personal || access === 'admin' ? record.bankName : null,
      ifscCode: personal || access === 'admin' ? record.ifscCode : null,
      // The owner sees their own number; an admin sees XXXX 1234 and uses the
      // logged reveal (/bank-accounts/:id/reveal) for the rest.
      accountNo: access === 'self' ? record.accountNo : access === 'admin' ? maskAccount(record.accountNo) : null,
      managerId: record.managerId,
      managerName: record.managerName,
      role: record.role ?? "employee",
      hrmsRole: record.hrmsRole,

      mobile: record.mobile,
      personalEmail: personal ? record.personalEmail : null,
      dateOfBirth: personal ? record.dateOfBirth : null,
      emergencyMobile: personal ? record.emergencyMobile : null,
      emergencyContactName: personal ? record.emergencyContactName : null,
      emergencyContactRelation: personal ? record.emergencyContactRelation : null,
      profileGateExempt: record.profileGateExempt,
      city: personal ? record.city : null,
      panNumber: personal ? record.panNumber : null,
      aadharNumber: personal ? record.aadharNumber : null,
      homeLocation: personal ? record.homeLocation : null,
      homeLocationRequired: needsHomeLocation(record.workMode) && record.homeLocationEnabled,
      // Only the employee is ever locked out, and only after their one save.
      homeLocationLocked: access === 'self' && record.homeLocation !== null,
      linkedinProfile: personal ? record.linkedinProfile : null,
      documents: personal ? record.documents : [],
      leaveBalance,

      canSeeCompensation: canSeeCompensation(access),
      compensation: compensation ? toCompensationView(compensation) : null,
      goals,
      projects,
      feedback,

      isLoginDisabled: record.isLoginDisabled,
      loginDisabledAt: record.loginDisabledAt,
      isSalaryStopped: record.isSalaryStopped,
      salaryStoppedAt: record.salaryStoppedAt,
      salaryStopReason: record.salaryStopReason,
      resignationDate: record.resignationDate,
      resignationReason: record.resignationReason,
      isNoticeServing: record.isNoticeServing,
      lastWorkingDay: record.lastWorkingDay,
      isRehireEligible: record.isRehireEligible,
      exitNotes: record.exitNotes,
      deletedAt: record.deletedAt,
    };
  }
  async updateCompensation(
    viewerId: number,
    subjectId: number,
    dto: UpdateCompensationDto,
  ): Promise<CompensationView> {
    // Only an admin acting on somebody else. This used to also accept any
    // viewer with an `admin_id` — which is nearly every employee, since they
    // all sign in through `admins` — so anyone could post their own salary.
    // Your own page resolves to 'self', never 'admin', so an admin cannot set
    // their own pay either; another admin does it.
    const access = await this.accessService.require(viewerId, subjectId);
    if (access !== "admin") {
      throw ApiError.forbidden("Only an administrator can change another employee's compensation.");
    }

    // Checked here because an encrypted figure is not checked by the column
    // type any more: a NaN would be sealed in and break every read after it.
    const ctc = Number(dto.ctc);
    if (!Number.isFinite(ctc) || ctc <= 0) {
      throw ApiError.badRequest("CTC must be a positive amount.");
    }
    for (const [label, value] of [
      ["Variable pay", dto.variablePay],
      ["Bonus", dto.bonus],
      ["ESOP units", dto.esopUnits],
      ["ESOP vested %", dto.esopVestedPct],
    ] as const) {
      const n = Number(value || 0);
      if (!Number.isFinite(n) || n < 0) {
        throw ApiError.badRequest(`${label} must be zero or more.`);
      }
    }
    if (Number(dto.esopVestedPct || 0) > 100) {
      throw ApiError.badRequest("ESOP vested % cannot be more than 100.");
    }

    const today = new Date().toISOString().slice(0, 10);
    const effectiveFrom =
      dto.effectiveFrom && /^\d{4}-\d{2}-\d{2}$/.test(dto.effectiveFrom)
        ? dto.effectiveFrom
        : today;

    const record = await this.compensationService.recordRevision(
      {
        employeeId: subjectId,
        effectiveFrom,
        ctc: Math.round(Number(dto.ctc)),
        variablePay: Math.round(Number(dto.variablePay || 0)),
        bonus: Math.round(Number(dto.bonus || 0)),
        esopUnits: Math.round(Number(dto.esopUnits || 0)),
        esopVestedPct: Number(dto.esopVestedPct || 0),
        revisionNote: dto.revisionNote || null,
      },
      viewerId,
    );

    return toCompensationView(record);
  }
}
