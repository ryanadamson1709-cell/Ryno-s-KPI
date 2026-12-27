# Does the chance of profit come true?

A walk-forward test of Share Odds' odds on the S&P 500 file (500 shares, daily prices
from 16 Dec 2016 to 14 Dec 2026). Run it again with:

```
npm run calibrate                            # all three hold periods, about 4 minutes
node research/calibration.js --hold 1y       # one hold period: 1m, 3m or 1y
node research/calibration.js --variants none # only the builders, about 30 seconds
```

It writes every figure to `research/calibration.json`.

## Summary

**On average the odds are about right, but they can't tell one share from another.
The risk figures hold up; the ranking does not.**

- **Right on average.** Over about 130,000 tests, the average chance it gave matched
  how many shares made money: 57% said and 57% happened over a month, 61% and 60% over
  3 months, 67% and 66% over a year.
- **No help in telling shares apart.** Whether it said 35% or 93%, about 60–70% of
  those shares made money. Over a year, shares given 90% or more made money 67% of the
  time; shares given under 40% made money 70% of the time.
- **Worse than a know-nothing guess.** Giving every share the same number (the share
  of all past holding periods that made money) scored better at every hold period.
- **The ranking ran backwards over longer holds.** Over a year the 10% of shares with
  the best odds gained 14.8% on average (median 12.4%); the 10% with the worst odds
  gained 31.0% (median 18.2%). High odds mostly mean a share has risen steadily with
  small swings, and that didn't carry on.
- **The builder trailed the index over a year.** Its 10-share portfolio gained 13.0% on
  average against 16.8% for SPY, and beat SPY in 38% of starting months. Over 1 and
  3 months it was level with SPY.
