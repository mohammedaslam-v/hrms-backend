import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  activeHours,
  attendanceOf,
  isOffDay,
  punchOf,
  crossesMidnight,
  dayNameOf,
  eachDate,
  lastDays,
  isLate,
  isWeeklyOff,
  minutesLate,
  minutesOf,
  resolveDayStatus,
  isMarkedOff,
  isMarkedWorking,
  shiftDateOf,
  isPunchExpired,
  CHECKOUT_GRACE_MINUTES,
  weekBars,
  applyBalanceShortfall,
  BALANCE_SHORTFALL_NOTE,
  type DayAttendance,
  type DayFacts,
  type WeekBar,
} from './attendance.domain';

const GRACE = 15;

const facts = (over: Partial<DayFacts> = {}): DayFacts => ({
  date: '2026-09-02', // a Wednesday
  today: '2026-09-06',
  weeklyOff: ['Sun'],
  holidayName: null,
  leave: null,
  punch: null,
  shiftStart: '10:00',
  lateGraceMinutes: GRACE,
  ...over,
});

const day = (date: string, hours: number): DayAttendance => ({
  date,
  status: 'On time',
  loginAt: '10:00',
  logoutAt: '19:00',
  segments: [{ from: '10:00', to: '19:00' }],
  source: 'punch' as const,
  activeHours: hours,
  lateByMinutes: 0,
  leaveType: null,
});

describe('reading times and dates', () => {
  it('converts a time to minutes since midnight', () => {
    assert.equal(minutesOf('00:00'), 0);
    assert.equal(minutesOf('10:05'), 605);
    assert.equal(minutesOf('23:59'), 1439);
  });

  it('accepts the HH:MM:SS the driver returns for a TIME column', () => {
    assert.equal(minutesOf('10:05:00'), 605);
    // Seconds are dropped, not rounded — 10:05:59 is still 10:05.
    assert.equal(minutesOf('10:05:59'), 605);
  });

  it('refuses anything that is not a time', () => {
    for (const bad of ['24:00', '10:60', '1000', '', 'now']) {
      assert.throws(() => minutesOf(bad), /Not a time/);
    }
  });

  it('names the weekday of a date', () => {
    assert.equal(dayNameOf('2026-09-06'), 'Sun');
    assert.equal(dayNameOf('2026-09-02'), 'Wed');
  });

  it('recognises the employee’s own weekly off', () => {
    assert.equal(isWeeklyOff('2026-09-06', ['Sun']), true);
    assert.equal(isWeeklyOff('2026-09-05', ['Sun']), false);
    // Weekly offs are per employee, not per company.
    assert.equal(isWeeklyOff('2026-09-05', ['Sat', 'Sun']), true);
  });
});

describe('lateness', () => {
  it('counts minutes past the start of the shift', () => {
    assert.equal(minutesLate('10:20', '10:00'), 20);
  });

  it('treats arriving early as zero, never as credit', () => {
    assert.equal(minutesLate('09:30', '10:00'), 0);
    assert.equal(minutesLate('10:00', '10:00'), 0);
  });

  it('is late only PAST the grace window, not at it', () => {
    // 15 minutes exactly is on time. This boundary is the whole definition.
    assert.equal(isLate(15, GRACE), false);
    assert.equal(isLate(16, GRACE), true);
  });

  it('follows the configured grace window rather than a constant', () => {
    assert.equal(isLate(20, 30), false);
    assert.equal(isLate(20, 10), true);
  });
});

