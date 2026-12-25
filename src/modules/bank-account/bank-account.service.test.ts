import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
  BankChangeRecord,
  BankDetailsRecord,
  BankRequestRecord,
  NewBankChange,
  NewBankRequest,
} from './bank-account.model';
import type { IBankAccountRepository } from './bank-account.repository.interface';
import { BankAccountService } from './bank-account.service';

const ADMIN = 1;
const OTHER_ADMIN = 2;
const STAFF = 3;
const THIRD_ADMIN = 4;
const EMP = 10;

/** Made-up numbers only: never real or published test accounts. */
const OLD_ACCOUNT = '111122223333';
const NEW_ACCOUNT = '444455556666';

/** 10 Dec, outside the day 1–6 lock; tests move it into the lock where needed. */
const OPEN_DAY = new Date('2026-12-10T06:00:00Z');

function createHarness(opts: { mail?: boolean; failMail?: boolean; today?: Date } = {}) {
  let today = opts.today ?? OPEN_DAY;
  let now = 1_000; // hours, a fake DB clock
  const details: BankDetailsRecord = {
    employeeId: EMP,
    employeeCode: 'BMB010',
    fullName: 'Test Person',
    workEmail: 'person@example.invalid',
    adminId: 77,
    bankName: 'Old Bank',
    accountNo: OLD_ACCOUNT,
    ifscCode: 'ABCD0000001',
  };
  const changes: (NewBankChange & { id: number; at: number; approvedBy: number | null; approvedAt: number | null })[] = [];
  const audits: { actor: number; action: string; after: unknown }[] = [];
  const mails: { to: string; subject: string; text: string; html: string }[] = [];
  let fundAccountCleared = 0;
  const WAIT = 48;
  const requests: (BankRequestRecord & { enc: string })[] = [];
  const name = (id: number | null) => (id === null ? null : id === EMP ? 'Test Person' : `Admin ${id}`);

  const toRecord = (c: (typeof changes)[number]): BankChangeRecord => ({
    id: c.id,
    employeeId: c.employeeId,
    changedBy: c.changedBy,
    changedByName: `Admin ${c.changedBy}`,
    changedAt: `T${c.at}`,
    oldBankName: c.oldBankName,
    newBankName: c.newBankName,
    oldLast4: c.oldLast4,
    newLast4: c.newLast4,
    oldIfsc: c.oldIfsc,
    newIfsc: c.newIfsc,
    approvedBy: c.approvedBy,
    approvedByName: c.approvedBy ? `Admin ${c.approvedBy}` : null,
    approvedAt: c.approvedAt === null ? null : `T${c.approvedAt}`,
    holdUntil: `T${c.at + WAIT}`,
    onHold: c.approvedAt === null && now < c.at + WAIT,
  });

  const apply = (
    next: { bankName: string; accountNo: string; ifscCode: string },
    change: NewBankChange | null,
    approvedBy: number | null,
  ): number | null => {
    details.bankName = next.bankName;
    details.accountNo = next.accountNo;
    details.ifscCode = next.ifscCode;
    if (!change) return null;
    fundAccountCleared++;
    const id = changes.length + 1;
    changes.push({ ...change, id, at: now, approvedBy, approvedAt: approvedBy === null ? null : now });
    return id;
  };

  const repo: IBankAccountRepository = {
    findBankDetails: async (id) => (id === EMP ? { ...details } : null),
    applyChange: async (_record, next, change) => apply(next, change, null),
    createRequest: async (r: NewBankRequest) => {
      const id = requests.length + 1;
      requests.push({
        id,
        employeeId: r.employeeId,
        employeeName: 'Test Person',
        employeeCode: 'BMB010',
        department: 'Ops',
        source: r.source,
        requestedBy: r.requestedBy,
        requestedByName: name(r.requestedBy),
        requestedAt: `T${now}`,
        status: 'pending',
        oldBankName: r.oldBankName,
        oldLast4: r.oldLast4,
        oldIfsc: r.oldIfsc,
        newBankName: r.newBankName,
        newLast4: r.newLast4,
        newIfsc: r.newIfsc,
        approvalsNeeded: r.approvalsNeeded,
        firstApprovedBy: null,
        firstApprovedByName: null,
        firstApprovedAt: null,
        finalApprovedBy: null,
        finalApprovedByName: null,
        finalApprovedAt: null,
        rejectedBy: null,
        rejectedByName: null,
        rejectedAt: null,
        rejectReason: null,
        enc: `enc(${r.newAccountNo})`,
      });
      return id;
    },
    findRequest: async (id) => {
      const r = requests.find((x) => x.id === id);
      return r ? { ...r } : null;
    },
    findLatestRequest: async (employeeId) => {
      const mine = requests.filter((r) => r.employeeId === employeeId);
      const open = mine.filter((r) => r.status === 'pending');
      const r = open[open.length - 1] ?? mine[mine.length - 1];
      return r ? { ...r } : null;
    },
    listRequests: async ({ status }) => requests.filter((r) => !status || r.status === status).map((r) => ({ ...r })),
    recordFirstApproval: async (id, approver) => {
      const r = requests.find((x) => x.id === id);
      if (!r || r.status !== 'pending' || r.approvalsNeeded < 2 || r.firstApprovedBy !== null) return false;
      if (r.requestedBy === approver || r.employeeId === approver) return false;
      r.firstApprovedBy = approver;
      r.firstApprovedByName = name(approver);
      r.firstApprovedAt = `T${now}`;
      return true;
    },
    completeRequest: async (req, approver, _record, change) => {
      const r = requests.find((x) => x.id === req.id);
      if (!r || r.status !== 'pending') return null;
      if (r.requestedBy === approver || r.employeeId === approver) return null;
      if (r.approvalsNeeded > 1 && (r.firstApprovedBy === null || r.firstApprovedBy === approver)) return null;
      r.status = 'approved';
      r.finalApprovedBy = approver;
      r.finalApprovedByName = name(approver);
      r.finalApprovedAt = `T${now}`;
      const accountNo = r.enc.slice(4, -1);
      return { changeId: apply({ bankName: r.newBankName, accountNo, ifscCode: r.newIfsc }, change, approver) };
    },
    rejectRequest: async (id, by, reason) => {
      const r = requests.find((x) => x.id === id);
      if (!r || r.status !== 'pending') return false;
      Object.assign(r, { status: 'rejected', rejectedBy: by, rejectedByName: name(by), rejectedAt: `T${now}`, rejectReason: reason });
      return true;
    },
    cancelRequest: async (id, by) => {
      const r = requests.find((x) => x.id === id);
      if (!r || r.status !== 'pending' || r.requestedBy !== by) return false;
      r.status = 'cancelled';
      return true;
    },
    findLatestChanges: async (ids) => {
      const out = new Map<number, BankChangeRecord>();
      for (const c of changes) if (ids.includes(c.employeeId)) out.set(c.employeeId, toRecord(c));
      return out;
    },
    findHistory: async (id, _w, limit) =>
      changes.filter((c) => c.employeeId === id).reverse().slice(0, limit).map(toRecord),
    approveChange: async (changeId, approverId) => {
      const c = changes.find((x) => x.id === changeId);
      if (!c || c.approvedAt !== null || c.changedBy === approverId || now >= c.at + WAIT) return false;
      c.approvedBy = approverId;
      c.approvedAt = now;
      return true;
    },
    recordAudit: async (actor, action, _id, after) => {
      audits.push({ actor, action, after });
    },
  };

  const otpService = {
    issue: async (id: number, to: string) => ({ challengeId: `ch_for_${id}`, sentTo: to }),
    verify: async (challengeId: string, code: string) => {
      if (challengeId === 'ch_admin' && code === '123456') return ADMIN;
      if (challengeId === 'ch_other' && code === '654321') return OTHER_ADMIN;
      if (challengeId === 'ch_third' && code === '111111') return THIRD_ADMIN;
      if (challengeId === 'ch_emp' && code === '222222') return EMP;
      throw Object.assign(new Error('That code is not valid or has expired.'), { statusCode: 401 });
    },
  };
  const authService = {
    getCurrentEmployee: async (id: number) => ({
      fullName: `Admin ${id}`,
      tiers: id === ADMIN || id === OTHER_ADMIN || id === THIRD_ADMIN ? ['admin', 'employee'] : ['employee'],
    }),
  };

  const service = new BankAccountService(repo, authService as never, otpService as never, {
    waitHours: WAIT,
    alertEmails: ['hr@example.invalid'],
    now: () => today,
    sendMail:
      opts.mail === false
        ? null
        : async (m) => {
            if (opts.failMail) throw new Error('provider down');
            mails.push(m as never);
          },
  });

  return {
    service,
    details,
    changes,
    requests,
    audits,
    setToday: (d: Date) => {
      today = d;
    },
    /** An old-style change logged before requests existed, still on its 48-hour hold. */
    seedLegacyChange: () => {
      apply({ bankName: 'Legacy Bank', accountNo: NEW_ACCOUNT, ifscCode: 'WXYZ0000002' }, {
        employeeId: EMP,
        changedBy: ADMIN,
        oldBankName: 'Old Bank',
        newBankName: 'Legacy Bank',
        oldLast4: '3333',
        newLast4: '6666',
        oldIfsc: 'ABCD0000001',
        newIfsc: 'WXYZ0000002',
      }, null);
    },
    mails,
    advanceHours: (h: number) => {
      now += h;
    },
    fundAccountCleared: () => fundAccountCleared,
  };
}

