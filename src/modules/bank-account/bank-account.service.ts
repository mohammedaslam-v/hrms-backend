import { env } from '../../config/env';
import { accountLast4, maskAccount } from '../../shared/bank-mask';
import { ApiError } from '../../utils/api-error';
import { isMailConfigured, sendMail, type MailOptions } from '../../utils/mailer';
import type { IAuthService } from '../auth/auth.service.interface';
import type { IOtpService } from '../auth/otp.service.interface';
import {
  DEFAULT_BANK_CHANGE_WAIT_HOURS,
  bankHoldBlocker,
  cleanBankInput,
  movesMoney,
  toChangeState,
} from './bank-account.domain';
import { buildBankChangeEmail } from './bank-account.email';
import type {
  ApproveBankChangeDto,
  BankAccountView,
  BankChangeRecord,
  BankChangeState,
  ChangeBankDetailsDto,
} from './bank-account.model';
import type { IBankAccountRepository } from './bank-account.repository.interface';
import type { IBankAccountService } from './bank-account.service.interface';

const HISTORY_LIMIT = 10;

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
 */
export class BankAccountService implements IBankAccountService {
  private readonly waitHours: number;
  private readonly alertEmails: readonly string[];
  private readonly mail: ((opts: MailOptions) => Promise<void>) | null;

  constructor(
    private readonly repository: IBankAccountRepository,
    private readonly authService: IAuthService,
    private readonly otpService: IOtpService,
    config?: {
      waitHours?: number;
      alertEmails?: readonly string[];
      /** Tests pass a fake; null means "mail is not configured". */
      sendMail?: ((opts: MailOptions) => Promise<void>) | null;
    },
  ) {
    const hours = config?.waitHours ?? env.bank.changeWaitHours;
    this.waitHours = Number.isFinite(hours) && hours >= 0 ? hours : DEFAULT_BANK_CHANGE_WAIT_HOURS;
    this.alertEmails = config?.alertEmails ?? env.bank.alertEmails;
    this.mail = config && 'sendMail' in config ? (config.sendMail ?? null) : isMailConfigured() ? sendMail : null;
  }

  async getForAdmin(viewerId: number, employeeId: number): Promise<BankAccountView> {
    await this.assertAdmin(viewerId);
    return this.view(viewerId, employeeId);
  }

  async change(viewerId: number, employeeId: number, dto: ChangeBankDetailsDto): Promise<BankAccountView> {
    await this.assertAdmin(viewerId);
    const input = cleanBankInput(dto ?? {});
    if ('error' in input) throw ApiError.badRequest(input.error);

    const record = await this.repository.findBankDetails(employeeId);
    if (!record) throw ApiError.notFound('That employee record does not exist.');

    const moves = movesMoney(record, input);
    if (!moves && (record.bankName ?? '') === input.bankName) {
      throw ApiError.badRequest('Nothing changed.');
    }

    // The code is checked after the input, so a typo does not burn it.
    await this.verifyOtp(viewerId, dto.challengeId, dto.otp);

    const change = moves
      ? {
          employeeId,
          changedBy: viewerId,
          oldBankName: record.bankName,
          newBankName: input.bankName,
          oldLast4: accountLast4(record.accountNo),
          newLast4: accountLast4(input.accountNo)!,
          oldIfsc: record.ifscCode,
          newIfsc: input.ifscCode,
        }
      : null;
    const changeId = await this.repository.applyChange(record, input, change);

    await this.repository.recordAudit(viewerId, moves ? 'bank.changed' : 'bank.name_corrected', employeeId, {
      changeId,
      oldBankName: record.bankName,
      newBankName: input.bankName,
      oldLast4: change?.oldLast4 ?? accountLast4(record.accountNo),
      newLast4: accountLast4(input.accountNo),
      oldIfsc: record.ifscCode,
      newIfsc: input.ifscCode,
    });

    const view = await this.view(viewerId, employeeId);
    if (moves && view.latestChange) {
      await this.sendAlerts(record, viewerId, view.latestChange, input.ifscCode);
    }
    return view;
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
    };
  }

  private async assertAdmin(viewerId: number): Promise<void> {
    if (!Number.isInteger(viewerId) || viewerId <= 0) {
      throw new ApiError(401, 'Sign in to continue.');
    }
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

  /**
   * Best effort: the change is already saved and on hold, so a mail outage must
   * not undo it. A failure is logged loudly instead (never with the number).
   */
  private async sendAlerts(
    record: { employeeId: number; employeeCode: string; fullName: string; workEmail: string | null },
    viewerId: number,
    change: BankChangeState,
    newIfsc: string,
  ): Promise<void> {
    let changedByName = change.changedByName ?? `Employee #${viewerId}`;
    try {
      changedByName = (await this.authService.getCurrentEmployee(viewerId)).fullName || changedByName;
    } catch {
      /* keep the fallback name */
    }
    const facts = {
      employeeName: record.fullName,
      employeeCode: record.employeeCode,
      changedByName,
      changedAt: change.changedAt,
      oldLast4: change.oldLast4,
      newLast4: change.newLast4 ?? '',
      newIfsc,
      holdUntil: change.holdUntil,
    };

    const sends: { to: string; audience: 'employee' | 'hr' }[] = [];
    if (record.workEmail) sends.push({ to: record.workEmail, audience: 'employee' });
    for (const to of this.alertEmails) sends.push({ to, audience: 'hr' });

    if (!this.mail) {
      console.warn(
        `[BANK] Change for employee ${record.employeeId} saved; email is not configured, so ${sends.length} alert(s) were not sent.`,
      );
      return;
    }
    if (this.alertEmails.length === 0) {
      console.warn('[BANK] BANK_ALERT_EMAILS is empty: HR was not emailed about this bank change.');
    }
    const mail = this.mail;
    await Promise.all(
      sends.map(async ({ to, audience }) => {
        try {
          await mail({ to, ...buildBankChangeEmail(facts, audience) });
        } catch (err) {
          console.error(`[BANK] Alert email failed for employee ${record.employeeId} (${audience}):`, (err as Error).message);
        }
      }),
    );
  }
}
