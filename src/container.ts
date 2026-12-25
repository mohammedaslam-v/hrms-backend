import { ICompanyPolicyRepository } from "./modules/company-policy/company-policy.repository.interface";
import { env } from './config/env';
import { ProductivityRepository } from './modules/productivity/productivity.repository';
import { ProductivityService } from './modules/productivity/productivity.service';
import { IProductivityService } from './modules/productivity/productivity.service.interface';
import { ProductivityController } from './modules/productivity/productivity.controller';
import { WorkActivityController } from './modules/work-activity/work-activity.controller';
import { IWorkActivityRepository } from './modules/work-activity/work-activity.repository.interface';
import { WorkActivityRepository } from './modules/work-activity/work-activity.repository';
import { IWorkActivityService } from './modules/work-activity/work-activity.service.interface';
import { WorkActivityService } from './modules/work-activity/work-activity.service';
import { PresenceController } from './modules/presence/presence.controller';
import { PresenceTrackerController } from './modules/presence/presence.tracker.controller';
import { IPresenceRepository } from './modules/presence/presence.repository.interface';
import { PresenceRepository } from './modules/presence/presence.repository';
import { IPresenceService } from './modules/presence/presence.service.interface';
import { PresenceService } from './modules/presence/presence.service';
import { ICompanyPolicyService } from "./modules/company-policy/company-policy.service.interface";
import { CompanyPolicyRepository } from "./modules/company-policy/company-policy.repository";
import { CompanyPolicyService } from "./modules/company-policy/company-policy.service";
import { CompanyPolicyController } from "./modules/company-policy/company-policy.controller";
import { ReportsRepository } from './modules/reports/reports.repository';
import { IReportsRepository } from './modules/reports/reports.repository.interface';
import { ReportsService } from './modules/reports/reports.service';
import { IReportsService } from './modules/reports/reports.service.interface';
import { ReportsController } from './modules/reports/reports.controller';
import { PayoutRepository } from './modules/payout/payout.repository';
import { IPayoutRepository } from './modules/payout/payout.repository.interface';
import { PayoutService } from './modules/payout/payout.service';
import { IPayoutService } from './modules/payout/payout.service.interface';
import { PayoutController } from './modules/payout/payout.controller';
import { PayrollRepository } from './modules/payroll/payroll.repository';
import { IPayrollRepository } from './modules/payroll/payroll.repository.interface';
import { PayrollService } from './modules/payroll/payroll.service';
import { IPayrollService } from './modules/payroll/payroll.service.interface';
import { PayrollController } from './modules/payroll/payroll.controller';
import { SalarySetupRepository } from './modules/salary-setup/salary-setup.repository';
import { SalarySetupService } from './modules/salary-setup/salary-setup.service';
import { ISalarySetupService } from './modules/salary-setup/salary-setup.service.interface';
import { SalarySetupController } from './modules/salary-setup/salary-setup.controller';
import { BankAccountRepository } from './modules/bank-account/bank-account.repository';
import { BankAccountService } from './modules/bank-account/bank-account.service';
import { IBankAccountService } from './modules/bank-account/bank-account.service.interface';
import { BankAccountController } from './modules/bank-account/bank-account.controller';
import { getPool } from './config/database';
import { DatabaseClock, IClock } from './shared/clock';
import { AttendanceController } from './modules/attendance/attendance.controller';
import { AuthController } from './modules/auth/auth.controller';
import { LeaveController } from './modules/leave/leave.controller';
import { ProfileController } from './modules/profile/profile.controller';
import { EmployeeController } from './modules/employees/employee.controller';
import { GoalsController } from './modules/goals/goals.controller';
import { IAttendanceRepository } from './modules/attendance/attendance.repository.interface';
import { IAccessService } from './modules/access/access.service.interface';
import { IAuthRepository } from './modules/auth/auth.repository.interface';
import { ILeaveRepository } from './modules/leave/leave.repository.interface';
import { IOrgRepository } from './modules/org/org.repository.interface';
import { ICompensationRepository } from './modules/compensation/compensation.repository.interface';
import { IFeedbackRepository } from './modules/feedback/feedback.repository.interface';
import { IGoalsRepository } from './modules/goals/goals.repository.interface';
import { ITeamService } from './modules/team/team.service.interface';
import { IDashboardService } from './modules/dashboard/dashboard.service.interface';
import { IProjectsRepository } from './modules/projects/projects.repository.interface';
import { IPolicyRepository } from './modules/policy/policy.repository.interface';
import { IProfileRepository } from './modules/profile/profile.repository.interface';
import { IEmployeeRepository } from './modules/employees/employee.repository.interface';
import { IAttendanceService } from './modules/attendance/attendance.service.interface';
import { IAuthService } from './modules/auth/auth.service.interface';
import { IEmployeeService } from './modules/employees/employee.service.interface';
import { ILeaveService } from './modules/leave/leave.service.interface';
import { ICompensationService } from './modules/compensation/compensation.service.interface';
import { IFeedbackService } from './modules/feedback/feedback.service.interface';
import { IGoalsService } from './modules/goals/goals.service.interface';
import { IProjectsService } from './modules/projects/projects.service.interface';
import { IPolicyService } from './modules/policy/policy.service.interface';
import { IProfileService } from './modules/profile/profile.service.interface';
import { IOtpService } from './modules/auth/otp.service.interface';
import { BreakRepository } from './modules/attendance/break.repository';
import { AttendanceRepository } from './modules/attendance/attendance.repository';
import { AccessService } from './modules/access/access.service';
import { AuthRepository } from './modules/auth/auth.repository';
import { LeaveRepository } from './modules/leave/leave.repository';
import { OrgRepository } from './modules/org/org.repository';
import { CompensationRepository } from './modules/compensation/compensation.repository';
import { FeedbackController } from './modules/feedback/feedback.controller';
import { FeedbackRepository } from './modules/feedback/feedback.repository';
import { GoalsRepository } from './modules/goals/goals.repository';
import { ProjectsController } from './modules/projects/projects.controller';
import { TeamController } from './modules/team/team.controller';
import { TeamService } from './modules/team/team.service';
import { DashboardService } from './modules/dashboard/dashboard.service';
import { DashboardController } from './modules/dashboard/dashboard.controller';
import { ProjectsRepository } from './modules/projects/projects.repository';
import { PolicyRepository } from './modules/policy/policy.repository';
import { ProfileRepository } from './modules/profile/profile.repository';
import { EmployeeRepository } from './modules/employees/employee.repository';
import { AttendanceService } from './modules/attendance/attendance.service';
import { AuthService } from './modules/auth/auth.service';
import { LeaveService } from './modules/leave/leave.service';
import { CompensationService } from './modules/compensation/compensation.service';
import { FeedbackService } from './modules/feedback/feedback.service';
import { GoalsService } from './modules/goals/goals.service';
import { ProjectsService } from './modules/projects/projects.service';
import { PolicyService } from './modules/policy/policy.service';
import { ProfileService } from './modules/profile/profile.service';
import { OtpService } from './modules/auth/otp.service';
import { EmployeeService } from './modules/employees/employee.service';