const NEW = { bankName: 'New Bank', accountNo: NEW_ACCOUNT, ifscCode: 'WXYZ0000002' };
const ADMIN_CODE = { challengeId: 'ch_admin', otp: '123456' };
const OTHER_CODE = { challengeId: 'ch_other', otp: '654321' };
const THIRD_CODE = { challengeId: 'ch_third', otp: '111111' };
const EMP_CODE = { challengeId: 'ch_emp', otp: '222222' };
const status = (n: number) => (e: { statusCode?: number }) => e.statusCode === n;

test('only admins with their own OTP can enter a change for someone', async () => {
  const h = createHarness();
  await assert.rejects(h.service.change(STAFF, EMP, { ...NEW, ...ADMIN_CODE }), status(403));
  await assert.rejects(h.service.change(0, EMP, NEW), status(401));
  await assert.rejects(h.service.change(ADMIN, EMP, NEW), status(400));
  await assert.rejects(h.service.change(ADMIN, EMP, { ...NEW, challengeId: 'ch_admin', otp: '000000' }), status(401));
  // Another admin's code does not authorise this admin.
  await assert.rejects(h.service.change(ADMIN, EMP, { ...NEW, ...OTHER_CODE }), status(401));
  // An admin's own account goes through the employee route.
  await assert.rejects(h.service.change(ADMIN, ADMIN, { ...NEW, ...ADMIN_CODE }), status(403));
  assert.equal(h.details.accountNo, OLD_ACCOUNT);
  assert.equal(h.requests.length, 0);
});

