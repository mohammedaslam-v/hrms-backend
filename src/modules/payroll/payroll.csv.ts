import type { PayrollEmployeeItem } from './payroll.model';

export type PayrollCsvType = 'salary' | 'pf' | 'pt' | 'tds';

export const isPayrollCsvType = (value: unknown): value is PayrollCsvType =>
  value === 'salary' || value === 'pf' || value === 'pt' || value === 'tds';

const sumLines = (lines: readonly { amount: number }[]): number =>
  lines.reduce((acc, l) => acc + l.amount, 0);

/** Escapes a CSV cell and neutralizes spreadsheet formula prefixes on text values. */
function csvCell(value: string | number | null | undefined): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const safe =
    /^[=+\-@\t\r]/.test(raw) && !/^-\d+(\.\d+)?$/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}

function toCsv(headers: string[], rows: (string | number | null | undefined)[][]): string {
  return [headers.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\n');
}

/**
 * Builds the monthly CSV export from saved slips (`item.figures != null`).
 * Uncalculated rows without a saved slip are omitted.
 */
export function buildPayrollCsv(
  type: PayrollCsvType,
  employees: readonly PayrollEmployeeItem[],
): string {
  const saved = employees.filter((e) => e.figures != null);

  if (type === 'salary') {
    const headers = [
      'Employee Code',
      'Name',
      'Department',
      'Designation',
      'Status',
      'Bank Name',
      'Account No',
      'IFSC',
      'Basic',
      'HRA',
      'Special',
      'Arrears',
      'Incentive',
      'Bonus',
      'Other earnings',
      'Gross Pay',
      'Employee PF',
      'Professional Tax',
      'TDS',
      'One-off TDS',
      'Loan EMI',
      'Other deductions',
      'Total Deductions',
      'Net Pay',
      'UTR',
    ];
    const rows = saved.map((e) => {
      const f = e.figures!;
      return [
        e.employeeCode,
        e.fullName,
        e.department,
        e.designation,
        e.status,
        e.bankName || '—',
        e.accountNo || '—',
        e.ifscCode || '—',
        f.basic,
        f.hra,
        f.special,
        f.arrears,
        f.incentive,
        f.bonus,
        sumLines(f.otherEarnings),
        f.gross,
        f.employeePf,
        f.professionalTax,
        f.tds + f.oneOffTds,
        f.oneOffTds,
        f.loanEmi,
        sumLines(f.otherDeductions),
        f.totalDeductions,
        f.netPay,
        e.utr || '—',
      ];
    });
    return toCsv(headers, rows);
  }

  if (type === 'pf') {
    const headers = [
      'Employee Code',
      'Name',
      'Status',
      'PF Wage',
      'Basic Pay',
      'Employee PF (12%)',
      'Employer PF (12%)',
      'Total PF',
      'UTR',
    ];
    const rows = saved.map((e) => {
      const f = e.figures!;
      return [
        e.employeeCode,
        e.fullName,
        e.status,
        f.pfWage,
        f.basic,
        f.employeePf,
        f.employerPf,
        f.employeePf + f.employerPf,
        e.utr || '—',
      ];
    });
    return toCsv(headers, rows);
  }

  if (type === 'pt') {
    const headers = [
      'Employee Code',
      'Name',
      'Status',
      'Work State',
      'Gross Pay',
      'Professional Tax (PT)',
      'UTR',
    ];
    const rows = saved.map((e) => {
      const f = e.figures!;
      return [
        e.employeeCode,
        e.fullName,
        e.status,
        e.workState,
        f.gross,
        f.professionalTax,
        e.utr || '—',
      ];
    });
    return toCsv(headers, rows);
  }

  const headers = [
    'Employee Code',
    'Name',
    'Status',
    'Gross Pay',
    'Regular TDS',
    'One-off TDS',
    'TDS',
    'UTR',
  ];
  const rows = saved.map((e) => {
    const f = e.figures!;
    return [
      e.employeeCode,
      e.fullName,
      e.status,
      f.gross,
      f.tds,
      f.oneOffTds,
      f.tds + f.oneOffTds,
      e.utr || '—',
    ];
  });
  return toCsv(headers, rows);
}
