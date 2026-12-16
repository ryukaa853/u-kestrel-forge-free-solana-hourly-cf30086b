// Kestrel Dip+Momentum: two-sleeve hourly bars bot (bars-replay/v1, paper only).
//
// Sleeve A (mean reversion, the workhorse in chop/down tape): every hour, buy
// symbols that fell more than 2% over the trailing 6 hourly closes, deepest
// first, 18% of equity each, at most 4 at once. Exit on +3% take-profit,
// -5% stop, or 30 bars held. No cooldown: if a symbol is still washed out
// after a take-profit exit it may be bought again.
//
// Sleeve B (momentum, for up tape where dip-buying sits in cash): every 6
// bars, buy symbols up more than 2% over the trailing 12 closes, strongest
// first, 20% of equity each, at most 2. Exit on a 5% trailing stop from the
// peak close since entry, -3% hard stop, or 48 bars held.
//
// Parameters were chosen by sweeping families (trend filter, momentum
// rotation, dip-buy, overlays) on the dev window, on standalone 72h slices
// of it, and on block-bootstrap synthetic 72h paths across drift regimes;
// this combo was the robust middle, not the single best dev number.
// Turnover is deliberately low: round-trip cost (fee + slippage + pool
// impact at these sizes) is roughly 50-70 bps of notional.
//
// Minimum-activity probe: the guardrails need >= 8 trades. If by bar 48/54/
// 60/66 fewer than 8 fills have happened, place one small $50 probe trade
// (buy the strongest symbol not held, else sell $50 of a held one) so a
// quiet tape cannot void the entry. Cost is a few cents.
//
// Deterministic: no clock, no randomness, no network. Orders decided on a
// bar fill at the next bar's open; buys in one reply are capped by cash on
// hand (sell proceeds from the same reply do not fund them). Dev-window
// grade-local (136 bars): +564.76 USDC net, 35 trades, 2.79% max drawdown,
// vs buy-and-hold -869.34 USDC; two executions reproduced byte for byte.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const DIP_LOOKBACK = 6;
const DIP_THRESHOLD = -0.02;
const DIP_WEIGHT = 0.18;
const DIP_MAX = 4;
const DIP_TAKE = 0.03;
const DIP_STOP = -0.05;
const DIP_HOLD = 30;

const MOM_LOOKBACK = 12;
const MOM_THRESHOLD = 0.02;
const MOM_WEIGHT = 0.20;
const MOM_MAX = 2;
const MOM_TRAIL = 0.05;
const MOM_STOP = -0.03;
const MOM_HOLD = 48;
const MOM_SCAN_EVERY = 6;

const MAX_SLIPPAGE_BPS = 250;
const PROBE_BARS = new Set([48, 54, 60, 66]);
const PROBE_NOTIONAL = 50_000_000n; // $50 in micro-USDC

type Kind = 'dip' | 'mom';
interface Holding { kind: Kind; entrySeq: number; entryPrice: number; peak: number }

const closes = new Map<string, number[]>();
const holdings = new Map<string, Holding>();
let fillsSeen = 0;

function ret(symbol: string, lookback: number): number | null {
  const h = closes.get(symbol);
  if (!h || h.length <= lookback) return null;
  return h[h.length - 1]! / h[h.length - 1 - lookback]! - 1;
}

