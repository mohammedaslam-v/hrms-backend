import { ApiError } from "../../utils/api-error";
import { IAccessService } from "../access/access.service.interface";
import { IAuthService } from "../auth/auth.service.interface";
import { IAttendanceService } from "../attendance/attendance.service.interface";
import { ICompensationService } from "../compensation/compensation.service.interface";
import { ILeaveService } from "../leave/leave.service.interface";
import { canSeeCompensation } from "../access/access.domain";
import {
  INOPERATIVE_PAN_TDS_RATE,
  type SlipInputs,
  computeSlip,
  contractorRateFor,
} from "../payroll/payroll.domain";
import type { IPayrollAdjustmentReader } from "../payroll/payroll.repository.interface";
import {
  COMPANY_CONFIG,
  NOT_MARKED_LOP_FROM,
  arrearsOwed,
  computeTax,
  fyMonths,
  monthLabel,
  payStructure,
  previousMonth,
  ptOf,
  words,
  type HigherTdsReason,
  type PaidMonth,
} from "./salary.domain";
import {
  AnnualStructureView,
  EmployeeLoanView,
  MySalaryView,
  PayslipHistoryItem,
  SalarySlip,
} from "./salary.model";
import { EmployeeSalaryMeta, ISalaryRepository } from "./salary.repository.interface";
import { ISalaryService } from "./salary.service.interface";

/** One person's pay for one month, before HR's adjustments are applied. */
interface GatheredPay {
  /** Null when they were not employed that month. */
  inputs: SlipInputs | null;
  isPlaceholderPay: boolean;
  ctc: number;
  variablePay: number;
  bonus: number;
  structure: ReturnType<typeof payStructure>;
  tax: ReturnType<typeof computeTax>;
  loan: EmployeeLoanView | null;
  /** What was pushed for this month, when it already was. */
  sent: PaidMonth | null;
}

export class SalaryService implements ISalaryService {
  constructor(
    private readonly salaryRepository: ISalaryRepository,
    private readonly compensationService: ICompensationService,
    private readonly accessService: IAccessService,
    private readonly leaveService: ILeaveService,
    private readonly attendanceService: IAttendanceService,
    private readonly payrollAdjustments: IPayrollAdjustmentReader,
    private readonly authService?: IAuthService,
  ) {}

  /**
   * Loss-of-pay days for each month asked for: what the leave ledger settles,
   * plus every working day the calendar shows as Not Marked.
   *
   * Both halves are derived on read, so an admin correcting a day from the
   * calendar changes that month's pay the next time it is opened — no reversal
   * to remember. Not Marked only counts from NOT_MARKED_LOP_FROM, the day
   * employees started using the portal; before it, an empty day means nothing.
   *
   * Many months cost the same as one: one ledger per leave year, and one
   * attendance read per year-long span.
   */
  private async lopDaysByMonth(
    employeeId: number,
    months: string[],
    dateOfJoining: string | null,
    dateOfLeaving: string | null,
  ): Promise<Map<string, number>> {
    const sorted = [...new Set(months)].sort();
    if (sorted.length === 0) return new Map();

    const spans: { from: string; to: string }[] = [];
    for (const month of sorted) {
      const from = `${month}-01`;
      const [y, mo] = month.split("-").map(Number);
      const to = `${month}-${String(new Date(y, mo, 0).getDate()).padStart(2, "0")}`;
      const last = spans[spans.length - 1];
      // getDays reads at most 366 days, so a run of months is split by year.
      if (last && last.from.slice(0, 4) === from.slice(0, 4)) last.to = to;
      else spans.push({ from, to });
    }

    const [leaveLop, ...dayRuns] = await Promise.all([
      this.leaveService.lopDaysByMonth(employeeId, sorted),
      // The attendance read refuses anyone who has already left, so a leaver's
      // final months are settled on leave alone.
      ...spans.map((span) => this.attendanceService.getDays(employeeId, span.from, span.to).catch(() => [])),
    ]);

    const wanted = new Set(sorted);
    const notMarked = new Map<string, number>();
    for (const d of dayRuns.flat()) {
      // 'Absent' is only ever a past working day with no punch, no activity and
      // no leave — the domain gives today and later 'Not in yet'.
      if (
        d.status !== "Absent" ||
        d.date < NOT_MARKED_LOP_FROM ||
        (dateOfJoining && d.date < dateOfJoining) ||
        (dateOfLeaving && d.date > dateOfLeaving)
      ) {
        continue;
      }
      const month = d.date.slice(0, 7);
      if (wanted.has(month)) notMarked.set(month, (notMarked.get(month) ?? 0) + 1);
    }

    const out = new Map<string, number>();
    for (const month of sorted) {
      const total = (leaveLop.get(month) ?? 0) + (notMarked.get(month) ?? 0);
      out.set(month, Math.round(total * 10) / 10);
    }
    return out;
  }

