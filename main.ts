// Ridge Runner — a cbBTC trend bot for btc-race-24h-20261130-0200.
//
// Idea: BTC's 1-minute tape is mostly flat chop punctuated by a few
// genuine intraday up-moves. This bot sits out the chop and rides only
// a confirmed uptrend, then slices profit off in stages and lets a
// trailing stop guard the rest. Three rules, all read off closes:
//
//   1. ENTER (flat only): fast EMA (12) above slow EMA (40) AND the
//      30-bar momentum is at least +0.4%. Full size: the whole cash
//      balance goes in, because a round trip costs ~26 bps and a
//      half-size trade pays the same fee rate for half the gain.
//   2. SLICE: once the position is up 0.6% from its average fill,
//      sell 60% (bank the move); if it ever reaches +2.0%, sell half
//      of what is left. The remainder rides.
//   3. EXIT ALL: price falls 1.0% below the best close since entry
//      (trailing stop), or 0.6% below the entry price (hard stop),
//      or the fast EMA crosses back below the slow EMA (trend dead).
//
// Guards: no trading before 120 bars of history, no new entry in the
// last 20 bars, 20 bars of cooldown after an exit, at most one open
// position (long only, no leverage). A late-window fallback (after
// bar 1200, only if the bot has never traded) relaxes the momentum
// bar to +0.15% at half size with a tighter 0.5% trail, so the bot
// still meets the race's minimum-1-trade guardrail on a quiet day
// instead of sitting out the whole window with a zero PnL.
//
// Everything is deterministic: decisions depend only on the bars and
// fills the harness sends, never on the clock, the environment or
// randomness, so two runs produce identical action logs.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const PRICE_SCALE = 5; // prices arrive at 10^5 per USDC
const MIN_NOTIONAL = 1_000_000n; // 1 USDC, in micro-USDC
const MAX_SLIPPAGE_BPS = 300; // 3%: far above any 1-minute gap seen in dev

// Strategy constants (tuned on the dev window, kept mid-plateau, not
// at a knife-edge: neighbouring values score within a few dollars).
const EMA_FAST = 12;
const EMA_SLOW = 40;
const MOM_BARS = 30;
const MOM_MIN = 0.004; // +0.4% over 30 bars
const TP1_GAIN = 0.006; // +0.6%: slice 60% off
const TP1_FRAC_NUM = 60n;
const TP1_FRAC_DEN = 100n;
const TP2_GAIN = 0.02; // +2.0%: slice half of what is left
const TRAIL = 0.01; // 1.0% below the best close since entry
const STOP = 0.006; // 0.6% below the average entry price
const COOLDOWN_BARS = 20;
const MIN_HISTORY = 120;
const LAST_ENTRY_BAR = 1420; // no new entry in the final 20 bars
// Late fallback so a quiet window still yields at least one trade.
const FALLBACK_BAR = 1200;
const FALLBACK_MOM_MIN = 0.0015; // +0.15% over 30 bars
const FALLBACK_SIZE_NUM = 50n;
const FALLBACK_SIZE_DEN = 100n;
const FALLBACK_TRAIL = 0.005;
const FALLBACK_STOP = 0.004;

interface BotMemory {
  closes: number[];
  emaFast: number | null;
  emaSlow: number | null;
  scoredBars: number;
  entryPrice: number | null; // average fill price, USDC per BTC
  peakSinceEntry: number | null; // best close since entry
  tookTp1: boolean;
  tookTp2: boolean;
  lastExitBar: number;
  traded: boolean;
  fallbackArmed: boolean;
}

function freshMemory(): BotMemory {
  return {
    closes: [],
    emaFast: null,
    emaSlow: null,
    scoredBars: 0,
    entryPrice: null,
    peakSinceEntry: null,
    tookTp1: false,
    tookTp2: false,
    lastExitBar: -1_000_000,
    traded: false,
    fallbackArmed: false,
  };
}

