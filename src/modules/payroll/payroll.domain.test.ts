import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { FieldCipher } from '../../shared/field-cipher';
import { computeTax, structure } from '../salary/salary.domain';
import {
  type PayrollAdjustment,
  type SlipInputs,
  adjustmentAuditSummary,
  adjustmentProblem,
  canCloseMonth,
  computeSlip,
  daysInMonth,
  effectiveLopDays,
  isMonthKey,
  isResigned,
  isSlipStale,
  istToday,
  oneOffTdsFor,
  openAdjustment,
  openSlip,
  openTotals,
  parseAdjustmentBody,
  parseHoldReason,
  payBlocker,
  sealAdjustment,
  sealSlip,
  sealTotals,
  slipFiguresFromJson,
  slipFiguresToJson,
  totalsOf,
} from './payroll.domain';

const cipher = new FieldCipher({ v1: crypto.randomBytes(32) }, 'v1');

/** An employee on ₹6,00,000 CTC, formula structure, Karnataka, November 2026. */
function employee(overrides: Partial<SlipInputs> = {}): SlipInputs {
  const s = structure(600000);
  return {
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
    ...overrides,
  };
}

const incentive = (amount: number, label = 'Nov sales incentive'): PayrollAdjustment => ({
  kind: 'incentive',
  amount,
  label,
  note: null,
});

test('months: keys and day counts', () => {
  assert.equal(isMonthKey('2026-11'), true);
  assert.equal(isMonthKey('2026-13'), false);
  assert.equal(isMonthKey('2026-11-01'), false);
  assert.equal(daysInMonth('2026-11'), 30);
  assert.equal(daysInMonth('2027-02'), 28);
  assert.equal(daysInMonth('2028-02'), 29);
});

test('no adjustments: the same figures SalaryService builds today', () => {
  const s = structure(600000);
  const slip = computeSlip(employee({ attendanceLopDays: 2, arrears: 500, loanEmi: 1000 }), []);
  const factor = 28 / 30;
  const basic = Math.round(s.basicM * factor);
  const hra = Math.round(s.hraM * factor);
  const special = Math.round(s.specialM * factor);
  const pf = Math.round(Math.min(basic, 25000) * 0.12);
  const tds = computeTax(s.grossA).monthly;
  const gross = basic + hra + special + 500;

  assert.equal(slip.lopDays, 2);
  assert.equal(slip.payableDays, 28);
  assert.equal(slip.lopOverridden, false);
  assert.equal(slip.figures.basic, basic);
  assert.equal(slip.figures.gross, gross);
  assert.equal(slip.figures.employeePf, pf);
  assert.equal(slip.figures.tds, tds);
  assert.equal(slip.figures.oneOffTds, 0);
  assert.equal(slip.figures.netPay, gross - (pf + 200 + tds + 1000));
  assert.equal(slip.figures.lopRate, Math.round((s.grossM / 30) * 100) / 100);
  assert.equal(slip.figures.lopAmount, Math.round(slip.figures.lopRate * 2));
});

test('HR components: PF is their figure, pro-rated', () => {
  const s = { ...structure(600000), eePfM: 1800 };
  const slip = computeSlip(employee({ structure: s, hasComponents: true, attendanceLopDays: 15 }), []);
  assert.equal(slip.figures.employeePf, 900);
});

test('incentive, bonus and other lines: added to gross, no PF on them', () => {
  const base = computeSlip(employee(), []);
  const slip = computeSlip(employee(), [
    incentive(10000),
    { kind: 'bonus', amount: 5000, label: 'Diwali bonus', note: null },
    { kind: 'other_earning', amount: 1500, label: 'Referral bonus', note: null },
    { kind: 'other_deduction', amount: 500, label: 'Asset damage', note: 'Laptop screen' },
  ]);
  const f = slip.figures;
  assert.equal(f.incentive, 10000);
  assert.equal(f.bonus, 5000);
  assert.deepEqual(f.otherEarnings, [{ label: 'Referral bonus', amount: 1500 }]);
  assert.deepEqual(f.otherDeductions, [{ label: 'Asset damage', amount: 500 }]);
  assert.equal(f.gross, base.figures.gross + 16500);
  assert.equal(f.employeePf, base.figures.employeePf);
  assert.equal(f.netPay, base.figures.netPay + 16500 - 500 - f.oneOffTds);
});

test('one-off TDS: the extra tax the payment causes for the year', () => {
  // ₹6L CTC stays under the rebate: a small incentive costs no tax.
  assert.equal(oneOffTdsFor(structure(600000).grossA, 10000), 0);
  // ₹18L: well above the rebate, so every rupee is taxed at the slab rate.
  const g = structure(1800000).grossA;
  assert.equal(oneOffTdsFor(g, 100000), computeTax(g + 100000).total - computeTax(g).total);
  assert.ok(oneOffTdsFor(g, 100000) > 0);
  assert.equal(oneOffTdsFor(g, 0), 0);
});

