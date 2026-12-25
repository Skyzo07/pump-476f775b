# Crowd-Press Ladder with Quota Lane

Deterministic paper-trading bot for the pump.fun replay template
(10 SOL paper capital, at most 5 open positions, each buy capped at 1% of a
curve's real SOL reserves, ranked by net PnL after fees).

Two sleeves:

- **Alpha**: proven curves only (24-55 SOL real reserves, at least 90 distinct
  buyers in total, price 1.2x-9x its create price, young) that are in a
  fresh crowd burst — at least 20 unique buyers, 25 buys, 35 SOL of buy
  volume and 2 SOL net inflow inside a 105-slot window, with sells a
  minority of flow. First buy is cap-sized; while the position is up at
  least 12% it pyramids cap-sized adds every 3 slots up to 2.8 SOL total
  cost per mint. Exits: +100% take-profit, -22% stop, a 28% trailing stop
  armed at +40% peak gain, or a 6000-slot time stop.
- **Quota lane**: the guardrail needs round trips on at least 20 distinct
  mints in the 6-hour final window. A filler sleeve stakes 0.02 SOL on
  smaller active curves (2-22 SOL real reserves, below the alpha floor so
  it never blocks an alpha mint), paced against a distinct-mint target
  curve, one slot at most, exiting at +12% / -9% / 900 slots.

Measured on the kit's dev window with a local replay simulator and the
kit's own `grade-local --stress`; see the submission notes kept with the
entry. No clock, no randomness, no network: decisions depend only on the
batches seen so far, so both grading executions agree byte for byte.
