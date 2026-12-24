import type { HigherTdsReason } from "./salary.domain";
export interface SalarySlipEmployee {
  id: number;
  code: string;
  name: string;
  title: string;
  department: string;
  dateOfJoining: string;
  pan: string;
  uan: string;
  bankAccount: string;
  ifsc: string;
  workState: string;
}

export interface SalarySlipEarnings {
  basic: number;
  hra: number;
  special: number;
  /**
   * Settles months already paid: + arrears (a day given back), − recovery (a
   * day taken back). Included in gross. Zero on most slips.
   */
  arrears: number;
  /** One-off amounts HR added for the month. Included in gross; no PF on them. */
  incentive: number;
  bonus: number;
  otherEarnings: { label: string; amount: number }[];
  gross: number;
}

export interface SalarySlipDeductions {
  employeePf: number;
  professionalTax: number;
  tds: number;
  /** Extra TDS the month's one-off earnings cause. */
  oneOffTds: number;
  loanEmi: number;
  otherDeductions: { label: string; amount: number }[];
  total: number;
}

export interface SalarySlipEmployer {
  employerPf: number;
  eps: number;
  employerEpf: number;
  pfWage: number;
}

export interface SalarySlipYtd {
  annualCtc: number;
  annualTax: number;
  tdsDeductedTillDate: number;
}

export interface SalarySlip {
  payMonth: string;
  monthLabel: string;
  monthDays: number;
  payableDays: number;
  lopDays: number;
  lopAmount: number;
  /** One day of pay this month — what a LOP day costs, and what arrears are paid at. */
  lopRate: number;
  isContractor: boolean;
  employee: SalarySlipEmployee;
  earnings: SalarySlipEarnings;
  deductions: SalarySlipDeductions;
  netPay: number;
  netPayWords: string;
  employer: SalarySlipEmployer;
  ytd: SalarySlipYtd;
  status: "Paid" | "Provisional";
  isFrozen: boolean;
  /** Set when this slip's TDS was taken at the higher rate (PAN inoperative / missing). */
  higherTds: HigherTdsReason | null;
}

export interface AnnualStructureView {
  /** A contractor: whole fee paid, no PF/HRA/gratuity, flat TDS (contractorTdsRate). */
  isContractor: boolean;
  contractorTdsRate?: number;
  ctc: number;
  basicAnnual: number;
  basicMonthly: number;
  hraAnnual: number;
  hraMonthly: number;
  specialAnnual: number;
  specialMonthly: number;
  eePfAnnual: number;
  eePfMonthly: number;
  erPfAnnual: number;
  erPfMonthly: number;
  gratuityAnnual: number;
  gratuityMonthly: number;
  grossAnnual: number;
  grossMonthly: number;
  variablePay: number;
  bonus: number;
  annualTax: number;
  /** Set when the higher TDS rate applies to them now. */
  higherTds: HigherTdsReason | null;
}

export interface PayslipHistoryItem {
  monthKey: string;
  monthLabel: string;
  netPay: number;
  status: "Paid" | "Generated";
}

export interface EmployeeLoanView {
  id: number;
  purpose: string;
  principal: number;
  emi: number;
  interestRate: number;
  startMonth: string;
  tenureMonths: number;
  paidMonths: number;
  repaidAmount: number;
  outstandingAmount: number;
  finalMonth: string;
  status: string;
}

export interface CompanyConfig {
  name: string;
  address: string;
  pan: string;
  tan: string;
  fy: string;
  ay: string;
}

export interface MySalaryView {
  isAdmin: boolean;
  slip: SalarySlip | null;
  annualStructure: AnnualStructureView;
  history: PayslipHistoryItem[];
  loan: EmployeeLoanView | null;
  company: CompanyConfig;
  /**
   * The pay this slip is built from is a dummy figure, not the employee's
   * real salary. Payouts refuse to send money on it.
   */
  isPlaceholderPay: boolean;
}
