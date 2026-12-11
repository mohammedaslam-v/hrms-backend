import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BankChangeRecord, BankDetailsRecord, NewBankChange } from './bank-account.model';
import type { IBankAccountRepository } from './bank-account.repository.interface';
import { BankAccountService } from './bank-account.service';

const ADMIN = 1;
const OTHER_ADMIN = 2;
const STAFF = 3;
const EMP = 10;

/** Made-up numbers only: never real or published test accounts. */
const OLD_ACCOUNT = '111122223333';
const NEW_ACCOUNT = '444455556666';

function createHarness(opts: { mail?: boolean; failMail?: boolean } = {}) {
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

  const repo: IBankAccountRepository = {
    findBankDetails: async (id) => (id === EMP ? { ...details } : null),
    applyChange: async (_record, next, change) => {
      details.bankName = next.bankName;
      details.accountNo = next.accountNo;
      details.ifscCode = next.ifscCode;
      if (!change) return null;
      fundAccountCleared++;
      const id = changes.length + 1;
      changes.push({ ...change, id, at: now, approvedBy: null, approvedAt: null });
      return id;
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
    verify: async (challengeId: string, code: string) => {
      if (challengeId === 'ch_admin' && code === '123456') return ADMIN;
      if (challengeId === 'ch_other' && code === '654321') return OTHER_ADMIN;
      throw Object.assign(new Error('That code is not valid or has expired.'), { statusCode: 401 });
    },
  };
  const authService = {
    getCurrentEmployee: async (id: number) => ({
      fullName: `Admin ${id}`,
      tiers: id === ADMIN || id === OTHER_ADMIN ? ['admin', 'employee'] : ['employee'],
    }),
  };

  const service = new BankAccountService(repo, authService as never, otpService as never, {
    waitHours: WAIT,
    alertEmails: ['hr@example.invalid'],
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
    audits,
    mails,
    advanceHours: (h: number) => {
      now += h;
    },
    fundAccountCleared: () => fundAccountCleared,
  };
}

const NEW = { bankName: 'New Bank', accountNo: NEW_ACCOUNT, ifscCode: 'WXYZ0000002' };

test('only admins with their own OTP can change bank details', async () => {
  const h = createHarness();
  await assert.rejects(h.service.change(STAFF, EMP, { ...NEW, challengeId: 'ch_admin', otp: '123456' }), (e: { statusCode?: number }) => e.statusCode === 403);
  await assert.rejects(h.service.change(0, EMP, NEW), (e: { statusCode?: number }) => e.statusCode === 401);
  await assert.rejects(h.service.change(ADMIN, EMP, NEW), (e: { statusCode?: number }) => e.statusCode === 400);
  await assert.rejects(h.service.change(ADMIN, EMP, { ...NEW, challengeId: 'ch_admin', otp: '000000' }), (e: { statusCode?: number }) => e.statusCode === 401);
  // Another admin's code does not authorise this admin.
  await assert.rejects(h.service.change(ADMIN, EMP, { ...NEW, challengeId: 'ch_other', otp: '654321' }), (e: { statusCode?: number }) => e.statusCode === 401);
  assert.equal(h.details.accountNo, OLD_ACCOUNT);
  assert.equal(h.changes.length, 0);
});

test('a change is saved, recorded with last four digits only, emailed, and put on hold', async () => {
  const h = createHarness();
  const view = await h.service.change(ADMIN, EMP, { ...NEW, challengeId: 'ch_admin', otp: '123456' });

  assert.equal(h.details.accountNo, NEW_ACCOUNT);
  assert.equal(h.fundAccountCleared(), 1);
  assert.equal(view.accountNoMasked, 'XXXX 6666');
  assert.equal(view.latestChange?.onHold, true);
  assert.equal(view.latestChange?.canApprove, false, 'the maker cannot approve');

  const audit = h.audits.find((a) => a.action === 'bank.changed');
  assert.ok(audit);
  const auditText = JSON.stringify(audit);
  assert.ok(!auditText.includes(OLD_ACCOUNT) && !auditText.includes(NEW_ACCOUNT), 'no full numbers in the audit');
  assert.match(auditText, /"oldLast4":"3333"/);
  assert.match(auditText, /"newLast4":"6666"/);

  assert.deepEqual(h.mails.map((m) => m.to).sort(), ['hr@example.invalid', 'person@example.invalid']);
  for (const m of h.mails) {
    assert.ok(!m.text.includes(NEW_ACCOUNT) && !m.html.includes(NEW_ACCOUNT), 'no full number in emails');
    assert.match(m.text, /ending 6666/);
  }

  await assert.rejects(h.service.assertPayable(EMP), (e: { statusCode?: number }) => e.statusCode === 409);
});

test('the hold ends after the wait', async () => {
  const h = createHarness();
  await h.service.change(ADMIN, EMP, { ...NEW, challengeId: 'ch_admin', otp: '123456' });
  h.advanceHours(47);
  await assert.rejects(h.service.assertPayable(EMP));
  h.advanceHours(1);
  await h.service.assertPayable(EMP);
});

test('a second admin with their own OTP can approve early; the maker cannot', async () => {
  const h = createHarness();
  await h.service.change(ADMIN, EMP, { ...NEW, challengeId: 'ch_admin', otp: '123456' });

  await assert.rejects(h.service.approve(ADMIN, EMP, { challengeId: 'ch_admin', otp: '123456' }), (e: { statusCode?: number }) => e.statusCode === 403);
  await assert.rejects(h.service.approve(STAFF, EMP, { challengeId: 'ch_other', otp: '654321' }), (e: { statusCode?: number }) => e.statusCode === 403);
  await assert.rejects(h.service.approve(OTHER_ADMIN, EMP, { challengeId: 'ch_admin', otp: '123456' }), (e: { statusCode?: number }) => e.statusCode === 401);

  const other = await h.service.getForAdmin(OTHER_ADMIN, EMP);
  assert.equal(other.latestChange?.canApprove, true);

  const view = await h.service.approve(OTHER_ADMIN, EMP, { challengeId: 'ch_other', otp: '654321' });
  assert.equal(view.latestChange?.onHold, false);
  assert.equal(view.latestChange?.approvedByName, 'Admin 2');
  await h.service.assertPayable(EMP);
  assert.ok(h.audits.some((a) => a.action === 'bank.change_approved' && a.actor === OTHER_ADMIN));

  await assert.rejects(h.service.approve(OTHER_ADMIN, EMP, { challengeId: 'ch_other', otp: '654321' }), (e: { statusCode?: number }) => e.statusCode === 400);
});

test('a bank-name spelling fix needs the OTP but does not start a wait or send alerts', async () => {
  const h = createHarness();
  await assert.rejects(
    h.service.change(ADMIN, EMP, { bankName: 'Old Bank', accountNo: OLD_ACCOUNT, ifscCode: 'ABCD0000001', challengeId: 'ch_admin', otp: '123456' }),
    (e: { statusCode?: number }) => e.statusCode === 400,
  );
  const view = await h.service.change(ADMIN, EMP, {
    bankName: 'Old Bank Ltd',
    accountNo: OLD_ACCOUNT,
    ifscCode: 'abcd0000001',
    challengeId: 'ch_admin',
    otp: '123456',
  });
  assert.equal(view.bankName, 'Old Bank Ltd');
  assert.equal(view.latestChange, null);
  assert.equal(h.changes.length, 0);
  assert.equal(h.fundAccountCleared(), 0);
  assert.equal(h.mails.length, 0);
  assert.ok(h.audits.some((a) => a.action === 'bank.name_corrected'));
  await h.service.assertPayable(EMP);
});

test('a mail outage does not undo the change or its hold', async () => {
  const h = createHarness({ failMail: true });
  await h.service.change(ADMIN, EMP, { ...NEW, challengeId: 'ch_admin', otp: '123456' });
  assert.equal(h.details.accountNo, NEW_ACCOUNT);
  await assert.rejects(h.service.assertPayable(EMP));

  const quiet = createHarness({ mail: false });
  await quiet.service.change(ADMIN, EMP, { ...NEW, challengeId: 'ch_admin', otp: '123456' });
  await assert.rejects(quiet.service.assertPayable(EMP));
});

test('reveal is admin-only and logged without the number', async () => {
  const h = createHarness();
  await assert.rejects(h.service.reveal(STAFF, EMP), (e: { statusCode?: number }) => e.statusCode === 403);
  assert.deepEqual(await h.service.reveal(ADMIN, EMP), { accountNo: OLD_ACCOUNT });
  const audit = h.audits.find((a) => a.action === 'bank.revealed');
  assert.ok(audit && !JSON.stringify(audit).includes(OLD_ACCOUNT));
  await assert.rejects(h.service.getForAdmin(STAFF, EMP), (e: { statusCode?: number }) => e.statusCode === 403);
});
