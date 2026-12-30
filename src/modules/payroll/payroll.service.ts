import { ApiError } from '../../utils/api-error';
import { IAuthService } from '../auth/auth.service.interface';
import { ICompensationService } from '../compensation/compensation.service.interface';
import { bankHoldBlocker, isChangeInCycle } from '../bank-account/bank-account.domain';
import type { BankChangeRecord } from '../bank-account/bank-account.model';
import { IBankAccountService } from '../bank-account/bank-account.service.interface';
import { maskAccount } from '../../shared/bank-mask';
import { SALARY_PUSH_OFF_MESSAGE, isSalaryPushAllowed } from '../../shared/salary-push-switch';
import { PayoutStatus } from '../payout/payout.model';
import { ISalaryService } from '../salary/salary.service.interface';
import { type PayrollCsvType, buildPayrollCsv, isPayrollCsvType } from './payroll.csv';
import {
  type AmountAdjustment,
  type LopOverrideAdjustment,
  type SlipFigures,
  adjustmentAuditSummary,
  canCloseMonth,
  computeSlip,
  daysInMonth,
  isMonthKey,
  isResigned,
  isSlipEditable,
  istToday,
  parseAdjustmentBody,
  parseHoldReason,
  payBlocker,
  totalsOf,
} from './payroll.domain';
import {
  PayrollAdjustmentsView,
  PayrollEmployeeItem,
  PayrollKpis,
  PayrollMonthView,
  PayrollPreview,
  PayrollRefreshError,
  PayrollRefreshResult,
  PayrollRunView,
} from './payroll.model';
import {
  IPayrollRepository,
  PayrollEmployeeDbRow,
  PayrollPayoutDbInfo,
  PayrollRunRow,
  PayrollSlipRow,
  SlipToSave,
} from './payroll.repository.interface';
import { IPayrollService } from './payroll.service.interface';

/** Slips built at once. Below the default pool of 10, so other requests still get a connection. */
const SLIP_CONCURRENCY = 4;

/** `fn` over every item, at most `limit` at a time, results in input order. */
async function mapInBatches<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const currentMonthKey = (): string => new Date().toISOString().slice(0, 7);

function monthBounds(month: string): { start: string; end: string } {
  return {
    start: `${month}-01`,
    end: `${month}-${String(daysInMonth(month)).padStart(2, '0')}`,
  };
}

/** Everything a set of rows is built from; read once per request. */
interface RowSources {
  slips: Map<number, PayrollSlipRow>;
  payouts: Map<number, PayrollPayoutDbInfo>;
  adjustmentCounts: Map<number, number>;
  placeholderIds: Set<number>;
  /** Latest bank change per employee, for the badge and the wait. */
  bankChanges: Map<number, BankChangeRecord>;
  month: string;
  viewerId: number;
  /** YYYY-MM-DD in IST, for active / resigned. */
  today: string;
}

export class PayrollService implements IPayrollService {
  constructor(
    private readonly payrollRepository: IPayrollRepository,
    private readonly salaryService: ISalaryService,
    private readonly authService: IAuthService,
    private readonly compensationService: ICompensationService,
    private readonly bankAccountService?: IBankAccountService,
  ) {}

  /** Payroll shows and moves every employee's pay: admins only (security fix S1). */
  private async assertAdmin(viewerId: number): Promise<void> {
    const viewer = await this.authService.getCurrentEmployee(viewerId);
    if (!viewer.tiers.includes('admin')) {
      throw ApiError.forbidden('Only administrators can use payroll.');
    }
  }

  /** A real month, not in the future. */
  private assertMonth(month: string): void {
    if (!isMonthKey(month)) throw ApiError.badRequest('Month must be YYYY-MM.');
    if (month > currentMonthKey()) throw ApiError.badRequest('That month has not started yet.');
  }

  private assertEmployeeId(id: number): void {
    if (!Number.isInteger(id) || id <= 0) throw ApiError.badRequest('Invalid employee.');
  }

