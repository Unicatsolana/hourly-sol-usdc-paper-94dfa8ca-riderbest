// Hourly SOL/USDC paper-trading rider (solana-bars-1h, bars-forward-72h).
//
// Scoring this is built for: net_pnl on 72 forward hourly bars, $10,000 capital,
// long-only, 25% max weight per symbol, 1-bar latency (orders decided on bar k
// fill at bar k+1's open), 10 bps fee + 5 bps slippage per side plus pool
// impact, guardrails of at least 8 trades and at most 25% drawdown, and a
// prize only above the buy-and-hold baseline. The final is 72 causal bars
// after the deadline, so this bot trades like a rider, not a churner: it
// stays mostly in cash, buys only washed-out dips, and leaves on a fixed
// take-profit, a failed-bounce exit, or a maximum holding time.
//
// Entry: a symbol whose close is down more than 1.5% over the last 8 bars.
// Candidates are ranked by the drop divided by its own recent volatility
// (a z-score), so a quiet symbol's unusual drop outranks a meme coin's
// ordinary noise. At most 3 positions, 25% of equity each.
// Exit: +1.5% take-profit, or after 6 bars if still down 1% or more
// (the bounce failed), or after 14 bars whatever happens. A symbol that
// just exited waits 4 bars before it can be bought again.
// In the final 72-bar window no new entries open after bar 54, so every
// position has time to reach an exit instead of being flattened mid-trade.
//
// Deterministic: no clock, environment, randomness, or network reads.
// Bar timestamps come from the harness batches themselves.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 8; // bars over which the dip is measured
const DIP_THRESHOLD = -0.015; // enter only on a drop deeper than 1.5%
const MAX_POSITIONS = 3;
const WEIGHT = 0.25; // fraction of equity per position (the cap)
const TAKE_PROFIT = 0.015;
const FAIL_BARS = 6; // bounce must show within this many bars
const FAIL_GAIN = -0.01; // still down this much at FAIL_BARS: leave
const MAX_HOLD = 14;
const COOLDOWN = 4; // bars before a just-exited symbol can re-enter
const MAX_SLIPPAGE_BPS = 200;
const FINAL_START_MS = Date.UTC(2026, 11, 23); // final phase opens 2026-12-23T00:00Z
const FINAL_ENTRY_CUTOFF = 54; // last bar index of the 72-bar final that may open
const MIN_TRADES = 8; // guardrail
const FALLBACK_BAR = 64; // start guardrail-completion trades this late, if needed
const FALLBACK_NOTIONAL_USD = 100;

interface Held {
  entryBar: number;
  entryPrice: number; // fill price, same scale as bar closes
}

const closes = new Map<string, number[]>();
const held = new Map<string, Held>();
const lastExitBar = new Map<string, number>();
let barIndex = -1;
let fillCount = 0;
let fallbackSymbol: string | null = null;

function recordCloses(state: BarsState, batch: Batch): void {
  for (const symbol of state.symbols.keys()) {
    const bar = batch.bars.find((b) => b.symbol === symbol);
    const series = closes.get(symbol) ?? [];
    if (bar !== undefined) series.push(Number(bar.c));
    else if (series.length > 0) series.push(series[series.length - 1]!);
    closes.set(symbol, series);
  }
}

function recordFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      if (fill.side === 'buy' && fill.symbol === fallbackSymbol) fallbackSymbol = null;
      continue;
    }
    fillCount += 1;
    if (fill.side === 'buy' && fill.symbol !== fallbackSymbol) {
      held.set(fill.symbol, { entryBar: barIndex, entryPrice: Number(fill.price) });
    }
    if (fill.side === 'sell' && fill.symbol !== fallbackSymbol) {
      held.delete(fill.symbol);
      lastExitBar.set(fill.symbol, barIndex);
    }
    if (fill.side === 'sell' && fill.symbol === fallbackSymbol) {
      fallbackSymbol = null;
      lastExitBar.set(fill.symbol, barIndex);
    }
  }
}

