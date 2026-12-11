import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountLast4, maskAccount } from '../../shared/bank-mask';
import {
  bankHoldBlocker,
  canApproveChange,
  cleanBankInput,
  isChangeInCycle,
  movesMoney,
} from './bank-account.domain';
import type { BankChangeRecord } from './bank-account.model';

const change = (over: Partial<BankChangeRecord> = {}): BankChangeRecord => ({
  id: 1,
  employeeId: 10,
  changedBy: 1,
  changedByName: 'Admin One',
  changedAt: '2026-12-10 10:00:00',
  oldBankName: 'Old Bank',
  newBankName: 'New Bank',
  oldLast4: '1111',
  newLast4: '2222',
  oldIfsc: 'ABCD0000001',
  newIfsc: 'WXYZ0000002',
  approvedBy: null,
  approvedByName: null,
  approvedAt: null,
  holdUntil: '2026-12-12 10:00:00',
  onHold: true,
  ...over,
});

test('masking shows only the last four digits', () => {
  assert.equal(maskAccount('9876 5432 1012'), 'XXXX 1012');
  assert.equal(accountLast4('123456789'), '6789');
  assert.equal(maskAccount(null), null);
  assert.equal(maskAccount('   '), null);
});

test('bank input is normalised and checked', () => {
  assert.deepEqual(cleanBankInput({ bankName: '  Some   Bank ', accountNo: '1234 5678 90', ifscCode: 'abcd0123456' }), {
    bankName: 'Some Bank',
    accountNo: '1234567890',
    ifscCode: 'ABCD0123456',
  });
  assert.ok('error' in cleanBankInput({ bankName: 'B', accountNo: '1234567890', ifscCode: 'ABCD0123456' }));
  assert.ok('error' in cleanBankInput({ bankName: 'Bank', accountNo: '12AB567890', ifscCode: 'ABCD0123456' }));
  assert.ok('error' in cleanBankInput({ bankName: 'Bank', accountNo: '12345', ifscCode: 'ABCD0123456' }));
  assert.ok('error' in cleanBankInput({ bankName: 'Bank', accountNo: '1234567890', ifscCode: 'ABCD1123456' }));
  assert.ok('error' in cleanBankInput({}));
});

test('only the account number or IFSC moves money, not the bank name', () => {
  const current = { accountNo: '1234567890', ifscCode: 'abcd0123456' };
  assert.equal(movesMoney(current, { accountNo: '1234567890', ifscCode: 'ABCD0123456' }), false);
  assert.equal(movesMoney(current, { accountNo: '1234567891', ifscCode: 'ABCD0123456' }), true);
  assert.equal(movesMoney(current, { accountNo: '1234567890', ifscCode: 'ABCD0123457' }), true);
  assert.equal(movesMoney({ accountNo: null, ifscCode: null }, { accountNo: '1234567890', ifscCode: 'ABCD0123456' }), true);
});

test('a second admin may approve while on hold; the maker may not', () => {
  assert.equal(canApproveChange(change(), 2), true);
  assert.equal(canApproveChange(change(), 1), false);
  assert.equal(canApproveChange(change({ onHold: false }), 2), false);
  assert.equal(canApproveChange(change({ approvedAt: '2026-12-10 11:00:00', approvedBy: 2 }), 3), false);
});

test('hold blocks payment until the wait ends or it is approved', () => {
  assert.match(bankHoldBlocker(change()) ?? '', /payable|paid after 2026-12-12 10:00/);
  assert.equal(bankHoldBlocker(change({ onHold: false })), null);
  assert.equal(bankHoldBlocker(null), null);
  assert.equal(bankHoldBlocker(undefined), null);
});

test('"changed this cycle" covers a change still on hold or made in the pay month', () => {
  assert.equal(isChangeInCycle(change({ onHold: false, changedAt: '2026-11-20 09:00:00' }), '2026-11'), true);
  assert.equal(isChangeInCycle(change({ onHold: false, changedAt: '2026-12-02 09:00:00' }), '2026-11'), true);
  assert.equal(isChangeInCycle(change({ onHold: false, changedAt: '2026-10-31 23:00:00' }), '2026-11'), false);
  assert.equal(isChangeInCycle(change({ onHold: true, changedAt: '2026-10-31 23:00:00' }), '2026-11'), true);
});
