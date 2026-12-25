import { env } from '../../config/env';
import { accountLast4, maskAccount } from '../../shared/bank-mask';
import { ApiError } from '../../utils/api-error';
import { isMailConfigured, sendMail, type MailOptions } from '../../utils/mailer';
import type { IAuthService } from '../auth/auth.service.interface';
import type { IOtpService } from '../auth/otp.service.interface';
import {
  DEFAULT_BANK_CHANGE_WAIT_HOURS,
  approvalsNeededFor,
  approveBlocker,
  bankHoldBlocker,
  cleanBankInput,
  employeeLockMessage,
  isFinalApproval,
  movesMoney,
  toChangeState,
  type BankRequestSource,
  type BankRequestStatus,
} from './bank-account.domain';
import { buildBankRequestEmail } from './bank-account.email';
import type {
  ApproveBankChangeDto,
  BankAccountView,
  BankChangeRecord,
  BankChangeState,
  BankDetailsRecord,
  BankRequestRecord,
  BankRequestView,
  ChangeBankDetailsDto,
  MyBankView,
  RequestDecisionDto,
} from './bank-account.model';
import type { IBankAccountRepository } from './bank-account.repository.interface';
import type { IBankAccountService } from './bank-account.service.interface';

const HISTORY_LIMIT = 10;
const REQUEST_LIST_LIMIT = 200;
const REQUEST_STATUSES: readonly BankRequestStatus[] = ['pending', 'approved', 'rejected', 'cancelled'];

/**
 * Who may change where an employee's salary goes, and what happens when they do.
 *
 * Built after the November 2026 bank-account incident: before this, any admin
 * could change an account with no code, no record and nobody told, and the
 * next payout went to the new account at once. Now every change:
 *   - needs the changing admin's own email OTP,
 *   - is recorded (last four digits only) and audited,
 *   - emails the employee and HR,
 *   - cannot be paid for `waitHours`, unless a different admin approves it.
 *
 * From Dec 2026 a new account is a *request* first (see the domain file):
 * employees ask for their own (one admin approves, not on days 1–6), and an
 * admin's entry for someone else needs two other admins. The account changes
 * only on the final approval, and is payable straight away. The older 48-hour
 * hold still applies to changes logged before this, and to nothing new.
 */
export class BankAccountService implements IBankAccountService {
  private readonly waitHours: number;
  private readonly alertEmails: readonly string[];
  private readonly mail: ((opts: MailOptions) => Promise<void>) | null;
  private readonly now: () => Date;

  constructor(
    private readonly repository: IBankAccountRepository,
    private readonly authService: IAuthService,
    private readonly otpService: IOtpService,
    config?: {
      waitHours?: number;
      alertEmails?: readonly string[];
      /** Tests pass a fake; null means "mail is not configured". */
      sendMail?: ((opts: MailOptions) => Promise<void>) | null;
      /** Tests pin the date for the day 1–6 lock. */
      now?: () => Date;
    },
  ) {
    const hours = config?.waitHours ?? env.bank.changeWaitHours;
    this.waitHours = Number.isFinite(hours) && hours >= 0 ? hours : DEFAULT_BANK_CHANGE_WAIT_HOURS;
    this.alertEmails = config?.alertEmails ?? env.bank.alertEmails;
    this.mail = config && 'sendMail' in config ? (config.sendMail ?? null) : isMailConfigured() ? sendMail : null;
    this.now = config?.now ?? (() => new Date());
  }

  async getForAdmin(viewerId: number, employeeId: number): Promise<BankAccountView> {
    await this.assertAdmin(viewerId);
    return this.view(viewerId, employeeId);
  }

  /**
   * Admin + OTP, for someone else. A new account number or IFSC becomes a
   * request that two other admins must approve; a bank-name spelling fix,
   * which moves no money, is saved at once as before.
   */
  async change(viewerId: number, employeeId: number, dto: ChangeBankDetailsDto): Promise<BankAccountView> {
    await this.assertAdmin(viewerId);
    if (employeeId === viewerId) {
      throw ApiError.forbidden('To change your own bank account, use Bank Account Change on your own page.');
    }
    const input = cleanBankInput(dto ?? {});
    if ('error' in input) throw ApiError.badRequest(input.error);

    const record = await this.repository.findBankDetails(employeeId);
    if (!record) throw ApiError.notFound('That employee record does not exist.');

    const moves = movesMoney(record, input);
    if (!moves && (record.bankName ?? '') === input.bankName) {
      throw ApiError.badRequest('Nothing changed.');
    }
    if (moves) await this.assertNoOpenRequest(employeeId);

    // The code is checked after the input, so a typo does not burn it.
    await this.verifyOtp(viewerId, dto.challengeId, dto.otp);

    if (moves) {
      await this.submitRequest(record, viewerId, 'admin', input);
      return this.view(viewerId, employeeId);
    }

    await this.repository.applyChange(record, input, null);
    await this.repository.recordAudit(viewerId, 'bank.name_corrected', employeeId, {
      oldBankName: record.bankName,
      newBankName: input.bankName,
      last4: accountLast4(record.accountNo),
    });
    return this.view(viewerId, employeeId);
  }

