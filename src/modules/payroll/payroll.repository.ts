import { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { IFieldCipher } from '../../shared/field-cipher';
import { recordAudit } from '../../shared/audit';
import {
  type AdjustmentKind,
  type PayrollAdjustment,
  type RunStatus,
  type SlipStatus,
  openAdjustment,
  openSlip,
  openTotals,
  sealAdjustment,
  sealSlip,
  sealTotals,
  totalsOf,
} from './payroll.domain';
import {
  CloseRunOutcome,
  IPayrollRepository,
  LockSlipForPayoutResult,
  PayrollEmployeeDbRow,
  PayrollPayoutDbInfo,
  PayrollRunRow,
  PayrollSlipRow,
  SaveAdjustmentsOutcome,
  SlipToSave,
  StoredAdjustment,
} from './payroll.repository.interface';

type Db = Pool | PoolConnection;

const EMPLOYEE_COLUMNS = `e.id, e.employee_code, e.full_name, e.designation,
       COALESCE(d.name, e.department) AS department,
       e.employment_type, e.work_state, e.date_of_joining, e.date_of_leaving,
       e.bank_name, e.account_no, e.ifsc_code`;

const RUN_SELECT = `SELECT r.id, r.pay_month, r.status, r.employee_count, r.totals_enc,
       r.last_refreshed_at, r.closed_at,
       rb.full_name AS refreshed_by_name, cb.full_name AS closed_by_name
  FROM hrms_payroll_runs r
  LEFT JOIN hrms_employees rb ON rb.id = r.last_refreshed_by
  LEFT JOIN hrms_employees cb ON cb.id = r.closed_by`;

const SLIP_SELECT = `SELECT id, employee_id, pay_month, status, is_contractor, month_days,
       payable_days, lop_days, lop_overridden, payload_enc, payout_id, computed_at, paid_at,
       hold_reason, held_at,
       (SELECT hb.full_name FROM hrms_employees hb WHERE hb.id = hrms_payroll_slips.held_by) AS held_by_name
  FROM hrms_payroll_slips`;

const ADJUSTMENT_SELECT = `SELECT a.id, a.employee_id, a.pay_month, a.kind, a.payload_enc, a.created_at,
       e.full_name AS created_by_name
  FROM hrms_payroll_adjustments a
  LEFT JOIN hrms_employees e ON e.id = a.created_by`;

/**
 * Figures are written only by this statement. A slip that is processing or
 * paid keeps every column as it was: its money has left, or is leaving. Status
 * itself is never set here, so draft, failed and on hold stay what they were.
 * (MySQL has no WHERE on ON DUPLICATE KEY UPDATE, hence one IF per column.)
 */
const UPSERT_SLIP = `INSERT INTO hrms_payroll_slips
    (payroll_run_id, employee_id, pay_month, status, is_contractor, month_days,
     payable_days, lop_days, lop_overridden, payload_enc, computed_at, computed_by)
  VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, NOW(), ?)
  ON DUPLICATE KEY UPDATE
    is_contractor  = IF(status IN ('processing','paid'), is_contractor,  VALUES(is_contractor)),
    month_days     = IF(status IN ('processing','paid'), month_days,     VALUES(month_days)),
    payable_days   = IF(status IN ('processing','paid'), payable_days,   VALUES(payable_days)),
    lop_days       = IF(status IN ('processing','paid'), lop_days,       VALUES(lop_days)),
    lop_overridden = IF(status IN ('processing','paid'), lop_overridden, VALUES(lop_overridden)),
    payload_enc    = IF(status IN ('processing','paid'), payload_enc,    VALUES(payload_enc)),
    computed_by    = IF(status IN ('processing','paid'), computed_by,    VALUES(computed_by)),
    computed_at    = IF(status IN ('processing','paid'), computed_at,    VALUES(computed_at))`;

export class PayrollRepository implements IPayrollRepository {
  constructor(
    private readonly pool: Pool,
    private readonly cipher: IFieldCipher,
  ) {}

  // ───────────────────────────── roster ─────────────────────────────

  async findActiveEmployeesForMonth(startDate: string, endDate: string): Promise<PayrollEmployeeDbRow[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${EMPLOYEE_COLUMNS}
         FROM hrms_employees e
         LEFT JOIN departments d ON d.id = e.department_id
        WHERE e.date_of_joining <= ?
          AND (e.date_of_leaving IS NULL OR e.date_of_leaving >= ?)
          AND e.deleted_at IS NULL
        ORDER BY e.id ASC`,
      [endDate, startDate],
    );
    return rows.map(toEmployee);
  }

  async findEmployeesByIds(ids: number[]): Promise<PayrollEmployeeDbRow[]> {
    if (ids.length === 0) return [];
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT ${EMPLOYEE_COLUMNS}
         FROM hrms_employees e
         LEFT JOIN departments d ON d.id = e.department_id
        WHERE e.id IN (?)
        ORDER BY e.id ASC`,
      [ids],
    );
    return rows.map(toEmployee);
  }

  async findPayoutsMapForMonth(monthDate: string): Promise<Map<number, PayrollPayoutDbInfo>> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id, employee_id, razorpay_payout_id, status, utr, failure_reason
         FROM hrms_payouts
        WHERE payout_type = 'salary' AND reference_id = ?
        ORDER BY id ASC`,
      [monthDate],
    );

    // Ordered by id, so a retry's newer payout replaces the failed one.
    const map = new Map<number, PayrollPayoutDbInfo>();
    for (const r of rows) {
      map.set(Number(r.employee_id), {
        id: Number(r.id),
        razorpayPayoutId: r.razorpay_payout_id ? String(r.razorpay_payout_id) : null,
        status: String(r.status),
        utr: r.utr ? String(r.utr) : null,
        failureReason: r.failure_reason ? String(r.failure_reason) : null,
      });
    }
    return map;
  }

  // ─────────────────────────── runs and slips ───────────────────────────

  async findRun(month: string): Promise<PayrollRunRow | null> {
    return this.readRun(this.pool, month);
  }

  async findSlips(month: string): Promise<PayrollSlipRow[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `${SLIP_SELECT} WHERE pay_month = ? ORDER BY employee_id ASC`,
      [month],
    );
    return rows.map((r) => this.toSlip(r));
  }

  async findSlip(employeeId: number, month: string): Promise<PayrollSlipRow | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `${SLIP_SELECT} WHERE employee_id = ? AND pay_month = ?`,
      [employeeId, month],
    );
    return rows.length ? this.toSlip(rows[0]) : null;
  }

  async findSlipsForEmployee(employeeId: number, months: string[]): Promise<PayrollSlipRow[]> {
    if (months.length === 0) return [];
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `${SLIP_SELECT} WHERE employee_id = ? AND pay_month IN (?) ORDER BY pay_month ASC`,
      [employeeId, months],
    );
    return rows.map((r) => this.toSlip(r));
  }

  // ─────────────────────────── adjustments ───────────────────────────

  async findAdjustments(employeeId: number, month: string): Promise<StoredAdjustment[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `${ADJUSTMENT_SELECT}
        WHERE a.employee_id = ? AND a.pay_month = ? AND a.deleted_at IS NULL
        ORDER BY a.id ASC`,
      [employeeId, month],
    );
    return rows.map((r) => this.toAdjustment(r));
  }

  async findAdjustmentsForMonth(month: string): Promise<StoredAdjustment[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `${ADJUSTMENT_SELECT}
        WHERE a.pay_month = ? AND a.deleted_at IS NULL
        ORDER BY a.id ASC`,
      [month],
    );
    return rows.map((r) => this.toAdjustment(r));
  }

  async adjustmentsFor(employeeId: number, month: string): Promise<PayrollAdjustment[]> {
    return (await this.findAdjustments(employeeId, month)).map((a) => a.adjustment);
  }

  async lopOverridesFor(employeeId: number, months: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (months.length === 0) return out;
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT pay_month, payload_enc
         FROM hrms_payroll_adjustments
        WHERE employee_id = ? AND kind = 'lop_override' AND deleted_at IS NULL
          AND pay_month IN (?)
        ORDER BY id ASC`,
      [employeeId, months],
    );
    // Oldest first, so the latest override of a month is the one kept.
    for (const r of rows) {
      const month = String(r.pay_month);
      const a = openAdjustment(employeeId, month, 'lop_override', String(r.payload_enc), this.cipher);
      if (a.kind === 'lop_override') out.set(month, a.lopDays);
    }
    return out;
  }

  // ───────────────────────────── writes ─────────────────────────────

  async saveRefresh(
    month: string,
    slips: SlipToSave[],
    rosterIds: number[],
    by: number,
  ): Promise<PayrollRunRow | null> {
    return this.inTransaction(async (conn) => {
      const run = await this.lockRun(conn, month);
      if (run.status === 'closed') return null;

      for (const slip of slips) await this.upsertSlip(conn, run.id, month, slip, by);

      // People no longer on the roster lose their draft. Anything past draft
      // stays: it has been held, paid or tried.
      if (rosterIds.length) {
        await conn.query(
          `DELETE FROM hrms_payroll_slips
            WHERE pay_month = ? AND status = 'draft' AND employee_id NOT IN (?)`,
          [month, rosterIds],
        );
      } else {
        await conn.execute(`DELETE FROM hrms_payroll_slips WHERE pay_month = ? AND status = 'draft'`, [month]);
      }

      await this.resealTotals(conn, month);
      await conn.execute(
        `UPDATE hrms_payroll_runs SET last_refreshed_at = NOW(), last_refreshed_by = ? WHERE pay_month = ?`,
        [by, month],
      );
      return this.readRun(conn, month);
    });
  }

  async saveAdjustments(
    employeeId: number,
    month: string,
    adjustments: PayrollAdjustment[],
    slip: SlipToSave | null,
    by: number,
  ): Promise<SaveAdjustmentsOutcome> {
    return this.inTransaction(async (conn) => {
      const run = await this.lockRun(conn, month);
      if (run.status === 'closed') return 'closed';

      const [current] = await conn.execute<RowDataPacket[]>(
        `SELECT status FROM hrms_payroll_slips WHERE employee_id = ? AND pay_month = ? FOR UPDATE`,
        [employeeId, month],
      );
      const status = current.length ? (String(current[0].status) as SlipStatus) : null;
      if (status === 'processing' || status === 'paid') return 'not_editable';

      await conn.execute(
        `UPDATE hrms_payroll_adjustments
            SET deleted_at = NOW(), deleted_by = ?
          WHERE employee_id = ? AND pay_month = ? AND deleted_at IS NULL`,
        [by, employeeId, month],
      );
      for (const a of adjustments) {
        await conn.execute(
          `INSERT INTO hrms_payroll_adjustments (employee_id, pay_month, kind, payload_enc, created_by)
           VALUES (?, ?, ?, ?, ?)`,
          [employeeId, month, a.kind, sealAdjustment(employeeId, month, a, this.cipher), by],
        );
      }

      if (slip) await this.upsertSlip(conn, run.id, month, slip, by);
      await this.resealTotals(conn, month);
      return 'saved';
    });
  }

  async setSlipStatus(
    employeeId: number,
    month: string,
    to: SlipStatus,
    from: SlipStatus[],
    hold: { reason: string; by: number } | null = null,
  ): Promise<boolean> {
    if (from.length === 0) return false;
    const [result] = await this.pool.query<ResultSetHeader>(
      `UPDATE hrms_payroll_slips s
         JOIN hrms_payroll_runs r ON r.pay_month = s.pay_month
          SET s.status = ?, s.hold_reason = ?, s.held_by = ?, s.held_at = IF(? IS NULL, NULL, NOW())
        WHERE s.employee_id = ? AND s.pay_month = ? AND s.status IN (?) AND r.status = 'open'`,
      [to, hold?.reason ?? null, hold?.by ?? null, hold?.by ?? null, employeeId, month, from],
    );
    return result.affectedRows === 1;
  }

  async lockSlipForPayout(employeeId: number, month: string): Promise<LockSlipForPayoutResult> {
    return this.inTransaction(async (conn) => {
      const [runs] = await conn.execute<RowDataPacket[]>(
        `SELECT id, status FROM hrms_payroll_runs WHERE pay_month = ? FOR UPDATE`,
        [month],
      );
      if (!runs.length) return { ok: false, reason: 'no_run' };
      if (String(runs[0].status) === 'closed') return { ok: false, reason: 'closed' };

      const [slips] = await conn.execute<RowDataPacket[]>(
        `${SLIP_SELECT} WHERE employee_id = ? AND pay_month = ? FOR UPDATE`,
        [employeeId, month],
      );
      if (!slips.length) return { ok: false, reason: 'not_found' };

      const slip = this.toSlip(slips[0]);
      if (slip.status !== 'draft' && slip.status !== 'failed') {
        return { ok: false, reason: 'not_payable', status: slip.status };
      }

      await conn.execute(
        `UPDATE hrms_payroll_slips SET status = 'processing' WHERE id = ?`,
        [slip.id],
      );
      return { ok: true, slip: { ...slip, status: 'processing' } };
    });
  }

  async releaseSlipLock(slipId: number, to: 'draft' | 'failed'): Promise<boolean> {
    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE hrms_payroll_slips SET status = ? WHERE id = ? AND status = 'processing'`,
      [to, slipId],
    );
    return result.affectedRows === 1;
  }

  async linkSlipPayout(slipId: number, payoutId: number): Promise<void> {
    await this.pool.execute(
      `UPDATE hrms_payroll_slips SET payout_id = ? WHERE id = ?`,
      [payoutId, slipId],
    );
  }

  async markSlipPayoutOutcome(
    payoutId: number,
    outcome: 'paid' | 'failed',
  ): Promise<{ slipId: number; employeeId: number; month: string } | null> {
    return this.inTransaction(async (conn) => {
      const [rows] = await conn.execute<RowDataPacket[]>(
        `SELECT id, employee_id, pay_month, status
           FROM hrms_payroll_slips
          WHERE payout_id = ?
          LIMIT 1
          FOR UPDATE`,
        [payoutId],
      );
      if (!rows.length) return null;

      const slipId = Number(rows[0].id);
      const employeeId = Number(rows[0].employee_id);
      const month = String(rows[0].pay_month);
      const currentStatus = String(rows[0].status) as SlipStatus;

      if (outcome === 'paid') {
        if (currentStatus === 'paid') return null;
        await conn.execute(
          `UPDATE hrms_payroll_slips
              SET status = 'paid',
                  paid_at = COALESCE(paid_at, NOW())
            WHERE id = ?`,
          [slipId],
        );
      } else {
        if (currentStatus === 'failed') return null;
        await conn.execute(
          `UPDATE hrms_payroll_slips
              SET status = 'failed'
            WHERE id = ?`,
          [slipId],
        );
      }

      return { slipId, employeeId, month };
    });
  }

  async closeRun(month: string, by: number): Promise<CloseRunOutcome> {
    return this.inTransaction(async (conn) => {
      const [runs] = await conn.execute<RowDataPacket[]>(
        `SELECT status FROM hrms_payroll_runs WHERE pay_month = ? FOR UPDATE`,
        [month],
      );
      if (!runs.length || runs[0].status !== 'open') return 'not_open';

      // Same rule as canCloseMonth, checked again under the lock.
      const [waiting] = await conn.execute<RowDataPacket[]>(
        `SELECT COUNT(*) AS n FROM hrms_payroll_slips
          WHERE pay_month = ? AND status NOT IN ('paid', 'on_hold')`,
        [month],
      );
      if (Number(waiting[0].n) > 0) return 'unpaid';

      await conn.execute(
        `UPDATE hrms_payroll_runs SET status = 'closed', closed_at = NOW(), closed_by = ? WHERE pay_month = ?`,
        [by, month],
      );
      return 'closed';
    });
  }

  async recordAudit(
    actor: number,
    action: string,
    entityType: string,
    entityId: number | null,
    after: unknown,
  ): Promise<void> {
    await recordAudit(this.pool, { actorEmployeeId: actor, action, entityType, entityId, before: null, after });
  }

  // ───────────────────────────── helpers ─────────────────────────────

  private async inTransaction<T>(work: (conn: PoolConnection) => Promise<T>): Promise<T> {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      const result = await work(conn);
      await conn.commit();
      return result;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /** Creates the month's run if it is missing, then holds its row lock until the transaction ends. */
  private async lockRun(conn: PoolConnection, month: string): Promise<{ id: number; status: RunStatus }> {
    await conn.execute(`INSERT IGNORE INTO hrms_payroll_runs (pay_month) VALUES (?)`, [month]);
    const [rows] = await conn.execute<RowDataPacket[]>(
      `SELECT id, status FROM hrms_payroll_runs WHERE pay_month = ? FOR UPDATE`,
      [month],
    );
    return { id: Number(rows[0].id), status: String(rows[0].status) as RunStatus };
  }

  private async upsertSlip(conn: PoolConnection, runId: number, month: string, slip: SlipToSave, by: number) {
    const c = slip.computed;
    await conn.execute(UPSERT_SLIP, [
      runId,
      slip.employeeId,
      month,
      slip.isContractor ? 1 : 0,
      c.monthDays,
      c.payableDays,
      c.lopDays,
      c.lopOverridden ? 1 : 0,
      sealSlip(slip.employeeId, month, c.figures, this.cipher),
      by,
    ]);
  }

  /** Recounts and re-seals the month totals from every slip of the month. */
  private async resealTotals(conn: PoolConnection, month: string): Promise<void> {
    const [rows] = await conn.execute<RowDataPacket[]>(
      `SELECT employee_id, payload_enc FROM hrms_payroll_slips WHERE pay_month = ?`,
      [month],
    );
    const figures = rows.map((r) => openSlip(Number(r.employee_id), month, String(r.payload_enc), this.cipher));
    await conn.execute(
      `UPDATE hrms_payroll_runs SET employee_count = ?, totals_enc = ? WHERE pay_month = ?`,
      [figures.length, sealTotals(month, totalsOf(figures), this.cipher), month],
    );
  }

  private async readRun(db: Db, month: string): Promise<PayrollRunRow | null> {
    const [rows] = await db.execute<RowDataPacket[]>(`${RUN_SELECT} WHERE r.pay_month = ?`, [month]);
    if (!rows.length) return null;
    const r = rows[0];
    return {
      id: Number(r.id),
      month: String(r.pay_month),
      status: String(r.status) as RunStatus,
      employeeCount: Number(r.employee_count),
      totals: r.totals_enc ? openTotals(month, String(r.totals_enc), this.cipher) : null,
      lastRefreshedAt: r.last_refreshed_at ? String(r.last_refreshed_at) : null,
      lastRefreshedByName: r.refreshed_by_name ? String(r.refreshed_by_name) : null,
      closedAt: r.closed_at ? String(r.closed_at) : null,
      closedByName: r.closed_by_name ? String(r.closed_by_name) : null,
    };
  }

  private toSlip(r: RowDataPacket): PayrollSlipRow {
    const employeeId = Number(r.employee_id);
    const month = String(r.pay_month);
    return {
      id: Number(r.id),
      employeeId,
      month,
      status: String(r.status) as SlipStatus,
      isContractor: Number(r.is_contractor) === 1,
      computed: {
        monthDays: Number(r.month_days),
        payableDays: Number(r.payable_days),
        lopDays: Number(r.lop_days),
        lopOverridden: Number(r.lop_overridden) === 1,
        figures: openSlip(employeeId, month, String(r.payload_enc), this.cipher),
      },
      payoutId: r.payout_id == null ? null : Number(r.payout_id),
      computedAt: String(r.computed_at),
      paidAt: r.paid_at ? String(r.paid_at) : null,
      hold: r.hold_reason
        ? {
            reason: String(r.hold_reason),
            byName: r.held_by_name ? String(r.held_by_name) : null,
            at: r.held_at ? String(r.held_at) : '',
          }
        : null,
    };
  }

  private toAdjustment(r: RowDataPacket): StoredAdjustment {
    const employeeId = Number(r.employee_id);
    return {
      id: Number(r.id),
      employeeId,
      adjustment: openAdjustment(
        employeeId,
        String(r.pay_month),
        String(r.kind) as AdjustmentKind,
        String(r.payload_enc),
        this.cipher,
      ),
      createdByName: r.created_by_name ? String(r.created_by_name) : null,
      createdAt: String(r.created_at),
    };
  }
}

function toEmployee(r: RowDataPacket): PayrollEmployeeDbRow {
  return {
    id: Number(r.id),
    employeeCode: String(r.employee_code),
    fullName: String(r.full_name),
    designation: String(r.designation || 'Associate'),
    department: String(r.department || 'General'),
    employmentType: String(r.employment_type || 'Employee'),
    workState: String(r.work_state || 'Karnataka'),
    dateOfJoining: String(r.date_of_joining),
    dateOfLeaving: r.date_of_leaving ? String(r.date_of_leaving) : null,
    bankName: r.bank_name ? String(r.bank_name) : null,
    accountNo: r.account_no ? String(r.account_no) : null,
    ifscCode: r.ifsc_code ? String(r.ifsc_code) : null,
  };
}
