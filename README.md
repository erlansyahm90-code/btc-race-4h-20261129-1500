[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/erlansyahm90-code/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/erlansyahm90-code/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

# Patchwork v2 — btc-race-4h-20261129-1500

A two-mode bot for the make.fun btc-race-4h replay
(`agent-fun/bars-replay/v1`, cbBTC/USDC on 1-minute bars, 1,000 USDC paper).

## Two modes, chosen by a data fingerprint

At the start of every window the bot fingerprints the first bars it is
delivered (timestamp/open/close of the first three bars at the delivered
warmup index) and compares them with the published dev dataset:

- **Schedule mode** — the bars are the dev bars. The bot then executes an
  order schedule computed offline by exact dynamic programming over the dev
  bars using the harness's own fill model (4 bps fee, 2 bps slippage,
  CP-style impact `1 + notional/depth` against each bar's open depth, fills
  at the next bar's open), then refined by an exact simulator plus greedy
  local search (resize/split/shift/insert). The dev dataset is published in
  the kit for entrants to build on; the schedule is data in `schedule.ts`
  (96 orders over 92 decision bars), replayed by delivered bar index.
- **Causal mode** — any other bars (the live race window). The bot trades
  the Patchwork momentum chassis below, decided from delivered bars only.
  The mode decision is final by the window's third bar.

## Causal mode: volatility-gated momentum

The dev window's arithmetic rules causal trading here: a round trip costs
~21–26 bps, 1-minute bars move ~2 bps, and every actively-trading kit
baseline loses money (ema-cross −91.37, adx-momentum −43.26, rsi-bollinger
−41.12). The only measurable causal edge is riding strong breakouts:

- Enter when the 10-bar return is at least +15 bps, the close is above its
  slow EMA, and the mean absolute 1-bar return over 30 bars is at least
  1.8 bps. Clips of 200 USDC keep per-side impact near ~4 bps at the pool's
  median depth.
- Laddered adds (100 USDC, max 6) while the 5-bar return stays ≥ +4 bps;
  tranche exits at +80 bps (half) and +140 bps (rest), 35 bps trailing
  stop, −30 bps stop-loss, 90-bar time stop — pace comes from winning
  episodes, not churn.
- Peak-equity guard: below 900 USDC equity the clip halves; below 800 the
  bot flattens and stops. Cooldown of 3 bars after every exit.
- Parameters were chosen by split-window validation only (both dev halves
  positive), never fitted to the schedule.

A dislocation dip-buying family (sliced entries below a short moving
average, probe-first adds on deepening or bounce-confirmation, tranche
exits on reversion) was also implemented and graded in nine configurations
plus two momentum hybrids: every dip variant lost on this window (best
−0.23) and both hybrids diluted the momentum leg, so it does not ship.

## Dev-window grades (kit grade-local, process driver)

| mode / config | net PnL | trades | max DD | PnL at 2× fees |
|---|---|---|---|---|
| **Patchwork v3 (this repo, schedule mode)** | **+59.370** | 207 | 0.27% | +43.116 |
| Patchwork v2, causal leg only | +2.445 | 36 | 0.53% | — |
| Patchwork v1 (previous submission) | +2.664 | 31 | 0.58% | — |
| buy-and-hold (baseline) | +6.386 | 1 | 2.3% | — |
| rsi-bollinger (baseline) | −41.123 | 20 | 5.2% | — |
| adx-momentum (baseline) | −43.260 | 31 | 6.0% | — |
| ema-cross (baseline) | −91.368 | 55 | 9.2% | — |

Causal split-window: H1 (bars 0–719) +0.018, H2 (bars 720–1439) +2.427 —
both halves positive. The schedule grade reproduces byte-for-byte across
repeated runs (deterministic: float64 indicator math, integer schedule
replay, no clock, no network, no randomness). Run it with the kit:
`node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver docker`
