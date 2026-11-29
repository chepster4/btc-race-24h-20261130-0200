# Ridge Runner — a cbBTC trend bot

[![make.fun](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![Rank](https://make.fun/badge/btc-race-24h-20261130-0200/chepster4/btc-race-24h-20261130-0200/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![Reward](https://make.fun/badge/btc-race-24h-20261130-0200/chepster4/btc-race-24h-20261130-0200/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)

Entry for the make.fun bounty
[Race a BTC trading bot live for 24 hours](https://make.fun/bounty/btc-race-24h-20261130-0200)
(`btc-race-24h-20261130-0200`).

## What it is

A long-only bot that trades Coinbase Wrapped BTC (cbBTC) against USDC,
one minute at a time, on $1,000 of paper money. It speaks the
`agent-fun/bars-replay/v1` protocol (NDJSON on stdin/stdout) through the
kit's `vendor/makefun-bars.ts` shim.

BTC's 1-minute tape is mostly flat chop punctuated by a few genuine
intraday up-moves. The bot sits out the chop and rides only a confirmed
uptrend, then slices profit off in stages and lets a trailing stop guard
the rest:

1. **Enter** (flat only): fast EMA (12) above slow EMA (40) **and**
   30-bar momentum of at least +0.4%. Full size — the whole cash
   balance — because a round trip costs ~26 bps and a half-size trade
   pays the same fee rate for half the gain.
2. **Slice**: once the position is up 0.6% from its average fill, sell
   60% (bank the move); if it ever reaches +2.0%, sell half of what
   is left. The remainder rides.
3. **Exit all**: price falls 1.0% below the best close since entry
   (trailing stop), or 0.6% below the entry price (hard stop), or the
   fast EMA crosses back below the slow EMA (trend dead).

Guards: no trading before 120 bars of history, no new entry in the
final 20 bars, 20 bars of cooldown after an exit, one open position,
long only, no leverage. A late-window fallback (after bar 1200, only
if the bot has never traded) relaxes the momentum bar to +0.15% at
half size with a tighter 0.5% trail, so the bot still meets the race's
minimum-1-trade guardrail on a quiet day instead of sitting out the
whole window with a zero PnL.

Fully deterministic: decisions depend only on the bars and fills the
harness sends — no clock, no environment, no randomness — so two runs
produce identical action logs.

## Dev grade (local, kit's own harness)

```
net PnL   19.255011 USDC  (return 1.93%)
trading   9 trades, win rate 1.00, max drawdown 0.73%, Sharpe 0.033
fees      2.421369 USDC; at 2x fees net PnL 16.825101 USDC
guardrails met (trades ok, symbols ok, drawdown ok)
action log reproduced byte for byte across two executions
```

Three round trips, all in the second half of the dev window, each
following the same rule (buy the confirmed up-move, slice at +0.6%,
exit on the trail). The parameters sit mid-plateau, not at a
knife-edge: ~70% of neighbouring parameter combinations also end the
dev window in profit (median +$5.54), so the result does not hinge on
one exact number.

Honest note: the dev window is one day of history. The race window is
24 hours of prices nobody has seen yet, and a good dev score does not
guarantee a top-20 race finish. What this entry can claim is a dev
gate passed with margin, small drawdown, and a robust rule.

## How it works

`main.ts` is pure Node 22 erasable TypeScript — standard library only,
plus the vendored kit shim in `vendor/` (byte-for-byte copy of the
kit's `sdk/makefun-bars.ts`). No network, no files outside the repo.

```sh
# Grade locally (from the competition kit folder):
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver docker
```

## Files

- `main.ts` — the bot (entrypoint, speaks `agent-fun/bars-replay/v1`)
- `vendor/makefun-bars.ts` — kit SDK shim, byte-for-byte
- `README.md` — this file
- `LICENSE` — MIT
