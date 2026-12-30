import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { structure } from '../salary/salary.domain';
import {
  type PayrollAdjustment,
  type SlipInputs,
  type SlipStatus,
  computeSlip,
} from '../payroll/payroll.domain';
import type { PayrollRunRow, PayrollSlipRow } from '../payroll/payroll.repository.interface';
import type { PayoutRecord, PayoutStatus, SalaryPayoutSnapshot } from './payout.model';
import { PayoutService } from './payout.service';

const MONTH = '2026-11';
const MONTH_DATE = '2026-11-01';
const ADMIN = 1;
const OTHER_ADMIN = 2;
const STAFF = 3;
const EMP = 10;
const EMP2 = 11;
const WEBHOOK_SECRET = 'test_webhook_secret_only';

const baseInputs = (overrides: Partial<SlipInputs> = {}): SlipInputs => {
  const s = structure(600000);
  return {
    month: MONTH,
    isContractor: false,
    ctc: 600000,
    structure: s,
    hasComponents: false,
    professionalTax: 200,
    annualTaxableGross: s.grossA,
    attendanceLopDays: 0,
    arrears: 0,
    loanEmi: 0,
    ...overrides,
  };
};

function createHarness(opts: {
  runStatus?: 'open' | 'closed' | null;
  slipStatus?: SlipStatus | null;
  slipLopDays?: number;
  slipLopOverridden?: boolean;
  slipAdjustments?: PayrollAdjustment[];
  liveInputs?: SlipInputs;
  liveAdjustments?: PayrollAdjustment[];
  isPlaceholderPay?: boolean;
  webhookSecret?: string;
  lockDelayMs?: number;
  razorpayMode?: 'live' | 'test' | 'mock';
  testAccount?: boolean;
  failSnapshot?: boolean;
  /** Employees whose bank account is still waiting after a change. */
  bankOnHold?: number[];
  salaryPushEnabled?: boolean;
} = {}) {
  const run: PayrollRunRow | null =
    opts.runStatus === null
      ? null
      : {
          id: 99,
          month: MONTH,
          status: opts.runStatus ?? 'open',
          employeeCount: 2,
          totals: null,
          lastRefreshedAt: null,
          lastRefreshedByName: null,
          closedAt: null,
          closedByName: null,
        };

  const slipAdj: PayrollAdjustment[] = [
    ...(opts.slipAdjustments ?? []),
    ...(opts.slipLopOverridden
      ? [{ kind: 'lop_override' as const, lopDays: opts.slipLopDays ?? 0, reason: 'HR override' }]
      : []),
  ];

  const slips = new Map<number, PayrollSlipRow>();
  if (opts.slipStatus !== null) {
    const slipInputs = baseInputs({ attendanceLopDays: opts.slipLopDays ?? 0 });
    for (const empId of [EMP, EMP2]) {
      slips.set(empId, {
        id: empId * 100,
        employeeId: empId,
        month: MONTH,
        status: opts.slipStatus ?? 'draft',
        isContractor: false,
        computed: computeSlip(slipInputs, slipAdj),
        payoutId: null,
        computedAt: '2026-12-01 10:00:00',
        paidAt: null,
        hold: null,
      });
    }
  }

  let nextPayoutId = 1;
  const payouts = new Map<number, PayoutRecord>();
  const snapshots = new Map<number, SalaryPayoutSnapshot>();
  const audits: { actor: number; action: string; entityId: number | null; after: unknown }[] = [];
  let otpVerifyCalls = 0;

  // Simulates a MySQL row lock queue in memory so concurrent lockSlipForPayout calls serialize.
  let lockChain: Promise<void> = Promise.resolve();

  const payoutRepo = {
    findEmployeeBankMeta: async (employeeId: number) => ({
      employeeId,
      employeeCode: opts.testAccount ? `TEST${employeeId}` : `E${employeeId}`,
      fullName: `Employee ${employeeId}`,
      workEmail: `emp${employeeId}@example.com`,
      phone: '9999999999',
      bankName: 'Test Bank',
      accountNo: '000000000001',
      ifscCode: 'TEST0000001',
      razorpayContactId: `cont_${employeeId}`,
      razorpayFundAccountId: `fa_${employeeId}`,
    }),
    updateEmployeeRazorpayIds: async () => {},
    findActivePayout: async (_type: string, referenceId: string, employeeId: number) => {
      const list = [...payouts.values()].filter(
        (p) =>
          p.payoutType === 'salary' &&
          p.referenceId === referenceId &&
          p.employeeId === employeeId &&
          !['failed', 'reversed', 'rejected', 'cancelled'].includes(p.status),
      );
      return list.at(-1) ?? null;
    },
    createPayout: async (data: Omit<PayoutRecord, 'id' | 'createdAt' | 'updatedAt'>) => {
      const id = nextPayoutId++;
      const rec: PayoutRecord = {
        ...data,
        id,
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-01T10:00:00.000Z',
      };
      payouts.set(id, rec);
      return rec;
    },
    saveSalarySnapshot: async (id: number, snapshot: SalaryPayoutSnapshot) => {
      if (opts.failSnapshot) throw new Error('Connection lost');
      snapshots.set(id, snapshot);
    },
    updatePayoutRazorpayInfo: async (
      id: number,
      razorpayPayoutId: string,
      status: PayoutStatus,
      failureReason?: string | null,
      failureDescription?: string | null,
    ) => {
      const p = payouts.get(id);
      if (!p) return;
      p.razorpayPayoutId = razorpayPayoutId;
      p.status = status;
      p.failureReason = failureReason ?? null;
      p.failureDescription = failureDescription ?? null;
    },
    updatePayoutStatusByRazorpayId: async (
      razorpayPayoutId: string,
      status: PayoutStatus,
      utr?: string | null,
      failureReason?: string | null,
      failureDescription?: string | null,
    ) => {
      const p = [...payouts.values()].find((item) => item.razorpayPayoutId === razorpayPayoutId);
      if (!p) return null;
      p.status = status;
      if (utr) p.utr = utr;
      if (failureReason) p.failureReason = failureReason;
      if (failureDescription) p.failureDescription = failureDescription;
      return { ...p };
    },
    findPayoutByRazorpayId: async (razorpayPayoutId: string) => {
      const p = [...payouts.values()].find((item) => item.razorpayPayoutId === razorpayPayoutId);
      return p ? { ...p } : null;
    },
    findPayoutById: async (id: number) => {
      const p = payouts.get(id);
      return p ? { ...p } : null;
    },
    listPayoutsForMonth: async () => [...payouts.values()],
    updateLoanDisbursement: async () => {},
    findLoanById: async () => null,
  };

  const payrollRepo = {
    findRun: async () => run,
    findSlip: async (employeeId: number) => {
      const s = slips.get(employeeId);
      return s ? { ...s } : null;
    },
    adjustmentsFor: async () => opts.liveAdjustments ?? slipAdj,
    lockSlipForPayout: async (employeeId: number) => {
      let release!: () => void;
      const prev = lockChain;
      lockChain = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
      try {
        if (opts.lockDelayMs) {
          await new Promise((r) => setTimeout(r, opts.lockDelayMs));
        }
        if (!run) return { ok: false as const, reason: 'no_run' as const };
        if (run.status === 'closed') return { ok: false as const, reason: 'closed' as const };
        const s = slips.get(employeeId);
        if (!s) return { ok: false as const, reason: 'not_found' as const };
        if (s.status !== 'draft' && s.status !== 'failed') {
          return { ok: false as const, reason: 'not_payable' as const, status: s.status };
        }
        s.status = 'processing';
        return { ok: true as const, slip: { ...s } };
      } finally {
        release();
      }
    },
    releaseSlipLock: async (slipId: number, to: 'draft' | 'failed') => {
      const s = [...slips.values()].find((item) => item.id === slipId);
      if (!s || s.status !== 'processing') return false;
      s.status = to;
      return true;
    },
    linkSlipPayout: async (slipId: number, payoutId: number) => {
      for (const s of slips.values()) {
        if (s.id === slipId) s.payoutId = payoutId;
      }
    },
    markSlipPayoutOutcome: async (payoutId: number, outcome: 'paid' | 'failed') => {
      const s = [...slips.values()].find((item) => item.payoutId === payoutId);
      if (!s) return null;
      if (outcome === 'paid') {
        if (s.status === 'paid') return null;
        s.status = 'paid';
        s.paidAt = '2026-12-01 12:00:00';
      } else {
        if (s.status === 'failed') return null;
        s.status = 'failed';
      }
      return { slipId: s.id, employeeId: s.employeeId, month: s.month };
    },
    recordAudit: async (actor: number, action: string, _t: string, entityId: number | null, after: unknown) => {
      audits.push({ actor, action, entityId, after });
    },
  };

  const salaryService = {
    slipInputsFor: async () => ({
      inputs: opts.liveInputs ?? baseInputs({ attendanceLopDays: opts.slipLopDays ?? 0 }),
      isPlaceholderPay: opts.isPlaceholderPay ?? false,
    }),
  };

  const otpService = {
    verify: async (challengeId: string, code: string) => {
      otpVerifyCalls++;
      if (challengeId === 'ch_admin' && code === '123456') return ADMIN;
      if (challengeId === 'ch_other' && code === '654321') return OTHER_ADMIN;
      const err = new Error('That code is not valid or has expired.') as Error & { statusCode?: number };
      err.statusCode = 401;
      throw err;
    },
  };

  const authService = {
    getCurrentEmployee: async (id: number) => ({
      tiers: id === ADMIN || id === OTHER_ADMIN ? ['admin', 'employee'] : ['employee'],
    }),
  };

  const bankAccountService = {
    assertPayable: async (employeeId: number) => {
      if (opts.bankOnHold?.includes(employeeId)) {
        const err = new Error('Bank account was changed recently.') as Error & { statusCode?: number };
        err.statusCode = 409;
        throw err;
      }
    },
  };

  const service = new PayoutService(
    payoutRepo as never,
    salaryService as never,
    otpService as never,
    authService as never,
    undefined,
    payrollRepo as never,
    bankAccountService as never,
    {
      webhookSecret: opts.webhookSecret ?? WEBHOOK_SECRET,
      razorpayMode: opts.razorpayMode ?? 'mock',
      keysConfigured: true,
      salaryPushEnabled: opts.salaryPushEnabled ?? true,
    },
  );

  return {
    service,
    slips,
    payouts,
    snapshots,
    audits,
    getOtpVerifyCalls: () => otpVerifyCalls,
  };
}

