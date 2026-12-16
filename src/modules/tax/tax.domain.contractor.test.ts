import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeSlip } from '../payroll/payroll.domain';
import { COMPANY_CONFIG } from '../salary/salary.domain';
import { computeContractorTdsComputation, computeTdsSchedule, CONTRACTOR_TDS_NOTE } from './tax.domain';

test('contractor TDS rate is 1%', () => {
  assert.equal(COMPANY_CONFIG.contractorTdsRate, 0.01);
});

test('contractor tax: flat 1% on fee + variable + bonus, no slabs or deductions', () => {
  const { computation: c, slabRows } = computeContractorTdsComputation(1_200_000, 50_000, 30_000);
  assert.equal(c.grossSalary, 1_280_000);
  assert.equal(c.stdDeduction, 0);
  assert.equal(c.rebate87A, 0);
  assert.equal(c.cessAmount, 0);
  assert.equal(c.totalTax, 12_800);
  assert.equal(c.monthlyTds, 1_000);
  assert.equal(c.contractorTdsRate, 0.01);
  assert.deepEqual(slabRows, []);
});

test('contractor monthly TDS on the tax page equals the full-month payslip TDS', () => {
  const annualFee = 437_500;
  const { computation } = computeContractorTdsComputation(annualFee);
  const slip = computeSlip(
    {
      month: '2026-11',
      isContractor: true,
      ctc: annualFee,
      attendanceLopDays: 0,
      arrears: 0,
      professionalTax: 0,
      loanEmi: 0,
      annualTaxableGross: annualFee,
      hasComponents: false,
      structure: { basicM: 0, hraM: 0, specialM: 0, grossM: 0, eePfM: 0, erPfM: 0, epsM: 0, erEpfM: 0, gratM: 0, pfWage: 0 },
    } as unknown as Parameters<typeof computeSlip>[0],
    [],
  );
  assert.equal(slip.figures.tds, computation.monthlyTds);
  assert.equal(slip.figures.employeePf + slip.figures.professionalTax, 0);
});

test('a contractor schedule carries the flat-TDS note', () => {
  const s = computeTdsSchedule(12_000, 1_000, '2026-12', 0, CONTRACTOR_TDS_NOTE);
  assert.equal(s.explanationNote, CONTRACTOR_TDS_NOTE);
});
