import { PAN_SQL, higherTdsReason, readPanStatus } from "./salary.domain";
import { Pool, RowDataPacket } from "mysql2/promise";
import { maskAccount } from "../../shared/bank-mask";
import {
  EmployeeSalaryMeta,
  ISalaryRepository,
  LoanRow,
} from "./salary.repository.interface";
import type { PaidMonth } from "./salary.domain";

interface EmpRow extends RowDataPacket {
  id: number;
  employee_code: string;
  full_name: string;
  designation: string | null;
  department: string | null;
  date_of_joining: string;
  date_of_leaving: string | null;
  pan: string | null;
  uan: string | null;
  account_no: string | null;
  ifsc_code: string | null;
  work_state: string;
  employment_type: string;
  pan_status: string | null;
}

interface LRow extends RowDataPacket, LoanRow {}
interface PushRow extends RowDataPacket {
  reference_id: string;
  lop_days: string | null;
  lop_rate: string | null;
  arrears_amount: string | null;
}

export class SalaryRepository implements ISalaryRepository {
  constructor(private readonly pool: Pool) {}

  async findEmployeeMeta(employeeId: number): Promise<EmployeeSalaryMeta | null> {
    const [rows] = await this.pool.execute<EmpRow[]>(
      `SELECT e.id, e.employee_code, e.full_name, e.designation,
              COALESCE(d.name, e.department) AS department,
              e.date_of_joining, e.date_of_leaving, ${PAN_SQL} AS pan, e.uan, e.account_no, e.ifsc_code,
              e.work_state, e.employment_type, e.pan_status
         FROM hrms_employees e
         LEFT JOIN departments d ON d.id = e.department_id
         LEFT JOIN admins a ON a.id = e.admin_id AND a.deleted_at IS NULL
        WHERE e.id = ?`,
      [employeeId],
    );
    const r = rows[0];
    if (!r) return null;

    const isContractor =
      (r.employment_type || "").toLowerCase().includes("contract") ||
      (r.designation || "").toLowerCase().includes("contract") ||
      (r.department || "").toLowerCase().includes("contract");

    return {
      id: r.id,
      code: r.employee_code,
      name: r.full_name,
      title: r.designation || "Associate",
      department: r.department || "General",
      dateOfJoining: r.date_of_joining,
      dateOfLeaving: r.date_of_leaving,
      pan: r.pan || "PENDING",
      uan: r.uan || "—",
      // Slips are printed and emailed: last four digits only.
      bankAccount: maskAccount(r.account_no) ?? "—",
      ifsc: r.ifsc_code || "—",
      workState: r.work_state || "Karnataka",
      isContractor,
      higherTds: higherTdsReason(r.pan, readPanStatus(r.pan_status)),
    };
  }

  async findActiveLoans(employeeId: number): Promise<LoanRow[]> {
    const [rows] = await this.pool.execute<LRow[]>(
      `SELECT id, employee_id, purpose, principal, emi, interest_rate,
              start_month, tenure_months, status
         FROM hrms_employee_loans
        WHERE employee_id = ? AND status = 'active'
        ORDER BY id DESC`,
      [employeeId],
    );
    return rows;
  }

  async findActiveLoan(employeeId: number): Promise<LoanRow | null> {
    const [rows] = await this.pool.execute<LRow[]>(
      `SELECT id, employee_id, purpose, principal, emi, interest_rate,
              start_month, tenure_months, status
         FROM hrms_employee_loans
        WHERE employee_id = ? AND status = 'active'
        ORDER BY id DESC
        LIMIT 1`,
      [employeeId],
    );
    return rows[0] || null;
  }

  async findSalaryPushes(employeeId: number): Promise<Map<string, PaidMonth | null>> {
    const [rows] = await this.pool.execute<PushRow[]>(
      `SELECT reference_id, lop_days, lop_rate, arrears_amount
         FROM hrms_payouts
        WHERE employee_id = ?
          AND payout_type = 'salary'
          AND status NOT IN ('failed', 'reversed', 'rejected', 'cancelled')`,
      [employeeId],
    );
    const out = new Map<string, PaidMonth | null>();
    for (const r of rows) {
      const month = String(r.reference_id).slice(0, 7);
      out.set(
        month,
        r.lop_days == null
          ? null
          : {
              month,
              lopDays: Number(r.lop_days),
              lopRate: Number(r.lop_rate ?? 0),
              arrearsAmount: Number(r.arrears_amount ?? 0),
            },
      );
    }
    return out;
  }
}
