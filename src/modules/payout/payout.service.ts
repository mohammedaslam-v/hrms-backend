import crypto from 'crypto';
import { IPayoutService } from './payout.service.interface';
import { IOtpService } from '../auth/otp.service.interface';
import { IAuthService } from '../auth/auth.service.interface';
import { IReimbursementRepository } from '../reimbursement/reimbursement.repository.interface';
import { IPayrollRepository } from '../payroll/payroll.repository.interface';
import { IBankAccountService } from '../bank-account/bank-account.service.interface';
import { SALARY_PUSH_OFF_MESSAGE, isSalaryPushAllowed } from '../../shared/salary-push-switch';
import {
  computeSlip,
  isMonthKey,
  isSlipPayable,
  isSlipStale,
  payBlocker,
} from '../payroll/payroll.domain';
import {
  RequestPayoutOtpResponseDto,
  PushLoanPayoutDto,
  PushReimbursementPayoutDto,
  PushReimbursementResponseDto,
  PushSingleSalaryPayoutDto,
} from './payout.model';
import { IPayoutRepository } from './payout.repository.interface';
import { ISalaryService } from '../salary/salary.service.interface';
import {
  PushSalaryPayoutDto,
  PushSalaryResponseDto,
  PushSalaryResultItem,
  PushLoanResponseDto,
  CsvReconciliationResult,
  PayoutRecord,
  PayoutMode,
  PayoutStatus,
} from './payout.model';
import { env } from '../../config/env';
import { ApiError } from '../../utils/api-error';

/**
 * A narration Razorpay will accept: letters, digits and spaces only, 30 max.
 *
 * Anything else is rejected outright with "The narration format is invalid",
 * and the payout never reaches the bank. Employee codes carry a hyphen —
 * `BAM-014` — so every loan narration hit this until the strip was added.
 * Collapsing whitespace matters too: a stripped character can leave a double
 * space behind, which reads as a typo on the recipient's statement.
 */
