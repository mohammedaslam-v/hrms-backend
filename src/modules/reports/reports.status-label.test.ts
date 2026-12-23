import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attendanceStatusLabel, type AttendanceDay } from './reports.attendance';

const day = (status: string, leaveType: string | null): AttendanceDay =>
  ({ status, leaveType }) as unknown as AttendanceDay;

test('unpaid leave is named as LOP in the day-by-day status', () => {
  assert.equal(attendanceStatusLabel(day('Leave', 'Unpaid')), 'LOP full day');
  assert.equal(attendanceStatusLabel(day('Half day', 'Unpaid')), 'LOP half day');
});

test('paid leave keeps its plain status', () => {
  assert.equal(attendanceStatusLabel(day('Leave', 'Earned')), 'Leave');
  assert.equal(attendanceStatusLabel(day('Half day', 'Earned')), 'Half day');
});

test('other days are untouched, including No login and a stale unpaid label', () => {
  assert.equal(attendanceStatusLabel(day('No login', null)), 'No login');
  assert.equal(attendanceStatusLabel(day('On time', 'Unpaid')), 'On time');
});