  // ───────────────────────────── month view ─────────────────────────────

  async getPayrollMonthView(viewerId: number, monthKey?: string): Promise<PayrollMonthView> {
    await this.assertAdmin(viewerId);
    // Default: the month just ended, the one usually being paid.
    let month = monthKey;
    if (!month || !isMonthKey(month)) {
      const now = new Date();
      const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      month = `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}`;
    }
    return this.monthView(month, viewerId);
  }

  private async monthView(month: string, viewerId: number): Promise<PayrollMonthView> {
    const [y, m] = month.split('-').map(Number);
    const pushAllowed = isSalaryPushAllowed();
    const shell = {
      month: `${month}-01`,
      monthKey: month,
      monthLabel: new Date(y, m - 1, 1).toLocaleString('en-US', { month: 'long', year: 'numeric' }),
      availableMonths: this.availableMonths(),
      salaryPushEnabled: pushAllowed,
      salaryPushOffReason: pushAllowed ? null : SALARY_PUSH_OFF_MESSAGE,
    };

    const run = await this.payrollRepository.findRun(month);
    if (!run) {
      return { ...shell, lastCalculatedAt: '', run: null, kpis: this.kpisOf([]), employees: [] };
    }

    const { start, end } = monthBounds(month);
    const [roster, slipRows] = await Promise.all([
      this.payrollRepository.findActiveEmployeesForMonth(start, end),
      this.payrollRepository.findSlips(month),
    ]);
    // People with a slip who have since left the roster are still shown: a
    // paid or held slip does not disappear.
    const onRoster = new Set(roster.map((e) => e.id));
    const extraIds = slipRows.map((s) => s.employeeId).filter((id) => !onRoster.has(id));
    const people = [...roster, ...(await this.payrollRepository.findEmployeesByIds(extraIds))];

    const sources = await this.rowSources(month, people.map((p) => p.id), slipRows, viewerId);
    const employees = people.map((p) => this.toItem(p, sources));

    return {
      ...shell,
      lastCalculatedAt: run.lastRefreshedAt ?? '',
      run: this.runView(run, employees),
      kpis: this.kpisOf(employees),
      employees,
    };
  }

  /** One person's row, after an edit, hold or release. */
  private async singleRow(employeeId: number, month: string, viewerId: number): Promise<PayrollEmployeeItem> {
    const [person] = await this.payrollRepository.findEmployeesByIds([employeeId]);
    if (!person) throw ApiError.notFound('Employee not found.');
    const slip = await this.payrollRepository.findSlip(employeeId, month);
    const sources = await this.rowSources(month, [employeeId], slip ? [slip] : [], viewerId);
    return this.toItem(person, sources);
  }

  private async rowSources(
    month: string,
    ids: number[],
    slipRows: PayrollSlipRow[],
    viewerId: number,
  ): Promise<RowSources> {
    const [payouts, adjustments, comps, bankChanges] = await Promise.all([
      this.payrollRepository.findPayoutsMapForMonth(`${month}-01`),
      this.payrollRepository.findAdjustmentsForMonth(month),
      this.compensationService.getCurrentForMany(ids),
      this.bankAccountService ? this.bankAccountService.latestChanges(ids) : Promise.resolve(new Map()),
    ]);
    const adjustmentCounts = new Map<number, number>();
    for (const a of adjustments) adjustmentCounts.set(a.employeeId, (adjustmentCounts.get(a.employeeId) ?? 0) + 1);
    const placeholderIds = new Set<number>();
    for (const [id, comp] of comps) if (comp.isPlaceholder) placeholderIds.add(id);
    return {
      slips: new Map(slipRows.map((s) => [s.employeeId, s])),
      payouts,
      adjustmentCounts,
      placeholderIds,
      bankChanges,
      month,
      viewerId,
      today: istToday(),
    };
  }

