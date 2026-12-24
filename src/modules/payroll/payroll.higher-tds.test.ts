import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeTax, higherTdsReason, isValidPan, structure } from '../salary/salary.domain';
import { type SlipInputs, computeSlip, slipFiguresFromJson, slipFiguresToJson } from './payroll.domain';

function inputs(overrides: Partial<SlipInputs> = {}): SlipInputs {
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

test('PAN rule: a missing or malformed PAN counts as inoperative; an unchecked one does not', () => {
  assert.equal(isValidPan('abcde1234f'), true);
  assert.equal(higherTdsReason(null, null), 'missing');
  assert.equal(higherTdsReason('PENDING', 'operative'), 'missing');
  assert.equal(higherTdsReason('ABCDE1234F', 'inoperative'), 'inoperative');
  assert.equal(higherTdsReason('ABCDE1234F', 'operative'), null);
  assert.equal(higherTdsReason('ABCDE1234F', null), null);
});

test('contractor: 20% instead of 1% on retainer and one-offs when the PAN is inoperative', () => {
  const normal = computeSlip(inputs({ isContractor: true, ctc: 420000 }), []);
  const higher = computeSlip(inputs({ isContractor: true, ctc: 420000, higherTds: 'inoperative' }), [
    { kind: 'incentive', amount: 1000, label: 'Incentive', note: null },
  ]);
  assert.equal(normal.figures.tds, 350);
  assert.equal(higher.figures.tds, 7000);
  assert.equal(higher.figures.oneOffTds, 200);
  assert.equal(higher.figures.higherTds, 'inoperative');
});

test('employee: the higher of normal TDS and 20% of the month’s salary', () => {
  const low = computeSlip(inputs({ higherTds: 'missing' }), []);
  const f = low.figures;
  assert.equal(f.tds, Math.round((f.basic + f.hra + f.special) * 0.2)); // normal TDS is 0 under the rebate
  assert.equal(computeTax(inputs().annualTaxableGross).monthly, 0);

  // A high earner whose normal TDS is already above 20% keeps the normal figure.
  const rich = structure(12_000_000);
  const high = computeSlip(inputs({ ctc: 12_000_000, structure: rich, annualTaxableGross: rich.grossA, higherTds: 'inoperative' }), []);
  const normalHigh = computeSlip(inputs({ ctc: 12_000_000, structure: rich, annualTaxableGross: rich.grossA }), []);
  assert.equal(high.figures.tds, Math.max(normalHigh.figures.tds, Math.round((high.figures.basic + high.figures.hra + high.figures.special) * 0.2)));
});

test('the reason survives saving, and a slip without it reads back unchanged', () => {
  const higher = computeSlip(inputs({ higherTds: 'missing' }), []).figures;
  assert.equal(slipFiguresFromJson(slipFiguresToJson(higher)).higherTds, 'missing');
  const plain = computeSlip(inputs(), []).figures;
  assert.equal(slipFiguresToJson(slipFiguresFromJson(slipFiguresToJson(plain))), slipFiguresToJson(plain));
});
