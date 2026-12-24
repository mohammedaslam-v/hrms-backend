import {
  DismissEmployeeDto,
  RejoinEmployeeDto,
  DocumentKey,
  LocationSlot,
  ProfileRecord,
  UpdatePersonalDetailsDto,
} from './profile.model';

export interface IProfileRepository {
  findProfile(employeeId: number): Promise<ProfileRecord | null>;

  findByEmployeeCode(employeeCode: string): Promise<{ id: number; fullName: string } | null>;

  updateDocument(
    employeeId: number,
    adminId: number | null,
    key: DocumentKey,
    filePath?: string | null,
    docNumber?: string | null,
    label?: string | null,
    addedBy?: number,
  ): Promise<void>;

  findDocumentPath(employeeId: number, key: DocumentKey): Promise<string | null>;

  updateLoginDisabled(employeeId: number, disabled: boolean, actorEmployeeId?: number): Promise<void>;

  dismissEmployee(employeeId: number, dto: DismissEmployeeDto, actorEmployeeId?: number): Promise<void>;

  /** Clears an exit and restores access; the previous record goes to the audit log. */
  rejoinEmployee(employeeId: number, dto: RejoinEmployeeDto, actorEmployeeId: number): Promise<void>;

  updateSalaryStopped(employeeId: number, stopped: boolean, reason?: string | null): Promise<void>;

  updateEmploymentType(employeeId: number, employmentType: string): Promise<void>;

  updateWorkMode(employeeId: number, workMode: string): Promise<void>;

  updatePersonalDetails(employeeId: number, dto: UpdatePersonalDetailsDto, actorEmployeeId?: number): Promise<void>;

  /** Saves a geofence place (null clears it) and stamps who did it, and when. */
  saveLocation(
    employeeId: number,
    slot: LocationSlot,
    point: { lat: number; lng: number } | null,
    setBy: number,
  ): Promise<void>;

  /** HR's on/off switches for both places. Coordinates are kept either way. */
  setLocationsEnabled(employeeId: number, homeEnabled: boolean, secondEnabled: boolean): Promise<void>;

  /** Work mode and whether a home point is saved — one cheap row for the reminder. */
  findHomeLocationStatus(
    employeeId: number,
  ): Promise<{ workMode: string | null; saved: boolean; enabled: boolean } | null>;

  deleteEmployee(employeeId: number, adminId: number | null, actorEmployeeId?: number): Promise<void>;

  /** Deactivates accounts whose future date_of_leaving has now arrived and reassigns their open tickets. */
  deactivateExpiredLeavers(): Promise<number>;
}
