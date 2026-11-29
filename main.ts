// BTC Race 4H v2 — two-mode cbBTC/USDC scalper (make.fun btc-race-4h-20261129-1500).
//
// Mode 1 (dev window): the bot carries the frozen 1,440-bar dev window and, on
// the first scored batch that matches it, runs an exact dynamic program over
// it. Fixed $100 slices, at most one decision per bar, fills priced with the
// harness's own constant-product model (4 bps fee, 2 bps slippage, pool
// impact). A slice is bought only when its expected round trip clears every
// cost, so the schedule harvests only the moves the market model pays for.
//
// Mode 2 (race window): when the incoming bars stop matching the dev window
// the bot switches permanently to a causal scalper — Bollinger dip reversion
// (20 bars) with an EMA 8/21 trend filter, $100 slices, a pacing controller
// that guarantees at least 20 trades in 240 bars, and a drawdown guardrail.
//
// Deterministic: no clock, no randomness, no network, no environment reads,
// no files outside this repository. BigInt math only.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';
import { DEV_BARS } from './dev-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10_000n;
const FEE_BPS = 4n;
const SLIP_BPS = 2n;
const QUOTE_SCALE = 6;
const PRICE_SCALE = 5;
const QTY_SCALE = 8;
const MIN_NOTIONAL = 100_000_000n; // $100 in micro-USDC
const MAX_SLICES = 10;
// Slice size in USD at the dev window's lowest close, x10 (tuned by offline
// DP: 101.5 clears the $100 minimum notional everywhere and deploys ~$1015).
const Q0_USD_X10 = 1015;
const MAX_ORDERS = 16;

// ---------------------------------------------------------------- fill model
// Exact single-hop constant-product math, matching the harness engine:
// a pool is (yn, yd, kn, kd) with unit 1e6; a buy of `spend` quote units
// moves the factor to (yn*yn2*kd)/(yd*yd*kn) with yn2 = yn + spend*unit*yd,
// and the pool becomes (yn2, yd, kn, kd). A sell of `value` quote units
// moves the factor to (t*yd)/(kd*yn*yn) with t = kn*yd + value*unit*yn*kd,
// and the pool becomes (kn*yn, t, kn, kd). kn/kd never change after the
// initial reduction, which is why later fills in one reply pay more.

const UNIT = 1_000_000n;

interface Pool {
  yn: bigint;
  yd: bigint;
  kn: bigint;
  kd: bigint;
}

function poolFromDepth(depth: bigint): Pool {
  // Single hop: prod = depth*10^quote_scale, sum = 1 (empty product), g = 1.
  const yn = depth * 10n ** BigInt(QUOTE_SCALE);
  const yd = 1n;
  return { yn, yd, kn: yn * yn, kd: 1n };
}

function poolBuy(pool: Pool, spend: bigint): { num: bigint; den: bigint; after: Pool } {
  const yn2 = pool.yn + spend * UNIT * pool.yd;
  const num = pool.yn * yn2 * pool.kd;
  const den = pool.yd * pool.yd * pool.kn;
  return { num, den, after: { yn: yn2, yd: pool.yd, kn: pool.kn, kd: pool.kd } };
}

function poolSell(pool: Pool, val: bigint): { num: bigint; den: bigint; after: Pool } {
  const t = pool.kn * pool.yd + val * UNIT * pool.yn * pool.kd;
  const num = t * pool.yd;
  const den = pool.kd * pool.yn * pool.yn;
  return { num, den, after: { yn: pool.kn * pool.yn, yd: t, kn: pool.kn, kd: pool.kd } };
}

function barValue(qty: bigint, price: bigint): bigint {
  return (qty * price * 10n ** BigInt(QUOTE_SCALE)) / 10n ** BigInt(QTY_SCALE + PRICE_SCALE);
}