// Composition root: the only place where concrete implementations are chosen.
// Every layer depends on interfaces, wired here via constructor injection.
import { ISalaryRepository } from './modules/salary/salary.repository.interface';
import { ISalaryService } from './modules/salary/salary.service.interface';
import { SalaryRepository } from './modules/salary/salary.repository';
import { SalaryService } from './modules/salary/salary.service';
import { SalaryController } from './modules/salary/salary.controller';
import { IReimbursementRepository } from './modules/reimbursement/reimbursement.repository.interface';
import { IReimbursementService } from './modules/reimbursement/reimbursement.service.interface';
import { ReimbursementRepository } from './modules/reimbursement/reimbursement.repository';
import { ReimbursementService } from './modules/reimbursement/reimbursement.service';
import { ReimbursementController } from './modules/reimbursement/reimbursement.controller';
import { ITaxRepository } from './modules/tax/tax.repository.interface';
import { ITaxService } from './modules/tax/tax.service.interface';
import { TaxRepository } from './modules/tax/tax.repository';
import { TaxService } from './modules/tax/tax.service';
import { TaxController } from './modules/tax/tax.controller';
import { ILoanRepository } from './modules/loans/loan.repository.interface';
import { ILoanService } from './modules/loans/loan.service.interface';
import { LoanRepository } from './modules/loans/loan.repository';
import { LoanService } from './modules/loans/loan.service';
import { LoanController } from './modules/loans/loan.controller';
import { InternalAttendanceRepository } from './modules/internal/internal-attendance.repository';
import { InternalAttendanceController } from './modules/internal/internal-attendance.controller';
import { InternalPresenceController } from './modules/internal/internal-presence.controller';
import { FieldCipher, IFieldCipher } from './shared/field-cipher';
import { InternalCompensationController } from './modules/internal/internal-compensation.controller';
import { InternalCompensationRepository } from './modules/internal/internal-compensation.repository';
import { IDepartmentsRepository } from './modules/departments/departments.repository.interface';
import { DepartmentsRepository } from './modules/departments/departments.repository';
import { IDepartmentsService } from './modules/departments/departments.service.interface';
import { DepartmentsService } from './modules/departments/departments.service';
import { DepartmentsController } from './modules/departments/departments.controller';


