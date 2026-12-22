# Hourly SOL/USDC dip rider

[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/competitions/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/Unicatsolana/hourly-sol-usdc-paper-94dfa8ca-riderbest/rank.svg)](https://make.fun/competitions/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/Unicatsolana/hourly-sol-usdc-paper-94dfa8ca-riderbest/reward.svg)](https://make.fun/competitions/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

A deterministic paper-trading bot for the Hourly SOL/USDC challenge
(`solana-bars-1h`, `bars-forward-72h`), scored by net PnL over 72 forward
hourly bars. It is built to survive the final window, not to churn the dev
board: few trades, concentrated positions, most of the time in cash.

## Strategy

- **Entry:** a symbol down more than 1.5% over the last 8 hourly bars.
  Candidates are ranked by the drop divided by the symbol's own recent
  volatility, so an unusual drop in a quiet symbol outranks ordinary noise
  in a volatile one. At most 3 positions at 25% of equity each.
- **Exit:** +1.5% take-profit; or after 6 bars if the position is still
  down 1% or more (the bounce failed); or after 14 bars regardless.
  A symbol that just exited waits 4 bars before it can re-enter.
- **Final-window discipline:** no new entries after bar 54 of the 72-bar
  final, so every position can reach an exit instead of being flattened
  mid-trade. If the signal fires too rarely to clear the 8-trade guardrail,
  small $100 round trips late in the window complete the minimum.
- Orders cap slippage at 200 bps. No clock, environment, randomness, or
  network access: the same bars always produce the same orders.

## Layout

- `main.ts` — the strategy.
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim.
- `LICENSE` — MIT.