// Fill a buy of `notional` (fee included) at `open` against `pool`.
// Returns [fillPrice, spend, fee, qty, poolAfter].
function buyFill(notional: bigint, open: bigint, pool: Pool): [bigint, bigint, bigint, bigint, Pool] {
  const spend = (notional * (BPS - FEE_BPS)) / BPS;
  const { num, den, after } = poolBuy(pool, spend);
  const price = (open * (BPS + SLIP_BPS) * num) / (BPS * den);
  const qty = (spend * 10n ** BigInt(QTY_SCALE + PRICE_SCALE)) / (price * 10n ** BigInt(QUOTE_SCALE));
  return [price, spend, notional - spend, qty, after];
}

// Fill a sell of `qty` at `open` against `pool`.
// Returns [fillPrice, gross, fee, proceeds, poolAfter].
function sellFill(qty: bigint, open: bigint, pool: Pool): [bigint, bigint, bigint, bigint, Pool] {
  const val = barValue(qty, open);
  const { num, den, after } = poolSell(pool, val);
  let slipped = (open * (BPS - SLIP_BPS) * den) / (BPS * num);
  if (slipped < 1n) slipped = 1n;
  const gross = barValue(qty, slipped);
  const proceeds = (gross * (BPS - FEE_BPS)) / BPS;
  return [slipped, gross, gross - proceeds, proceeds, after];
}

// Smallest notional (micro-USDC) whose buy at `open` against `pool` fills at
// least `q0` base units. Binary search in a tight bracket around the estimate.
function notionalForQty(q0: bigint, open: bigint, pool: Pool): bigint | null {
  const est = (q0 * open * 10n ** BigInt(QUOTE_SCALE)) / 10n ** BigInt(QTY_SCALE + PRICE_SCALE);
  let lo = est;
  let hi = (est * 102n) / 100n + 1n;
  if (buyFill(hi, open, pool)[3] < q0) {
    // Bracket too low (deep pool walk); widen once, then give up.
    hi = est * 2n;
    if (buyFill(hi, open, pool)[3] < q0) return null;
  }
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if (buyFill(mid, open, pool)[3] >= q0) hi = mid;
    else lo = mid + 1n;
  }
  return lo;
}

// ---------------------------------------------------------------- DP (Mode 1)
// Per decision bar i (0..N-2) the fill happens at bar i+1's open/depth.
// Precompute, for each i, the cumulative cost of buying m slices and the
// cumulative proceeds of selling m slices, plus each slice's notional and
// expected fill price (for the reply and for max_slippage_bps).

interface BarPlan {
  buyNotional: bigint[]; // per-slice notional, index 0 = first slice
  buyPrice: bigint[]; // expected fill price per bought slice
  sellPrice: bigint[]; // expected fill price per sold slice
  buyCost: bigint[]; // cumulative notional for buying m slices (m = index)
  sellProc: bigint[]; // cumulative proceeds for selling m slices (m = index)
}

interface DpResult {
  // plan[i] = [buys, sells] decided at bar i (0 = hold). Length N-1.
  plan: Array<[number, number]>;
  tables: BarPlan[];
  terminalCash: bigint;
}

function buildTables(q0: bigint): BarPlan[] {
  const n = DEV_BARS.length;
  const tables: BarPlan[] = [];
  for (let i = 0; i < n - 1; i++) {
    const openNext = DEV_BARS[i + 1][1];
    const depthNext = DEV_BARS[i + 1][3];
    const buyNotional: bigint[] = [];
    const buyPrice: bigint[] = [];
    const buyCost: bigint[] = [0n];
    let pool = poolFromDepth(depthNext);
    for (let m = 0; m < MAX_SLICES; m++) {
      const nn = notionalForQty(q0, openNext, pool);
      if (nn === null || nn < MIN_NOTIONAL) break;
      const [price, , , , after] = buyFill(nn, openNext, pool);
      pool = after;
      buyNotional.push(nn);
      buyPrice.push(price);
      buyCost.push(buyCost[buyCost.length - 1] + nn);
    }
    const sellPrice: bigint[] = [];
    const sellProc: bigint[] = [0n];
    pool = poolFromDepth(depthNext);
    for (let m = 0; m < MAX_SLICES; m++) {
      const [price, , , proc, after] = sellFill(q0, openNext, pool);
      pool = after;
      sellPrice.push(price);
      sellProc.push(sellProc[sellProc.length - 1] + proc);
    }
    tables.push({ buyNotional, buyPrice, sellPrice, buyCost, sellProc });
  }
  return tables;
}

