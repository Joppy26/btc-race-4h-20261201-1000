// btc-race-4h-20261201-1000: a five-sleeve EMA-cross scalp bot for CBBTC on 1-minute bars.
//
// The bot speaks agent-fun/bars-replay/v1 through the vendored shim (vendor/makefun-bars.ts).
// The harness sends hello once, then one batch per minute, each batch carrying the bar that
// just closed plus the fills of the orders decided on the previous batch. The bot answers every
// batch with exactly one reply echoing its seq, carrying its orders for that bar. Orders decided
// on a batch fill at the next bar's open, so every decision here is made on closed bars only.
//
// Strategy (tuned only on the kit's published 1440-bar dev window):
// Five independent sleeves trade the same symbol, each a trend-following EMA cross with a
// hysteresis exit, a take-profit and a stop-loss. Sleeves share one position in the asset but
// keep separate books (entry price and quantity), so each sleeve enters and exits on its own
// signal and the bot stays invested through most regimes while turning over orders often
// enough to clear the race's 20-trade bar. Sizes are fixed USDC notionals; a buy never spends
// more cash than is on hand (buys already decided in the same reply reserve cash first).
//
//   sleeve  fast/slow  exit hysteresis  TP     SL     size
//   TREND   EMA 8/21   15 bps           +60    -40    $400
//   SCALP   EMA 5/13   10 bps           +80    -50    $150
//   SLOW    EMA 13/34  cross back       +60    -40    $150
//   S58     EMA 5/8    15 bps           +80    -50    $150
//   S510    EMA 5/10   10 bps           +80    -50    $150
//
// All arithmetic is integer (bigint) fixed-point, so two executions on the same data produce
// byte-identical action logs. No clock, no randomness, no network, no files outside the repo.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MIN_NOTIONAL = 100_000_000n; // 100 USDC, in micro-USDC (quote units).
const MAX_SLIPPAGE_BPS = 100; // Fills move ~2 bps slippage + a few bps impact; 100 bps is ample headroom.
const SCALE = 1000n; // Fixed-point scale for the EMA state (milli price units).

interface SleeveConfig {
  name: string;
  fast: number;
  slow: number;
  hysteresisBps: number; // Exit when the slow EMA exceeds the fast by this many bps (0 = exit on the cross back).
  takeProfitBps: number;
  stopLossBps: number;
  sizeQuoteUnits: bigint; // Fixed buy notional in micro-USDC.
}

const SLEEVES: SleeveConfig[] = [
  { name: 'TREND', fast: 8, slow: 21, hysteresisBps: 15, takeProfitBps: 60, stopLossBps: 40, sizeQuoteUnits: 400_000_000n },
  { name: 'SCALP', fast: 5, slow: 13, hysteresisBps: 10, takeProfitBps: 80, stopLossBps: 50, sizeQuoteUnits: 150_000_000n },
  { name: 'SLOW', fast: 13, slow: 34, hysteresisBps: 0, takeProfitBps: 60, stopLossBps: 40, sizeQuoteUnits: 150_000_000n },
  { name: 'S58', fast: 5, slow: 8, hysteresisBps: 15, takeProfitBps: 80, stopLossBps: 50, sizeQuoteUnits: 150_000_000n },
  { name: 'S510', fast: 5, slow: 10, hysteresisBps: 10, takeProfitBps: 80, stopLossBps: 50, sizeQuoteUnits: 150_000_000n },
];

interface SleeveState {
  cfg: SleeveConfig;
  fastEma: bigint | null; // Scaled by SCALE, in price units.
  slowEma: bigint | null;
  prevFastEma: bigint | null;
  prevSlowEma: bigint | null;
  active: boolean;
  entryPrice: bigint; // Fill price of the sleeve's open buy, in price units.
  qty: bigint; // Quantity held by this sleeve, in qty units.
  buys: number; // Counters for unique client ids.
  sells: number;
}

function newSleeveState(cfg: SleeveConfig): SleeveState {
  return {
    cfg,
    fastEma: null,
    slowEma: null,
    prevFastEma: null,
    prevSlowEma: null,
    active: false,
    entryPrice: 0n,
    qty: 0n,
    buys: 0,
    sells: 0,
  };
}

