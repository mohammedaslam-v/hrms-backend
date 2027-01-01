import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ApprovalProgress,
  computeLedger,
  daysByMonth,
  formatDecisionNote,
  formatMonthRange,
  isAdminOnlyLeave,
  isSeniorApproverForDepartment,
  isSpecialSeniorApprover,
  isTwoLevelLeave,
  leaveYearMonths,
  LeaveRequestRecord,
  parseApprovalProgress,
  projectRequest,
  SPECIAL_SENIOR_APPROVER_EMAILS,
  SPECIAL_SENIOR_APPROVER_IDS,
  workingDaysBetween,
  settleAhead,
  settlementMonth,
  optionalHolidayProblem,
  activeHolidayRequests,
  OPTIONAL_HOLIDAY_LIMIT,
} from './leave.domain';

/** The leave year runs January–December, unlike the financial year. */
const YEAR_START = '2026-01-01';

/**
 * Bambinos declares no festival holidays — the 24 days cover everything. The
 * mechanism is retained for a genuine company closure, so it stays tested, but
 * the live calendar is empty.
 */
const NO_HOLIDAYS = new Set<string>();
const SOME_HOLIDAYS = new Set(['2026-08-15']);

const ledger = (over: Partial<Parameters<typeof computeLedger>[0]> = {}) =>
  computeLedger({
    openingLeave: 0,
    carryCap: 30,
    weeklyOff: ['Sun'],
    holidays: NO_HOLIDAYS,
    dateOfJoining: '2024-03-12',
    dateOfLeaving: null,
    yearStart: YEAR_START,
    leavePerMonth: 2,
    uptoMonth: '2026-09',
    requests: [],
    adjustments: 0,
    ...over,
  });

const request = (over: Partial<LeaveRequestRecord> = {}): LeaveRequestRecord => ({
  id: 1,
  ref: 'LV-1001',
  leaveType: 'Earned',
  fromDate: '2026-04-20',
  toDate: '2026-04-21',
  days: 2,
  unpaidDays: 0,
  status: 'Approved',
  ...over,
});

describe('accrual — January to December', () => {
  it('credits 2 days a month from January to the current month', () => {
    // As of September, nine months have been credited: Jan through Sep.
    const l = ledger();
    assert.equal(l.rows.length, 9);
    assert.equal(l.credited, 18);
    assert.equal(l.rows[0].month, '2026-01');
  });

  it('caps a full leave year at 24 days across 12 months', () => {
    assert.equal(ledger({ uptoMonth: '2026-12' }).credited, 24);
    assert.equal(leaveYearMonths(YEAR_START, '2026-12').length, 12);
  });

  it('starts the year in January, not April', () => {
    assert.deepEqual(leaveYearMonths(YEAR_START, '2026-03'), ['2026-01', '2026-02', '2026-03']);
  });

  it('accrues only from the joining month for a mid-year joiner', () => {
    // Joined in July: July, August, September.
    const l = ledger({ dateOfJoining: '2026-07-14' });
    assert.equal(l.credited, 6);
    assert.deepEqual(l.rows.map((r) => r.month), ['2026-07', '2026-08', '2026-09']);
  });

  it('credits only from November for a 14 Nov joiner', () => {
    const nov = ledger({ dateOfJoining: '2026-11-14', uptoMonth: '2026-11' });
    assert.equal(nov.credited, 2);
    assert.deepEqual(nov.rows.map((r) => r.month), ['2026-11']);

    const dec = ledger({ dateOfJoining: '2026-11-14', uptoMonth: '2026-12' });
    assert.equal(dec.credited, 4);
    assert.deepEqual(dec.rows.map((r) => r.month), ['2026-11', '2026-12']);
  });

  it('stops crediting after the leaving month', () => {
    const l = ledger({ dateOfLeaving: '2026-06-30' });
    assert.equal(l.credited, 12); // Jan through Jun
  });
});

