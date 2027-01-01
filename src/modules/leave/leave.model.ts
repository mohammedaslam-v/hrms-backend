import {
  ApprovalStep,
  HalfDaySession,
  LeaveLedger,
  LeaveRequestRecord,
  LeaveType,
} from './leave.domain';

export {
  ApprovalProgress,
  ApprovalStep,
  formatDecisionNote,
  HalfDaySession,
  isTwoLevelLeave,
  LeaveLedger,
  LeaveRequestRecord,
  LeaveStatus,
  LeaveType,
  parseApprovalProgress,
} from './leave.domain';

/** Per-employee inputs the ledger needs, read once per request. */
export interface LeaveContext {
  employeeId: number;
  openingLeave: number;
  dateOfJoining: string;
  dateOfLeaving: string | null;
  weeklyOff: string[];
}

export interface LeaveYearConfig {
  leaveYear: number;
  startDate: string;
  endDate: string;
  leavePerMonth: number;
  annualEntitlement: number;
  carryCap: number;
}

export interface HolidayRecord {
  date: string;
  name: string;
}

/** One of the year's optional holidays. No date = the employee picks it (e.g. Diwali). */
export interface OptionalHolidayRecord {
  id: number;
  leaveYear: number;
  name: string;
  date: string | null;
}

/** The year's optional holidays as one employee sees them. */
export interface OptionalHolidaysView {
  limit: number;
  /** Holiday requests pending or approved this year. */
  used: number;
  items: (OptionalHolidayRecord & {
    /** The employee's pending or approved request for it, if any. */
    takenRef: string | null;
    takenStatus: 'Pending' | 'Approved' | null;
  })[];
}

export interface ApplyLeaveDto {
  leaveType: LeaveType;
  /** Required when isHalfDay — which half the employee is taking. */
  halfDaySession?: HalfDaySession | null;
  fromDate: string;
  toDate: string;
  isHalfDay: boolean;
  reason: string;
  /** Required for leaveType 'Holiday': which optional holiday. */
  optionalHolidayId?: number | null;
}

/** Live feedback for the apply form, before anything is written. */
export interface LeavePreview {
  days: number;
  /** Weekly offs and holidays inside the range that are not deducted. */
  skippedDays: number;
  balanceNow: number;
  balanceAfter: number;
  paidDays: number;
  unpaidDays: number;
  canSubmit: boolean;
  message: string;
  existingLeave?: {
    ref: string;
    status: string;
    fromDate: string;
    toDate: string;
    days: number;
    leaveType: string;
  };
}

export interface MyLeaveView {
  employee?: {
    id: number;
    fullName: string;
    employeeCode: string;
    designation: string | null;
  };
  isSelf?: boolean;
  ledger: LeaveLedger;
  requests: (LeaveRequestRecord & {
    reason: string;
    appliedOn: string;
    decidedBy: string | null;
    isHalfDay: boolean;
    halfDaySession: HalfDaySession | null;
    /**
     * Days of this request that fall inside the months computed so far. A
     * request running into a future month has only its elapsed portion counted,
     * which is what keeps the accrual ledger's arithmetic balanced.
     */
    daysCounted: number;
    isTwoLevel?: boolean;
    directApproval?: ApprovalStep | null;
    seniorApproval?: ApprovalStep | null;
    awaitingApproval?: 'direct' | 'senior' | 'both' | null;
    decisionNote?: string | null;
    /** Name of the optional holiday, for 'Holiday' requests. */
    holidayName?: string | null;
  })[];
  optionalHolidays: OptionalHolidaysView;
  // The holiday calendar is not part of this view — per the design it belongs to
  // Leave approvals (Policy & holidays). Holidays are still applied server-side
  // when counting the working days in a request.
  policy: {
    leaveYear: number;
    leavePerMonth: number;
    annualEntitlement: number;
    carryCap: number;
    weeklyOff: string[];
  };
  /** Leave days taken per month of the FY, for the chart. */
  monthlyTaken: { month: string; days: number }[];
}

// ---------------------------------------------------------------- approvals

/** A pending request as the approver sees it, with the consequence of approving. */
export interface PendingApproval {
  id: number;
  ref: string;
  employeeId: number;
  employeeName: string;
  employeeCode: string;
  designation: string | null;
  department?: string | null;
  leaveType: LeaveType;
  fromDate: string;
  toDate: string;
  days: number;
  reason: string;
  appliedOn: string;
  isHalfDay: boolean;
  halfDaySession: HalfDaySession | null;
  /** Balance before the decision, and what it becomes if approved. */
  balanceNow: number;
  balanceAfter: number;
  /** How the days would split if approved right now. */
  paidDays: number;
  unpaidDays: number;
  /**
   * True when approving would cost the employee pay. The balance itself never
   * goes below zero — the shortfall is settled as loss of pay in that month —
   * so this is flagged for an explicit confirmation rather than blocked.
   */
  createsLossOfPay: boolean;
  isTwoLevel?: boolean;
  directApproval?: ApprovalStep | null;
  seniorApproval?: ApprovalStep | null;
  directManagerName?: string | null;
  managerName?: string | null;
  grandManagerName?: string | null;
  hasViewerApproved?: boolean;
  awaitingApproval?: 'direct' | 'senior' | 'both' | null;
  decisionNote?: string | null;
  holidayName?: string | null;
}

/** One row of the consolidated team balances table. */
export interface TeamBalanceRow {
  employeeId: number;
  employeeCode: string;
  employeeName: string;
  designation: string | null;
  opening: number;
  credited: number;
  taken: number;
  lop: number;
  pending: number;
  balance: number;
  lastLeaveOn: string | null;
}

export interface ApprovalsView {
  pending: PendingApproval[];
  balances: TeamBalanceRow[];
  log: (LeaveRequestRecord & {
    employeeId: number;
    employeeName: string;
    reason: string;
    appliedOn: string;
    decidedBy: string | null;
    isHalfDay: boolean;
    halfDaySession: HalfDaySession | null;
    isTwoLevel?: boolean;
    directApproval?: ApprovalStep | null;
    seniorApproval?: ApprovalStep | null;
    directManagerName?: string | null;
    managerName?: string | null;
    decisionNote?: string | null;
    holidayName?: string | null;
  })[];
  policy: {
    leaveYear: number;
    leavePerMonth: number;
    annualEntitlement: number;
    carryCap: number;
  };
  teamSize: number;
  isAdmin?: boolean;
  allManagers?: string[];
}

export interface EditApprovedLeaveDto {
  requestId: number;
  fromDate: string;
  toDate: string;
  isHalfDay: boolean;
  halfDaySession?: HalfDaySession | null;
  leaveType: LeaveType;
  adminNote: string;
}

export interface EditApprovedResult {
  view: ApprovalsView;
  message: string;
  updatedRequest: LeaveRequestRecord;
}

export interface DeleteLeaveResult {
  view: ApprovalsView;
  message: string;
}

export interface DecideLeaveDto {
  requestId: number;
  decision: 'Approved' | 'Rejected';
  note?: string;
}

/** What the approver is told after deciding — the conversion is not silent. */
export interface DecisionResult {
  view: ApprovalsView;
  message: string;
  convertedToUnpaid: boolean;
}

export interface OnLeaveEmployee {
  employeeId: number;
  fullName: string;
  employeeCode: string;
  department: string | null;
  designation: string | null;
  leaveType: LeaveType;
  isHalfDay: boolean;
  halfDaySession: HalfDaySession | null;
  fromDate: string;
  toDate: string;
}
