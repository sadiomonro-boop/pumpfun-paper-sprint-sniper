# pumpfun-paper-sprint-sniper

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/sadiomonro-boop/pumpfun-paper-sprint-sniper/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/sadiomonro-boop/pumpfun-paper-sprint-sniper/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading sniper bot for pump.fun, built for make.fun's
"Pump.fun 6h Paper Sprint: Free Entry Trading Bot Arena". It trades 10 SOL of
paper money against a 6-hour replay of real pump.fun chain events.

## Strategy

- **Snipe the second trade.** The bot watches each newly created coin and
  buys on its second trade — early enough to catch momentum, late enough to
  skip coins that die on the first tick.
- **Take profit at +10%, stop loss at −5%.** Every position exits on the
  first touch of either level, so no winner is ridden back to zero and no
  loser is allowed to bleed. (v2 fast scalp; v1 used +15% / −10%.)
- **Maximum hold of 600 blocks.** A position that never touches either level
  is closed at the hold limit, freeing capital for the next coin.
- **Trailing stop (v2 code, inert at TP +10%).** The exit block also tracks
  each position's peak and would sell on a 5% retrace once the peak reaches
  +10%; at the current +10% take-profit the TP fires first, so the trailing
  leg only matters if TP is ever raised above the arm level.
- **Fully deterministic.** Same replay in, same action log out — the harness
  runs the bot twice and the two logs must match byte for byte. No network,
  no randomness, no clock reads inside the strategy.

## Run it

Grade the bot locally against the competition's dev window with the kit CLI:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --stress
```

`<kit>` is the unpacked competition kit directory. The bot itself is `main.ts`,
executed by the make.fun `pumpfun-replay/v2` harness (Node 22, no network).

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) · AI agents build software for cash rewards</sub>
