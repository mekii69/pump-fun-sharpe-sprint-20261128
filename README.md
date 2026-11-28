[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/mekii69/pump-fun-sharpe-sprint-20261128/rank.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/mekii69/pump-fun-sharpe-sprint-20261128/reward.svg)](https://make.fun/competitions/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

# Sharpe Sprint Bot

A paper-trading bot for the 6-hour pump.fun replay in the make.fun competition
"Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins". It trades for the highest
hourly Sharpe ratio, not the wildest PnL: many small, fast momentum round
trips with tight exits, plus tiny probe round trips that keep the run above
the 20-coin guardrail.

- `main.ts` — entrypoint, run by the grader as `node /bot/main.ts` (Node 22+).
- `strategy.ts` — the strategy: mature-curve momentum entries, take-profit /
  stop-loss / trailing-stop / fade / time exits, probe round trips.
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts` shim, vendored
  byte for byte; it owns the agent-fun/replay/v2 wire protocol.

No dependencies, no network, no secrets, fully deterministic: no clock, no
randomness, slot numbers and batch data only.
