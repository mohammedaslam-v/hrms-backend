import { DismissEmployeeDto, RejoinEmployeeDto, DocumentFileResult, DocumentKey, ProfileDocument, ProfileView, SaveDocumentDto, ToggleSalaryDto, UpdateCompensationDto, CompensationView, UpdatePersonalDetailsDto, HomeLocationStatus, EmployeeLocations, SaveLocationsDto } from './profile.model';

export interface IProfileService {
  getProfile(viewerId: number, subjectId: number): Promise<ProfileView>;

  saveDocument(
    viewerId: number,
    subjectId: number,
    dto: SaveDocumentDto,
  ): Promise<ProfileDocument>;

  getDocumentFile(
    viewerId: number,
    subjectId: number,
    key: DocumentKey,
  ): Promise<DocumentFileResult>;

  deleteDocument(
    viewerId: number,
    subjectId: number,
    key: DocumentKey,
  ): Promise<void>;

  toggleLogin(
    viewerId: number,
    subjectId: number,
    disabled: boolean,
  ): Promise<{ isLoginDisabled: boolean }>;

  dismissEmployee(
    viewerId: number,
    subjectId: number,
    dto: DismissEmployeeDto,
  ): Promise<void>;

  rejoinEmployee(
    viewerId: number,
    subjectId: number,
    dto: RejoinEmployeeDto,
  ): Promise<{ dateOfJoining: string }>;

  toggleSalary(
    viewerId: number,
    subjectId: number,
    dto: ToggleSalaryDto,
  ): Promise<{ isSalaryStopped: boolean }>;

  updateEmploymentType(
    viewerId: number,
    subjectId: number,
    employmentType: string,
  ): Promise<{ employmentType: string; isContractor: boolean }>;

  updateWorkMode(
    viewerId: number,
    subjectId: number,
    workMode: string,
  ): Promise<{ workMode: string }>;

  updatePersonalDetails(
    viewerId: number,
    subjectId: number,
    dto: UpdatePersonalDetailsDto,
  ): Promise<ProfileView>;

  /** Is a home location needed (WFO/WFH), and is it saved? For the reminder. */
  getHomeLocationStatus(employeeId: number): Promise<HomeLocationStatus>;

  /** Admin only: one person's check-in locations, for the Team directory popup. */
  getLocations(viewerId: number, subjectId: number): Promise<EmployeeLocations>;

  /** Admin only: save home, the dual-location switch and the second point. */
  saveLocations(viewerId: number, subjectId: number, dto: SaveLocationsDto): Promise<EmployeeLocations>;

  deleteEmployee(
    viewerId: number,
    subjectId: number,
  ): Promise<void>;
  updateCompensation(
    viewerId: number,
    subjectId: number,
    dto: UpdateCompensationDto,
  ): Promise<CompensationView>;

  /** Starts a throttled sweep for employees whose date_of_leaving <= today. */
  kickPendingExits?(): void;

  /** Deactivates accounts whose leaving date has arrived and reassigns open tickets. */
  deactivateExpiredLeavers?(): Promise<number>;
}
