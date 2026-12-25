import { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { recordAudit } from '../../shared/audit';
import type { IFieldCipher } from '../../shared/field-cipher';
import type { BankRequestSource, BankRequestStatus } from './bank-account.domain';
import type {
  BankChangeRecord,
  BankDetailsRecord,
  BankRequestRecord,
  NewBankChange,
  NewBankRequest,
} from './bank-account.model';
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

/** Binds a stored account number to its employee, so it cannot be copied onto someone else's request. */
const requestCipherContext = (employeeId: number): string => `bank-request:${employeeId}`;

const REQUEST_COLUMNS = `
  r.id, r.employee_id, e.full_name AS employee_name, e.employee_code,
  COALESCE(d.name, e.department) AS department,
  r.source, r.requested_by, rb.full_name AS requested_by_name, r.requested_at, r.status,
  r.old_bank_name, r.old_last4, r.old_ifsc, r.new_bank_name, r.new_last4, r.new_ifsc,
  r.approvals_needed,
  r.first_approved_by, fa.full_name AS first_approved_by_name, r.first_approved_at,
  r.final_approved_by, la.full_name AS final_approved_by_name, r.final_approved_at,
  r.rejected_by, rj.full_name AS rejected_by_name, r.rejected_at, r.reject_reason`;

const REQUEST_JOINS = `
  FROM hrms_bank_change_requests r
  JOIN hrms_employees e ON e.id = r.employee_id
  LEFT JOIN departments d ON d.id = e.department_id
  LEFT JOIN hrms_employees rb ON rb.id = r.requested_by
  LEFT JOIN hrms_employees fa ON fa.id = r.first_approved_by
  LEFT JOIN hrms_employees la ON la.id = r.final_approved_by
  LEFT JOIN hrms_employees rj ON rj.id = r.rejected_by`;

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

const toRequest = (r: RowDataPacket): BankRequestRecord => ({
  id: Number(r.id),
  employeeId: Number(r.employee_id),
  employeeName: String(r.employee_name),
  employeeCode: String(r.employee_code),
  department: str(r.department),
  source: String(r.source) as BankRequestSource,
  requestedBy: Number(r.requested_by),
  requestedByName: str(r.requested_by_name),
  requestedAt: String(r.requested_at),
  status: String(r.status) as BankRequestStatus,
  oldBankName: str(r.old_bank_name),
  oldLast4: str(r.old_last4),
  oldIfsc: str(r.old_ifsc),
  newBankName: String(r.new_bank_name),
  newLast4: String(r.new_last4),
  newIfsc: String(r.new_ifsc),
  approvalsNeeded: Number(r.approvals_needed),
  firstApprovedBy: num(r.first_approved_by),
  firstApprovedByName: str(r.first_approved_by_name),
  firstApprovedAt: str(r.first_approved_at),
  finalApprovedBy: num(r.final_approved_by),
  finalApprovedByName: str(r.final_approved_by_name),
  finalApprovedAt: str(r.final_approved_at),
  rejectedBy: num(r.rejected_by),
  rejectedByName: str(r.rejected_by_name),
  rejectedAt: str(r.rejected_at),
  rejectReason: str(r.reject_reason),
});

export class BankAccountRepository implements IBankAccountRepository {
  constructor(
    private readonly pool: Pool,
    private readonly cipher: IFieldCipher,
  ) {}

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
    return this.inTransaction((conn) => this.writeChange(conn, record, next, change, null));
  }

  // ───────────────────────── change requests ─────────────────────────

  async createRequest(req: NewBankRequest): Promise<number> {
    const [result] = await this.pool.execute<ResultSetHeader>(
      `INSERT INTO hrms_bank_change_requests
         (employee_id, source, requested_by, old_bank_name, old_last4, old_ifsc,
          new_bank_name, new_account_enc, new_last4, new_ifsc, approvals_needed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        req.employeeId,
        req.source,
        req.requestedBy,
        req.oldBankName,
        req.oldLast4,
        req.oldIfsc,
        req.newBankName,
        this.cipher.encrypt(req.newAccountNo, requestCipherContext(req.employeeId)),
        req.newLast4,
        req.newIfsc,
        req.approvalsNeeded,
      ],
    );
    return result.insertId;
  }

  async findRequest(requestId: number): Promise<BankRequestRecord | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${REQUEST_COLUMNS} ${REQUEST_JOINS} WHERE r.id = ? LIMIT 1`,
      [requestId],
    );
    return rows[0] ? toRequest(rows[0]) : null;
  }

  async findLatestRequest(employeeId: number): Promise<BankRequestRecord | null> {
    // The open one if there is one, otherwise the most recent.
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${REQUEST_COLUMNS} ${REQUEST_JOINS}
        WHERE r.employee_id = ?
        ORDER BY (r.status = 'pending') DESC, r.id DESC
        LIMIT 1`,
      [employeeId],
    );
    return rows[0] ? toRequest(rows[0]) : null;
  }

  async listRequests(filter: { status: BankRequestStatus | null; limit: number }): Promise<BankRequestRecord[]> {
    const where = filter.status ? 'WHERE r.status = ?' : '';
    const params: (string | number)[] = filter.status ? [filter.status, filter.limit] : [filter.limit];
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT ${REQUEST_COLUMNS} ${REQUEST_JOINS} ${where}
        ORDER BY (r.status = 'pending') DESC, r.id DESC
        LIMIT ?`,
      params,
    );
    return rows.map(toRequest);
  }

  async recordFirstApproval(requestId: number, approverId: number): Promise<boolean> {
    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE hrms_bank_change_requests
          SET first_approved_by = ?, first_approved_at = NOW()
        WHERE id = ? AND status = 'pending' AND approvals_needed > 1
          AND first_approved_by IS NULL
          AND requested_by <> ? AND employee_id <> ?`,
      [approverId, requestId, approverId, approverId],
    );
    return result.affectedRows === 1;
  }

  async completeRequest(
    request: BankRequestRecord,
    approverId: number,
    record: BankDetailsRecord,
    change: NewBankChange | null,
  ): Promise<{ changeId: number | null } | null> {
    return this.inTransaction(async (conn) => {
      // Read the encrypted number under a row lock, and claim the request in the
      // same breath: two admins approving at once cannot both apply it.
      const [locked] = await conn.execute<RowDataPacket[]>(
        `SELECT new_account_enc FROM hrms_bank_change_requests
          WHERE id = ? AND status = 'pending' FOR UPDATE`,
        [request.id],
      );
      if (!locked[0]) return null;
      const [claimed] = await conn.execute<ResultSetHeader>(
        `UPDATE hrms_bank_change_requests
            SET status = 'approved', final_approved_by = ?, final_approved_at = NOW()
          WHERE id = ? AND status = 'pending'
            AND requested_by <> ? AND employee_id <> ?
            AND (approvals_needed <= 1 OR (first_approved_by IS NOT NULL AND first_approved_by <> ?))`,
        [approverId, request.id, approverId, approverId, approverId],
      );
      if (claimed.affectedRows !== 1) return null;

      const accountNo = this.cipher.decrypt(String(locked[0].new_account_enc), requestCipherContext(request.employeeId));
      const changeId = await this.writeChange(
        conn,
        record,
        { bankName: request.newBankName, accountNo, ifscCode: request.newIfsc },
        change,
        approverId,
      );
      if (changeId !== null) {
        await conn.execute(`UPDATE hrms_bank_change_requests SET applied_change_id = ? WHERE id = ?`, [
          changeId,
          request.id,
        ]);
      }
      return { changeId };
    });
  }

  async rejectRequest(requestId: number, rejectedBy: number, reason: string): Promise<boolean> {
    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE hrms_bank_change_requests
          SET status = 'rejected', rejected_by = ?, rejected_at = NOW(), reject_reason = ?
        WHERE id = ? AND status = 'pending'`,
      [rejectedBy, reason, requestId],
    );
    return result.affectedRows === 1;
  }

  async cancelRequest(requestId: number, requestedBy: number): Promise<boolean> {
    const [result] = await this.pool.execute<ResultSetHeader>(
      `UPDATE hrms_bank_change_requests
          SET status = 'cancelled', rejected_by = ?, rejected_at = NOW()
        WHERE id = ? AND status = 'pending' AND requested_by = ?`,
      [requestedBy, requestId, requestedBy],
    );
    return result.affectedRows === 1;
  }

  /**
   * Writes new details onto the employee (and the legacy `admins` copy) and,
   * when money would move, logs the change. `approvedBy` set means the change
   * was approved before it was applied, so it is payable at once.
   */
  private async writeChange(
    conn: PoolConnection,
    record: BankDetailsRecord,
    next: { bankName: string; accountNo: string; ifscCode: string },
    change: NewBankChange | null,
    approvedBy: number | null,
  ): Promise<number | null> {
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
         (employee_id, changed_by, old_bank_name, new_bank_name, old_last4, new_last4, old_ifsc, new_ifsc,
          approved_by, approved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${approvedBy === null ? 'NULL' : 'NOW()'})`,
      [
        change.employeeId,
        change.changedBy,
        change.oldBankName,
        change.newBankName,
        change.oldLast4,
        change.newLast4,
        change.oldIfsc,
        change.newIfsc,
        approvedBy,
      ],
    );
    return result.insertId;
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
