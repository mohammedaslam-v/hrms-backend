import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMPLOYEE_CATEGORIES,
  parseEmployeeCategory,
  readEmployeeCategory,
} from './employee-category';

describe('employee-category', () => {
  it('exposes the three configured categories in order', () => {
    assert.deepEqual([...EMPLOYEE_CATEGORIES], ['Bambinos', 'Zing', 'Archways']);
  });

  it('normalizes valid category names case-insensitively', () => {
    assert.equal(parseEmployeeCategory('bambinos'), 'Bambinos');
    assert.equal(parseEmployeeCategory(' ZING '), 'Zing');
    assert.equal(parseEmployeeCategory('Archways'), 'Archways');
  });

  it('preserves undefined for omitted fields and clears null or blank strings', () => {
    assert.equal(parseEmployeeCategory(undefined), undefined);
    assert.equal(parseEmployeeCategory(null), null);
    assert.equal(parseEmployeeCategory(''), null);
    assert.equal(parseEmployeeCategory('   '), null);
  });

  it('rejects unknown categories and non-string inputs', () => {
    assert.throws(() => parseEmployeeCategory('Other'), /Bambinos, Zing, Archways/);
    assert.throws(() => parseEmployeeCategory(123), /Bambinos, Zing, Archways/);
  });

  it('reads stored categories safely without throwing on unexpected text', () => {
    assert.equal(readEmployeeCategory('zing'), 'Zing');
    assert.equal(readEmployeeCategory('  '), null);
    assert.equal(readEmployeeCategory(null), null);
    assert.equal(readEmployeeCategory('Custom'), 'Custom');
  });
});