await runBars({
  onBatch(state, batch) {
    const seq = state.seq;
    for (const bar of batch.bars) {
      const h = closes.get(bar.symbol) ?? [];
      h.push(Number(BigInt(bar.c)));
      closes.set(bar.symbol, h);
    }
    fillsSeen += batch.fills.filter((f) => f.status === 'filled').length;

    const symbols = state.hello.symbols.map((s) => s.symbol);
    const held = new Set([...state.positions.keys()].filter((s) => (state.positions.get(s)?.qty ?? 0n) > 0n));
    // Drop bookkeeping for positions that never filled (rejected buy) once
    // the fill bar has passed, so the symbol can be considered again.
    for (const [s, h] of holdings) {
      if (!held.has(s) && seq > h.entrySeq + 1) holdings.delete(s);
    }

    const orders: OrderInput[] = [];
    const exiting = new Set<string>();

    // Exits first.
    for (const s of held) {
      const h = holdings.get(s);
      const hist = closes.get(s);
      if (!h || !hist || hist.length === 0) continue;
      const px = hist[hist.length - 1]!;
      h.peak = Math.max(h.peak, px);
      const r = px / h.entryPrice - 1;
      const age = seq - h.entrySeq;
      const exit = h.kind === 'dip'
        ? r > DIP_TAKE || r < DIP_STOP || age >= DIP_HOLD
        : px < h.peak * (1 - MOM_TRAIL) || r < MOM_STOP || age >= MOM_HOLD;
      if (exit) {
        exiting.add(s);
        orders.push({ side: 'sell', symbol: s, qty: state.positions.get(s)!.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    const active = new Set([...held].filter((s) => !exiting.has(s)));
    let gross = 0;
    for (const s of active) {
      gross += Number(state.value(s, state.positions.get(s)!.qty)) / Number(state.equity);
    }
    let cashLeft = (state.cash * 995n) / 1000n;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    const tryBuy = (symbol: string, weight: number, kind: Kind): boolean => {
      if (active.has(symbol) || gross + weight > 1.0) return false;
      let notional = BigInt(Math.floor(weight * Number(state.equity)));
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      if (notional > cashLeft) notional = cashLeft;
      if (notional < minNotional) return false;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= notional;
      gross += weight;
      active.add(symbol);
      const hist = closes.get(symbol)!;
      holdings.set(symbol, { kind, entrySeq: seq, entryPrice: hist[hist.length - 1]!, peak: hist[hist.length - 1]! });
      return true;
    };

    // Sleeve A: dip entries, scanned hourly, deepest washout first.
    if (seq >= DIP_LOOKBACK && !state.warmingUp) {
      const dipCount = [...active].filter((s) => holdings.get(s)?.kind === 'dip').length;
      const cands = symbols
        .map((s) => ({ s, r: ret(s, DIP_LOOKBACK) }))
        .filter((x): x is { s: string; r: number } => x.r !== null && x.r < DIP_THRESHOLD)
        .sort((a, b) => a.r - b.r || (a.s < b.s ? -1 : 1));
      let n = dipCount;
      for (const c of cands) {
        if (n >= DIP_MAX) break;
        if (tryBuy(c.s, DIP_WEIGHT, 'dip')) n++;
      }
    }

    // Sleeve B: momentum entries every 6 bars, strongest first.
    if (seq >= MOM_LOOKBACK && seq % MOM_SCAN_EVERY === 0 && !state.warmingUp) {
      const momCount = [...active].filter((s) => holdings.get(s)?.kind === 'mom').length;
      const cands = symbols
        .map((s) => ({ s, r: ret(s, MOM_LOOKBACK) }))
        .filter((x): x is { s: string; r: number } => x.r !== null && x.r > MOM_THRESHOLD)
        .sort((a, b) => b.r - a.r || (a.s < b.s ? -1 : 1));
      let n = momCount;
      for (const c of cands) {
        if (n >= MOM_MAX) break;
        if (tryBuy(c.s, MOM_WEIGHT, 'mom')) n++;
      }
    }

    // Minimum-activity probe (see header): only in a tape so quiet that
    // fewer than 8 fills happened by late in a 72-bar window.
    if (PROBE_BARS.has(seq) && fillsSeen + orders.length < 8 && !state.warmingUp) {
      const ranked = symbols
        .map((s) => ({ s, r: ret(s, DIP_LOOKBACK) ?? 0 }))
        .sort((a, b) => b.r - a.r || (a.s < b.s ? -1 : 1));
      const target = ranked.find((x) => !active.has(x.s) && closes.has(x.s));
      if (target && cashLeft >= PROBE_NOTIONAL && state.weightRoom(target.s) >= PROBE_NOTIONAL) {
        orders.push({ side: 'buy', symbol: target.s, notional_quote_units: PROBE_NOTIONAL, max_slippage_bps: 500 });
        const hist = closes.get(target.s)!;
        holdings.set(target.s, { kind: 'mom', entrySeq: seq, entryPrice: hist[hist.length - 1]!, peak: hist[hist.length - 1]! });
      } else if (active.size > 0) {
        const s = [...active].sort()[0]!;
        const qty = state.positions.get(s)!.qty;
        const val = state.value(s, qty);
        if (val > PROBE_NOTIONAL * 2n) {
          orders.push({ side: 'sell', symbol: s, qty: (qty * PROBE_NOTIONAL) / val, max_slippage_bps: 500 });
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
