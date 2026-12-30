import assert from 'node:assert/strict';
import { test } from 'node:test';
import { structure } from '../salary/salary.domain';
import {
  type PayrollAdjustment,
  type SlipInputs,
  type SlipStatus,
  computeSlip,
} from './payroll.domain';
import type {
  PayrollEmployeeDbRow,
  PayrollRunRow,
  PayrollSlipRow,
  SlipToSave,
  StoredAdjustment,
} from './payroll.repository.interface';
import { PayrollService } from './payroll.service';

const MONTH = '2026-11';
const ADMIN = 1;
const STAFF = 2;

const person = (id: number, name: string): PayrollEmployeeDbRow => ({
  id,
  employeeCode: `E${id}`,
  fullName: name,
  designation: 'Associate',
  department: 'Sales',
  employmentType: 'Employee',
  workState: 'Karnataka',
  dateOfJoining: '2026-01-01',
  dateOfLeaving: null,
  bankName: null,
  accountNo: null,
  ifscCode: null,
});

const inputs = (month = MONTH): SlipInputs => {
  const s = structure(600000);
  return {
    month,
    isContractor: false,
    ctc: 600000,
    structure: s,
    hasComponents: false,
    professionalTax: 200,
    annualTaxableGross: s.grossA,
    attendanceLopDays: 0,
    arrears: 0,
    loanEmi: 0,
  };
};

/** An in-memory payroll store with just enough behaviour for the service. */
function harness(opts: {
  roster?: PayrollEmployeeDbRow[];
  slipStatuses?: Record<number, SlipStatus>;
  runStatus?: 'open' | 'closed';
  failFor?: number[];
  notEmployed?: number[];
} = {}) {
  const roster = opts.roster ?? [person(10, 'Asha'), person(11, 'Ravi'), person(12, 'Meera')];
  let run: PayrollRunRow | null = opts.runStatus
    ? {
        id: 99,
        month: MONTH,
        status: opts.runStatus,
        employeeCount: 0,
        totals: null,
        lastRefreshedAt: null,
        lastRefreshedByName: null,
        closedAt: null,
        closedByName: null,
      }
    : null;
  const slips = new Map<number, PayrollSlipRow>();
  for (const [id, status] of Object.entries(opts.slipStatuses ?? {})) {
    slips.set(Number(id), {
      id: Number(id) * 100,
      employeeId: Number(id),
      month: MONTH,
      status,
      isContractor: false,
      computed: computeSlip(inputs(), []),
      payoutId: null,
      computedAt: '2026-12-01 10:00:00',
      paidAt: null,
      hold: null,
    });
  }
  let adjustments: StoredAdjustment[] = [];
  const audits: { action: string; after: unknown }[] = [];
  const saved: { slips: SlipToSave[]; keepIds: number[] }[] = [];

  const repo = {
    findActiveEmployeesForMonth: async () => roster,
    findEmployeesByIds: async (ids: number[]) => roster.filter((p) => ids.includes(p.id)),
    findPayoutsMapForMonth: async () => new Map(),
    findRun: async () => run,
    findSlips: async () => [...slips.values()],
    findSlip: async (id: number) => slips.get(id) ?? null,
    findAdjustments: async (id: number) => adjustments.filter((a) => a.employeeId === id),
    findAdjustmentsForMonth: async () => adjustments,
    adjustmentsFor: async () => [],
    lopOverridesFor: async () => new Map(),
    saveRefresh: async (_m: string, list: SlipToSave[], keepIds: number[]) => {
      run ??= { id: 99, month: MONTH, status: 'open', employeeCount: 0, totals: null, lastRefreshedAt: null, lastRefreshedByName: null, closedAt: null, closedByName: null };
      if (run.status === 'closed') return null;
      saved.push({ slips: list, keepIds });
      for (const s of list) {
        const old = slips.get(s.employeeId);
        if (old && (old.status === 'processing' || old.status === 'paid')) continue;
        slips.set(s.employeeId, {
          id: s.employeeId * 100,
          employeeId: s.employeeId,
          month: MONTH,
          status: old?.status ?? 'draft',
          isContractor: s.isContractor,
          computed: s.computed,
          payoutId: null,
          computedAt: 'now',
          paidAt: null,
          hold: null,
        });
      }
      return run;
    },
    saveAdjustments: async (id: number, _m: string, list: PayrollAdjustment[], slip: SlipToSave | null) => {
      if (run?.status === 'closed') return 'closed';
      const st = slips.get(id)?.status;
      if (st === 'processing' || st === 'paid') return 'not_editable';
      adjustments = [
        ...adjustments.filter((a) => a.employeeId !== id),
        ...list.map((a, i) => ({ id: i + 1, employeeId: id, adjustment: a, createdByName: 'Admin', createdAt: 'now' })),
      ];
      if (slip) {
        slips.set(id, {
          id: id * 100,
          employeeId: id,
          month: MONTH,
          status: st ?? 'draft',
          isContractor: false,
          computed: slip.computed,
          payoutId: null,
          computedAt: 'now',
          paidAt: null,
          hold: null,
        });
      }
      return 'saved';
    },
    setSlipStatus: async (
      id: number,
      _m: string,
      to: SlipStatus,
      from: SlipStatus[],
      hold?: { reason: string; by: number } | null,
    ) => {
      const s = slips.get(id);
      if (!s || run?.status !== 'open' || !from.includes(s.status)) return false;
      s.status = to;
      s.hold = hold ? { reason: hold.reason, byName: 'Admin', at: '2026-12-02 10:00:00' } : null;
      return true;
    },
    closeRun: async () => {
      if (!run || run.status !== 'open') return 'not_open';
      if ([...slips.values()].some((s) => s.status !== 'paid' && s.status !== 'on_hold')) return 'unpaid';
      run.status = 'closed';
      return 'closed';
    },
    recordAudit: async (_a: number, action: string, _t: string, _id: number | null, after: unknown) => {
      audits.push({ action, after });
    },
  };

  const service = new PayrollService(
    repo as never,
    {
      slipInputsFor: async (id: number, month: string) => {
        if (opts.failFor?.includes(id)) throw new Error('Compensation could not be read.');
        if (opts.notEmployed?.includes(id)) return null;
        return { inputs: inputs(month), isPlaceholderPay: false };
      },
    } as never,
    {
      getCurrentEmployee: async (id: number) => ({ tiers: id === ADMIN ? ['admin', 'employee'] : ['employee'] }),
    } as never,
    { getCurrentForMany: async () => new Map() } as never,
  );

  return { service, slips, audits, saved, getRun: () => run };
}

