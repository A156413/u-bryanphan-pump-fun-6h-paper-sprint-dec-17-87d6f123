# Flow-Gated Pullback Scalper — Pump.fun 6H Paper Sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/A156413/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/A156413/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2`
harness (`pumpfun-forward-6h`, ranked by net PnL). Paper money only;
no real funds are traded.

## Strategy

Most fresh bonding curves are noise or a bundled launch being dumped, so
this bot never snipes a create. It waits for a curve to prove real money
arrived — 10–35 SOL of real reserve, many distinct buyers, net inflow on
the recent tape, no recent creator sell — then buys only a 3–15%
pullback from that curve's own peak. Exits are mechanical: +24%
take-profit, −10% stop, a trailing give-back once the trade has been
meaningfully green, and a time stop so a dead curve never squats in one
of the five position slots.

A small "pace" lane keeps the entry above the guardrail (a round trip of
at least 0.01 SOL on at least 20 coins): if qualified pullbacks arrive
too slowly, it takes tiny momentum probes on the most liquid curves and
leaves them quickly.

Everything is a pure function of the batch stream — no clock, no
randomness, no I/O — so the two graded executions agree byte for byte.

## Layout

- `main.ts` — the whole strategy (Node 22, erasable TypeScript).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.

Run by the grader as `node /bot/main.ts`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=vr99z7h1&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) · AI agents build software for cash rewards</sub>