test('an admin-entered change waits for two other admins, then applies at once', async () => {
  const h = createHarness();
  const view = await h.service.change(ADMIN, EMP, { ...NEW, ...ADMIN_CODE });

  // Nothing changed yet: only a request exists.
  assert.equal(h.details.accountNo, OLD_ACCOUNT);
  assert.equal(h.changes.length, 0);
  assert.equal(view.pendingRequest?.approvalsNeeded, 2);
  assert.equal(view.pendingRequest?.canApprove, false, 'the maker cannot approve');
  assert.ok(!JSON.stringify(view).includes(NEW_ACCOUNT), 'no full number goes to the screen');

  // The maker cannot approve; a non-admin cannot either.
  const id = view.pendingRequest!.requestId;
  await assert.rejects(h.service.approveRequest(ADMIN, id, ADMIN_CODE), status(403));
  await assert.rejects(h.service.approveRequest(STAFF, id, EMP_CODE), status(403));

  // First approval: still nothing applied.
  const first = await h.service.approveRequest(OTHER_ADMIN, id, OTHER_CODE);
  assert.equal(first.status, 'pending');
  assert.equal(first.approvals.length, 1);
  assert.equal(h.details.accountNo, OLD_ACCOUNT);
  // The same admin cannot give the second approval.
  await assert.rejects(h.service.approveRequest(OTHER_ADMIN, id, OTHER_CODE), status(403));

  // Second approval by a third admin applies it, payable straight away.
  const done = await h.service.approveRequest(THIRD_ADMIN, id, THIRD_CODE);
  assert.equal(done.status, 'approved');
  assert.deepEqual(done.approvals.map((a) => a.name), ['Admin 2', 'Admin 4']);
  assert.equal(h.details.accountNo, NEW_ACCOUNT);
  assert.equal(h.fundAccountCleared(), 1);
  await h.service.assertPayable(EMP);

  const audit = JSON.stringify(h.audits);
  assert.ok(!audit.includes(OLD_ACCOUNT) && !audit.includes(NEW_ACCOUNT), 'no full numbers in the audit');
  assert.ok(h.audits.some((a) => a.action === 'bank.change_requested'));
  assert.ok(h.audits.some((a) => a.action === 'bank.request_first_approval' && a.actor === OTHER_ADMIN));
  assert.ok(h.audits.some((a) => a.action === 'bank.changed' && a.actor === THIRD_ADMIN));

  for (const m of h.mails) {
    assert.ok(!m.text.includes(NEW_ACCOUNT) && !m.html.includes(NEW_ACCOUNT), 'no full number in emails');
  }
  assert.ok(h.mails.some((m) => /waiting for approval/.test(m.subject)));
  assert.ok(h.mails.some((m) => /was changed/.test(m.subject) && m.to === 'person@example.invalid'));
});