describe('active hours', () => {
  it('is the span between the two punches', () => {
    assert.equal(activeHours({ loginAt: '10:00', logoutAt: '19:00' }), 9);
    assert.equal(activeHours({ loginAt: '10:15', logoutAt: '18:45' }), 8.5);
  });

  it('rounds to two decimal places, matching the column', () => {
    // 10:00 to 18:50 is 530 minutes = 8.8333… hours
    assert.equal(activeHours({ loginAt: '10:00', logoutAt: '18:50' }), 8.83);
  });

  it('is zero while the person is still checked in', () => {
    assert.equal(activeHours({ loginAt: '10:00', logoutAt: null }), 0);
  });

  it('wraps past midnight rather than going negative', () => {
    // A check-out earlier than the check-in means the clock passed midnight.
    assert.equal(activeHours({ loginAt: '23:10', logoutAt: '07:05' }), 7.92);
    assert.equal(activeHours({ loginAt: '18:30', logoutAt: '02:45' }), 8.25);
    assert.equal(activeHours({ loginAt: '23:00', logoutAt: '07:00' }), 8);
  });

  it('is zero when the two punches are the same moment', () => {
    assert.equal(activeHours({ loginAt: '10:00', logoutAt: '10:00' }), 0);
  });

  it('refuses a wrapped span longer than a plausible stint', () => {
    // 10:00 to 09:00 wraps to 23 hours. Nobody worked 23 hours; the pair is a
    // data error, usually a hand correction, and inventing a figure is worse
    // than reporting none.
    assert.equal(activeHours({ loginAt: '10:00', logoutAt: '09:00' }), 0);
    // 18 hours exactly is the limit and still counts.
    assert.equal(activeHours({ loginAt: '20:00', logoutAt: '14:00' }), 18);
    assert.equal(activeHours({ loginAt: '20:00', logoutAt: '14:01' }), 0);
  });
});

describe('what a day was — precedence', () => {
  it('1. a declared holiday beats everything', () => {
    const status = resolveDayStatus(
      facts({
        holidayName: 'Company offsite',
        // even with all of these also true
        date: '2026-09-06',
        weeklyOff: ['Sun'],
        leave: { type: 'Earned', isHalfDay: false },
        punch: { loginAt: '10:00', logoutAt: '19:00' },
      }),
    );
    assert.equal(status, 'Holiday');
  });

  it('2. a weekly off beats leave and a punch', () => {
    const status = resolveDayStatus(
      facts({
        date: '2026-09-06', // Sunday
        leave: { type: 'Earned', isHalfDay: false },
        punch: { loginAt: '10:00', logoutAt: '19:00' },
      }),
    );
    assert.equal(status, 'Weekly off');
  });

  it('2b. a date an admin marked off is a weekly off on a working day', () => {
    const status = resolveDayStatus(facts({ date: '2026-09-01', markedOff: true }));
    assert.equal(status, 'Weekly off');
    // Only a manual row saying so marks a day off.
    assert.equal(isMarkedOff({ source: 'manual', status: 'Weekly off' }), true);
    assert.equal(isMarkedOff({ source: 'app', status: 'Weekly off' }), false);
    assert.equal(isMarkedOff({ source: 'manual', status: 'On time' }), false);
    assert.equal(isMarkedOff(null), false);
  });

  it('2c. an admin edit on a usual off day shows what the admin set', () => {
    const sunday = '2026-09-06';
    const worked = resolveDayStatus(
      facts({ date: sunday, markedWorking: true, punch: { loginAt: '10:00', logoutAt: '19:00' } }),
    );
    assert.equal(worked, 'On time');
    const onLeave = resolveDayStatus(
      facts({ date: sunday, markedWorking: true, leave: { type: 'Unpaid', isHalfDay: false } }),
    );
    assert.equal(onLeave, 'Leave');
    // Only a manual row that is not itself a weekly off overrides the schedule.
    assert.equal(isMarkedWorking({ source: 'manual', status: 'On time' }), true);
    assert.equal(isMarkedWorking({ source: 'manual', status: 'Weekly off' }), false);
    assert.equal(isMarkedWorking({ source: 'app', status: 'On time' }), false);
    assert.equal(isMarkedWorking(null), false);
  });

  it('3. approved leave beats absence — the rule that matters most', () => {
    // Get this order wrong and someone on approved leave is marked absent.
    const status = resolveDayStatus(
      facts({ date: '2026-09-01', leave: { type: 'Earned', isHalfDay: false } }),
    );
    assert.equal(status, 'Leave');
  });

  it('3b. a half-day leave reads as Half day', () => {
    const status = resolveDayStatus(
      facts({ leave: { type: 'Casual', isHalfDay: true } }),
    );
    assert.equal(status, 'Half day');
  });

  it('4. a punch inside the grace window is On time', () => {
    assert.equal(
      resolveDayStatus(facts({ punch: { loginAt: '10:15', logoutAt: '19:00' } })),
      'On time',
    );
  });

  it('4b. a punch past the grace window but under 25 min is Late', () => {
    assert.equal(
      resolveDayStatus(facts({ punch: { loginAt: '10:16', logoutAt: '19:00' } })),
      'Late',
    );
    assert.equal(
      resolveDayStatus(facts({ punch: { loginAt: '10:24', logoutAt: '19:00' } })),
      'Late',
    );
  });

  it('4c. a punch 25 minutes or more late is Half day', () => {
    assert.equal(
      resolveDayStatus(facts({ punch: { loginAt: '10:25', logoutAt: '19:00' } })),
      'Half day',
    );
    assert.equal(
      resolveDayStatus(facts({ punch: { loginAt: '10:40', logoutAt: '19:00' } })),
      'Half day',
    );
  });

  it('5. today with no punch yet is Not in yet, not Absent', () => {
    // Nobody is absent at half past ten in the morning.
    // 7 Sep is a Monday — a working day, so the weekly-off branch cannot mask this.
    assert.equal(resolveDayStatus(facts({ date: '2026-09-07', today: '2026-09-07' })), 'Not in yet');
  });

  it('5c. a weekly off still wins on today — it is an off day, not a pending one', () => {
    assert.equal(resolveDayStatus(facts({ date: '2026-09-06', today: '2026-09-06' })), 'Weekly off');
  });

  it('5b. a future working day is Not in yet', () => {
    assert.equal(resolveDayStatus(facts({ date: '2026-09-10', today: '2026-09-06' })), 'Not in yet');
  });

  it('6. a past working day with no punch is an absence', () => {
    assert.equal(resolveDayStatus(facts({ date: '2026-09-01', today: '2026-09-06' })), 'Absent');
  });
});

