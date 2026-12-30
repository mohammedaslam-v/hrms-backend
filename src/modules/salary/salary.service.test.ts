import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PayrollAdjustment } from '../payroll/payroll.domain';
import { computeSlip } from '../payroll/payroll.domain';
import type { PayrollSlipRow } from '../payroll/payroll.repository.interface';
import type { PaidMonth } from './salary.domain';
import { structure } from './salary.domain';
import { SalaryService } from './salary.service';

const EMP = 7;

/**
 * A ₹6L employee, joined Jan 2026. October was pushed with the given snapshot;
 * attendance/leave give `liveLop` per month; HR's LOP overrides are `overrides`.
 */
function harness(opts: {
  access?: 'self' | 'manager' | 'admin';
  viewerIsAdmin?: boolean;
  pushedOct?: PaidMonth;
  liveLop?: Record<string, number>;
  overrides?: Record<string, number>;
  adjustments?: PayrollAdjustment[];
  savedSlips?: PayrollSlipRow[];
  isContractor?: boolean;
}) {
  const pushes = new Map<string, PaidMonth | null>();
  if (opts.pushedOct) pushes.set('2026-10', opts.pushedOct);

  return new SalaryService(
    {
      findEmployeeMeta: async () => ({
        id: EMP,
        code: 'E7',
        name: 'Test Person',
        title: 'Associate',
        department: 'Sales',
        dateOfJoining: '2026-01-05',
        dateOfLeaving: null,
        pan: 'PENDING',
        uan: '—',
        bankAccount: '—',
        ifsc: '—',
        workState: 'Karnataka',
        isContractor: opts.isContractor ?? false,
      }),
      findActiveLoans: async () => [],
      findActiveLoan: async () => null,
      findSalaryPushes: async () => pushes,
    } as never,
    {
      getForMonth: async () => {
        const pay = { ctc: 600000, variablePay: 0, bonus: 0, components: null, isPlaceholder: false, effectiveFrom: '2025-01-01' };
        return { applies: pay, history: [pay] };
      },
    } as never,
    { require: async () => opts.access ?? 'admin' } as never,
    {
      lopDaysByMonth: async (_id: number, months: string[]) =>
        new Map(months.map((m) => [m, opts.liveLop?.[m] ?? 0])),
    } as never,
    { getDays: async () => [] } as never,
    {
      adjustmentsFor: async () => opts.adjustments ?? [],
      lopOverridesFor: async (_id: number, months: string[]) =>
        new Map(months.filter((m) => opts.overrides?.[m] != null).map((m) => [m, opts.overrides![m]])),
      findSlip: async (_id: number, month: string) =>
        (opts.savedSlips ?? []).find((s) => s.month === month) ?? null,
      findSlipsForEmployee: async (_id: number, months: string[]) =>
        (opts.savedSlips ?? []).filter((s) => months.includes(s.month)),
    },
    opts.viewerIsAdmin !== undefined
      ? ({
          getCurrentEmployee: async () => ({
            tiers: opts.viewerIsAdmin ? ['admin', 'employee'] : ['employee'],
          }),
        } as never)
      : undefined,
  );
}

test('S2: a manager cannot see a report’s pay; self and admin can', async () => {
  await assert.rejects(harness({ access: 'manager' }).getMySalary(1, EMP, '2026-11'), /between the employee/);
  assert.ok((await harness({ access: 'self' }).getMySalary(EMP, EMP, '2026-11')).slip);
  assert.ok((await harness({ access: 'admin' }).getMySalary(1, EMP, '2026-11')).slip);
});

test('the salary page and payroll build the same slip from the same inputs', async () => {
  const h = harness({ liveLop: { '2026-11': 2 } });
  const view = await h.getMySalary(1, EMP, '2026-11');
  const got = await h.slipInputsFor(EMP, '2026-11');
  assert.ok(got && view.slip);
  const f = computeSlip(got.inputs, []).figures;
  assert.equal(view.slip.netPay, f.netPay);
  assert.equal(view.slip.earnings.gross, f.gross);
  assert.equal(view.slip.deductions.total, f.totalDeductions);
  assert.equal(view.slip.lopDays, 2);
});