test('LOP override: replaces attendance; the latest one wins; clamped to the month', () => {
  const override = (lopDays: number): PayrollAdjustment => ({ kind: 'lop_override', lopDays, reason: 'Was on site' });
  assert.deepEqual(effectiveLopDays(3, [], 30), { lopDays: 3, overridden: false });
  assert.deepEqual(effectiveLopDays(3, [override(1), override(0)], 30), { lopDays: 0, overridden: true });
  assert.deepEqual(effectiveLopDays(3, [override(40)], 30), { lopDays: 30, overridden: true });

  const slip = computeSlip(employee({ attendanceLopDays: 3 }), [override(1)]);
  assert.equal(slip.lopDays, 1);
  assert.equal(slip.payableDays, 29);
  assert.equal(slip.lopOverridden, true);
});

test('contractor: retainer pro-rated, flat 1% TDS on everything, no PF, PT or gratuity', () => {
  const slip = computeSlip(
    employee({ isContractor: true, ctc: 360000, attendanceLopDays: 3, arrears: 1000, professionalTax: 200 }),
    [incentive(5000)],
  );
  const f = slip.figures;
  assert.equal(f.basic, Math.round(30000 * (27 / 30)));
  assert.equal(f.hra + f.special + f.employeePf + f.professionalTax + f.employerPf, 0);
  assert.equal(f.tds, Math.round((f.basic + 1000) * 0.01));
  assert.equal(f.oneOffTds, 50);
  assert.equal(f.gross, f.basic + 1000 + 5000);
  assert.equal(f.netPay, f.gross - f.tds - 50);
});

test('deductions above earnings: net 0 and a shortfall that blocks payment', () => {
  const slip = computeSlip(employee({ attendanceLopDays: 30 }), [
    { kind: 'other_deduction', amount: 5000, label: 'Notice-period recovery', note: null },
  ]);
  assert.equal(slip.figures.netPay, 0);
  assert.ok(slip.figures.shortfall > 0);
  assert.match(payBlocker('draft', slip.figures, false) ?? '', /more than earnings/);
});

test('pay blockers: status, placeholder, zero', () => {
  const ok = computeSlip(employee(), []).figures;
  assert.equal(payBlocker('draft', ok, false), null);
  assert.equal(payBlocker('failed', ok, false), null);
  assert.match(payBlocker('paid', ok, false) ?? '', /paid/);
  assert.match(payBlocker('processing', ok, false) ?? '', /processing/);
  assert.match(payBlocker('on_hold', ok, false) ?? '', /on hold/);
  assert.match(payBlocker('draft', ok, true) ?? '', /placeholder/);
});

test('closing the month: only when everyone is paid or on hold', () => {
  assert.equal(canCloseMonth(['paid', 'on_hold', 'paid']), true);
  assert.equal(canCloseMonth(['paid', 'failed']), false);
  assert.equal(canCloseMonth(['paid', 'processing']), false);
  assert.equal(canCloseMonth([]), true);
});

test('adjustment checks', () => {
  assert.equal(adjustmentProblem(incentive(10000), 30), null);
  assert.match(adjustmentProblem(incentive(0), 30) ?? '', /above 0/);
  assert.match(adjustmentProblem(incentive(10.5), 30) ?? '', /whole number/);
  assert.match(adjustmentProblem(incentive(100, '  '), 30) ?? '', /label/);
  assert.equal(adjustmentProblem({ kind: 'lop_override', lopDays: 1.5, reason: 'x' }, 30), null);
  assert.match(adjustmentProblem({ kind: 'lop_override', lopDays: 1.3, reason: 'x' }, 30) ?? '', /half/);
  assert.match(adjustmentProblem({ kind: 'lop_override', lopDays: 31, reason: 'x' }, 30) ?? '', /between/);
  assert.match(adjustmentProblem({ kind: 'lop_override', lopDays: 1, reason: ' ' }, 30) ?? '', /reason/);
});

test('stale check: any changed amount counts', () => {
  const a = computeSlip(employee(), []).figures;
  const b = computeSlip(employee(), []).figures;
  const c = computeSlip(employee({ attendanceLopDays: 1 }), []).figures;
  assert.equal(isSlipStale(a, b), false);
  assert.equal(isSlipStale(a, c), true);
});

test('slip JSON: round trip, and a missing amount is an error, not 0', () => {
  const f = computeSlip(employee(), [incentive(10000), { kind: 'other_deduction', amount: 1, label: 'x', note: null }])
    .figures;
  assert.deepEqual(slipFiguresFromJson(slipFiguresToJson(f)), f);
  const broken = JSON.parse(slipFiguresToJson(f));
  delete broken.netPay;
  assert.throws(() => slipFiguresFromJson(JSON.stringify(broken)), /netPay/);
});

