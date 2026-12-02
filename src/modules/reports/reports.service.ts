import { ILeaveRepository, StoredLeaveRequest } from '../leave/leave.repository.interface';
import {
  computeLedger,
  isSpecialSeniorApprover,
  isTwoLevelDepartment,
  monthKeyOf,
  workingDaysBetween,
} from '../leave/leave.domain';
import { LeaveYearConfig, HolidayRecord } from '../leave/leave.model';
import { IGoalsRepository } from '../goals/goals.repository.interface';
import { goalProgress, goalStatus, periodWindow, GoalRecord } from '../goals/goals.domain';
import {
  ReportCatalogItem,
  ReportColumn,
  ReportFilterDto,
  ReportResult,
  ReportType,
} from './reports.model';
import { IReportsRepository } from './reports.repository.interface';
import { IReportsService } from './reports.service.interface';
import { ICompensationService } from '../compensation/compensation.service.interface';
import { IAuthService } from '../auth/auth.service.interface';
import { IAttendanceRepository } from '../attendance/attendance.repository.interface';
import { IPolicyService } from '../policy/policy.service.interface';
import { IWorkActivityRepository } from '../work-activity/work-activity.repository.interface';
import { IPresenceService } from '../presence/presence.service.interface';
import { addedMinutes, coveredMinutes } from '../work-activity/work-activity.domain';
import {
  datesBetween,
  istNow,
  loadAttendanceDays,
  lopOf,
  paidLeaveOf,
  settleLeaveShortfall,
  shiftLabel,
  timeLabel,
  type AttendanceDay,
} from './reports.attendance';
import { ILeaveService } from '../leave/leave.service.interface';
import { ApiError } from '../../utils/api-error';
import { IOrgRepository } from '../org/org.repository.interface';
import { buildActiveTimeRows, type ActiveTimeView } from './reports.active-time';
import { buildActivityRows, type ActivitiesView } from './reports.activities';
import type { RosterMember } from '../org/org.model';
import { buildIdentities, withStandardColumns } from './reports.identity';
import { breakDayRows, maxBreaks } from './reports.breaks';

const PAYROLL_REPORT_TYPES: ReadonlySet<ReportType> = new Set([
  'salary',
  'pf',
  'provident_fund',
  'pt',
  'profession_tax',
  'tds',
  'loan',
  'loan_details',
  'net_pay',
  'income_tax',
  'appraisals',
]);
/** Attendance-side reports that only admins may open. */
const ADMIN_ONLY_REPORT_TYPES: ReadonlySet<ReportType> = new Set([
  'activity_log',
  'lop',
  'shift_roster',
  'productivity_lop',
]);

/** The Active time tab's longest range: about two months stays readable. */
const ACTIVE_TIME_MAX_DAYS = 62;

import { payStructure, ptOf } from '../salary/salary.domain';
import { computeTaxComputation, TAX_CONFIG } from '../tax/tax.domain';
import { ptFor } from '../salary/salary.domain';

const COMPANY_HEADER = {
  name: 'BAMBINOS LEARNING SOLUTIONS PRIVATE LIMITED',
  address:
    '36/5, Hustlehub Tech Park, Somasundarapalya Main Rd, Adjacent 27th Main Road, ITI Layout, Sector 2, HSR Layout, Haralukunte Village Bengaluru, Bengaluru, Karnataka 560102',
};

const MONTH_NAMES = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'
];

function formatMonthLabel(mKey: string): string {
  const parts = mKey.split('-');
  if (parts.length < 2) return mKey;
  const m = Number(parts[1]);
  return `${MONTH_NAMES[m - 1] || ''} ${parts[0]}`;
}

function formatDisplayDate(iso: string): string {
  if (!iso) return '—';
  const parts = iso.split('-');
  if (parts.length < 3) return iso;
  const m = Number(parts[1]);
  return `${parts[2]} ${MONTH_NAMES[m - 1] || ''} ${parts[0]}`;
}

function getLastDayOfMonth(mKey: string): string {
  const [year, month] = mKey.split('-').map(Number);
  const lastDay = new Date(year, month, 0).getDate();
  const mStr = String(month).padStart(2, '0');
  return `${year}-${mStr}-${String(lastDay).padStart(2, '0')}`;
}

function resolveRange(filter: ReportFilterDto): { from: string; to: string; label: string } {
  const p = filter.period || (filter.from && filter.to ? 'range' : (filter.month ? 'monthly' : 'monthly'));
  const today = istNow().date;

  if (p === 'daily') {
    const d = filter.date || filter.from || today;
    return { from: d, to: d, label: formatDisplayDate(d) };
  }
  if (p === 'weekly') {
    const d = filter.week || filter.from || today;
    const dateObj = new Date(d);
    const day = (dateObj.getDay() + 6) % 7;
    const fromDate = new Date(dateObj.getTime() - day * 24 * 60 * 60 * 1000);
    const toDate = new Date(fromDate.getTime() + 6 * 24 * 60 * 60 * 1000);
    const fromStr = fromDate.toISOString().split('T')[0];
    const toStr = toDate.toISOString().split('T')[0];
    return { from: fromStr, to: toStr, label: `Week of ${formatDisplayDate(fromStr)} — ${formatDisplayDate(toStr)}` };
  }
  if (p === 'monthly') {
    if (filter.date) {
      return { from: filter.date, to: filter.date, label: formatDisplayDate(filter.date) };
    }
    const m = filter.month || today.slice(0, 7);
    return { from: `${m}-01`, to: getLastDayOfMonth(m), label: formatMonthLabel(m) };
  }
  if (p === 'range') {
    const from = filter.from || `${today.slice(0, 7)}-01`;
    const to = filter.to || today;
    return { from, to, label: `${formatDisplayDate(from)} — ${formatDisplayDate(to)}` };
  }
  const currentMonth = Number(today.slice(5, 7));
  const currentYear = Number(today.slice(0, 4));
  const fyStartYear = currentMonth >= 4 ? currentYear : currentYear - 1;
  const fyStart = `${fyStartYear}-04-01`;
  return { from: fyStart, to: today, label: `FY ${fyStartYear}–${(fyStartYear + 1) % 100} to date` };
}

function calculateTenure(fromStr: string, toStr: string): string {
  const from = new Date(fromStr);
  const to = new Date(toStr);
  if (isNaN(from.getTime()) || isNaN(to.getTime())) return '—';

  let months = (to.getFullYear() - from.getFullYear()) * 12 + (to.getMonth() - from.getMonth());
  if (to.getDate() < from.getDate()) months--;
  months = Math.max(0, months);

  const yrs = Math.floor(months / 12);
  const remMos = months % 12;

  if (yrs === 0) return `${remMos} mo${remMos !== 1 ? 's' : ''}`;
  if (remMos === 0) return `${yrs} yr${yrs !== 1 ? 's' : ''}`;
  return `${yrs} yr${yrs !== 1 ? 's' : ''} ${remMos} mo${remMos !== 1 ? 's' : ''}`;
}

export class ReportsService implements IReportsService {
  constructor(
    private readonly repository: IReportsRepository,
    private readonly compensationService: ICompensationService,
    private readonly authService?: IAuthService,
    /**
     * Optional so the service still constructs without it, but every
     * attendance report is wrong without it — they printed a hardcoded 10:04
     * for everyone before this was wired in. See buildAttendance.
     */
    private readonly attendanceRepository?: IAttendanceRepository,
    private readonly policyService?: IPolicyService,
    /** The activity log report's recorded calls and meetings. */
    private readonly workActivityRepository?: IWorkActivityRepository,
    /** The activity log report's admin-panel columns. */
    private readonly presenceService?: IPresenceService,
    private readonly leaveRepository?: ILeaveRepository,
    private readonly goalsRepository?: IGoalsRepository,
    /** Who a manager may see: their reporting tree (the Active time tab). */
    private readonly orgRepository?: IOrgRepository,
    /** The leave ledger, so paid leave the balance could not cover reads as LOP. */
    private readonly leaveService?: ILeaveService,
  ) {}