test('adjustments show on the salary page: incentive in gross, one-off TDS in deductions', async () => {
  const plain = await harness({}).getMySalary(1, EMP, '2026-11');
  const view = await harness({
    adjustments: [{ kind: 'incentive', amount: 10000, label: 'Nov incentive', note: null }],
  }).getMySalary(1, EMP, '2026-11');
  assert.equal(view.slip?.earnings.incentive, 10000);
  assert.equal(view.slip?.earnings.gross, (plain.slip?.earnings.gross ?? 0) + 10000);
  assert.equal(typeof view.slip?.deductions.oneOffTds, 'number');
});

test('arrears: an overridden paid month is measured against the override, not attendance', async () => {
  // October was paid with LOP 0 because HR overrode it; attendance still says 2.
  const pushedOct: PaidMonth = { month: '2026-10', lopDays: 0, lopRate: 1000, arrearsAmount: 0 };
  const liveLop = { '2026-10': 2, '2026-11': 0 };

  const withoutRule = await harness({ pushedOct, liveLop }).slipInputsFor(EMP, '2026-11');
  assert.equal(withoutRule?.inputs.arrears, -2000, 'no override on record: attendance triggers a recovery');

  const withOverride = await harness({ pushedOct, liveLop, overrides: { '2026-10': 0 } }).slipInputsFor(EMP, '2026-11');
  assert.equal(withOverride?.inputs.arrears, 0, 'override on record: no false recovery');
});

test('not employed that month: no inputs, no slip', async () => {
  const h = harness({});
  assert.equal(await h.slipInputsFor(EMP, '2025-12'), null);
  assert.equal((await h.getMySalary(1, EMP, '2025-12')).slip, null);
});

test('saved slips: shows Paid vs Provisional, history shows Paid net, and exposes isAdmin', async () => {
  const s = structure(600000);
  const computedNov = computeSlip(
    {
      month: '2026-11',
      isContractor: false,
      ctc: 600000,
      structure: s,
      hasComponents: false,
      professionalTax: 200,
      annualTaxableGross: s.grossA,
      attendanceLopDays: 0,
      arrears: 0,
      loanEmi: 0,
    },
    [{ kind: 'bonus', amount: 5000, label: 'Spot bonus', note: null }],
  );
  const savedPaid: PayrollSlipRow = {
    id: 101,
    employeeId: EMP,
    month: '2026-11',
    status: 'paid',
    isContractor: false,
    computed: computedNov,
    payoutId: 55,
    computedAt: '2026-12-01 10:00:00',
    paidAt: '2026-12-02 10:00:00',
    hold: null,
  };
  const savedDraft: PayrollSlipRow = { ...savedPaid, status: 'draft', paidAt: null };

  const paidView = await harness({
    access: 'self',
    viewerIsAdmin: true,
    savedSlips: [savedPaid],
  }).getMySalary(EMP, EMP, '2026-11');
  assert.equal(paidView.isAdmin, true);
  assert.equal(paidView.slip?.status, 'Paid');
  assert.equal(paidView.slip?.isFrozen, true);
  assert.equal(paidView.slip?.earnings.bonus, 5000);
  assert.equal(paidView.slip?.netPay, computedNov.figures.netPay);
  const histNov = paidView.history.find((h) => h.monthKey === '2026-11');
  assert.equal(histNov?.status, 'Paid');
  assert.equal(histNov?.netPay, computedNov.figures.netPay);

  const provView = await harness({
    access: 'self',
    viewerIsAdmin: false,
    savedSlips: [savedDraft],
  }).getMySalary(EMP, EMP, '2026-11');
  assert.equal(provView.isAdmin, false);
  assert.equal(provView.slip?.status, 'Provisional');
  assert.equal(provView.slip?.isFrozen, false);

  const liveView = await harness({ access: 'self', viewerIsAdmin: false }).getMySalary(EMP, EMP, '2026-11');
  assert.equal(liveView.slip?.status, 'Provisional');
});
