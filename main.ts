// Solana 1H paper bot v2 (revised after backtesting v1's plain momentum rotation):
//   - Start equal-weight across the universe (buy-and-hold parity if the window trends up).
//   - Every 12 bars, gate exposure on the equal-weight index trend (EMA12 vs EMA48):
//       up   -> 80% equal core + 20% tilt split over the top-4 by 12-bar momentum;
//       down -> cut to a 7.5% equal-weight core and hold the rest in cash.
//   - A deadband (~1.2% of equity) skips dust rebalances so fees/impact do not eat the edge;
//     sells go first and the matching buys are sent on the next bar, when proceeds are cash.
// Backtest (dev window + mirrored up-trend + rolling 72h windows) favoured this gated core over
// ungated rotation, which churned and lost in both regimes. Deterministic: no clock, no
// randomness, no network. Orders decided on bar k fill at bar k+1's open (latency 1).
import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 12;
const MOM_LOOKBACK = 12;
const TOP_N = 4;
const CORE_UP = 0.8; // equal-core share when trend is up; rest tilts to top-N momentum (mild: strong concentration churned and lost in backtests)
const EXPOSURE_DOWN = 0.075; // total exposure when trend is down (small core keeps V-recovery participation)
const DEADBAND_FRAC = 0.012;
const MAX_SLIPPAGE_BPS = 600;

const closes = new Map<string, number[]>();
const firstClose = new Map<string, number>();
const indexSeries: number[] = [];
let started = false;
let pendingTarget: Map<string, number> | null = null;

function price(state: BarsState, symbol: string): number | null {
  const c = state.close(symbol);
  const meta = state.symbols.get(symbol);
  if (c === null || !meta) return null;
  return Number(c) / 10 ** meta.price_scale;
}

function ema(series: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = series[0] ?? 1;
  for (const x of series) e = x * k + e * (1 - k);
  return e;
}

/** Orders moving current holdings toward target weights (fractions of equity). */
function ordersToward(state: BarsState, target: Map<string, number>, buysOnly: boolean): OrderInput[] {
  const equity = Number(state.equity);
  const deadband = Math.max(120_000_000, equity * DEADBAND_FRAC); // quote units (6dp)
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  for (const { symbol } of state.hello.symbols) {
    if (state.close(symbol) === null) continue;
    const pos = state.positions.get(symbol);
    const value = pos ? Number(state.value(symbol, pos.qty)) : 0;
    const want = (target.get(symbol) ?? 0) * equity;
    const delta = want - value;
    if (!buysOnly && delta < -deadband && pos && value > 0) {
      const frac = Math.min(1, -delta / value);
      const qty = frac >= 0.999 ? pos.qty : BigInt(Math.floor(Number(pos.qty) * frac));
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    } else if (buysOnly && delta > deadband) {
      let notional = BigInt(Math.floor(delta));
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      const cashCap = (cashLeft * 99n) / 100n;
      if (notional > cashCap) notional = cashCap;
      if (notional >= BigInt(state.hello.fees.min_notional_quote_units)) {
        orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= notional;
      }
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

function targetWeights(state: BarsState): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const target = new Map<string, number>();
  const up = ema(indexSeries, 12) > ema(indexSeries, 48);
  if (!up) {
    for (const s of symbols) target.set(s, EXPOSURE_DOWN / symbols.length);
    return target;
  }
  const ranked = symbols
    .map((symbol) => {
      const arr = closes.get(symbol) ?? [];
      const now = arr[arr.length - 1] ?? 0;
      const then = arr[Math.max(0, arr.length - 1 - MOM_LOOKBACK)] ?? now;
      return { symbol, mom: then > 0 ? now / then - 1 : -Infinity };
    })
    .sort((a, b) => b.mom - a.mom || (a.symbol < b.symbol ? -1 : 1));
  const top = new Set(ranked.slice(0, TOP_N).map((x) => x.symbol));
  for (const s of symbols) {
    target.set(s, CORE_UP / symbols.length + (top.has(s) ? (1 - CORE_UP) / TOP_N : 0));
  }
  return target;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const p = price(state, symbol);
      const arr = closes.get(symbol) ?? [];
      if (p !== null && !firstClose.has(symbol)) firstClose.set(symbol, p);
      arr.push(p ?? arr[arr.length - 1] ?? 0);
      closes.set(symbol, arr);
    }
    let idx = 0;
    let counted = 0;
    for (const { symbol } of state.hello.symbols) {
      const arr = closes.get(symbol)!;
      const first = firstClose.get(symbol);
      if (first && arr[arr.length - 1] > 0) {
        idx += arr[arr.length - 1] / first;
        counted++;
      }
    }
    indexSeries.push(counted > 0 ? idx / counted : 1);

    if (state.warmingUp) return [];
    const rel = batch.seq - state.warmupBars;
    if (!started) {
      started = true;
      const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (symbols.length === 0) return [];
      const even = state.cash / BigInt(symbols.length);
      const byWeight = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
      const slice = even < byWeight ? even : byWeight;
      if (slice < BigInt(state.hello.fees.min_notional_quote_units)) return [];
      return symbols.map((symbol) => ({
        side: 'buy' as const,
        symbol,
        notional_quote_units: slice,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
    }
    if (pendingTarget) {
      const target = pendingTarget;
      pendingTarget = null;
      return ordersToward(state, target, true);
    }
    if (rel < REBALANCE_EVERY || rel % REBALANCE_EVERY !== 0) return [];
    const target = targetWeights(state);
    const sells = ordersToward(state, target, false);
    if (sells.length > 0) {
      pendingTarget = target;
      return sells;
    }
    return ordersToward(state, target, true);
  },
});
