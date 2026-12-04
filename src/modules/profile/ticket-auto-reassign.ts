import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';

export const SYSTEM_ADMIN_ID = 263;
export const FALLBACK_ADMIN_ID = 208;

export interface AdminCandidateRow {
  id: number;
  name: string;
  deletedAt: unknown;
  agentStatus: string | null;
}

export interface AutoReassignActor {
  adminId?: number | null;
  name?: string | null;
}

export interface AutoReassignResult {
  moved: number;
  newOwnerId: number | null;
  newOwnerName: string | null;
}

interface TicketIdRow extends RowDataPacket {
  id: number;
}

interface AdminNameRow extends RowDataPacket {
  id: number;
  name: string | null;
  deleted_at: unknown;
  agent_status: string | null;
}

interface EmpStartRow extends RowDataPacket {
  id: number;
  manager_id: number | null;
}

interface EmpChainRow extends RowDataPacket {
  id: number;
  admin_id: number | null;
  manager_id: number | null;
  deleted_at: unknown;
  is_login_disabled: number | boolean | null;
  date_of_leaving: string | null;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** Today's date in IST as YYYY-MM-DD. */
export function istToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** Formats an instant as e.g. "4 Dec 2026, 3:15 pm IST". */
export function formatIstTimestamp(date: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(date);

  const map = new Map(parts.map((p) => [p.type, p.value]));
  const day = map.get('day') ?? '1';
  const monthIdx = Math.max(0, Math.min(11, Number(map.get('month') ?? '1') - 1));
  const year = map.get('year') ?? '2026';
  const hour = map.get('hour') ?? '12';
  const minute = map.get('minute') ?? '00';
  const dayPeriod = (map.get('dayPeriod') ?? 'am').toLowerCase();

  return `${day} ${MONTHS[monthIdx]} ${year}, ${hour}:${minute} ${dayPeriod} IST`;
}

/**
 * Active admin for ticket ownership: admins.deleted_at IS NULL and either no
 * linked customerserviceagents row or its status is 'Active'.
 */
export function isAdminRowActive(row: Pick<AdminCandidateRow, 'deletedAt' | 'agentStatus'>): boolean {
  if (row.deletedAt !== null && row.deletedAt !== undefined) return false;
  if (row.agentStatus === null || row.agentStatus === undefined) return true;
  return row.agentStatus.trim().toLowerCase() === 'active';
}

/** Exact format read by the escalation job and Ops tracker (internal_message = 0). */
export const buildAssigneeChangeMessage = (oldName: string, newName: string): string =>
  `Assignee changed from ${oldName} to ${newName}`;

/** Audit note inserted alongside the reassignment (internal_message = 1). */
export function buildAutoReassignNote(params: {
  oldName: string;
  newName: string;
  actorName: string;
  atIst: string;
  relationNote: string;
}): string {
  return (
    `Auto-reassigned from ${params.oldName} to ${params.newName}. ` +
    `Why: ${params.oldName} was marked Inactive by ${params.actorName} on ${params.atIst}, ` +
    `and open tickets are never left with an inactive admin. ${params.relationNote}`
  );
}

/** Queryable minimal connection interface so pure unit tests can pass a fake connection. */
export type DbConn = Pick<PoolConnection, 'execute' | 'query'>;

async function fetchAdminCandidate(conn: DbConn, adminId: number): Promise<AdminCandidateRow | null> {
  const [rows] = await conn.execute<AdminNameRow[]>(
    `SELECT a.id, a.name, a.deleted_at, csa.status AS agent_status
       FROM admins a
       LEFT JOIN customerserviceagents csa ON csa.id = a.customerserviceagent_id AND csa.deleted_at IS NULL
      WHERE a.id = ?
      LIMIT 1`,
    [adminId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    name: (row.name || '').trim() || `Admin #${row.id}`,
    deletedAt: row.deleted_at,
    agentStatus: row.agent_status ?? null,
  };
}

async function fetchSubteamAdminId(conn: DbConn, adminId: number): Promise<number | null> {
  try {
    const [rows] = await conn.execute<RowDataPacket[]>(
      `SELECT subteam_admin_id FROM admins WHERE id = ? LIMIT 1`,
      [adminId],
    );
    const val = rows[0]?.subteam_admin_id;
    return val ? Number(val) : null;
  } catch (err: any) {
    // Some local/stripped schemas omit `admins.subteam_admin_id`.
    if (err?.code === 'ER_BAD_FIELD_ERROR') return null;
    throw err;
  }
}

async function resolveNextTicketOwner(
  conn: DbConn,
  oldAdminId: number,
  oldName: string,
  todayIst: string,
): Promise<{ adminId: number; name: string; relationNote: string } | null> {
  // 2(a) Walk up the HRMS reporting chain (skip inactive/exited managers, guard cycles).
  const [empRows] = await conn.execute<EmpStartRow[]>(
    `SELECT id, manager_id
       FROM hrms_employees
      WHERE admin_id = ? AND deleted_at IS NULL
      ORDER BY id DESC
      LIMIT 1`,
    [oldAdminId],
  );

  const startEmp = empRows[0];
  if (startEmp) {
    const visited = new Set<number>([startEmp.id]);
    let nextManagerId = startEmp.manager_id;

    while (nextManagerId && !visited.has(nextManagerId)) {
      visited.add(nextManagerId);
      const [mgrRows] = await conn.execute<EmpChainRow[]>(
        `SELECT id, admin_id, manager_id, deleted_at, is_login_disabled,
                DATE_FORMAT(date_of_leaving, '%Y-%m-%d') AS date_of_leaving
           FROM hrms_employees
          WHERE id = ?
          LIMIT 1`,
        [nextManagerId],
      );
      const mgr = mgrRows[0];
      if (!mgr) break;

      const empStillActive =
        mgr.deleted_at == null &&
        !mgr.is_login_disabled &&
        (!mgr.date_of_leaving || mgr.date_of_leaving > todayIst);

      if (empStillActive && mgr.admin_id && mgr.admin_id !== oldAdminId) {
        const candidate = await fetchAdminCandidate(conn, mgr.admin_id);
        if (candidate && isAdminRowActive(candidate)) {
          return {
            adminId: candidate.id,
            name: candidate.name,
            relationNote: `${candidate.name} is ${oldName}'s reporting manager in HRMS.`,
          };
        }
      }

      nextManagerId = mgr.manager_id;
    }
  }

  // 2(b) Team lead from admins.subteam_admin_id.
  const subteamAdminId = await fetchSubteamAdminId(conn, oldAdminId);
  if (subteamAdminId && subteamAdminId !== oldAdminId) {
    const candidate = await fetchAdminCandidate(conn, subteamAdminId);
    if (candidate && isAdminRowActive(candidate)) {
      return {
        adminId: candidate.id,
        name: candidate.name,
        relationNote: `${candidate.name} is ${oldName}'s team lead in the admin panel.`,
      };
    }
  }

  // 2(c) Fallback operations lead (admin 208).
  if (FALLBACK_ADMIN_ID !== oldAdminId) {
    const candidate = await fetchAdminCandidate(conn, FALLBACK_ADMIN_ID);
    if (candidate && isAdminRowActive(candidate)) {
      return {
        adminId: candidate.id,
        name: candidate.name,
        relationNote: `${candidate.name} is the fallback operations lead.`,
      };
    }
  }

  return null;
}

/**
 * Reassigns all open (non-solved, non-deleted) support tickets belonging to an
 * inactivated admin inside the caller's open transaction and writes two
 * audit/history rows in `supportchats` per moved ticket.
 */
export async function reassignOpenSupportTickets(
  conn: DbConn,
  params: {
    adminId: number;
    actor?: AutoReassignActor;
    now?: Date;
  },
): Promise<AutoReassignResult> {
  const { adminId, actor, now = new Date() } = params;

  let ticketRows: TicketIdRow[];
  try {
    const [rows] = await conn.execute<TicketIdRow[]>(
      `SELECT id
         FROM supporttickets
        WHERE assigned_to = ?
          AND status <> 'solved'
          AND deleted_at IS NULL
        ORDER BY id
        FOR UPDATE`,
      [adminId],
    );
    ticketRows = rows;
  } catch (err: any) {
    if (err?.code === 'ER_NO_SUCH_TABLE') {
      console.warn('[TicketAutoReassign] supporttickets table not present; skipping ticket reassignment');
      return { moved: 0, newOwnerId: null, newOwnerName: null };
    }
    throw err;
  }

  if (ticketRows.length === 0) {
    return { moved: 0, newOwnerId: null, newOwnerName: null };
  }

  const oldAdmin = await fetchAdminCandidate(conn, adminId);
  const oldName = oldAdmin?.name ?? `Admin #${adminId}`;
  const todayIst = istToday(now);

  const nextOwner = await resolveNextTicketOwner(conn, adminId, oldName, todayIst);
  if (!nextOwner) {
    console.warn(
      `[TicketAutoReassign] No active replacement owner found for inactive admin ${adminId} (${oldName}); ${ticketRows.length} open ticket(s) left unchanged.`,
    );
    return { moved: 0, newOwnerId: null, newOwnerName: null };
  }

  const ticketIds = ticketRows.map((r) => r.id);
  const placeholders = ticketIds.map(() => '?').join(',');

  const [updateRes] = await conn.query<ResultSetHeader>(
    `UPDATE supporttickets
        SET assigned_to = ?, updated_at = NOW()
      WHERE id IN (${placeholders})
        AND assigned_to = ?
        AND status <> 'solved'
        AND deleted_at IS NULL`,
    [nextOwner.adminId, ...ticketIds, adminId],
  );

  if (updateRes.affectedRows === 0) {
    return { moved: 0, newOwnerId: null, newOwnerName: null };
  }

  const chatAdminId = actor?.adminId || SYSTEM_ADMIN_ID;
  let actorName = (actor?.name || '').trim();
  if (!actorName) {
    const actorAdmin = await fetchAdminCandidate(conn, chatAdminId);
    actorName = actorAdmin?.name ?? 'System';
  }

  const assigneeMsg = buildAssigneeChangeMessage(oldName, nextOwner.name);
  const internalNote = buildAutoReassignNote({
    oldName,
    newName: nextOwner.name,
    actorName,
    atIst: formatIstTimestamp(now),
    relationNote: nextOwner.relationNote,
  });

  const valuePlaceholders: string[] = [];
  const chatParams: unknown[] = [];
  for (const ticketId of ticketIds) {
    valuePlaceholders.push('(?, ?, ?, 0, NOW(), NOW())', '(?, ?, ?, 1, NOW(), NOW())');
    chatParams.push(ticketId, chatAdminId, assigneeMsg, ticketId, chatAdminId, internalNote);
  }

  await conn.query(
    `INSERT INTO supportchats (supportticket_id, admin_id, message, internal_message, created_at, updated_at)
     VALUES ${valuePlaceholders.join(', ')}`,
    chatParams,
  );

  return {
    moved: ticketIds.length,
    newOwnerId: nextOwner.adminId,
    newOwnerName: nextOwner.name,
  };
}
