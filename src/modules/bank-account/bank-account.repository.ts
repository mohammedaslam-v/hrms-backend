import { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { recordAudit } from '../../shared/audit';
import type { BankChangeRecord, BankDetailsRecord, NewBankChange } from './bank-account.model';
import type { IBankAccountRepository } from './bank-account.repository.interface';

/**
 * hold_until and on_hold come from the database clock, like changed_at, so
 * the Node process's timezone never decides whether money may move.
 */
const CHANGE_COLUMNS = `
  c.id, c.employee_id, c.changed_by, cb.full_name AS changed_by_name, c.changed_at,
  c.old_bank_name, c.new_bank_name, c.old_last4, c.new_last4, c.old_ifsc, c.new_ifsc,
  c.approved_by, ab.full_name AS approved_by_name, c.approved_at,
  DATE_ADD(c.changed_at, INTERVAL ? HOUR) AS hold_until,
  (c.approved_at IS NULL AND NOW() < DATE_ADD(c.changed_at, INTERVAL ? HOUR)) AS on_hold`;

const CHANGE_JOINS = `
  FROM hrms_bank_changes c
  LEFT JOIN hrms_employees cb ON cb.id = c.changed_by
  LEFT JOIN hrms_employees ab ON ab.id = c.approved_by`;

const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

const toChange = (r: RowDataPacket): BankChangeRecord => ({
  id: Number(r.id),
  employeeId: Number(r.employee_id),
  changedBy: Number(r.changed_by),
  changedByName: str(r.changed_by_name),
  changedAt: String(r.changed_at),
  oldBankName: str(r.old_bank_name),
  newBankName: str(r.new_bank_name),
  oldLast4: str(r.old_last4),
  newLast4: str(r.new_last4),
  oldIfsc: str(r.old_ifsc),
  newIfsc: str(r.new_ifsc),
  approvedBy: r.approved_by === null ? null : Number(r.approved_by),
  approvedByName: str(r.approved_by_name),
  approvedAt: str(r.approved_at),
  holdUntil: String(r.hold_until),
  onHold: Number(r.on_hold) === 1,
});

export class BankAccountRepository implements IBankAccountRepository {
  constructor(private readonly pool: Pool) {}

  async findBankDetails(employeeId: number): Promise<BankDetailsRecord | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id, employee_code, full_name, work_email, admin_id, bank_name, account_no, ifsc_code
         FROM hrms_employees WHERE id = ? LIMIT 1`,
      [employeeId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      employeeId: Number(r.id),
      employeeCode: String(r.employee_code),
      fullName: String(r.full_name),
      workEmail: str(r.work_email),
      adminId: r.admin_id === null ? null : Number(r.admin_id),
      bankName: str(r.bank_name),
      accountNo: str(r.account_no),
      ifscCode: str(r.ifsc_code),
    };
  }

  async applyChange(
    record: BankDetailsRecord,
    next: { bankName: string; accountNo: string; ifscCode: string },
    change: NewBankChange | null,
  ): Promise<number | null> {
    return this.inTransaction(async (conn) => {
      // Fund account cleared explicitly: a Razorpay fund account is tied to
      // one account number, and reusing it would pay the old account.
      await conn.execute(
        `UPDATE hrms_employees
            SET bank_name = ?, account_no = ?, ifsc_code = ?,
                razorpay_fund_account_id = ${change ? 'NULL' : 'razorpay_fund_account_id'},
                updated_at = NOW()
          WHERE id = ?`,
        [next.bankName, next.accountNo, next.ifscCode, record.employeeId],
      );
      // The legacy portal reads the copy on `admins`; keep it in step, as the
      // profile edit always did.
      if (record.adminId) {
        await conn.execute(
          `UPDATE admins SET bank_name = ?, account_no = ?, ifsc_code = ?, updated_at = NOW() WHERE id = ?`,
          [next.bankName, next.accountNo, next.ifscCode, record.adminId],
        );
      }
      if (!change) return null;
      const [result] = await conn.execute<ResultSetHeader>(
        `INSERT INTO hrms_bank_changes
           (employee_id, changed_by, old_bank_name, new_bank_name, old_last4, new_last4, old_ifsc, new_ifsc)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          change.employeeId,
          change.changedBy,
          change.oldBankName,
          change.newBankName,
          change.oldLast4,
          change.newLast4,
          change.oldIfsc,
          change.newIfsc,
        ],
      );
      return result.insertId;
    });
  }

  async findLatestChanges(
    employeeIds: readonly number[],
    waitHours: number,
  ): Promise<Map<number, BankChangeRecord>> {
    const result = new Map<number, BankChangeRecord>();
    if (employeeIds.length === 0) return result;
    const marks = employeeIds.map(() => '?').join(',');
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT ${CHANGE_COLUMNS}
         ${CHANGE_JOINS}
        WHERE c.id IN (
          SELECT MAX(id) FROM hrms_bank_changes WHERE employee_id IN (${marks}) GROUP BY employee_id
        )`,
      [waitHours, waitHours, ...employeeIds],
    );
    for (const r of rows) {
      const change = toChange(r);
      result.set(change.employeeId, change);
    }
    return result;
  }

  async findHistory(employeeId: number, waitHours: number, limit: number): Promise<BankChangeRecord[]> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT ${CHANGE_COLUMNS}
         ${CHANGE_JOINS}
        WHERE c.employee_id = ?
        ORDER BY c.id DESC
        LIMIT ?`,
      [waitHours, waitHours, employeeId, limit],
    );
    return rows.map(toChange);
  }

  async approveChange(changeId: number, approverId: number, waitHours: number): Promise<boolean> {
    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE hrms_bank_changes
          SET approved_by = ?, approved_at = NOW()
        WHERE id = ?
          AND approved_at IS NULL
          AND changed_by <> ?
          AND NOW() < DATE_ADD(changed_at, INTERVAL ? HOUR)`,
      [approverId, changeId, approverId, waitHours],
    );
    return result.affectedRows === 1;
  }

  async recordAudit(actor: number, action: string, employeeId: number, after: unknown): Promise<void> {
    await recordAudit(this.pool, {
      actorEmployeeId: actor,
      action,
      entityType: 'employee_bank',
      entityId: employeeId,
      before: null,
      after,
    });
  }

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
}
