import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IAuthService } from '../auth/auth.service.interface';
import type { ICompensationService } from '../compensation/compensation.service.interface';
import type { IClock } from '../../shared/clock';
import type { PanStatus } from '../salary/salary.domain';
import type { PanStatusRow } from './salary-setup.model';
import { SalarySetupService } from './salary-setup.service';

const ADMIN = 1;
const STAFF = 2;
const LEAVER = 9;

const row = (id: number): PanStatusRow => ({
  employeeId: id,
  employeeCode: `E${id}`,
  fullName: `Person ${id}`,
  designation: null,
  department: null,
  category: null,
  isContractor: false,
  pan: 'ABCDE1234F',
  hasValidPan: true,
  panStatus: null,
  checkedAt: null,
  checkedBy: null,
  higherTds: null,
});

function harness() {
  const saved: Array<{ id: number; status: PanStatus | null; by: number }> = [];
  const repo = {
    findCurrentEmployees: async () => [],
    findPanStatuses: async (_today: string, id?: number) =>
      id ? (id === LEAVER ? [row(LEAVER)] : []) : [row(ADMIN), row(STAFF)],
    setPanStatus: async (id: number, status: PanStatus | null, by: number) => {
      saved.push({ id, status, by });
    },
  };
  const auth = {
    getCurrentEmployee: async (id: number) => ({ tiers: id === ADMIN ? ['admin', 'employee'] : ['employee'] }),
  } as unknown as IAuthService;
  const clock: IClock = { today: async () => '2026-12-24' };
  return { service: new SalarySetupService(repo, {} as ICompensationService, auth, clock), saved };
}

test('admins mark PAN status; each row stands alone', async () => {
  const { service, saved } = harness();
  const results = await service.savePanStatuses(ADMIN, [
    { employeeId: STAFF, status: 'inoperative' },
    { employeeId: ADMIN, status: 'operative' },
    { employeeId: 404, status: 'operative' },
    { employeeId: LEAVER, status: null },
    { employeeId: STAFF, status: 'operative' },
    { employeeId: 3, status: 'linked' },
  ]);
  assert.deepEqual(results.map((r) => r.ok), [true, false, false, true, false, false]);
  assert.match(results[1].error ?? '', /own PAN/);
  assert.deepEqual(saved, [
    { id: STAFF, status: 'inoperative', by: ADMIN },
    { id: LEAVER, status: null, by: ADMIN },
  ]);
});

test('only admins can read or mark PAN status', async () => {
  const { service } = harness();
  await assert.rejects(service.listPanStatuses(STAFF), /administrators/);
  await assert.rejects(service.savePanStatuses(STAFF, [{ employeeId: ADMIN, status: 'operative' }]), /administrators/);
  await assert.rejects(service.listPanStatuses(ADMIN, 404), /not found/);
});
