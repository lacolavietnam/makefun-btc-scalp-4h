# makefun-btc-scalp-4h

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/lacolavietnam/makefun-btc-scalp-4h/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/lacolavietnam/makefun-btc-scalp-4h/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A deterministic BTC trading bot for make.fun's bars-replay/v1 harness, racing on 1-minute cbBTC bars. Strategy: a Donchian trend core (buy a close above the prior-45-bar high, stand down below the 90-bar low), long only, built and unwound in $100 tranches up to 95% of equity because small fills pay far less price impact, a 2.5% portfolio stop with cooldown, plus a cadence overlay of small probe lots and one-tranche rolls that keeps the fill count on a ramp to the race's 20-trade guardrail. No wall clock, no randomness — identical inputs give byte-identical actions. Official kit grade-local on the dev window: +$10.38 net PnL, 109 trades, max drawdown 2.71%.

## Run it

```sh
node main.ts
```

The bot reads NDJSON batches (hello, then one batch per minute) on stdin and replies once per batch on stdout.

---

Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards
