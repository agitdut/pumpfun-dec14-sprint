# Pump.fun 6H Paper Sprint — conservative momentum bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/agitdut/pumpfun-dec14-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/agitdut/pumpfun-dec14-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(10 SOL paper capital, ranked by net PnL on a forward 6-hour pump.fun window).
Paper money only; no real funds are traded.

## Strategy

Most fresh pump.fun curves die quietly, so the bot never snipes a create. It
waits for a coin that already has real money behind it and is still climbing
at a measured pace, then takes one small position and manages the exit
mechanically:

- **Entry** — real SOL reserve between 1.5 and 70 SOL, at least 18 trades from
  at least 10 distinct buyers, buy-side dominance over the last 20 trades
  (≥65% buys, ≥0.8 SOL net flow), price up 2–65% over that window (climbing,
  not vertical), established coins only off their peak (second wave after a
  pullback, so 2-slot latency does not hand us the top tick), no creator
  sell, no fresh whale dump. One entry per coin, never a re-entry.
- **Sizing** — 0.025 SOL target stake, always within the harness cap of 100 bps
  of the coin's real reserve; never below 0.015 SOL. At most 5 open positions
  (harness cap), at most 2 new buys per batch, and entries are pace-capped
  (~32 over the 6-hour window) because every extra round trip pays ~2.5%
  curve fees plus latency slippage.
- **Exit** — take-profit at +45% estimated net, trailing stop that arms at
  +18% and exits after a 14-point give-back, hard stop-loss at −10%, immediate
  exit on a creator sell or a sell-pressure flip, a ~8-minute stale exit and
  a ~40-minute hard time stop.
- **Guardrail pace** — the ranking guardrail needs a ≥0.01 SOL round trip on
  at least 20 coins. If the completed round-trip pace falls behind what a
  6-hour window needs, the entry bar lowers in two steps rather than sitting
  in cash.

The final window is data that does not exist yet when entries close, so the
parameters are deliberately round, conservative numbers chosen for the
mechanism (flow dominance + measured momentum + mechanical exits), not tuned
to the dev window's particular coins.

## Layout

- `main.ts` — the whole strategy (Node 22, standard library only).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` SDK shim, vendored
  unchanged as the kit instructs.
- `.makefun/owner.json` — wallet claim file for the entry.

Deterministic: no clock, no environment, no randomness — decisions are a pure
function of the harness hello/batch stream, with mint-string tie-breaks.
