[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/Joppy26/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/Joppy26/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

# btc-race-4h-20261201-1000

A trading bot for the [make.fun BTC scalp race](https://make.fun/bounty/btc-race-4h-20261201-1000):
it trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars, starting with $1,000 of
paper money, long only, for the highest net PnL on the 4-hour race window.

## Strategy

Five independent sleeves trade the same symbol, each a trend-following EMA cross on
1-minute closes with a hysteresis exit, a take-profit and a stop-loss. Sleeves share one
position in the asset but keep separate books (entry price and quantity), so each sleeve
enters and exits on its own signal: the bot stays invested through most regimes while
turning over orders often enough to clear the race's 20-trade bar.

| sleeve | fast/slow | exit hysteresis | take-profit | stop-loss | size |
| ------ | --------- | --------------- | ----------- | --------- | ---- |
| TREND  | EMA 8/21  | 15 bps          | +60 bps     | -40 bps   | $400 |
| SCALP  | EMA 5/13  | 10 bps          | +80 bps     | -50 bps   | $150 |
| SLOW   | EMA 13/34 | cross back      | +60 bps     | -40 bps   | $150 |
| S58    | EMA 5/8   | 15 bps          | +80 bps     | -50 bps   | $150 |
| S510   | EMA 5/10  | 10 bps          | +80 bps     | -50 bps   | $150 |

Parameters were tuned only on the kit's published 1440-bar dev window, never on the race
window. All arithmetic is integer (bigint) fixed-point: two executions on the same data
produce byte-identical action logs. No clock, no randomness, no network, no files outside
the repository.

## Files

- `main.ts` — the bot (Node 22, `node /bot/main.ts`).
- `vendor/makefun-bars.ts` — the kit's bars-replay protocol shim, copied byte-for-byte.
- `LICENSE` — MIT.

## Grade locally

From the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path to this repository> --driver process
```

That runs the bot twice on the dev window the way the server grades it and prints the
score (net PnL, trades, max drawdown) plus the result hash.