  private toItem(p: PayrollEmployeeDbRow, src: RowSources): PayrollEmployeeItem {
    const slip = src.slips.get(p.id) ?? null;
    const payout = src.payouts.get(p.id);
    const isPlaceholderPay = src.placeholderIds.has(p.id);
    const f: SlipFigures | null = slip?.computed.figures ?? null;
    const bankChange = src.bankChanges.get(p.id) ?? null;
    const shownChange = bankChange && isChangeInCycle(bankChange, src.month) ? bankChange : null;
    const slipBlocker = slip
      ? payBlocker(slip.status, slip.computed.figures, isPlaceholderPay)
      : 'Not calculated yet. Refresh the month.';

    return {
      employeeId: p.id,
      employeeCode: p.employeeCode,
      fullName: p.fullName,
      designation: p.designation,
      department: p.department,
      employmentType: p.employmentType,
      workState: p.workState,
      dateOfJoining: p.dateOfJoining,
      dateOfLeaving: p.dateOfLeaving,
      resigned: isResigned(p.dateOfLeaving, src.today),
      bankName: p.bankName,
      // Masked: the full number is read only through the logged reveal.
      accountNo: maskAccount(p.accountNo),
      ifscCode: p.ifscCode,

      status: slip ? slip.status : 'not_calculated',
      monthDays: slip ? slip.computed.monthDays : null,
      payableDays: slip ? slip.computed.payableDays : null,
      lopDays: slip ? slip.computed.lopDays : 0,
      lopOverridden: slip ? slip.computed.lopOverridden : false,
      adjustmentCount: src.adjustmentCounts.get(p.id) ?? 0,
      figures: f,
      payBlocker: slipBlocker ?? bankHoldBlocker(bankChange),
      bankChange: shownChange && this.bankAccountService ? this.bankAccountService.toState(shownChange, src.viewerId) : null,
      isPlaceholderPay,
      hold: slip?.status === 'on_hold' ? slip.hold : null,

      basic: f?.basic ?? 0,
      hra: f?.hra ?? 0,
      special: f?.special ?? 0,
      arrears: f?.arrears ?? 0,
      gross: f?.gross ?? 0,
      lopAmount: f?.lopAmount ?? 0,
      employeePf: f?.employeePf ?? 0,
      professionalTax: f?.professionalTax ?? 0,
      tds: f ? f.tds + f.oneOffTds : 0,
      loanEmi: f?.loanEmi ?? 0,
      totalDeductions: f?.totalDeductions ?? 0,
      netPay: f?.netPay ?? 0,
      employerPf: f?.employerPf ?? 0,

      payoutId: payout?.id,
      razorpayPayoutId: payout?.razorpayPayoutId,
      payoutStatus: payout ? (payout.status as PayoutStatus) : 'not_pushed',
      utr: payout?.utr,
      failureReason: payout?.failureReason,
    };
  }

  private kpisOf(rows: PayrollEmployeeItem[]): PayrollKpis {
    const withSlip = rows.filter((r) => r.figures != null);
    const t = totalsOf(withSlip.map((r) => r.figures as SlipFigures));
    const disbursed = withSlip.filter((r) => r.status === 'paid').reduce((a, r) => a + r.netPay, 0);
    return {
      onPayroll: withSlip.length,
      activeCount: withSlip.filter((r) => !r.resigned).length,
      resignedCount: withSlip.filter((r) => r.resigned).length,
      grossPayout: t.gross,
      netDisbursement: t.net,
      disbursedAmount: disbursed,
      pendingDisbursement: Math.max(0, t.net - disbursed),
      pfRemittance: t.pf,
      tdsDeposit: t.tds,
      incentives: t.incentives,
    };
  }

  private runView(run: PayrollRunRow, rows: PayrollEmployeeItem[]): PayrollRunView {
    const statuses = rows.filter((r) => r.status !== 'not_calculated').map((r) => r.status);
    const allCalculated = rows.every((r) => r.status !== 'not_calculated');
    return {
      status: run.status,
      employeeCount: run.employeeCount,
      lastRefreshedAt: run.lastRefreshedAt,
      lastRefreshedByName: run.lastRefreshedByName,
      closedAt: run.closedAt,
      closedByName: run.closedByName,
      canClose:
        run.status === 'open' &&
        statuses.length > 0 &&
        allCalculated &&
        canCloseMonth(statuses as PayrollSlipRow['status'][]),
    };
  }

