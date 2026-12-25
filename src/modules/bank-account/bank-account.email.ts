/**
 * The alert sent when someone's salary account changes. Last four digits
 * only: an email is copied, forwarded and kept forever.
 */
const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export interface BankAlertFacts {
  employeeName: string;
  employeeCode: string;
  changedByName: string;
  changedAt: string;
  oldLast4: string | null;
  newLast4: string;
  newIfsc: string;
  holdUntil: string;
}

export function buildBankChangeEmail(
  facts: BankAlertFacts,
  audience: 'employee' | 'hr',
): { subject: string; html: string; text: string } {
  const was = facts.oldLast4 ? `ending ${facts.oldLast4}` : 'none on file';
  const who = `${facts.employeeName} (${facts.employeeCode})`;

  const subject =
    audience === 'employee'
      ? 'Your salary bank account was changed'
      : `Bank account changed for ${facts.employeeName}`;

  const intro =
    audience === 'employee'
      ? 'The bank account your salary is paid into was changed in Bconnect.'
      : `The salary bank account of ${who} was changed in Bconnect.`;

  const warning =
    audience === 'employee'
      ? 'If you did not ask for this, tell HR straight away. No payment goes to the new account before the time below unless a second admin approves it.'
      : 'Payments to the new account wait until the time below, unless a second admin (not the one who made the change) approves it from Payroll.';

  const rows: [string, string][] = [
    ['Changed by', facts.changedByName],
    ['When', facts.changedAt.slice(0, 16)],
    ['Old account', was],
    ['New account', `ending ${facts.newLast4}, IFSC ${facts.newIfsc}`],
    ['Payable from', facts.holdUntil.slice(0, 16)],
  ];

  const text = [intro, '', ...rows.map(([k, v]) => `${k}: ${v}`), '', warning].join('\n');
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#0f172a">
<p>${escapeHtml(intro)}</p>
<table style="border-collapse:collapse">${rows
    .map(
      ([k, v]) =>
        `<tr><td style="padding:4px 12px 4px 0;color:#64748b">${escapeHtml(k)}</td><td style="padding:4px 0"><b>${escapeHtml(v)}</b></td></tr>`,
    )
    .join('')}</table>
<p style="color:#b91c1c">${escapeHtml(warning)}</p>
</div>`;
  return { subject, html, text };
}

export interface BankRequestMailFacts {
  employeeName: string;
  employeeCode: string;
  requestedByName: string;
  /** True when the employee asked for it themselves. */
  byEmployee: boolean;
  oldLast4: string | null;
  newLast4: string;
  newIfsc: string;
  approvalsNeeded: number;
  approvedBy?: string[];
  rejectedBy?: string | null;
  reason?: string | null;
}

/** Emails for a bank change request: submitted, approved (account now changed), or rejected. */
export function buildBankRequestEmail(
  kind: 'submitted' | 'approved' | 'rejected',
  facts: BankRequestMailFacts,
  audience: 'employee' | 'hr',
): { subject: string; html: string; text: string } {
  const was = facts.oldLast4 ? `ending ${facts.oldLast4}` : 'none on file';
  const who = `${facts.employeeName} (${facts.employeeCode})`;
  const approvalWord = facts.approvalsNeeded > 1 ? `${facts.approvalsNeeded} admins` : 'an admin';

  const subject = {
    submitted: audience === 'employee' ? 'Bank account change request received' : `Bank account change waiting for approval: ${facts.employeeName}`,
    approved: audience === 'employee' ? 'Your salary bank account was changed' : `Bank account changed for ${facts.employeeName}`,
    rejected: audience === 'employee' ? 'Your bank account change was not approved' : `Bank account change rejected: ${facts.employeeName}`,
  }[kind];

  const intro = {
    submitted:
      audience === 'employee'
        ? `A request to change the bank account your salary is paid into was made in Bconnect${facts.byEmployee ? '' : ` by ${facts.requestedByName}`}. Nothing changes until ${approvalWord} approve${facts.approvalsNeeded > 1 ? '' : 's'} it.`
        : `A request to change the salary bank account of ${who} was made by ${facts.requestedByName}. It needs approval from ${approvalWord} in Bconnect before anything changes.`,
    approved:
      audience === 'employee'
        ? 'The bank account your salary is paid into has now been changed in Bconnect.'
        : `The salary bank account of ${who} has been changed in Bconnect after approval.`,
    rejected:
      audience === 'employee'
        ? 'Your request to change your salary bank account was not approved. Your salary stays in your current account.'
        : `The bank account change request for ${who} was rejected.`,
  }[kind];

  const warning =
    audience === 'employee' && kind !== 'rejected'
      ? 'If you did not ask for this, tell HR straight away.'
      : '';

  const rows: [string, string][] = [
    ['Requested by', facts.requestedByName],
    ['Old account', was],
    ['New account', `ending ${facts.newLast4}, IFSC ${facts.newIfsc}`],
  ];
  if (kind === 'approved' && facts.approvedBy?.length) rows.push(['Approved by', facts.approvedBy.join(', ')]);
  if (kind === 'rejected') {
    if (facts.rejectedBy) rows.push(['Rejected by', facts.rejectedBy]);
    if (facts.reason) rows.push(['Reason', facts.reason]);
  }

  const text = [intro, '', ...rows.map(([k, v]) => `${k}: ${v}`), ...(warning ? ['', warning] : [])].join('\n');
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#0f172a">
<p>${escapeHtml(intro)}</p>
<table style="border-collapse:collapse">${rows
    .map(
      ([k, v]) =>
        `<tr><td style="padding:4px 12px 4px 0;color:#64748b">${escapeHtml(k)}</td><td style="padding:4px 0"><b>${escapeHtml(v)}</b></td></tr>`,
    )
    .join('')}</table>
${warning ? `<p style="color:#b91c1c">${escapeHtml(warning)}</p>` : ''}
</div>`;
  return { subject, html, text };
}