  /**
   * The Active time tab: panel active time and checked-in time per person per
   * day. An admin sees the whole company; a manager only their reporting tree
   * — the same scope as the rest of Attendance & activity. Anyone else is
   * refused, and ids outside the viewer's scope are dropped, not trusted.
   */
  async getActiveTime(
    viewerId: number,
    options: { from: string; to: string; employeeIds?: number[]; department?: string },
  ): Promise<ActiveTimeView> {
    if (!this.authService || !this.orgRepository || !this.attendanceRepository) {
      throw new ApiError(503, 'Active time is not available right now.');
    }
    const viewer = await this.authService.getCurrentEmployee(viewerId);
    const isAdmin = viewer.tiers.includes('admin');
    if (!isAdmin && !viewer.tiers.includes('manager')) {
      throw ApiError.forbidden('Active time is for managers and admins.');
    }

    const { from, to } = options;
    const dates = datesBetween(from, to, ACTIVE_TIME_MAX_DAYS + 1);
    if (dates.length === 0) throw ApiError.badRequest('The end date must not be before the start date.');
    if (dates.length > ACTIVE_TIME_MAX_DAYS) {
      throw ApiError.badRequest(`Choose at most ${ACTIVE_TIME_MAX_DAYS} days at a time.`);
    }

    // Leavers are included so a past range still shows the days they worked;
    // anyone gone before the range, or not yet joined, is left out.
    // Managers see up to 2 levels below them; admins see the whole company.
    const scope = (await this.orgRepository.findRoster({
      rootId: isAdmin ? null : viewerId,
      includeLeavers: true,
      maxDepth: 2,
    }))
      .filter((m) => (!m.dateOfLeaving || m.dateOfLeaving >= from) && (!m.dateOfJoining || m.dateOfJoining <= to));

    let members = scope;
    if (options.department) members = members.filter((m) => m.department === options.department);
    if (options.employeeIds && options.employeeIds.length > 0) {
      const wanted = new Set(options.employeeIds);
      members = members.filter((m) => wanted.has(m.id));
    }

    const now = istNow();
    const [attendance, panel] = await Promise.all([
      this.attendanceFor(members, from, to),
      this.presenceService
        ? this.presenceService.adminPanelForReport(members.map((m) => m.id), from, to)
        : Promise.resolve(new Map()),
    ]);

    return {
      from,
      to,
      today: now.date,
      dates,
      people: scope
        .map((m) => ({ id: m.id, code: m.employeeCode, name: m.fullName, department: m.department }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      rows: buildActiveTimeRows(members, dates, attendance, panel, now.date, now.time),
    };
  }

  /**
   * The Activities tab: per person per day, panel time and the activities they
   * recorded. Who a manager sees follows the leave approval chain:
   *
   *   admin                   — everyone;
   *   manager                 — their direct reports, plus the reports of those
   *                             reports who are in Sales or Operations (the
   *                             people whose leave they approve at level 2);
   *   senior approver (Rhea)  — the above, plus everyone in Sales or Operations.
   *
   * Ids outside that scope are dropped, not trusted.
   */
  async getActivities(
    viewerId: number,
    options: { from: string; to: string; employeeIds?: number[]; department?: string },
  ): Promise<ActivitiesView> {
    if (!this.authService || !this.orgRepository || !this.attendanceRepository || !this.workActivityRepository) {
      throw new ApiError(503, 'Activities are not available right now.');
    }
    const viewer = await this.authService.getCurrentEmployee(viewerId);
    const isAdmin = viewer.tiers.includes('admin');
    if (!isAdmin && !viewer.tiers.includes('manager')) {
      throw ApiError.forbidden('Activities are for managers and admins.');
    }

    const { from, to } = options;
    const dates = datesBetween(from, to, ACTIVE_TIME_MAX_DAYS + 1);
    if (dates.length === 0) throw ApiError.badRequest('The end date must not be before the start date.');
    if (dates.length > ACTIVE_TIME_MAX_DAYS) {
      throw ApiError.badRequest(`Choose at most ${ACTIVE_TIME_MAX_DAYS} days at a time.`);
    }

    let roster: RosterMember[];
    if (isAdmin) {
      roster = await this.orgRepository.findRoster({ rootId: null, includeLeavers: true });
    } else {
      const tree = await this.orgRepository.findRoster({ rootId: viewerId, includeLeavers: true, maxDepth: 2 });
      roster = tree.filter(
        (m) => m.id !== viewerId && (m.managerId === viewerId || isTwoLevelDepartment(m.department)),
      );
      if (isSpecialSeniorApprover(viewerId, viewer.workEmail)) {
        const seen = new Set(roster.map((m) => m.id));
        const everyone = await this.orgRepository.findRoster({ rootId: null, includeLeavers: true });
        for (const m of everyone) {
          if (m.id !== viewerId && !seen.has(m.id) && isTwoLevelDepartment(m.department)) roster.push(m);
        }
      }
    }
    const scope = roster.filter(
      (m) => (!m.dateOfLeaving || m.dateOfLeaving >= from) && (!m.dateOfJoining || m.dateOfJoining <= to),
    );

    let members = scope;
    if (options.department) members = members.filter((m) => m.department === options.department);
    if (options.employeeIds && options.employeeIds.length > 0) {
      const wanted = new Set(options.employeeIds);
      members = members.filter((m) => wanted.has(m.id));
    }

    const ids = members.map((m) => m.id);
    const [attendance, panel, activities] = await Promise.all([
      this.attendanceFor(members, from, to),
      this.presenceService
        ? this.presenceService.adminPanelForReport(ids, from, to)
        : Promise.resolve(new Map()),
      ids.length > 0
        ? this.workActivityRepository.findRangeForMany(ids, from, to)
        : Promise.resolve(new Map()),
    ]);

    return {
      from,
      to,
      today: istNow().date,
      people: scope
        .map((m) => ({ id: m.id, code: m.employeeCode, name: m.fullName, department: m.department }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      rows: buildActivityRows(members, dates, activities, panel, attendance),
    };
  }

  private filterEmployees(employees: any[], filter: ReportFilterDto): any[] {
    let result = employees;
    if (filter.department && filter.department !== 'ALL') {
      result = result.filter((e) => e.department === filter.department);
    }
    if (filter.employeeId && filter.employeeId !== 'ALL') {
      const empIdStr = String(filter.employeeId);
      result = result.filter((e) => e.id === Number(filter.employeeId) || e.employee_code === empIdStr);
    }
    return result;
  }

  /**
   * Real attendance for a set of employees over a date range.
   *
   * Every attendance report goes through here, so they cannot disagree about
   * who was late or how long somebody worked. Returns an empty map when the
   * repository was not injected, which makes the reports show no activity
   * rather than invented activity.
   */
  private async attendanceFor(
    employees: { id: number }[],
    from: string,
    to: string,
  ): Promise<Map<number, Map<string, AttendanceDay>>> {
    if (!this.attendanceRepository) return new Map();
    // India time: the UTC date is still yesterday until 05:30 IST.
    const now = istNow();
    return loadAttendanceDays(
      this.attendanceRepository,
      employees.map((e) => e.id),
      from,
      to,
      now.date,
      await this.lateGrace(to),
      now.time,
    );
  }

  /**
   * Attendance with the leave ledger applied: a paid leave day the balance
   * could not cover is read as unpaid, exactly as the calendar and the payslip
   * read it. The deduction reports go through here so the two LOP columns of
   * the summary and the LOP report's list agree with both.
   *
   * One ledger per person. Done in batches so a company-wide month does not
   * open a few hundred connections at once.
   */
  private async settledAttendanceFor(
    employees: { id: number }[],
    from: string,
    to: string,
  ): Promise<Map<number, Map<string, AttendanceDay>>> {
    const facts = await this.attendanceFor(employees, from, to);
    if (!this.leaveService) return facts;

    const batch = 20;
    for (let i = 0; i < employees.length; i += batch) {
      await Promise.all(
        employees.slice(i, i + batch).map(async (e) => {
          const days = facts.get(e.id);
          if (!days || days.size === 0) return;
          // No ledger (no leave policy for the year, no profile) means no
          // shortfall to show, not a failed report.
          const months = await this.leaveService!.ledgerRowsThrough(e.id, from, to).catch(() => []);
          if (months.length === 0) return;
          const settled = settleLeaveShortfall([...days.values()], months);
          facts.set(e.id, new Map(settled.map((d) => [d.date, d])));
        }),
      );
    }
    return facts;
  }

  /**
   * The late-login grace from policy, or the statutory-looking default.
   * Reports must agree with My Page about who was late.
   */
  private async lateGrace(date: string): Promise<number> {
    if (!this.policyService) return 15;
    try {
      const fy = await this.policyService.getForDate(date);
      return fy?.lateGraceMinutes ?? 15;
    } catch {
      return 15;
    }
  }

  async getCatalog(actorId?: number): Promise<ReportCatalogItem[]> {
    const all = this.getAllCatalogItems();
    if (!actorId || !this.authService) return all;
    try {
      const viewer = await this.authService.getCurrentEmployee(actorId);
      if (!viewer.tiers.includes('admin')) {
        return all.filter((item) => item.category !== 'Payroll' && !ADMIN_ONLY_REPORT_TYPES.has(item.type));
      }
    } catch {
      return all.filter((item) => item.category !== 'Payroll' && !ADMIN_ONLY_REPORT_TYPES.has(item.type));
    }
    return all;
  }

  private getAllCatalogItems(): ReportCatalogItem[] {
    return [
      // Attendance
      {
        type: 'attendance',
        title: 'Attendance — day by day',
        category: 'Attendance',
        description: 'Daily check-in, check-out, active hours, late arrivals, and status per employee.',
        filterType: 'period',
      },
      {
        type: 'attsummary',
        title: 'Attendance summary — on time, late, absent',
        category: 'Attendance',
        description: 'Consolidated attendance metrics, total active hours, and punctuality percentages.',
        filterType: 'period',
      },
      {
        type: 'late',
        title: 'Late logins',
        category: 'Attendance',
        description: 'Incidents where employee checked in more than 15 minutes past scheduled shift start.',
        filterType: 'period',
      },
      {
        type: 'nologin',
        title: 'No login activity',
        category: 'Attendance',
        description: 'Working days where no punch or login activity was detected.',
        filterType: 'period',
      },
      {
        type: 'active',
        title: 'Daily active hours',
        category: 'Attendance',
        description: 'Recorded active hours per person across days.',
        filterType: 'period',
      },
      {
        type: 'activity_log',
        title: 'Activity log',
        category: 'Attendance',
        description: 'Per employee per day: check-in and check-out, recorded calls and meetings, and admin-panel time.',
        filterType: 'period',
      },
      {
        type: 'lop',
        title: 'Loss of pay (LOP) report',
        category: 'Attendance',
        description: 'Details of Half-Day LOP (late check-in >= 25m) and Full-Day LOP (missed checkout, absent, or manual).',
        filterType: 'period',
      },

      // Payroll
      {
        type: 'salary',
        title: 'Salary register',
        category: 'Payroll',
        description: 'Monthly payroll register with gross, basic, HRA, statutory deductions, and net pay.',
        filterType: 'period',
      },
      {
        type: 'income_tax',
        title: 'Income tax monthly statement',
        category: 'Payroll',
        description: 'Monthly TDS computation, taxable income, slab tax, and cess statement.',
        filterType: 'month',
      },
      {
        type: 'net_pay',
        title: 'Net pay report (bank payout)',
        category: 'Payroll',
        description: 'Bank disbursement advice file with guaranteed zero-padding preservation for account numbers.',
        filterType: 'month',
      },
      {
        type: 'loan',
        title: 'Loans and advances',
        category: 'Payroll',
        description: 'Company loans tracking: opening balance, monthly EMI, closing balance, and tenure.',
        filterType: 'month',
      },
      {
        type: 'pf',
        title: 'Provident fund',
        category: 'Payroll',
        description: 'PF statutory statement covering Employee (12%) and Employer (EPF + EPS) contributions.',
        filterType: 'month',
      },
      {
        type: 'pt',
        title: 'Professional tax',
        category: 'Payroll',
        description: 'State-wise monthly professional tax deduction schedule and gross base.',
        filterType: 'month_state',
      },
      {
        type: 'tds',
        title: 'TDS — new regime',
        category: 'Payroll',
        description: 'Annual income tax computation, slab breakdown, 87A rebate, and marginal relief.',
        filterType: 'none',
      },
      {
        type: 'appraisals',
        title: 'Appraisal & increment report',
        category: 'Payroll',
        description: 'Compensation revisions, increment amount, percentage hike, and revised annual CTC.',
        filterType: 'range',
      },

      // People
      {
        type: 'all_employees',
        title: 'All active employees',
        category: 'People',
        description: 'Directory list of all currently active company employees.',
        filterType: 'none',
      },
      {
        type: 'recent_joinees',
        title: 'Recent joinees',
        category: 'People',
        description: 'Newly onboarded employees with probation dates, manager hierarchy, and experience bracket.',
        filterType: 'range',
      },
      {
        type: 'recent_resignees',
        title: 'Recent resignees',
        category: 'People',
        description: 'Exited staff members, notice status, years in service, PAN, UAN, and exit dates.',
        filterType: 'range',
      },
      {
        type: 'leave',
        title: 'Leave',
        category: 'People',
        description: 'Leave balances, credits this FY, leaves taken, loss of pay, and pending approvals.',
        filterType: 'period',
      },
      {
        type: 'goals',
        title: 'Goals and progress',
        category: 'People',
        description: 'Quarterly and annual performance goals, milestone status, and progress metrics.',
        filterType: 'none',
      },
      {
        type: 'basic',
        title: 'Employee basic information',
        category: 'People',
        description: 'Full profile master record including statutory IDs, shift, bank, CTC, and status.',
        filterType: 'none',
      },
      {
        type: 'shift_roster',
        title: 'Shift timings and weekly offs',
        category: 'People',
        description: 'Every active employee with their shift start, shift end and weekly off days, as set today.',
        filterType: 'none',
      },
      {
        type: 'productivity_lop',
        title: 'Productivity auto LOP marked',
        category: 'Attendance',
        description: 'Sales days the productivity rule marked as LOP: panel + activity time below 8h 06m.',
        filterType: 'period',
      },
      {
        type: 'breaks',
        title: 'Breaks',
        category: 'Attendance',
        description: 'Every break taken, each in its own column, with the day’s total and what was left of the hour.',
        filterType: 'period',
      },
    ];
  }

  async generateReport(filter: ReportFilterDto, actorId: number): Promise<ReportResult> {
    if (PAYROLL_REPORT_TYPES.has(filter.type)) {
      if (this.authService && actorId) {
        const viewer = await this.authService.getCurrentEmployee(actorId);
        if (!viewer.tiers.includes('admin')) {
          throw ApiError.forbidden('Only administrators can access payroll and compensation reports.');
        }
      }
    }

    if (ADMIN_ONLY_REPORT_TYPES.has(filter.type)) {
      const viewer = this.authService && actorId ? await this.authService.getCurrentEmployee(actorId) : null;
      if (!viewer?.tiers.includes('admin')) {
        throw ApiError.forbidden('Only administrators can access this report.');
      }
    }

    // Every report starts with the same six identity columns — EMP Id, name,
    // manager, designation, department, head of department — added here once
    // rather than in each builder. See reports.identity.
    const [report, identityRows] = await Promise.all([
      this.buildReport(filter),
      this.repository.findIdentities(),
    ]);
    return withStandardColumns(report, buildIdentities(identityRows));
  }

  private buildReport(filter: ReportFilterDto): Promise<ReportResult> {
    switch (filter.type) {
      case 'activity_log':
        return this.buildActivityLog(filter);
      case 'attendance':
        return this.buildAttendance(filter);
      case 'attsummary':
        return this.buildAttendanceSummary(filter);
      case 'late':
        return this.buildLateLogins(filter);
      case 'nologin':
        return this.buildNoLogin(filter);
      case 'lop':
        return this.buildLopReport(filter);
      case 'active':
        return this.buildActiveHours(filter);
      case 'salary':
        return this.buildSalaryRegister(filter);
      case 'income_tax':
        return this.buildIncomeTax(filter);
      case 'loan':
      case 'loan_details':
        return this.buildLoanDetails(filter);
      case 'net_pay':
        return this.buildNetPay(filter);
      case 'pf':
      case 'provident_fund':
        return this.buildProvidentFund(filter);
      case 'pt':
      case 'profession_tax':
        return this.buildProfessionTax(filter);
      case 'tds':
        return this.buildTds(filter);
      case 'appraisals':
        return this.buildAppraisals(filter);
      case 'all_employees':
        return this.buildAllEmployees(filter);
      case 'recent_joinees':
        return this.buildRecentJoinees(filter);
      case 'recent_resignees':
        return this.buildRecentResignees(filter);
      case 'leave':
        return this.buildLeave(filter);
      case 'goals':
        return this.buildGoals(filter);
      case 'basic':
        return this.buildBasicInfo(filter);
      case 'shift_roster':
        return this.buildShiftRoster(filter);
      case 'productivity_lop':
        return this.buildProductivityLop(filter);
      case 'breaks':
        return this.buildBreaks(filter);
      default:
        return this.buildAllEmployees(filter);
    }
  }

  /**
   * Breaks — one row per person per shift day they took one, each break in its
   * own column (Break 1, Break 2, …), then the count, the total and what was
   * left of the hour. The six identity columns are added in generateReport.
   */
  private async buildBreaks(filter: ReportFilterDto): Promise<ReportResult> {
    const range = resolveRange(filter);
    const [allEmployees, breaks] = await Promise.all([
      this.repository.findActiveEmployees(filter.department),
      this.repository.findBreaks(range.from, range.to),
    ]);
    const employees = this.filterEmployees(allEmployees, filter);
    const byId = new Map<number, (typeof employees)[number]>(employees.map((e) => [e.id, e]));

    const now = istNow();
    const days = breakDayRows(
      breaks.filter((b) => byId.has(b.employee_id)),
      `${now.date} ${now.time.slice(0, 5)}`,
    );
    const breakColumns = Math.max(1, maxBreaks(days));

    const columns: ReportColumn[] = [
      { key: 'date', label: 'Date', width: '110px' },
      { key: 'day', label: 'Day', width: '60px' },
      { key: 'shift', label: 'Shift', width: '110px' },
      ...Array.from({ length: breakColumns }, (_, i) => ({
        key: `break${i + 1}`,
        label: `Break ${i + 1}`,
        width: '200px',
      })),
      { key: 'breakCount', label: 'Breaks taken', isNumeric: true },
      { key: 'totalMinutes', label: 'Total break (min)', isNumeric: true },
      { key: 'remainingMinutes', label: 'Remaining (min)', isNumeric: true },
    ];

    let totalMinutes = 0;
    let totalBreaks = 0;
    const rows = days.map((d) => {
      const e = byId.get(d.employeeId);
      totalMinutes += d.totalMinutes;
      totalBreaks += d.breaks.length;
      const cells: Record<string, string> = {};
      d.breaks.forEach((text, i) => {
        cells[`break${i + 1}`] = text;
      });
      return {
        _employeeId: d.employeeId,
        date: formatDisplayDate(d.workDate),
        day: new Intl.DateTimeFormat('en-GB', { weekday: 'short', timeZone: 'UTC' }).format(
          new Date(`${d.workDate}T00:00:00Z`),
        ),
        shift:
          e?.shift_start && e?.shift_end
            ? `${String(e.shift_start).slice(0, 5)}–${String(e.shift_end).slice(0, 5)}`
            : '—',
        ...cells,
        breakCount: d.breaks.length,
        totalMinutes: d.totalMinutes,
        remainingMinutes: d.remainingMinutes,
      };
    });

    return {
      type: 'breaks',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: 'Breaks',
        periodLabel: range.label,
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
      },
      columns,
      rows,
      totals: {
        code: 'Total',
        breakCount: totalBreaks,
        totalMinutes,
      },
    };
  }

  /**
   * Activity log — admins only. One row per employee per day: the check-in
   * stretch, calls and meetings they recorded, and time on the new admin panel.
   *
   * Recorded activities add only the time outside check-in, as on My Page. The
   * admin-panel table holds a daily total, not times, so its overlap with the
   * rest cannot be taken out: the total adds it as it is, and says so.
   */
  private async buildActivityLog(filter: ReportFilterDto): Promise<ReportResult> {
    const range = resolveRange(filter);
    let employees = await this.repository.findActiveEmployees(filter.department);
    if (filter.department && filter.department !== 'ALL') {
      employees = employees.filter((e) => e.department === filter.department);
    }
    if (filter.employeeId && filter.employeeId !== 'ALL') {
      employees = employees.filter(
        (e) => e.id === Number(filter.employeeId) || e.employee_code === String(filter.employeeId),
      );
    }
    const ids = employees.map((e) => e.id);
    const now = istNow();

    const [facts, recorded, adminPanel] = await Promise.all([
      this.attendanceFor(employees, range.from, range.to),
      this.workActivityRepository
        ? this.workActivityRepository.findRangeForMany(ids, range.from, range.to)
        : Promise.resolve(new Map()),
      this.presenceService
        ? this.presenceService.adminPanelForReport(ids, range.from, range.to)
        : Promise.resolve(null),
    ]);
    const showAdmin = adminPanel !== null;

    const LABEL: Record<string, string> = {
      phone_call: 'Phone call',
      external_meeting: 'External meeting',
      other: 'Other',
    };
    const hours = (minutes: number) => Number((minutes / 60).toFixed(2));

    const columns: ReportColumn[] = [
      { key: 'date', label: 'Date', width: '110px' },
      { key: 'day', label: 'Day', width: '60px' },
      { key: 'code', label: 'Code', width: '100px' },
      { key: 'employee', label: 'Employee', width: '200px' },
      { key: 'department', label: 'Department', width: '150px' },
      { key: 'status', label: 'Status', width: '110px' },
      { key: 'login', label: 'Check-in', width: '90px' },
      { key: 'logout', label: 'Check-out', width: '90px' },
      { key: 'checkedInHours', label: 'Checked-in hours', isNumeric: true },
      { key: 'activityCount', label: 'Activities', isNumeric: true },
      { key: 'activityHours', label: 'Activity hours (added)', isNumeric: true },
      { key: 'activityDetails', label: 'Activity details', width: '320px' },
      ...(showAdmin
        ? [
            { key: 'adminHours', label: 'Admin panel hours', isNumeric: true },
            { key: 'adminFirst', label: 'Admin first seen', width: '100px' },
            { key: 'adminLast', label: 'Admin last seen', width: '100px' },
            { key: 'adminVisits', label: 'Admin visits', isNumeric: true },
          ]
        : []),
      { key: 'totalHours', label: 'Total active hours', isNumeric: true },
    ];

    const rows: Record<string, any>[] = [];
    for (const d of datesBetween(range.from, range.to, 62)) {
      for (const e of employees) {
        const day = facts.get(e.id)?.get(d);
        // No entry means the person had already left before this date.
        if (!day) continue;

        const punch = day.loginAt ? [{ from: day.loginAt, to: day.logoutAt }] : [];
        // Still checked in today: count up to now, as the hover box does.
        const checkedInMin =
          day.loginAt && !day.logoutAt && d === now.date
            ? coveredMinutes(punch, now.time)
            : Math.round(day.activeHours * 60);

        const acts = ((recorded.get(e.id) ?? []) as {
          date: string; type: string; startTime: string; endTime: string; note: string | null;
        }[]).filter((a) => a.date === d);
        const addedMin = addedMinutes(
          punch,
          acts.map((a) => ({ from: a.startTime, to: a.endTime })),
          now.time,
        );
        const panel = showAdmin ? adminPanel.get(e.id)?.get(d) : undefined;
        const adminMin = panel ? Math.round(panel.activeSeconds / 60) : 0;

        rows.push({
          date: formatDisplayDate(d),
          day: day.dayName,
          _employeeId: e.id,
          code: e.employee_code,
          employee: e.full_name,
          department: e.department || 'General',
          status: day.status,
          login: timeLabel(day.loginAt),
          logout: day.loginAt && !day.logoutAt ? 'still in' : timeLabel(day.logoutAt),
          checkedInHours: hours(checkedInMin),
          activityCount: acts.length,
          activityHours: hours(addedMin),
          activityDetails:
            acts
              .map((a) => `${a.startTime}–${a.endTime} ${LABEL[a.type] ?? a.type}${a.note ? `: ${a.note}` : ''}`)
              .join('; ') || '—',
          ...(showAdmin
            ? {
                adminHours: hours(adminMin),
                adminFirst: panel?.firstSeen ?? '—',
                adminLast: panel?.lastSeen ?? '—',
                adminVisits: panel?.sessions ?? 0,
              }
            : {}),
          totalHours: hours(checkedInMin + addedMin + adminMin),
        });
      }
    }

    const note = showAdmin
      ? 'Total = checked-in + recorded activities (only time outside check-in) + admin-panel time. Admin-panel time is a daily total without times, so where it overlaps check-in it is counted twice. Admin-panel data starts 17 Oct 2026.'
      : 'Total = checked-in + recorded activities (only time outside check-in).';

    return {
      type: 'activity_log',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: 'Activity log',
        periodLabel: range.label,
        generatedAt: new Date().toISOString(),
        totalRecords: employees.length,
        note,
      },
      note,
      columns,
      rows,
    };
  }

  // Attendance - day by day
  private async buildAttendance(filter: ReportFilterDto): Promise<ReportResult> {
    const range = resolveRange(filter);
    let employees = await this.repository.findActiveEmployees(filter.department);
    if (filter.department && filter.department !== 'ALL') {
      employees = employees.filter((e) => e.department === filter.department);
    }
    if (filter.employeeId && filter.employeeId !== 'ALL') {
      employees = employees.filter((e) => e.id === Number(filter.employeeId) || e.employee_code === String(filter.employeeId));
    }

    const columns: ReportColumn[] = [
      { key: 'date', label: 'Date', width: '110px' },
      { key: 'day', label: 'Day', width: '60px' },
      { key: 'code', label: 'Code', width: '100px' },
      { key: 'employee', label: 'Employee', width: '200px' },
      { key: 'manager', label: 'Reporting manager', width: '180px' },
      { key: 'workMode', label: 'Work mode', width: '100px' },
      { key: 'department', label: 'Department', width: '160px' },
      { key: 'shift', label: 'Shift', width: '120px' },
      { key: 'login', label: 'Login', width: '90px' },
      { key: 'logout', label: 'Logout', width: '90px' },
      { key: 'activeHours', label: 'Active hours', width: '110px', isNumeric: true },
      { key: 'lateBy', label: 'Late by (min)', width: '110px', isNumeric: true },
      { key: 'status', label: 'Status', width: '120px' },
    ];

    const facts = await this.attendanceFor(employees, range.from, range.to);
    const dates = datesBetween(range.from, range.to, 62);

    const rows: Record<string, any>[] = [];
    for (const d of dates) {
      for (const e of employees) {
        const day = facts.get(e.id)?.get(d);
        // No entry means the person had already left before this date.
        if (!day) continue;
        rows.push({
          date: formatDisplayDate(d),
          day: day.dayName,
          _employeeId: e.id,
          code: e.employee_code,
          employee: e.full_name,
          // Dash rather than blank: a blank cell reads as missing data, and the
          // top of the tree genuinely has no manager.
          manager: e.manager_name || '—',
          workMode: e.work_mode || '—',
          department: e.department || 'General',
          shift: shiftLabel(day),
          login: timeLabel(day.loginAt),
          logout: timeLabel(day.logoutAt),
          activeHours: Number(day.activeHours.toFixed(2)),
          lateBy: day.lateByMinutes,
          status: day.status,
        });
      }
    }

    return {
      type: 'attendance',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: 'Attendance — day by day',
        periodLabel: range.label,
        generatedAt: new Date().toISOString(),
        totalRecords: employees.length,
      },
      columns,
      rows,
    };
  }

  // Attendance summary
  private async buildAttendanceSummary(filter: ReportFilterDto): Promise<ReportResult> {
    const range = resolveRange(filter);
    const allEmployees = await this.repository.findActiveEmployees(filter.department);
    const employees = this.filterEmployees(allEmployees, filter);

    const columns: ReportColumn[] = [
      { key: 'code', label: 'Code', width: '100px' },
      { key: 'employee', label: 'Employee', width: '200px' },
      { key: 'department', label: 'Department', width: '160px' },
      { key: 'workingDays', label: 'Working days', isNumeric: true },
      { key: 'onTime', label: 'On time', isNumeric: true },
      { key: 'late', label: 'Late', isNumeric: true },
      { key: 'noLogin', label: 'No login', isNumeric: true },
      { key: 'halfDay', label: 'Half day', isNumeric: true },
      { key: 'leave', label: 'Earned leave', isNumeric: true },
      { key: 'halfDayLop', label: 'Half-day LOP', isNumeric: true },
      { key: 'fullDayLop', label: 'Full-day LOP', isNumeric: true },
      { key: 'weeklyOff', label: 'Weekly off', isNumeric: true },
      { key: 'holiday', label: 'Holiday', isNumeric: true },
      { key: 'totalActive', label: 'Total active hours', isNumeric: true },
      { key: 'avgActive', label: 'Avg active hours', isNumeric: true },
      { key: 'punctuality', label: 'Punctuality %', isNumeric: true },
    ];

    const facts = await this.settledAttendanceFor(employees, range.from, range.to);

    const rows = employees.map((e) => {
      const days = [...(facts.get(e.id)?.values() ?? [])];
      const count = (status: string) => days.filter((d) => d.status === status).length;

      const onTime = count('On time');
      const late = count('Late');
      const halfDay = count('Half day');
      // A day whose shift has not started is not yet a working day anyone can
      // be judged on, so 'Not in yet' stays out of both.
      const noLogin = count('No login');
      const weeklyOff = count('Weekly off');
      const holiday = count('Holiday');

      // Working days are the calendar: every day in the period the person was
      // employed, less their weekly offs and declared holidays. A day on leave
      // is still a working day — it is one they were paid, or charged, for.
      const workingDays = days.length - weeklyOff - holiday;

      // Paid leave only. Unpaid days are a deduction, listed in their own two
      // columns by the same rule the LOP report applies day by day.
      const leave = Math.round(days.reduce((sum, d) => sum + paidLeaveOf(d), 0) * 10) / 10;
      const halfDayLop = days.filter((d) => lopOf(d) === 'half').length;
      const fullDayLop = days.filter((d) => lopOf(d) === 'full').length;

      // Days the person was expected in and judged on — what the hours average
      // and the punctuality divide by. Leave days would only dilute both.
      const attended = onTime + late + halfDay + noLogin;
      const totalActive = days.reduce((sum, d) => sum + d.activeHours, 0);

      return {
        _employeeId: e.id,
        code: e.employee_code,
        employee: e.full_name,
        department: e.department || 'General',
        workingDays,
        onTime,
        late,
        noLogin,
        halfDay,
        leave,
        halfDayLop,
        fullDayLop,
        weeklyOff,
        holiday,
        totalActive: Number(totalActive.toFixed(1)),
        avgActive: attended > 0 ? Number((totalActive / attended).toFixed(1)) : 0,
        // Zero attended days gives no punctuality at all. Showing 0% would read
        // as "always late" for somebody who was on leave for the period.
        punctuality: attended > 0 ? `${((onTime / attended) * 100).toFixed(1)}%` : '—',
      };
    });

    return {
      type: 'attsummary',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: 'Attendance summary — on time, late, absent',
        periodLabel: range.label,
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
      },
      columns,
      rows,
    };
  }