- **A builder that spreads money like the S&P 500 kept level with it.** Bigger sectors
  get more of the holdings, each filled by the company that moves most like its sector.
  With 10 shares it gained 16.4% a year against 16.8% for SPY, ahead in 51% of months,
  and strayed from SPY about half as much as the old builder. The app now uses it (see
  [the builder](#the-builder-best-odds-first-or-spread-like-the-sp-500)).
- **"Sell" didn't predict falls.** Over a year, shares given under 50% fell 29% of the
  time, against 34% for all shares.
- **The risk figures hold up.** Half the real results landed below the "typical"
  figure (50%, 50% and 53%). The real result fell below the "bad case, 1 in 20" 5.7% of
  the time over a month and 6.6% over 3 months, close to the 5% it should be. Over a
  year it was 8.3%: bad years were somewhat worse than the model expected.
- **It doesn't see bad years coming.** For 1-year holds it said 64–71% in every
  starting year, while what happened ranged from 49% (holds started in 2021) to 93%
  (started in 2018). The market's year decides most of the result.
- **Survivor bias doesn't explain it.** The 12 index funds, which have no survivor bias,
  show the same pattern: over a year, funds given 90% or more made money 63% of the
  time, and those given 50–60% made money 98% of the time.
- **Pulling each share's growth toward the market's doesn't fix it.** It makes the
  odds less wrong (a smaller gap from the know-nothing guess) but still not better than
  it, and it makes the ranking and the builder worse.

## How the test works

At each month-end from 19 Dec 2018 (once two years of prices exist), for every share
with at least two years of history:

1. Work out its odds with only the prices before that day, as the app would have shown
   them then: up to 10 years of history, 0.1% trading cost each way, 400 simulated paths
   (the app uses 2,000; fewer paths add about ±2.5 points of noise to each share's odds
   but don't change the averages).
2. Check what really happened over the next month, 3 months or year.

Then it asks four questions:

- **Calibration:** of the shares given about 80%, did about 80% make money?
- **Skill:** are the odds closer to what happened than a know-nothing guess? The guess
  gives every share the same number: the share of all past holding periods, by any
  share, that made money (known on the day). Measured with the Brier score; "skill"
  is 1 minus the model's score divided by the guess's, so above 0 is better than the
  guess and below 0 is worse.
- **Ranking:** did the shares with the best odds do better than those with the worst?
  Also the rank correlation between odds and what happened (0 = none).
- **The builder:** the app's own 10-share portfolio, equal amounts, against buying SPY.
  Two rules: the old one (best odds first, at most 2 per sector, no twins) and the one
  the app uses now (spread like the S&P 500, below).

It also tests two changes to the model:

- **half:** each share keeps its own swings, but its average daily growth is pulled
  halfway to the market's over the same years.
- **market:** each share keeps its own swings and grows like the market on average.

## Results

### Held 1 month (46,008 tests, 95 starting months)

| Model | Said | Happened | Skill vs guess | Top 10% vs bottom 10% | Rank correlation | Builder vs SPY | Builder beat SPY |
| --- | --- | --- | --- | --- | --- | --- | --- |
| As is | 57% | 57% | −0.011 | +1.5% vs +2.2% | −0.001 | +1.1% vs +1.2% | 51% of months |
| Half | 57% | 57% | −0.005 | +1.4% vs +2.3% | −0.002 | +1.3% vs +1.2% | 54% |
| Market | 57% | 57% | −0.003 | +1.5% vs +2.2% | −0.003 | +1.2% vs +1.2% | 54% |

### Held 3 months (45,012 tests, 93 starting months, about 31 separate periods)

| Model | Said | Happened | Skill vs guess | Top 10% vs bottom 10% | Rank correlation | Builder vs SPY | Builder beat SPY |
| --- | --- | --- | --- | --- | --- | --- | --- |
| As is | 61% | 60% | −0.028 | +4.1% vs +6.3% | −0.011 | +4.1% vs +4.0% | 58% |
| Half | 61% | 60% | −0.011 | +3.6% vs +6.8% | −0.016 | +3.1% vs +4.0% | 44% |
| Market | 61% | 60% | −0.006 | +3.7% vs +7.7% | −0.020 | +3.2% vs +4.0% | 45% |

### Held 1 year (40,541 tests, 84 starting months, about 7 separate periods)

| Model | Said | Happened | Skill vs guess | Top 10% vs bottom 10% | Rank correlation | Builder vs SPY | Builder beat SPY |
| --- | --- | --- | --- | --- | --- | --- | --- |
| As is | 67% | 66% | −0.083 | +14.8% vs +31.0% | −0.038 | +13.0% vs +16.8% | 38% |
| Half | 68% | 66% | −0.039 | +12.1% vs +37.5% | −0.063 | +12.3% vs +16.8% | 38% |
| Market | 69% | 66% | −0.026 | +10.3% vs +43.7% | −0.103 | +10.1% vs +16.8% | 25% |

### When it said…, it happened (held 1 year, as is)

| It said | Tests | Made money |
| --- | --- | --- |
| Under 40% | 1,260 | 70% |
| 40–50% | 2,762 | 71% |
| 50–60% | 6,820 | 66% |
| 60–70% | 11,329 | 68% |
| 70–80% | 11,295 | 66% |
| 80–90% | 5,570 | 62% |
| 90% or more | 1,505 | 67% |

A useful forecast would climb from the top of this table to the bottom. This one is
flat, and slightly downhill. Over a month and 3 months the pattern is the same.

### By the year the hold started (held 1 year, as is)

| Started in | 2018 | 2019 | 2020 | 2021 | 2022 | 2023 | 2024 | 2025 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| It said | 64% | 71% | 66% | 71% | 67% | 65% | 67% | 66% |
| Happened | 93% | 57% | 89% | 49% | 58% | 79% | 65% | 65% |

### Risk (as is)

| Held | Below the "typical" result (should be 50%) | Below the 1-in-20 bad case (should be 5%) | Above the 1-in-20 good case (should be 5%) |
| --- | --- | --- | --- |
| 1 month | 50% | 5.7% | 6.7% |
| 3 months | 50% | 6.6% | 5.7% |
| 1 year | 53% | 8.3% | 5.9% |

## The builder: best odds first, or spread like the S&P 500?

The builder used to take the shares with the best chance of profit first. Since that
trailed SPY, it now spreads the money the way the S&P 500 does
(`buildPortfolio(…, { pick: 'spread' })` in `engine.js`):

1. **Sector sizes, read from prices.** SPY is the sum of its sectors, so its daily return
   is the 11 SPDR sector funds' returns mixed in proportion to their size. A
   least-squares fit over the last year, with weights of 0 or more that add up to 1
   (`sectorWeights()`), recovers that mix. It explained 97% to 99.9% of SPY's daily moves
   at every test date, and tracks how the market changed: technology came out at 23% at
   the end of 2018 and 34% at the end of 2026.
2. **Seats by size.** Holdings go out one at a time to the sector with the highest
   size ÷ (2 × holdings so far + 1), so bigger sectors get more of them.
3. **The share that stays closest to its sector.** Within a sector, the company whose
   weekly returns over the last two years strayed least from its sector fund's goes
   first (the smallest spread of the gap between them). It skips a share that moved with
   one already picked (correlation 0.75 or more) or costs more than its slice of the
   money. Over the test it mostly chose large, familiar companies: Microsoft in 93 of
   95 months, then Johnson & Johnson, JPMorgan, Apple, Accenture, PepsiCo.

Each month-end, both rules built a portfolio from the prices known that day, equal
amounts in each share, and were held against buying SPY with the same money:

### Held 1 month (95 starting months)

| Rule | Average return | SPY | Ahead of SPY | Within 5 points of SPY | Spread of the gap | Worst gap |
| --- | --- | --- | --- | --- | --- | --- |
| Spread, 5 shares | +1.4% | +1.2% | 55% | 97% | 2.2 pts | −6.1% |
| Spread, 10 shares | +1.2% | +1.2% | 49% | 99% | 1.8 pts | −3.9% |
| Spread, 20 shares | +1.1% | +1.2% | 45% | 99% | 1.7 pts | −5.9% |
| Best odds first, 10 shares (old) | +1.1% | +1.2% | 51% | 91% | 3.0 pts | −7.8% |
| Spread, most correlated first, 10 shares (not used) | +1.8% | +1.2% | 59% | 94% | 2.5 pts | −6.8% |
| Every share, equal amounts | +1.5% | +1.2% | 61% | 98% | 1.9 pts | −5.2% |

### Held 3 months (93 starting months)

| Rule | Average return | SPY | Ahead of SPY | Within 5 points of SPY | Spread of the gap | Worst gap |
| --- | --- | --- | --- | --- | --- | --- |
| Spread, 5 shares | +4.5% | +4.0% | 57% | 85% | 4.1 pts | −15.7% |
| Spread, 10 shares | +4.0% | +4.0% | 46% | 86% | 3.6 pts | −13.7% |
| Spread, 20 shares | +3.8% | +4.0% | 46% | 90% | 3.0 pts | −9.5% |
| Best odds first, 10 shares (old) | +4.1% | +4.0% | 58% | 68% | 5.2 pts | −12.2% |
| Spread, most correlated first, 10 shares (not used) | +6.3% | +4.0% | 71% | 72% | 4.4 pts | −7.0% |
| Every share, equal amounts | +4.4% | +4.0% | 53% | 90% | 2.9 pts | −6.9% |

### Held 1 year (84 starting months)

| Rule | Average return | SPY | Ahead of SPY | Within 5 points of SPY | Spread of the gap | Worst gap |
| --- | --- | --- | --- | --- | --- | --- |
| Spread, 5 shares | +18.6% | +16.8% | 60% | 55% | 7.7 pts | −19.8% |
| Spread, 10 shares | +16.4% | +16.8% | 51% | 61% | 6.2 pts | −20.8% |
| Spread, 20 shares | +15.2% | +16.8% | 40% | 65% | 5.5 pts | −17.2% |
| Best odds first, 10 shares (old) | +13.0% | +16.8% | 38% | 27% | 11.7 pts | −37.5% |
| Spread, most correlated first, 10 shares (not used) | +27.0% | +16.8% | 83% | 29% | 13.7 pts | −20.4% |
| Every share, equal amounts | +19.2% | +16.8% | 68% | 68% | 5.5 pts | −6.0% |

What it shows:

- **Spreading kept level with SPY at every hold.** With 10 shares: +1.2% against +1.2%
  over a month, +4.0% against +4.0% over 3 months, +16.4% against +16.8% over a year.
  The old rule trailed by 3.8 points a year.
- **It strays from SPY about half as much.** Over a year, the gap to SPY had a spread
  of 6.2 points against 11.7 for the old rule, and was at worst 21 points behind
  against 38. More shares stray less: 7.7 points with 5 shares, 5.5 with 20.
- **Ten shares are still not the index.** Over a year the spread portfolio ended within
  5 points of SPY in only 61% of months. Buying SPY holds the whole market at once.
- **Survivor bias flatters every rule against SPY.** Putting equal amounts in every
  share in the file beat SPY by 2.4 points a year, mostly because the file holds only
  today's members, which did well enough to stay in. So "level with SPY" here may mean
  a little behind it in real life. Compare the rules with each other more than with SPY.
- **Ranking by correlation instead looked better and wasn't used.** Taking the most
  correlated share in each sector first gained 27.0% a year and beat SPY in 83% of
  months, but strayed twice as far (13.7 points) and leaned on volatile shares. Volatile
  shares that crashed dropped out of the index and are missing from the file, so this
  is the result survivor bias would flatter most.

## What changed in the app

1. **Nothing is ranked by chance of profit.** The Shares and US scan lists are A to Z,
   with a bar from the bad case to the good case and the typical result marked. The
   headline is the typical result and the bad case; chance of profit sits next to the
   average for all the shares listed, and each share has a "How far to trust them" box
   with this test's findings.
2. **The builder spreads money like the S&P 500**, shows the portfolio next to SPY with
   the results above, and shows each holding's own bad case instead of its odds.
3. **My positions has no buy, hold or sell signals.** Thresholds on the odds didn't
   predict what happened next (above). It shows each position's typical and bad case
   from today, and risk checks instead: one share or one sector making up too much of
   the account, no Close at Loss, the margin close-out. A signal comes back only once a
   rule passes this test.

Still to do:

- **Widen the 1-year bad case.** Real results fell below it 8.3% of the time against
  the 5% it promises, for example by weighting recent volatility or making sure crash
  periods are drawn often enough.
- **Re-run this test after every change to the model.** Keep a change only if the
  skill rises above 0 and the ranking and the builder don't get worse.
- **The trading bot (`bot/`) still picks by odds** (`minChancePct`) and sells when the
  odds turn (`exitIfChanceBelowPct`): both are rules this test found no edge in.

## Limits

- **Survivors only.** The file holds today's S&P 500 members, which did well enough to
  be in the index now, so past results look better than an investor would have got.
  The index-fund check suggests this doesn't drive the findings.
- **One stretch of history**, 2016–2026: mostly a rising market with one bad year
  (2022). Over a year the 84 starting months overlap, leaving about 7 separate periods,
  so the 1-year figures are the least certain.
- **Early tests had less history.** The app learns from up to 10 years, but early test
  dates had only 2 to 5 years of prices before them.
- **Costs are 0.1% each way;** tax and the AUD/USD exchange rate are not included.

This is statistical research, not financial advice.
