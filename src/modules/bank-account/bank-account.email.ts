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
