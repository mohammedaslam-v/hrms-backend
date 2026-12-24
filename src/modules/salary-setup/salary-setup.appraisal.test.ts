import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IAuthService } from '../auth/auth.service.interface';
import type { CompensationRecord } from '../compensation/compensation.model';
import type { ICompensationService } from '../compensation/compensation.service.interface';
import type { IClock } from '../../shared/clock';
import { appraisalMonthRange, buildTimeline, cleanAppraisalInput } from './salary-setup.domain';
import type { SalarySetupEmployee } from './salary-setup.model';
import { SalarySetupService } from './salary-setup.service';

const ADMIN = 1;
const STAFF = 2;
const NEW_JOINER = 3;
const TODAY = '2026-12-24';

const rev = (effectiveFrom: string, ctc: number, over: Partial<CompensationRecord> = {}): CompensationRecord => ({
  id: ctc,
  employeeId: STAFF,
  effectiveFrom,
  ctc,
  variablePay: 50000,
  bonus: 0,
  esopUnits: 10,
  esopVestedPct: 50,
  revisionNote: null,
  createdAt: effectiveFrom,
  createdBy: ADMIN,
  ...over,
});

const employee = (id: number): SalarySetupEmployee => ({
  employeeId: id,
  employeeCode: `E${id}`,
  fullName: `Person ${id}`,
  designation: null,
  department: 'Tech',
  category: null,
  workState: 'Karnataka',
  dateOfJoining: '2025-01-01',
  isContractor: false,
});

function harness(history: CompensationRecord[]) {
  const store = [...history];
  const written: Array<Omit<CompensationRecord, 'id' | 'createdAt'>> = [];
  const comp = {
    getHistoryForMany: async (ids: number[]) =>
      new Map(ids.map((id) => [id, store.filter((h) => h.employeeId === id)] as const)),
    recordRevision: async (record: Omit<CompensationRecord, 'id' | 'createdAt'>, by: number) => {
      written.push(record);
      store.push({ ...record, id: 99, createdAt: TODAY, createdBy: by });
      return store[store.length - 1];
    },
  } as unknown as ICompensationService;
  const auth = {
    getCurrentEmployee: async (id: number) => ({ tiers: id === ADMIN ? ['admin', 'employee'] : ['employee'] }),
  } as unknown as IAuthService;
  const clock: IClock = { today: async () => TODAY };
  const repo = { findCurrentEmployees: async () => [employee(ADMIN), employee(STAFF), employee(NEW_JOINER)], findPanStatuses: async () => [], setPanStatus: async () => {} };
  return { service: new SalarySetupService(repo, comp, auth, clock), written };
}

test('an appraisal may start from last month up to a year ahead, always on the 1st', () => {
  assert.deepEqual(appraisalMonthRange(TODAY), { earliestMonth: '2026-11', latestMonth: '2027-12' });
  const ok = cleanAppraisalInput({ employeeId: STAFF, effectiveMonth: '2027-01', newCtc: 660000 }, TODAY);
  assert.deepEqual(ok, { ok: true, value: { employeeId: STAFF, effectiveFrom: '2027-01-01', newCtc: 660000, note: null } });
  assert.equal(cleanAppraisalInput({ employeeId: STAFF, effectiveMonth: '2026-10', newCtc: 660000 }, TODAY).ok, false);
  assert.equal(cleanAppraisalInput({ employeeId: STAFF, effectiveMonth: '2028-01', newCtc: 660000 }, TODAY).ok, false);
  assert.equal(cleanAppraisalInput({ employeeId: STAFF, effectiveMonth: '2027-01', newCtc: 0 }, TODAY).ok, false);
});

test('saving records a marked appraisal from the 1st, carrying variable pay and ESOPs over', async () => {
  const { service, written } = harness([rev('2026-04-01', 600000)]);
  const row = await service.saveAppraisal(ADMIN, { employeeId: STAFF, effectiveMonth: '2027-01', newCtc: 660000, note: 'Annual' });
  assert.equal(written.length, 1);
  assert.equal(written[0].revisionKind, 'appraisal');
  assert.equal(written[0].effectiveFrom, '2027-01-01');
  assert.equal(written[0].variablePay, 50000);
  assert.equal(written[0].esopUnits, 10);
  assert.equal(written[0].components, null);
  assert.equal(row.timeline[0].kind, 'appraisal');
  assert.equal(row.timeline[0].increasePct, 10);
  assert.equal(row.timeline[0].startsLater, true);
  assert.equal(row.currentCtc, 600000); // not started yet
  // Saved for a future month: upcoming, not the "last appraisal" yet.
  assert.equal(row.lastAppraisal, null);
  assert.deepEqual(row.upcomingAppraisal, { effectiveFrom: '2027-01-01', increasePct: 10 });
  assert.equal(row.appraisalCount, 0);
});

test('refused: own appraisal, non-admin, no pay on record, unchanged CTC', async () => {
  const { service } = harness([rev('2026-04-01', 600000)]);
  await assert.rejects(service.saveAppraisal(ADMIN, { employeeId: ADMIN, effectiveMonth: '2027-01', newCtc: 900000 }), /own appraisal/);
  await assert.rejects(service.saveAppraisal(STAFF, { employeeId: STAFF, effectiveMonth: '2027-01', newCtc: 900000 }), /administrators/);
  await assert.rejects(service.saveAppraisal(ADMIN, { employeeId: NEW_JOINER, effectiveMonth: '2027-01', newCtc: 900000 }), /Salary setup/);
  await assert.rejects(service.saveAppraisal(ADMIN, { employeeId: STAFF, effectiveMonth: '2027-01', newCtc: 600000 }), /same as their current/);
});

test('the timeline labels joining, updates and appraisals, newest first, with who entered them', () => {
  const timeline = buildTimeline(
    [
      rev('2026-01-01', 500000),
      rev('2026-04-01', 550000, { revisionNote: 'Correction' }),
      rev('2027-01-01', 605000, { revisionKind: 'appraisal' }),
    ],
    TODAY,
    (id) => (id === ADMIN ? 'Admin One' : null),
  );
  assert.deepEqual(timeline.map((t) => t.kind), ['appraisal', 'revision', 'joining']);
  assert.equal(timeline[0].previousCtc, 550000);
  assert.equal(timeline[0].increasePct, 10);
  assert.equal(timeline[2].previousCtc, null);
  assert.equal(timeline[0].enteredBy, 'Admin One');
});

test('an appraisal becomes the last appraisal once its date arrives', async () => {
  const { service } = harness([
    rev('2026-04-01', 600000),
    rev('2026-12-01', 660000, { revisionKind: 'appraisal' }),
    rev('2027-04-01', 726000, { revisionKind: 'appraisal' }),
  ]);
  const view = await service.listAppraisals(ADMIN);
  const row = view.rows.find((r) => r.employeeId === STAFF)!;
  assert.deepEqual(row.lastAppraisal, { effectiveFrom: '2026-12-01', increasePct: 10 });
  assert.deepEqual(row.upcomingAppraisal, { effectiveFrom: '2027-04-01', increasePct: 10 });
  assert.equal(row.appraisalCount, 1);
  assert.equal(row.currentCtc, 660000);
});