const narrationOf = (text: string): string =>
  text
    .replace(/[^a-zA-Z0-9 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .substring(0, 30);

/** HRMS test logins: employee code starting TEST, or a work email containing "test". */
const isTestAccount = (meta: { employeeCode: string; workEmail?: string | null }): boolean =>
  meta.employeeCode.startsWith('TEST') ||
  Boolean(meta.workEmail && meta.workEmail.toLowerCase().includes('test'));

export class PayoutService implements IPayoutService {
  constructor(
    private readonly payoutRepository: IPayoutRepository,
    private readonly salaryService: ISalaryService,
    private readonly otpService?: IOtpService,
    private readonly authService?: IAuthService,
    private readonly reimbursementRepository?: IReimbursementRepository,
    private readonly payrollRepository?: IPayrollRepository,
    private readonly bankAccountService?: IBankAccountService,
    private readonly config?: {
      webhookSecret?: string;
      razorpayMode?: 'live' | 'test' | 'mock';
      /** Overrides the RAZORPAY_KEY/RAZORPAY_SECRET check (tests only). */
      keysConfigured?: boolean;
      /** Overrides SALARY_PUSH_ENABLED (tests only). */
      salaryPushEnabled?: boolean;
    },
  ) {}

  private isMockMode(): boolean {
    const mode = this.config?.razorpayMode ?? env.razorpay.mode;
    const hasKeys = this.config?.keysConfigured ?? Boolean(env.razorpay.key && env.razorpay.secret);
    return mode === 'mock' || !hasKeys;
  }

  private getAuthHeader(): string {
    return (
      'Basic ' +
      Buffer.from(`${env.razorpay.key}:${env.razorpay.secret}`).toString('base64')
    );
  }

  private async assertAdmin(adminId: number): Promise<void> {
    if (!Number.isInteger(adminId) || adminId <= 0) {
      throw new ApiError(401, 'Sign in to continue.');
    }
    if (this.authService) {
      const viewer = await this.authService.getCurrentEmployee(adminId);
      if (!viewer.tiers.includes('admin')) {
        throw ApiError.forbidden('Only administrators can authorize payouts.');
      }
    }
  }

  /**
   * No money to an account that was just changed: it waits (BANK_CHANGE_WAIT_HOURS)
   * unless a second admin approved the change. Checked before every push.
   */
  private async assertBankSettled(employeeId: number): Promise<void> {
    if (!this.bankAccountService) {
      throw new Error('Bank account service is not wired.');
    }
    await this.bankAccountService.assertPayable(employeeId);
  }

  /** Refused before the OTP is checked, so a code is not burned on a switched-off push. */
  private assertSalaryPushAllowed(): void {
    const allowed = isSalaryPushAllowed({
      enabled: this.config?.salaryPushEnabled,
      razorpayMode: this.config?.razorpayMode,
      keysConfigured: this.config?.keysConfigured,
    });
    if (!allowed) throw new ApiError(403, SALARY_PUSH_OFF_MESSAGE);
  }

  private async verifyStepUpOtp(
    adminId: number,
    challengeId?: string,
    otp?: string,
  ): Promise<void> {
    if (!challengeId || !otp) {
      throw ApiError.badRequest('Admin authorization OTP is required to disburse funds.');
    }
    if (!this.otpService) {
      throw new Error('OTP service is not configured.');
    }
    const ownerId = await this.otpService.verify(challengeId, otp, 'step_up');
    if (ownerId !== adminId) {
      throw new ApiError(401, 'That code is not valid or has expired.');
    }
  }

  private verifyWebhookSignature(
    signature: string | undefined,
    rawBody: Buffer | string | undefined,
  ): void {
    const secret = this.config?.webhookSecret ?? env.razorpay.webhookSecret;
    if (!secret) {
      // Only mock mode (no real money) may run without a secret. Anywhere else an
      // unsigned call could mark a payout paid, so refuse; Razorpay retries later.
      if (this.isMockMode()) {
        console.warn('[RAZORPAY WEBHOOK] RAZORPAY_WEBHOOK_SECRET is not set; accepted because mode is mock.');
        return;
      }
      console.error('[RAZORPAY WEBHOOK] RAZORPAY_WEBHOOK_SECRET is not set; webhook refused.');
      throw new ApiError(503, 'Webhook is not configured.');
    }

    if (!signature || rawBody === undefined) {
      throw new ApiError(401, 'Missing webhook signature.');
    }

    const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    const provided = signature.trim().toLowerCase();
    if (
      provided.length !== expected.length ||
      !crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected))
    ) {
      throw new ApiError(401, 'Invalid webhook signature.');
    }
  }

  async ensureEmployeeFundAccount(
    employeeId: number,
  ): Promise<{ contactId: string; fundAccountId: string }> {
    const meta = await this.payoutRepository.findEmployeeBankMeta(employeeId);
    if (!meta) {
      throw ApiError.notFound(`Employee ${employeeId} not found`);
    }

    if (!meta.accountNo || !meta.ifscCode) {
      throw ApiError.badRequest(
        `Employee ${meta.fullName} (${meta.employeeCode}) has missing bank account number or IFSC code.`
      );
    }

    let contactId = meta.razorpayContactId;
    let fundAccountId = meta.razorpayFundAccountId;

    // 1. Create or retrieve Contact
    if (!contactId) {
      if (this.isMockMode()) {
        contactId = `cont_mock_${meta.employeeCode.toLowerCase()}_${Date.now()}`;
      } else {
        const res = await fetch('https://api.razorpay.com/v1/contacts', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: this.getAuthHeader(),
          },
          body: JSON.stringify({
            name: meta.fullName,
            email: meta.workEmail,
            contact: meta.phone || '9999999999',
            type: 'employee',
            reference_id: `Bambinos HRMS ${meta.employeeCode}`,
            notes: { employee_id: String(employeeId) },
          }),
        });
        const data: any = await res.json();
        if (!res.ok || !data.id) {
          throw new Error(
            data?.error?.description || 'Failed to create Razorpay contact'
          );
        }
        contactId = data.id;
      }
      await this.payoutRepository.updateEmployeeRazorpayIds(
        employeeId,
        contactId,
        null
      );
    }

    // 2. Create Fund Account
    if (!fundAccountId) {
      if (this.isMockMode()) {
        fundAccountId = `fa_mock_${meta.employeeCode.toLowerCase()}_${Date.now()}`;
      } else {
        const res = await fetch('https://api.razorpay.com/v1/fund_accounts', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: this.getAuthHeader(),
          },
          body: JSON.stringify({
            contact_id: contactId,
            account_type: 'bank_account',
            bank_account: {
              name: meta.fullName,
              ifsc: meta.ifscCode.toUpperCase().trim(),
              account_number: meta.accountNo.trim(),
            },
          }),
        });
        const data: any = await res.json();
        if (!res.ok || !data.id) {
          throw new Error(
            data?.error?.description || 'Failed to create Razorpay fund account'
          );
        }
        fundAccountId = data.id;
      }
      await this.payoutRepository.updateEmployeeRazorpayIds(
        employeeId,
        contactId,
        fundAccountId
      );
    }

    return { contactId: contactId!, fundAccountId: fundAccountId! };
  }

  async pushSingleSalaryPayout(
    dto: PushSingleSalaryPayoutDto,
    adminId: number,
  ): Promise<PushSalaryResultItem> {
    await this.assertAdmin(adminId);
    this.assertSalaryPushAllowed();
    await this.verifyStepUpOtp(adminId, dto.challengeId, dto.otp);
    return this.pushOneSavedSlip(dto.employeeId, dto.month, adminId, dto.mode || 'NEFT');
  }

  private async pushOneSavedSlip(
    employeeId: number,
    month: string,
    adminId: number,
    mode: PayoutMode = 'NEFT',
  ): Promise<PushSalaryResultItem> {
    const monthKey = String(month).slice(0, 7);
    if (!isMonthKey(monthKey)) {
      throw ApiError.badRequest('Month must be YYYY-MM or YYYY-MM-01.');
    }
    const monthDate = `${monthKey}-01`;

    if (!this.payrollRepository) {
      throw new Error('Payroll repository not wired.');
    }

    const meta = await this.payoutRepository.findEmployeeBankMeta(employeeId);
    if (!meta) {
      throw ApiError.notFound(`Employee ${employeeId} not found`);
    }
    // Real money never goes to test accounts. Mock mode allows them so payroll can be tested locally.
    if (isTestAccount(meta) && !this.isMockMode()) {
      throw ApiError.badRequest('Bank disbursements are permanently disabled for test accounts.');
    }
    await this.assertBankSettled(employeeId);

    const [run, slip] = await Promise.all([
      this.payrollRepository.findRun(monthKey),
      this.payrollRepository.findSlip(employeeId, monthKey),
    ]);
    if (!run || !slip) {
      throw ApiError.badRequest('Not calculated yet. Refresh the month first.');
    }
    if (run.status === 'closed') {
      throw ApiError.badRequest('This month is closed.');
    }
    if (!isSlipPayable(slip.status)) {
      throw ApiError.badRequest(`This slip is ${slip.status.replace('_', ' ')}.`);
    }

    const [got, adjustments] = await Promise.all([
      this.salaryService.slipInputsFor(employeeId, monthKey),
      this.payrollRepository.adjustmentsFor(employeeId, monthKey),
    ]);
    if (!got) {
      throw ApiError.badRequest('This person was not employed in that month.');
    }

    const blocker = payBlocker(slip.status, slip.computed.figures, got.isPlaceholderPay);
    if (blocker) {
      throw ApiError.badRequest(blocker);
    }

    const fresh = computeSlip(got.inputs, adjustments);
    if (isSlipStale(slip.computed.figures, fresh.figures)) {
      throw ApiError.badRequest('Changed since last Refresh. Refresh the month first.');
    }

    const existingActive = await this.payoutRepository.findActivePayout(
      'salary',
      monthDate,
      employeeId,
    );
    if (existingActive) {
      throw ApiError.conflict('An active payout already exists for this month.');
    }

    // Ensure Contact & Fund Account before taking the processing lock so missing
    // bank details do not strand the slip in `processing`.
    const { contactId, fundAccountId } =
      await this.ensureEmployeeFundAccount(employeeId);

    // Atomic double-pay guard: only one concurrent push can move draft/failed -> processing.
    const lock = await this.payrollRepository.lockSlipForPayout(employeeId, monthKey);
    if (!lock.ok) {
      if (lock.reason === 'closed') throw ApiError.badRequest('This month is closed.');
      if (lock.reason === 'no_run' || lock.reason === 'not_found') {
        throw ApiError.badRequest('Not calculated yet. Refresh the month first.');
      }
      throw ApiError.conflict(`This slip is ${(lock.status ?? 'unavailable').replace('_', ' ')}.`);
    }

    const lockedSlip = lock.slip;
    const netPay = lockedSlip.computed.figures.netPay;

    // Create Payout entry in DB
    const idempotencyKey = crypto.randomUUID();
    const amountPaise = Math.round(netPay * 100);
    const monthShort = new Date(`${monthKey}-01T00:00:00Z`).toLocaleString('en-US', {
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });
    const narration = narrationOf(`Bambinos Salary ${monthShort}`);

    // Until Razorpay is called no money has moved, so any failure here puts the
    // slip back to its earlier status instead of leaving it stuck in `processing`.
    const statusBeforeLock: 'draft' | 'failed' = slip.status === 'failed' ? 'failed' : 'draft';
    let record: PayoutRecord | null = null;
    try {
      record = await this.payoutRepository.createPayout({
        payoutType: 'salary',
        referenceId: monthDate,
        employeeId,
        adminId,
        amount: netPay,
        amountPaise,
        razorpayPayoutId: null,
        razorpayContactId: contactId,
        razorpayFundAccountId: fundAccountId,
        status: 'processing',
        mode,
        purpose: 'salary',
        narration,
        utr: null,
        failureReason: null,
        failureDescription: null,
        failureSource: null,
        idempotencyKey,
      });

      await this.payrollRepository.linkSlipPayout(lockedSlip.id, record.id);

      // Saved before any money moves: uses the slip's actual LOP (including HR override)
      // so next month's arrears/recovery match what was paid.
      await this.payoutRepository.saveSalarySnapshot(record.id, {
        lopDays: lockedSlip.computed.lopDays,
        lopRate: lockedSlip.computed.figures.lopRate,
        arrearsAmount: lockedSlip.computed.figures.arrears,
      });
    } catch (err) {
      if (record) {
        // Close the half-made payout row so it does not block the next push as "active".
        await this.payoutRepository
          .updatePayoutRazorpayInfo(record.id, `err_${Date.now()}`, 'failed', 'INTERNAL_ERROR', 'Not sent to the bank.')
          .catch(() => undefined);
      }
      await this.payrollRepository.releaseSlipLock(lockedSlip.id, statusBeforeLock).catch(() => undefined);
      throw err;
    }

    // Send to Razorpay
    let razorpayPayoutId: string;
    let finalStatus: PayoutStatus = 'processing';
    let failureReason: string | null = null;
    let failureDesc: string | null = null;

    if (this.isMockMode()) {
      razorpayPayoutId = `pout_mock_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    } else {
      try {
        const res = await fetch('https://api.razorpay.com/v1/payouts', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Payout-Idempotency': idempotencyKey,
            Authorization: this.getAuthHeader(),
          },
          body: JSON.stringify({
            account_number: env.razorpay.account,
            fund_account_id: fundAccountId,
            amount: amountPaise,
            currency: 'INR',
            mode,
            purpose: 'salary',
            queue_if_low_balance: true,
            narration,
          }),
        });

        const data: any = await res.json();
        if (!res.ok) {
          finalStatus = 'failed';
          failureReason = data?.error?.code || 'PAYOUT_FAILED';
          failureDesc = data?.error?.description || 'Razorpay payout request failed';
          razorpayPayoutId = data?.id || `err_${Date.now()}`;
        } else {
          razorpayPayoutId = data.id;
          finalStatus = data.status || 'processing';
        }
      } catch (err: any) {
        finalStatus = 'failed';
        failureReason = 'NETWORK_ERROR';
        failureDesc = err.message || 'Error connecting to Razorpay';
        razorpayPayoutId = `err_${Date.now()}`;
      }
    }

    await this.payoutRepository.updatePayoutRazorpayInfo(
      record.id,
      razorpayPayoutId,
      finalStatus,
      failureReason,
      failureDesc
    );

    await this.payrollRepository.recordAudit(adminId, 'payroll.pushed', 'payroll_slip', lockedSlip.id, {
      employeeId,
      month: monthKey,
      payoutId: record.id,
      status: finalStatus,
    });

    if (finalStatus === 'failed' || finalStatus === 'rejected') {
      const changed = await this.payrollRepository.markSlipPayoutOutcome(record.id, 'failed');
      if (changed) {
        await this.payrollRepository.recordAudit(adminId, 'payroll.payout_failed', 'payroll_slip', changed.slipId, {
          employeeId: changed.employeeId,
          month: changed.month,
          payoutId: record.id,
          status: finalStatus,
        });
      }
    } else if (finalStatus === 'processed') {
      const changed = await this.payrollRepository.markSlipPayoutOutcome(record.id, 'paid');
      if (changed) {
        await this.payrollRepository.recordAudit(adminId, 'payroll.paid', 'payroll_slip', changed.slipId, {
          employeeId: changed.employeeId,
          month: changed.month,
          payoutId: record.id,
          status: finalStatus,
        });
      }
    }

    return {
      employeeId,
      employeeCode: meta.employeeCode,
      fullName: meta.fullName,
      amount: netPay,
      payoutId: record.id,
      razorpayPayoutId,
      status: finalStatus,
      error: failureDesc || undefined,
    };
  }

  async pushSalaryPayouts(
    dto: PushSalaryPayoutDto,
    adminId: number,
  ): Promise<PushSalaryResponseDto> {
    await this.assertAdmin(adminId);
    this.assertSalaryPushAllowed();
    await this.verifyStepUpOtp(adminId, dto.challengeId, dto.otp);

    const items: PushSalaryResultItem[] = [];
    let totalSuccess = 0;
    let totalFailed = 0;
    let totalAmount = 0;

    for (const employeeId of dto.employeeIds) {
      try {
        const res = await this.pushOneSavedSlip(
          employeeId,
          dto.month,
          adminId,
          dto.mode || 'NEFT'
        );
        items.push(res);
        if (res.status === 'failed' || res.status === 'rejected') {
          totalFailed++;
        } else {
          totalSuccess++;
          totalAmount += res.amount;
        }
      } catch (err: any) {
        totalFailed++;
        items.push({
          employeeId,
          employeeCode: `ID-${employeeId}`,
          fullName: 'Employee',
          amount: 0,
          status: 'failed',
          error: err.message || 'Failed to process payout',
        });
      }
    }

    return {
      month: dto.month,
      totalRequested: dto.employeeIds.length,
      totalSuccess,
      totalFailed,
      totalAmount,
      items,
    };
  }

  async requestPayoutOtp(
    adminId: number,
    ipAddress: string | null,
  ): Promise<RequestPayoutOtpResponseDto> {
    await this.assertAdmin(adminId);

    const meta = await this.payoutRepository.findEmployeeBankMeta(adminId);
    const email = meta?.workEmail;
    if (!email) {
      throw ApiError.badRequest('No admin work email found to send authorization code.');
    }

    if (!this.otpService) {
      throw new Error('OTP service is not configured.');
    }

    const challenge = await this.otpService.issue(
      adminId,
      email,
      'step_up',
      ipAddress,
    );

    return {
      challengeId: challenge.challengeId,
      sentTo: challenge.sentTo,
    };
  }

  async pushLoanDisbursement(
    dto: PushLoanPayoutDto,
    adminId: number,
  ): Promise<PushLoanResponseDto> {
    const { loanId, challengeId, otp, mode = 'NEFT' } = dto;

    await this.assertAdmin(adminId);
    await this.verifyStepUpOtp(adminId, challengeId, otp);

    const loan = await this.payoutRepository.findLoanById(loanId);
    if (!loan) {
      throw ApiError.notFound(`Loan ${loanId} not found`);
    }

    if (loan.status === 'active') {
      throw ApiError.badRequest('Loan is already disbursed and active.');
    }

    const meta = await this.payoutRepository.findEmployeeBankMeta(loan.employeeId);
    if (!meta) {
      throw ApiError.notFound(`Employee for loan ${loanId} not found`);
    }

    if (isTestAccount(meta)) {
      throw ApiError.badRequest('Bank disbursements are permanently disabled for test accounts.');
    }
    await this.assertBankSettled(loan.employeeId);

    // 1. Ensure Contact & Fund Account
    const { contactId, fundAccountId } =
      await this.ensureEmployeeFundAccount(loan.employeeId);

    // 2. Create Payout entry
    const idempotencyKey = crypto.randomUUID();
    const amountPaise = Math.round(loan.amount * 100);
    const narration = narrationOf(`Bambinos Loan ${meta.employeeCode}`);

    const record = await this.payoutRepository.createPayout({
      payoutType: 'loan',
      referenceId: String(loanId),
      employeeId: loan.employeeId,
      adminId,
      amount: loan.amount,
      amountPaise,
      razorpayPayoutId: null,
      razorpayContactId: contactId,
      razorpayFundAccountId: fundAccountId,
      status: 'processing',
      mode,
      purpose: 'salary',
      narration,
      utr: null,
      failureReason: null,
      failureDescription: null,
      failureSource: null,
      idempotencyKey,
    });

    // 3. Send to Razorpay
    let razorpayPayoutId: string;
    let finalStatus: PayoutStatus = 'processing';
    let failureReason: string | null = null;
    let failureDesc: string | null = null;

    if (this.isMockMode()) {
      razorpayPayoutId = `pout_loan_mock_${Date.now()}`;
    } else {
      try {
        const res = await fetch('https://api.razorpay.com/v1/payouts', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Payout-Idempotency': idempotencyKey,
            Authorization: this.getAuthHeader(),
          },
          body: JSON.stringify({
            account_number: env.razorpay.account,
            fund_account_id: fundAccountId,
            amount: amountPaise,
            currency: 'INR',
            mode,
            purpose: 'salary',
            queue_if_low_balance: true,
            narration,
          }),
        });

        const data: any = await res.json();
        if (!res.ok) {
          finalStatus = 'failed';
          failureReason = data?.error?.code || 'PAYOUT_FAILED';
          failureDesc = data?.error?.description || 'Razorpay loan payout failed';
          razorpayPayoutId = data?.id || `err_${Date.now()}`;
        } else {
          razorpayPayoutId = data.id;
          finalStatus = data.status || 'processing';
        }
      } catch (err: any) {
        finalStatus = 'failed';
        failureReason = 'NETWORK_ERROR';
        failureDesc = err.message || 'Error connecting to Razorpay';
        razorpayPayoutId = `err_${Date.now()}`;
      }
    }

    await this.payoutRepository.updatePayoutRazorpayInfo(
      record.id,
      razorpayPayoutId,
      finalStatus,
      failureReason,
      failureDesc
    );

    const loanNewStatus =
      finalStatus === 'failed' || finalStatus === 'rejected'
        ? 'disbursement_failed'
        : 'pending_disbursement';
    await this.payoutRepository.updateLoanDisbursement(
      loanId,
      record.id,
      loanNewStatus
    );

    return {
      loanId,
      employeeId: loan.employeeId,
      amount: loan.amount,
      payoutId: record.id,
      razorpayPayoutId,
      status: finalStatus,
      utr: null,
    };
  }

  async pushReimbursementDisbursement(
    dto: PushReimbursementPayoutDto,
    adminId: number,
  ): Promise<PushReimbursementResponseDto> {
    const { claimId, challengeId, otp, mode = 'NEFT' } = dto;

    await this.assertAdmin(adminId);
    await this.verifyStepUpOtp(adminId, challengeId, otp);

    if (!this.reimbursementRepository) {
      throw new Error('Reimbursement repository not wired.');
    }

    const claim = await this.reimbursementRepository.findById(claimId);
    if (!claim) {
      throw ApiError.notFound(`Reimbursement claim ${claimId} not found`);
    }

    if (claim.status === 'Paid') {
      throw ApiError.badRequest('This reimbursement claim has already been paid.');
    }

    if (claim.status === 'Rejected' || claim.status === 'Cancelled') {
      throw ApiError.badRequest(`Cannot disburse a claim with status: ${claim.status}`);
    }

    const payoutAmount = Number(dto.approvedAmount ?? claim.approvedAmount ?? claim.claimAmount);
    if (isNaN(payoutAmount) || payoutAmount <= 0) {
      throw ApiError.badRequest('A valid payout amount greater than ₹0 is required.');
    }

    // Before anything is written: a claim must not turn Approved and then fail on the bank check.
    await this.assertBankSettled(claim.employeeId);

    // If claim was still Pending, mark it Approved
    if (claim.status === 'Pending') {
      await this.reimbursementRepository.updateDecision(claimId, {
        status: 'Approved',
        approvedAmount: payoutAmount,
        rejectionReason: null,
        adminNotes: 'Approved with RazorpayX disbursement authorization',
        decidedBy: adminId,
      });
    }

    const meta = await this.payoutRepository.findEmployeeBankMeta(claim.employeeId);
    if (!meta) {
      throw ApiError.notFound(`Employee bank details not found for employee ${claim.employeeId}`);
    }

    if (isTestAccount(meta)) {
      throw ApiError.badRequest('Bank disbursements are permanently disabled for test accounts.');
    }

    // 1. Ensure Contact & Fund Account
    const { contactId, fundAccountId } =
      await this.ensureEmployeeFundAccount(claim.employeeId);

    // 2. Create Payout entry
    const idempotencyKey = crypto.randomUUID();
    const amountPaise = Math.round(payoutAmount * 100);
    const narration = narrationOf(`Bambinos Exp ${claim.ref}`);

    const record = await this.payoutRepository.createPayout({
      payoutType: 'reimbursement',
      referenceId: String(claimId),
      employeeId: claim.employeeId,
      adminId,
      amount: payoutAmount,
      amountPaise,
      razorpayPayoutId: null,
      razorpayContactId: contactId,
      razorpayFundAccountId: fundAccountId,
      status: 'processing',
      mode,
      purpose: 'salary',
      narration,
      utr: null,
      failureReason: null,
      failureDescription: null,
      failureSource: null,
      idempotencyKey,
    });

    // 3. Send to Razorpay
    let razorpayPayoutId: string;
    let finalStatus: PayoutStatus = 'processing';
    let failureReason: string | null = null;
    let failureDesc: string | null = null;

    if (this.isMockMode()) {
      razorpayPayoutId = `pout_reimb_mock_${Date.now()}`;
    } else {
      try {
        const res = await fetch('https://api.razorpay.com/v1/payouts', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Payout-Idempotency': idempotencyKey,
            Authorization: this.getAuthHeader(),
          },
          body: JSON.stringify({
            account_number: env.razorpay.account,
            fund_account_id: fundAccountId,
            amount: amountPaise,
            currency: 'INR',
            mode,
            purpose: 'salary',
            queue_if_low_balance: true,
            narration,
          }),
        });

        const data: any = await res.json();
        if (!res.ok) {
          finalStatus = 'failed';
          failureReason = data?.error?.code || 'PAYOUT_FAILED';
          failureDesc = data?.error?.description || 'Razorpay reimbursement payout failed';
          razorpayPayoutId = data?.id || `err_${Date.now()}`;
        } else {
          razorpayPayoutId = data.id;
          finalStatus = data.status || 'processing';
        }
      } catch (err: any) {
        finalStatus = 'failed';
        failureReason = 'NETWORK_ERROR';
        failureDesc = err.message || 'Error connecting to Razorpay';
        razorpayPayoutId = `err_${Date.now()}`;
      }
    }

    await this.payoutRepository.updatePayoutRazorpayInfo(
      record.id,
      razorpayPayoutId,
      finalStatus,
      failureReason,
      failureDesc
    );

    if (finalStatus !== 'failed' && finalStatus !== 'rejected') {
      const today = new Date().toISOString().slice(0, 10);
      await this.reimbursementRepository.markPaid(claimId, {
        paymentDate: today,
        paymentReference: `RazorpayX: ${razorpayPayoutId}`,
      });
    }

    return {
      claimId,
      employeeId: claim.employeeId,
      amount: payoutAmount,
      payoutId: record.id,
      razorpayPayoutId,
      status: finalStatus,
      utr: null,
    };
  }
  private async applyOutcomeToLinkedRecords(
    updated: PayoutRecord,
    status: string,
  ): Promise<void> {
    if (updated.payoutType === 'loan') {
      const loanId = Number(updated.referenceId);
      if (loanId > 0) {
        if (status === 'processed') {
          await this.payoutRepository.updateLoanDisbursement(
            loanId,
            updated.id,
            'active',
          );
        } else if (status === 'failed' || status === 'reversed') {
          await this.payoutRepository.updateLoanDisbursement(
            loanId,
            updated.id,
            'disbursement_failed',
          );
        }
      }
      return;
    }

    if (updated.payoutType === 'salary' && this.payrollRepository) {
      if (status === 'processed') {
        const changed = await this.payrollRepository.markSlipPayoutOutcome(updated.id, 'paid');
        if (changed) {
          await this.payrollRepository.recordAudit(
            updated.adminId,
            'payroll.paid',
            'payroll_slip',
            changed.slipId,
            {
              employeeId: changed.employeeId,
              month: changed.month,
              payoutId: updated.id,
              status,
            },
          );
        }
      } else if (
        status === 'failed' ||
        status === 'rejected' ||
        status === 'cancelled' ||
        status === 'reversed'
      ) {
        const changed = await this.payrollRepository.markSlipPayoutOutcome(updated.id, 'failed');
        if (changed) {
          await this.payrollRepository.recordAudit(
            updated.adminId,
            'payroll.payout_failed',
            'payroll_slip',
            changed.slipId,
            {
              employeeId: changed.employeeId,
              month: changed.month,
              payoutId: updated.id,
              status,
            },
          );
        }
      }
    }
  }

  async processWebhook(
    _event: string,
    payload: any,
    signature?: string,
    rawBody?: Buffer | string,
  ): Promise<{ handled: boolean; message: string }> {
    this.verifyWebhookSignature(signature, rawBody);

    const entity = payload?.payout?.entity || payload?.entity || payload;
    const payoutId = entity?.id;
    const status = entity?.status;
    const utr = entity?.utr || null;
    const failureReason = entity?.status_details?.reason || null;
    const failureDesc = entity?.status_details?.description || null;

    if (!payoutId || !status) {
      return { handled: false, message: 'Missing payout id or status in payload' };
    }

    const existing = await this.payoutRepository.findPayoutByRazorpayId(payoutId);
    if (!existing) {
      return { handled: false, message: `Payout ${payoutId} not found in database` };
    }

    // Repeated identical event changes nothing.
    if (existing.status === status && (!utr || existing.utr === utr)) {
      await this.applyOutcomeToLinkedRecords(existing, status);
      return {
        handled: true,
        message: `Payout ${payoutId} already ${status}`,
      };
    }

    const updated = await this.payoutRepository.updatePayoutStatusByRazorpayId(
      payoutId,
      status,
      utr,
      failureReason,
      failureDesc
    );

    if (!updated) {
      return { handled: false, message: `Payout ${payoutId} not found in database` };
    }

    await this.applyOutcomeToLinkedRecords(updated, status);

    return {
      handled: true,
      message: `Payout ${payoutId} updated to ${status}` + (utr ? ` (UTR: ${utr})` : ''),
    };
  }

  async reconcileFromCsv(csvContent: string, adminId: number): Promise<CsvReconciliationResult> {
    await this.assertAdmin(adminId);
    const lines = csvContent.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);

    if (lines.length <= 1) {
      return {
        totalRows: 0,
        updatedCount: 0,
        notFoundCount: 0,
        skippedCount: 0,
        details: [],
      };
    }

    // Split headers
    const headerLine = lines[0];
    const delimiter = headerLine.includes('	') ? '	' : ',';
    const headers = headerLine.split(delimiter).map((h) => h.replace(/^["']|["']$/g, '').trim().toLowerCase());

    // Find key column indexes
    let idIdx = headers.findIndex((h) => h.includes('payout_id') || h === 'id' || h.includes('payout id'));
    let statusIdx = headers.findIndex((h) => h.includes('status'));
    let utrIdx = headers.findIndex((h) => h.includes('utr') || h.includes('bank_ref') || h.includes('reference'));

    // Fallbacks matching bambinos-admin (col 0: id, col 6: status, col 7: utr)
    if (idIdx === -1) idIdx = 0;
    if (statusIdx === -1 && headers.length > 6) statusIdx = 6;
    if (utrIdx === -1 && headers.length > 7) utrIdx = 7;

    const details: CsvReconciliationResult['details'] = [];
    let updatedCount = 0;
    let notFoundCount = 0;
    let skippedCount = 0;

    for (let i = 1; i < lines.length; i++) {
      const row = lines[i].split(delimiter).map((col) => col.replace(/^["']|["']$/g, '').trim());
      const rawPayoutId = row[idIdx];
      const rawStatus = row[statusIdx]?.toLowerCase();
      const rawUtr = utrIdx >= 0 ? row[utrIdx] : undefined;

      if (!rawPayoutId || !rawStatus) {
        skippedCount++;
        continue;
      }

      const updated = await this.payoutRepository.updatePayoutStatusByRazorpayId(
        rawPayoutId,
        rawStatus as PayoutStatus,
        rawUtr || null
      );

      if (updated) {
        updatedCount++;
        details.push({
          payoutId: rawPayoutId,
          newStatus: rawStatus,
          utr: rawUtr,
          updated: true,
        });

        await this.applyOutcomeToLinkedRecords(updated, rawStatus);
      } else {
        notFoundCount++;
        details.push({
          payoutId: rawPayoutId,
          newStatus: rawStatus,
          utr: rawUtr,
          updated: false,
        });
      }
    }

    return {
      totalRows: lines.length - 1,
      updatedCount,
      notFoundCount,
      skippedCount,
      details,
    };
  }

  async getPayoutsForMonth(month: string, adminId: number): Promise<PayoutRecord[]> {
    await this.assertAdmin(adminId);
    return this.payoutRepository.listPayoutsForMonth(month);
  }

}