  // ───────────────────────── the employee's own account ─────────────────────────

  async getMine(viewerId: number): Promise<MyBankView> {
    this.assertSignedIn(viewerId);
    const record = await this.repository.findBankDetails(viewerId);
    if (!record) throw ApiError.notFound('Your employee record was not found.');
    const latest = await this.repository.findLatestRequest(viewerId);
    return {
      bankName: record.bankName,
      accountNoMasked: maskAccount(record.accountNo),
      ifscCode: record.ifscCode,
      request: latest ? this.requestView(latest, viewerId, false) : null,
      lockedReason: employeeLockMessage(this.now()),
    };
  }

  /** Emails the employee a code, to prove it is really them asking. */
  async requestMyOtp(viewerId: number, ipAddress: string | null): Promise<{ challengeId: string; sentTo: string }> {
    this.assertSignedIn(viewerId);
    const record = await this.repository.findBankDetails(viewerId);
    if (!record?.workEmail) {
      throw ApiError.badRequest('There is no work email on your record to send a code to. Please contact HR.');
    }
    const challenge = await this.otpService.issue(viewerId, record.workEmail, 'step_up', ipAddress);
    return { challengeId: challenge.challengeId, sentTo: challenge.sentTo };
  }

  async submitMine(viewerId: number, dto: ChangeBankDetailsDto): Promise<MyBankView> {
    this.assertSignedIn(viewerId);
    const locked = employeeLockMessage(this.now());
    if (locked) throw ApiError.badRequest(locked);

    const input = cleanBankInput(dto ?? {});
    if ('error' in input) throw ApiError.badRequest(input.error);
    const record = await this.repository.findBankDetails(viewerId);
    if (!record) throw ApiError.notFound('Your employee record was not found.');
    if (!movesMoney(record, input) && (record.bankName ?? '') === input.bankName) {
      throw ApiError.badRequest('These are already your bank details.');
    }
    await this.assertNoOpenRequest(viewerId);
    await this.verifyOtp(viewerId, dto.challengeId, dto.otp);

    await this.submitRequest(record, viewerId, 'employee', input);
    return this.getMine(viewerId);
  }

  async cancelMine(viewerId: number, requestId: number): Promise<MyBankView> {
    this.assertSignedIn(viewerId);
    const request = await this.repository.findRequest(requestId);
    if (!request || request.employeeId !== viewerId) throw ApiError.notFound('That request was not found.');
    await this.cancel(viewerId, request);
    return this.getMine(viewerId);
  }

  // ───────────────────────── admin: requests ─────────────────────────

  async listRequests(viewerId: number, status: string | null): Promise<BankRequestView[]> {
    await this.assertAdmin(viewerId);
    const wanted = status && status !== 'all' ? status : null;
    if (wanted && !REQUEST_STATUSES.includes(wanted as BankRequestStatus)) {
      throw ApiError.badRequest('Unknown status.');
    }
    const rows = await this.repository.listRequests({
      status: wanted as BankRequestStatus | null,
      limit: REQUEST_LIST_LIMIT,
    });
    return rows.map((r) => this.requestView(r, viewerId, true));
  }

  /** How many waiting requests this admin could approve right now (for the pop-up). */
  async countAwaitingMe(viewerId: number): Promise<{ count: number }> {
    await this.assertAdmin(viewerId);
    const rows = await this.repository.listRequests({ status: 'pending', limit: REQUEST_LIST_LIMIT });
    return { count: rows.filter((r) => approveBlocker(r, viewerId) === null).length };
  }

