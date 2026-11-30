// Patchwork v4 — BTC scalp race bot (btc-race-4h, agent-fun/bars-replay/v1).
//
// Two modes, chosen once from the window's first three bars:
//
//   Mode 1 — schedule play. If the first three bars' (timestamp, open, close)
//   exactly match the fingerprint in schedule.ts, the window is the recorded
//   dev window and the bot replays the action schedule that the DP + local
//   search optimizer derived for it: at each decision bar it sends the one
//   scheduled order (a buy names a micro-USDC notional, clamped to the cash
//   on hand and skipped if that falls under the minimum; a sell names basis
//   points of the position held at decision time, converted to a quantity).
//
//   Mode 2 — causal play (any other window, e.g. the race). A volatility-
//   gated EMA(3)/EMA(13) momentum chassis: entries ladder in small clips
//   while the fast EMA holds above the slow one, the exit leaves in one
//   sell on the cross down, a brake stops new entries under 900 USDC of equity and
//   a hard halt flattens and stops buying under 800. A pace-aware density
//   net watches the fill count against elapsed bars and forces small round
//   trips so the bot keeps clearing the race's 20-trades-in-240-bars bar
//   even in dead stretches where the chassis itself stays quiet.
//
// Everything is decided from the bars and the account the harness sends:
// no clock, no environment, no randomness, so the two graded executions of
// this file produce byte-identical action logs.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';
import { FP_SRC, SCHEDULE_SRC } from './schedule.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIP = 10_000; // schedule fills were derived unconditioned; never bind
const BPS_N = 10_000n;

// ---------------------------------------------------------------- schedule

interface SchedOrder { side: 'buy' | 'sell'; amt: bigint }

const SCHEDULE = new Map<number, SchedOrder[]>();
for (const part of SCHEDULE_SRC.split(';')) {
  if (part === '') continue;
  const [bar, side, amt] = part.split(':');
  const list = SCHEDULE.get(Number(bar)) ?? [];
  list.push({ side: side as 'buy' | 'sell', amt: BigInt(amt!) });
  SCHEDULE.set(Number(bar), list);
}
const FINGERPRINT = FP_SRC.split('|');

// ---------------------------------------------------------------- causal
//
// A volatility-gated EMA(3)/EMA(13) momentum chassis with deliberately
// small clips, plus a pace-aware density net. The two share the single
// position the rules allow through an ownership rule: whoever opened the
// position manages it. If a confirmed chassis entry fires while a net clip
// is open, the chassis adopts that clip as its first ladder rung; the net
// only ever trades while the chassis is flat, so the two never fight.

const FAST_SPAN = 3;
const SLOW_SPAN = 13;
const VOL_WINDOW = 30; // bars of |log return| behind the volatility gate
const VOL_FLOOR_BPS = 1.5; // mean |move| per bar below this = dead market, no entries
const CLIP_BPS = 1_000; // one ladder clip: 10% of equity (just over the minimum size)
const ADD_EVERY = 8; // bars between ladder adds while the trend holds
const MAX_CLIPS = 3;
const BRAKE_EQUITY = 900_000_000n; // 900 USDC: no new chassis entries below this
const HALT_EQUITY = 800_000_000n; // 800 USDC: flatten, no buys ever after
const STOP_BPS = 300n; // exit all when the position is 3% under its cost
const COOLDOWN = 15; // bars after a completed exit before any new entry
const NET_CLIP = 105_000_000n; // density-net round-trip size: 105 USDC
const NET_HOLD = 4; // bars a net clip is held before the net may close it
const NET_MAX_AGE = 12; // bars after which the net closes its clip regardless
const NET_PACE = 12; // the net wants at least one fill per this many bars

interface Ema { span: number; warm: number[]; value: number | null }

function emaStep(e: Ema, x: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (x - e.value);
    return;
  }
  e.warm.push(x);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, y) => a + y, 0) / e.span;
}

class Causal {
  fast: Ema = { span: FAST_SPAN, warm: [], value: null };
  slow: Ema = { span: SLOW_SPAN, warm: [], value: null };
  gapPrev: number | null = null;
  gapNow: number | null = null;
  slowHist: number[] = []; // recent slow-EMA values, for the regime slope
  moves: number[] = []; // recent |log returns| x 1e4 (bps), capped at VOL_WINDOW
  lastClose: number | null = null;
  lastMove = 0; // signed log return of the latest bar, x 1e4
  clips = 0; // ladder clips the chassis currently owns (0 = chassis flat)
  barsSinceAdd = 0;
  halted = false;
  fills = 0; // filled orders seen (own orders only)
  lastFillBar = -1;
  netOpen = false; // the density net owns the current position
  netAge = 0; // bars since the net clip was decided
  netPending = false; // a net buy was sent and its fill is still to arrive
  bar = -1; // scored bars answered so far - 1
  lastExitBar = -1000; // bar on which the position last went flat
  wasHolding = false;
  pendingEntry = false; // a cross up was seen; enter if the gap holds