  private availableMonths(): PayrollMonthView['availableMonths'] {
    const out: PayrollMonthView['availableMonths'] = [];
    const now = new Date();
    for (let i = 0; i < 12; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      out.push({
        monthKey: key,
        monthDate: `${key}-01`,
        label: d.toLocaleString('en-US', { month: 'short', year: 'numeric' }),
      });
    }
    return out;
  }

  // ───────────────────────────── refresh ─────────────────────────────

  async refreshMonth(viewerId: number, month: string): Promise<PayrollRefreshResult> {
    await this.assertAdmin(viewerId);
    this.assertMonth(month);

    const run = await this.payrollRepository.findRun(month);
    if (run?.status === 'closed') throw ApiError.badRequest('This month is closed.');

    const { start, end } = monthBounds(month);
    const [roster, existing, adjustments] = await Promise.all([
      this.payrollRepository.findActiveEmployeesForMonth(start, end),
      this.payrollRepository.findSlips(month),
      this.payrollRepository.findAdjustmentsForMonth(month),
    ]);
    const statusOf = new Map(existing.map((s) => [s.employeeId, s.status]));
    const adjustmentsOf = new Map<number, typeof adjustments[number]['adjustment'][]>();
    for (const a of adjustments) {
      const list = adjustmentsOf.get(a.employeeId) ?? [];
      list.push(a.adjustment);
      adjustmentsOf.set(a.employeeId, list);
    }

    const slips: SlipToSave[] = [];
    const errors: PayrollRefreshError[] = [];
    const keepIds: number[] = [];
    let skipped = 0;

    // One person's failure is reported and the rest of the month carries on.
    await mapInBatches(roster, SLIP_CONCURRENCY, async (emp) => {
      const status = statusOf.get(emp.id);
      if (status === 'processing' || status === 'paid') {
        keepIds.push(emp.id);
        skipped++;
        return;
      }
      try {
        const got = await this.salaryService.slipInputsFor(emp.id, month);
        if (!got) return; // not employed that month: any draft is removed
        keepIds.push(emp.id);
        slips.push({
          employeeId: emp.id,
          isContractor: got.inputs.isContractor,
          computed: computeSlip(got.inputs, adjustmentsOf.get(emp.id) ?? []),
        });
      } catch (err) {
        keepIds.push(emp.id); // keep the old draft rather than lose the row
        errors.push({
          employeeId: emp.id,
          name: emp.fullName,
          message: err instanceof Error ? err.message : 'Could not work out this slip.',
        });
      }
    });

    const saved = await this.payrollRepository.saveRefresh(month, slips, keepIds, viewerId);
    if (!saved) throw ApiError.badRequest('This month was closed while refreshing. Nothing was saved.');

    await this.payrollRepository.recordAudit(viewerId, 'payroll.refreshed', 'payroll_run', saved.id, {
      month,
      count: slips.length,
      skipped,
      errors: errors.length,
    });

    return { ...(await this.monthView(month, viewerId)), errors };
  }

  // ───────────────────────────── edit pay ─────────────────────────────

  /** The inputs for one person's month, or 404 when they were not employed then. */
  private async inputsOr404(employeeId: number, month: string) {
    const got = await this.salaryService.slipInputsFor(employeeId, month);
    if (!got) throw ApiError.notFound('This person was not employed in that month.');
    return got;
  }