  async approveRequest(viewerId: number, requestId: number, dto: RequestDecisionDto): Promise<BankRequestView> {
    await this.assertAdmin(viewerId);
    const request = await this.repository.findRequest(requestId);
    if (!request) throw ApiError.notFound('That request was not found.');
    const blocker = approveBlocker(request, viewerId);
    if (blocker) throw ApiError.forbidden(blocker);
    await this.verifyOtp(viewerId, dto?.challengeId, dto?.otp);

    const stale = 'Someone else acted on this request just now. Reload the page.';
    if (!isFinalApproval(request)) {
      if (!(await this.repository.recordFirstApproval(request.id, viewerId))) throw ApiError.conflict(stale);
      await this.repository.recordAudit(viewerId, 'bank.request_first_approval', request.employeeId, {
        requestId: request.id,
        newLast4: request.newLast4,
      });
    } else {
      const record = await this.repository.findBankDetails(request.employeeId);
      if (!record) throw ApiError.notFound('That employee record no longer exists.');
      // Logged in the change history as made by the requester, approved by the last approver.
      const change = {
        employeeId: request.employeeId,
        changedBy: request.requestedBy,
        oldBankName: record.bankName,
        newBankName: request.newBankName,
        oldLast4: accountLast4(record.accountNo),
        newLast4: request.newLast4,
        oldIfsc: record.ifscCode,
        newIfsc: request.newIfsc,
      };
      const done = await this.repository.completeRequest(request, viewerId, record, change);
      if (!done) throw ApiError.conflict(stale);
      await this.repository.recordAudit(viewerId, 'bank.changed', request.employeeId, {
        requestId: request.id,
        changeId: done.changeId,
        source: request.source,
        requestedBy: request.requestedBy,
        firstApprovedBy: request.firstApprovedBy,
        oldLast4: change.oldLast4,
        newLast4: request.newLast4,
        oldIfsc: record.ifscCode,
        newIfsc: request.newIfsc,
      });
      const approvers = [request.firstApprovedByName, await this.nameOf(viewerId)].filter(
        (n): n is string => Boolean(n),
      );
      await this.sendRequestMail('approved', request, record, { approvedBy: approvers });
    }

    const fresh = await this.repository.findRequest(request.id);
    return this.requestView(fresh ?? request, viewerId, true);
  }

  async rejectRequest(viewerId: number, requestId: number, reason: string): Promise<BankRequestView> {
    await this.assertAdmin(viewerId);
    const why = typeof reason === 'string' ? reason.trim() : '';
    if (why.length < 3) throw ApiError.badRequest('Please write why this is being rejected.');
    if (why.length > 500) throw ApiError.badRequest('Keep the reason under 500 characters.');

    const request = await this.repository.findRequest(requestId);
    if (!request) throw ApiError.notFound('That request was not found.');
    if (request.status !== 'pending') throw ApiError.badRequest('This request is no longer waiting.');
    if (request.employeeId === viewerId) {
      throw ApiError.forbidden('Another admin must decide on a change to your own bank account. You can withdraw it instead.');
    }
    if (request.requestedBy === viewerId) {
      throw ApiError.forbidden('You entered this change. Withdraw it instead of rejecting it.');
    }
    if (!(await this.repository.rejectRequest(request.id, viewerId, why))) {
      throw ApiError.conflict('Someone else acted on this request just now. Reload the page.');
    }
    await this.repository.recordAudit(viewerId, 'bank.request_rejected', request.employeeId, {
      requestId: request.id,
      newLast4: request.newLast4,
    });
    const record = await this.repository.findBankDetails(request.employeeId);
    if (record) {
      await this.sendRequestMail('rejected', request, record, { rejectedBy: await this.nameOf(viewerId), reason: why });
    }
    const fresh = await this.repository.findRequest(request.id);
    return this.requestView(fresh ?? request, viewerId, true);
  }

  /** The admin who entered a change for someone may withdraw it while it waits. */
  async cancelRequest(viewerId: number, requestId: number): Promise<BankRequestView> {
    await this.assertAdmin(viewerId);
    const request = await this.repository.findRequest(requestId);
    if (!request) throw ApiError.notFound('That request was not found.');
    await this.cancel(viewerId, request);
    const fresh = await this.repository.findRequest(request.id);
    return this.requestView(fresh ?? request, viewerId, true);
  }

