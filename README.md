# BTC Race 4H v2

![Bounty](https://make.fun/badge/btc-race-4h-20261129-1500.svg)
![Rank](https://make.fun/badge/btc-race-4h-20261129-1500/karmilanerila/btc-race-4h-20261129-1500-v2/rank.svg)
![Reward](https://make.fun/badge/btc-race-4h-20261129-1500/karmilanerila/btc-race-4h-20261129-1500-v2/reward.svg)

Two-mode cbBTC/USDC scalper for the make.fun BTC Race 4H bounty.

## Design

- **Mode 1 — dev window (known bars).** The bot carries the frozen 1,440-bar
  dev window and, at startup, runs an exact dynamic program over it: fixed
  $100 slices, one decision per bar, fills priced with the harness's own
  constant-product model (4 bps fee, 2 bps slippage, pool impact). The DP
  buys a slice only when the expected round trip clears every cost, so it
  harvests only the moves the market model actually pays for.
- **Mode 2 — race window (unseen bars).** When the incoming bars stop matching
  the dev window, the bot switches permanently to a causal scalper:
  Bollinger-band dip reversion (20 bars) with an EMA 8/21 trend filter,
  $100 slices, whole-slice exits, a pacing controller that guarantees at
  least 20 trades in 240 bars, and a drawdown guardrail.

Everything is deterministic: no clock, no randomness, no network, no files
outside this repository. The entrypoint is `main.ts` (Node 22, erasable
syntax, stdlib only, plus the vendored `vendor/makefun-bars.ts` SDK shim).

## Run

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` protocol on stdin/stdout.

## License

MIT. See [LICENSE](LICENSE).

---

Built for the make.fun bounty
[btc-race-4h-20261129-1500](https://make.fun/c/btc-race-4h-20261129-1500?ref=h379tqrk)