export const createContainer = () => {
  const pool = getPool();

  // What day it is, asked of the database rather than this process — the two are
  // not necessarily in the same timezone. See IClock.
  const clock: IClock = new DatabaseClock(pool);

  const authRepository: IAuthRepository = new AuthRepository(pool);
  const otpService: IOtpService = new OtpService(authRepository);
  const authService: IAuthService = new AuthService(authRepository, otpService);
  const authController = new AuthController(authService);

  // The organisation structure. Leave approvals and profile access both depend
  // on it, and both must get the same answer.
  const orgRepository: IOrgRepository = new OrgRepository(pool);

  // Who may see and who may write a record about a person — one answer, used by
  // the profile read and by every write about somebody.
  const accessService: IAccessService = new AccessService(authService, orgRepository);

  const leaveRepository: ILeaveRepository = new LeaveRepository(pool);
  const leaveService: ILeaveService = new LeaveService(leaveRepository, orgRepository, accessService, authService);
  const leaveController = new LeaveController(leaveService, authService);

  // Company policy — the grace window, the goal risk tolerance, the salary
  // constants. Read from the database so HR changes a row, not a deployment.
  const policyRepository: IPolicyRepository = new PolicyRepository(pool);
  const policyService: IPolicyService = new PolicyService(policyRepository);

  // Compensation. Read by My page today and by the Salary page later, so it is
  // its own service rather than a query hidden inside the profile.
  // Salary figures are stored encrypted. One cipher, handed to every repository
  // that reads or writes hrms_employee_compensation.
  const fieldCipher: IFieldCipher = new FieldCipher(
    { v1: FieldCipher.keyFromBase64('COMPENSATION_ENC_KEY', env.compensationEncKey) },
    'v1',
  );
  const compensationRepository: ICompensationRepository = new CompensationRepository(pool, fieldCipher);
  const compensationService: ICompensationService = new CompensationService(compensationRepository, clock);

  // Goals read the financial year's dates and the risk tolerance from policy.
  const goalsRepository: IGoalsRepository = new GoalsRepository(pool);
  const goalsService: IGoalsService = new GoalsService(
    goalsRepository,
    policyService,
    clock,
    authService,
    accessService,
    orgRepository,
  );
  const goalsController = new GoalsController(goalsService);

  // Work and notes recorded about a person. Feedback carries the one rule where
  // being the subject grants LESS access, so its filter lives in its service.
  const projectsRepository: IProjectsRepository = new ProjectsRepository(pool);
  const projectsService: IProjectsService = new ProjectsService(projectsRepository, accessService, pool);

  const feedbackRepository: IFeedbackRepository = new FeedbackRepository(pool);
  const feedbackService: IFeedbackService = new FeedbackService(
    feedbackRepository,
    accessService,
    clock,
    pool,
  );
  const projectsController = new ProjectsController(projectsService);
  const feedbackController = new FeedbackController(feedbackService);

  // The team directory: whose list, and whether it carries pay.
  const teamService: ITeamService = new TeamService(
    authService,
    orgRepository,
    compensationService,
  );
  const teamController = new TeamController(teamService);

  // Attendance depends on the policy service for the grace window, so it is
  // wired after it.
  const attendanceRepository: IAttendanceRepository = new AttendanceRepository(pool);
  const attendanceService: IAttendanceService = new AttendanceService(
    attendanceRepository,
    policyService,
    accessService,
    orgRepository,
    authService,
    leaveService,
    env.geofence.enabled
      ? {
          office: { lat: env.geofence.lat, lng: env.geofence.lng, radiusM: env.geofence.radiusM, graceM: env.geofence.officeGraceM },
          homeRadiusM: env.geofence.homeRadiusM,
          graceM: env.geofence.graceM,
          maxAccuracyM: env.geofence.maxAccuracyM,
        }
      : null,
    new BreakRepository(pool),
  );
  const attendanceController = new AttendanceController(attendanceService);

  // The operations dashboard owns no table — it composes the roster, attendance,
  // leave and goals. Wired last of the group because it depends on all of them.
  const dashboardService: IDashboardService = new DashboardService(
    orgRepository,
    attendanceRepository,
    leaveRepository,
    goalsRepository,
    policyService,
    authService,
  );
  const dashboardController = new DashboardController(dashboardService);

  // Where salary goes. Payouts and Payroll ask it whether an account is still
  // waiting after a change; every change needs the admin's own OTP.
  const bankAccountService: IBankAccountService = new BankAccountService(
    new BankAccountRepository(pool, fieldCipher),
    authService,
    otpService,
  );
  const bankAccountController = new BankAccountController(bankAccountService);

  // My page reads its own record but borrows the leave balance, so the profile
  // service depends on the leave service rather than re-deriving the number.
  const profileRepository: IProfileRepository = new ProfileRepository(pool);
  const profileService: IProfileService = new ProfileService(
    profileRepository,
    accessService,
    leaveService,
    compensationService,
    goalsService,
    projectsService,
    feedbackService,
  );
  const profileController = new ProfileController(profileService);

  const salaryRepository: ISalaryRepository = new SalaryRepository(pool);
  // Payroll's adjustments (incentives, LOP overrides) are part of a month's
  // pay, so the salary engine reads them through payroll's store.
  const payrollRepository: IPayrollRepository = new PayrollRepository(pool, fieldCipher);
  // Loss of pay is read from the leave ledger and the attendance calendar, so
  // a day corrected on the calendar moves the payslip with it.
  const salaryService: ISalaryService = new SalaryService(
    salaryRepository,
    compensationService,
    accessService,
    leaveService,
    attendanceService,
    payrollRepository,
    authService,
  );
  const salaryController = new SalaryController(salaryService);

  const employeeRepository: IEmployeeRepository = new EmployeeRepository(pool, fieldCipher);
  const employeeService: IEmployeeService = new EmployeeService(employeeRepository, authService);
  const employeeController = new EmployeeController(employeeService);

  const departmentsRepository: IDepartmentsRepository = new DepartmentsRepository(pool);
  const departmentsService: IDepartmentsService = new DepartmentsService(departmentsRepository, authService);
  const departmentsController = new DepartmentsController(departmentsService);

  const reimbursementRepository: IReimbursementRepository = new ReimbursementRepository(pool);
  const reimbursementService: IReimbursementService = new ReimbursementService(
    reimbursementRepository,
    authService,
  );
  const reimbursementController = new ReimbursementController(reimbursementService);

  const taxRepository: ITaxRepository = new TaxRepository(pool);
  const taxService: ITaxService = new TaxService(
    taxRepository,
    compensationService,
    accessService,
    authService,
  );
  const taxController = new TaxController(taxService);

  const payoutRepository: IPayoutRepository = new PayoutRepository(pool);
  const payoutService: IPayoutService = new PayoutService(
    payoutRepository,
    salaryService,
    otpService,
    authService,
    reimbursementRepository,
    payrollRepository,
    bankAccountService,
  );
  const payoutController = new PayoutController(payoutService);

  const loanRepository: ILoanRepository = new LoanRepository(pool);
  const loanService: ILoanService = new LoanService(loanRepository, authService);
  const loanController = new LoanController(loanService);

  const payrollService: IPayrollService = new PayrollService(
    payrollRepository,
    salaryService,
    authService,
    compensationService,
    bankAccountService,
  );
  const payrollController = new PayrollController(payrollService);

  // Salary setup: every employee's pay on one screen, saved row by row or in
  // bulk — through the compensation service, so the same encryption and audit.
  const salarySetupService: ISalarySetupService = new SalarySetupService(
    new SalarySetupRepository(pool),
    compensationService,
    authService,
    clock,
  );
  const salarySetupController = new SalarySetupController(salarySetupService);

  // The header's who-is-online pill. Reads the table the new admin panel
  // writes; the reporting tree narrows it for managers.
  const presenceRepository: IPresenceRepository = new PresenceRepository(pool);
  const presenceService: IPresenceService = new PresenceService(
    presenceRepository,
    authService,
    orgRepository,
    accessService,
    attendanceRepository,
  );
  const presenceController = new PresenceController(presenceService);
  // The script the other Bambinos panels load, and where their pings land.
  const presenceTrackerController = new PresenceTrackerController(presenceService);

  // Calls and outside meetings an employee records from the Today card.
  const workActivityRepository: IWorkActivityRepository = new WorkActivityRepository(pool);
  const workActivityService: IWorkActivityService = new WorkActivityService(
    workActivityRepository,
    accessService,
    attendanceRepository,
  );
  const workActivityController = new WorkActivityController(workActivityService);

  // Sales: a working day decided by productive time (panels + activities).
  const productivityService: IProductivityService = new ProductivityService(
    new ProductivityRepository(pool),
    attendanceRepository,
    leaveRepository,
    leaveService,
    workActivityRepository,
    presenceService,
  );
  const productivityController = new ProductivityController(productivityService, authService);

  const reportsRepository: IReportsRepository = new ReportsRepository(pool, fieldCipher);
  // attendanceRepository and policyService are what make the attendance
  // reports read real punches and observed slots instead of printing a fixed
  // 10:04 for every person on every day.
  const reportsService: IReportsService = new ReportsService(
    reportsRepository,
    compensationService,
    authService,
    attendanceRepository,
    policyService,
    workActivityRepository,
    presenceService,
    leaveRepository,
    goalsRepository,
    orgRepository,
    // So a paid leave day the balance could not cover reads as LOP in the
    // reports, as it does on the calendar and the payslip.
    leaveService,
  );
  const reportsController = new ReportsController(reportsService);
  const companyPolicyRepository: ICompanyPolicyRepository = new CompanyPolicyRepository(pool);
  const companyPolicyService: ICompanyPolicyService = new CompanyPolicyService(
    companyPolicyRepository,
    authService,
  );
  const companyPolicyController = new CompanyPolicyController(companyPolicyService);

  // The admin panel's header Check in / Check out (server-to-server, keyed by admins.id).
  const internalAttendanceController = new InternalAttendanceController(
    attendanceService,
    new InternalAttendanceRepository(pool),
  );
  // ...and its header "who is active" list, built by the same board as HRMS.
  const internalPresenceController = new InternalPresenceController(presenceService);
  // ...and salary cost for its Sales Pulse page. HRMS decrypts; the key never leaves here.
  const internalCompensationController = new InternalCompensationController(
    compensationService,
    new InternalCompensationRepository(pool),
    clock,
  );




  return {
    authController,
    leaveController,
    profileController,
    employeeController,
    attendanceController,
    teamController,
    dashboardController,
    projectsController,
    feedbackController,
    goalsController,
    salaryController,
    reimbursementController,
    taxController,
    loanController,
    payoutController,
    payrollController,
    bankAccountController,
    salarySetupController,
    reportsController,
    companyPolicyController,
    departmentsController,
    presenceController,
    presenceTrackerController,
    workActivityController,
    internalAttendanceController,
    internalPresenceController,
    internalCompensationController,
    productivityController,
    productivityService,
    companyPolicyService,
    departmentsService,
    reportsService,
    payoutService,
    payrollService,
    loanService,
    taxService,
    reimbursementService,
    salaryService,
    policyService,
    compensationService,
    goalsService,
    teamService,
    dashboardService,
  };
};

export type Container = ReturnType<typeof createContainer>;