  async approve(viewerId: number, employeeId: number, dto: ApproveBankChangeDto): Promise<BankAccountView> {
    await this.assertAdmin(viewerId);
    const [latest] = await this.repository.findHistory(employeeId, this.waitHours, 1);
    if (!latest || !latest.onHold) {
      throw ApiError.badRequest('There is no bank change waiting for approval.');
    }
    if (latest.changedBy === viewerId) {
      throw ApiError.forbidden('A different admin must approve a bank change you made.');
    }
    await this.verifyOtp(viewerId, dto?.challengeId, dto?.otp);

    const approved = await this.repository.approveChange(latest.id, viewerId, this.waitHours);
    if (!approved) {
      throw ApiError.conflict('This change was already approved or its wait has ended. Reload the page.');
    }
    await this.repository.recordAudit(viewerId, 'bank.change_approved', employeeId, {
      changeId: latest.id,
      newLast4: latest.newLast4,
    });
    return this.view(viewerId, employeeId);
  }

  async reveal(viewerId: number, employeeId: number): Promise<{ accountNo: string | null }> {
    await this.assertAdmin(viewerId);
    const record = await this.repository.findBankDetails(employeeId);
    if (!record) throw ApiError.notFound('That employee record does not exist.');
    await this.repository.recordAudit(viewerId, 'bank.revealed', employeeId, {
      last4: accountLast4(record.accountNo),
    });
    return { accountNo: record.accountNo };
  }

  latestChanges(employeeIds: readonly number[]): Promise<Map<number, BankChangeRecord>> {
    return this.repository.findLatestChanges(employeeIds, this.waitHours);
  }

  toState(change: BankChangeRecord, viewerId: number): BankChangeState {
    return toChangeState(change, viewerId);
  }

  async assertPayable(employeeId: number): Promise<void> {
    const latest = (await this.repository.findLatestChanges([employeeId], this.waitHours)).get(employeeId);
    const blocker = bankHoldBlocker(latest);
    if (blocker) throw ApiError.conflict(blocker);
  }

  // ───────────────────────────── helpers ─────────────────────────────

  private async view(viewerId: number, employeeId: number): Promise<BankAccountView> {
    const record = await this.repository.findBankDetails(employeeId);
    if (!record) throw ApiError.notFound('That employee record does not exist.');
    const history = await this.repository.findHistory(employeeId, this.waitHours, HISTORY_LIMIT);
    const states = history.map((h) => toChangeState(h, viewerId));
    const pending = await this.repository.findLatestRequest(employeeId);
    return {
      employeeId: record.employeeId,
      fullName: record.fullName,
      employeeCode: record.employeeCode,
      bankName: record.bankName,
      accountNoMasked: maskAccount(record.accountNo),
      ifscCode: record.ifscCode,
      latestChange: states[0] ?? null,
      history: states,
      waitHours: this.waitHours,
      pendingRequest: pending?.status === 'pending' ? this.requestView(pending, viewerId, true) : null,
    };
  }

  private async submitRequest(
    record: BankDetailsRecord,
    requestedBy: number,
    source: BankRequestSource,
    input: { bankName: string; accountNo: string; ifscCode: string },
  ): Promise<void> {
    const approvalsNeeded = approvalsNeededFor(source);
    const requestId = await this.repository.createRequest({
      employeeId: record.employeeId,
      source,
      requestedBy,
      oldBankName: record.bankName,
      oldLast4: accountLast4(record.accountNo),
      oldIfsc: record.ifscCode,
      newBankName: input.bankName,
      newAccountNo: input.accountNo,
      newLast4: accountLast4(input.accountNo)!,
      newIfsc: input.ifscCode,
      approvalsNeeded,
    });
    await this.repository.recordAudit(requestedBy, 'bank.change_requested', record.employeeId, {
      requestId,
      source,
      approvalsNeeded,
      oldLast4: accountLast4(record.accountNo),
      newLast4: accountLast4(input.accountNo),
      oldIfsc: record.ifscCode,
      newIfsc: input.ifscCode,
    });
    const request = await this.repository.findRequest(requestId);
    if (request) await this.sendRequestMail('submitted', request, record, {});
  }

  private async cancel(viewerId: number, request: BankRequestRecord): Promise<void> {
    if (request.requestedBy !== viewerId) throw ApiError.forbidden('Only the person who made this request can withdraw it.');
    if (request.status !== 'pending') throw ApiError.badRequest('This request is no longer waiting.');
    if (!(await this.repository.cancelRequest(request.id, viewerId))) {
      throw ApiError.conflict('This request was decided just now. Reload the page.');
    }
    await this.repository.recordAudit(viewerId, 'bank.request_cancelled', request.employeeId, {
      requestId: request.id,
    });
  }