  async getAdjustments(viewerId: number, employeeId: number, month: string): Promise<PayrollAdjustmentsView> {
    await this.assertAdmin(viewerId);
    this.assertEmployeeId(employeeId);
    this.assertMonth(month);

    const [got, stored, run, row] = await Promise.all([
      this.inputsOr404(employeeId, month),
      this.payrollRepository.findAdjustments(employeeId, month),
      this.payrollRepository.findRun(month),
      this.singleRow(employeeId, month, viewerId),
    ]);

    const overrides = stored.filter((s) => s.adjustment.kind === 'lop_override');
    const lastOverride = overrides.length
      ? (overrides[overrides.length - 1].adjustment as LopOverrideAdjustment)
      : null;

    return {
      employeeId,
      monthKey: month,
      attendanceLopDays: got.inputs.attendanceLopDays,
      lopOverride: lastOverride ? { lopDays: lastOverride.lopDays, reason: lastOverride.reason } : null,
      items: stored
        .filter((s) => s.adjustment.kind !== 'lop_override')
        .map((s) => ({
          ...(s.adjustment as AmountAdjustment),
          id: s.id,
          createdByName: s.createdByName,
          createdAt: s.createdAt,
        })),
      row,
      editable:
        run?.status !== 'closed' && (row.status === 'not_calculated' || isSlipEditable(row.status)),
    };
  }

  /** Reads and checks the form; 400 listing every problem. */
  private parseOr400(body: unknown, month: string) {
    const { adjustments, problems } = parseAdjustmentBody(body, daysInMonth(month));
    if (problems.length) throw ApiError.badRequest(problems.join(' '));
    return adjustments;
  }

  async previewAdjustments(
    viewerId: number,
    employeeId: number,
    month: string,
    body: unknown,
  ): Promise<PayrollPreview> {
    await this.assertAdmin(viewerId);
    this.assertEmployeeId(employeeId);
    this.assertMonth(month);
    const adjustments = this.parseOr400(body, month);

    const [got, saved] = await Promise.all([
      this.inputsOr404(employeeId, month),
      this.payrollRepository.findSlip(employeeId, month),
    ]);
    const after = computeSlip(got.inputs, adjustments);
    return {
      before: saved?.computed.figures ?? null,
      after: after.figures,
      lopDays: after.lopDays,
      payableDays: after.payableDays,
    };
  }

  async saveAdjustments(
    viewerId: number,
    employeeId: number,
    month: string,
    body: unknown,
  ): Promise<PayrollEmployeeItem> {
    await this.assertAdmin(viewerId);
    this.assertEmployeeId(employeeId);
    this.assertMonth(month);
    const adjustments = this.parseOr400(body, month);

    const got = await this.inputsOr404(employeeId, month);
    const computed = computeSlip(got.inputs, adjustments);
    const outcome = await this.payrollRepository.saveAdjustments(
      employeeId,
      month,
      adjustments,
      { employeeId, isContractor: got.inputs.isContractor, computed },
      viewerId,
    );
    if (outcome === 'closed') throw ApiError.badRequest('This month is closed.');
    if (outcome === 'not_editable') {
      throw ApiError.badRequest('This slip is being paid or already paid, so it can no longer change. Add the amount to next month instead.');
    }

    const row = await this.singleRow(employeeId, month, viewerId);
    const slip = await this.payrollRepository.findSlip(employeeId, month);
    await this.payrollRepository.recordAudit(viewerId, 'payroll.adjusted', 'payroll_slip', slip?.id ?? null, {
      employeeId,
      month,
      ...adjustmentAuditSummary(adjustments),
    });
    return row;
  }

  // ─────────────────────────── hold / release ───────────────────────────

  async holdSlip(viewerId: number, employeeId: number, month: string, body: unknown): Promise<PayrollEmployeeItem> {
    return this.moveSlip(viewerId, employeeId, month, 'hold', body);
  }

  async releaseSlip(viewerId: number, employeeId: number, month: string): Promise<PayrollEmployeeItem> {
    return this.moveSlip(viewerId, employeeId, month, 'release');
  }

