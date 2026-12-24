import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appraisalStartingIn, compensationForMonth } from './compensation.domain';
import type { CompensationRecord } from './compensation.model';

const rev = (effectiveFrom: string, ctc: number, over: Partial<CompensationRecord> = {}): CompensationRecord => ({
  id: ctc,
  employeeId: 7,
  effectiveFrom,
  ctc,
  variablePay: 0,
  bonus: 0,
  esopUnits: 0,
  esopVestedPct: 0,
  revisionNote: null,
  createdAt: effectiveFrom,
  ...over,
});

const history = [
  rev('2027-01-01', 660000, { revisionKind: 'appraisal', revisionNote: 'Annual appraisal' }),
  rev('2026-04-01', 600000),
];

test('December processed in January is still paid at December pay', () => {
  assert.equal(compensationForMonth(history, '2026-12', '2027-01-05')?.ctc, 600000);
  assert.equal(compensationForMonth(history, '2027-01', '2027-01-05')?.ctc, 660000);
  assert.equal(compensationForMonth(history, '2027-02', '2027-01-05')?.ctc, 660000);
});

test('a month before any pay on record uses the earliest pay that has started', () => {
  assert.equal(compensationForMonth(history, '2026-01', '2026-12-24')?.ctc, 600000);
});

test('a revision that has not started is never used for an earlier month', () => {
  const onlyFuture = [rev('2027-01-01', 660000)];
  assert.equal(compensationForMonth(onlyFuture, '2026-12', '2026-12-24'), null);
});

test('the appraisal shows on its first month only, compared with the pay before it', () => {
  assert.deepEqual(appraisalStartingIn(history, '2027-01'), {
    effectiveFrom: '2027-01-01',
    previousCtc: 600000,
    newCtc: 660000,
    increase: 60000,
    increasePct: 10,
    note: 'Annual appraisal',
  });
  assert.equal(appraisalStartingIn(history, '2027-02'), null);
  assert.equal(appraisalStartingIn(history, '2026-12'), null);
});

test('an ordinary salary update is not shown as an appraisal', () => {
  assert.equal(appraisalStartingIn([rev('2027-01-01', 700000), rev('2026-04-01', 600000)], '2027-01'), null);
});
