// btc-race-24h: slow trend-following bot for cbBTC/USDC, long only.
//
// The idea, in one paragraph: the 1-minute tape is mostly noise (per-bar
// sigma about 0.07%, a full-size round trip about 44 bps after the 4 bps fee,
// 2 bps slippage and the pool impact), so the bot only trades multi-hour
// trends. It buys when EMA(20) of the closes crosses above EMA(90) while the
// close sits above EMA(240) and RSI(14) is below the overbought line of 70,
// and it holds until EMA(20) crosses back below EMA(90), a stop-loss at 0.8%
// under cost, or 720 bars have passed. No take-profit and no RSI exit: in a
// real uptrend RSI pegs above 75 for hours, and exiting on it cuts winners
// short. One position at most, sized at 100% of cash.
//
// Everything here is original work written for this competition: the
// indicators are the textbook definitions (EMA, Wilder's RSI), the
// parameters were tuned on the published dev window and checked on its two
// halves separately. The kit's baseline bots were read as reference only.
//
// Deterministic by construction: float64 arithmetic on the bars alone, no
// clock, no environment, no randomness, no network. The seed from hello is
// not needed because nothing here is random.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// --- parameters (tuned on the dev window, halves checked separately) ---
const FAST_SPAN = 20; // EMA of the 1-minute closes
const SLOW_SPAN = 90; // EMA of the 1-minute closes
const REGIME_SPAN = 240; // EMA of the 1-minute closes (~4h trend)
const RSI_SPAN = 14; // Wilder's RSI span
const RSI_OVERBOUGHT = 70; // entries at or above this are skipped
const REGIME_TOL = 0.001; // close may sit 0.1% under EMA(240) and still count
const STOP_LOSS = 0.008; // exit when the position is 0.8% under its cost
/** Stop-loss as a fraction: (1 - STOP_LOSS), in thousandths (992/1000). */
const STOP_NUM = BigInt(Math.round((1 - STOP_LOSS) * 1000));
const MAX_HOLD_BARS = 720; // exit after 12 hours in a trade, at the latest
const NO_ENTRY_AFTER_BARS = 1380; // never open a trade in the final hour
const MAX_SLIPPAGE_BPS = 100; // 1% past the close the order was decided on

// --- indicators -----------------------------------------------------------

/** One EMA: the mean of its first span of closes, then 2 / (span + 1) of the way to each new close. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

/** Wilder's RSI: the first averages are the means of the first span of changes, each next one 13/14 of the last plus 1/14 of the newest change. */
interface Rsi {
  span: number;
  first: number[];
  gain: number | null;
  loss: number | null;
  last: number | null;
}

function rsiStep(s: Rsi, close: number): void {
  if (s.last !== null) {
    const change = close - s.last;
    const up = change > 0 ? change : 0;
    const down = change < 0 ? -change : 0;
    if (s.gain === null || s.loss === null) {
      s.first.push(change);
      if (s.first.length === s.span) {
        s.gain = s.first.reduce((a, x) => a + (x > 0 ? x : 0), 0) / s.span;
        s.loss = s.first.reduce((a, x) => a + (x < 0 ? -x : 0), 0) / s.span;
      }
    } else {
      s.gain = (s.gain * (s.span - 1) + up) / s.span;
      s.loss = (s.loss * (s.span - 1) + down) / s.span;
    }
  }
  s.last = close;
}

function rsiValue(s: Rsi): number | null {
  if (s.gain === null || s.loss === null) return null;
  const moved = s.gain + s.loss;
  return moved === 0 ? 50 : (100 * s.gain) / moved;
}

// --- per-symbol series ----------------------------------------------------

interface Series {
  fast: Ema;
  slow: Ema;
  regime: Ema;
  rsi: Rsi;
  /** fast - slow after the previous bar, once both EMAs are set. */
  prevGap: number | null;
  /** Bar index (seq) at which the current position was opened, -1 when flat. */
  entrySeq: number;
}

const series = new Map<string, Series>();

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = {
      fast: { span: FAST_SPAN, warm: [], value: null },
      slow: { span: SLOW_SPAN, warm: [], value: null },
      regime: { span: REGIME_SPAN, warm: [], value: null },
      rsi: { span: RSI_SPAN, first: [], gain: null, loss: null, last: null },
      prevGap: null,
      entrySeq: -1,
    };
    series.set(symbol, s);
  }
  return s;
}

function push(bar: Bar): Series {
  const s = getSeries(bar.symbol);
  const c = Number(bar.c);
  emaStep(s.fast, c);
  emaStep(s.slow, c);
  emaStep(s.regime, c);
  rsiStep(s.rsi, c);
  return s;
}

// --- the bot --------------------------------------------------------------

await runBars({
  onBatch(state: BarsState, batch) {
    // Feed every bar of this batch through the indicators first.
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      push(bar);
      fresh.add(bar.symbol);
    }
    // During a warm-up no order can fill; send none.
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const barsSeen = state.seq - state.warmupBars;

    const sells: SellInput[] = [];
    const entries: string[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const s = series.get(symbol)!;
      const fast = s.fast.value;
      const slow = s.slow.value;
      const regime = s.regime.value;
      const r = rsiValue(s.rsi);
      if (fast === null || slow === null) continue;
      const gap = fast - slow;
      const crossUp = s.prevGap !== null && gap > 0 && s.prevGap <= 0;
      const belowSlow = gap < 0; // held while EMA(20) stays under EMA(90)
      s.prevGap = gap;

      const held = state.positions.get(symbol);
      if (held !== undefined) {
        const value = state.value(symbol, held.qty);
        // Stop-loss: the position is worth STOP_NUM/1000 of its cost.
        const underCost = value * 1000n <= held.cost * STOP_NUM;
        const heldTooLong = s.entrySeq >= 0 && state.seq - s.entrySeq >= MAX_HOLD_BARS;
        if (belowSlow || underCost || heldTooLong) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.entrySeq = -1;
        }
        continue;
      }
      // Flat: enter only on a fresh cross up, in a friendly regime, not overbought.
      if (barsSeen >= NO_ENTRY_AFTER_BARS) continue;
      const regimeOk = regime === null || Number(state.close(symbol)) > regime * (1 - REGIME_TOL);
      if (crossUp && regimeOk && (r === null || r < RSI_OVERBOUGHT)) entries.push(symbol);
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const slots = Math.min(state.hello.symbols.length, caps.max_open_positions);
    let room = slots - state.positions.size;
    let cash = state.cash;
    for (const symbol of entries) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      // One position at most, sized at all the cash on hand (capped by the weight cap).
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / 10000n;
      let slice = cash < byWeight ? cash : byWeight;
      if (slice < minNotional) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      getSeries(symbol).entrySeq = state.seq;
      cash -= slice;
      room--;
    }
    return orders;
  },
});
