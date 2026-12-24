import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IAuthService } from '../auth/auth.service.interface';
import type { CompensationRecord } from '../compensation/compensation.model';
import type { ICompensationService } from '../compensation/compensation.service.interface';
import type { IClock } from '../../shared/clock';
import type { SalarySetupEmployee } from './salary-setup.model';
import type { ISalarySetupRepository } from './salary-setup.repository.interface';
import { SalarySetupService } from './salary-setup.service';

const ADMIN = 1;
const STAFF = 2;
const OTHER = 3;
const CONTRACTOR = 4;
const TODAY = '2026-12-16';

const employee = (id: number): SalarySetupEmployee => ({
  employeeId: id,
  employeeCode: `E${id}`,
  fullName: `Person ${id}`,
  designation: null,
  department: 'Tech',
  category: null,
  workState: 'Karnataka',
  dateOfJoining: '2025-01-01',
  isContractor: id === CONTRACTOR,
});

const revision = (over: Partial<CompensationRecord>): CompensationRecord => ({
  id: 1,
  employeeId: STAFF,
  effectiveFrom: '2026-04-01',
  ctc: 600000,
  variablePay: 0,
  bonus: 0,
  esopUnits: 40,
  esopVestedPct: 25,
  revisionNote: null,
  createdAt: '2026-04-01',
  components: null,
  ...over,
});

function harness(history: CompensationRecord[] = []) {
  const written: Array<Omit<CompensationRecord, 'id' | 'createdAt'>> = [];
  const repo: ISalarySetupRepository = {
    findCurrentEmployees: async () => [employee(ADMIN), employee(STAFF), employee(OTHER), employee(CONTRACTOR)],
    findPanStatuses: async () => [],
    setPanStatus: async () => {},
  };
  const comp = {
    getHistoryForMany: async (ids: number[]) =>
      new Map(ids.map((id) => [id, history.filter((h) => h.employeeId === id)] as const).filter(([, h]) => h.length)),
    recordRevision: async (record: Omit<CompensationRecord, 'id' | 'createdAt'>) => {
      written.push(record);
      return { ...record, id: written.length, createdAt: TODAY };
    },
  } as unknown as ICompensationService;
  const auth = {
    getCurrentEmployee: async (id: number) => ({ tiers: id === ADMIN ? ['admin', 'employee'] : ['employee'] }),
  } as unknown as IAuthService;
  const clock: IClock = { today: async () => TODAY };
  return { service: new SalarySetupService(repo, comp, auth, clock), written };
}

test('only admins can list or save', async () => {
  const { service } = harness();
  await assert.rejects(service.list(STAFF), /administrators/);
  await assert.rejects(service.save(STAFF, [{ employeeId: OTHER, effectiveFrom: TODAY, ctc: 500000 }]), /administrators/);
});

test('list prefills with the latest revision, even one dated ahead', async () => {
  const { service } = harness([
    revision({ effectiveFrom: '2026-04-01', ctc: 600000 }),
    revision({ id: 2, effectiveFrom: '2027-01-01', ctc: 720000 }),
  ]);
  const view = await service.list(ADMIN);
  const row = view.rows.find((r) => r.employeeId === STAFF);
  assert.equal(row?.current?.ctc, 720000);
  assert.equal(row?.current?.startsLater, true);
  assert.equal(view.rows.find((r) => r.employeeId === OTHER)?.current, null);
});

test('each row stands alone: a bad row does not stop the good ones', async () => {
  const { service, written } = harness();
  const results = await service.save(ADMIN, [
    { employeeId: STAFF, effectiveFrom: '2027-01-01', ctc: 700000 },
    { employeeId: OTHER, effectiveFrom: '2027-01-01', ctc: -5 },
  ]);
  assert.deepEqual(results.map((r) => r.ok), [true, false]);
  assert.equal(written.length, 1);
  assert.equal(written[0].isPlaceholder, false);
});

test('an admin cannot set their own salary, an unknown person is refused, duplicates are refused', async () => {
  const { service, written } = harness();
  const results = await service.save(ADMIN, [
    { employeeId: ADMIN, effectiveFrom: TODAY, ctc: 900000 },
    { employeeId: 999, effectiveFrom: TODAY, ctc: 900000 },
    { employeeId: STAFF, effectiveFrom: TODAY, ctc: 900000 },
    { employeeId: STAFF, effectiveFrom: TODAY, ctc: 950000 },
  ]);
  assert.deepEqual(results.map((r) => r.ok), [false, false, true, false]);
  assert.match(results[0].error ?? '', /own salary/);
  assert.equal(written.length, 1);
});

test('ESOPs are carried over from the revision in force on the new date', async () => {
  const { service, written } = harness([revision({ esopUnits: 40, esopVestedPct: 25 })]);
  await service.save(ADMIN, [{ employeeId: STAFF, effectiveFrom: '2027-01-01', ctc: 800000 }]);
  assert.equal(written[0].esopUnits, 40);
  assert.equal(written[0].esopVestedPct, 25);
});

test('an empty save is refused', async () => {
  const { service } = harness();
  await assert.rejects(service.save(ADMIN, []), /Nothing to save/);
});

test('a contractor never gets a Basic/HRA/PF split stored, even if one is sent', async () => {
  const { service, written } = harness();
  const split = {
    basicM: 20000, hraM: 8000, specialM: 19600, employerPfM: 2400,
    gratuityM: 0, employeePfM: 2400, professionalTaxM: 200,
  };
  const results = await service.save(ADMIN, [
    { employeeId: CONTRACTOR, effectiveFrom: '2027-01-01', ctc: 600000, components: split },
    { employeeId: STAFF, effectiveFrom: '2027-01-01', ctc: 600000, components: split },
  ]);
  assert.deepEqual(results.map((r) => r.ok), [true, true]);
  assert.equal(written[0].components, null);
  assert.deepEqual(written[1].components, split);
});
