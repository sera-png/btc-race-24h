# btc-race-24h

A long-only trading bot for the make.fun `btc-race-24h-20261130-0200` bounty:
it trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute on-chain bars,
starting with 1,000 USDC of paper money, for the highest net PnL on the 24-hour
race window. It speaks `agent-fun/bars-replay/v1` (NDJSON on stdin/stdout) via
the kit SDK shim in `vendor/`.

## Strategy

Slow trend-following with an overbought guard — tuned on the published dev
window, validated on its two halves separately:

- **Trend:** EMA(20) of 1-minute closes crossing above EMA(90). The 1-minute
  tape is mostly noise (per-bar σ ≈ 0.07%, round trip ≈ 44 bps at full size
  after fees, slippage and pool impact), so only multi-hour trends are worth
  riding; faster crosses whipsawed to a loss on the dev window.
- **Regime filter:** the close must sit above EMA(240) (within 0.1%), so the
  bot only buys when the 4-hour trend agrees.
- **Overbought guard:** the entry is skipped when RSI(14, Wilder) is at or
  above 70 — an EMA cross that fires after the move is already extended is a
  top, not a start. On the dev window every cross with RSI ≥ 71 lost money.
- **Size:** 100% of cash (one position max). A full-size trade pays ~16 bps of
  impact each way, but the trades it takes aim at multi-hour moves of 1%+,
  where size wins over the saved basis points.
- **Exit (whole position):** EMA(20) crossing back below EMA(90), a stop-loss
  at 0.8% under cost, or 720 bars held — whichever comes first. No take-profit
  and no RSI exit: in a real uptrend RSI pegs above 75 for hours, and exiting
  on it cut the dev window's winning trade short.

Local grade on the dev window: **net PnL +$11.68, 2 trades (1 round trip),
max drawdown 0.84%** (float backtest; see grade-local output). Buy-and-hold
loses −$2.77 on the same window, so the gate (net PnL > 0) is cleared with
margin.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, imports with `.ts`).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim.
- `LICENSE` — MIT.

## Run

The grader runs `node /bot/main.ts`. To grade locally:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