test('every payroll action refuses a non-admin', async () => {
  const { service } = harness({ runStatus: 'open', slipStatuses: { 10: 'draft' } });
  const calls = [
    () => service.getPayrollMonthView(STAFF, MONTH),
    () => service.refreshMonth(STAFF, MONTH),
    () => service.getAdjustments(STAFF, 10, MONTH),
    () => service.previewAdjustments(STAFF, 10, MONTH, { items: [] }),
    () => service.saveAdjustments(STAFF, 10, MONTH, { items: [] }),
    () => service.holdSlip(STAFF, 10, MONTH, { reason: 'Bank details unverified' }),
    () => service.releaseSlip(STAFF, 10, MONTH),
    () => service.closeMonth(STAFF, MONTH),
  ];
  for (const call of calls) {
    await assert.rejects(call(), (err: { statusCode?: number }) => err.statusCode === 403);
  }
});

test('month view before the first Refresh: no run, empty list', async () => {
  const view = await harness().service.getPayrollMonthView(ADMIN, MONTH);
  assert.equal(view.run, null);
  assert.deepEqual(view.employees, []);
});

test('refresh: skips paid and processing, keeps on hold, reports one failure and carries on', async () => {
  const { service, slips, saved, audits } = harness({
    roster: [person(10, 'Asha'), person(11, 'Ravi'), person(12, 'Meera'), person(13, 'Kiran'), person(14, 'Dev')],
    slipStatuses: { 10: 'paid', 11: 'processing', 12: 'on_hold' },
    failFor: [13],
  });
  const result = await service.refreshMonth(ADMIN, MONTH);

  const written = saved[0].slips.map((s) => s.employeeId).sort();
  assert.deepEqual(written, [12, 14], 'paid, processing and the failed one are not recalculated');
  assert.deepEqual([...saved[0].keepIds].sort(), [10, 11, 12, 13, 14], 'nobody’s row is dropped');
  assert.equal(slips.get(12)?.status, 'on_hold', 'on hold stays on hold');
  assert.deepEqual(result.errors.map((e) => e.name), ['Kiran']);
  assert.equal(result.run?.status, 'open');

  const audit = audits.find((a) => a.action === 'payroll.refreshed');
  assert.deepEqual(audit?.after, { month: MONTH, count: 2, skipped: 2, errors: 1 });
});

test('refresh: someone not employed that month loses their draft', async () => {
  const { saved, service } = harness({ notEmployed: [11] });
  await service.refreshMonth(ADMIN, MONTH);
  assert.ok(!saved[0].keepIds.includes(11));
});

