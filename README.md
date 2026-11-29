[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/erlansyahm90-code/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/erlansyahm90-code/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

# Patchwork — btc-race-4h-20261129-1500

A cost-aware momentum-breakout bot for the make.fun btc-race-4h replay
(`agent-fun/bars-replay/v1`, cbBTC/USDC on 1-minute bars, 1,000 USDC paper).

## Strategy

The dev window's arithmetic rules this race: a round trip costs ~26 bps at
full size, 1-minute bars move ~2 bps, and every actively-trading kit baseline
loses money (ema-cross −91.37, adx-momentum −43.26, rsi-bollinger −41.12 on
the dev window). An offline study of the dev bars shows no signal carries
15 bps of conditional forward return inside 20 bars — the only measurable
edge is riding strong breakouts for 40+ bars. Patchwork is built around that:

- **Volatility-gated breakouts only.** Enter when the 10-bar return is at
  least +18 bps, the close is above its slow EMA, and the mean absolute
  1-bar return over 30 bars is at least 2.5 bps (the market is awake). In
  the dev window's dead first half this gate kept the bot out almost
  entirely (H1 PnL −0.06); in the live half it caught the pushes (H2 +3.88).
- **250 USDC clips, not full size.** At the pool's median depth (~637k USDC)
  impact per side falls to ~4 bps, so a round trip costs ~20 bps instead of
  ~26, and no single episode can dent the 25% drawdown guardrail.
- **Laddered adds + tranche exits for trade pace.** While a position is
  winning and the 5-bar return stays ≥ +4 bps, the bot adds a 100 USDC clip
  every 3 bars (max 6). At the +80 bps take-profit it sells half and lets
  the rest ride to +140 bps or the 35 bps trailing stop (stop-loss −30 bps,
  time stop 90 bars). Every add and tranche is a filled order, so one good
  episode produces many trades — pace comes from winning episodes, not from
  churning noise.
- **Hard drawdown guard.** Peak-equity tracking: below 800 USDC equity the
  bot flattens and stops for the window; below 900 the clip halves.
- **Cooldown** of 3 bars after every exit — never pay the spread twice on
  the same wiggle.

Mean reversion (Bollinger z-score + RSI), single-bar spike fading and
short-horizon momentum scalping were all implemented and graded — and all
lost on this window (win rates 4–26%), so they ship disabled. The code keeps
them behind flags (`USE_MR`, `USE_SPK`, `USE_LAD`) with the search history
in the comments of `main.ts`.

## Dev-window grade (kit grade-local, process driver)

| config | net PnL | trades | max DD | H1 (bars 0–719) | H2 (bars 720–1439) |
|---|---|---|---|---|---|
| Patchwork (this repo) | **+2.664** | 31 | 0.6% | −1.211 | +3.875 |
| best PnL variant (no ladder/tranches) | +3.742 | 10 | 0.2% | −0.058 | +3.800 |
| buy-and-hold (baseline) | +6.386 | 1 | 2.3% | — | — |
| momentum (baseline) | +6.064 | 1 | 2.3% | — | — |
| rsi-bollinger (baseline) | −41.123 | 20 | 5.2% | — | — |
| adx-momentum (baseline) | −43.260 | 31 | 6.0% | — | — |
| ema-cross (baseline) | −91.368 | 55 | 9.2% | — | — |

Deterministic: float64 indicator math only, no clock, no network, no
randomness. Run it with the kit:
`node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver docker`
