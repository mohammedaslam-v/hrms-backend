import assert from 'node:assert/strict';
import { test } from 'node:test';
import { structure } from '../salary/salary.domain';
import { cleanSalaryInput, isRealDate } from './salary-setup.domain';

const TODAY = '2026-12-16';
const base = { employeeId: 7, effectiveFrom: '2027-01-01', ctc: 900000 };

/** The formula's own monthly split — always consistent with its CTC. */
const formulaParts = (ctc: number) => {
  const s = structure(ctc);
  return {
    basicM: s.basicM,
    hraM: s.hraM,
    specialM: s.specialM,
    employerPfM: s.erPfM,
    gratuityM: s.gratM,
    employeePfM: s.eePfM,
    professionalTaxM: null,
  };
};

test('a CTC alone is accepted and means "use the formula"', () => {
  const r = cleanSalaryInput(base, TODAY);
  assert.ok(r.ok);
  assert.equal(r.value.components, null);
  assert.equal(r.value.variablePay, 0);
  assert.equal(r.value.revisionNote, null);
});

test('components that add up to the CTC are kept', () => {
  const r = cleanSalaryInput({ ...base, components: formulaParts(900000) }, TODAY);
  assert.ok(r.ok);
  assert.equal(r.value.components?.basicM, structure(900000).basicM);
});

test('components that do not add up to the CTC are refused', () => {
  const parts = { ...formulaParts(900000), specialM: formulaParts(900000).specialM + 5000 };
  const r = cleanSalaryInput({ ...base, components: parts }, TODAY);
  assert.equal(r.ok, false);
});

test('negative or fractional components are refused', () => {
  assert.equal(cleanSalaryInput({ ...base, components: { ...formulaParts(900000), hraM: -1 } }, TODAY).ok, false);
  assert.equal(cleanSalaryInput({ ...base, components: { ...formulaParts(900000), hraM: 10.5 } }, TODAY).ok, false);
});

test('CTC must be a positive whole amount and not absurd', () => {
  assert.equal(cleanSalaryInput({ ...base, ctc: 0 }, TODAY).ok, false);
  assert.equal(cleanSalaryInput({ ...base, ctc: 1000.5 }, TODAY).ok, false);
  assert.equal(cleanSalaryInput({ ...base, ctc: 1_000_000_000 }, TODAY).ok, false);
});

test('effective date must be real and at most a year ahead', () => {
  assert.equal(cleanSalaryInput({ ...base, effectiveFrom: '2027-02-30' }, TODAY).ok, false);
  assert.equal(cleanSalaryInput({ ...base, effectiveFrom: '2028-06-01' }, TODAY).ok, false);
  assert.ok(cleanSalaryInput({ ...base, effectiveFrom: '2026-12-01' }, TODAY).ok);
});

test('variable pay and bonus cannot be negative; long notes refused', () => {
  assert.equal(cleanSalaryInput({ ...base, variablePay: -1 }, TODAY).ok, false);
  assert.equal(cleanSalaryInput({ ...base, bonus: -1 }, TODAY).ok, false);
  assert.equal(cleanSalaryInput({ ...base, revisionNote: 'x'.repeat(256) }, TODAY).ok, false);
});

test('isRealDate', () => {
  assert.ok(isRealDate('2026-02-28'));
  assert.equal(isRealDate('2026-02-29'), false);
  assert.equal(isRealDate('01-01-2027'), false);
});
