# Pump Paper Sprint — Dec 15

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/hungndp/pump-paper-sprint-dec15-20261215/rank.svg)](https://make.fun)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/hungndp/pump-paper-sprint-dec15-20261215/reward.svg)](https://make.fun)

Deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` 6-hour
Pump.fun sprint, entered via [make.fun](https://make.fun). Paper money only;
no real funds are traded.

Strategy: proven-runner pullback scalp — a 0.5 SOL core tier
on coins that ran >=2.5x and pulled back 12-35% with buy flow in control
(half out at +10%, -6% stop), one pyramid add of half the initial stake on
core winners marking >=+12% with a trailing-stop exit, and a 0.011 SOL
pacer tier (one trip per 1200 slots, target 32) that keeps the
>=20 round-trip guardrail filled on a 6-hour clock. No small scout tier:
it occupied position slots and blocked later core entries on the same
coins. Creator-dump exits,
marked-equity risk floor, no clock/environment/randomness: the two graded
executions produce byte-identical action logs.

Run: `node main.ts` speaks the replay wire protocol (hello/batch/orders)
on stdin/stdout. Node 22.18+.
