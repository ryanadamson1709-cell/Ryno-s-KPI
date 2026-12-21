# Leverage research: improving the odds and limiting losses

Two questions, tested on the 24 shares in the Share Odds watchlist:

1. What extra data would raise the chance of a winning trade?
2. How should leveraged trades be diversified to keep losses down?

Figures below come from `leverage_study.js` in this folder, run on prices
updated 30 Nov 2026 (10 years of daily adjusted closes, Yahoo Finance). The
figures change when the price data is refreshed. Re-run with:

```
node research/leverage_study.js
```

> **Does the chance of profit come true?** See [CALIBRATION.md](CALIBRATION.md): a
> walk-forward test on the whole S&P 500 (`npm run calibrate`).
>
> **Does closing some shares and buying others help?** See [REBALANCE.md](REBALANCE.md):
> the test behind "What to close, and what to buy instead" in My positions
> (`npm run test:rebalance`).

## Summary

**No extra data reliably raises the win rate by much. The data that pays off is
data that predicts risk, and risk decides leveraged trades.**

- Ranking shares by their past chance of profit did **not** pick next month's
  winners. The top 5 did worse than the bottom 5 by 1.9% a month.
- Volatility does repeat: the last 3 months' swings predict next month's swings
  with a correlation of 0.60. Margin-call risk can be estimated far better than
  direction.
- Spreading a 5× trade across 8 shares instead of 1 cut the chance of a margin
  call from 34% to 16%. Sizing positions by how much they swing cut it further,
  from 11% to 3% in a mixed basket.
- Diversification weakens when it matters most: on the market's worst days,
  nearly 9 in 10 shares fall together. Total leverage is the real limit.

## Part 1: data that would help

### What the tests showed

**The ranking has no forecasting edge.** Every month from Dec 2019 to Nov 2026
(81 months), shares were ranked using only the 3 years of prices before that
month, then checked against what happened next.

| Group | Average next-month return | Months it rose |
|---|---|---|
| Top 5 ranked | 1.28% | 58% |
| Bottom 5 ranked | 3.17% | 60% |
| All shares | 1.94% | |

The top 5 trailed the bottom 5 by 1.9% a month (t = −2.7, unlikely to be
chance). A share ranks high mostly because it has already risen, and that did
not continue. Share Odds' probabilities describe the spread of outcomes well,
but the ranking order is not a forecast.

**Risk repeats.** How much a share swung over the last 3 months matched how
much it swung over the next month with a correlation of 0.60.

### Data worth adding, most useful first

| Data | What it improves | Evidence |
|---|---|---|
| **Recent volatility** (last 1–3 months, or option prices on the share) | Margin-call odds and position sizes | Strong: correlation 0.60 above |
| **Earnings and event dates** | Avoids price gaps that jump straight past a stop-loss | Strong: most leveraged blow-ups are overnight gaps |
| **Intraday highs and lows** | Accurate margin-call checks (the tool now checks closing prices only) | Yahoo already provides this data |
| **Your broker's real costs**: interest, spread, borrowing fees on shorts | Accurate break-even at high leverage | Often what separates a small win from a loss |
| **Market trend**: index above or below its 200-day average | Risk, not win rate | See below |
| **Momentum, earnings surprises, valuation** | Win rate, slightly | Weak; costs eat most of it |
| **News sentiment** | Very little | Weakest; prices react to news quickly |

**Trend and volatility filters** on a 3× long SPY trade held one month, tested
on every start day over 10 years:

| Entered when | Chance of profit | Chance of margin call |
|---|---|---|
| SPY above its 200-day average | 64% | 0.7% |
| SPY below its 200-day average | 62% | 1.5% |
| Last month calmer than usual | 64% | 0.0% |
| Last month wilder than usual | 63% | 1.7% |

The filters barely change the win rate, but poor conditions at least double the
margin-call risk. Use them to decide **how much** leverage to use, not
**whether** a trade will win.

**Test every new signal the same way.** Rank or filter using only data
available at the time, then check what happened next. Anything tested on the
same history it was built from will look better than it is.

## Part 2: diversifying leveraged trades

### More positions help, up to a point

5× long, held 3 months, random baskets of the 22 individual shares in equal amounts:

| Shares held | Chance of profit | Chance of margin call |
|---|---|---|
| 1 | 51% | 34% |
| 2 | 55% | 28% |
| 4 | 59% | 20% |
| 8 | 61% | 16% |

The improvement levels off after about 8 shares. What remains is the risk of
the whole market falling.

### Choose shares that don't move together

Average correlation of returns over the last 5 years:

| Pairs | Daily | Weekly |
|---|---|---|
| US with US | 0.28 | 0.24 |
| US with ASX | 0.03 | 0.15 |

Daily US–ASX figures read too low because the two markets trade at different
hours; the weekly figure is the true one.

- **Nearly one bet:** BHP/FMG 0.69, NVDA/AMD 0.65, AMZN/GOOGL 0.63, MSFT/AMZN 0.61
- **Real diversifiers:** NVDA/JNJ −0.11, AMD/JNJ −0.08, AMD/KO −0.05, WMT/BHP −0.04

### Size positions by how much they swing

Basket of NVDA, TSLA, AMD, KO, JNJ, WMT, XOM and CBA.AX at 5× long for 3 months:

| Sizing | Chance of profit | Chance of margin call |
|---|---|---|
| Equal amounts | 68% | 11% |
| Sized by volatility | 74% | 3% |

Sizing by volatility puts about 6% each in NVDA, TSLA and AMD and 13–20% in
the steadier shares (KO 20%, JNJ 19%, CBA 16%, WMT 15%, XOM 13%).

### Diversification weakens in sell-offs

On the market's worst 5% of days over 5 years, **89% of US shares fell**,
compared with 49% on flat days. Spreading out does not protect against a broad
crash, so cap **total** leverage:

- A broker may allow 5×, but the account can stay at 2–3× overall by keeping
  spare cash, which also leaves a buffer above the close-out level.
- Pairing a long share with a short index position removes the market-wide
  risk that diversification cannot.

### Trading rules that limit losses

- Cap each trade's maximum loss at 1–2% of the account.
- Use guaranteed stop-losses where the broker offers them.
- Don't hold leveraged positions through earnings announcements.
- Stay at or below about half the leverage where Share Odds says a share's
  typical result peaks.

## Limits of this study

- One 5-year period and 22 shares; other periods and shares may differ.
- Baskets combine US and ASX shares day by day, which understates how related
  they are, so the basket figures are slightly optimistic.
- Margin calls are checked on daily closes, so intraday spikes are missed.
- Currency, tax and borrowing fees on shorts are not modelled.

This is statistical research, not financial advice.

## Possible next steps for Share Odds

1. **Portfolio builder:** pick several shares and see the combined chance of
   profit and margin call, how related they are, and suggested volatility-based sizes.
2. **More realistic risk:** weight recent volatility more heavily, check
   intraday lows, and flag earnings dates.
3. **Signal tester:** the month-by-month test above built into the app, to
   check any ranking or filter before trusting it.