  private async moveSlip(
    viewerId: number,
    employeeId: number,
    month: string,
    action: 'hold' | 'release',
    body?: unknown,
  ): Promise<PayrollEmployeeItem> {
    await this.assertAdmin(viewerId);
    this.assertEmployeeId(employeeId);
    if (!isMonthKey(month)) throw ApiError.badRequest('Month must be YYYY-MM.');

    let reason: string | null = null;
    if (action === 'hold') {
      const parsed = parseHoldReason(body);
      if ('problem' in parsed) throw ApiError.badRequest(parsed.problem);
      reason = parsed.reason;
    }

    const moved =
      action === 'hold'
        ? await this.payrollRepository.setSlipStatus(employeeId, month, 'on_hold', ['draft', 'failed'], {
            reason: reason as string,
            by: viewerId,
          })
        : await this.payrollRepository.setSlipStatus(employeeId, month, 'draft', ['on_hold'], null);

    if (!moved) {
      // Say why, in the order HR would check.
      const [run, slip] = await Promise.all([
        this.payrollRepository.findRun(month),
        this.payrollRepository.findSlip(employeeId, month),
      ]);
      if (run?.status === 'closed') throw ApiError.badRequest('This month is closed.');
      if (!slip) throw ApiError.badRequest('Not calculated yet. Refresh the month first.');
      throw ApiError.badRequest(
        action === 'hold'
          ? `Only a draft or failed slip can be held; this one is ${slip.status.replace('_', ' ')}.`
          : 'This slip is not on hold.',
      );
    }

    const slip = await this.payrollRepository.findSlip(employeeId, month);
    await this.payrollRepository.recordAudit(
      viewerId,
      action === 'hold' ? 'payroll.held' : 'payroll.released',
      'payroll_slip',
      slip?.id ?? null,
      reason ? { employeeId, month, reason } : { employeeId, month },
    );
    return this.singleRow(employeeId, month, viewerId);
  }

  // ───────────────────────────── close ─────────────────────────────

  async closeMonth(viewerId: number, month: string): Promise<{ run: PayrollRunView }> {
    await this.assertAdmin(viewerId);
    if (!isMonthKey(month)) throw ApiError.badRequest('Month must be YYYY-MM.');

    const view = await this.monthView(month, viewerId);
    if (!view.run) throw ApiError.badRequest('This month has not been refreshed yet.');
    if (view.run.status === 'closed') throw ApiError.badRequest('This month is already closed.');

    const waiting = view.employees.filter((e) => e.status !== 'paid' && e.status !== 'on_hold');
    if (waiting.length) {
      const names = waiting.slice(0, 5).map((e) => e.fullName).join(', ');
      const more = waiting.length > 5 ? ` and ${waiting.length - 5} more` : '';
      throw ApiError.badRequest(`Not everyone is paid or on hold yet: ${names}${more}.`);
    }

    const outcome = await this.payrollRepository.closeRun(month, viewerId);
    if (outcome !== 'closed') {
      throw ApiError.conflict('Something changed while closing. Reload the month and try again.');
    }

    const after = await this.monthView(month, viewerId);
    const run = after.run as PayrollRunView;
    const stored = await this.payrollRepository.findRun(month);
    await this.payrollRepository.recordAudit(viewerId, 'payroll.closed', 'payroll_run', stored?.id ?? null, {
      month,
      count: after.employees.length,
    });
    return { run };
  }

  // ───────────────────────────── csv export ─────────────────────────────

  async exportCsv(
    viewerId: number,
    month: string,
    type: PayrollCsvType,
  ): Promise<{ filename: string; content: string }> {
    await this.assertAdmin(viewerId);
    if (!isMonthKey(month)) throw ApiError.badRequest('Month must be YYYY-MM.');
    if (!isPayrollCsvType(type)) {
      throw ApiError.badRequest('Export type must be salary, pf, pt, or tds.');
    }
    const view = await this.monthView(month, viewerId);
    return {
      filename: `${type}_register_${month}.csv`,
      content: buildPayrollCsv(type, view.employees),
    };
  }
}