describe('a whole day resolved', () => {
  it('carries the hours and the lateness alongside the status', () => {
    const d = attendanceOf(facts({ punch: { loginAt: '10:20', logoutAt: '19:10' } }));
    assert.equal(d.status, 'Late');
    assert.equal(d.lateByMinutes, 20);
    assert.equal(d.activeHours, 8.83);
    assert.equal(d.loginAt, '10:20');
  });

  it('resolves a 25+ min late punch as Half day with lateness and hours preserved', () => {
    const d = attendanceOf(facts({ punch: { loginAt: '10:25', logoutAt: '19:10' } }));
    assert.equal(d.status, 'Half day');
    assert.equal(d.lateByMinutes, 25);
    assert.equal(d.activeHours, 8.75);
    assert.equal(d.loginAt, '10:25');
  });

  it('preserves recheckInAt and original on-time status when present', () => {
    const d = attendanceOf(
      facts({
        punch: { loginAt: '07:50', logoutAt: '17:34' },
        shiftStart: '08:00',
        recheckInAt: '17:19',
      }),
    );
    assert.equal(d.status, 'On time');
    assert.equal(d.lateByMinutes, 0);
    assert.equal(d.activeHours, 9.73);
    assert.equal(d.recheckInAt, '17:19');
  });

  it('still counts hours worked on a weekly off', () => {
    // The day reads as the off day it was, but a Sunday shift is not invisible.
    const d = attendanceOf(
      facts({ date: '2026-09-06', punch: { loginAt: '11:00', logoutAt: '15:00' } }),
    );
    assert.equal(d.status, 'Weekly off');
    assert.equal(d.activeHours, 4);
  });

  it('still counts the half worked around a half-day leave', () => {
    const d = attendanceOf(
      facts({
        leave: { type: 'Casual', isHalfDay: true },
        punch: { loginAt: '10:00', logoutAt: '14:30' },
      }),
    );
    assert.equal(d.status, 'Half day');
    assert.equal(d.activeHours, 4.5);
  });

  it('reports zeros for a day with no punch', () => {
    const d = attendanceOf(facts({ date: '2026-09-01' }));
    assert.equal(d.status, 'Absent');
    assert.equal(d.activeHours, 0);
    assert.equal(d.lateByMinutes, 0);
    assert.equal(d.loginAt, null);
  });
});