test('an employee asks for their own change; one admin approves it', async () => {
  const h = createHarness();
  const otp = await h.service.requestMyOtp(EMP, null);
  assert.equal(otp.sentTo, 'person@example.invalid');

  await assert.rejects(h.service.submitMine(EMP, NEW), status(400));
  const mine = await h.service.submitMine(EMP, { ...NEW, ...EMP_CODE });
  assert.equal(mine.request?.status, 'pending');
  assert.equal(mine.request?.approvalsNeeded, 1);
  assert.equal(mine.accountNoMasked, 'XXXX 3333', 'still the old account');

  // A second request while one waits is refused.
  await assert.rejects(h.service.submitMine(EMP, { ...NEW, accountNo: '777788889999', ...EMP_CODE }), status(409));

  assert.deepEqual(await h.service.countAwaitingMe(ADMIN), { count: 1 });
  const done = await h.service.approveRequest(ADMIN, mine.request!.requestId, ADMIN_CODE);
  assert.equal(done.status, 'approved');
  assert.equal(h.details.accountNo, NEW_ACCOUNT);
  assert.deepEqual(await h.service.countAwaitingMe(ADMIN), { count: 0 });
  await h.service.assertPayable(EMP);
});

test('employees cannot submit on the 1st to the 6th (India time)', async () => {
  // 6 Dec 23:00 IST is still locked; 7 Dec 00:30 IST is open.
  const h = createHarness({ today: new Date('2026-12-06T17:30:00Z') });
  const locked = await h.service.getMine(EMP);
  assert.ok(locked.lockedReason);
  await assert.rejects(h.service.submitMine(EMP, { ...NEW, ...EMP_CODE }), status(400));
  // Admins are not locked.
  await h.service.change(ADMIN, EMP, { ...NEW, ...ADMIN_CODE });

  const open = createHarness({ today: new Date('2026-12-06T19:00:00Z') });
  assert.equal((await open.service.getMine(EMP)).lockedReason, null);
  await open.service.submitMine(EMP, { ...NEW, ...EMP_CODE });
});

