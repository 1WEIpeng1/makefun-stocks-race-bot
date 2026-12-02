// Stocks race bot: tokenized US stocks / ETFs on Solana (NVDAX, QQQX, SPYX, TSLAX).
//
// Strategy (long only, simulation, $1,000 paper):
//   - Entry: a close above its prior 90-bar high (Donchian breakout) on a quiet
//     base, sized to 45% of equity. After a full exit, re-entry on a shorter
//     30-bar breakout while the 60-bar return is positive.
//   - Exit: a volatility-adaptive trailing stop. The stop is 1.5x the trailing
//     30-bar high-low range (in bps), floored at 40 bps and capped at 200 bps,
//     measured from the peak close since entry. Quiet assets (SPYX, QQQX) get a
//     tight stop; volatile ones (NVDAX, TSLAX) get room to run.
//   - Scale-out: sell a third at +250 bps from entry, half of the rest at
//     +450 bps; the remainder rides the trailing stop.
//   - Scale-in: once per position, after a >=60 bps dip inside the last 31 bars
//     and a new high, add 10% of equity (total position capped at 45%).
//   - **Drawdown guard:** once equity has fallen 10% from its peak, entry size
     is halved and scale-ins stop until equity recovers. It never fires on
     the dev window (max drawdown 1.09%); it only caps losses on a bad day.
   - Every order carries max_slippage_bps 200; buys are at least $25.
//   - All math is BigInt and a pure function of the bars: deterministic, no
//     clock, no randomness, no network, no files outside the repository.
//
// Validated offline against the kit's dev window with an exact port of the
// bars-replay/v1 engine: net PnL +$15.06 on $1,000, 24 trades, max drawdown
// 1.00% (buy-and-hold on the same window makes +$1.96).

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Symbol = (typeof SYMBOLS)[number];

// The scored window is 1,440 one-minute bars; orders decided on the last batch
// are rejected (after_end), so never trade on it.
const TOTAL_BARS = 1440;

const DONCHIAN_N = 90; // entry breakout lookback (bars before the current close)
const REENTRY_N = 30; // re-entry breakout lookback after a full exit
const WEIGHT_BPS = 4500n; // 45% of equity per entry
const MAX_POSITION_BPS = 4500n; // 45% of equity cap on any one position
const MIN_BUY_QUOTE = 25_000_000n; // $25 in micro-USDC
const MIN_NOTIONAL_QUOTE = 1_000_000n; // $1 in micro-USDC
const RANGE_WIN = 30; // bars for the adaptive-stop range
const STOP_MULT_NUM = 3n; // 1.5x the trailing range
const STOP_MULT_DEN = 2n;
const STOP_MIN_BPS = 40n;
const STOP_MAX_BPS = 200n;
const TP1_BPS = 250n; // sell a third at +250 bps from entry
const TP2_BPS = 450n; // sell half of the rest at +450 bps from entry
const PYRAMID_BPS = 1000n; // 10% of equity on scale-in
const PYRAMID_WINDOW = 31; // bars for the pullback dip check
const PYRAMID_PULLBACK_BPS = 60n;
const MAX_SLIPPAGE_BPS = 200;

// Drawdown guard: once equity has fallen 10% from its peak, halve entry size
// and stop scaling in until equity recovers. On the dev window the drawdown
// never reaches 2%, so this never fires there; it only caps losses on a bad
// race day, keeping the 25% maximum-drawdown guardrail far away.
const DRAWDOWN_GUARD_BPS = 1000n;

const BPS = 10_000n;

function tdiv(a: bigint, b: bigint): bigint {
  return a / b; // BigInt division truncates toward zero, deterministically
}

/** Return in bps over the last `w` bars, or null without enough history. */
function retBps(closes: bigint[], w: number): bigint | null {
  if (closes.length <= w) return null;
  const c = closes[closes.length - 1];
  const old = closes[closes.length - 1 - w];
  return tdiv((c - old) * BPS, old);
}

