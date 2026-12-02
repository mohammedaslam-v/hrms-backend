import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ReportsService } from './reports.service';
import type { AttendanceRecord, WorkSchedule } from '../attendance/attendance.model';

/**
 * The attendance summary, one person over one week (Mon 5 – Sun 11 Oct 2026):
 *
 *   Mon  on time
 *   Tue  late check-in 40 min, charged as an unpaid half day   → Half day, 0.5 LOP
 *   Wed  earned leave, full day                                 → Leave, 1 EL
 *   Thu  unpaid leave, full day                                 → Leave, 1 full LOP
 *   Fri  no punch at all                                        → No login, 1 full LOP
 *   Sat  earned leave, half day, punched the other half         → Half day, 0.5 EL
 *   Sun  weekly off
 */
function createService() {
  const employees = [
    {
      id: 1,
      employee_code: 'BAM-001',
      full_name: 'Asha Rao',
      department: 'Sales',
      weekly_off: 'Sun',
      opening_leave: 0,
      date_of_joining: '2026-04-01',
      date_of_leaving: null,
    },
  ];

  const punch = (p: Partial<AttendanceRecord>): AttendanceRecord =>
    ({
      id: 1,
      employeeId: 1,
      date: '2026-10-05',
      status: 'On time',
      loginAt: '10:00:00',
      logoutAt: '19:00:00',
      activeHours: 9,
      lateByMinutes: 0,
      leaveType: null,
      holidayName: null,
      source: 'app',
      editedBy: null,
      editNote: null,
      ...p,
    }) as AttendanceRecord;

  const punches = [
    punch({ date: '2026-10-05' }),
    punch({ date: '2026-10-06', status: 'Half day', loginAt: '10:40:00', lateByMinutes: 40, leaveType: 'Unpaid' }),
    punch({ date: '2026-10-10', status: 'Half day', loginAt: '14:00:00', activeHours: 5, leaveType: 'Earned' }),
  ];

  const leave = (fromDate: string, leaveType: string, isHalfDay = false) => ({
    employeeId: 1,
    fromDate,
    toDate: fromDate,
    leaveType,
    isHalfDay,
  });

  const schedules = new Map<number, WorkSchedule>([
    [
      1,
      {
        shiftStart: '10:00',
        shiftEnd: '19:00',
        weeklyOff: ['Sun'],
        dateOfLeaving: null,
        portalRole: null,
        workMode: 'Office',
        homeLat: null,
        homeLng: null,
        homeEnabled: false,
        secondLat: null,
        secondLng: null,
      } as WorkSchedule,
    ],
  ]);

  const attendanceRepository = {
    findSchedulesFor: async () => schedules,
    findRangeFor: async () => punches,
    findActivitySlotsFor: async () => new Map(),
    findHolidaysBetween: async () => new Map(),
    findApprovedLeavesBetween: async () => [
      leave('2026-10-07', 'Earned'),
      leave('2026-10-08', 'Unpaid'),
      leave('2026-10-10', 'Earned', true),
    ],
  } as never;

  const authService = {
    getCurrentEmployee: async (id: number) => ({ id, tiers: ['admin'] }),
  } as never;

  return new ReportsService(
    { findActiveEmployees: async () => employees, findIdentities: async () => [] } as never,
    {} as never,
    authService,
    attendanceRepository,
  );
}

test('attendance summary: working days exclude only weekly offs and holidays; EL and LOP are split', async () => {
  const report = await createService().generateReport(
    { type: 'attsummary', period: 'range', from: '2026-10-05', to: '2026-10-11' },
    1,
  );

  assert.equal(report.rows.length, 1);
  const row = report.rows[0];

  // Seven calendar days, one Sunday off: six working days, leave days included.
  assert.equal(row.workingDays, 6);
  assert.equal(row.weeklyOff, 1);
  assert.equal(row.holiday, 0);

  assert.equal(row.onTime, 1);
  assert.equal(row.late, 0);
  assert.equal(row.halfDay, 2);
  assert.equal(row.noLogin, 1);

  // Paid leave only: Wednesday's full day and Saturday's half.
  assert.equal(row.leave, 1.5);
  // The late Tuesday is the half-day deduction; Thursday and Friday are full days.
  assert.equal(row.halfDayLop, 1);
  assert.equal(row.fullDayLop, 2);

  const labels = report.columns.map((c) => c.label);
  assert.ok(labels.includes('Earned leave'));
  assert.ok(labels.includes('Half-day LOP'));
  assert.ok(labels.includes('Full-day LOP'));
  assert.ok(!labels.includes('Leave'));
});
