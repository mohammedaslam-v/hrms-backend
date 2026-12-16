import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SALARY_RULES,
  arrearsOwed,
  grossFromCtc,
  payStructure,
  previousMonth,
  ptOf,
  structure,
  structureFromComponents,
} from './salary.domain';

/*
 * The salary rules HR pays by: Basic 40% of CTC, HRA 40% of Basic, Employer PF
 * 12% of Basic (wage capped at ₹25,000) inside the CTC, Other allowance the
 * balance, no gratuity in the CTC.
 */

test('the parts add back to the CTC exactly, monthly and annually', () => {
  for (const ctc of [180000, 300000, 600000, 745200, 999999, 1500000, 4200000]) {
    const s = structure(ctc);
    assert.equal(s.grossA + s.erPfA + s.gratA, ctc, `annual ${ctc}`);
    assert.equal(s.grossM + s.erPfM + s.gratM, Math.round(ctc / 12), `monthly ${ctc}`);
    assert.equal(s.basicM + s.hraM + s.specialM, s.grossM, `gross split ${ctc}`);
  }
});

test("matches HR's own Nov 2026 payslip to the rupee (CTC ₹7,45,200)", () => {
  const s = structure(745200);
  assert.equal(s.basicM, 24840);
  assert.equal(s.hraM, 9936);
  assert.equal(s.erPfM, 2981);
  assert.equal(s.specialM, 24343);
  assert.equal(s.eePfM, 2981);
  assert.equal(s.grossM, 59119);
  assert.equal(s.grossM + s.erPfM, 62100);
  // Net on HR's slip: 62,100 − 2,981 (employee PF) − 200 (PT) − 2,981 (employer PF) = 55,938.
  assert.equal(s.grossM - s.eePfM - 200, 55938);
});

test('₹3,00,000: Basic 40% of CTC, HRA 40% of Basic, no gratuity', () => {
  const s = structure(300000);
  assert.equal(s.basicM, 10000);
  assert.equal(s.hraM, 4000);
  assert.equal(s.erPfM, 1200);
  assert.equal(s.specialM, 9800);
  assert.equal(s.grossM, 23800);
  assert.equal(s.gratM, 0);
});

test('₹15,00,000: Basic over the ₹25,000 cap, so PF stops at ₹3,000', () => {
  const s = structure(1500000);
  assert.equal(s.basicM, 50000);
  assert.equal(s.hraM, 20000);
  assert.equal(s.pfWage, 25000);
  assert.equal(s.erPfM, 3000);
  assert.equal(s.specialM, 125000 - 50000 - 20000 - 3000);
  assert.equal(s.grossM + s.erPfM, 125000);
});

test('PF never exceeds 12% of the ₹25,000 wage ceiling', () => {
  for (const ctc of [1500000, 4200000]) {
    const s = structure(ctc);
    assert.equal(s.erPfM, 3000, `employer ${ctc}`);
    assert.equal(s.eePfM, 3000, `employee ${ctc}`);
  }
});

test('the pension (EPS) slice stays on the statutory ₹15,000', () => {
  const s = structure(1500000);
  assert.equal(s.epsM, 1250);
  assert.equal(s.erEpfM, 3000 - 1250);
});

test('gratuity is not part of the CTC', () => {
  assert.equal(SALARY_RULES.gratuityPctOfBasic, 0);
  assert.equal(structure(1500000).gratM, 0);
});

test('grossFromCtc is the CTC less employer PF', () => {
  assert.equal(grossFromCtc(62100, 25000), 62100 - 2981);
  assert.equal(grossFromCtc(125000, 25000), 125000 - 3000);
});

test('a zero or missing CTC gives an all-zero structure', () => {
  const s = structure(0);
  assert.equal(s.grossM, 0);
  assert.equal(s.erPfM, 0);
  assert.equal(s.basicA, 0);
});

// ── Saved components (HR overrode the formula at onboarding) ──────────────────

const edited = {
  basicM: 30000, hraM: 15000, specialM: 26618,
  employerPfM: 1800, gratuityM: 1443, employeePfM: 1800, professionalTaxM: null,
};

test('saved components are used as-is, and annual is twelve months', () => {
  const s = structureFromComponents(900000, edited);
  assert.equal(s.basicM, 30000);
  assert.equal(s.hraM, 15000);
  assert.equal(s.grossM, 71618);
  assert.equal(s.basicA, 360000);
  assert.equal(s.erPfM, 1800);
});

test('payStructure falls back to the formula when nothing is saved', () => {
  assert.deepEqual(payStructure(900000, null), payStructure(900000, undefined));
  assert.equal(payStructure(900000, null).hraM, Math.round(payStructure(900000, null).basicM * 0.4));
});

test('payStructure prefers saved components over the formula', () => {
  assert.equal(payStructure(900000, edited).basicM, 30000);
});

test('professional tax: HR figure when set, state slab otherwise', () => {
  assert.equal(ptOf({ ...edited, professionalTaxM: 150 }, 'Karnataka', 71618), 150);
  assert.equal(ptOf(edited, 'Karnataka', 71618), 200);
  assert.equal(ptOf(null, 'Karnataka', 20000), 0);
});

// ------------------------------------------------------------------ arrears

const oct = { month: '2026-10', lopDays: 2, lopRate: 1000, arrearsAmount: 0 };

test('arrears: a LOP day corrected after October was paid comes back in November', () => {
  assert.equal(arrearsOwed([oct], new Map([['2026-10', 1]])), 1000);
});

test('arrears: a day turned into LOP after October was paid is recovered', () => {
  assert.equal(arrearsOwed([oct], new Map([['2026-10', 3]])), -1000);
});

test('arrears: nothing changed, nothing owed', () => {
  assert.equal(arrearsOwed([oct], new Map([['2026-10', 2]])), 0);
});

test('arrears: once November paid it back, December owes nothing more', () => {
  const nov = { month: '2026-11', lopDays: 0, lopRate: 1000, arrearsAmount: 1000 };
  assert.equal(arrearsOwed([oct, nov], new Map([['2026-10', 1], ['2026-11', 0]])), 0);
});

test('arrears: corrected back after being paid back is recovered, not paid twice', () => {
  const nov = { month: '2026-11', lopDays: 0, lopRate: 1000, arrearsAmount: 1000 };
  // October's day was put back to LOP after November returned it.
  assert.equal(arrearsOwed([oct, nov], new Map([['2026-10', 2], ['2026-11', 0]])), -1000);
});

test('arrears: half a day at the month it was paid in', () => {
  assert.equal(arrearsOwed([oct], new Map([['2026-10', 1.5]])), 500);
});

test('previousMonth crosses the year', () => {
  assert.equal(previousMonth('2027-01'), '2026-12');
  assert.equal(previousMonth('2026-11'), '2026-10');
});