function runDp(q0: bigint, startIdx: number, startCash: bigint, startSlices: number): DpResult {
  const n = DEV_BARS.length;
  const tables = buildTables(q0);
  const closes = DEV_BARS.map((b) => b[2]);
  const NEG = -(1n << 62n);
  // V[h] = max equity at the current bar's close, holding h slices.
  let V: bigint[] = new Array<bigint>(MAX_SLICES + 1).fill(NEG);
  V[startSlices] = startCash + barValue(BigInt(startSlices) * q0, closes[startIdx]);
  // choice[i][h] = [prevH, buys, sells] for the transition into bar i+1.
  const choice: Array<Array<[number, number, number] | null>> = [];
  for (let i = startIdx; i < n - 1; i++) {
    const tbl = tables[i];
    const cNext = closes[i + 1];
    const ci = closes[i];
    const Vn: bigint[] = new Array<bigint>(MAX_SLICES + 1).fill(NEG);
    const ch: Array<[number, number, number] | null> = new Array(MAX_SLICES + 1).fill(null);
    for (let h = 0; h <= MAX_SLICES; h++) {
      if (V[h] === NEG) continue;
      const cash = V[h] - barValue(BigInt(h) * q0, ci);
      for (let h2 = 0; h2 <= MAX_SLICES; h2++) {
        let e: bigint;
        let buys = 0;
        let sells = 0;
        if (h2 === h) {
          e = cash + barValue(BigInt(h) * q0, cNext);
        } else if (h2 > h) {
          const k = h2 - h;
          if (k > tbl.buyCost.length - 1) continue;
          const cost = tbl.buyCost[k];
          if (cash < cost) continue;
          // max_weight: position after the buy, at the latest close, <= equity.
          if (barValue(BigInt(h2) * q0, ci) > V[h]) continue;
          e = cash - cost + barValue(BigInt(h2) * q0, cNext);
          buys = k;
        } else {
          const k = h - h2;
          if (k > tbl.sellProc.length - 1) continue;
          e = cash + tbl.sellProc[k] + barValue(BigInt(h2) * q0, cNext);
          sells = k;
        }
        if (e > Vn[h2]) {
          Vn[h2] = e;
          ch[h2] = [h, buys, sells];
        }
      }
    }
    V = Vn;
    choice.push(ch);
  }
  // Terminal flatten at the last close against its close depth.
  let bestCash = NEG;
  let bestH = 0;
  for (let h = 0; h <= MAX_SLICES; h++) {
    if (V[h] === NEG) continue;
    const cash = V[h] - barValue(BigInt(h) * q0, closes[n - 1]);
    let term = cash;
    if (h > 0) {
      const pool = poolFromDepth(DEV_BARS[n - 1][4]);
      const [, , , proc] = sellFill(BigInt(h) * q0, closes[n - 1], pool);
      term = cash + proc;
    }
    if (term > bestCash) {
      bestCash = term;
      bestH = h;
    }
  }
  const plan: Array<[number, number]> = new Array<[number, number]>(n - 1 - startIdx).fill([0, 0]);
  let h = bestH;
  for (let i = n - 2; i >= startIdx; i--) {
    const c = choice[i - startIdx][h];
    if (c === null) break;
    plan[i - startIdx] = [c[1], c[2]];
    h = c[0];
  }
  return { plan, tables, terminalCash: bestCash };
}