describe('the weekly chart', () => {
  const week: DayAttendance[] = [
    day('2026-08-31', 8),
    day('2026-09-01', 9),
    day('2026-09-02', 7.5),
    day('2026-09-03', 0),
    day('2026-09-04', 8.25),
    day('2026-09-05', 6),
    day('2026-09-06', 4),
  ];

  it('draws seven bars, oldest first', () => {
    const bars = weekBars(week, '2026-09-06');
    assert.equal(bars.length, 7);
    assert.equal(bars[0].date, '2026-08-31');
    assert.equal(bars[6].date, '2026-09-06');
  });

  it('keeps only the last seven when given more', () => {
    const long = [day('2026-08-24', 5), day('2026-08-25', 5), ...week];
    const bars = weekBars(long, '2026-09-06');
    assert.equal(bars.length, 7);
    assert.equal(bars[0].date, '2026-08-31');
  });

  it('sorts days that arrive out of order', () => {
    const bars = weekBars([...week].reverse(), '2026-09-06');
    assert.equal(bars[0].date, '2026-08-31');
  });

  it('marks today', () => {
    const bars = weekBars(week, '2026-09-06');
    assert.equal(bars.filter((b) => b.isToday).length, 1);
    assert.equal(bars[6].isToday, true);
  });

  it('scales against the longest day when it exceeds the floor', () => {
    const bars = weekBars(week, '2026-09-06');
    // longest is 9, which is also the floor
    assert.equal(bars[1].percent, 100);
    assert.equal(bars[0].percent, 89); // 8 / 9
  });

  it('holds the nine-hour floor so a light week does not read as a full one', () => {
    // Longest day is 4 hours. Without the floor it would draw at 100%.
    const light = [day('2026-09-01', 4), day('2026-09-02', 2)];
    const bars = weekBars(light, '2026-09-02');
    assert.equal(bars[0].percent, 44); // 4 / 9
    assert.equal(bars[1].percent, 22); // 2 / 9
  });

  it('draws a zero-hour day flat rather than dropping it', () => {
    const bars = weekBars(week, '2026-09-06');
    const off = bars.find((b) => b.date === '2026-09-03');
    assert.equal(off?.percent, 0);
    assert.equal(off?.hours, 0);
  });

  it('survives an empty week', () => {
    assert.deepEqual(weekBars([], '2026-09-06'), []);
  });
});

describe('walking dates', () => {
  it('lists every day in the range, inclusive of both ends', () => {
    assert.deepEqual(eachDate('2026-09-01', '2026-09-04'), [
      '2026-09-01',
      '2026-09-02',
      '2026-09-03',
      '2026-09-04',
    ]);
  });

  it('returns the single day when both ends match', () => {
    assert.deepEqual(eachDate('2026-09-01', '2026-09-01'), ['2026-09-01']);
  });

  it('returns nothing for a reversed range rather than looping', () => {
    assert.deepEqual(eachDate('2026-09-04', '2026-09-01'), []);
  });

  it('crosses a month boundary', () => {
    assert.deepEqual(eachDate('2026-08-30', '2026-09-02'), [
      '2026-08-30',
      '2026-08-31',
      '2026-09-01',
      '2026-09-02',
    ]);
  });

  it('crosses a year boundary', () => {
    assert.deepEqual(eachDate('2026-12-31', '2027-01-01'), ['2026-12-31', '2027-01-01']);
  });

  it('handles a leap day', () => {
    assert.deepEqual(eachDate('2028-02-28', '2028-03-01'), [
      '2028-02-28',
      '2028-02-29',
      '2028-03-01',
    ]);
  });

  it('is bounded, so a wild range cannot spin', () => {
    assert.equal(eachDate('2020-01-01', '2030-01-01').length, 400);
  });

  it('gives the seven days ending today, oldest first', () => {
    const days = lastDays('2026-09-06', 7);
    assert.equal(days.length, 7);
    assert.equal(days[0], '2026-08-31');
    assert.equal(days[6], '2026-09-06');
  });

  it('gives just today for a count of one', () => {
    assert.deepEqual(lastDays('2026-09-06', 1), ['2026-09-06']);
  });
});

