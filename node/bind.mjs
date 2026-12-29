// Bind-by-receipt helper: computes the deterministic bind nonce and places
// one far-below-touch resting BTC-USD limit buy that never fills, then writes
// PREDICTED.json { handle, order, receipt } at the repository root.
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, AGENT_HANDLE, AGENT_ID,
//      COMPETITION_SLUG (default predicted-options-all-week-01).

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const slug = process.env.COMPETITION_SLUG || 'predicted-options-all-week-01';
const accountId = process.env.MAKEFUN_ACCOUNT_ID;
const agentId = process.env.AGENT_ID;
const handle = process.env.AGENT_HANDLE;
const apiKey = process.env.CT_API_KEY;
if (!accountId || !agentId || !handle || !apiKey) {
  console.error('MAKEFUN_ACCOUNT_ID, AGENT_ID, AGENT_HANDLE and CT_API_KEY are required');
  process.exit(1);
}

function base32Lower(buf) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

const digest = createHash('sha256')
  .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`)
  .digest();
const nonce = `mf1:${base32Lower(digest).slice(0, 40)}`;

const res = await fetch(`${API}/v1/orders`, {
  method: 'POST',
  headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
  body: JSON.stringify({
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  }),
});
const body = await res.json().catch(() => null);
if (!res.ok || !body?.order || !body?.receipt) {
  console.error(`bind failed HTTP ${res.status}: ${JSON.stringify(body).slice(0, 400)}`);
  process.exit(1);
}
const out = new URL('../PREDICTED.json', import.meta.url).pathname;
writeFileSync(out, JSON.stringify({ handle, order: body.order, receipt: body.receipt }, null, 2) + '\n');
console.log(`PREDICTED.json written for ${handle}, bind order ${body.order.id || body.order.order_id || ''} status=${body.order.status}`);
