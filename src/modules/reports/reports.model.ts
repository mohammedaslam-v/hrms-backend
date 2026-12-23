export type ReportType =
  | 'activity_log'
  | 'attendance'
  | 'attsummary'
  | 'late'
  | 'nologin'
  | 'lop'
  | 'active'
  | 'salary'
  | 'income_tax'
  | 'loan'
  | 'loan_details'
  | 'net_pay'
  | 'pf'
  | 'provident_fund'
  | 'pt'
  | 'profession_tax'
  | 'tds'
  | 'appraisals'
  | 'all_employees'
  | 'recent_joinees'
  | 'recent_resignees'
  | 'leave'
  | 'goals'
  | 'basic'
  | 'shift_roster'
  | 'productivity_lop'
  | 'breaks';

export interface ReportColumn {
  key: string;
  label: string;
  align?: 'left' | 'center' | 'right';
  isNumeric?: boolean;
  isCurrency?: boolean;
  width?: string;
}

export interface ReportMeta {
  companyName: string;
  companyAddress: string;
  reportTitle: string;
  reportSubtitle?: string;
  periodLabel?: string;
  generatedAt: string;
  totalRecords: number;
  note?: string;
}

export interface ReportResult {
  type: ReportType;
  meta: ReportMeta;
  columns: ReportColumn[];
  rows: Record<string, any>[];
  totals?: Record<string, number | string>;
  note?: string;
}

export interface ReportFilterDto {
  type: ReportType;
  period?: 'daily' | 'weekly' | 'monthly' | 'range' | 'fytd';
  date?: string;
  week?: string;
  month?: string;
  from?: string;
  to?: string;
  state?: string;
  department?: string;
  departmentId?: number;
  employeeId?: number | string;
  /**
   * The screen's search box, passed through so a download matches what the
   * person is looking at. Filtering to one employee on screen and then getting
   * a CSV of all 718 rows is the kind of mismatch nobody notices until the
   * wrong file has been sent on.
   */
  search?: string;
  lopCategory?: 'all' | 'half_day' | 'full_day';
  /** The screen's Status dropdown (exact match on the row's status cell); download only. */
  status?: string;
  /** The screen's Work mode dropdown (exact match on the row's workMode cell); download only. */
  workMode?: string;
}

export interface ReportCatalogItem {
  type: ReportType;
  title: string;
  category: 'Attendance' | 'Payroll' | 'People';
  description: string;
  filterType: 'month' | 'range' | 'none' | 'month_state' | 'period';
}