  /** What the active loans take this month, and the card the salary page shows for the first one. */
  private async loansFor(
    employeeId: number,
    month: string,
  ): Promise<{ loanEmi: number; loan: EmployeeLoanView | null }> {
    const [y, m] = month.split("-").map(Number);
    const activeLoans = await this.salaryRepository.findActiveLoans(employeeId);
    let loanEmi = 0;
    for (const al of activeLoans) {
      const [sy, sm] = al.start_month.split("-").map(Number);
      const monthsElapsed = (y - sy) * 12 + (m - sm);
      if (monthsElapsed >= 0 && monthsElapsed < al.tenure_months) {
        loanEmi += Number(al.emi);
      }
    }
    if (activeLoans.length === 0) return { loanEmi, loan: null };

    const primaryLoan = activeLoans[0];
    const [sy, sm] = primaryLoan.start_month.split("-").map(Number);
    const totalMonthsElapsed = Math.max(0, (y - sy) * 12 + (m - sm) + 1);
    const paidMonths = Math.min(primaryLoan.tenure_months, totalMonthsElapsed);
    const repaid = Math.min(Number(primaryLoan.principal), paidMonths * Number(primaryLoan.emi));
    const outstanding = Math.max(0, Number(primaryLoan.principal) - repaid);

    const endM = sm + primaryLoan.tenure_months - 1;
    const endYear = sy + Math.floor((endM - 1) / 12);
    const endMonthNum = ((endM - 1) % 12) + 1;
    const finalMonthKey = `${endYear}-${String(endMonthNum).padStart(2, "0")}`;

    return {
      loanEmi,
      loan: {
        id: primaryLoan.id,
        purpose: primaryLoan.purpose,
        principal: Number(primaryLoan.principal),
        emi: Number(primaryLoan.emi),
        interestRate: Number(primaryLoan.interest_rate),
        startMonth: primaryLoan.start_month,
        tenureMonths: primaryLoan.tenure_months,
        paidMonths,
        repaidAmount: repaid,
        outstandingAmount: outstanding,
        finalMonth: monthLabel(finalMonthKey),
        status: primaryLoan.status,
      },
    };
  }

  /**
   * Gathers one person's pay for one month. The single code path behind both
   * the salary page and payroll, so the two can never disagree.
   *
   * A month already pushed keeps what was sent (its LOP and arrears). Otherwise
   * LOP is live, and — if the month before was pushed — arrears settle whatever
   * has changed in paid months since. A paid month HR overrode by hand is
   * measured against the override, not attendance: the override is what was
   * paid, so attendance must not trigger a recovery against it.
   */
  private async gather(emp: EmployeeSalaryMeta, month: string): Promise<GatheredPay> {
    const [y, m] = month.split("-").map(Number);
    const monthDays = new Date(y, m, 0).getDate();

    // The pay in force in that month — not today's. December processed in
    // January is December's pay, even after a January appraisal has started.
    const { applies: comp } = await this.compensationService.getForMonth(emp.id, month);
    const ctc = comp?.ctc || 0;
    const variablePay = comp?.variablePay || 0;
    const bonus = comp?.bonus || 0;
    const structure = payStructure(ctc, comp?.components);
    const tax = computeTax(structure.grossA + variablePay + bonus);
    const { loanEmi, loan } = await this.loansFor(emp.id, month);

    const base = {
      isPlaceholderPay: comp?.isPlaceholder ?? false,
      ctc,
      variablePay,
      bonus,
      structure,
      tax,
      loan,
    };

    const dojMonth = emp.dateOfJoining ? emp.dateOfJoining.slice(0, 7) : "1970-01";
    const dolMonth = emp.dateOfLeaving ? emp.dateOfLeaving.slice(0, 7) : null;
    if (month < dojMonth || (dolMonth && month > dolMonth)) {
      return { ...base, inputs: null, sent: null };
    }

    const pushes = await this.salaryRepository.findSalaryPushes(emp.id);
    const sent = pushes.get(month) ?? null;
    const paidBefore = pushes.has(previousMonth(month))
      ? [...pushes.values()].filter((p): p is PaidMonth => p != null && p.month < month)
      : [];
    const [live, overrides] = await Promise.all([
      this.lopDaysByMonth(
        emp.id,
        [...(sent ? [] : [month]), ...paidBefore.map((p) => p.month)],
        emp.dateOfJoining,
        emp.dateOfLeaving,
      ),
      this.payrollAdjustments.lopOverridesFor(emp.id, paidBefore.map((p) => p.month)),
    ]);
    const measuredLop = new Map(live);
    for (const [paidMonth, lopDays] of overrides) measuredLop.set(paidMonth, lopDays);

    return {
      ...base,
      sent,
      inputs: {
        month,
        isContractor: emp.isContractor,
        ctc,
        structure,
        hasComponents: comp?.components != null,
        professionalTax: ptOf(comp?.components, emp.workState, structure.grossM, month),
        annualTaxableGross: structure.grossA + variablePay + bonus,
        attendanceLopDays: Math.min(monthDays, sent ? sent.lopDays : (live.get(month) ?? 0)),
        arrears: sent ? sent.arrearsAmount : arrearsOwed(paidBefore, measuredLop),
        loanEmi,
        higherTds: emp.higherTds,
      },
    };
  }

