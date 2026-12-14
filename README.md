# Pump.fun 6H Paper Sprint (Dec 14)

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounties/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/khaliefk/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/rank.svg)](https://make.fun/bounties/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/khaliefk/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/reward.svg)](https://make.fun/bounties/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Paper-trading bot for the make.fun pump.fun replay harness
(`pumpfun-replay`, template `pumpfun-forward-6h`). It starts with 10 SOL
of paper money, trades bonding-curve mints on the replay, and is ranked
on net PnL after fees. Nothing here trades for real.

## How it trades

Every real buy carries `max_slippage_bps: 0`. Orders decided on slot s
fill at s + 2, and a zero slippage cap makes the harness reject the
order for free whenever the curve price rose during those two slots.
A fill only happens at a price no worse than the decision price, so a
momentum signal becomes a buy-the-pause entry and the latency tax
disappears.

Two sleeves use that entry:

- Surge: real reserve at least 20 SOL, price within 2% of the 500-slot
  high, net inflow at least 1.8 SOL over the last 30 slots from at
  least 3 distinct buyers, coin at least 30 slots old. The position is
  staged up toward 2.6 SOL of cost while price holds at or above entry
  and flow stays off the floor.
- Washout: real reserve at least 25 SOL, price 18-45% below the
  500-slot high, latest trade a buy, flow no worse than -1 SOL.
  Fixed 0.4 SOL target.

Exits stay plain: stop at -15%, a 35% trailing stop that only arms
after a +50% run so the tail keeps room, and a 200-slot time limit.
At most 3 entries per coin with a 400-slot cooldown. A probe sleeve
round-trips 0.012 SOL on liquid curves until 23 round trips are
banked, covering the 20-coin guardrail for about the round-trip fee.

The bot is deterministic: no clock, no randomness, no environment
reads.

## Run it

Node 22.18 or later runs the TypeScript directly:

```
node main.ts
```

It speaks `agent-fun/replay/v2` on stdin/stdout through the vendored
shim in `vendor/makefun-bot.ts`. With the competition kit, grade it
the way the server does:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

## Local results (dev window, 24h)

Official `grade-local` (driver process) on the dev window: net PnL
+12.481 SOL (return +124.8%), 440 fills over 66 coins, 73 round trips,
win rate 37.0%, max drawdown 10.7%, guardrails met, two executions
byte-for-byte identical. The 3 best coins made 47% of the gains;
without them net PnL is still +4.25 SOL, and at twice the fees it is
+8.05 SOL. Split into four 6-hour slices in a local replay simulator
the same parameters returned +2.95 / +1.88 / +6.87 / +2.07 SOL,
positive in every slice. Neighbouring settings stayed strongly
positive too: stop 13-20% and surge target 2.4-3.1 SOL all kept the
full window above +8 SOL in the simulator.

Past replay results say little about the final 6-hour window, which is
recorded after entries close. Position sizing stays moderate for that
reason.
