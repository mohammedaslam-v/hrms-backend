import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildAssigneeChangeMessage,
  buildAutoReassignNote,
  FALLBACK_ADMIN_ID,
  formatIstTimestamp,
  isAdminRowActive,
  reassignOpenSupportTickets,
  SYSTEM_ADMIN_ID,
  type DbConn,
} from './ticket-auto-reassign';

interface MockAdmin {
  id: number;
  name: string;
  deleted_at: string | null;
  agent_status: string | null;
  subteam_admin_id?: number | null;
}

interface MockEmployee {
  id: number;
  admin_id: number | null;
  manager_id: number | null;
  deleted_at: string | null;
  is_login_disabled: number;
  date_of_leaving: string | null;
}

interface MockTicket {
  id: number;
  assigned_to: number;
  status: 'pending' | 'in_progress' | 'solved';
  deleted_at: string | null;
}

interface MockChat {
  supportticket_id: number;
  admin_id: number;
  message: string;
  internal_message: number;
}

function createFakeConn(seed: {
  admins: MockAdmin[];
  employees: MockEmployee[];
  tickets: MockTicket[];
  missingSubteamColumn?: boolean;
}) {
  const chats: MockChat[] = [];
  const conn: DbConn = {
    execute: (async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM supporttickets')) {
        const adminId = Number(params[0]);
        const rows = seed.tickets
          .filter((t) => t.assigned_to === adminId && t.status !== 'solved' && t.deleted_at === null)
          .map((t) => ({ id: t.id }));
        return [rows, []];
      }
      if (sql.includes('SELECT subteam_admin_id FROM admins')) {
        if (seed.missingSubteamColumn) {
          const err: any = new Error("Unknown column 'subteam_admin_id' in 'field list'");
          err.code = 'ER_BAD_FIELD_ERROR';
          throw err;
        }
        const adminId = Number(params[0]);
        const row = seed.admins.find((a) => a.id === adminId);
        return [[row ? { subteam_admin_id: row.subteam_admin_id ?? null } : undefined].filter(Boolean), []];
      }
      if (sql.includes('FROM admins a')) {
        const adminId = Number(params[0]);
        const row = seed.admins.find((a) => a.id === adminId);
        return [row ? [row] : [], []];
      }
      if (sql.includes('FROM hrms_employees') && sql.includes('WHERE admin_id = ?')) {
        const adminId = Number(params[0]);
        const emp = seed.employees.find((e) => e.admin_id === adminId && e.deleted_at === null);
        return [emp ? [{ id: emp.id, manager_id: emp.manager_id }] : [], []];
      }
      if (sql.includes('FROM hrms_employees') && sql.includes('WHERE id = ?')) {
        const empId = Number(params[0]);
        const emp = seed.employees.find((e) => e.id === empId);
        return [emp ? [emp] : [], []];
      }
      throw new Error(`Unexpected execute SQL: ${sql}`);
    }) as any,
    query: (async (sql: string, params: unknown[] = []) => {
      if (sql.includes('UPDATE supporttickets')) {
        const newOwnerId = Number(params[0]);
        const oldOwnerId = Number(params[params.length - 1]);
        const ids = new Set(params.slice(1, -1).map(Number));
        let affectedRows = 0;
        for (const t of seed.tickets) {
          if (ids.has(t.id) && t.assigned_to === oldOwnerId && t.status !== 'solved' && t.deleted_at === null) {
            t.assigned_to = newOwnerId;
            affectedRows++;
          }
        }
        return [{ affectedRows }, []];
      }
      if (sql.includes('INSERT INTO supportchats')) {
        for (let i = 0; i < params.length; i += 6) {
          chats.push({
            supportticket_id: Number(params[i]),
            admin_id: Number(params[i + 1]),
            message: String(params[i + 2]),
            internal_message: 0,
          });
          chats.push({
            supportticket_id: Number(params[i + 3]),
            admin_id: Number(params[i + 4]),
            message: String(params[i + 5]),
            internal_message: 1,
          });
        }
        return [{ affectedRows: params.length / 3 }, []];
      }
      throw new Error(`Unexpected query SQL: ${sql}`);
    }) as any,
  };

  return { conn, chats };
}

describe('ticket auto-reassignment helpers', () => {
  it('recognizes active admins and rejects deleted or inactive agents', () => {
    assert.equal(isAdminRowActive({ deletedAt: null, agentStatus: 'Active' }), true);
    assert.equal(isAdminRowActive({ deletedAt: null, agentStatus: null }), true);
    assert.equal(isAdminRowActive({ deletedAt: '2026-12-04', agentStatus: 'Active' }), false);
    assert.equal(isAdminRowActive({ deletedAt: null, agentStatus: 'Inactive' }), false);
  });

  it('formats timestamps in IST cleanly and builds exact escalation text', () => {
    const dt = new Date('2026-12-04T09:45:00.000Z'); // 3:15 pm IST
    assert.equal(formatIstTimestamp(dt), '4 Dec 2026, 3:15 pm IST');
    assert.equal(buildAssigneeChangeMessage('Asutosh Kumar', 'Kalpana Poojary'), 'Assignee changed from Asutosh Kumar to Kalpana Poojary');
    assert.match(
      buildAutoReassignNote({
        oldName: 'Asutosh',
        newName: 'Kalpana',
        actorName: 'Rhea HR',
        atIst: '4 Dec 2026, 3:15 pm IST',
        relationNote: "Kalpana is Asutosh's reporting manager in HRMS.",
      }),
      /^Auto-reassigned from Asutosh to Kalpana\. Why: Asutosh was marked Inactive by Rhea HR on 4 Dec 2026, 3:15 pm IST, and open tickets are never left with an inactive admin\. Kalpana is Asutosh's reporting manager in HRMS\.$/,
    );
  });
});