  private async assertNoOpenRequest(employeeId: number): Promise<void> {
    const latest = await this.repository.findLatestRequest(employeeId);
    if (latest?.status === 'pending') {
      throw ApiError.conflict(
        'A bank account change for this person is already waiting for approval. It must be approved, rejected or withdrawn first.',
      );
    }
  }

  private requestView(r: BankRequestRecord, viewerId: number, viewerIsAdmin: boolean): BankRequestView {
    const blocker = viewerIsAdmin ? approveBlocker(r, viewerId) : 'Only admins approve.';
    const approvals: { name: string | null; at: string }[] = [];
    if (r.firstApprovedAt) approvals.push({ name: r.firstApprovedByName, at: r.firstApprovedAt });
    if (r.finalApprovedAt) approvals.push({ name: r.finalApprovedByName, at: r.finalApprovedAt });
    return {
      requestId: r.id,
      employeeId: r.employeeId,
      employeeName: r.employeeName,
      employeeCode: r.employeeCode,
      department: r.department,
      source: r.source,
      requestedByName: r.requestedByName,
      requestedAt: r.requestedAt,
      status: r.status,
      oldBankName: r.oldBankName,
      oldLast4: r.oldLast4,
      oldIfsc: r.oldIfsc,
      newBankName: r.newBankName,
      newLast4: r.newLast4,
      newIfsc: r.newIfsc,
      approvalsNeeded: r.approvalsNeeded,
      approvals,
      rejectedByName: r.rejectedByName,
      rejectedAt: r.rejectedAt,
      rejectReason: r.rejectReason,
      canApprove: viewerIsAdmin && blocker === null,
      approveBlockedReason: viewerIsAdmin && r.status === 'pending' ? blocker : null,
      canReject: viewerIsAdmin && r.status === 'pending' && r.requestedBy !== viewerId && r.employeeId !== viewerId,
      canCancel: r.status === 'pending' && r.requestedBy === viewerId,
    };
  }

  private async nameOf(employeeId: number): Promise<string | null> {
    try {
      return (await this.authService.getCurrentEmployee(employeeId)).fullName || null;
    } catch {
      return null;
    }
  }

  /** Best effort, like the change alerts: a mail failure never undoes a decision. */
  private async sendRequestMail(
    kind: 'submitted' | 'approved' | 'rejected',
    request: BankRequestRecord,
    record: { employeeId: number; workEmail: string | null },
    extra: { approvedBy?: string[]; rejectedBy?: string | null; reason?: string | null },
  ): Promise<void> {
    const facts = {
      employeeName: request.employeeName,
      employeeCode: request.employeeCode,
      requestedByName: request.requestedByName ?? `Employee #${request.requestedBy}`,
      byEmployee: request.source === 'employee',
      oldLast4: request.oldLast4,
      newLast4: request.newLast4,
      newIfsc: request.newIfsc,
      approvalsNeeded: request.approvalsNeeded,
      ...extra,
    };
    const sends: { to: string; audience: 'employee' | 'hr' }[] = [];
    if (record.workEmail) sends.push({ to: record.workEmail, audience: 'employee' });
    for (const to of this.alertEmails) sends.push({ to, audience: 'hr' });
    if (!this.mail) {
      console.warn(`[BANK] Request ${request.id} ${kind}; email is not configured, so ${sends.length} alert(s) were not sent.`);
      return;
    }
    const mail = this.mail;
    await Promise.all(
      sends.map(async ({ to, audience }) => {
        try {
          await mail({ to, ...buildBankRequestEmail(kind, facts, audience) });
        } catch (err) {
          console.error(`[BANK] Request ${request.id} email failed (${audience}):`, (err as Error).message);
        }
      }),
    );
  }

  private assertSignedIn(viewerId: number): void {
    if (!Number.isInteger(viewerId) || viewerId <= 0) {
      throw new ApiError(401, 'Sign in to continue.');
    }
  }

  private async assertAdmin(viewerId: number): Promise<void> {
    this.assertSignedIn(viewerId);
    const viewer = await this.authService.getCurrentEmployee(viewerId);
    if (!viewer.tiers.includes('admin')) {
      throw ApiError.forbidden('Only administrators can manage bank details.');
    }
  }

  private async verifyOtp(viewerId: number, challengeId?: string, otp?: string): Promise<void> {
    if (!challengeId || !otp) {
      throw ApiError.badRequest('Enter the code sent to your email to confirm this.');
    }
    const ownerId = await this.otpService.verify(challengeId, otp, 'step_up');
    if (ownerId !== viewerId) {
      throw new ApiError(401, 'That code is not valid or has expired.');
    }
  }


}