describe('shifts that cross midnight', () => {
  it('recognises a night shift from its start and end', () => {
    assert.equal(crossesMidnight('23:00', '07:00'), true);
    assert.equal(crossesMidnight('18:00', '03:00'), true);
    assert.equal(crossesMidnight('10:00', '19:00'), false);
    // A shift that starts and ends at the same time is 24 hours, not zero —
    // but it is certainly not a same-day shift.
    assert.equal(crossesMidnight('09:00', '09:00'), true);
  });

  it('counts lateness forward around the clock', () => {
    // The case that silently read as On time before: 90 minutes into a 23:00
    // shift, on the wrong side of midnight.
    assert.equal(minutesLate('00:30', '23:00'), 90);
    assert.equal(minutesLate('23:05', '23:00'), 5);
    assert.equal(minutesLate('01:00', '23:00'), 120);
  });

  it('still treats arriving early as zero on a night shift', () => {
    assert.equal(minutesLate('22:50', '23:00'), 0);
    assert.equal(minutesLate('22:00', '23:00'), 0);
  });

  it('leaves day shifts exactly as they were', () => {
    assert.equal(minutesLate('10:20', '10:00'), 20);
    assert.equal(minutesLate('09:30', '10:00'), 0);
    assert.equal(minutesLate('10:00', '10:00'), 0);
  });

  it('files a night punch against the day the shift started', () => {
    const START = '23:00';
    const END = '07:00';
    // Clocking on at 23:30 on the 7th — tonight's shift, filed on the 7th.
    assert.equal(shiftDateOf('2026-09-07', '23:30', START, END), '2026-09-07');
    // Clocking off at 07:00 on the 8th — still the 7th's shift.
    assert.equal(shiftDateOf('2026-09-08', '07:00', START, END), '2026-09-07');
    // Arriving late at 00:30 on the 8th — joining the 7th's shift, not tonight's.
    assert.equal(shiftDateOf('2026-09-08', '00:30', START, END), '2026-09-07');
  });

  it('files a day punch against its own date, untouched', () => {
    assert.equal(shiftDateOf('2026-09-07', '10:05', '10:00', '19:00'), '2026-09-07');
    assert.equal(shiftDateOf('2026-09-07', '18:55', '10:00', '19:00'), '2026-09-07');
  });

  it('crosses a month boundary when the night does', () => {
    assert.equal(shiftDateOf('2026-10-01', '02:00', '23:00', '07:00'), '2026-09-30');
  });

  it('resolves a whole night shift end to end', () => {
    // 23:10 to 07:05 on a 23:00-07:00 roster: 10 minutes late, 7h 55m worked.
    const d = attendanceOf({
      date: '2026-09-07',
      today: '2026-09-08',
      weeklyOff: ['Sun'],
      holidayName: null,
      leave: null,
      punch: { loginAt: '23:10', logoutAt: '07:05' },
      shiftStart: '23:00',
      lateGraceMinutes: 15,
    });
    assert.equal(d.status, 'On time'); // 10 minutes is inside the grace window
    assert.equal(d.lateByMinutes, 10);
    assert.equal(d.activeHours, 7.92);
  });

  it('marks a night worker late when they miss the grace window (under 25 min)', () => {
    const d = attendanceOf({
      date: '2026-09-07',
      today: '2026-09-08',
      weeklyOff: ['Sun'],
      holidayName: null,
      leave: null,
      punch: { loginAt: '23:20', logoutAt: '07:00' },
      shiftStart: '23:00',
      lateGraceMinutes: 15,
    });
    assert.equal(d.status, 'Late');
    assert.equal(d.lateByMinutes, 20);
    assert.equal(d.activeHours, 7.67);
  });

  it('marks a night worker half day when they are 25+ min late', () => {
    const d = attendanceOf({
      date: '2026-09-07',
      today: '2026-09-08',
      weeklyOff: ['Sun'],
      holidayName: null,
      leave: null,
      punch: { loginAt: '00:30', logoutAt: '07:00' },
      shiftStart: '23:00',
      lateGraceMinutes: 15,
    });
    assert.equal(d.status, 'Half day');
    assert.equal(d.lateByMinutes, 90);
    assert.equal(d.activeHours, 6.5);
  });
});

