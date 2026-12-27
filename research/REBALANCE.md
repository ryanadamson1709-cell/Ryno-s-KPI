# What to close, and what to buy instead: does it help?

My positions has a section that suggests which shares to close or trim and what to buy
with the money. This is the test of that rule on past prices, run before it went into the
app.

```
npm run test:rebalance            about 30 seconds
```

The script is [`rebalance.js`](rebalance.js). Its output is in
[`rebalance.json`](rebalance.json).

## The short answer

**It doesn't find shares that will earn more. Nothing in Share Odds can:**
[the accuracy test](CALIBRATION.md) found the odds can't tell winners from losers.

**What the rule changes is how much one share or one sector decides your result.**
Over a year, against holding a small portfolio as it was:

- **The typical result rose**, from +14.2% to +17.3%. That is the median, the middle
  outcome.
- **The bad case halved**, from −20.4% to −11.0%. The bad case is the outcome 1 in 20
  portfolios did worse than.
- **Fewer portfolios lost money**: 16% instead of 26%. Falls of 20% or more went from
  5% to 1%.
- **The average fell a little**, from +19.4% to +18.0%. A few concentrated portfolios
  caught a huge winner, and that pulls the average up. Part of that is survivor bias,
  explained below.
- **The rebalanced portfolio finished ahead only 53% of the time.** Half the time,
  holding on would have done better. The gain is in how wide the range is, not in a
  better pick.

**The rebalanced portfolio behaved much like SPY**: a 17.5% median and a −11.6% bad case
for the fund. Buying SPY itself gets about the same in one trade.

## How the test works

1. **Make random portfolios.** At each month-end from December 2018 to October 2026, the
   script makes 50 random small portfolios. Each holds 3 to 6 shares from the S&P 500 file,
   in uneven amounts, worth 20,000 in total. That is the way many people hold shares: a
   few companies, one or two of them big.
2. **Suggest trades, as the app would that day.** Using only prices known then, it runs
   the rule My positions uses (`rebalance()` in `engine.js`):
   - **Sectors.** 10 holdings are split across sectors in line with each sector's size in
     SPY. The sizes are worked out from how SPY moved with the 11 sector funds over the
     past year.
   - **What you keep.** In each sector, your biggest holdings keep its places. The rest are
     closed.
   - **Sizing.** A holding you keep is trimmed or topped up to an equal slice, unless it is
     already within a quarter of one.
   - **What you buy.** Each empty place is filled with the company that moved most like its
     sector's fund over two years. It skips a share that moves with one you keep, or that
     costs more than a slice.
   - **Cost.** Trading costs 0.1% each way, and buying never spends more than the selling
     freed.
3. **Check what really happened.** Both versions are followed over the next month,
   3 months and year, alongside SPY.

## Results

### All portfolios

| Held | Tests | Version | Average | Typical (median) | Bad case (1 in 20) | Worst | Lost money | Fell 20%+ | Within 5 pts of SPY |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 month | 4,750 | As held | +1.7% | +1.8% | −9.3% | −61.3% | 37% | 1% | 70% |
| | | Rebalanced | +1.4% | +1.9% | −5.9% | −39.9% | 34% | 1% | 97% |
| | | SPY | +1.4% | +2.3% | −5.7% | −32.8% | 33% | 1% | – |
| 3 months | 4,650 | As held | +4.7% | +4.3% | −15.4% | −65.2% | 33% | 3% | 46% |
| | | Rebalanced | +4.3% | +4.9% | −10.3% | −39.1% | 24% | 1% | 85% |
| | | SPY | +4.2% | +4.7% | −10.0% | −29.8% | 20% | 1% | – |
| 1 year | 4,200 | As held | +19.4% | +14.2% | −20.4% | −49.4% | 26% | 5% | 21% |
| | | Rebalanced | +18.0% | +17.3% | −11.0% | −29.0% | 16% | 1% | 51% |
| | | SPY | +17.0% | +17.5% | −11.6% | −18.5% | 17% | 0% | – |

Rebalanced ended ahead of as held 49% of the time over a month, 50% over 3 months and 53%
over a year.

### Only the portfolios My positions would flag

These are the portfolios with one share at 40% or more, or one sector at 60% or more. They
are 3 in 4 of all the portfolios tested.

| Held | Tests | Version | Average | Typical (median) | Bad case (1 in 20) | Lost money |
| --- | --- | --- | --- | --- | --- | --- |
| 1 year | 3,203 | As held | +19.6% | +13.7% | −21.5% | 26% |
| | | Rebalanced | +18.1% | +17.3% | −10.5% | 16% |
| | | SPY | +17.1% | +17.5% | −11.6% | 17% |

Portfolios that were already spread out gained less from rebalancing: over a year, the
typical result went from +15.2% to +17.2%, and the bad case from −17.5% to −12.3%.

## Why the typical result rises and the average doesn't

- **A narrower range helps the middle.** A portfolio that swings less is hurt less by
  big falls: a 50% fall needs a 100% rise to get back. So with the same average, a
  narrower range leaves the middle outcome higher.
- **A few big winners pull the average up.** A concentrated portfolio sometimes holds a
  share that doubles or triples, and those rare cases lift its average. The test can only
  pick from companies in the S&P 500 today, so every share it holds survived to now. The
  companies that crashed and dropped out of the index can't be picked, so lucky
  portfolios are over-represented. The accuracy test found the same thing: holding every
  share in the file equally beat SPY by 2.4 points a year, which SPY itself couldn't do.

## Limits

- **Survivors only.** The file holds today's S&P 500 members only (see above). This
  flatters holding a few shares more than it flatters spreading out.
- **One stretch of history.** The test covers 2018 to 2026, which has about 7 separate
  years. The year-long periods overlap, so the results are less certain than 4,200 tests
  sounds.
- **A lot of trading.** On average the rule traded 74% of the money. The test charges
  0.1% each way. It doesn't charge tax: selling a gain can mean capital gains tax, which
  could outweigh the benefit.
- **Random portfolios aren't yours.** Yours may already be spread out (less to gain) or
  held for reasons this can't see.
- **Leverage, shorts and overnight funding aren't tested.** The section in My positions
  leaves sell positions alone.

These are frequencies from past prices, not a forecast or advice.