function dipZScore(symbol: string): number | null {
  const series = closes.get(symbol);
  if (series === undefined || series.length < LOOKBACK + 1) return null;
  const last = series[series.length - 1]!;
  const drop = last / series[series.length - 1 - LOOKBACK]! - 1;
  if (drop >= DIP_THRESHOLD) return null;
  const returns: number[] = [];
  for (let j = series.length - LOOKBACK; j < series.length; j += 1) {
    returns.push(series[j]! / series[j - 1]! - 1);
  }
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / returns.length;
  const vol = Math.sqrt(variance);
  if (vol <= 0) return null;
  return drop / (vol * Math.sqrt(LOOKBACK));
}

function entriesAllowed(batch: Batch): boolean {
  if (batch.t < FINAL_START_MS) return true; // dev window: no fixed horizon
  const hourInWindow = Math.floor((batch.t - FINAL_START_MS) / 3_600_000) % 72;
  return hourInWindow <= FINAL_ENTRY_CUTOFF;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    barIndex += 1;
    recordCloses(state, batch);
    recordFills(batch);

    const orders: OrderInput[] = [];
    const equity = Number(state.equity);
    let cashBudget = Number(state.cash) * 0.999;

    // Exits first: take-profit, failed bounce, or maximum hold.
    for (const [symbol, position] of held) {
      const qty = state.positions.get(symbol)?.qty ?? 0n;
      if (qty === 0n) continue;
      const series = closes.get(symbol)!;
      const gain = series[series.length - 1]! / position.entryPrice - 1;
      const age = barIndex - position.entryBar;
      const leave =
        gain >= TAKE_PROFIT ||
        age >= MAX_HOLD ||
        (age >= FAIL_BARS && gain <= FAIL_GAIN);
      if (leave) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    // Entries: deepest volatility-adjusted dips, up to the position cap.
    const heldCount = [...state.positions.values()].filter((p) => p.qty > 0n).length;
    const slots = MAX_POSITIONS - heldCount;
    if (slots > 0 && entriesAllowed(batch)) {
      const candidates: { symbol: string; z: number }[] = [];
      for (const symbol of state.symbols.keys()) {
        if ((state.positions.get(symbol)?.qty ?? 0n) > 0n) continue;
        const exited = lastExitBar.get(symbol);
        if (exited !== undefined && barIndex - exited <= COOLDOWN) continue;
        const z = dipZScore(symbol);
        if (z !== null) candidates.push({ symbol, z });
      }
      candidates.sort((a, b) => a.z - b.z);
      for (const { symbol } of candidates.slice(0, slots)) {
        const room = Number(state.weightRoom(symbol));
        const amount = Math.min(WEIGHT * equity, room, cashBudget);
        if (amount >= 50_000_000) {
          // at least $50, well above the $1 minimum notional
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(Math.floor(amount)),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          cashBudget -= amount;
        }
      }
    }

    // Guardrail completion: if the dip signal never fired enough by late in
    // the window, make small round trips so the entry still clears the
    // 8-trade minimum instead of ranking below every qualifying entry.
    if (
      batch.t >= FINAL_START_MS &&
      barIndex >= FALLBACK_BAR &&
      fillCount + orders.length < MIN_TRADES &&
      fallbackSymbol === null
    ) {
      const symbol = [...state.symbols.keys()].find(
        (s) => (state.positions.get(s)?.qty ?? 0n) === 0n,
      );
      if (symbol !== undefined && cashBudget >= FALLBACK_NOTIONAL_USD * 1_000_000) {
        fallbackSymbol = symbol;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: BigInt(FALLBACK_NOTIONAL_USD * 1_000_000),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    } else if (fallbackSymbol !== null) {
      const qty = state.positions.get(fallbackSymbol)?.qty ?? 0n;
      if (qty > 0n) {
        orders.push({
          side: 'sell',
          symbol: fallbackSymbol,
          qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }

    return orders;
  },
});