  async slipInputsFor(
    employeeId: number,
    month: string,
  ): Promise<{ inputs: SlipInputs; isPlaceholderPay: boolean } | null> {
    const emp = await this.salaryRepository.findEmployeeMeta(employeeId);
    if (!emp) return null;
    const pay = await this.gather(emp, month);
    return pay.inputs ? { inputs: pay.inputs, isPlaceholderPay: pay.isPlaceholderPay } : null;
  }

  async getMySalary(
    viewerId: number,
    subjectId: number,
    monthKey?: string,
  ): Promise<MySalaryView> {
    // Pay is between the employee, HR and the founder: a manager is refused.
    const access = await this.accessService.require(viewerId, subjectId);
    if (!canSeeCompensation(access)) {
      throw ApiError.forbidden("Compensation is between the employee, HR and the founder.");
    }

    const isAdmin = this.authService
      ? (await this.authService.getCurrentEmployee(viewerId)).tiers.includes("admin")
      : access === "admin";

    const emp = await this.salaryRepository.findEmployeeMeta(subjectId);
    if (!emp) {
      throw ApiError.notFound("Employee record not found.");
    }

    const currentMonthKey = new Date().toISOString().slice(0, 7);
    const targetMonth = monthKey && /^\d{4}-\d{2}$/.test(monthKey) ? monthKey : currentMonthKey;
    const m = Number(targetMonth.slice(5, 7));

    const fyMonthKeys = fyMonths(currentMonthKey);
    const [pay, savedSlip, savedSlips] = await Promise.all([
      this.gather(emp, targetMonth),
      this.payrollAdjustments.findSlip?.(subjectId, targetMonth) ?? Promise.resolve(null),
      this.payrollAdjustments.findSlipsForEmployee?.(subjectId, fyMonthKeys) ?? Promise.resolve([]),
    ]);
    const { ctc, variablePay, bonus, structure: s, tax } = pay;

    let slip: SalarySlip | null = null;
    if (savedSlip || pay.inputs) {
      const c = savedSlip
        ? savedSlip.computed
        : computeSlip(pay.inputs!, await this.payrollAdjustments.adjustmentsFor(subjectId, targetMonth));
      const f = c.figures;
      // A month already pushed shows the day rate it was paid at.
      const lopRate = savedSlip ? f.lopRate : (pay.sent ? pay.sent.lopRate : f.lopRate);
      const isPaid = savedSlip?.status === "paid";

      slip = {
        payMonth: targetMonth,
        monthLabel: monthLabel(targetMonth),
        monthDays: c.monthDays,
        payableDays: c.payableDays,
        lopDays: c.lopDays,
        lopAmount: Math.round(lopRate * c.lopDays),
        lopRate,
        isContractor: savedSlip ? savedSlip.isContractor : emp.isContractor,
        employee: {
          id: emp.id,
          code: emp.code,
          name: emp.name,
          title: emp.title,
          department: emp.department,
          dateOfJoining: emp.dateOfJoining,
          pan: emp.pan,
          uan: emp.uan,
          bankAccount: emp.bankAccount,
          ifsc: emp.ifsc,
          workState: emp.workState,
        },
        earnings: {
          basic: f.basic,
          hra: f.hra,
          special: f.special,
          arrears: f.arrears,
          incentive: f.incentive,
          bonus: f.bonus,
          otherEarnings: f.otherEarnings,
          gross: f.gross,
        },
        deductions: {
          employeePf: f.employeePf,
          professionalTax: f.professionalTax,
          tds: f.tds,
          oneOffTds: f.oneOffTds,
          loanEmi: f.loanEmi,
          otherDeductions: f.otherDeductions,
          total: f.totalDeductions,
        },
        netPay: f.netPay,
        netPayWords: words(f.netPay),
        employer: {
          employerPf: f.employerPf,
          eps: f.eps,
          employerEpf: f.employerEpf,
          pfWage: f.pfWage,
        },
        ytd: emp.isContractor
          ? {
              annualCtc: ctc,
              annualTax: Math.round(ctc * contractorRateFor(emp.higherTds)),
              tdsDeductedTillDate: f.tds * Math.max(1, m - 3),
            }
          : {
              annualCtc: ctc,
              annualTax: salariedAnnualTax(tax.total, s.grossA + variablePay + bonus, emp.higherTds),
              tdsDeductedTillDate: tax.monthly * Math.max(1, m - 3),
            },
        status: isPaid ? "Paid" : "Provisional",
        isFrozen: isPaid,
        // What the slip was worked out with — a slip saved before this rule says nothing.
        higherTds: f.higherTds ?? null,
      };
    }

    // A contractor has no salary heads, PF or gratuity: the whole fee is paid,
    // with a flat TDS on it. Showing the employee split here would contradict
    // the slip beside it.
    const annualStructure: AnnualStructureView = emp.isContractor
      ? {
          isContractor: true,
          ctc,
          basicAnnual: ctc,
          basicMonthly: Math.round(ctc / 12),
          hraAnnual: 0,
          hraMonthly: 0,
          specialAnnual: 0,
          specialMonthly: 0,
          eePfAnnual: 0,
          eePfMonthly: 0,
          erPfAnnual: 0,
          erPfMonthly: 0,
          gratuityAnnual: 0,
          gratuityMonthly: 0,
          grossAnnual: ctc,
          grossMonthly: Math.round(ctc / 12),
          variablePay,
          bonus,
          annualTax: Math.round((ctc + variablePay + bonus) * contractorRateFor(emp.higherTds)),
          contractorTdsRate: contractorRateFor(emp.higherTds),
          higherTds: emp.higherTds,
        }
      : {
          isContractor: false,
          ctc,
          basicAnnual: s.basicA,
          basicMonthly: s.basicM,
          hraAnnual: s.hraA,
          hraMonthly: s.hraM,
          specialAnnual: s.specialA,
          specialMonthly: s.specialM,
          eePfAnnual: s.eePfA,
          eePfMonthly: s.eePfM,
          erPfAnnual: s.erPfA,
          erPfMonthly: s.erPfM,
          gratuityAnnual: s.gratA,
          gratuityMonthly: s.gratM,
          grossAnnual: s.grossA,
          grossMonthly: s.grossM,
          variablePay,
          bonus,
          annualTax: salariedAnnualTax(tax.total, s.grossA + variablePay + bonus, emp.higherTds),
          higherTds: emp.higherTds,
        };

    const savedByMonth = new Map(savedSlips.map((row) => [row.month, row]));
    const dojMonth = emp.dateOfJoining ? emp.dateOfJoining.slice(0, 7) : "1970-01";
    const dolMonth = emp.dateOfLeaving ? emp.dateOfLeaving.slice(0, 7) : null;
    const history: PayslipHistoryItem[] = [];
    for (const k of fyMonthKeys) {
      if (k < dojMonth) continue;
      if (dolMonth && k > dolMonth) continue;
      const saved = savedByMonth.get(k);
      if (saved) {
        history.push({
          monthKey: k,
          monthLabel: monthLabel(k),
          netPay: saved.computed.figures.netPay,
          status: saved.status === "paid" ? "Paid" : "Generated",
        });
      } else {
        const monthNet = k === targetMonth && slip ? slip.netPay : Math.max(0, s.grossM - (s.eePfM + 200 + tax.monthly));
        history.push({
          monthKey: k,
          monthLabel: monthLabel(k),
          netPay: monthNet,
          status: "Generated",
        });
      }
    }
    history.reverse();

    return {
      isAdmin,
      isPlaceholderPay: pay.isPlaceholderPay,
      slip,
      annualStructure,
      history,
      loan: pay.loan,
      company: {
        name: COMPANY_CONFIG.name,
        address: COMPANY_CONFIG.address,
        pan: COMPANY_CONFIG.pan,
        tan: COMPANY_CONFIG.tan,
        fy: COMPANY_CONFIG.fy,
        ay: COMPANY_CONFIG.ay,
      },
    };
  }
}

/**
 * An employee's tax for the year: the slab tax, or — when their PAN is
 * inoperative or missing — the higher of that and 20% of the year's pay.
 */
function salariedAnnualTax(normal: number, annualGross: number, higherTds: HigherTdsReason | null): number {
  return higherTds ? Math.max(normal, Math.round(annualGross * INOPERATIVE_PAN_TDS_RATE)) : normal;
}
