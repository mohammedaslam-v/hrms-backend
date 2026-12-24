import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProfileService } from './profile.service';
import type { RejoinEmployeeDto } from './profile.model';

/** A service whose only real collaborators are the two the rejoin rules touch. */
function serviceFor(opts: { access?: string; dateOfLeaving?: string | null; dateOfJoining?: string }) {
  const calls: RejoinEmployeeDto[] = [];
  const repo = {
    findProfile: async () => ({
      dateOfJoining: opts.dateOfJoining ?? '2025-04-01',
      dateOfLeaving: opts.dateOfLeaving === undefined ? '2026-12-22' : opts.dateOfLeaving,
    }),
    rejoinEmployee: async (_id: number, dto: RejoinEmployeeDto) => {
      calls.push(dto);
    },
  };
  const access = { require: async () => opts.access ?? 'admin' };
  const none = {} as never;
  const service = new ProfileService(repo as never, access as never, none, none, none, none, none);
  return { service, calls };
}

test('a rejoin after a break takes the rejoin date as the new joining date', async () => {
  const { service, calls } = serviceFor({});
  const result = await service.rejoinEmployee(1, 2, { mode: 'new_stint', rejoinDate: '2027-01-05' });
  assert.equal(result.dateOfJoining, '2027-01-05');
  assert.equal(calls.length, 1);
});

test('a withdrawn exit keeps the original joining date', async () => {
  const { service } = serviceFor({ dateOfJoining: '2025-04-01' });
  const result = await service.rejoinEmployee(1, 2, { mode: 'withdrawn' });
  assert.equal(result.dateOfJoining, '2025-04-01');
});

test('a rejoin date on or before the leaving date is refused', async () => {
  const { service, calls } = serviceFor({ dateOfLeaving: '2026-12-22' });
  await assert.rejects(
    service.rejoinEmployee(1, 2, { mode: 'new_stint', rejoinDate: '2026-12-22' }),
    /must be after the last working day/,
  );
  assert.equal(calls.length, 0);
});

test('a new stint needs a rejoin date', async () => {
  const { service } = serviceFor({});
  await assert.rejects(service.rejoinEmployee(1, 2, { mode: 'new_stint' }), /Enter the date they rejoin/);
});

test('someone with no exit cannot be rejoined', async () => {
  const { service } = serviceFor({ dateOfLeaving: null });
  await assert.rejects(service.rejoinEmployee(1, 2, { mode: 'withdrawn' }), /no exit recorded/);
});

test('only an administrator can rejoin, and never themselves', async () => {
  await assert.rejects(serviceFor({ access: 'manager' }).service.rejoinEmployee(1, 2, { mode: 'withdrawn' }), /Only administrators/);
  await assert.rejects(serviceFor({}).service.rejoinEmployee(2, 2, { mode: 'withdrawn' }), /their own account/);
});
