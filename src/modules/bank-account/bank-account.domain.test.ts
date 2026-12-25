import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountLast4, maskAccount } from '../../shared/bank-mask';
import {
  approvalsNeededFor,
  approveBlocker,
  employeeLockMessage,
  istDayOfMonth,
  isFinalApproval,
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

test('employees are locked out on days 1 to 6, by India time', () => {
  assert.equal(istDayOfMonth(new Date('2026-12-31T19:00:00Z')), 1, '1 Jan 00:30 IST');
  assert.ok(employeeLockMessage(new Date('2027-01-01T05:00:00Z')));
  assert.ok(employeeLockMessage(new Date('2027-01-06T18:00:00Z')), '6 Jan 23:30 IST');
  assert.equal(employeeLockMessage(new Date('2027-01-06T18:31:00Z')), null, '7 Jan 00:01 IST');
  assert.equal(employeeLockMessage(new Date('2027-01-31T10:00:00Z')), null);
});

test('approval rules: nobody approves their own account or entry, and the second approver differs', () => {
  assert.equal(approvalsNeededFor('employee'), 1);
  assert.equal(approvalsNeededFor('admin'), 2);
  const base = { employeeId: 10, requestedBy: 1, status: 'pending' as const, approvalsNeeded: 2, firstApprovedBy: null };
  assert.ok(approveBlocker(base, 1), 'maker');
  assert.ok(approveBlocker(base, 10), 'own account');
  assert.equal(approveBlocker(base, 2), null);
  assert.equal(isFinalApproval(base), false);
  const once = { ...base, firstApprovedBy: 2 };
  assert.ok(approveBlocker(once, 2), 'same admin twice');
  assert.equal(approveBlocker(once, 3), null);
  assert.equal(isFinalApproval(once), true);
  assert.ok(approveBlocker({ ...base, status: 'approved' }, 3));
  assert.equal(isFinalApproval({ ...base, approvalsNeeded: 1 }), true);
});