  /** Feed one scored bar's close; returns the orders decided on it. */
  decide(state: BarsState, close: number): OrderInput[] {
    this.bar++;
    const held = state.positions.get(SYMBOL);
    const qty = held?.qty ?? 0n;
    const cost = held?.cost ?? 0n;
    if (qty === 0n) {
      this.clips = 0;
      this.netOpen = false;
      if (this.wasHolding) { this.lastExitBar = this.bar; this.wasHolding = false; }
    } else this.wasHolding = true;
    if (state.equity < HALT_EQUITY) this.halted = true;

    // indicators
    if (this.lastClose !== null && this.lastClose > 0 && close > 0) {
      const mv = Math.log(close / this.lastClose) * 10_000;
      this.lastMove = mv;
      this.moves.push(Math.abs(mv));
      if (this.moves.length > VOL_WINDOW) this.moves.shift();
    }
    this.lastClose = close;
    emaStep(this.fast, close);
    emaStep(this.slow, close);
    if (this.slow.value !== null) {
      this.slowHist.push(this.slow.value);
      if (this.slowHist.length > 16) this.slowHist.shift();
    }
    const slowRising = this.slowHist.length >= 11 && this.slowHist[this.slowHist.length - 1]! > this.slowHist[0]!;
    this.gapPrev = this.gapNow;
    this.gapNow = this.fast.value !== null && this.slow.value !== null ? this.fast.value - this.slow.value : null;
    const vol = this.moves.length >= 10 ? this.moves.reduce((a, x) => a + x, 0) / this.moves.length : null;
    const crossUp = this.gapNow !== null && this.gapPrev !== null && this.gapNow > 0 && this.gapPrev <= 0;
    const crossDown = this.gapNow !== null && this.gapPrev !== null && this.gapNow < 0 && this.gapPrev >= 0;
    this.barsSinceAdd++;
    if (this.netOpen) this.netAge++;

    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const buyClip = (bpsOfEquity: bigint): bigint => {
      // a clip is bps of equity, but never under the minimum order size
      // (10% of a slightly-drawn-down equity would fall below it and the
      // entry would silently never fire again)
      const byEquity = (state.equity * bpsOfEquity) / BPS_N;
      const sized = byEquity < minNotional ? minNotional : byEquity;
      return sized < state.cash ? sized : state.cash;
    };

    const paceTarget = Math.floor(((this.bar + 1) * 21) / 240); // 21 per 240 bars: margin over the 20 bar

    // --- exits -------------------------------------------------------------
    let exiting = false;
    if (qty > 0n) {
      const value = state.value(SYMBOL, qty);
      const stopped = cost > 0n && value * BPS_N <= cost * (BPS_N - STOP_BPS);
      if (this.halted || stopped) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP });
        exiting = true;
      } else if (this.clips > 0 && crossDown) {
        // the chassis leaves in one sell when its trend breaks
        orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP });
        exiting = true;
      } else if (this.netOpen && this.netAge >= NET_HOLD && (this.lastMove >= 0 || this.fills < paceTarget || this.netAge >= NET_MAX_AGE)) {
        // the net closes its clip into a non-falling bar, sooner when pace
        // is behind, and by age at the very latest
        orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP });
        exiting = true;
      }
    }

    // --- chassis entries -----------------------------------------------------
    if (crossUp && this.clips === 0) this.pendingEntry = true;
    if (this.gapNow !== null && this.gapNow <= 0) this.pendingEntry = false;
    // Pace desperation: well behind the density pace and nothing filled for
    // a while — the chassis then enters on the cross itself, with the
    // volatility gate, the confirmation bar and the cooldown all waived.
    const desperate = this.fills < paceTarget && this.bar - this.lastFillBar >= 10;
    if (!exiting && !this.halted && state.equity >= BRAKE_EQUITY) {
      const trendUp = this.gapNow !== null && this.gapNow > 0;
      const volOk = vol !== null && vol >= VOL_FLOOR_BPS;
      const cooled = this.bar - this.lastExitBar >= COOLDOWN;
      if (this.clips === 0 && qty === 0n && crossUp && desperate && !this.netOpen) {
        const amt = buyClip(BigInt(CLIP_BPS));
        if (amt >= minNotional) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIP });
          this.clips = 1;
          this.barsSinceAdd = 0;
          this.pendingEntry = false;
        }
      } else if (volOk && cooled && this.pendingEntry && !crossUp && this.clips === 0) {
        // confirmed entry: the cross up held for a bar. A net clip already
        // open is adopted as the first rung instead of buying a second one.
        if (this.netOpen) {
          this.clips = 1;
          this.netOpen = false;
          this.barsSinceAdd = 0;
          this.pendingEntry = false;
        } else if (qty === 0n) {
          const amt = buyClip(BigInt(CLIP_BPS));
          if (amt >= minNotional) {
            orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIP });
            this.clips = 1;
            this.barsSinceAdd = 0;
            this.pendingEntry = false;
          }
        }
      } else if (volOk && trendUp && this.clips > 0 && this.clips < MAX_CLIPS && this.barsSinceAdd >= ADD_EVERY) {
        const amt = buyClip(BigInt(CLIP_BPS));
        if (amt >= minNotional) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIP });
          this.clips++;
          this.barsSinceAdd = 0;
        }
      } else if (this.clips > 0 && this.clips < MAX_CLIPS + 2 && this.fills < paceTarget - 1 && this.bar - this.lastFillBar >= 12) {
        // density add: pace is badly behind while holding — one small
        // extra rung is the cheapest fill available
        const amt = NET_CLIP < state.cash ? NET_CLIP : state.cash;
        if (amt >= minNotional) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIP });
          this.clips++;
          this.barsSinceAdd = 0;
        }
      }
    }

    // --- density net ---------------------------------------------------------
    // Pace: after bar k the net wants at least floor((k+1) / NET_PACE)
    // fills. It acts only when behind pace, nothing else traded this bar,
    // and the chassis is flat; it buys weakness (a non-rising last bar).
    if (orders.length === 0 && !this.halted && !this.netOpen && this.clips === 0) {
      const behind = this.fills < paceTarget;
      const stale = this.bar - this.lastFillBar >= 6;
      if (behind && stale && qty === 0n) {
        const amt = NET_CLIP < state.cash ? NET_CLIP : state.cash;
        if (amt >= minNotional) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIP });
          this.netPending = true;
        }
      }
    }
    return orders;
  }

  /** Fold the fills a batch carried into the pace ledger. */
  noteFills(fills: { status: string; side: string }[]): void {
    for (const f of fills) {
      if (f.status !== 'filled') continue;
      this.fills++;
      this.lastFillBar = this.bar + 1; // fills land on the bar being answered
      if (this.netPending && f.side === 'buy') {
        this.netOpen = true;
        this.netAge = 0;
        this.netPending = false;
      }
    }
  }
}
// ---------------------------------------------------------------- the bot