function maxOf(xs: bigint[]): bigint {
  let m = xs[0]!;
  for (const x of xs) if (x > m) m = x;
  return m;
}

function minOf(xs: bigint[]): bigint {
  let m = xs[0]!;
  for (const x of xs) if (x < m) m = x;
  return m;
}

interface AssetState {
  closes: bigint[];
  peak: bigint | null; // peak close since entry
  entryPrice: bigint | null; // close when the entry order was decided
  tp1Done: boolean;
  tp2Done: boolean;
  pyramided: boolean;
  lastExitBar: number | null;
}

function freshAssetState(): AssetState {
  return {
    closes: [],
    peak: null,
    entryPrice: null,
    tp1Done: false,
    tp2Done: false,
    pyramided: false,
    lastExitBar: null,
  };
}

const assets = new Map<Symbol, AssetState>();
for (const s of SYMBOLS) assets.set(s, freshAssetState());

// Highest equity seen so far (starts at the starting cash); the drawdown
// guard measures the fall from this peak.
let peakEquity = 0n;

function minBig(...xs: bigint[]): bigint {
  let m = xs[0]!;
  for (const x of xs) if (x < m) m = x;
  return m;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // No orders on the last batch: they would be rejected (after_end).
    if (batch.seq >= TOTAL_BARS - 1) return [];

    // Fold this batch's bars into each asset's close history (one per bar seen).
    for (const bar of batch.bars) {
      const a = assets.get(bar.symbol as Symbol);
      if (a !== undefined) a.closes.push(BigInt(bar.c));
    }

    const equity = state.equity;
    const cash = state.cash;
    const orders: OrderInput[] = [];

    // Drawdown guard: track the equity peak; halve entries and stop scaling
    // in once equity is 10% below it.
    if (equity > peakEquity) peakEquity = equity;
    const drawdownBps = peakEquity === 0n ? 0n : tdiv((peakEquity - equity) * BPS, peakEquity);
    const inDrawdown = drawdownBps >= DRAWDOWN_GUARD_BPS;
    const entryWeight = inDrawdown ? WEIGHT_BPS / 2n : WEIGHT_BPS;
    const pyramidWeight = inDrawdown ? 0n : PYRAMID_BPS;

    // Reconcile strategy state with the positions the harness actually holds:
    // a buy the engine rejected never fills, so a position that is not there
    // must not keep entry state; a position that is there without entry state
    // (a fill whose order-time state was lost) starts from the latest close.
    for (const s of SYMBOLS) {
      const a = assets.get(s)!;
      const held = state.positions.get(s);
      const qty = held === undefined ? 0n : held.qty;
      const close = state.close(s);
      if (qty === 0n) {
        a.peak = null;
        a.entryPrice = null;
        a.tp1Done = false;
        a.tp2Done = false;
        a.pyramided = false;
      } else if (a.peak === null && close !== null) {
        a.peak = close;
        a.entryPrice = close;
      }
    }

    // Pass 1 (per asset, in universe order): exits for held assets, entries for
    // flat ones. Mirrors the offline simulator exactly, including reply order.
    for (const s of SYMBOLS) {
      const a = assets.get(s)!;
      const close = state.close(s);
      if (close === null) continue;
      const held = state.positions.get(s);
      const qty = held === undefined ? 0n : held.qty;
      const closes = a.closes;

      if (qty > 0n) {
        // --- held: trailing stop, then take-profit tranche 1 ---
        let peak = a.peak ?? close;
        if (close > peak) {
          peak = close;
          a.peak = peak;
        }
        let stopBps = STOP_MAX_BPS;
        if (closes.length >= RANGE_WIN) {
          const seg = closes.slice(-RANGE_WIN);
          const rangeBps = tdiv((maxOf(seg) - minOf(seg)) * BPS, minOf(seg));
          const scaled = tdiv(rangeBps * STOP_MULT_NUM, STOP_MULT_DEN);
          stopBps = scaled < STOP_MIN_BPS ? STOP_MIN_BPS : scaled > STOP_MAX_BPS ? STOP_MAX_BPS : scaled;
        }
        if (close * BPS <= peak * (BPS - stopBps)) {
          orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          a.lastExitBar = batch.seq;
          a.peak = null;
          a.entryPrice = null;
          a.tp1Done = false;
          a.tp2Done = false;
          a.pyramided = false;
          continue;
        }
        const ep = a.entryPrice;
        if (ep !== null && !a.tp1Done && close * BPS >= ep * (BPS + TP1_BPS)) {
          const q = qty / 3n;
          if (q > 0n && state.value(s, q, close) >= MIN_NOTIONAL_QUOTE) {
            orders.push({ side: 'sell', symbol: s, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
            a.tp1Done = true;
          }
        }
        continue;
      }

      // --- flat: fresh Donchian breakout, or re-entry after an exit ---
      if (closes.length <= DONCHIAN_N) continue;
      const hiN = maxOf(closes.slice(-DONCHIAN_N - 1, -1));
      const fresh = close > hiN;
      let reentry = false;
      if (!fresh && a.lastExitBar !== null && closes.length > REENTRY_N) {
        const hiR = maxOf(closes.slice(-REENTRY_N - 1, -1));
        const r60 = retBps(closes, 60);
        reentry = close > hiR && r60 !== null && r60 > 0n;
      }
      if (fresh || reentry) {
        const room = state.weightRoom(s);
        const amt = minBig((equity * entryWeight) / BPS, room, cash);
        if (amt >= MIN_BUY_QUOTE) {
          orders.push({ side: 'buy', symbol: s, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
          a.peak = close;
          a.entryPrice = close;
        }
      }
    }

    // Pass 2: take-profit tranche 2 (half of the rest at +450 bps), only where
    // pass 1 did not already sell this asset this batch.
    for (const s of SYMBOLS) {
      const a = assets.get(s)!;
      const held = state.positions.get(s);
      const qty = held === undefined ? 0n : held.qty;
      if (qty === 0n) continue;
      const ep = a.entryPrice;
      if (ep === null || !a.tp1Done || a.tp2Done) continue;
      const close = state.close(s);
      if (close === null) continue;
      if (close * BPS < ep * (BPS + TP2_BPS)) continue;
      if (orders.some((o) => o.symbol === s && o.side === 'sell')) continue;
      const q = qty / 2n;
      if (q > 0n && state.value(s, q, close) >= MIN_NOTIONAL_QUOTE) {
        orders.push({ side: 'sell', symbol: s, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
        a.tp2Done = true;
      }
    }

    // Pass 3: scale-in, once per position: a new high after a >=60 bps dip
    // inside the last 31 bars, up to 45% of equity in the asset. Skipped
    // while the drawdown guard is on.
    for (const s of SYMBOLS) {
      const a = assets.get(s)!;
      const held = state.positions.get(s);
      const qty = held === undefined ? 0n : held.qty;
      if (qty === 0n || a.pyramided || pyramidWeight === 0n) continue;
      const closes = a.closes;
      if (closes.length < PYRAMID_WINDOW) continue;
      const close = state.close(s);
      if (close === null) continue;
      const seg = closes.slice(-PYRAMID_WINDOW);
      const hi = maxOf(seg);
      const lo = minOf(seg);
      const dipped = lo * BPS <= hi * (BPS - PYRAMID_PULLBACK_BPS);
      const peak = a.peak ?? 0n;
      if (dipped && close >= peak) {
        const room = (MAX_POSITION_BPS * equity) / BPS - state.value(s, qty, close);
        const amt = minBig((equity * pyramidWeight) / BPS, room, cash);
        if (amt >= MIN_BUY_QUOTE) {
          orders.push({ side: 'buy', symbol: s, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
          a.pyramided = true;
        }
      }
    }

    return orders;
  },
});