describe('balance', () => {
  it('is opening + credited - taken', () => {
    const l = ledger({ openingLeave: 4, requests: [request({ days: 5 })] });
    assert.equal(l.balance, 17); // 4 + 18 - 5
  });

  it('does not deduct unpaid leave from the balance', () => {
    const l = ledger({
      openingLeave: 1,
      requests: [
        request({ days: 2 }),
        request({ id: 2, leaveType: 'Unpaid', days: 5, unpaidDays: 5 }),
      ],
    });
    assert.equal(l.balance, 17); // 1 + 18 - 2; the 5 unpaid days cut salary instead
    assert.equal(l.lop, 5);
  });

  it('exposes available as balance minus pending', () => {
    const l = ledger({
      openingLeave: 2,
      requests: [request({ days: 2 }), request({ id: 2, status: 'Pending', days: 2 })],
    });
    assert.equal(l.balance, 18); // 2 + 18 - 2
    assert.equal(l.pending, 2);
    assert.equal(l.available, 16);
  });

  it('caps the opening balance at the carry-forward limit', () => {
    const l = ledger({ openingLeave: 44, carryCap: 30 });
    assert.equal(l.opening, 30);
    assert.equal(l.balance, 48); // 30 + 18 credited
  });

  it('leaves an opening balance under the cap untouched', () => {
    assert.equal(ledger({ openingLeave: 4, carryCap: 30 }).opening, 4);
  });

  it('ignores rejected and cancelled requests', () => {
    const l = ledger({
      requests: [
        request({ id: 1, status: 'Rejected', days: 3 }),
        request({ id: 2, status: 'Cancelled', days: 4 }),
      ],
    });
    assert.equal(l.balance, 18);
  });

  it('applies signed adjustments', () => {
    assert.equal(ledger({ adjustments: -3 }).balance, 15);
  });
});

describe('working days in a request', () => {
  it("skips the employee's weekly off", () => {
    // Fri 24 Apr to Mon 27 Apr, off on Sunday -> 3 days, not 4.
    assert.equal(workingDaysBetween('2026-04-24', '2026-04-27', ['Sun'], NO_HOLIDAYS), 3);
  });

  it('counts a festival day as leave, since no holidays are declared', () => {
    // 15 Aug falls on a Saturday in 2026. For someone off only on Sunday it is a
    // working day, and taking it off is deducted from the 24.
    assert.equal(workingDaysBetween('2026-08-15', '2026-08-15', ['Sun'], NO_HOLIDAYS), 1);
  });

  it('still skips a declared closure if HR ever adds one', () => {
    assert.equal(workingDaysBetween('2026-08-15', '2026-08-15', ['Sun'], SOME_HOLIDAYS), 0);
  });

  it('counts a single working day as one', () => {
    assert.equal(workingDaysBetween('2026-04-20', '2026-04-20', ['Sun'], NO_HOLIDAYS), 1);
  });

  it('returns zero when the range is only weekly offs', () => {
    assert.equal(workingDaysBetween('2026-04-04', '2026-04-05', ['Sat', 'Sun'], NO_HOLIDAYS), 0);
  });

  it('a half day applies to every working day in the range', () => {
    // Mon 14 to Fri 18 Sep = 5 working days. At half a day each that is 2.5,
    // not 0.5 for the whole request.
    const working = workingDaysBetween('2026-09-14', '2026-09-18', ['Sun'], NO_HOLIDAYS);
    assert.equal(working, 5);
    assert.equal(working * 0.5, 2.5);
  });

  it('returns zero for a reversed range', () => {
    assert.equal(workingDaysBetween('2026-04-10', '2026-04-01', [], NO_HOLIDAYS), 0);
  });
});

