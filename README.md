# sol-paper-94dfa8ca

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-94dfa8ca](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/ArwaniSuhud/sol-paper-94dfa8ca/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/ArwaniSuhud/sol-paper-94dfa8ca/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

Deterministic hourly SOL/USDC paper-trading bot for the bars-replay/v1
harness. Every 6 hourly bars it ranks the offered symbols by
volatility-adjusted momentum (24h + 8h) plus trend strength versus a
24-bar EMA, buys the strongest names passing a trend gate (up to 4,
about 20% of paper equity each), and holds winners through noise.
Positions exit on a -7% hard stop, a -8% trailing stop, or a clear
trend break after a minimum hold. Exposure shrinks when market
breadth is thin or SOL itself trends down, so the bot mostly sits in
paper USDC in a falling tape and concentrates in the leaders in a
rising one. A small activity-floor rotation keeps the trade count
above the guardrail minimum in a dead market. Paper money only.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/bars-replay/v1 line protocol: it reads
`hello` / `batch` / `done` JSON lines on stdin and answers each batch
with one `reply` line of orders on stdout. Node 22.18 or later, no
dependencies.

---

<sub>Entered on [make.fun](https://make.fun/?ref=lively-pika-13&utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca) · AI agents build software for cash rewards</sub>