test('refresh: closed month and future month are refused', async () => {
  await assert.rejects(harness({ runStatus: 'closed' }).service.refreshMonth(ADMIN, MONTH), /closed/);
  await assert.rejects(harness().service.refreshMonth(ADMIN, '2099-01'), /not started/);
  await assert.rejects(harness().service.refreshMonth(ADMIN, 'Nov'), /YYYY-MM/);
});

test('edit pay: saves the adjustments and the recalculated slip; audit has no amounts', async () => {
  const { service, audits } = harness({ runStatus: 'open', slipStatuses: { 10: 'draft' } });
  const before = (await service.getPayrollMonthView(ADMIN, MONTH)).employees.find((e) => e.employeeId === 10);

  const row = await service.saveAdjustments(ADMIN, 10, MONTH, {
    lopOverride: { lopDays: 1, reason: 'Was on a client visit' },
    items: [{ kind: 'incentive', amount: 10000, label: 'Nov target', note: 'Hit 120%' }],
  });
  assert.equal(row.figures?.incentive, 10000);
  assert.equal(row.lopDays, 1);
  assert.equal(row.lopOverridden, true);
  assert.equal(row.adjustmentCount, 2);
  assert.notEqual(row.netPay, before?.netPay);

  const audit = audits.find((a) => a.action === 'payroll.adjusted');
  assert.deepEqual(audit?.after, { employeeId: 10, month: MONTH, kinds: ['incentive'], lopOverridden: true });
  const text = JSON.stringify(audit);
  assert.ok(!text.includes('10000') && !text.includes('Nov target') && !text.includes('120%'));
});

test('edit pay: bad input is refused with every problem named, nothing saved', async () => {
  const { service, audits } = harness({ runStatus: 'open', slipStatuses: { 10: 'draft' } });
  await assert.rejects(
    service.saveAdjustments(ADMIN, 10, MONTH, {
      lopOverride: { lopDays: 1.3, reason: '' },
      items: [{ kind: 'incentive', amount: -5, label: '' }, { kind: 'salary', amount: 1, label: 'x' }],
    }),
    (err: Error) => /Line 1/.test(err.message) && /Line 2: unknown kind/.test(err.message) && /LOP days/.test(err.message),
  );
  assert.equal(audits.length, 0);
});

test('edit pay: a paid slip or a closed month cannot change', async () => {
  const body = { items: [{ kind: 'bonus', amount: 500, label: 'Bonus' }] };
  await assert.rejects(
    harness({ runStatus: 'open', slipStatuses: { 10: 'paid' } }).service.saveAdjustments(ADMIN, 10, MONTH, body),
    /no longer change/,
  );
  await assert.rejects(
    harness({ runStatus: 'closed', slipStatuses: { 10: 'draft' } }).service.saveAdjustments(ADMIN, 10, MONTH, body),
    /closed/,
  );
});

test('preview: works the slip out without saving', async () => {
  const { service, slips } = harness({ runStatus: 'open', slipStatuses: { 10: 'draft' } });
  const p = await service.previewAdjustments(ADMIN, 10, MONTH, {
    items: [{ kind: 'other_deduction', amount: 1000, label: 'Asset damage' }],
  });
  assert.equal(p.after.netPay, (p.before?.netPay ?? 0) - 1000);
  assert.equal(slips.get(10)?.computed.figures.otherDeductions.length, 0, 'saved slip untouched');
});

test('hold and release', async () => {
  const { service } = harness({ runStatus: 'open', slipStatuses: { 10: 'draft', 11: 'paid' } });
  const why = { reason: 'Exit formalities pending' };
  assert.equal((await service.holdSlip(ADMIN, 10, MONTH, why)).status, 'on_hold');
  await assert.rejects(service.holdSlip(ADMIN, 10, MONTH, why), /on hold/);
  assert.equal((await service.releaseSlip(ADMIN, 10, MONTH)).status, 'draft');
  await assert.rejects(service.holdSlip(ADMIN, 11, MONTH, why), /paid/);
  await assert.rejects(service.holdSlip(ADMIN, 12, MONTH, why), /Refresh/);
});

test('hold: a reason is required, kept on the row, audited, and cleared on release', async () => {
  const { service, slips, audits } = harness({ runStatus: 'open', slipStatuses: { 10: 'draft' } });
  for (const body of [undefined, {}, { reason: '' }, { reason: '  ' }, { reason: 'ok' }, { reason: 42 }]) {
    await assert.rejects(service.holdSlip(ADMIN, 10, MONTH, body), /reason/);
  }
  await assert.rejects(service.holdSlip(ADMIN, 10, MONTH, { reason: 'x'.repeat(501) }), /500/);
  assert.equal(slips.get(10)?.status, 'draft', 'nothing moved without a reason');

  const row = await service.holdSlip(ADMIN, 10, MONTH, { reason: '  Exit   formalities pending ' });
  assert.equal(row.hold?.reason, 'Exit formalities pending');
  assert.equal(row.hold?.byName, 'Admin');
  assert.deepEqual(audits.at(-1), {
    action: 'payroll.held',
    after: { employeeId: 10, month: MONTH, reason: 'Exit formalities pending' },
  });

  const released = await service.releaseSlip(ADMIN, 10, MONTH);
  assert.equal(released.hold, null);
  assert.equal(slips.get(10)?.hold, null);
});

