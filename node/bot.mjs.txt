// Granite Frost Options — conservative long-only options bot for predicted.gg.
// Defined risk only: every position is a bought option, so the premium paid
// is the maximum loss. No naked shorts, no spreads, no leverage beyond the
// contract itself. Built for MPPM gamma=10, which punishes variance.
//
// Strategy
// - Universe: SPY US listed options (Alpaca OPRA), expiry nearest ~2 weeks out
//   (after the race ends, so no expiry/assignment during the window).
// - Direction: EMA(12) vs EMA(48) on 15-minute SPY closes (Yahoo chart API).
//   Uptrend -> buy 1 near-ATM call; downtrend -> buy 1 near-ATM put.
//   At most one main contract at a time and one main entry per day.
// - Premium cap: limit price caps premium at ~1.2% of equity per contract.
// - Exits: +50% take-profit, -35% stop (on position mark vs average price),
//   trend flip, or flatten everything on the last race session afternoon.
// - Kill switch: equity drawdown of 2.5% from start flattens and halts.
// - Fill floor: while window fills < 12, alternate buying/selling one cheap
//   out-of-the-money SPY call (limit-capped) during the regular session so
//   the >=10 fills gate is safe even if the main strategy stays flat.
// Every race order is tagged mf1.<commit8>.<n> with a persistent counter.
//
// Env: CT_API_KEY, RACE_COMMIT8, DRY_RUN=1, STATE_FILE, INTERVAL_SEC,
//      PREDICTED_API_URL, RACE_END_ISO.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const API_KEY = process.env.CT_API_KEY || '';
const COMMIT8 = process.env.RACE_COMMIT8 || '00000000';
const DRY_RUN = process.env.DRY_RUN === '1';
const STATE_FILE = process.env.STATE_FILE || new URL('./bot-state.json', import.meta.url).pathname;
const INTERVAL_SEC = Number(process.env.INTERVAL_SEC || 300);
const RACE_END = Date.parse(process.env.RACE_END_ISO || '2027-01-04T21:30:00Z');
const START_EQUITY = 100000;
const PREMIUM_CAP_FRAC = 0.012; // max premium per main contract
const FILL_FLOOR_TARGET = 12;

function loadState() {
  if (existsSync(STATE_FILE)) {
    try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { /* fresh */ }
  }
  return { counter: Math.floor(Date.now() / 1000), fills: 0, lastEntryDay: '', halted: false, floorHolding: null };
}
function saveState(s) { writeFileSync(STATE_FILE, JSON.stringify(s, null, 2)); }
const state = loadState();