describe('loss of pay — confirmed policy', () => {
  /**
   * Balance 4 in September (opening 2 + September's credit 2), 6 days taken
   * wholly within September.
   */
  const sixDaysInSeptember = (uptoMonth: string) =>
    computeLedger({
      openingLeave: 2,
      carryCap: 30,
      weeklyOff: ['Sun'],
      holidays: NO_HOLIDAYS,
      dateOfJoining: '2026-09-01',
      dateOfLeaving: null,
      yearStart: '2026-01-01',
      leavePerMonth: 2,
      uptoMonth,
      adjustments: 0,
      // Mon 14 Sep to Mon 21 Sep, Sunday off -> 6 working days
      requests: [
        {
          id: 1,
          ref: 'LV-1',
          leaveType: 'Earned',
          fromDate: '2026-09-14',
          toDate: '2026-09-21',
          days: 6,
          unpaidDays: 0,
          status: 'Approved',
        },
      ],
    });

  it('CASE 1 — 4 days covered, 2 become loss of pay, September closes at zero', () => {
    const l = sixDaysInSeptember('2026-09');
    assert.equal(l.taken, 6);
    assert.equal(l.lop, 2);
    // Not -2: the 2 short days are deducted from salary, which settles them.
    assert.equal(l.balance, 0);
    assert.equal(l.rows.at(-1)?.lop, 2);
  });

  it("CASE 1 — October is independent: its 2 credits are not eaten by September's LOP", () => {
    const l = sixDaysInSeptember('2026-10');
    assert.equal(l.balance, 2); // 0 carried in + 2 credited, not 0
    assert.equal(l.lop, 2); // September's loss of pay is not counted twice
    assert.equal(l.rows.at(-1)?.lop, 0); // October itself incurs none
  });

  it('CASE 1 — the balance keeps building normally after the LOP month', () => {
    assert.equal(sixDaysInSeptember('2026-11').balance, 4);
    assert.equal(sixDaysInSeptember('2026-11').lop, 2);
  });

  it('CASE 1 — a LOP month is never charged twice as the year runs on', () => {
    // The 2 short days are deducted from September's salary once. Walking
    // further into the year must not keep re-reporting them.
    for (const upto of ['2026-09', '2026-10', '2026-11', '2026-12']) {
      assert.equal(sixDaysInSeptember(upto).lop, 2, `lop drifted by ${upto}`);
    }
  });

  it('a negative adjustment reduces the balance and is not treated as loss of pay', () => {
    // Encashment, lapse and corrections are administrative. Only leave taken
    // beyond the balance costs pay, so a negative adjustment must not be
    // swallowed by the floor-at-zero rule.
    const l = ledger({ adjustments: -3 });
    assert.equal(l.lop, 0);
    assert.equal(l.balance, 15);
  });

  it('CASE 2 — leave spanning two months is judged month by month, no loss of pay', () => {
    const l = computeLedger({
      openingLeave: 2,
      carryCap: 30,
      weeklyOff: ['Sun'],
      holidays: NO_HOLIDAYS,
      dateOfJoining: '2026-09-01',
      dateOfLeaving: null,
      yearStart: '2026-01-01',
      leavePerMonth: 2,
      uptoMonth: '2026-10',
      adjustments: 0,
      // Sun 27 Sep is an off day: 28, 29, 30 Sep + 1, 2 Oct = 5 working days
      requests: [
        {
          id: 1,
          ref: 'LV-2',
          leaveType: 'Earned',
          fromDate: '2026-09-27',
          toDate: '2026-10-02',
          days: 5,
          unpaidDays: 0,
          status: 'Approved',
        },
      ],
    });
    // September: 2 opening + 2 credit - 3 taken = 1
    // October:   1 + 2 credit - 2 taken = 1
    assert.equal(l.lop, 0);
    assert.equal(l.balance, 1);
  });

  it('days a person chose as Unpaid are loss of pay and never touch the balance', () => {
    const l = ledger({
      openingLeave: 4,
      requests: [
        request({ leaveType: 'Unpaid', fromDate: '2026-04-20', toDate: '2026-04-22', days: 3 }),
      ],
    });
    assert.equal(l.lop, 3);
    assert.equal(l.taken, 0);
    assert.equal(l.balance, 22); // 4 + 18 credited, untouched
  });

  it('projects a request booked for a future month, not just the current one', () => {
    const base = {
      openingLeave: 0,
      carryCap: 30,
      weeklyOff: ['Sun'],
      holidays: NO_HOLIDAYS,
      dateOfJoining: '2026-09-01',
      dateOfLeaving: null,
      yearStart: '2026-01-01',
      leavePerMonth: 2,
      uptoMonth: '2026-09', // today is September
      adjustments: 0,
      requests: [],
    };
    // 5 working days in October. September credits 2, October credits 2 more.
    const projected = projectRequest(base, {
      id: 0,
      ref: '',
      leaveType: 'Earned',
      fromDate: '2026-10-05',
      toDate: '2026-10-09',
      days: 5,
      unpaidDays: 0,
      status: 'Pending',
    });
    assert.equal(projected.paidDays, 4); // 2 from September + 2 from October
    assert.equal(projected.lopDays, 1);
    assert.equal(projected.balanceAfter, 0); // the short day is LOP, not a debt
    assert.equal(projected.futureCredit, 2);
    assert.deepEqual(projected.futureMonths, ["2026-10"]);
  });

  it("formats month range for single and multiple months", () => {
    assert.equal(formatMonthRange(["2026-11"]), "Nov");
    assert.equal(formatMonthRange(["2026-11", "2026-12"]), "Nov–Dec");
    assert.equal(formatMonthRange([]), "");
  });

  it('projects what a proposed request would cost before it is submitted', () => {
    const base = {
      openingLeave: 2,
      carryCap: 30,
      weeklyOff: ['Sun'],
      holidays: NO_HOLIDAYS,
      dateOfJoining: '2026-09-01',
      dateOfLeaving: null,
      yearStart: '2026-01-01',
      leavePerMonth: 2,
      uptoMonth: '2026-09',
      adjustments: 0,
      requests: [],
    };
    const projected = projectRequest(base, {
      id: 0,
      ref: '',
      leaveType: 'Earned',
      fromDate: '2026-09-14',
      toDate: '2026-09-21',
      days: 6,
      unpaidDays: 0,
      status: 'Pending',
    });
    assert.equal(projected.paidDays, 4);
    assert.equal(projected.lopDays, 2);
    assert.equal(projected.balanceAfter, 0);
  });

  describe('two-level approval workflow domain logic', () => {
    it('takes Rhea (id 5) out of the two levels — HR decides her leave alone', () => {
      assert.equal(isAdminOnlyLeave(5), true);
      assert.equal(isAdminOnlyLeave(6), false);
      assert.equal(isAdminOnlyLeave(null), false);
      // Sales with a manager would normally be two-level; not for her.
      assert.equal(isTwoLevelLeave({ employeeId: 5, department: 'Sales', managerId: 95 }), false);
      // Everyone else in Sales is unchanged.
      assert.equal(isTwoLevelLeave({ employeeId: 6, department: 'Sales', managerId: 95 }), true);
    });

    it('keeps Kanishka (id 23) single-level while TSM team uses two-level approval', () => {
      assert.equal(isTwoLevelLeave({ employeeId: 23, department: 'TSM', managerId: 37 }), false);
      assert.equal(isTwoLevelLeave({ employeeId: 101, department: 'TSM', managerId: 23, grandManagerId: 37 }), true);
    });

    it('identifies 2-level requests for Sales and TSM (not Operations)', () => {
      // Sales & TSM departments with direct and grand manager
      assert.equal(isTwoLevelLeave({ department: 'Sales', managerId: 10, grandManagerId: 5 }), true);
      assert.equal(isTwoLevelLeave({ department: 'sales', managerId: 10, grandManagerId: 5 }), true);
      assert.equal(isTwoLevelLeave({ department: ' SALES ', managerId: 10, grandManagerId: 5 }), true);
      assert.equal(isTwoLevelLeave({ department: 'TSM', managerId: 23, grandManagerId: 37 }), true);
      assert.equal(isTwoLevelLeave({ department: 'tsm', managerId: 23, grandManagerId: 37 }), true);
      assert.equal(isTwoLevelLeave({ department: ' TSM ', managerId: 23, grandManagerId: 37 }), true);

      // Operations department uses standard 1-level approval (e.g. Kalpana only)
      assert.equal(isTwoLevelLeave({ department: 'Operations', managerId: 8, grandManagerId: 37 }), false);
      assert.equal(isTwoLevelLeave({ department: 'operations', managerId: 8, grandManagerId: 37 }), false);
      assert.equal(isTwoLevelLeave({ department: ' OPERATIONS ', managerId: 8, grandManagerId: 37 }), false);

      // Other departments
      assert.equal(isTwoLevelLeave({ department: 'Engineering', managerId: 10, grandManagerId: 5 }), false);
      assert.equal(isTwoLevelLeave({ department: 'Tech', managerId: 10, grandManagerId: 5 }), false);
      assert.equal(isTwoLevelLeave({ department: 'Marketing', managerId: 10, grandManagerId: 5 }), false);
      assert.equal(isTwoLevelLeave({ department: null, managerId: 10, grandManagerId: 5 }), false);
      assert.equal(isTwoLevelLeave({ department: '', managerId: 10, grandManagerId: 5 }), false);

      // Sales / TSM employee with direct manager (grand manager can be null since senior or Admin provides Level 2)
      assert.equal(isTwoLevelLeave({ department: 'Sales', managerId: 10, grandManagerId: null }), true);
      assert.equal(isTwoLevelLeave({ department: 'TSM', managerId: 23, grandManagerId: null }), true);
      assert.equal(isTwoLevelLeave({ department: 'Operations', managerId: 8, grandManagerId: null }), false);

      // Without a direct manager (managerId is null), 2-level flow is not applicable
      assert.equal(isTwoLevelLeave({ department: 'Sales', managerId: null, grandManagerId: 5 }), false);
      assert.equal(isTwoLevelLeave({ department: 'TSM', managerId: null, grandManagerId: 37 }), false);
      assert.equal(isTwoLevelLeave({ department: 'Operations', managerId: null, grandManagerId: null }), false);
    });

    it('identifies department-scoped senior approvers (Rhea for Sales, Jasprakash for TSM)', () => {
      // Rhea (id 5) for Sales only
      assert.equal(isSpecialSeniorApprover(5), true);
      assert.equal(isSpecialSeniorApprover(5, null), true);
      assert.equal(isSpecialSeniorApprover(5, 'rhea@bambinos.live'), true);
      assert.equal(isSeniorApproverForDepartment(5, 'Sales'), true);
      assert.equal(isSeniorApproverForDepartment(5, 'TSM'), false);

      // Jasprakash (id 37) for TSM only
      assert.equal(isSpecialSeniorApprover(37), true);
      assert.equal(isSpecialSeniorApprover(37, 'johari.jas@gmail.com'), true);
      assert.equal(isSeniorApproverForDepartment(37, 'TSM'), true);
      assert.equal(isSeniorApproverForDepartment(37, 'Sales'), false);

      // By email (case-insensitive, trimmed)
      assert.equal(isSpecialSeniorApprover(99, 'rhea@bambinos.live'), true);
      assert.equal(isSpecialSeniorApprover(99, ' Rhea@Bambinos.LIVE '), true);
      assert.equal(isSeniorApproverForDepartment(99, 'TSM', ' Johari.Jas@Gmail.com '), true);
      assert.equal(isSeniorApproverForDepartment(99, 'Sales', 'johari.jas@gmail.com'), false);

      // Other employees
      assert.equal(isSpecialSeniorApprover(10, 'other@bambinos.live'), false);
      assert.equal(isSpecialSeniorApprover(10, null), false);
      assert.equal(isSpecialSeniorApprover(10), false);

      assert.deepEqual(SPECIAL_SENIOR_APPROVER_IDS, [5, 37]);
      assert.deepEqual(SPECIAL_SENIOR_APPROVER_EMAILS, ['rhea@bambinos.live', 'johari.jas@gmail.com']);
    });

    it('parses structured approval metadata comments from decision notes', () => {
      assert.equal(parseApprovalProgress(null), null);
      assert.equal(parseApprovalProgress(''), null);
      assert.equal(parseApprovalProgress('Plain text note with no metadata'), null);
      assert.equal(parseApprovalProgress('<!--approvals:bad-json-->'), null);

      const progress: ApprovalProgress = {
        l1: { by: 12, name: 'Alice Direct', at: '2026-11-02T10:00:00.000Z', note: 'Looks fine', role: 'manager' },
        l2: null,
      };
      const note = `<!--approvals:${JSON.stringify(progress)}-->\n[L1 Approved by Alice Direct on 2026-11-02]: Looks fine`;
      const parsed = parseApprovalProgress(note);
      assert.deepEqual(parsed, progress);
    });

    it('formats decision note with lossless metadata and human-readable audit lines', () => {
      const step1: ApprovalProgress = {
        l1: { by: 10, name: 'Alice C', at: '2026-11-02T10:00:00.000Z', note: 'First ok', role: 'manager' },
        l2: null,
      };
      const line1 = '[Level 1 (Direct Manager) Approved by Alice C on 2026-11-02]: First ok';
      const note1 = formatDecisionNote(null, step1, line1);

      assert.match(note1, /<!--approvals:\{"l1":\{"by":10.*?"l2":null\}-->/);
      assert.match(note1, /\[Level 1 \(Direct Manager\) Approved by Alice C on 2026-11-02\]: First ok/);

      // Second approval updates metadata and appends audit line without duplicating metadata
      const step2: ApprovalProgress = {
        ...step1,
        l2: { by: 2, name: 'Admin Bob', at: '2026-11-02T11:00:00.000Z', note: 'Final ok', role: 'admin' },
      };
      const line2 = '[Level 2 (Admin) Approved by Admin Bob on 2026-11-02]: Final ok';
      const note2 = formatDecisionNote(note1, step2, line2);

      const parsed2 = parseApprovalProgress(note2);
      assert.deepEqual(parsed2, step2);
      assert.match(note2, /First ok/);
      assert.match(note2, /Final ok/);
      // Ensure only ONE metadata block exists
      const matches = note2.match(/<!--approvals:/g);
      assert.equal(matches?.length, 1);
    });
  });
});

describe('leave on a weekly off made a working day by hand', () => {
  // 10 Nov 2026 is a Tuesday; this person's usual off is Tuesday.
  it('counts the day when an admin marked it working', () => {
    assert.equal(workingDaysBetween('2026-11-10', '2026-11-10', ['Tue'], new Set()), 0);
    assert.equal(workingDaysBetween('2026-11-10', '2026-11-10', ['Tue'], new Set(), new Set(['2026-11-10'])), 1);
  });
  it('the ledger deducts its stored days instead of dropping them', () => {
    const request = {
      id: 1, ref: 'LV-1', leaveType: 'Earned', fromDate: '2026-11-10', toDate: '2026-11-10',
      days: 1, unpaidDays: 0, status: 'Approved',
    } as LeaveRequestRecord;
    assert.deepEqual([...daysByMonth(request, ['Tue'], new Set())], [['2026-11', 1]]);
  });
});

describe('settleAhead — approved leave in months ahead is settled now', () => {
  // Shubham, 27 Nov 2026: joined October, one missed check-out in October
  // (Unpaid), 7 and 9 Nov Earned, and a 13-day wedding leave 30 Nov–16 Dec.
  const request = (
    id: number,
    leaveType: 'Earned' | 'Unpaid',
    fromDate: string,
    toDate: string,
    days: number,
    status: 'Approved' | 'Pending' = 'Approved',
  ) => ({ id, ref: `LV-${id}`, leaveType, fromDate, toDate, days, unpaidDays: 0, status });

  const base = {
    openingLeave: 0,
    carryCap: 30,
    weeklyOff: ['Sat', 'Sun'],
    holidays: NO_HOLIDAYS,
    dateOfJoining: '2026-10-01',
    dateOfLeaving: null,
    yearStart: '2026-01-01',
    leavePerMonth: 2,
    uptoMonth: '2026-11',
    adjustments: 0,
    requests: [
      request(205, 'Unpaid', '2026-10-20', '2026-10-20', 1),
      request(1302, 'Earned', '2026-11-07', '2026-11-07', 1),
      request(772, 'Earned', '2026-11-09', '2026-11-09', 1),
      request(1197, 'Earned', '2026-11-30', '2026-12-16', 13),
    ],
  };

  it('keeps today’s figures and looks ahead only for available and upcoming LOP', () => {
    const l = settleAhead(base, '2026-12-31');
    assert.equal(l.credited, 4);
    assert.equal(l.taken, 3); // 7 Nov, 9 Nov, 30 Nov — December is not settled yet
    assert.equal(l.lop, 1);
    assert.equal(l.balance, 1);
    assert.deepEqual(l.rows.map((r) => r.month), ['2026-10', '2026-11']);
    // December: 1 carried + 2 credited = 3 paid, 9 of the 12 December days unpaid.
    assert.equal(l.available, 0);
    assert.equal(l.upcomingLop, 9);
  });

  it('is the plain ledger when nothing is approved ahead', () => {
    // Without the wedding leave, 30 Nov is not taken either: 4 credited, 2 taken.
    const l = settleAhead({ ...base, requests: base.requests.slice(0, 3) }, '2026-12-31');
    assert.equal(l.available, 2);
    assert.equal(l.balance, 2);
    assert.equal(l.upcomingLop, 0);
  });

  it('pending requests are not settled ahead, but still reduce available', () => {
    const pending = request(2000, 'Earned', '2026-12-21', '2026-12-21', 1, 'Pending');
    const l = settleAhead({ ...base, requests: [...base.requests, pending] }, '2026-12-31');
    assert.equal(l.upcomingLop, 9);
    assert.equal(l.available, 0); // 0 - 1 pending, floored
  });

  it('never walks past the leave year', () => {
    assert.equal(settlementMonth(base.requests, '2026-11', '2026-12-31'), '2026-12');
    const next = request(3000, 'Earned', '2027-01-04', '2027-01-04', 1);
    assert.equal(settlementMonth([...base.requests, next], '2026-11', '2026-12-31'), '2026-12');
    assert.equal(settlementMonth([], '2026-11', '2026-12-31'), '2026-11');
  });
});

describe('2027 policy: 1.25 a month, no carry forward, optional holidays', () => {
  const y2027 = {
    openingLeave: 8, // last year's figure on the employee row; must not carry
    carryCap: 0,
    weeklyOff: ['Sun'],
    holidays: new Set<string>(),
    dateOfJoining: '2024-05-27',
    dateOfLeaving: null,
    yearStart: '2027-01-01',
    leavePerMonth: 1.25,
    uptoMonth: '2027-01',
    adjustments: 0,
    requests: [] as LeaveRequestRecord[],
  };
  const req = (over: Partial<LeaveRequestRecord>): LeaveRequestRecord => ({
    id: 1, ref: 'LV-1', leaveType: 'Earned', fromDate: '2027-01-04', toDate: '2027-01-04',
    days: 1, unpaidDays: 0, status: 'Approved', ...over,
  });

  it('starts the year from zero and credits 1.25 in January', () => {
    const l = computeLedger(y2027);
    assert.equal(l.opening, 0);
    assert.equal(l.balance, 1.25);
  });

  it('keeps quarter days exact over a year', () => {
    const l = computeLedger({ ...y2027, uptoMonth: '2027-12' });
    assert.equal(l.credited, 15);
    assert.equal(l.balance, 15);
  });

  it('two days in January: 1.25 paid, 0.75 loss of pay', () => {
    const l = computeLedger({ ...y2027, requests: [req({ toDate: '2027-01-05', days: 2 })] });
    assert.equal(l.lop, 0.75);
    assert.equal(l.balance, 0);
  });

  it('an optional holiday never touches the balance or the LOP', () => {
    const l = computeLedger({
      ...y2027,
      requests: [req({ leaveType: 'Holiday', fromDate: '2027-01-01', toDate: '2027-01-01' })],
    });
    assert.equal(l.balance, 1.25);
    assert.equal(l.lop, 0);
    assert.equal(l.taken, 0);
    const pending = computeLedger({
      ...y2027,
      requests: [req({ leaveType: 'Holiday', status: 'Pending', fromDate: '2027-01-26', toDate: '2027-01-26' })],
    });
    assert.equal(pending.available, 1.25);
  });

  describe('optionalHolidayProblem', () => {
    const newYear = { id: 1, name: "New Year's Day", date: '2027-01-01' };
    const diwali = { id: 2, name: 'Diwali', date: null };
    const ok = {
      fromDate: '2027-01-01', toDate: '2027-01-01', isHalfDay: false,
      yearStart: '2027-01-01', yearEnd: '2027-12-31', taken: [] as { optionalHolidayId?: number | null }[],
    };

    it('accepts a dated holiday on its date, and an undated one on a chosen date', () => {
      assert.equal(optionalHolidayProblem({ ...ok, holiday: newYear }), null);
      assert.equal(optionalHolidayProblem({ ...ok, holiday: diwali, fromDate: '2027-10-29', toDate: '2027-10-29' }), null);
    });

    it('refuses a missing holiday, a half day, a range, the wrong date, or a date outside the year', () => {
      assert.match(optionalHolidayProblem({ ...ok, holiday: undefined }) ?? '', /Choose/);
      assert.match(optionalHolidayProblem({ ...ok, holiday: newYear, isHalfDay: true }) ?? '', /full day/);
      assert.match(optionalHolidayProblem({ ...ok, holiday: newYear, toDate: '2027-01-02' }) ?? '', /single day/);
      assert.match(optionalHolidayProblem({ ...ok, holiday: newYear, fromDate: '2027-01-02', toDate: '2027-01-02' }) ?? '', /falls on/);
      assert.match(optionalHolidayProblem({ ...ok, holiday: diwali, fromDate: '2028-10-17', toDate: '2028-10-17' }) ?? '', /within/);
    });

    it('refuses the same holiday twice, and a fourth', () => {
      assert.match(optionalHolidayProblem({ ...ok, holiday: newYear, taken: [{ optionalHolidayId: 1 }] }) ?? '', /already applied/);
      const three = [{ optionalHolidayId: 3 }, { optionalHolidayId: 4 }, { optionalHolidayId: 5 }];
      assert.equal(three.length, OPTIONAL_HOLIDAY_LIMIT);
      assert.match(optionalHolidayProblem({ ...ok, holiday: newYear, taken: three }) ?? '', /all 3/);
    });

    it('counts only pending and approved Holiday requests toward the limit', () => {
      const list = [
        req({ leaveType: 'Holiday', status: 'Approved' }),
        req({ leaveType: 'Holiday', status: 'Pending' }),
        req({ leaveType: 'Holiday', status: 'Rejected' }),
        req({ leaveType: 'Holiday', status: 'Cancelled' }),
        req({ leaveType: 'Earned', status: 'Approved' }),
      ];
      assert.equal(activeHolidayRequests(list).length, 2);
    });
  });
});
