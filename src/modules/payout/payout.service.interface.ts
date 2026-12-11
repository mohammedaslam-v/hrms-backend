import {
  RequestPayoutOtpResponseDto,
  PushLoanPayoutDto,
  PushReimbursementPayoutDto,
  PushReimbursementResponseDto,
  PushSalaryPayoutDto,
  PushSingleSalaryPayoutDto,
  PushSalaryResponseDto,
  PushSalaryResultItem,
  PushLoanResponseDto,
  CsvReconciliationResult,
  PayoutRecord,
} from './payout.model';

export interface IPayoutService {
  ensureEmployeeFundAccount(
    employeeId: number,
  ): Promise<{ contactId: string; fundAccountId: string }>;
  pushSalaryPayouts(
    dto: PushSalaryPayoutDto,
    adminId: number,
  ): Promise<PushSalaryResponseDto>;
  pushSingleSalaryPayout(
    dto: PushSingleSalaryPayoutDto,
    adminId: number,
  ): Promise<PushSalaryResultItem>;
  requestPayoutOtp(
    adminId: number,
    ipAddress: string | null,
  ): Promise<RequestPayoutOtpResponseDto>;
  pushLoanDisbursement(
    dto: PushLoanPayoutDto,
    adminId: number,
  ): Promise<PushLoanResponseDto>;
  pushReimbursementDisbursement(
    dto: PushReimbursementPayoutDto,
    adminId: number,
  ): Promise<PushReimbursementResponseDto>;
  processWebhook(
    event: string,
    payload: any,
    signature?: string,
    rawBody?: Buffer | string,
  ): Promise<{ handled: boolean; message: string }>;
  reconcileFromCsv(csvContent: string, adminId: number): Promise<CsvReconciliationResult>;
  getPayoutsForMonth(month: string, adminId: number): Promise<PayoutRecord[]>;
}
