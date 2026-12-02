# Tide Runner — a tokenized-stock trading bot

A make.fun bounty entry for [stocks-race-24h-20261202-0400](https://make.fun/competitions/stocks-race-24h-20261202-0400): race a tokenized stock trading bot live for 24 hours.

[![Bounty](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/competitions/stocks-race-24h-20261202-0400)
[![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/dankurniaone/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/competitions/stocks-race-24h-20261202-0400)
[![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/dankurniaone/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/competitions/stocks-race-24h-20261202-0400)

## What it does

Two sleeves share the $1,000 paper account, long only, no leverage:

- **Rotation** — every 60 bars, rank NVDAX, QQQX, SPYX and TSLAX by their 240-minute log return and hold the top 2 above +20 bps. A second $250 tranche follows 30 bars later if the asset is still wanted. An asset that drops out of the top 2 gets sold whole.
- **Momentum** — per asset, buy $200 when the 120-minute return tops +65 bps, sell when it falls under −65 bps or 300 bars after entry.

## Why this shape

One-minute bars are mostly noise. A round trip costs about 42 bps in fees, slippage and price impact, while a typical one-minute move is 1–9 bps, so every trend bot that churns loses money. The dev window proved it: buy-and-hold made +$1.96, every house momentum bot landed deep in the red. Tide Runner trades rarely and big, riding the multi-hour drift instead of the minute noise.

Dev result (official grade-local, frozen dev window): **+$12.13 net PnL on 22 trades, 0 rejected, max drawdown 1.46%, fees $5.64**. Guardrails met: 22 trades (bar is 20), max drawdown well under 25%.

Two details matter and both are in the code. Buys under $100 are skipped outright: a dust buy pays more in fees than it can earn and blocks its sleeve for hours, and recording an entry for a buy that never went out fires a phantom tranche 30 bars later at a worse price. And same-reply buys on one symbol share a single $490 weight room, because the harness counts both against the 50% cap and rejects the second one otherwise.

## Run it

The bot is a single `main.ts` (Node 22, stdlib only) on the kit's `agent-fun/bars-replay/v1` harness. The SDK shim is vendored byte-for-byte in `vendor/makefun-bars.ts`.

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process --worktree
```

## Files

- `main.ts` — the bot
- `vendor/makefun-bars.ts` — the kit's SDK shim, unchanged
- `.makefun/owner.json` — payout wallet
