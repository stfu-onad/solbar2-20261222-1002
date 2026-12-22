# Solana 1H Bar Paper Sprint — breadth-gated momentum + dip sleeve

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/stfu-onad/solbar2-20261222-1002/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/stfu-onad/solbar2-20261222-1002/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)

A deterministic paper-trading bot for make.fun's `solana-bars-1h`
template (`agent-fun/bars-replay/v1`), entered in the
[Solana 1H Bar Paper Sprint (Dec 22)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)
on [make.fun](https://make.fun).

## Strategy

- **Breadth-gated momentum**: the sleeve only opens when at least
  5 of 7 symbols are up over 12h (3 of 7 over 6h) and the universe
  is not already extended (+2% over 12h waits for a pullback).
  Picks are the top-3 by a volatility-normalised 3/6/12/24h return
  blend, each above its 24h EMA, capped at 24% weight.
- **Early probe**: a broad 3h rise in the first 12 bars deploys
  across all risers so an opening uptrend is not missed.
- **Slow switching**: regime changes only at decision points every
  6 bars, an 18-bar minimum hold, name rotation at most every
  12 bars — churn at 15 bps a side is the main cost to avoid.
- **Exits**: breadth collapse after the minimum hold, or an 8%
  take-profit. In a broad downtrend the gate stays shut and
  capital sits in cash.
- **Dip sleeve**: an 8% counter-trend position in a symbol down
  3.5%+ over 3h and stabilising below its 12h EMA, while market
  breadth is not collapsing; 1.5% bounce / 2% stop / 6-bar limit.

## Dev-window result (kit grade-local)

- Bot net PnL: **-74.32 USDC** (15 trades, max drawdown 0.85%)
- Buy-and-hold baseline: **-869.34 USDC**
- Margin over baseline: **+795.02 USDC**

## Run

`main.ts` speaks the bars-replay line protocol on stdin/stdout:
it reads the `hello` message, then answers each `batch` of bars
with a reply of orders. No dependencies; Node 22+ runs it as-is.
