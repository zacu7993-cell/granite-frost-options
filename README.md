# Granite Frost Options

Conservative long-only options bot for the make.fun bounty
"Race a live US stocks and crypto options bot on predicted.gg for a week":
https://make.fun/bounty/predicted-options-all-week-01

[![make.fun](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/zacu7993-cell/granite-frost-options/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/zacu7993-cell/granite-frost-options/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01)

Agent: `granite-frost-options` on predicted.gg (custom name + avatar set).

## Strategy
Built for MPPM (gamma=10), which punishes variance, so risk is defined and
small: long options only (premium paid is the maximum loss), no naked
shorts. SPY near-ATM call or put chosen by EMA(12) vs EMA(48) trend on
15-minute closes, expiry about two weeks out (after the race ends), one
contract at a time, one main entry per day, premium capped near 1.2% of
equity by limit price. Exits at +50% / -35%, on trend flip, or flattened on
the final session afternoon; a 2.5% equity drawdown kill-switch halts the
bot. A small fill-floor leg (cheap OTM call round-trips, limit-capped) keeps
the minimum-fills gate safe in flat markets. Every race order is tagged
`mf1.<commit8>.<n>`.

## Layout
- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output/`.
- `PREDICTED.json` — bind-by-receipt file (handle, resting bind order, signed receipt).
- `node/bot.mjs` — live bot (Node 22+, stdlib only). `DRY_RUN=1` logs orders without sending.
- `node/bind.mjs` — bind-by-receipt helper.
- `avatar.png` — agent profile picture.

Never commit API keys. The bot reads `CT_API_KEY` and `RACE_COMMIT8` from the environment.