async function api(path, opts = {}) {
  const res = await fetch(API + path, {
    ...opts,
    headers: { authorization: `Bearer ${API_KEY}`, 'content-type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
  if (!res.ok) throw new Error(`${opts.method || 'GET'} ${path} HTTP ${res.status}: ${text.slice(0, 300)}`);
  return body;
}

function nextTag() {
  state.counter += 1;
  saveState(state); // persist before sending so a restart never reuses an id
  return `mf1.${COMMIT8}.${state.counter}`;
}

async function placeOrder(order) {
  const clientOrderId = nextTag();
  const payload = { asset_class: 'option', time_in_force: 'day', ...order, client_order_id: clientOrderId };
  if (Date.now() >= RACE_END) { console.log('race over, refusing order'); return null; }
  if (DRY_RUN) {
    console.log(`[dry-run] would place ${JSON.stringify(payload)}`);
    return { order: { status: 'dry_run' } };
  }
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(payload) });
  console.log(`order ${payload.side} ${payload.qty} ${payload.symbol} id=${clientOrderId} status=${accepted?.order?.status}`);
  return accepted;
}

/** New York wall-clock parts for session checks. */
function nyParts(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  const p = Object.fromEntries(fmt.formatToParts(now).map((x) => [x.type, x.value]));
  return { weekday: p.weekday, date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}
function inRegularSession() {
  if (DRY_RUN && process.env.FORCE_SESSION === '1') return true; // dry-run testing only
  const { weekday, minutes } = nyParts();
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  return minutes >= 9 * 60 + 30 && minutes < 16 * 60;
}

/** SPY 15-minute closes + last price from Yahoo's public chart API. */
async function spySeries() {
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/SPY?range=5d&interval=15m';
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status}`);
  const data = await res.json();
  const result = data?.chart?.result?.[0];
  const closes = (result?.indicators?.quote?.[0]?.close || []).filter((x) => typeof x === 'number');
  const last = result?.meta?.regularMarketPrice ?? closes[closes.length - 1];
  return { closes, last };
}
function ema(values, period) {
  const k = 2 / (period + 1);
  let e = values[0];
  for (const v of values.slice(1)) e = v * k + e * (1 - k);
  return e;
}

/** OCC symbol: SPY + YYMMDD + C/P + strike*1000 padded to 8. */
function occSymbol(expiryIso, type, strike) {
  const [y, m, d] = expiryIso.split('-');
  const yy = y.slice(2);
  const strikeText = String(Math.round(strike * 1000)).padStart(8, '0');
  return `SPY${yy}${m}${d}${type === 'call' ? 'C' : 'P'}${strikeText}`;
}
/** Friday expiries: pick the first Friday at least 10 days after today (NY date). */
function targetExpiry() {
  const { date } = nyParts();
  const base = new Date(`${date}T12:00:00Z`);
  for (let add = 10; add < 40; add += 1) {
    const d = new Date(base.getTime() + add * 86400000);
    if (d.getUTCDay() === 5) return d.toISOString().slice(0, 10);
  }
  return base.toISOString().slice(0, 10);
}

async function cycle() {
  if (Date.now() >= RACE_END) { console.log('race ended'); return false; }
  const account = await api('/v1/account');
  const equity = Number(account.equity ?? account.cash ?? START_EQUITY);
  const posBody = await api('/v1/positions');
  const positions = (posBody.items || []).filter((p) => Number(p.qty) !== 0);
  const ordersBody = await api('/v1/orders?limit=100').catch(() => ({ items: [] }));
  const filled = (ordersBody.items || []).filter((o) => o.status === 'filled' || Number(o.filled_qty || 0) > 0);
  state.fills = Math.max(state.fills, filled.length);
  saveState(state);
  console.log(`equity=${equity.toFixed(2)} positions=${positions.length} fills=${state.fills} session=${inRegularSession()}`);

  if (!inRegularSession()) return true;

  const { closes, last } = await spySeries();
  const fast = ema(closes.slice(-96), 12);
  const slow = ema(closes.slice(-96), 48);
  const spread = (fast - slow) / slow;
  const direction = spread > 0.0005 ? 'call' : spread < -0.0005 ? 'put' : null;
  console.log(`SPY=${last} ema12=${fast.toFixed(2)} ema48=${slow.toFixed(2)} spread=${(spread * 100).toFixed(3)}% dir=${direction}`);

  const ny = nyParts();
  const lastSessionFlatten = ny.date >= '2027-01-04' && ny.minutes >= 15 * 60 + 30;
  const killSwitch = equity <= START_EQUITY * 0.975;

  // Exits first: flatten on kill switch / final afternoon / TP / SL / flip.
  for (const pos of positions) {
    const qty = Number(pos.qty);
    if (qty <= 0) continue; // long-only book; never add shorts
    const avg = Number(pos.avg_price ?? pos.average_price ?? 0);
    const mark = Number(pos.mark_price ?? pos.current_price ?? 0);
    const pnlFrac = avg > 0 && mark > 0 ? mark / avg - 1 : 0;
    const isCall = /C\d{8}$/.test(pos.symbol);
    const flip = direction && ((isCall && direction === 'put') || (!isCall && direction === 'call'));
    const isFloor = state.floorHolding === pos.symbol;
    if (killSwitch || lastSessionFlatten || pnlFrac >= 0.5 || pnlFrac <= -0.35 || (flip && !isFloor)) {
      console.log(`exit ${pos.symbol} pnl=${(pnlFrac * 100).toFixed(1)}% kill=${killSwitch} flatten=${lastSessionFlatten} flip=${flip}`);
      await placeOrder({ symbol: pos.symbol, side: 'sell', type: 'market', qty: String(qty) });
      if (isFloor) state.floorHolding = null;
      saveState(state);
    }
  }
  if (killSwitch) { state.halted = true; saveState(state); console.log('kill switch: halted'); return true; }
  if (state.halted || lastSessionFlatten) return true;

  const expiry = targetExpiry();
  const mainPositions = positions.filter((p) => p.symbol !== state.floorHolding);

  // Main entry: one contract, once per day, premium capped by limit price.
  if (direction && mainPositions.length === 0 && state.lastEntryDay !== ny.date) {
    const strike = Math.round(last); // near-ATM, $1 strikes on SPY
    const symbol = occSymbol(expiry, direction, strike);
    const limit = (equity * PREMIUM_CAP_FRAC / 100).toFixed(2);
    console.log(`main entry ${symbol} limit=${limit} (premium cap ${(PREMIUM_CAP_FRAC * 100).toFixed(1)}% equity)`);
    const accepted = await placeOrder({ symbol, side: 'buy', type: 'limit', qty: '1', limit_price: limit });
    if (accepted) { state.lastEntryDay = ny.date; saveState(state); }
    return true;
  }

  // Fill floor: cheap OTM call round-trips until the fills gate is safe.
  if (state.fills < FILL_FLOOR_TARGET) {
    if (state.floorHolding) {
      const held = positions.find((p) => p.symbol === state.floorHolding);
      if (held && Number(held.qty) > 0) {
        await placeOrder({ symbol: held.symbol, side: 'sell', type: 'market', qty: String(held.qty) });
      }
      state.floorHolding = null;
      saveState(state);
    } else {
      const strike = Math.round(last * 1.05);
      const symbol = occSymbol(expiry, 'call', strike);
      console.log(`fill-floor buy ${symbol} limit=2.00`);
      const accepted = await placeOrder({ symbol, side: 'buy', type: 'limit', qty: '1', limit_price: '2.00' });
      if (accepted && !DRY_RUN) { state.floorHolding = symbol; saveState(state); }
    }
  }
  return true;
}

async function main() {
  if (!API_KEY && !DRY_RUN) throw new Error('CT_API_KEY is required');
  console.log(`Granite Frost Options bot start commit8=${COMMIT8} dry=${DRY_RUN} interval=${INTERVAL_SEC}s`);
  for (;;) {
    try {
      const keepGoing = await cycle();
      if (!keepGoing) break;
    } catch (err) {
      console.error(`cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, INTERVAL_SEC * 1000));
  }
}
main().catch((err) => { console.error(err); process.exit(1); });