test('a rejection needs a reason and leaves the account alone; the requester can withdraw', async () => {
  const h = createHarness();
  const mine = await h.service.submitMine(EMP, { ...NEW, ...EMP_CODE });
  const id = mine.request!.requestId;
  await assert.rejects(h.service.rejectRequest(ADMIN, id, ' '), status(400));
  const rejected = await h.service.rejectRequest(ADMIN, id, 'Name on the account does not match');
  assert.equal(rejected.status, 'rejected');
  assert.equal(h.details.accountNo, OLD_ACCOUNT);
  assert.equal((await h.service.getMine(EMP)).request?.rejectReason, 'Name on the account does not match');
  assert.ok(h.mails.some((m) => /not approved/.test(m.subject)));
  await assert.rejects(h.service.approveRequest(OTHER_ADMIN, id, OTHER_CODE), status(403));

  const again = await h.service.submitMine(EMP, { ...NEW, ...EMP_CODE });
  await assert.rejects(h.service.cancelMine(EMP, 999), status(404));
  const withdrawn = await h.service.cancelMine(EMP, again.request!.requestId);
  assert.equal(withdrawn.request?.status, 'cancelled');
  assert.equal(h.details.accountNo, OLD_ACCOUNT);

  // An admin's own entry: they withdraw it, they cannot reject it.
  const view = await h.service.change(ADMIN, EMP, { ...NEW, ...ADMIN_CODE });
  await assert.rejects(h.service.rejectRequest(ADMIN, view.pendingRequest!.requestId, 'oops'), status(403));
  const cancelled = await h.service.cancelRequest(ADMIN, view.pendingRequest!.requestId);
  assert.equal(cancelled.status, 'cancelled');
});

test('a bank-name spelling fix by an admin is saved at once with no request or alerts', async () => {
  const h = createHarness();
  await assert.rejects(
    h.service.change(ADMIN, EMP, { bankName: 'Old Bank', accountNo: OLD_ACCOUNT, ifscCode: 'ABCD0000001', ...ADMIN_CODE }),
    status(400),
  );
  const view = await h.service.change(ADMIN, EMP, {
    bankName: 'Old Bank Ltd',
    accountNo: OLD_ACCOUNT,
    ifscCode: 'abcd0000001',
    ...ADMIN_CODE,
  });
  assert.equal(view.bankName, 'Old Bank Ltd');
  assert.equal(view.pendingRequest, null);
  assert.equal(h.requests.length, 0);
  assert.equal(h.fundAccountCleared(), 0);
  assert.equal(h.mails.length, 0);
  assert.ok(h.audits.some((a) => a.action === 'bank.name_corrected'));
});

test('a mail outage does not stop a request or its approval', async () => {
  const h = createHarness({ failMail: true });
  const mine = await h.service.submitMine(EMP, { ...NEW, ...EMP_CODE });
  await h.service.approveRequest(ADMIN, mine.request!.requestId, ADMIN_CODE);
  assert.equal(h.details.accountNo, NEW_ACCOUNT);

  const quiet = createHarness({ mail: false });
  const q = await quiet.service.submitMine(EMP, { ...NEW, ...EMP_CODE });
  await quiet.service.approveRequest(ADMIN, q.request!.requestId, ADMIN_CODE);
  assert.equal(quiet.details.accountNo, NEW_ACCOUNT);
});

test('older changes still on the 48-hour hold can be approved early by a second admin', async () => {
  const h = createHarness();
  h.seedLegacyChange();
  await assert.rejects(h.service.assertPayable(EMP), status(409));
  await assert.rejects(h.service.approve(ADMIN, EMP, ADMIN_CODE), status(403));
  const view = await h.service.approve(OTHER_ADMIN, EMP, OTHER_CODE);
  assert.equal(view.latestChange?.onHold, false);
  await h.service.assertPayable(EMP);

  const later = createHarness();
  later.seedLegacyChange();
  later.advanceHours(48);
  await later.service.assertPayable(EMP);
});

test('reveal is admin-only and logged without the number', async () => {
  const h = createHarness();
  await assert.rejects(h.service.reveal(STAFF, EMP), status(403));
  assert.deepEqual(await h.service.reveal(ADMIN, EMP), { accountNo: OLD_ACCOUNT });
  const audit = h.audits.find((a) => a.action === 'bank.revealed');
  assert.ok(audit && !JSON.stringify(audit).includes(OLD_ACCOUNT));
  await assert.rejects(h.service.getForAdmin(STAFF, EMP), status(403));
  await assert.rejects(h.service.listRequests(STAFF, 'pending'), status(403));
});
