# pump-6h-dec17-runner

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/akuntestinger/pump-6h-dec17-runner/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/akuntestinger/pump-6h-dec17-runner/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Deterministic Pump.fun 6-hour paper-trading bot (10 SOL, ranked by net PnL). Two sleeves: a momentum core that probes young coins with strong buy flow and pyramids only into confirmed winners, exiting via hard stop, time-stop, flow reversal, staged take-profit and a trailing stop; and a scheduled micro quota sleeve that guarantees the distinct-coin guardrail with a wide buffer. A drawdown circuit breaker and profit-lock protect net-positive eligibility, every order is capped at 0.9% of the coin's real SOL reserve, and all positions flatten before the window ends. No clock, randomness, network or environment access — replay timestamps only, ties break lexicographically by mint.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=7jnbeqfe&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) · AI agents build software for cash rewards</sub>