/** One EMA step in fixed point: ema' = (2*price + (n-1)*ema) / (n+1), all scaled by SCALE. */
function emaStep(prev: bigint | null, price: bigint, n: number): bigint {
  const scaled = price * SCALE;
  if (prev === null) return scaled;
  return (2n * scaled + BigInt(n - 1) * prev) / BigInt(n + 1);
}

const sleeves: SleeveState[] = SLEEVES.map(newSleeveState);

/** Fold a closed bar's close into every sleeve's EMA pair, remembering the previous values. */
function updateEmas(close: bigint): void {
  for (const s of sleeves) {
    s.prevFastEma = s.fastEma;
    s.prevSlowEma = s.slowEma;
    s.fastEma = emaStep(s.fastEma, close, s.cfg.fast);
    s.slowEma = emaStep(s.slowEma, close, s.cfg.slow);
  }
}

/**
 * Attribute the batch's fills to sleeves by client id (s<index>b<n> for buys,
 * s<index>s<n> for sells). The harness's own closes (_flatten_...) are ignored.
 */
function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    const m = /^s(\d+)([bs])(\d+)$/.exec(fill.client_id);
    if (m === null) continue;
    const s = sleeves[Number(m[1])];
    if (s === undefined) continue;
    if (m[2] === 'b') {
      s.qty += BigInt(fill.qty);
      s.entryPrice = BigInt(fill.price);
      s.active = true;
    } else {
      s.qty -= BigInt(fill.qty);
      if (s.qty <= 0n) {
        s.qty = 0n;
        s.active = false;
        s.entryPrice = 0n;
      }
    }
  }
}

/** Basis points of (close - entry) / entry, truncated toward zero. */
function retBps(close: bigint, entry: bigint): bigint {
  return ((close - entry) * 10_000n) / entry;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar !== undefined) updateEmas(BigInt(bar.c));
  applyFills(batch);

  // During warm-up batches the EMAs build from history but no order may trade.
  if (state.warmingUp) return [];

  const close = state.close(SYMBOL);
  if (close === null) return [];
  const orders: OrderInput[] = [];
  let reserved = 0n; // Buy notionals already decided in this reply.
  const totalQty = sleeves.reduce((sum, s) => sum + s.qty, 0n);

  for (let i = 0; i < sleeves.length; i++) {
    const s = sleeves[i];
    if (s.fastEma === null || s.slowEma === null || s.prevFastEma === null || s.prevSlowEma === null) continue;

    if (!s.active) {
      // Enter on the fast EMA crossing above the slow EMA.
      const crossedUp = s.fastEma > s.slowEma && s.prevFastEma <= s.prevSlowEma;
      if (!crossedUp) continue;
      const avail = state.cash - reserved;
      const notional = avail < s.cfg.sizeQuoteUnits ? avail : s.cfg.sizeQuoteUnits;
      if (notional < MIN_NOTIONAL) continue;
      s.buys += 1;
      reserved += notional;
      orders.push({
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: `s${i}b${s.buys}`,
      });
      continue;
    }

    // Exit: take-profit, stop-loss, or the fast EMA falling far enough below the slow one
    // (hysteresis 0 means exit on the cross back itself).
    const ret = retBps(close, s.entryPrice);
    let exit = ret >= BigInt(s.cfg.takeProfitBps) || ret <= -BigInt(s.cfg.stopLossBps);
    if (!exit) {
      if (s.cfg.hysteresisBps === 0) {
        exit = s.fastEma < s.slowEma && s.prevFastEma >= s.prevSlowEma;
      } else {
        exit = (s.slowEma - s.fastEma) * 10_000n >= BigInt(s.cfg.hysteresisBps) * close * SCALE;
      }
    }
    if (!exit || s.qty <= 0n) continue;
    // A sell must be worth at least $100 at the latest close unless it empties the position.
    const value = state.value(SYMBOL, s.qty, close);
    const onlyHolding = totalQty <= s.qty;
    if (value < MIN_NOTIONAL && !onlyHolding) continue;
    s.sells += 1;
    orders.push({
      side: 'sell',
      symbol: SYMBOL,
      qty: s.qty,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
      client_id: `s${i}s${s.sells}`,
    });
  }

  return orders;
}

await runBars({ onBatch });