  // Late logins
  private async buildLateLogins(filter: ReportFilterDto): Promise<ReportResult> {
    const range = resolveRange(filter);
    const allEmployees = await this.repository.findActiveEmployees(filter.department);
    const employees = this.filterEmployees(allEmployees, filter);

    const columns: ReportColumn[] = [
      { key: 'date', label: 'Date', width: '110px' },
      { key: 'day', label: 'Day', width: '70px' },
      { key: 'code', label: 'Code', width: '100px' },
      { key: 'employee', label: 'Employee', width: '200px' },
      { key: 'department', label: 'Department', width: '160px' },
      { key: 'shiftStart', label: 'Shift start', width: '110px' },
      { key: 'login', label: 'Actual login', width: '110px' },
      { key: 'lateBy', label: 'Late by (min)', width: '110px', isNumeric: true },
      { key: 'activeHours', label: 'Active hours', width: '110px', isNumeric: true },
    ];

    const facts = await this.attendanceFor(employees, range.from, range.to);
    const grace = await this.lateGrace(range.to);

    // Only the days somebody actually was late, newest first — this is an
    // exception report, so a row per person per day would bury the exceptions.
    const rows = employees
      .flatMap((e) =>
        [...(facts.get(e.id)?.values() ?? [])]
          .filter((d) => d.status === 'Late')
          .map((d) => ({
            date: formatDisplayDate(d.date),
            day: d.dayName,
            _employeeId: e.id,
            code: e.employee_code,
            employee: e.full_name,
            department: e.department || 'General',
            shiftStart: d.shiftStart.slice(0, 5),
            login: timeLabel(d.loginAt),
            lateBy: d.lateByMinutes,
            activeHours: Number(d.activeHours.toFixed(2)),
            _sort: d.date,
          })),
      )
      .sort((a, b) => (a._sort < b._sort ? 1 : a._sort > b._sort ? -1 : 0))
      .map(({ _sort, ...row }) => row);

    const note = `A login more than ${grace} minutes after shift start is treated as late.`;

    return {
      type: 'late',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: 'Late logins',
        periodLabel: range.label,
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
        note,
      },
      note,
      columns,
      rows,
    };
  }

  // No login activity
  private async buildNoLogin(filter: ReportFilterDto): Promise<ReportResult> {
    const range = resolveRange(filter);
    const allEmployees = await this.repository.findActiveEmployees(filter.department);
    const employees = this.filterEmployees(allEmployees, filter);

    const columns: ReportColumn[] = [
      { key: 'date', label: 'Date', width: '110px' },
      { key: 'day', label: 'Day', width: '70px' },
      { key: 'code', label: 'Code', width: '100px' },
      { key: 'employee', label: 'Employee', width: '200px' },
      { key: 'department', label: 'Department', width: '160px' },
      { key: 'manager', label: 'Manager', width: '180px' },
      { key: 'shift', label: 'Shift', width: '120px' },
      { key: 'status', label: 'Status', width: '150px' },
    ];

    const facts = await this.attendanceFor(employees, range.from, range.to);

    // 'No login' is a working day with nothing on it once the shift has
    // started — weekly offs, holidays and approved leave are already taken
    // out, which is exactly what the note below promises.
    const rows = employees
      .flatMap((e) =>
        [...(facts.get(e.id)?.values() ?? [])]
          .filter((d) => d.status === 'No login')
          .map((d) => ({
            date: formatDisplayDate(d.date),
            day: d.dayName,
            _employeeId: e.id,
            code: e.employee_code,
            employee: e.full_name,
            department: e.department || 'General',
            manager: e.manager_name || '—',
            shift: shiftLabel(d),
            status: 'No login activity',
            _sort: d.date,
          })),
      )
      .sort((a, b) => (a._sort < b._sort ? 1 : a._sort > b._sort ? -1 : 0))
      .map(({ _sort, ...row }) => row);

    return {
      type: 'nologin',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: 'No login activity',
        periodLabel: range.label,
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
        note: 'Working days with no system activity at all — excludes approved leave, weekly offs and holidays.',
      },
      note: 'Working days with no system activity at all — excludes approved leave, weekly offs and holidays.',
      columns,
      rows,
    };
  }

  // Loss of pay (LOP) report
  private async buildLopReport(filter: ReportFilterDto): Promise<ReportResult> {
    const range = resolveRange(filter);
    const allEmployees = await this.repository.findActiveEmployees(filter.department);
    const employees = this.filterEmployees(allEmployees, filter);

    const columns: ReportColumn[] = [
      { key: 'date', label: 'Date', width: '110px' },
      { key: 'day', label: 'Day', width: '70px' },
      { key: 'code', label: 'Code', width: '100px' },
      { key: 'employee', label: 'Employee', width: '190px' },
      { key: 'department', label: 'Department', width: '150px' },
      { key: 'manager', label: 'Manager', width: '160px' },
      { key: 'lopCategory', label: 'Category', width: '140px' },
      { key: 'lopDays', label: 'Deduction', width: '90px', isNumeric: true },
      { key: 'checkIn', label: 'Check-in', width: '90px' },
      { key: 'checkOut', label: 'Check-out', width: '90px' },
      { key: 'lateBy', label: 'Late by (min)', width: '100px', isNumeric: true },
      { key: 'reason', label: 'Reason / Trigger', width: '280px' },
    ];

    if (employees.length === 0) {
      return {
        type: 'lop',
        meta: {
          companyName: COMPANY_HEADER.name,
          companyAddress: COMPANY_HEADER.address,
          reportTitle: 'Loss of pay (LOP) report',
          periodLabel: range.label,
          generatedAt: new Date().toISOString(),
          totalRecords: 0,
        },
        columns,
        rows: [],
      };
    }

    const facts = await this.settledAttendanceFor(employees, range.from, range.to);

    const empIds = employees.map((e) => e.id);
    let approvedLeaves: StoredLeaveRequest[] = [];
    if (this.leaveRepository && empIds.length > 0) {
      try {
        approvedLeaves = await this.leaveRepository.findRequestsForEmployees(
          empIds,
          range.from,
          range.to,
          10000,
        );
      } catch {
        approvedLeaves = [];
      }
    }

    const approvedUnpaidMap = new Map<string, StoredLeaveRequest>();
    for (const req of approvedLeaves) {
      if (req.status === 'Approved' && req.leaveType === 'Unpaid') {
        const reqDays = datesBetween(
          req.fromDate < range.from ? range.from : req.fromDate,
          req.toDate > range.to ? range.to : req.toDate,
        );
        for (const dStr of reqDays) {
          approvedUnpaidMap.set(`${req.employeeId}|${dStr}`, req);
        }
      }
    }

    interface LopItem {
      date: string;
      /** For the standard identity columns — see reports.identity. */
      _employeeId: number;
      day: string;
      code: string;
      employee: string;
      department: string;
      manager: string;
      /** Only unpaid days belong here: this is the deduction list, not a lateness list. */
      lopCategory: 'Half-Day LOP' | 'Full-Day LOP';
      lopDays: number;
      checkIn: string;
      checkOut: string;
      lateBy: number | string;
      reason: string;
      _sort: string;
    }

    const itemsMap = new Map<string, LopItem>();

    for (const e of employees) {
      const days = facts.get(e.id);
      if (!days) continue;

      for (const d of days.values()) {
        const key = `${e.id}|${d.date}`;
        const leaveReq = approvedUnpaidMap.get(key);

        // 1. Auto-closed: Missed check-out (takes priority over generic LOP)
        const isMissedCheckout =
          d.editNote?.includes('Missed check-out') ||
          (d.status === 'Leave' && d.leaveType === 'Unpaid' && d.loginAt && !d.logoutAt && d.activeHours === 0);

        if (isMissedCheckout) {
          itemsMap.set(key, {
            date: formatDisplayDate(d.date),
            day: d.dayName,
            _employeeId: e.id,
            code: e.employee_code,
            employee: e.full_name,
            department: e.department || 'General',
            manager: e.manager_name || '—',
            lopCategory: 'Full-Day LOP',
            lopDays: 1.0,
            checkIn: timeLabel(d.loginAt),
            checkOut: '—',
            lateBy: d.lateByMinutes > 0 ? d.lateByMinutes : '—',
            reason: 'Auto-closed: Missed check-out (LOP)',
            _sort: d.date,
          });
          continue;
        }

        // 2. Late check-in >= 25 min, charged as an unpaid half day. A late
        //    punch the balance paid for (Earned, before 25 Nov 2026) or that
        //    was never charged at all is not loss of pay, so it is not listed.
        //    A full unpaid day with a late punch falls through to 4.
        if (d.lateByMinutes >= 25 && d.loginAt && d.leaveType === 'Unpaid' && d.status === 'Half day') {
          itemsMap.set(key, {
            date: formatDisplayDate(d.date),
            day: d.dayName,
            _employeeId: e.id,
            code: e.employee_code,
            employee: e.full_name,
            department: e.department || 'General',
            manager: e.manager_name || '—',
            lopCategory: 'Half-Day LOP',
            lopDays: 0.5,
            checkIn: timeLabel(d.loginAt),
            checkOut: timeLabel(d.logoutAt),
            lateBy: d.lateByMinutes,
            reason:
              d.editNote ||
              leaveReq?.reason ||
              `Late check-in by ${d.lateByMinutes}m (0.5 Unpaid LOP)`,
            _sort: d.date,
          });
          continue;
        }

        // 3. No login activity (Absent on past working day)
        if (d.status === 'No login') {
          itemsMap.set(key, {
            date: formatDisplayDate(d.date),
            day: d.dayName,
            _employeeId: e.id,
            code: e.employee_code,
            employee: e.full_name,
            department: e.department || 'General',
            manager: e.manager_name || '—',
            lopCategory: 'Full-Day LOP',
            lopDays: 1.0,
            checkIn: '—',
            checkOut: '—',
            lateBy: '—',
            reason: 'No login activity (Absent)',
            _sort: d.date,
          });
          continue;
        }

        // 4. Admin marked or stored Unpaid leave (LOP)
        if (d.leaveType === 'Unpaid') {
          const isHalf = d.status === 'Half day';
          const defaultReason = isHalf ? 'Marked by admin: Half-Day LOP' : 'Marked by admin: Full-Day LOP';
          const reason =
            d.editNote
              ? d.editNote.startsWith('Marked') || d.editNote.startsWith('Auto') || d.editNote.startsWith('Leave balance')
                ? d.editNote
                : `Marked by admin: ${d.editNote}`
              : leaveReq
              ? leaveReq.reason || leaveReq.decisionNote || defaultReason
              : defaultReason;

          itemsMap.set(key, {
            date: formatDisplayDate(d.date),
            day: d.dayName,
            _employeeId: e.id,
            code: e.employee_code,
            employee: e.full_name,
            department: e.department || 'General',
            manager: e.manager_name || '—',
            lopCategory: isHalf ? 'Half-Day LOP' : 'Full-Day LOP',
            lopDays: isHalf ? 0.5 : 1.0,
            checkIn: timeLabel(d.loginAt),
            checkOut: timeLabel(d.logoutAt),
            lateBy: d.lateByMinutes > 0 ? d.lateByMinutes : '—',
            reason,
            _sort: d.date,
          });
          continue;
        }

        // 5. Approved Unpaid leave request not already matched
        if (leaveReq) {
          const isHalf = leaveReq.isHalfDay;
          itemsMap.set(key, {
            date: formatDisplayDate(d.date),
            day: d.dayName,
            _employeeId: e.id,
            code: e.employee_code,
            employee: e.full_name,
            department: e.department || 'General',
            manager: e.manager_name || '—',
            lopCategory: isHalf ? 'Half-Day LOP' : 'Full-Day LOP',
            lopDays: isHalf ? 0.5 : 1.0,
            checkIn: timeLabel(d.loginAt),
            checkOut: timeLabel(d.logoutAt),
            lateBy: d.lateByMinutes > 0 ? d.lateByMinutes : '—',
            reason: leaveReq.reason || leaveReq.decisionNote || (isHalf ? 'Approved Unpaid Leave (Half Day)' : 'Approved Unpaid Leave (Full Day)'),
            _sort: d.date,
          });
        }
      }
    }

    let allItems = Array.from(itemsMap.values());

    // Filter by lopCategory if specified
    if (filter.lopCategory === 'half_day') {
      allItems = allItems.filter((i) => i.lopCategory === 'Half-Day LOP');
    } else if (filter.lopCategory === 'full_day') {
      allItems = allItems.filter((i) => i.lopCategory === 'Full-Day LOP');
    }

    const rows = allItems
      .sort((a, b) => (a._sort < b._sort ? 1 : a._sort > b._sort ? -1 : a.employee.localeCompare(b.employee)))
      .map(({ _sort, ...row }) => row);

    const totalLopDays = Number(rows.reduce((sum, r) => sum + r.lopDays, 0).toFixed(1));
    const fullDayCount = rows.filter((r) => r.lopCategory === 'Full-Day LOP').length;
    const halfDayCount = rows.filter((r) => r.lopCategory === 'Half-Day LOP').length;

    const note = `Loss of pay (LOP) report covering Half-Day LOP (${halfDayCount}) and Full-Day LOP (${fullDayCount}). Total LOP deduction: ${totalLopDays} day${totalLopDays === 1 ? '' : 's'}.`;

    return {
      type: 'lop',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: 'Loss of pay (LOP) report',
        periodLabel: range.label,
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
        note,
      },
      note,
      columns,
      rows,
      totals: {
        date: 'Total',
        lopDays: totalLopDays,
      },
    };
  }

  // Daily active hours
  private async buildActiveHours(filter: ReportFilterDto): Promise<ReportResult> {
    const range = resolveRange(filter);
    const allEmployees = await this.repository.findActiveEmployees(filter.department);
    const employees = this.filterEmployees(allEmployees, filter);

    const columns: ReportColumn[] = [
      { key: 'date', label: 'Date', width: '110px' },
      { key: 'day', label: 'Day', width: '70px' },
      { key: 'code', label: 'Code', width: '100px' },
      { key: 'employee', label: 'Employee', width: '200px' },
      { key: 'department', label: 'Department', width: '160px' },
      { key: 'login', label: 'Login', width: '100px' },
      { key: 'logout', label: 'Logout', width: '100px' },
      { key: 'activeHours', label: 'Active hours', width: '110px', isNumeric: true },
      { key: 'status', label: 'Status', width: '120px' },
    ];

    const facts = await this.attendanceFor(employees, range.from, range.to);
    const dates = datesBetween(range.from, range.to, 62);

    // Days somebody was expected in. A page of weekly offs and holidays
    // showing a dash under "active hours" tells nobody anything.
    const rows: Record<string, any>[] = [];
    for (const d of dates) {
      for (const e of employees) {
        const day = facts.get(e.id)?.get(d);
        if (!day) continue;
        if (day.status === 'Weekly off' || day.status === 'Holiday') continue;
        rows.push({
          date: formatDisplayDate(d),
          day: day.dayName,
          _employeeId: e.id,
          code: e.employee_code,
          employee: e.full_name,
          department: e.department || 'General',
          login: timeLabel(day.loginAt),
          logout: timeLabel(day.logoutAt),
          activeHours: Number(day.activeHours.toFixed(2)),
          status: day.status,
        });
      }
    }

    return {
      type: 'active',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: 'Daily active hours',
        periodLabel: range.label,
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
      },
      columns,
      rows,
    };
  }

  // Salary register
  private async buildSalaryRegister(filter: ReportFilterDto): Promise<ReportResult> {
    const month = filter.month || istNow().date.slice(0, 7);
    const allEmployees = await this.repository.findActiveEmployees(filter.department);
    const employees = this.filterEmployees(allEmployees, filter);
    const ids = employees.map((e) => e.id);
    const compMap = await this.compensationService.getCurrentForMany(ids);
    const loans = await this.repository.findLoans();
    const loanMap = new Map<number, number>();
    for (const l of loans) {
      if (l.status === 'active') loanMap.set(l.employee_id, Number(l.emi));
    }

    const columns: ReportColumn[] = [
      { key: 'month', label: 'Month', width: '100px' },
      { key: 'code', label: 'Code', width: '100px' },
      { key: 'employee', label: 'Employee', width: '200px' },
      { key: 'department', label: 'Department', width: '150px' },
      { key: 'daysPaid', label: 'Days paid', isNumeric: true },
      { key: 'lopDays', label: 'LOP days', isNumeric: true },
      { key: 'basic', label: 'Basic', isNumeric: true, isCurrency: true },
      { key: 'hra', label: 'HRA', isNumeric: true, isCurrency: true },
      { key: 'special', label: 'Special allowance', isNumeric: true, isCurrency: true },
      { key: 'gross', label: 'Gross', isNumeric: true, isCurrency: true },
      { key: 'pf', label: 'PF (employee)', isNumeric: true, isCurrency: true },
      { key: 'pt', label: 'Professional tax', isNumeric: true, isCurrency: true },
      { key: 'tds', label: 'TDS', isNumeric: true, isCurrency: true },
      { key: 'loan', label: 'Loan EMI', isNumeric: true, isCurrency: true },
      { key: 'ded', label: 'Total deductions', isNumeric: true, isCurrency: true },
      { key: 'net', label: 'Net pay', isNumeric: true, isCurrency: true },
    ];

    let sumGross = 0;
    let sumPf = 0;
    let sumPt = 0;
    let sumTds = 0;
    let sumLoan = 0;
    let sumDed = 0;
    let sumNet = 0;

    const rows = employees.map((e) => {
      const comp = compMap.get(e.id);
      const ctc = comp ? comp.ctc : 600000;
      const s = payStructure(ctc, comp?.components);
      const gross = Math.round(ctc / 12);
      const pf = s.eePfM;
      const pt = ptOf(comp?.components, e.work_state || 'Karnataka', gross);
      const loanEmi = loanMap.get(e.id) ?? 0;

      const taxComp = computeTaxComputation(s.basicA, s.hraA, s.specialA, comp?.variablePay ?? 0, comp?.bonus ?? 0);
      const tds = taxComp.computation.monthlyTds;
      const ded = pf + pt + tds + loanEmi;
      const net = Math.max(0, gross - ded);

      sumGross += gross;
      sumPf += pf;
      sumPt += pt;
      sumTds += tds;
      sumLoan += loanEmi;
      sumDed += ded;
      sumNet += net;

      return {
        month: formatMonthLabel(month),
        _employeeId: e.id,
        code: e.employee_code,
        employee: e.full_name,
        department: e.department || 'General',
        daysPaid: 30,
        lopDays: 0,
        basic: s.basicM,
        hra: s.hraM,
        special: s.specialM,
        gross,
        pf,
        pt,
        tds,
        loan: loanEmi,
        ded,
        net,
      };
    });

    return {
      type: 'salary',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: `Salary register — ${formatMonthLabel(month)}`,
        periodLabel: formatMonthLabel(month),
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
      },
      columns,
      rows,
      totals: {
        employee: 'Total',
        gross: sumGross,
        pf: sumPf,
        pt: sumPt,
        tds: sumTds,
        loan: sumLoan,
        ded: sumDed,
        net: sumNet,
      },
    };
  }

  // TDS new regime
  private async buildTds(filter: ReportFilterDto): Promise<ReportResult> {
    const allEmployees = await this.repository.findActiveEmployees(filter.department);
    const employees = this.filterEmployees(allEmployees, filter);
    const ids = employees.map((e) => e.id);
    const compMap = await this.compensationService.getCurrentForMany(ids);

    const columns: ReportColumn[] = [
      { key: 'code', label: 'Code', width: '100px' },
      { key: 'employee', label: 'Employee', width: '200px' },
      { key: 'pan', label: 'PAN', width: '120px' },
      { key: 'gross', label: 'Gross salary', isNumeric: true, isCurrency: true },
      { key: 'std', label: 'Standard deduction', isNumeric: true, isCurrency: true },
      { key: 'taxable', label: 'Taxable income', isNumeric: true, isCurrency: true },
      { key: 'slabTax', label: 'Tax on slabs', isNumeric: true, isCurrency: true },
      { key: 'rebate', label: '87A rebate', isNumeric: true, isCurrency: true },
      { key: 'marginalRelief', label: 'Marginal relief', isNumeric: true, isCurrency: true },
      { key: 'surcharge', label: 'Surcharge', isNumeric: true, isCurrency: true },
      { key: 'cess', label: 'Cess 4%', isNumeric: true, isCurrency: true },
      { key: 'total', label: 'Total tax', isNumeric: true, isCurrency: true },
      { key: 'monthly', label: 'Monthly TDS', isNumeric: true, isCurrency: true },
      { key: 'deducted', label: 'Deducted till date', isNumeric: true, isCurrency: true },
      { key: 'balance', label: 'Balance to deduct', isNumeric: true, isCurrency: true },
    ];

    let sumGross = 0;
    let sumTaxable = 0;
    let sumTotalTax = 0;
    let sumMonthlyTds = 0;

    const rows = employees.map((e) => {
      const comp = compMap.get(e.id);
      const ctc = comp ? comp.ctc : 600000;
      const s = payStructure(ctc, comp?.components);

      const taxComp = computeTaxComputation(s.basicA, s.hraA, s.specialA, comp?.variablePay ?? 0, comp?.bonus ?? 0);
      const c = taxComp.computation;

      sumGross += c.grossSalary;
      sumTaxable += c.taxableIncome;
      sumTotalTax += c.totalTax;
      sumMonthlyTds += c.monthlyTds;

      return {
        _employeeId: e.id,
        code: e.employee_code,
        employee: e.full_name,
        pan: e.pan || '—',
        gross: c.grossSalary,
        std: c.stdDeduction,
        taxable: c.taxableIncome,
        slabTax: c.slabTax,
        rebate: c.rebate87A,
        marginalRelief: c.marginalRelief87A,
        surcharge: 0,
        cess: c.cessAmount,
        total: c.totalTax,
        monthly: c.monthlyTds,
        deducted: 0,
        balance: c.totalTax,
      };
    });

    return {
      type: 'tds',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: `TDS — new regime (FY ${TAX_CONFIG.fy})`,
        periodLabel: `FY ${TAX_CONFIG.fy}`,
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
        note: `Annual figures for FY ${TAX_CONFIG.fy} under section 115BAC. The period filter does not change these.`,
      },
      note: `Annual figures for FY ${TAX_CONFIG.fy} under section 115BAC. The period filter does not change these.`,
      columns,
      rows,
      totals: {
        employee: 'Total',
        gross: sumGross,
        taxable: sumTaxable,
        total: sumTotalTax,
        monthly: sumMonthlyTds,
      },
    };
  }

  // Leave report
  private async buildLeave(filter: ReportFilterDto): Promise<ReportResult> {
    const range = resolveRange(filter);
    const allEmployees = await this.repository.findActiveEmployees(filter.department);
    const employees = this.filterEmployees(allEmployees, filter);

    // Who was on leave in the chosen dates, and how much of it. Every count is
    // for the period only; the balance is the one year-to-date figure, kept for
    // reference. The whole-year view is Leave approvals → Balances.
    const columns: ReportColumn[] = [
      { key: 'code', label: 'Code', width: '100px' },
      { key: 'employee', label: 'Employee', width: '200px' },
      { key: 'department', label: 'Department', width: '160px' },
      { key: 'dates', label: 'Leave dates', width: '220px' },
      { key: 'paid', label: 'Paid leave (EL)', isNumeric: true },
      { key: 'lop', label: 'Loss of pay (LOP)', isNumeric: true },
      { key: 'pending', label: 'Awaiting approval', isNumeric: true },
      { key: 'balance', label: 'Balance today', isNumeric: true },
    ];

    const today = istNow().date;

    let yearConfig: LeaveYearConfig = {
      leaveYear: Number(today.slice(0, 4)),
      startDate: `${today.slice(0, 4)}-01-01`,
      endDate: `${today.slice(0, 4)}-12-31`,
      leavePerMonth: 2.0,
      annualEntitlement: 24.0,
      carryCap: 30.0,
    };

    let holidays: HolidayRecord[] = [];
    let holidaySet = new Set<string>();

    if (this.leaveRepository) {
      const foundYear =
        (await this.leaveRepository.findLeaveYearForDate(today)) ||
        (await this.leaveRepository.findLeaveYearForDate(range.from));
      if (foundYear) {
        yearConfig = foundYear;
      }
      holidays = await this.leaveRepository.findHolidays(yearConfig.startDate, yearConfig.endDate);
      holidaySet = new Set(holidays.map((h) => h.date));
    }

    const empIds = employees.map((e) => e.id);
    const qStart = yearConfig.startDate < range.from ? yearConfig.startDate : range.from;
    const qEnd = yearConfig.endDate > range.to ? yearConfig.endDate : range.to;

    let allRequests: StoredLeaveRequest[] = [];
    if (this.leaveRepository && empIds.length > 0) {
      allRequests = await this.leaveRepository.findRequestsForEmployees(
        empIds,
        qStart,
        qEnd,
        10000,
      );
    }

    const requestsByEmp = new Map<number, StoredLeaveRequest[]>();
    for (const req of allRequests) {
      const list = requestsByEmp.get(req.employeeId) || [];
      list.push(req);
      requestsByEmp.set(req.employeeId, list);
    }

    const round1 = (n: number) => Math.round(n * 10) / 10;
    const short = (date: string) =>
      new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
    const spanLabel = (from: string, to: string) =>
      from === to
        ? short(from)
        : from.slice(0, 7) === to.slice(0, 7)
          ? `${Number(from.slice(8))}–${short(to)}`
          : `${short(from)} – ${short(to)}`;

    let sumPaid = 0;
    let sumLop = 0;
    let sumPending = 0;

    const rows = employees
      // Test logins are not people.
      .filter((e) => !String(e.employee_code ?? '').toUpperCase().startsWith('TEST-'))
      .map((e) => {
        const weeklyOff = e.weekly_off ? String(e.weekly_off).split(',').filter(Boolean) : ['Sun'];
        const empReqs = requestsByEmp.get(e.id) || [];

        let paid = 0;
        let lop = 0;
        let pending = 0;
        const dates: string[] = [];

        const inRange = empReqs
          .filter((r) => r.status === 'Approved' || r.status === 'Pending')
          .filter((r) => r.toDate >= range.from && r.fromDate <= range.to)
          .sort((a, b) => a.fromDate.localeCompare(b.fromDate));

        for (const req of inRange) {
          const spanStart = req.fromDate < range.from ? range.from : req.fromDate;
          const spanEnd = req.toDate > range.to ? range.to : req.toDate;
          const working = workingDaysBetween(spanStart, spanEnd, weeklyOff, holidaySet);
          // A one-day leave on a weekly off made a working day by hand: its
          // stored days count (the ledger does the same).
          const days =
            working === 0 && req.fromDate === req.toDate && req.days > 0
              ? req.days
              : req.isHalfDay ? working * 0.5 : working;
          if (days <= 0) continue;

          const unpaid = req.leaveType === 'Unpaid';
          let tag = req.isHalfDay ? ' (half)' : '';
          if (req.status === 'Pending') {
            pending += days;
            tag += ' · awaiting';
          } else if (unpaid) {
            lop += days;
            tag += ' · LOP';
          } else {
            // An earned request the balance only partly covered: its unpaid
            // share is spread evenly over its days, as the ledger does.
            const unpaidShare = req.days > 0 ? Math.min(1, (req.unpaidDays ?? 0) / req.days) : 0;
            lop += days * unpaidShare;
            paid += days * (1 - unpaidShare);
            if (unpaidShare > 0) tag += ' · part LOP';
          }
          dates.push(spanLabel(spanStart, spanEnd) + tag);
        }

        if (dates.length === 0) return null;

        const ledger = computeLedger({
          openingLeave: Number(e.opening_leave ?? 0),
          carryCap: yearConfig.carryCap,
          weeklyOff,
          holidays: holidaySet,
          dateOfJoining: e.date_of_joining,
          dateOfLeaving: e.date_of_leaving,
          yearStart: yearConfig.startDate,
          leavePerMonth: yearConfig.leavePerMonth,
          uptoMonth: today > yearConfig.endDate ? monthKeyOf(yearConfig.endDate) : monthKeyOf(today),
          requests: empReqs,
          adjustments: 0,
        });

        sumPaid += paid;
        sumLop += lop;
        sumPending += pending;

        const department = String(e.department ?? '').trim();
        return {
          _employeeId: e.id,
          code: e.employee_code,
          employee: e.full_name,
          department: department && department !== '0' ? department : '—',
          dates: dates.join(', '),
          paid: round1(paid),
          lop: round1(lop),
          pending: round1(pending),
          balance: ledger.balance,
        };
      })
      .filter((row): row is NonNullable<typeof row> => row !== null)
      .sort((a, b) => String(a.employee).localeCompare(String(b.employee)));

    const note = 'Only people with leave in the selected dates. EL, LOP and awaiting approval count working days inside the period; balance is as of today.';
    return {
      type: 'leave',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: 'Leave report',
        periodLabel: range.label,
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
        note,
      },
      note,
      columns,
      rows,
      totals: {
        employee: 'Total',
        paid: round1(sumPaid),
        lop: round1(sumLop),
        pending: round1(sumPending),
      },
    };
  }

  // Goals report
  private async buildGoals(filter: ReportFilterDto): Promise<ReportResult> {
    const allEmployees = await this.repository.findActiveEmployees(filter.department);
    const employees = this.filterEmployees(allEmployees, filter);

    const columns: ReportColumn[] = [
      { key: 'code', label: 'Code', width: '100px' },
      { key: 'employee', label: 'Employee', width: '180px' },
      { key: 'department', label: 'Department', width: '150px' },
      { key: 'goal', label: 'Goal', width: '260px' },
      { key: 'measuredBy', label: 'Measured by', width: '120px' },
      { key: 'period', label: 'Period', width: '90px' },
      { key: 'target', label: 'Target', width: '100px' },
      { key: 'current', label: 'Current', width: '100px' },
      { key: 'progress', label: 'Progress %', width: '110px', isNumeric: true },
      { key: 'status', label: 'Status', width: '110px' },
      { key: 'setBy', label: 'Set by', width: '160px' },
    ];

    const today = istNow().date;
    const currentMonth = Number(today.slice(5, 7));
    const currentYear = Number(today.slice(0, 4));
    const fyStartYear = currentMonth >= 4 ? currentYear : currentYear - 1;
    const fy = `${fyStartYear}-${String((fyStartYear + 1) % 100).padStart(2, '0')}`;
    const fyStart = `${fyStartYear}-04-01`;

    const empIds = employees.map((e) => e.id);
    let goalsMap = new Map<number, GoalRecord[]>();
    if (this.goalsRepository && empIds.length > 0) {
      goalsMap = await this.goalsRepository.findForEmployees(empIds, fy);
    }

    const rows: Record<string, any>[] = [];

    for (const e of employees) {
      const empGoals = goalsMap.get(e.id) || [];
      if (empGoals.length === 0) {
        rows.push({
          _employeeId: e.id,
          code: e.employee_code,
          employee: e.full_name,
          department: e.department || 'General',
          goal: 'No active goals',
          measuredBy: '—',
          period: 'FY',
          target: '—',
          current: '—',
          progress: '0%',
          status: 'Not started',
          setBy: '—',
        });
      } else {
        for (const g of empGoals) {
          const window = periodWindow(g.period, fyStart);
          const progress = goalProgress(g);
          const status = goalStatus(g, window, today, 10);
          const targetStr =
            g.goalType === 'milestone'
              ? `${g.milestones.length} milestone${g.milestones.length === 1 ? '' : 's'}`
              : `${g.targetValue ?? '—'} ${g.unit || ''}`.trim();
          const currentStr =
            g.goalType === 'milestone'
              ? `${g.milestones.filter((m) => m.isDone).length} milestone${g.milestones.filter((m) => m.isDone).length === 1 ? '' : 's'}`
              : `${g.currentValue ?? 0} ${g.unit || ''}`.trim();

          rows.push({
            _employeeId: e.id,
            code: e.employee_code,
            employee: e.full_name,
            department: e.department || 'General',
            goal: g.title,
            measuredBy: g.goalType === 'milestone' ? 'Milestones' : g.unit || 'Numeric',
            period: g.period,
            target: targetStr,
            current: currentStr,
            progress: `${progress}%`,
            status,
            setBy: g.setterName || e.manager_name || 'Self',
          });
        }
      }
    }

    return {
      type: 'goals',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: 'Goals and progress',
        periodLabel: `FY ${fy}`,
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
        note: 'Goals run over a quarter, a half year or the full financial year. The period filter does not change these.',
      },
      note: 'Goals run over a quarter, a half year or the full financial year. The period filter does not change these.',
      columns,
      rows,
    };
  }

  // Employee basic information
  private async buildBasicInfo(filter: ReportFilterDto): Promise<ReportResult> {
    const allEmployees = await this.repository.findActiveEmployees(filter.department);
    const employees = this.filterEmployees(allEmployees, filter);
    const ids = employees.map((e) => e.id);
    const compMap = await this.compensationService.getCurrentForMany(ids);

    const columns: ReportColumn[] = [
      { key: 'code', label: 'Code', width: '100px' },
      { key: 'employee', label: 'Employee', width: '180px' },
      { key: 'designation', label: 'Designation', width: '160px' },
      { key: 'department', label: 'Department', width: '140px' },
      { key: 'manager', label: 'Reporting manager', width: '160px' },
      { key: 'email', label: 'Email', width: '220px' },
      { key: 'phone', label: 'Phone', width: '130px' },
      { key: 'pan', label: 'PAN', width: '120px' },
      { key: 'uan', label: 'UAN', width: '130px' },
      { key: 'dob', label: 'Date of birth', width: '120px' },
      { key: 'doj', label: 'Date of joining', width: '120px' },
      { key: 'status', label: 'Status', width: '100px' },
      { key: 'workState', label: 'Work state', width: '120px' },
      { key: 'workMode', label: 'Work mode', width: '100px' },
      { key: 'bank', label: 'Bank', width: '140px' },
      { key: 'ctc', label: 'Annual CTC', isNumeric: true, isCurrency: true },
      { key: 'gross', label: 'Monthly gross', isNumeric: true, isCurrency: true },
    ];

    let totalCtc = 0;
    let totalGross = 0;

    const rows = employees.map((e) => {
      const comp = compMap.get(e.id);
      const ctc = comp ? comp.ctc : 0;
      const gross = ctc > 0 ? Math.round(ctc / 12) : 0;
      totalCtc += ctc;
      totalGross += gross;

      return {
        _employeeId: e.id,
        code: e.employee_code,
        employee: e.full_name,
        designation: e.designation || 'Associate',
        department: e.department || 'General',
        manager: e.manager_name || '—',
        email: e.work_email,
        phone: e.phone || '—',
        pan: e.pan || '—',
        uan: e.uan || '—',
        dob: e.date_of_birth || '—',
        doj: e.date_of_joining,
        status: e.date_of_leaving ? 'Exited' : 'Active',
        workState: e.work_state || 'Karnataka',
        workMode: e.work_mode || 'WFO',
        bank: e.bank_name || '—',
        ctc,
        gross,
      };
    });

    return {
      type: 'basic',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: 'Employee basic information',
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
      },
      columns,
      rows,
      totals: {
        employee: 'Total',
        ctc: totalCtc,
        gross: totalGross,
      },
    };
  }

  // 1. All Active Employees Report
  /**
   * Shift timings and weekly offs — admins only. One row per active employee
   * with the shift and weekly off on their profile today.
   */
  private async buildShiftRoster(filter: ReportFilterDto): Promise<ReportResult> {
    const allEmployees = await this.repository.findActiveEmployees(filter.department);
    const employees = this.filterEmployees(allEmployees, filter)
      // Test logins are not people.
      .filter((e) => !String(e.employee_code ?? '').toUpperCase().startsWith('TEST-'))
      .sort((a, b) => String(a.full_name).localeCompare(String(b.full_name)));

    const columns: ReportColumn[] = [
      { key: 'code', label: 'Emp ID', width: '100px' },
      { key: 'employee', label: 'Name', width: '220px' },
      { key: 'department', label: 'Department', width: '160px' },
      { key: 'designation', label: 'Designation', width: '200px' },
      { key: 'workMode', label: 'Work mode', width: '100px' },
      { key: 'shiftStart', label: 'Shift start', width: '100px' },
      { key: 'shiftEnd', label: 'Shift end', width: '100px' },
      { key: 'weeklyOff', label: 'Weekly off', width: '160px' },
    ];

    const hhmm = (t: string | null | undefined) => (t ? String(t).slice(0, 5) : '—');
    const DAY_ORDER = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const offDays = (raw: string | null | undefined) => {
      const days = String(raw ?? '').split(',').map((d) => d.trim()).filter(Boolean);
      days.sort((a, b) => DAY_ORDER.indexOf(a) - DAY_ORDER.indexOf(b));
      return days.length > 0 ? days.join(', ') : '—';
    };

    const rows = employees.map((e) => {
      const department = String(e.department ?? '').trim();
      return {
        _employeeId: e.id,
        code: e.employee_code,
        employee: e.full_name,
        department: department && department !== '0' ? department : '—',
        designation: e.designation || '—',
        workMode: e.work_mode || '—',
        shiftStart: hhmm(e.shift_start),
        shiftEnd: hhmm(e.shift_end),
        weeklyOff: offDays(e.weekly_off),
      };
    });

    return {
      type: 'shift_roster',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: 'Shift timings and weekly offs',
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
      },
      columns,
      rows,
    };
  }

  /**
   * Productivity auto LOP — admins only. One row per day the Sales
   * productivity rule decided short, read from `hrms_productivity_days`.
   * Leavers stay in: a day decided before someone left is still on the books.
   */
  private async buildProductivityLop(filter: ReportFilterDto): Promise<ReportResult> {
    const range = resolveRange(filter);
    const [days, allEmployees] = await Promise.all([
      this.repository.findProductivityShortDays(range.from, range.to),
      this.repository.findAllEmployees(),
    ]);
    const byId = new Map(this.filterEmployees(allEmployees, filter).map((e) => [Number(e.id), e]));

    const columns: ReportColumn[] = [
      { key: 'date', label: 'Date', width: '110px' },
      { key: 'code', label: 'Emp Code', width: '100px' },
      { key: 'employee', label: 'Name', width: '200px' },
      { key: 'manager', label: 'Reporting Manager', width: '180px' },
      { key: 'workMode', label: 'Work mode', width: '100px' },
      { key: 'department', label: 'Department', width: '140px' },
      { key: 'activeHours', label: 'Active hrs', width: '100px' },
      { key: 'status', label: 'Status', width: '160px' },
    ];

    const hm = (minutes: number) => {
      const m = Math.max(0, Math.round(Number(minutes) || 0));
      return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
    };

    const rows = days.flatMap((d) => {
      const e = byId.get(Number(d.employee_id));
      if (!e) return [];
      const department = String(e.department ?? '').trim();
      return [
        {
          date: d.work_date,
          _employeeId: e.id,
          code: e.employee_code,
          employee: e.full_name,
          manager: e.manager_name || '—',
          workMode: e.work_mode || '—',
          department: department && department !== '0' ? department : '—',
          activeHours: hm(Number(d.panel_minutes) + Number(d.activity_minutes)),
          status: d.outcome === 'unpaid' ? 'Auto LOP applied' : 'Auto EL applied',
        },
      ];
    });

    return {
      type: 'productivity_lop',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: 'Productivity auto LOP marked',
        periodLabel: range.label,
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
      },
      columns,
      rows,
    };
  }

  private async buildAllEmployees(filter: ReportFilterDto): Promise<ReportResult> {
    const allEmployees = await this.repository.findActiveEmployees(filter.department);
    const employees = this.filterEmployees(allEmployees, filter);

    const columns: ReportColumn[] = [
      { key: 'empId', label: 'Emp ID', width: '120px' },
      { key: 'empName', label: 'Emp Name', width: '220px' },
      { key: 'email', label: 'Email ID', width: '240px' },
      { key: 'designation', label: 'Designation', width: '200px' },
      { key: 'department', label: 'Department', width: '180px' },
    ];

    const rows = employees.map((e) => ({
      _employeeId: e.id,
      empId: e.employee_code,
      empName: e.full_name,
      email: e.work_email,
      designation: e.designation || 'Associate',
      department: e.department || 'General',
    }));

    return {
      type: 'all_employees',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: 'All Active Employees Report',
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
      },
      columns,
      rows,
      totals: {
        empId: 'Total Active',
        empName: `${rows.length} Employees`,
      },
    };
  }

  // 2. Income Tax Monthly Statement
  private async buildIncomeTax(filter: ReportFilterDto): Promise<ReportResult> {
    const month = filter.month || istNow().date.slice(0, 7);
    const allEmployees = await this.repository.findActiveEmployees(filter.department);
    const employees = this.filterEmployees(allEmployees, filter);
    const ids = employees.map((e) => e.id);
    const compMap = await this.compensationService.getCurrentForMany(ids);

    const columns: ReportColumn[] = [
      { key: 'siNo', label: 'SI No', width: '60px', isNumeric: true },
      { key: 'employeeNo', label: 'Employee No', width: '120px' },
      { key: 'name', label: 'Name', width: '200px' },
      { key: 'joinDate', label: 'Join Date', width: '120px' },
      { key: 'panNo', label: 'PAN No', width: '130px' },
      { key: 'panStatus', label: 'Pan Status', width: '140px' },
      { key: 'taxRegime', label: 'Tax Regime', width: '100px' },
      { key: 'taxableIncome', label: 'Taxable Income', isNumeric: true, isCurrency: true },
      { key: 'incomeTax', label: 'Income Tax', isNumeric: true, isCurrency: true },
      { key: 'surcharge', label: 'Surcharge', isNumeric: true, isCurrency: true },
      { key: 'cess', label: 'Cess', isNumeric: true, isCurrency: true },
      { key: 'tdsTaxableIncome', label: 'TDS Taxable Income', isNumeric: true, isCurrency: true },
      { key: 'tdsIncomeTax', label: 'TDS Income Tax', isNumeric: true, isCurrency: true },
      { key: 'tdsSurcharge', label: 'TDS Surcharge', isNumeric: true, isCurrency: true },
      { key: 'tdsCess', label: 'TDS Cess', isNumeric: true, isCurrency: true },
      { key: 'totalTax', label: 'Total Tax', isNumeric: true, isCurrency: true },
    ];

    let totalTaxable = 0;
    let totalIncomeTax = 0;
    let totalCess = 0;
    let totalTaxSum = 0;

    const rows = employees.map((e, index) => {
      const comp = compMap.get(e.id);
      const ctc = comp ? comp.ctc : 600000;
      const s = payStructure(ctc, comp?.components);
      const monthlyGross = Math.round(ctc / 12);

      const isContractor = (e.employment_type || '').toLowerCase().includes('contract');
      const struct = isContractor
        ? { basicA: ctc, hraA: 0, specialA: 0 }
        : { basicA: s.basicA, hraA: s.hraA, specialA: s.specialA };

      const taxComp = computeTaxComputation(
        struct.basicA,
        struct.hraA,
        struct.specialA,
        comp?.variablePay ?? 0,
        comp?.bonus ?? 0,
      );

      const monthlyTds = taxComp.computation.monthlyTds;
      const monthlyBaseTax = Math.round(monthlyTds / 1.04);
      const monthlyCess = monthlyTds - monthlyBaseTax;

      totalTaxable += monthlyGross;
      totalIncomeTax += monthlyBaseTax;
      totalCess += monthlyCess;
      totalTaxSum += monthlyTds;

      const panStatus = e.pan && e.pan.trim().length === 10 ? 'PAN AVAILABLE' : '';

      return {
        siNo: index + 1,
        _employeeId: e.id,
        employeeNo: e.employee_code.replace('BAM-', ''),
        name: e.full_name,
        joinDate: e.date_of_joining,
        panNo: e.pan || '—',
        panStatus,
        taxRegime: 'NEW',
        taxableIncome: monthlyGross,
        incomeTax: monthlyBaseTax,
        surcharge: 0,
        cess: monthlyCess,
        tdsTaxableIncome: 0,
        tdsIncomeTax: 0,
        tdsSurcharge: 0,
        tdsCess: 0,
        totalTax: monthlyTds,
      };
    });

    return {
      type: 'income_tax',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: `Income Tax Statement For The Month ${formatMonthLabel(month)}`,
        reportSubtitle: 'For Location Bangalore',
        periodLabel: month,
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
      },
      columns,
      rows,
      totals: {
        name: 'Total',
        taxableIncome: totalTaxable,
        incomeTax: totalIncomeTax,
        surcharge: 0,
        cess: totalCess,
        totalTax: totalTaxSum,
      },
    };
  }

  // 3. Loan Details Report
  private async buildLoanDetails(filter: ReportFilterDto): Promise<ReportResult> {
    const month = filter.month || istNow().date.slice(0, 7);
    let loans = await this.repository.findLoans();
    if (filter.department && filter.department !== 'ALL') {
      loans = loans.filter((l) => l.department === filter.department);
    }
    if (filter.employeeId && filter.employeeId !== 'ALL') {
      loans = loans.filter((l) => l.employee_id === Number(filter.employeeId) || l.employee_code === String(filter.employeeId));
    }

    const columns: ReportColumn[] = [
      { key: 'groupBy', label: 'Group By', width: '120px' },
      { key: 'employeeName', label: 'Employee Name', width: '180px' },
      { key: 'employeeNo', label: 'Employee No', width: '120px' },
      { key: 'dateOfJoining', label: 'Date of Joining', width: '120px' },
      { key: 'openingBalance', label: 'Opening Balance of Loan', isNumeric: true, isCurrency: true },
      { key: 'loanType', label: 'Loan Type', width: '130px' },
      { key: 'loanAmount', label: 'Loan Amount', isNumeric: true, isCurrency: true },
      { key: 'loanDeductFrom', label: 'Loan Deduct From (Period)', width: '140px' },
      { key: 'loanPeriod', label: 'Loan Period (In months)', isNumeric: true },
      { key: 'closingBalance', label: 'Closing Balance', isNumeric: true, isCurrency: true },
      { key: 'interestRate', label: 'Interest Rate', isNumeric: true },
      { key: 'perquisiteRate', label: 'Perquisite Rate', isNumeric: true },
      { key: 'monthPrincipal', label: `${formatMonthLabel(month)} Principal`, isNumeric: true, isCurrency: true },
      { key: 'monthInterest', label: `${formatMonthLabel(month)} Interest`, isNumeric: true, isCurrency: true },
      { key: 'monthPerquisite', label: `${formatMonthLabel(month)} Perquisite`, isNumeric: true, isCurrency: true },
      { key: 'remainingMonths', label: 'Remaining Months', isNumeric: true },
      { key: 'totalPrincipal', label: 'Total Principal Repaid', isNumeric: true, isCurrency: true },
      { key: 'totalInterest', label: 'Total Interest', isNumeric: true, isCurrency: true },
      { key: 'totalPerquisite', label: 'Total Perquisite', isNumeric: true, isCurrency: true },
      { key: 'status', label: 'Status', width: '100px' },
      { key: 'remarks', label: 'Remarks', width: '220px' },
    ];

    let sumLoanAmount = 0;
    let sumOpening = 0;
    let sumClosing = 0;
    let sumMonthPrincipal = 0;
    let sumTotalRepaid = 0;

    const rows = loans.map((loan) => {
      const principal = Number(loan.principal);
      const emi = Number(loan.emi);
      const tenure = Number(loan.tenure_months);

      const startParts = (loan.start_month || '2026-04').split('-').map(Number);
      const currParts = month.split('-').map(Number);

      const elapsed = Math.max(0, (currParts[0] - startParts[0]) * 12 + (currParts[1] - startParts[1]));
      const opening = Math.max(0, principal - elapsed * emi);
      const isDeductingThisMonth = opening > 0 && elapsed <= tenure;
      const monthPrincipal = isDeductingThisMonth ? Math.min(opening, emi) : 0;
      const closing = Math.max(0, opening - monthPrincipal);
      const completedMonths = Math.min(tenure, elapsed + (monthPrincipal > 0 ? 1 : 0));
      const remainingMonths = Math.max(0, tenure - completedMonths);
      const totalRepaid = Math.min(principal, completedMonths * emi);

      sumLoanAmount += principal;
      sumOpening += opening;
      sumClosing += closing;
      sumMonthPrincipal += monthPrincipal;
      sumTotalRepaid += totalRepaid;

      return {
        groupBy: loan.work_state || 'Bangalore',
        employeeName: loan.employee_name,
        _employeeId: loan.employee_id,
        employeeNo: loan.employee_code.replace('BAM-', ''),
        dateOfJoining: loan.date_of_joining,
        openingBalance: opening,
        loanType: 'Flat Interest',
        loanAmount: principal,
        loanDeductFrom: formatMonthLabel(loan.start_month || '2026-04'),
        loanPeriod: tenure,
        closingBalance: closing,
        interestRate: 0,
        perquisiteRate: 0,
        monthPrincipal,
        monthInterest: 0,
        monthPerquisite: 0,
        remainingMonths,
        totalPrincipal: totalRepaid,
        totalInterest: 0,
        totalPerquisite: 0,
        status: closing === 0 ? 'Closed' : 'Active',
        remarks: loan.purpose || 'Personal Loan',
      };
    });

    return {
      type: 'loan_details',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: `Loan Detailed Report From 01 ${formatMonthLabel(month)} to ${getLastDayOfMonth(month)}`,
        periodLabel: month,
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
      },
      columns,
      rows,
      totals: {
        employeeName: 'Total',
        loanAmount: sumLoanAmount,
        openingBalance: sumOpening,
        closingBalance: sumClosing,
        monthPrincipal: sumMonthPrincipal,
        totalPrincipal: sumTotalRepaid,
      },
    };
  }

  // 4. Net Pay Report (Bank Disbursement Advice)
  private async buildNetPay(filter: ReportFilterDto): Promise<ReportResult> {
    const month = filter.month || istNow().date.slice(0, 7);
    const allEmployees = await this.repository.findActiveEmployees(filter.department);
    const employees = this.filterEmployees(allEmployees, filter);
    const ids = employees.map((e) => e.id);
    const compMap = await this.compensationService.getCurrentForMany(ids);
    const loans = await this.repository.findLoans();
    const loanMap = new Map<number, number>();
    for (const l of loans) {
      if (l.status === 'active') loanMap.set(l.employee_id, Number(l.emi));
    }

    const columns: ReportColumn[] = [
      { key: 'beneficiaryName', label: 'Beneficiary Name', width: '220px' },
      { key: 'beneficiaryAccountNo', label: 'Beneficiary Account Number', width: '220px' },
      { key: 'ifscCode', label: 'IFSC Code', width: '140px' },
      { key: 'payoutAmount', label: 'Payout Amount', isNumeric: true, isCurrency: true },
      { key: 'payoutMode', label: 'Payout Mode', width: '100px' },
      { key: 'payoutNarration', label: 'Payout Narration', width: '220px' },
      { key: 'notes', label: 'Notes', width: '180px' },
      { key: 'phone', label: 'Phone Number', width: '140px' },
      { key: 'email', label: 'Email ID', width: '240px' },
    ];

    let totalPayout = 0;

    const rows = employees.map((e) => {
      const comp = compMap.get(e.id);
      const ctc = comp ? comp.ctc : 600000;
      const s = payStructure(ctc, comp?.components);
      const gross = Math.round(ctc / 12);
      const pf = s.eePfM;
      const pt = ptOf(comp?.components, e.work_state || 'Karnataka', gross);
      const loanEmi = loanMap.get(e.id) ?? 0;

      const taxComp = computeTaxComputation(s.basicA, s.hraA, s.specialA, comp?.variablePay ?? 0, comp?.bonus ?? 0);
      const tds = taxComp.computation.monthlyTds;

      const netPay = Math.max(0, gross - (pf + pt + tds + loanEmi));
      totalPayout += netPay;

      const rawAccount = e.account_no || '001234567890';

      return {
        _employeeId: e.id,
        beneficiaryName: e.full_name,
        beneficiaryAccountNo: rawAccount,
        ifscCode: e.ifsc_code || 'HDFC0000128',
        payoutAmount: netPay,
        payoutMode: 'NEFT',
        payoutNarration: `Salary ${formatMonthLabel(month)} - ${e.employee_code}`,
        notes: 'Regular Monthly Payroll',
        phone: e.phone || '—',
        email: e.work_email,
      };
    });

    return {
      type: 'net_pay',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: `Net Pay Payout Statement — ${formatMonthLabel(month)}`,
        reportSubtitle: 'Ensuring 100% Leading Zero Preservation for Corporate Banking Uploads',
        periodLabel: month,
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
      },
      columns,
      rows,
      totals: {
        beneficiaryName: 'Total Disbursement',
        payoutAmount: totalPayout,
      },
    };
  }

  // 5. Provident Fund (PF) Monthly Statement
  private async buildProvidentFund(filter: ReportFilterDto): Promise<ReportResult> {
    const month = filter.month || istNow().date.slice(0, 7);
    const allEmployees = await this.repository.findActiveEmployees(filter.department);
    const employees = this.filterEmployees(allEmployees, filter);
    const ids = employees.map((e) => e.id);
    const compMap = await this.compensationService.getCurrentForMany(ids);

    const columns: ReportColumn[] = [
      { key: 'siNo', label: 'SI No', width: '60px', isNumeric: true },
      { key: 'employeeNo', label: 'Employee No', width: '120px' },
      { key: 'name', label: 'Name', width: '220px' },
      { key: 'pfNo', label: 'PF No', width: '160px' },
      { key: 'basicDa', label: 'Basic + DA', isNumeric: true, isCurrency: true },
      { key: 'employeePf', label: "Employees' Contribution PF", isNumeric: true, isCurrency: true },
      { key: 'employeeVpf', label: "Employees' Contribution VPF", isNumeric: true, isCurrency: true },
      { key: 'employerPf', label: "Employers' Contribution PF", isNumeric: true, isCurrency: true },
      { key: 'employerEps', label: "Employers' Contribution EPS", isNumeric: true, isCurrency: true },
      { key: 'employerTotal', label: "Employers' Contribution Total", isNumeric: true, isCurrency: true },
    ];

    let totalBasic = 0;
    let totalEmpPf = 0;
    let totalEmprPf = 0;
    let totalEmprEps = 0;
    let totalEmprTotal = 0;

    const rows = employees.map((e, index) => {
      const comp = compMap.get(e.id);
      const ctc = comp ? comp.ctc : 600000;
      const s = payStructure(ctc, comp?.components);

      // The PF wage the contribution was worked out on — capped by the
      // structure, not by a number repeated here.
      const pfBasic = s.pfWage;
      const empPf = s.eePfM;
      const empVpf = 0;
      const emprEps = s.epsM;
      const emprPf = s.erEpfM;
      const emprTotal = s.erPfM;

      totalBasic += pfBasic;
      totalEmpPf += empPf;
      totalEmprPf += emprPf;
      totalEmprEps += emprEps;
      totalEmprTotal += emprTotal;

      return {
        siNo: index + 1,
        _employeeId: e.id,
        employeeNo: e.employee_code.replace('BAM-', ''),
        name: e.full_name,
        pfNo: e.pf_number || e.uan || '—',
        basicDa: pfBasic,
        employeePf: empPf,
        employeeVpf: empVpf,
        employerPf: emprPf,
        employerEps: emprEps,
        employerTotal: emprTotal,
      };
    });

    return {
      type: 'provident_fund',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: `Provident Fund Statement For ${formatMonthLabel(month)}`,
        reportSubtitle: 'For Location Bangalore',
        periodLabel: month,
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
      },
      columns,
      rows,
      totals: {
        name: 'Total',
        basicDa: totalBasic,
        employeePf: totalEmpPf,
        employeeVpf: 0,
        employerPf: totalEmprPf,
        employerEps: totalEmprEps,
        employerTotal: totalEmprTotal,
      },
    };
  }

  // 6. Profession Tax (PT) Monthly Statement
  private async buildProfessionTax(filter: ReportFilterDto): Promise<ReportResult> {
    const month = filter.month || istNow().date.slice(0, 7);
    const state = filter.state || 'Karnataka';
    const allEmployees = await this.repository.findActiveEmployees(filter.department);
    const employees = this.filterEmployees(allEmployees, filter);
    const ids = employees.map((e) => e.id);
    const compMap = await this.compensationService.getCurrentForMany(ids);

    const columns: ReportColumn[] = [
      { key: 'srNo', label: 'Sr. No.', width: '70px', isNumeric: true },
      { key: 'employeeNo', label: 'Employee No', width: '120px' },
      { key: 'name', label: 'Name', width: '220px' },
      { key: 'profTaxBasic', label: 'Prof Tax Basic', isNumeric: true, isCurrency: true },
      { key: 'amount', label: 'Amount', isNumeric: true, isCurrency: true },
    ];

    let totalBasic = 0;
    let totalPt = 0;

    const rows = employees.map((e, index) => {
      const comp = compMap.get(e.id);
      const ctc = comp ? comp.ctc : 600000;
      const gross = Math.round(ctc / 12);
      const pt = ptFor(state, gross);

      totalBasic += gross;
      totalPt += pt;

      return {
        srNo: index + 1,
        _employeeId: e.id,
        employeeNo: e.employee_code.replace('BAM-', ''),
        name: e.full_name,
        profTaxBasic: gross,
        amount: pt,
      };
    });

    return {
      type: 'profession_tax',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: `STATEMENT OF PROFESSION TAX FOR ${formatMonthLabel(month)} (${state})`,
        periodLabel: month,
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
      },
      columns,
      rows,
      totals: {
        name: 'Total',
        profTaxBasic: totalBasic,
        amount: totalPt,
      },
    };
  }

  // 7. Recent Joinee Report
  private async buildRecentJoinees(filter: ReportFilterDto): Promise<ReportResult> {
    const today = istNow().date;
    const from = filter.from || '2026-06-01';
    const to = filter.to || today;

    const allEmployees = await this.repository.findRecentJoinees(from, to, filter.department);
    const employees = this.filterEmployees(allEmployees, filter);

    const columns: ReportColumn[] = [
      { key: 'empId', label: 'Emp ID', width: '120px' },
      { key: 'empName', label: 'Emp Name', width: '200px' },
      { key: 'doj', label: 'Date of Joining', width: '130px' },
      { key: 'gender', label: 'Gender', width: '100px' },
      { key: 'email', label: 'Email ID', width: '220px' },
      { key: 'status', label: 'Status', width: '120px' },
      { key: 'confirmationDate', label: 'Confirmation Date', width: '150px' },
      { key: 'managerId', label: 'Manager ID', width: '120px' },
      { key: 'managerName', label: 'Manager Name', width: '180px' },
      { key: 'phone', label: 'Phone Number', width: '130px' },
      { key: 'totalExp', label: 'Total Exp Range', width: '140px' },
    ];

    const rows = employees.map((e) => {
      let confDate = e.confirmation_date;
      if (!confDate && e.date_of_joining) {
        const d = new Date(e.date_of_joining);
        d.setMonth(d.getMonth() + 6);
        confDate = d.toISOString().split('T')[0];
      }

      return {
        _employeeId: e.id,
        empId: e.employee_code,
        empName: e.full_name,
        doj: e.date_of_joining,
        gender: e.gender || '—',
        email: e.work_email,
        status: 'Active',
        confirmationDate: confDate || '—',
        managerId: e.manager_code || (e.manager_id ? `BAM-${String(e.manager_id).padStart(4, '0')}` : '—'),
        managerName: e.manager_name || '—',
        phone: e.phone || '—',
        totalExp: e.total_experience || '1-3 yrs',
      };
    });

    return {
      type: 'recent_joinees',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: `Recent Joinee Report (${from} to ${to})`,
        periodLabel: `${from} to ${to}`,
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
      },
      columns,
      rows,
      totals: {
        empId: 'Total Joinees',
        empName: `${rows.length} onboarded`,
      },
    };
  }

  // 8. Recent Resignee Report
  private async buildRecentResignees(filter: ReportFilterDto): Promise<ReportResult> {
    const today = istNow().date;
    const from = filter.from || '2026-06-01';
    const to = filter.to || today;

    const allEmployees = await this.repository.findRecentResignees(from, to, filter.department);
    const employees = this.filterEmployees(allEmployees, filter);

    const columns: ReportColumn[] = [
      { key: 'empId', label: 'Emp ID', width: '120px' },
      { key: 'empName', label: 'Emp Name', width: '180px' },
      { key: 'doj', label: 'Date of Joining', width: '120px' },
      { key: 'gender', label: 'Gender', width: '90px' },
      { key: 'lwd', label: 'Last Working Day (LWD)', width: '160px' },
      { key: 'status', label: 'Status', width: '120px' },
      { key: 'managerId', label: 'Manager ID', width: '120px' },
      { key: 'managerName', label: 'Manager Name', width: '160px' },
      { key: 'phone', label: 'Phone Number', width: '130px' },
      { key: 'employmentStatus', label: 'Employment Status', width: '140px' },
      { key: 'yrsInService', label: 'Yrs in Service', width: '130px' },
      { key: 'pan', label: 'PAN Number', width: '120px' },
      { key: 'uan', label: 'UAN Number', width: '130px' },
      { key: 'dob', label: 'Date of Birth', width: '120px' },
    ];

    const rows = employees.map((e) => {
      const exitDate = e.last_working_day || e.date_of_leaving || e.resignation_date || today;
      const tenure = calculateTenure(e.date_of_joining, exitDate);

      let status = 'Exited';
      if (e.is_notice_serving) status = 'Notice Serving';
      else if (e.resignation_date && (!e.last_working_day || e.last_working_day > today)) {
        status = 'Resigned';
      }

      return {
        _employeeId: e.id,
        empId: e.employee_code,
        empName: e.full_name,
        doj: e.date_of_joining,
        gender: e.gender || '—',
        lwd: exitDate,
        status,
        managerId: e.manager_code || (e.manager_id ? `BAM-${String(e.manager_id).padStart(4, '0')}` : '—'),
        managerName: e.manager_name || '—',
        phone: e.phone || '—',
        employmentStatus: e.employment_type || 'Employee',
        yrsInService: tenure,
        pan: e.pan || '—',
        uan: e.uan || '—',
        dob: e.date_of_birth || '—',
      };
    });

    return {
      type: 'recent_resignees',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: `Recent Resignee Report (${from} to ${to})`,
        periodLabel: `${from} to ${to}`,
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
      },
      columns,
      rows,
      totals: {
        empId: 'Total Resignees',
        empName: `${rows.length} records`,
      },
    };
  }

  // 9. Appraisal Report
  private async buildAppraisals(filter: ReportFilterDto): Promise<ReportResult> {
    let revisions = await this.repository.findCompensationHistory();
    if (filter.employeeId && filter.employeeId !== 'ALL') {
      revisions = revisions.filter((r) => r.employee_id === Number(filter.employeeId) || r.employee_code === String(filter.employeeId));
    }

    const byEmployee = new Map<number, typeof revisions>();
    for (const r of revisions) {
      const list = byEmployee.get(r.employee_id) || [];
      list.push(r);
      byEmployee.set(r.employee_id, list);
    }

    const columns: ReportColumn[] = [
      { key: 'name', label: 'Name', width: '220px' },
      { key: 'employeeNo', label: 'Employee No', width: '130px' },
      { key: 'doj', label: 'DOJ', width: '120px' },
      { key: 'annualCtc', label: 'Annual CTC', isNumeric: true, isCurrency: true },
      { key: 'monthlySalary', label: 'Monthly Salary', isNumeric: true, isCurrency: true },
      { key: 'appraisalDate', label: 'Appraisal Date', width: '130px' },
      { key: 'incrementAmount', label: 'Increment Amount', isNumeric: true, isCurrency: true },
      { key: 'hikePercent', label: 'Percentage of Hike/Increment', width: '180px', isNumeric: true },
    ];

    let totalCtc = 0;
    let totalMonthly = 0;
    let totalIncrement = 0;
    let sumHikePct = 0;
    let countHikes = 0;

    const rows: Record<string, any>[] = [];

    for (const [, list] of byEmployee.entries()) {
      if (list.length === 0) continue;
      const latest = list[0];
      const currentCtc = Number(latest.ctc);
      const monthlySalary = Math.round(currentCtc / 12);
      totalCtc += currentCtc;
      totalMonthly += monthlySalary;

      let incrementAmount = 0;
      let hikePercent = 0;

      if (list.length > 1) {
        const previous = list[1];
        const prevCtc = Number(previous.ctc);
        if (currentCtc > prevCtc && prevCtc > 0) {
          incrementAmount = currentCtc - prevCtc;
          hikePercent = Math.round(((currentCtc - prevCtc) / prevCtc) * 1000) / 10;
        }
      }

      totalIncrement += incrementAmount;
      if (hikePercent > 0) {
        sumHikePct += hikePercent;
        countHikes++;
      }

      rows.push({
        name: latest.employee_name,
        _employeeId: latest.employee_id,
        employeeNo: latest.employee_code.replace('BAM-', ''),
        doj: latest.date_of_joining,
        annualCtc: currentCtc,
        monthlySalary,
        appraisalDate: latest.effective_from,
        incrementAmount,
        hikePercent: `${hikePercent.toFixed(1)}%`,
      });
    }

    const avgHike = countHikes > 0 ? (sumHikePct / countHikes).toFixed(1) : '0.0';

    return {
      type: 'appraisals',
      meta: {
        companyName: COMPANY_HEADER.name,
        companyAddress: COMPANY_HEADER.address,
        reportTitle: 'Employee Appraisal & Increment Report',
        periodLabel: 'FY 2026–27',
        generatedAt: new Date().toISOString(),
        totalRecords: rows.length,
      },
      columns,
      rows,
      totals: {
        name: 'Total / Average',
        annualCtc: totalCtc,
        monthlySalary: totalMonthly,
        incrementAmount: totalIncrement,
        hikePercent: `Avg ${avgHike}%`,
      },
    };
  }

  // CSV Export Engine
  async exportReportCsv(filter: ReportFilterDto, actorId: number): Promise<{ filename: string; csv: string }> {
    const report = await this.generateReport(filter, actorId);

    // Same narrowing the screen applies, so the file matches the table. The key
    // list mirrors the one in ReportsCenterPage: the twenty reports call the
    // name column four different things, so one key would miss most of them.
    const query = (filter.search ?? '').trim().toLowerCase();
    if (query) {
      // The six standard columns every report now starts with, plus the older
      // names a few cells still use.
      const keys = [
        'stdEmpId',
        'stdEmpName',
        'stdManager',
        'stdDepartment',
        'stdHeadOfDepartment',
        'employee',
        'empName',
        'employeeName',
        'name',
        'code',
        'manager',
      ];
      report.rows = report.rows.filter((row) =>
        keys.some((key) => String(row[key] ?? '').toLowerCase().includes(query)),
      );
      report.meta = { ...report.meta, totalRecords: report.rows.length };
    }

    const lines: string[] = [];

    // Title block. No company name or address: HR asked for them off every download.
    lines.push(`"${report.meta.reportTitle}"`);
    if (report.meta.reportSubtitle) {
      lines.push(`"${report.meta.reportSubtitle}"`);
    }
    if (report.meta.periodLabel) {
      lines.push(`"Period: ${report.meta.periodLabel}"`);
    }
    lines.push('');

    // Column titles
    const colLabels = report.columns.map((c) => `"${c.label.replace(/"/g, '""')}"`);
    lines.push(colLabels.join(','));

    // Data rows
    for (const row of report.rows) {
      const cells = report.columns.map((col) => {
        let val = row[col.key];
        if (val === undefined || val === null) val = '';

        // SPECIAL REQUIREMENT: Preserve leading zeros in bank accounts
        if (col.key === 'beneficiaryAccountNo' || col.key === 'account_no') {
          return `="${String(val)}"`;
        }

        if (typeof val === 'number') {
          return String(val);
        }

        return `"${String(val).replace(/"/g, '""')}"`;
      });
      lines.push(cells.join(','));
    }

    // Totals footer row
    if (report.totals) {
      const totalCells = report.columns.map((col) => {
        const val = report.totals![col.key];
        if (val === undefined || val === null) return '""';
        return `"${String(val).replace(/"/g, '""')}"`;
      });
      lines.push(totalCells.join(','));
    }

    // Prefix with UTF-8 BOM for clean Excel rendering
    const csvContent = '﻿' + lines.join('\r\n');
    const filename = `${report.type}_report_${new Date().toISOString().split('T')[0]}.csv`;

    return { filename, csv: csvContent };
  }
}
