/**
 * Local stand-in for `stripe trigger charge.dispute.created` (which needs Stripe test keys):
 * builds a realistic TEST-MODE charge.dispute.created event, signs it with your local
 * STRIPE_WEBHOOK_SECRET exactly as Stripe does, and POSTs it to the running API.
 *
 *   npm run simulate:webhook -w @dispute-desk/api               # one new dispute
 *   npm run simulate:webhook -w @dispute-desk/api -- --replay 5  # then replay it 5 times
 *
 * Env: API_URL (default http://localhost:3000), STRIPE_WEBHOOK_SECRET (required).
 */
import { disputeEvent } from '../stripe/fixtures.js';
import { sendSignedEvent } from '../stripe/send.js';

const url = process.env.API_URL ?? 'http://localhost:3000';
const secret = process.env.STRIPE_WEBHOOK_SECRET;
if (!secret) {
  console.error('STRIPE_WEBHOOK_SECRET is not set (see .env.example)');
  process.exit(1);
}
const replayIdx = process.argv.indexOf('--replay');
const replays = replayIdx >= 0 ? Number(process.argv[replayIdx + 1] ?? 0) : 0;

const event = disputeEvent();
const first = await sendSignedEvent(url, secret, event);
console.log(JSON.stringify({ eventId: event.id, attempt: 1, ...first }));
for (let i = 0; i < replays; i++) {
  const r = await sendSignedEvent(url, secret, event);
  console.log(JSON.stringify({ eventId: event.id, attempt: i + 2, ...r }));
}