describe('reassignOpenSupportTickets', () => {
  it('walks up the HRMS manager chain past inactive managers and ignores solved/deleted tickets', async () => {
    const seed = {
      admins: [
        { id: 10, name: 'Agent A', deleted_at: '2026-12-04', agent_status: 'Inactive' },
        { id: 11, name: 'Inactive Mgr', deleted_at: '2026-12-01', agent_status: 'Inactive' },
        { id: 12, name: 'Senior Mgr', deleted_at: null, agent_status: 'Active' },
      ],
      employees: [
        { id: 1, admin_id: 10, manager_id: 2, deleted_at: null, is_login_disabled: 0, date_of_leaving: null },
        { id: 2, admin_id: 11, manager_id: 3, deleted_at: null, is_login_disabled: 0, date_of_leaving: null },
        { id: 3, admin_id: 12, manager_id: null, deleted_at: null, is_login_disabled: 0, date_of_leaving: null },
      ],
      tickets: [
        { id: 101, assigned_to: 10, status: 'pending' as const, deleted_at: null },
        { id: 102, assigned_to: 10, status: 'in_progress' as const, deleted_at: null },
        { id: 103, assigned_to: 10, status: 'solved' as const, deleted_at: null },
        { id: 104, assigned_to: 10, status: 'pending' as const, deleted_at: '2026-12-01' },
      ],
    };

    const { conn, chats } = createFakeConn(seed);
    const now = new Date('2026-12-04T09:45:00.000Z');

    const res = await reassignOpenSupportTickets(conn, {
      adminId: 10,
      actor: { adminId: 99, name: 'HR Admin' },
      now,
    });

    assert.equal(res.moved, 2);
    assert.equal(res.newOwnerId, 12);
    assert.equal(seed.tickets[0].assigned_to, 12);
    assert.equal(seed.tickets[1].assigned_to, 12);
    assert.equal(seed.tickets[2].assigned_to, 10); // solved untouched
    assert.equal(seed.tickets[3].assigned_to, 10); // deleted untouched

    assert.equal(chats.length, 4);
    assert.equal(chats[0].admin_id, 99);
    assert.equal(chats[0].internal_message, 0);
    assert.equal(chats[0].message, 'Assignee changed from Agent A to Senior Mgr');
    assert.equal(chats[1].internal_message, 1);
    assert.match(chats[1].message, /HR Admin on 4 Dec 2026, 3:15 pm IST/);

    // Running a second time must move nothing and add no duplicate chats.
    const second = await reassignOpenSupportTickets(conn, {
      adminId: 10,
      actor: { adminId: 99, name: 'HR Admin' },
      now,
    });
    assert.equal(second.moved, 0);
    assert.equal(chats.length, 4);
  });

  it('falls back to subteam_admin_id when manager chain has no active owner', async () => {
    const seed = {
      admins: [
        { id: 10, name: 'Agent A', deleted_at: '2026-12-04', agent_status: 'Inactive', subteam_admin_id: 20 },
        { id: 20, name: 'Team Lead', deleted_at: null, agent_status: 'Active' },
      ],
      employees: [
        { id: 1, admin_id: 10, manager_id: null, deleted_at: null, is_login_disabled: 0, date_of_leaving: null },
      ],
      tickets: [{ id: 201, assigned_to: 10, status: 'pending' as const, deleted_at: null }],
    };

    const { conn, chats } = createFakeConn(seed);
    const res = await reassignOpenSupportTickets(conn, { adminId: 10 });

    assert.equal(res.moved, 1);
    assert.equal(res.newOwnerId, 20);
    assert.equal(chats[0].admin_id, SYSTEM_ADMIN_ID);
    assert.match(chats[1].message, /team lead/);
  });

  it('falls back to Kalpana (208) when subteam column is absent and no manager is active', async () => {
    const seed = {
      admins: [
        { id: 10, name: 'Agent A', deleted_at: '2026-12-04', agent_status: 'Inactive' },
        { id: FALLBACK_ADMIN_ID, name: 'Kalpana Poojary', deleted_at: null, agent_status: null },
      ],
      employees: [],
      tickets: [{ id: 301, assigned_to: 10, status: 'pending' as const, deleted_at: null }],
      missingSubteamColumn: true,
    };

    const { conn } = createFakeConn(seed);
    const res = await reassignOpenSupportTickets(conn, { adminId: 10 });

    assert.equal(res.moved, 1);
    assert.equal(res.newOwnerId, FALLBACK_ADMIN_ID);
  });

  it('leaves tickets untouched when no active replacement exists', async () => {
    const seed = {
      admins: [{ id: 10, name: 'Agent A', deleted_at: '2026-12-04', agent_status: 'Inactive' }],
      employees: [],
      tickets: [{ id: 401, assigned_to: 10, status: 'pending' as const, deleted_at: null }],
      missingSubteamColumn: true,
    };

    const { conn, chats } = createFakeConn(seed);
    const res = await reassignOpenSupportTickets(conn, { adminId: 10 });

    assert.equal(res.moved, 0);
    assert.equal(seed.tickets[0].assigned_to, 10);
    assert.equal(chats.length, 0);
  });
});