function signWebhook(body: unknown, secret = WEBHOOK_SECRET): { rawBody: Buffer; signature: string; payload: any } {
  const rawBody = Buffer.from(JSON.stringify(body), 'utf8');
  const signature = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return { rawBody, signature, payload: (body as any).payload };
}

test('S3: non-admin, missing/invalid OTP, and cross-admin OTP are refused', async () => {
  const h = createHarness();

  await assert.rejects(
    h.service.pushSingleSalaryPayout(
      { employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_admin', otp: '123456' },
      STAFF,
    ),
    (err: { statusCode?: number }) => err.statusCode === 403,
  );

  await assert.rejects(
    h.service.pushSalaryPayouts(
      { month: MONTH_DATE, employeeIds: [EMP], challengeId: 'ch_admin', otp: '123456' },
      STAFF,
    ),
    (err: { statusCode?: number }) => err.statusCode === 403,
  );

  await assert.rejects(
    h.service.pushSingleSalaryPayout({ employeeId: EMP, month: MONTH_DATE }, ADMIN),
    (err: { statusCode?: number }) => err.statusCode === 400,
  );

  await assert.rejects(
    h.service.pushSingleSalaryPayout(
      { employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_admin', otp: '000000' },
      ADMIN,
    ),
    (err: { statusCode?: number }) => err.statusCode === 401,
  );

  await assert.rejects(
    h.service.pushSingleSalaryPayout(
      { employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_other', otp: '654321' },
      ADMIN,
    ),
    (err: { statusCode?: number }) => err.statusCode === 401,
  );

  await assert.rejects(
    h.service.pushSingleSalaryPayout(
      { employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_admin', otp: '123456' },
      0,
    ),
    (err: { statusCode?: number }) => err.statusCode === 401,
  );

  assert.equal(h.payouts.size, 0);
});

test('bulk push verifies one OTP for the whole batch and links payouts to slips', async () => {
  const h = createHarness();
  const res = await h.service.pushSalaryPayouts(
    { month: MONTH_DATE, employeeIds: [EMP, EMP2], challengeId: 'ch_admin', otp: '123456' },
    ADMIN,
  );

  assert.equal(h.getOtpVerifyCalls(), 1);
  assert.equal(res.totalSuccess, 2);
  assert.equal(res.totalFailed, 0);
  assert.equal(h.payouts.size, 2);
  assert.equal(h.slips.get(EMP)?.status, 'processing');
  assert.equal(h.slips.get(EMP)?.payoutId, 1);
  assert.equal(h.slips.get(EMP2)?.payoutId, 2);
});

test('stale slip block: refuses when inputs changed since last Refresh', async () => {
  const h = createHarness({
    slipLopDays: 0,
    liveInputs: baseInputs({ attendanceLopDays: 2 }),
  });

  await assert.rejects(
    h.service.pushSingleSalaryPayout(
      { employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_admin', otp: '123456' },
      ADMIN,
    ),
    /Changed since last Refresh\. Refresh the month first\./,
  );
  assert.equal(h.payouts.size, 0);
});

test('push refuses closed month, not calculated, on hold, paid, processing, and placeholder', async () => {
  await assert.rejects(
    createHarness({ runStatus: 'closed' }).service.pushSingleSalaryPayout(
      { employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_admin', otp: '123456' },
      ADMIN,
    ),
    /closed/,
  );

  await assert.rejects(
    createHarness({ runStatus: null, slipStatus: null }).service.pushSingleSalaryPayout(
      { employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_admin', otp: '123456' },
      ADMIN,
    ),
    /Refresh/,
  );

  for (const status of ['on_hold', 'paid', 'processing'] as const) {
    await assert.rejects(
      createHarness({ slipStatus: status }).service.pushSingleSalaryPayout(
        { employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_admin', otp: '123456' },
        ADMIN,
      ),
      new RegExp(status.replace('_', ' ')),
    );
  }

  await assert.rejects(
    createHarness({ isPlaceholderPay: true }).service.pushSingleSalaryPayout(
      { employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_admin', otp: '123456' },
      ADMIN,
    ),
    /placeholder/,
  );
});

test('double-push race: concurrent pushes allow only one payout', async () => {
  const h = createHarness({ lockDelayMs: 15 });

  const [r1, r2] = await Promise.allSettled([
    h.service.pushSingleSalaryPayout(
      { employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_admin', otp: '123456' },
      ADMIN,
    ),
    h.service.pushSingleSalaryPayout(
      { employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_admin', otp: '123456' },
      ADMIN,
    ),
  ]);

  const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
  const rejected = [r1, r2].filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(h.payouts.size, 1);
});

test('retry failed slip & snapshot records HR-overridden LOP days', async () => {
  const h = createHarness({
    slipStatus: 'failed',
    slipLopDays: 1,
    slipLopOverridden: true,
    liveInputs: baseInputs({ attendanceLopDays: 4 }),
  });

  const res = await h.service.pushSingleSalaryPayout(
    { employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_admin', otp: '123456' },
    ADMIN,
  );

  assert.equal(res.status, 'processing');
  assert.equal(h.snapshots.get(res.payoutId!)?.lopDays, 1);
});

test('S4: webhook verifies signature (good, bad, and unset secret warning)', async () => {
  const h = createHarness();
  const pushed = await h.service.pushSingleSalaryPayout(
    { employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_admin', otp: '123456' },
    ADMIN,
  );

  const eventBody = {
    event: 'payout.processed',
    payload: { payout: { entity: { id: pushed.razorpayPayoutId, status: 'processed', utr: 'UTR123' } } },
  };
  const { rawBody, signature, payload } = signWebhook(eventBody);

  await assert.rejects(
    h.service.processWebhook('payout.processed', payload, 'bad_signature', rawBody),
    (err: { statusCode?: number }) => err.statusCode === 401,
  );
  assert.equal(h.slips.get(EMP)?.status, 'processing');

  const ok = await h.service.processWebhook('payout.processed', payload, signature, rawBody);
  assert.equal(ok.handled, true);
  assert.equal(h.slips.get(EMP)?.status, 'paid');

  // Unset secret in mock mode: accepted with a warning (no real money)
  const hNoSecret = createHarness({ webhookSecret: '' });
  const p2 = await hNoSecret.service.pushSingleSalaryPayout(
    { employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_admin', otp: '123456' },
    ADMIN,
  );
  const resNoSecret = await hNoSecret.service.processWebhook('payout.processed', {
    payout: { entity: { id: p2.razorpayPayoutId, status: 'processed' } },
  });
  assert.equal(resNoSecret.handled, true);
  assert.equal(hNoSecret.slips.get(EMP)?.status, 'paid');
});

test('webhook moves slips to paid, failed, reversed, and ignores repeated events', async () => {
  const h = createHarness();
  const pushed = await h.service.pushSingleSalaryPayout(
    { employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_admin', otp: '123456' },
    ADMIN,
  );

  // 1. Processed -> paid with paidAt, audited once
  const procBody = {
    event: 'payout.processed',
    payload: { payout: { entity: { id: pushed.razorpayPayoutId, status: 'processed', utr: 'UTR99' } } },
  };
  const sig1 = signWebhook(procBody);
  await h.service.processWebhook('payout.processed', sig1.payload, sig1.signature, sig1.rawBody);
  assert.equal(h.slips.get(EMP)?.status, 'paid');
  assert.ok(h.slips.get(EMP)?.paidAt);
  assert.equal(h.audits.filter((a) => a.action === 'payroll.paid').length, 1);

  // 2. Repeated identical processed event -> changes nothing, no duplicate audit
  await h.service.processWebhook('payout.processed', sig1.payload, sig1.signature, sig1.rawBody);
  assert.equal(h.audits.filter((a) => a.action === 'payroll.paid').length, 1);

  // 3. Reversed -> slip becomes failed, audited without amounts
  const revBody = {
    event: 'payout.reversed',
    payload: { payout: { entity: { id: pushed.razorpayPayoutId, status: 'reversed' } } },
  };
  const sig2 = signWebhook(revBody);
  await h.service.processWebhook('payout.reversed', sig2.payload, sig2.signature, sig2.rawBody);
  assert.equal(h.slips.get(EMP)?.status, 'failed');
  const failAudit = h.audits.find((a) => a.action === 'payroll.payout_failed');
  assert.ok(failAudit);
  assert.ok(!JSON.stringify(failAudit).includes(String(pushed.amount)));

  // 4. Failed event on another payout -> failed
  const pushed2 = await h.service.pushSingleSalaryPayout(
    { employeeId: EMP2, month: MONTH_DATE, challengeId: 'ch_admin', otp: '123456' },
    ADMIN,
  );
  const failBody = {
    event: 'payout.failed',
    payload: { payout: { entity: { id: pushed2.razorpayPayoutId, status: 'failed' } } },
  };
  const sig3 = signWebhook(failBody);
  await h.service.processWebhook('payout.failed', sig3.payload, sig3.signature, sig3.rawBody);
  assert.equal(h.slips.get(EMP2)?.status, 'failed');
});

test('webhook without a secret is refused outside mock mode', async () => {
  for (const mode of ['live', 'test'] as const) {
    const h = createHarness({ webhookSecret: '', razorpayMode: mode });
    await assert.rejects(
      h.service.processWebhook('payout.processed', { payout: { entity: { id: 'pout_x', status: 'processed' } } }),
      (err: { statusCode?: number }) => err.statusCode === 503,
    );
  }
});

test('salary push refuses test accounts outside mock mode, allows them in mock', async () => {
  const live = createHarness({ testAccount: true, razorpayMode: 'live' });
  await assert.rejects(
    live.service.pushSingleSalaryPayout(
      { employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_admin', otp: '123456' },
      ADMIN,
    ),
    /test accounts/,
  );
  assert.equal(live.payouts.size, 0);
  assert.equal(live.slips.get(EMP)?.status, 'draft');

  const mock = createHarness({ testAccount: true });
  const res = await mock.service.pushSingleSalaryPayout(
    { employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_admin', otp: '123456' },
    ADMIN,
  );
  assert.equal(res.status, 'processing');
});

test('a DB failure after the lock puts the slip back and closes the payout row', async () => {
  for (const before of ['draft', 'failed'] as const) {
    const h = createHarness({ slipStatus: before, failSnapshot: true });
    await assert.rejects(
      h.service.pushSingleSalaryPayout(
        { employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_admin', otp: '123456' },
        ADMIN,
      ),
      /Connection lost/,
    );
    assert.equal(h.slips.get(EMP)?.status, before);
    assert.equal(h.payouts.get(1)?.status, 'failed');
    assert.equal(h.audits.filter((a) => a.action === 'payroll.pushed').length, 0);
  }

  // The retry after the failure goes through: the closed row no longer counts as active.
  const h = createHarness({ failSnapshot: true });
  await assert.rejects(
    h.service.pushSingleSalaryPayout(
      { employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_admin', otp: '123456' },
      ADMIN,
    ),
  );
  assert.equal(await (h.service as any).payoutRepository.findActivePayout('salary', MONTH_DATE, EMP), null);
});

test('CSV import and payouts list need an admin', async () => {
  const h = createHarness();
  for (const call of [
    () => h.service.reconcileFromCsv('id,status\npout_1,processed', STAFF),
    () => h.service.getPayoutsForMonth(MONTH_DATE, STAFF),
  ]) {
    await assert.rejects(call(), (err: { statusCode?: number }) => err.statusCode === 403);
  }
  for (const call of [
    () => h.service.reconcileFromCsv('id,status\npout_1,processed', 0),
    () => h.service.getPayoutsForMonth(MONTH_DATE, 0),
  ]) {
    await assert.rejects(call(), (err: { statusCode?: number }) => err.statusCode === 401);
  }
  assert.equal((await h.service.getPayoutsForMonth(MONTH_DATE, ADMIN)).length, 0);
});

test('salary push refuses an account still waiting after a bank change, and leaves the slip alone', async () => {
  const h = createHarness({ bankOnHold: [EMP] });
  await assert.rejects(
    h.service.pushSingleSalaryPayout(
      { employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_admin', otp: '123456' },
      ADMIN,
    ),
    (err: { statusCode?: number }) => err.statusCode === 409,
  );
  assert.equal(h.slips.get(EMP)?.status, 'draft');
  assert.equal(h.payouts.size, 0);
  assert.equal(h.audits.filter((a) => a.action === 'payroll.pushed').length, 0);
});

test('salary push is refused while SALARY_PUSH_ENABLED is off on a real Razorpay setup, without using the code', async () => {
  const off = createHarness({ razorpayMode: 'live', salaryPushEnabled: false });
  for (const call of [
    () => off.service.pushSingleSalaryPayout({ employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_admin', otp: '123456' }, ADMIN),
    () => off.service.pushSalaryPayouts({ month: MONTH_DATE, employeeIds: [EMP], challengeId: 'ch_admin', otp: '123456' }, ADMIN),
  ]) {
    await assert.rejects(call(), (err: { statusCode?: number }) => err.statusCode === 403);
  }
  assert.equal(off.getOtpVerifyCalls(), 0, 'the code is not consumed');
  assert.equal(off.payouts.size, 0);

  // Mock mode ignores the switch, so local testing still works.
  const mock = createHarness({ razorpayMode: 'mock', salaryPushEnabled: false });
  const res = await mock.service.pushSingleSalaryPayout(
    { employeeId: EMP, month: MONTH_DATE, challengeId: 'ch_admin', otp: '123456' },
    ADMIN,
  );
  assert.equal(res.status, 'processing');
});