test('encryption: slips, adjustments and totals round trip and are bound to their row', () => {
  const f = computeSlip(employee(), [incentive(10000)]).figures;
  const sealed = sealSlip(42, '2026-11', f, cipher);
  assert.ok(sealed.startsWith('v1:'));
  assert.ok(!sealed.includes(String(f.netPay)));
  assert.deepEqual(openSlip(42, '2026-11', sealed, cipher), f);
  assert.throws(() => openSlip(43, '2026-11', sealed, cipher));
  assert.throws(() => openSlip(42, '2026-12', sealed, cipher));

  const adj = incentive(10000);
  const sealedAdj = sealAdjustment(42, '2026-11', adj, cipher);
  assert.deepEqual(openAdjustment(42, '2026-11', 'incentive', sealedAdj, cipher), adj);
  assert.throws(() => openAdjustment(43, '2026-11', 'incentive', sealedAdj, cipher));

  const lop: PayrollAdjustment = { kind: 'lop_override', lopDays: 2, reason: 'Medical' };
  assert.deepEqual(openAdjustment(42, '2026-11', 'lop_override', sealAdjustment(42, '2026-11', lop, cipher), cipher), lop);

  const totals = totalsOf([f, f]);
  assert.equal(totals.net, f.netPay * 2);
  assert.equal(totals.incentives, 20000);
  assert.deepEqual(openTotals('2026-11', sealTotals('2026-11', totals, cipher), cipher), totals);
  assert.throws(() => openTotals('2026-12', sealTotals('2026-11', totals, cipher), cipher));
});

test('edit pay form: reads amounts and the override, LOP override last', () => {
  const { adjustments, problems } = parseAdjustmentBody(
    {
      lopOverride: { lopDays: 1.5, reason: ' Client visit ' },
      items: [
        { kind: 'incentive', amount: 10000, label: ' Nov target ', note: '' },
        { kind: 'other_deduction', amount: 500, label: 'Asset damage', note: 'Laptop' },
      ],
    },
    30,
  );
  assert.deepEqual(problems, []);
  assert.deepEqual(adjustments, [
    { kind: 'incentive', amount: 10000, label: 'Nov target', note: null },
    { kind: 'other_deduction', amount: 500, label: 'Asset damage', note: 'Laptop' },
    { kind: 'lop_override', lopDays: 1.5, reason: 'Client visit' },
  ]);
  assert.deepEqual(parseAdjustmentBody({ lopOverride: null }, 30), { adjustments: [], problems: [] });
});

test('edit pay form: every problem is named; strings are not taken as amounts', () => {
  const { problems } = parseAdjustmentBody(
    {
      lopOverride: { lopDays: 40, reason: 'x' },
      items: [
        { kind: 'incentive', amount: '10000', label: 'Typed as text' },
        { kind: 'lop_override', amount: 1, label: 'x' },
        { kind: 'bonus', amount: 100, label: '' },
      ],
    },
    30,
  );
  assert.equal(problems.length, 4);
  assert.match(problems[0], /^Line 1: Amount/);
  assert.match(problems[1], /^Line 2: unknown kind/);
  assert.match(problems[2], /^Line 3: .*label/);
  assert.match(problems[3], /^LOP days: .*between 0 and 30/);
  assert.deepEqual(parseAdjustmentBody({ items: 'nope' }, 30).problems, ['items must be a list.']);
  const many = Array.from({ length: 31 }, () => ({ kind: 'bonus', amount: 1, label: 'x' }));
  assert.match(parseAdjustmentBody({ items: many }, 30).problems[0], /At most 30/);
});

test('audit summary: kinds and the override flag, never amounts or labels', () => {
  const summary = adjustmentAuditSummary([
    { kind: 'incentive', amount: 10000, label: 'Secret label', note: 'private' },
    { kind: 'lop_override', lopDays: 2, reason: 'Medical' },
  ]);
  assert.deepEqual(summary, { kinds: ['incentive'], lopOverridden: true });
  assert.ok(!JSON.stringify(summary).match(/10000|Secret|private|Medical/));
});

test('parseHoldReason: trims, squeezes spaces, and needs 3–500 characters', () => {
  assert.deepEqual(parseHoldReason({ reason: '  Bank   proof pending ' }), { reason: 'Bank proof pending' });
  assert.ok('problem' in parseHoldReason(undefined));
  assert.ok('problem' in parseHoldReason({ reason: 'no' }));
  assert.ok('problem' in parseHoldReason({ reason: 7 }));
  assert.ok('problem' in parseHoldReason({ reason: 'x'.repeat(501) }));
  assert.deepEqual(parseHoldReason({ reason: 'x'.repeat(500) }), { reason: 'x'.repeat(500) });
});

test('isResigned: only once the last day is behind us', () => {
  assert.equal(isResigned(null, '2026-12-28'), false);
  assert.equal(isResigned('2026-12-27', '2026-12-28'), true);
  assert.equal(isResigned('2026-12-28', '2026-12-28'), false, 'last day today is still active');
  assert.equal(isResigned('2027-01-15', '2026-12-28'), false, 'serving notice');
});

test('istToday: the date in India, not UTC', () => {
  // 20:00 UTC on 27 Dec is 01:30 on 28 Dec in India.
  assert.equal(istToday(new Date('2026-12-27T20:00:00Z')), '2026-12-28');
});