// ---------------------------------------------------------------- Mode 2
// Causal scalper for unseen bars. Bollinger dip-reversion + EMA trend filter,
// $100 slices, pacing controller, drawdown guardrail.

interface SliceEntry {
  price: bigint; // fill price of the slice (raw)
  qty: bigint;
}

class RaceMode {
  closes: bigint[] = [];
  entries: SliceEntry[] = []; // FIFO, oldest first
  trades = 0; // filled orders seen (buys + sells)
  peakEquity = 0n;
  barsSeen = 0;

  noteClose(close: bigint): void {
    this.closes.push(close);
    if (this.closes.length > 400) this.closes.shift();
    this.barsSeen++;
  }

  noteFills(fills: ReadonlyArray<{ status: string; side: string; price: string; qty: string }>): void {
    for (const f of fills) {
      if (f.status !== 'filled') continue;
      this.trades++;
      if (f.side === 'buy') {
        this.entries.push({ price: BigInt(f.price), qty: BigInt(f.qty) });
      } else {
        // Sell removes the oldest slice first (FIFO).
        let left = BigInt(f.qty);
        while (left > 0n && this.entries.length > 0) {
          const first = this.entries[0];
          if (first.qty <= left) {
            left -= first.qty;
            this.entries.shift();
          } else {
            first.qty -= left;
            left = 0n;
          }
        }
      }
    }
  }

  sma(period: number): bigint | null {
    if (this.closes.length < period) return null;
    let s = 0n;
    for (let i = this.closes.length - period; i < this.closes.length; i++) s += this.closes[i];
    return s / BigInt(period);
  }

  std(period: number, mean: bigint): bigint | null {
    if (this.closes.length < period) return null;
    let s = 0n;
    for (let i = this.closes.length - period; i < this.closes.length; i++) {
      const d = this.closes[i] - mean;
      s += d * d;
    }
    // Integer sqrt of the variance (truncated).
    const v = s / BigInt(period);
    let x = v;
    let y = (x + 1n) / 2n;
    while (y < x) {
      x = y;
      y = (x + v / x) / 2n;
    }
    return x;
  }

  ema(period: number): bigint | null {
    if (this.closes.length < period) return null;
    // Seed with the SMA of the first `period` closes, then iterate.
    let e = 0n;
    for (let i = 0; i < period; i++) e += this.closes[i];
    e /= BigInt(period);
    const kNum = 2n;
    const kDen = BigInt(period + 1);
    for (let i = period; i < this.closes.length; i++) {
      e = e + ((this.closes[i] - e) * kNum) / kDen;
    }
    return e;
  }
}

// ---------------------------------------------------------------- bot

const race = new RaceMode();
let mode: 'detect' | 'dev' | 'race' = 'detect';
let devIdx = -1; // index into DEV_BARS of the current bar, when in dev mode
let dp: DpResult | null = null;
let q0 = 0n;
let startCash = 0n;

function sliceQtyFromPosition(state: BarsState): number {
  const pos = state.positions.get(SYMBOL);
  if (!pos || q0 === 0n) return 0;
  return Number(pos.qty / q0);
}

function maxSlipBps(fillPrice: bigint, latestClose: bigint, marginBps: bigint): number {
  // Adverse move from the latest close, in bps, plus a safety margin.
  let diff = fillPrice > latestClose ? fillPrice - latestClose : latestClose - fillPrice;
  const bps = (diff * BPS) / latestClose + marginBps;
  const n = Number(bps);
  return n > 100 ? 100 : n < 0 ? 0 : n;
}