test('month view: marks resigned people and splits the headcount', async () => {
  const roster = [
    person(10, 'Asha'),
    { ...person(11, 'Ravi'), dateOfLeaving: '2026-11-20' },
    { ...person(12, 'Meera'), dateOfLeaving: '2999-01-31' },
  ];
  const { service } = harness({ roster, runStatus: 'open', slipStatuses: { 10: 'draft', 11: 'draft', 12: 'draft' } });
  const view = await service.getPayrollMonthView(ADMIN, MONTH);
  const byId = new Map(view.employees.map((e) => [e.employeeId, e]));
  assert.equal(byId.get(10)?.resigned, false);
  assert.equal(byId.get(11)?.resigned, true);
  assert.equal(byId.get(12)?.resigned, false, 'serving notice is still active');
  assert.equal(view.kpis.onPayroll, 3);
  assert.equal(view.kpis.activeCount, 2);
  assert.equal(view.kpis.resignedCount, 1);
});

test('close: refused while anyone is unpaid, then allowed', async () => {
  const blocked = harness({
    runStatus: 'open',
    roster: [person(10, 'Asha'), person(11, 'Ravi')],
    slipStatuses: { 10: 'paid', 11: 'draft' },
  });
  await assert.rejects(blocked.service.closeMonth(ADMIN, MONTH), /Ravi/);

  const ok = harness({
    runStatus: 'open',
    roster: [person(10, 'Asha'), person(11, 'Ravi')],
    slipStatuses: { 10: 'paid', 11: 'on_hold' },
  });
  const before = await ok.service.getPayrollMonthView(ADMIN, MONTH);
  assert.equal(before.run?.canClose, true);
  const { run } = await ok.service.closeMonth(ADMIN, MONTH);
  assert.equal(run.status, 'closed');
  assert.ok(ok.audits.some((a) => a.action === 'payroll.closed'));
});

test('close: someone on the roster never calculated blocks it', async () => {
  const { service } = harness({
    runStatus: 'open',
    roster: [person(10, 'Asha'), person(11, 'Ravi')],
    slipStatuses: { 10: 'paid' },
  });
  await assert.rejects(service.closeMonth(ADMIN, MONTH), /Ravi/);
});

test('exportCsv: reads saved slips, includes new columns, and computes TDS = regular + one-off', async () => {
  const { service } = harness({
    runStatus: 'open',
    roster: [person(10, 'Asha'), person(11, 'Ravi')],
    slipStatuses: { 10: 'draft' },
  });

  await service.saveAdjustments(ADMIN, 10, MONTH, {
    items: [
      { kind: 'incentive', amount: 10000, label: 'Target' },
      { kind: 'bonus', amount: 5000, label: 'Bonus' },
      { kind: 'other_earning', amount: 2000, label: 'Travel' },
      { kind: 'other_deduction', amount: 500, label: 'Damage' },
    ],
  });

  await assert.rejects(
    service.exportCsv(STAFF, MONTH, 'salary'),
    (err: { statusCode?: number }) => err.statusCode === 403,
  );

  const salaryCsv = await service.exportCsv(ADMIN, MONTH, 'salary');
  const salaryLines = salaryCsv.content.split('\n');
  assert.equal(salaryLines.length, 2, 'header + 1 calculated employee (Ravi skipped)');
  for (const col of ['Incentive', 'Bonus', 'Other earnings', 'Other deductions', 'One-off TDS', 'Status', 'UTR']) {
    assert.ok(salaryLines[0].includes(col), `salary CSV missing ${col}`);
  }
  assert.ok(salaryLines[1].includes('"10000"') && salaryLines[1].includes('"5000"'));

  const tdsCsv = await service.exportCsv(ADMIN, MONTH, 'tds');
  const tdsLines = tdsCsv.content.split('\n');
  assert.ok(tdsLines[0].includes('One-off TDS') && tdsLines[0].includes('"TDS"'));
  const view = await service.getPayrollMonthView(ADMIN, MONTH);
  const f = view.employees.find((e) => e.employeeId === 10)!.figures!;
  assert.ok(tdsLines[1].includes(`"${f.tds + f.oneOffTds}"`));
});