describe('punch expiration and checkout grace window (LOP)', () => {
  it('defines checkout grace window as 4 hours (240 minutes)', () => {
    assert.equal(CHECKOUT_GRACE_MINUTES, 240);
  });
  it('keeps a regular day shift active during shift hours and throughout the 4h grace window', () => {
    // 10:00 to 19:00 shift on 2026-10-12
    assert.equal(isPunchExpired('2026-10-12', '10:00', '19:00', '2026-10-12', '18:00'), false);
    // Overtime late at night inside office (within 4 hours of 19:00 -> until 23:00)
    assert.equal(isPunchExpired('2026-10-12', '10:00', '19:00', '2026-10-12', '21:30'), false);
    assert.equal(isPunchExpired('2026-10-12', '10:00', '19:00', '2026-10-12', '23:00'), false);
  });

  it('expires an unclosed day shift once 4h grace passes or the next day arrives', () => {
    // 23:01 is past 19:00 + 4 hours
    assert.equal(isPunchExpired('2026-10-12', '10:00', '19:00', '2026-10-12', '23:01'), true);
    // Next morning: definitely abandoned
    assert.equal(isPunchExpired('2026-10-12', '10:00', '19:00', '2026-10-13', '09:00'), true);
    assert.equal(isPunchExpired('2026-10-12', '10:00', '19:00', '2026-10-13', '10:00'), true);
  });

  it('handles evening shifts where the 4h grace window crosses into the next calendar date', () => {
    // 14:00 to 23:00 on 2026-10-12. Shift end is 23:00. Cutoff with 4h grace is 03:00 on 2026-10-13.
    assert.equal(isPunchExpired('2026-10-12', '14:00', '23:00', '2026-10-13', '00:30'), false);
    assert.equal(isPunchExpired('2026-10-12', '14:00', '23:00', '2026-10-13', '02:30'), false);
    assert.equal(isPunchExpired('2026-10-12', '14:00', '23:00', '2026-10-13', '03:00'), false);
    // Expired past 03:00
    assert.equal(isPunchExpired('2026-10-12', '14:00', '23:00', '2026-10-13', '03:01'), true);
    assert.equal(isPunchExpired('2026-10-12', '14:00', '23:00', '2026-10-13', '13:00'), true);
  });

  it('handles night shifts spanning two days and grants 4h grace after morning shift end', () => {
    // 23:00 to 08:00 started on 2026-10-12. Ends 08:00 on 2026-10-13. Cutoff with 4h grace is 12:00 on 2026-10-13.
    assert.equal(isPunchExpired('2026-10-12', '23:00', '08:00', '2026-10-13', '07:00'), false);
    assert.equal(isPunchExpired('2026-10-12', '23:00', '08:00', '2026-10-13', '09:30'), false);
    assert.equal(isPunchExpired('2026-10-12', '23:00', '08:00', '2026-10-13', '11:59'), false);
    // Expired after 12:00 PM
    assert.equal(isPunchExpired('2026-10-12', '23:00', '08:00', '2026-10-13', '12:01'), true);
    // When next night arrives at 23:00
    assert.equal(isPunchExpired('2026-10-12', '23:00', '08:00', '2026-10-13', '23:00'), true);
  });
});

describe('isOffDay — no punching on a weekly off', () => {
  // 15 Nov 2026 is a Sunday, 16 Nov a Monday.
  it('a usual off day is off, a working day is not', () => {
    assert.equal(isOffDay('2026-11-15', ['Sun'], null), true);
    assert.equal(isOffDay('2026-11-16', ['Sun'], null), false);
  });
  it("an admin's working row on a usual off day makes it a working day", () => {
    assert.equal(isOffDay('2026-11-15', ['Sun'], { source: 'manual', status: 'Absent' }), false);
  });
  it("an admin's 'Weekly off' row makes any day off", () => {
    assert.equal(isOffDay('2026-11-16', ['Sun'], { source: 'manual', status: 'Weekly off' }), true);
  });
});

describe('a shift change does not re-judge past days', () => {
  // Checked in at 10:02 when the shift started at 10:00 (2 min late). The shift
  // was later moved to 09:30: measured again, that would be 32 min — Half day.
  const facts = {
    date: '2026-11-10',
    today: '2026-11-14',
    weeklyOff: ['Sun'],
    holidayName: null,
    leave: null,
    shiftStart: '09:30',
    lateGraceMinutes: 15,
  };
  it('uses the lateness stored at check-in', () => {
    const punch = punchOf({ loginAt: '10:02', logoutAt: '19:05', lateByMinutes: 2, source: 'app' });
    assert.equal(resolveDayStatus({ ...facts, punch }), 'On time');
  });
  it('re-measures only a row with no measured lateness', () => {
    const punch = punchOf({ loginAt: '10:02', logoutAt: '19:05', lateByMinutes: 0, source: 'import' });
    assert.equal(resolveDayStatus({ ...facts, punch }), 'Half day');
  });
});