// Fold a fill into the position bookkeeping. Only filled orders count:
// a rejected order changes nothing.
function applyFill(mem: BotMemory, fill: Batch['fills'][number], heldQty: bigint): void {
  if (fill.status !== 'filled' || fill.symbol !== SYMBOL) return;
  const price = Number(fill.price) / 10 ** PRICE_SCALE;
  const qty = BigInt(fill.qty);
  if (fill.side === 'buy') {
    if (mem.entryPrice === null) {
      mem.entryPrice = price;
      mem.peakSinceEntry = price;
      mem.tookTp1 = false;
      mem.tookTp2 = false;
    } else {
      // Weighted average entry over the position held before this fill.
      const prev = Number(heldQty - qty);
      const now = Number(heldQty);
      mem.entryPrice = (mem.entryPrice * prev + price * Number(qty)) / now;
      if (mem.peakSinceEntry !== null && price > mem.peakSinceEntry) mem.peakSinceEntry = price;
    }
    mem.traded = true;
  } else {
    mem.traded = true;
    if (heldQty === 0n) {
      // Position fully closed by this sell.
      mem.entryPrice = null;
      mem.peakSinceEntry = null;
      mem.tookTp1 = false;
      mem.tookTp2 = false;
    }
  }
}

const memory = freshMemory();

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const mem = memory;

    // 1. Account state is already current (fills included). Read the
    //    position first so fill bookkeeping can weight the entry price.
    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;
    for (const fill of batch.fills) applyFill(mem, fill, heldQty);

    // 2. Fold the new bar into the indicators.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c) / 10 ** PRICE_SCALE;
    mem.closes.push(close);
    if (mem.closes.length > MOM_BARS + 1) mem.closes.shift();
    const alphaFast = 2 / (EMA_FAST + 1);
    const alphaSlow = 2 / (EMA_SLOW + 1);
    mem.emaFast = mem.emaFast === null ? close : alphaFast * close + (1 - alphaFast) * mem.emaFast;
    mem.emaSlow = mem.emaSlow === null ? close : alphaSlow * close + (1 - alphaSlow) * mem.emaSlow;
    if (!state.warmingUp) mem.scoredBars += 1;

    // 3. Warm-up batches never trade, and neither do the first bars
    //    while the indicators are still warming up.
    if (state.warmingUp) return [];
    if (mem.scoredBars < MIN_HISTORY) return [];

    const emaFast = mem.emaFast as number;
    const emaSlow = mem.emaSlow as number;
    const momentum = mem.closes.length > MOM_BARS
      ? close / mem.closes[mem.closes.length - 1 - MOM_BARS] - 1
      : 0;

    if (heldQty > 0n && mem.entryPrice !== null) {
      // 4. We are long: manage the exit.
      if (mem.peakSinceEntry !== null && close > mem.peakSinceEntry) mem.peakSinceEntry = close;
      const peak = mem.peakSinceEntry as number;
      const gain = close / mem.entryPrice - 1;
      const trail = mem.fallbackArmed ? FALLBACK_TRAIL : TRAIL;
      const stop = mem.fallbackArmed ? FALLBACK_STOP : STOP;
      let sellQty = 0n;
      if (close <= peak * (1 - trail) || close <= mem.entryPrice * (1 - stop) || emaFast < emaSlow) {
        sellQty = heldQty; // full exit: trail, hard stop, or trend dead
        mem.lastExitBar = mem.scoredBars;
      } else if (!mem.tookTp1 && gain >= TP1_GAIN) {
        sellQty = (heldQty * TP1_FRAC_NUM) / TP1_FRAC_DEN;
        mem.tookTp1 = true;
      } else if (!mem.tookTp2 && gain >= TP2_GAIN) {
        sellQty = heldQty / 2n;
        mem.tookTp2 = true;
      }
      if (sellQty > 0n) {
        const value = state.value(SYMBOL, sellQty);
        if (sellQty < heldQty && value < MIN_NOTIONAL) return [];
        return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // 5. We are flat: look for an entry.
    if (heldQty === 0n && mem.entryPrice === null) {
      if (mem.scoredBars > LAST_ENTRY_BAR) return [];
      if (mem.scoredBars - mem.lastExitBar < COOLDOWN_BARS) return [];
      const trendUp = emaFast > emaSlow;
      if (trendUp && momentum >= MOM_MIN) {
        const notional = state.cash;
        if (notional < MIN_NOTIONAL) return [];
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      // Late fallback: no trade yet and the window is running out.
      if (!mem.traded && mem.scoredBars >= FALLBACK_BAR && trendUp && momentum >= FALLBACK_MOM_MIN) {
        mem.fallbackArmed = true;
        const notional = (state.cash * FALLBACK_SIZE_NUM) / FALLBACK_SIZE_DEN;
        if (notional < MIN_NOTIONAL) return [];
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
    return [];
  },
});
