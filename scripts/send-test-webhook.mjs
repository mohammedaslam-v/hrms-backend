#!/usr/bin/env node
/**
 * Sends a signed, fake RazorpayX payout webhook to the LOCAL backend, so the
 * paid / failed / reversed paths can be tested without Razorpay.
 *
 *   node scripts/send-test-webhook.mjs <razorpay_payout_id> <processed|failed|reversed> [utr]
 *
 * Signs with RAZORPAY_WEBHOOK_SECRET from .env (or the environment), exactly as
 * Razorpay does: HMAC-SHA256 of the raw body, hex, in X-Razorpay-Signature.
 * Add --bad-signature to check the backend refuses a wrong signature (401).
 *
 * Only ever posts to localhost / 127.0.0.1. It never touches the database itself.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const flags = new Set(process.argv.slice(2).filter((a) => a.startsWith('--')));
const [payoutId, status, utrArg] = args;

const STATUSES = ['processed', 'failed', 'reversed'];
if (!payoutId || !STATUSES.includes(status)) {
  console.error('Usage: node scripts/send-test-webhook.mjs <razorpay_payout_id> <processed|failed|reversed> [utr] [--bad-signature]');
  process.exit(1);
}

/** Reads KEY=value from .env without printing anything from it. */
function fromDotEnv(key) {
  const file = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(file)) return undefined;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && m[1] === key) return m[2].replace(/^["']|["']$/g, '');
  }
  return undefined;
}

const secret = process.env.RAZORPAY_WEBHOOK_SECRET ?? fromDotEnv('RAZORPAY_WEBHOOK_SECRET');
const port = process.env.PORT ?? fromDotEnv('PORT') ?? '3000';
const url = process.env.WEBHOOK_URL ?? `http://localhost:${port}/api/v1/payouts/webhook`;

const host = new URL(url).hostname;
if (host !== 'localhost' && host !== '127.0.0.1') {
  console.error(`Refusing to send to ${host}: this tool is for the local backend only.`);
  process.exit(1);
}

const event = `payout.${status}`;
const entity = { id: payoutId, entity: 'payout', status };
if (status === 'processed') entity.utr = utrArg ?? `TESTUTR${Date.now()}`;
if (status !== 'processed') {
  entity.status_details = { reason: 'test_failure', description: 'Fake failure sent by send-test-webhook.mjs' };
}
const body = JSON.stringify({ entity: 'event', event, payload: { payout: { entity } }, created_at: Math.floor(Date.now() / 1000) });

const headers = { 'Content-Type': 'application/json' };
if (secret) {
  const sig = crypto.createHmac('sha256', secret).update(body).digest('hex');
  headers['X-Razorpay-Signature'] = flags.has('--bad-signature') ? sig.replace(/^./, sig[0] === 'a' ? 'b' : 'a') : sig;
} else {
  console.warn('RAZORPAY_WEBHOOK_SECRET is not set: sending unsigned (only mock mode accepts that).');
}

const res = await fetch(url, { method: 'POST', headers, body });
const text = await res.text();
console.log(`${event} for ${payoutId} -> HTTP ${res.status}`);
console.log(text);
process.exit(res.ok ? 0 : 2);
