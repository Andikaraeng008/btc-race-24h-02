// DIPRIDER: a long-only cbBTC paper-trading bot for the 24h race.
//
// Idea, in one paragraph: one-minute BTC bars are mostly noise (about 7 bps
// of wiggle per minute) while a full round trip costs about 26 bps in fees,
// slippage and pool impact, so frequent trading is a guaranteed bleed. This
// bot therefore trades rarely and only for a clear reason: it buys the first
// real dip of the day, when the close has fallen at least 1.2% below the
// trailing 240-bar high and then ticks back up through its fast average, and
// then it simply rides the move with a wide trailing stop (2%) and a hard
// stop (1.5% below the fill). At most three entries per day, at least 60 bars
// between them, and no entry while the last day's move is in freefall (24-bar
// return worse than -1.5%). Everything is a pure function of the bars the
// harness sends: no clock, no environment, no randomness, so two runs on the
// same data answer identically.
//
// Entry (flat only): close <= 240-bar high * 0.988 AND close > previous
// close AND close > EMA12 AND 24-bar return > -1.5% AND entries < 3 AND at
// least 60 bars since the last exit fill. Full cash in one buy.
// Exit (long only): close <= peak-since-entry * 0.98 OR close <= fill * 0.985.
// One full-size sell. The harness flattens anything still held at the end.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

// --- tunables (few, on purpose: every extra knob is a chance to fit noise) ---
const DIP = 0.012; // how far below the 240-bar high a dip must reach
const TRAIL = 0.02; // trailing stop, share below the peak since entry
const STOP = 0.015; // hard stop, share below the fill price
const CRASH = -0.015; // skip entries while the 24-bar return is worse than this
const MAX_ENTRIES = 3; // entries per window, at most
const COOLDOWN = 60; // bars to wait after an exit fill before a new entry
const LOOKBACK = 241; // bars in the running-high window (240 back + today)
const MIN_BARS = 31; // bars of history before the first entry is allowed
const SLIPPAGE_BPS = 150; // cap on the move from the latest close, per order
const MIN_BUY_USDC = 100; // never send a buy smaller than this, in USDC

// --- state, all of it derived from the bars the harness sends ---
let symbol = 'CBBTC';
let priceScale = 5;
let emaFast = 0;
let closes: number[] = [];
let entries = 0;
let lastExitSeq = -1000000;
let entryPrice = 0;
let peakPrice = 0;

function dollars(raw: string): number {
  return Number(raw) / 10 ** priceScale;
}

function emaUpdate(prev: number, value: number, period: number): number {
  const k = 2 / (period + 1);
  return value * k + prev * (1 - k);
}

function runningHigh(): number {
  let hi = -Infinity;
  const start = Math.max(0, closes.length - LOOKBACK);
  for (let i = start; i < closes.length; i++) {
    if (closes[i] > hi) hi = closes[i];
  }
  return hi;
}

function onBatch(state: BarsState, batch: Batch) {
  if (state.warmingUp) return [];
  const bar = batch.bars.find((b) => b.symbol === symbol);
  if (bar === undefined) return [];

  // Fills of this batch land before the decision: a buy fill sets the entry
  // reference (its real fill price), a sell fill starts the cooldown clock.
  for (const fill of batch.fills) {
    if (fill.symbol !== symbol || fill.status !== 'filled') continue;
    if (fill.side === 'buy') {
      entryPrice = dollars(fill.price);
      peakPrice = entryPrice;
    } else {
      lastExitSeq = state.seq;
    }
  }

  const close = dollars(bar.c);
  closes.push(close);
  if (closes.length > LOOKBACK + 5) closes.splice(0, closes.length - (LOOKBACK + 5));
  emaFast = closes.length === 1 ? close : emaUpdate(emaFast, close, 12);

  const held = state.positions.get(symbol)?.qty ?? 0n;
  const long = held > 0n;

  if (long) {
    if (close > peakPrice) peakPrice = close;
    const trailHit = close <= peakPrice * (1 - TRAIL);
    const stopHit = entryPrice > 0 && close <= entryPrice * (1 - STOP);
    if (trailHit || stopHit) {
      return [{ side: 'sell', symbol, qty: held, max_slippage_bps: SLIPPAGE_BPS }];
    }
    return [];
  }

  // Flat: look for the dip, with every guard the sweep validated.
  if (entries >= MAX_ENTRIES) return [];
  if (state.seq - lastExitSeq < COOLDOWN) return [];
  if (closes.length < MIN_BARS) return [];
  const hi = runningHigh();
  const prev = closes[closes.length - 2];
  const dayAgo = closes[closes.length - 25];
  const ret24 = close / dayAgo - 1;
  const dipped = close <= hi * (1 - DIP);
  const bounced = close > prev && close > emaFast;
  if (dipped && bounced && ret24 > CRASH && state.cash >= BigInt(MIN_BUY_USDC * 1000000)) {
    entries += 1;
    return [{ side: 'buy', symbol, notional_quote_units: state.cash, max_slippage_bps: SLIPPAGE_BPS }];
  }
  return [];
}

await runBars({
  onHello(state) {
    const first = state.hello.symbols[0];
    if (first !== undefined) {
      symbol = first.symbol;
      priceScale = first.price_scale;
    }
  },
  onBatch,
  onDone(state) {
    console.error(
      `DIPRIDER done: cash=${state.cash} equity=${state.equity} entries=${entries} bars=${state.seq + 1}`,
    );
  },
});