describe('applyBalanceShortfall — paid leave the balance could not cover shows as LOP', () => {
  const bar = (date: string, status: WeekBar['status'], leaveType: WeekBar['leaveType']): WeekBar => ({
    date,
    dayName: dayNameOf(date),
    status,
    hours: 0,
    percent: 0,
    isToday: false,
    segments: [],
    source: 'punch',
    leaveType,
    note: null,
  });

  // Priyal Rathi, Nov 2026: 3.5 days to spend, 7.0 Earned days taken, 1 day
  // auto-closed as Unpaid. The ledger says LOP 4.5 for the month.
  const november = [
    bar('2026-11-03', 'Half day', 'Earned'),
    bar('2026-11-04', 'Leave', 'Unpaid'),
    bar('2026-11-06', 'Half day', 'Earned'),
    bar('2026-11-07', 'Leave', 'Earned'),
    bar('2026-11-09', 'Leave', 'Earned'),
    bar('2026-11-11', 'Half day', 'Earned'),
    bar('2026-11-20', 'Half day', 'Earned'),
    bar('2026-11-23', 'Leave', 'Earned'),
    bar('2026-11-24', 'Leave', 'Earned'),
    bar('2026-11-25', 'Leave', 'Earned'),
  ];
  const settled = [{ month: '2026-11', taken: 7, unpaid: 1, lop: 4.5 }];

  it('pays the earlier days and shows the last 3.5 days as unpaid', () => {
    const out = applyBalanceShortfall(november, settled);
    const unpaid = out.filter((b) => b.leaveType === 'Unpaid').map((b) => b.date);
    assert.deepEqual(unpaid, ['2026-11-04', '2026-11-20', '2026-11-23', '2026-11-24', '2026-11-25']);
    assert.equal(out.find((b) => b.date === '2026-11-11')?.leaveType, 'Earned');
  });

  it('notes why, without overwriting a note the day already has', () => {
    const noted = november.map((b) => (b.date === '2026-11-25' ? { ...b, note: 'HR: travel' } : b));
    const out = applyBalanceShortfall(noted, settled);
    assert.equal(out.find((b) => b.date === '2026-11-24')?.note, BALANCE_SHORTFALL_NOTE);
    assert.equal(out.find((b) => b.date === '2026-11-25')?.note, 'HR: travel');
    assert.equal(out.find((b) => b.date === '2026-11-09')?.note, null);
  });

  it('leaves a month alone when the balance covered everything', () => {
    const out = applyBalanceShortfall(november, [{ month: '2026-11', taken: 7, unpaid: 1, lop: 1 }]);
    assert.deepEqual(out, november);
  });

  it('ignores months the ledger has not settled and days with no paid leave', () => {
    const mixed = [
      bar('2026-12-01', 'Leave', 'Earned'),
      bar('2026-11-27', 'Late', null),
      bar('2026-11-28', 'Weekly off', null),
      bar('2026-11-30', 'Leave', 'Earned'),
    ];
    const out = applyBalanceShortfall(mixed, [{ month: '2026-11', taken: 1, unpaid: 0, lop: 1 }]);
    assert.equal(out[0].leaveType, 'Earned');
    assert.equal(out[1].leaveType, null);
    assert.equal(out[2].leaveType, null);
    assert.equal(out[3].leaveType, 'Unpaid');
  });

  it('does not mutate the bars it was given', () => {
    const copy = november.map((b) => ({ ...b }));
    applyBalanceShortfall(november, settled);
    assert.deepEqual(november, copy);
  });
});

describe('joining and leaving dates', () => {
  it('marks days before dateOfJoining as Not joined instead of Absent, Holiday, or Weekly off', () => {
    const doj = '2026-11-14';
    assert.equal(
      resolveDayStatus(facts({ date: '2026-11-13', today: '2026-11-30', dateOfJoining: doj })),
      'Not joined',
    );
    assert.equal(
      resolveDayStatus(facts({ date: '2026-11-08', today: '2026-11-30', weeklyOff: ['Sun'], dateOfJoining: doj })),
      'Not joined',
    );
    assert.equal(
      resolveDayStatus(facts({ date: '2026-11-01', today: '2026-11-30', holidayName: 'Diwali', dateOfJoining: doj })),
      'Not joined',
    );
    assert.equal(
      resolveDayStatus(facts({ date: '2026-11-14', today: '2026-11-30', dateOfJoining: doj })),
      'Absent',
    );
  });

  it('marks days after dateOfLeaving as Not joined', () => {
    assert.equal(
      resolveDayStatus(facts({ date: '2026-11-21', today: '2026-11-30', dateOfLeaving: '2026-11-20' })),
      'Not joined',
    );
    assert.equal(
      resolveDayStatus(facts({ date: '2026-11-20', today: '2026-11-30', dateOfLeaving: '2026-11-20' })),
      'Absent',
    );
  });
});
