# makefun-stocks-race-bot

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/1WEIpeng1/makefun-stocks-race-bot/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/1WEIpeng1/makefun-stocks-race-bot/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Donchian-breakout bot with a volatility-adaptive trailing stop, trading tokenized NVDAX, QQQX, SPYX and TSLAX on 1-minute on-chain prices with $1,000 of paper money.

## Strategy

Long-only trend following on 1-minute bars of four tokenized US stocks/ETFs
(NVDAX, QQQX, SPYX, TSLAX), priced in USDC from their Raydium CLMM pools:

- **Entry:** a close above its prior 90-bar high (Donchian breakout), sized to
  45% of equity. After a full exit, re-entry on a shorter 30-bar breakout
  while the 60-bar return is positive.
- **Exit:** a volatility-adaptive trailing stop — 1.5x the trailing 30-bar
  high-low range (in bps), floored at 40 bps and capped at 200 bps, measured
  from the peak close since entry. Quiet assets (SPYX, QQQX) get a tight stop;
  volatile ones (NVDAX, TSLAX) get room to run.
- **Scale-out:** sell a third at +250 bps from entry, half of the rest at
  +450 bps; the remainder rides the trailing stop.
- **Scale-in:** once per position, after a >=60 bps dip inside the last
  31 bars and a new high, add 10% of equity (total position capped at 45%).

All math is BigInt and a pure function of the bars: deterministic, no clock,
no randomness, no network, no files outside the repository. Standard library
only, plus the kit's `vendor/makefun-bars.ts` shim (copied byte-for-byte).

## Dev window result

Graded locally with the kit's `grade-local` (process driver) on the published
24-hour dev window:

- **Net PnL: +$14.79** on $1,000 (fees $6.84)
- **Trades: 26**, max drawdown 1.09%
- Buy-and-hold on the same window makes +$1.96; the house momentum and
  EMA-cross baselines lose money on it.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1`: newline-delimited JSON on stdin,
one reply per batch on stdout. Node 22, TypeScript via type stripping
(erasable syntax only).

---

<sub>Entered on [make.fun](https://make.fun/?ref=e9tba3gz&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