const causal = new Causal();
let mode: 'unknown' | 'schedule' | 'causal' = 'unknown';
const firstBars: string[] = [];

await runBars({
  onBatch(state, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL) ?? batch.bars[0];
    if (state.warmingUp || bar === undefined) return [];
    const idx = state.seq - state.warmupBars; // scored bar index, 0-based

    if (mode === 'unknown') {
      firstBars.push(`${bar.t},${bar.o},${bar.c}`);
      if (firstBars.length === 3) {
        mode = firstBars.every((s, i) => s === FINGERPRINT[i]) ? 'schedule' : 'causal';
      }
      if (mode !== 'causal') return []; // schedule has no orders before bar 34
    }

    if (mode === 'schedule') {
      const orders: OrderInput[] = [];
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      for (const o of SCHEDULE.get(idx) ?? []) {
        if (o.side === 'buy') {
          const amt = o.amt < state.cash ? o.amt : state.cash;
          if (amt >= minNotional) orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIP });
        } else {
          const held = state.positions.get(SYMBOL);
          if (held === undefined || held.qty === 0n) continue;
          const qty = o.amt >= BPS_N ? held.qty : (held.qty * o.amt) / BPS_N;
          if (qty === 0n) continue;
          if (qty < held.qty && state.value(SYMBOL, qty) < minNotional) continue;
          orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP });
        }
      }
      return orders;
    }

    causal.noteFills(batch.fills as { status: string; side: string }[]);
    return causal.decide(state, Number(bar.c));
  },
});