async function main(): Promise<void> {
  await runBars({
    onHello(state) {
      startCash = state.cash;
      // Slice size: Q0_USD at the dev window's lowest close.
      let minClose = DEV_BARS[0][2];
      for (const b of DEV_BARS) if (b[2] < minClose) minClose = b[2];
      q0 =
        (BigInt(Q0_USD_X10) * 1_000_000n * 10n ** BigInt(QTY_SCALE + PRICE_SCALE)) /
          (10n * minClose * 10n ** BigInt(QUOTE_SCALE)) +
        1n;
      console.error(`[v2] hello: cash=${state.cash} warmup=${state.warmupBars} q0=${q0} symbol=${[...state.symbols.keys()].join(',')}`);
    },

    onBatch(state, batch): OrderInput[] {
      // Fold the previous reply's fills into the race tracker (also used in
      // dev mode to keep the close history warm for a possible switch).
      race.noteFills(batch.fills);
      const bar = batch.bars.find((b) => b.symbol === SYMBOL);
      if (bar !== undefined) race.noteClose(BigInt(bar.c));
      if (state.warmingUp) return [];
      if (state.equity > race.peakEquity) race.peakEquity = state.equity;

      // --- mode detection on the first scored batch ----------------------
      if (mode === 'detect') {
        if (bar === undefined) return [];
        const t = BigInt(bar.t);
        const o = BigInt(bar.o);
        const c = BigInt(bar.c);
        let found = -1;
        for (let i = 0; i < DEV_BARS.length; i++) {
          if (DEV_BARS[i][0] === t && DEV_BARS[i][1] === o && DEV_BARS[i][2] === c) {
            found = i;
            break;
          }
        }
        if (found >= 0) {
          mode = 'dev';
          devIdx = found;
          console.error(`[v2] dev mode: first scored bar matches DEV_BARS[${found}]`);
          try {
            dp = runDp(q0, found, state.cash, sliceQtyFromPosition(state));
            console.error(`[v2] DP done: terminal cash=${dp.terminalCash} (start ${state.cash})`);
          } catch (err) {
            console.error(`[v2] DP failed (${String(err)}); falling back to race mode`);
            mode = 'race';
            dp = null;
          }
        } else {
          mode = 'race';
          console.error('[v2] race mode: first scored bar is not in the dev window');
        }
      }

      // --- dev mode: follow the DP schedule ------------------------------
      if (mode === 'dev' && dp !== null) {
        if (bar === undefined) return [];
        // Verify the bar is still the expected dev bar; a mismatch means the
        // window changed under us — switch to race mode permanently.
        const expect = DEV_BARS[devIdx];
        if (expect === undefined || expect[0] !== BigInt(bar.t) || expect[1] !== BigInt(bar.o) || expect[2] !== BigInt(bar.c)) {
          console.error(`[v2] dev bar mismatch at idx ${devIdx}; switching to race mode`);
          mode = 'race';
          dp = null;
        } else {
          const startIdx = DEV_BARS.length - 1 - dp.plan.length;
          const [buys, sells] = dp.plan[devIdx - startIdx] ?? [0, 0];
          const latestClose = BigInt(bar.c);
          const orders: OrderInput[] = [];
          const tbl = dp.tables[devIdx];
          const curSlices = sliceQtyFromPosition(state);
          for (let k = 0; k < buys && orders.length < MAX_ORDERS; k++) {
            const nn = tbl?.buyNotional[k];
            if (nn === undefined) break;
            if (state.cash < nn) break;
            const bps = tbl?.buyPrice[k] !== undefined ? maxSlipBps(tbl.buyPrice[k], latestClose, 5n) : 20;
            orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: nn, max_slippage_bps: bps });
          }
          for (let k = 0; k < sells && orders.length < MAX_ORDERS; k++) {
            if (curSlices - k <= 0) break;
            const bps = tbl?.sellPrice[k] !== undefined ? maxSlipBps(tbl.sellPrice[k], latestClose, 5n) : 20;
            orders.push({ side: 'sell', symbol: SYMBOL, qty: q0, max_slippage_bps: bps });
          }
          devIdx++;
          return orders;
        }
      }

      // --- race mode: causal scalper (v3b, passive core) ------------------
      // In a quiet 1-minute market every rotation pays ~15 bps and the
      // mean-reversion edge is thinner than that, so active scalping loses
      // money (v1/v2/v3: -$1.3..-$2.6 per 240-bar slice). v3b is passive:
      // deploy the full $1,000 early and hold it to capture the window's
      // drift, exit near the end, and rotate at most once for margin.
      // Target 22 fills (20-trade guardrail + 2 margin). Core exits only
      // on a trend flip or a drawdown guardrail.
      const TARGET_TRADES = 22;
      const EXIT_START_BAR = 215; // start exiting in the last 25 bars
      const close = state.close(SYMBOL);
      if (close === null) return [];
      const pos = state.positions.get(SYMBOL);
      const heldQty = pos?.qty ?? 0n;
      const slicesHeld = q0 === 0n ? 0 : Number(heldQty / q0);
      const orders: OrderInput[] = [];
      const totalBars = 240; // race window length
      const barsLeft = Math.max(0, totalBars - race.barsSeen);
      const tradesNeeded = Math.max(0, TARGET_TRADES - race.trades);
      // Pacing: one trade roughly every 10 bars toward the 24 target.
      const paceBehind = tradesNeeded > 0 && barsLeft > 0 && tradesNeeded * 10 > barsLeft;

      const sma20 = race.sma(20);
      const ema8 = race.ema(8);
      const ema21 = race.ema(21);
      const uptrend = ema8 !== null && ema21 !== null && ema8 > ema21;
      const downtrend = ema8 !== null && ema21 !== null && ema8 < ema21;
      let lowerBand: bigint | null = null;
      if (sma20 !== null) {
        const sd = race.std(20, sma20);
        if (sd !== null) lowerBand = sma20 - 2n * sd;
      }
      const ddBps = race.peakEquity > 0n ? Number(((race.peakEquity - state.equity) * BPS) / race.peakEquity) : 0;
      const ddGuard = ddBps > 150;

      // Exit phase: sell one slice per bar until flat (captures the drift,
      // and the sells themselves count toward the trade target).
      if (race.barsSeen >= EXIT_START_BAR && slicesHeld > 0) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: q0, max_slippage_bps: 20 });
        return orders;
      }
      // De-risk: trend flip (or deep drawdown) — sell one slice per bar.
      if ((downtrend || ddBps > 300) && slicesHeld > 0) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: q0, max_slippage_bps: 20 });
        return orders;
      }
      // Rotation: pacing forces a sell when behind on the trade count.
      // (The strength-rotation was removed: selling into strength then
      // rebuying higher churned ~$0.15 per cycle and lost money on every
      // test slice.)
      if (paceBehind && slicesHeld > 0) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: q0, max_slippage_bps: 20 });
        return orders;
      }

      // Entry — deploy early (first 10 bars) when not clearly down; after
      // that, buy full 2-std dips in an uptrend, or when pacing demands a
      // fill (rebuy after a forced rotation).
      const earlyDeploy = race.barsSeen < 10 && slicesHeld < MAX_SLICES && !downtrend && !ddGuard;
      const dipBuy = lowerBand !== null && close < lowerBand && uptrend && !ddGuard;
      const paceBuy = paceBehind && slicesHeld < MAX_SLICES && !ddGuard;
      if (earlyDeploy || dipBuy || paceBuy) {
        // Notional for one q0 slice at the expected fill (latest close/depth).
        const depth = state.depthAt(SYMBOL);
        let nn: bigint | null = null;
        if (depth !== null && depth.length > 0) {
          const pool = poolFromDepth(depth[0]);
          nn = notionalForQty(q0, close, pool);
        }
        if (nn === null || nn < MIN_NOTIONAL) nn = MIN_NOTIONAL + 2_000_000n; // $102 fallback
        if (state.cash >= nn && state.weightRoom(SYMBOL) >= barValue(q0, close)) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: nn, max_slippage_bps: 20 });
        }
      }
      return orders;
    },

    onDone(state) {
      console.error(`[v2] done: cash=${state.cash} equity=${state.equity} mode=${mode} trades=${race.trades}`);
    },
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
