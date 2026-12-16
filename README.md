# Share Odds

Odds for everyday investors. For each share in a watchlist it answers three
questions, learned from that share's own price history:

1. What is the chance it makes money over the time I plan to hold it (1 week to 5 years)?
2. What is the chance it beats simply buying the market index instead?
3. How do those odds change the longer I hold?

Leverage and short selling are available behind a switch for people who trade,
but they are off by default.

| Column | Meaning |
| --- | --- |
| Chance of profit | Share of 2,000 simulated paths that ended above the amount invested, after costs |
| Beat index | Chance it did better than buying the index fund on the same days (SPY for US shares, STW for ASX shares) |
| Typical | Median return |
| Bad case | The 1-in-20 worst result |
| Margin call | Only with leverage or shorting on: chance the broker closes the trade early |
| Past win | Same investment checked against every real holding period in the history |

Click a share to see its outcome spread, a chart of how its odds change with
holding time, and dollar figures for the amount invested. With leverage on, a
second chart shows how its odds change with leverage.

## Live prices

The odds are learned from daily closing prices, and on top of that the app
takes the **latest traded price** for every share (Yahoo Finance; some
exchanges are delayed 15–20 minutes). Each update fills in any days since the
last full download, re-runs every simulation and shows today's move next to
each price. The chip in the top bar reads **Live** with the time of the last
update.

- **On the website (GitHub Pages):** the workflow downloads live prices every
  15 minutes while markets are open (`scripts/live_quotes.py` writes
  `data/live.json`) and the open page checks for it every minute. Once a day it
  also saves the full 10-year history to the repo.
- **Inside Claude:** the page watches a shared record in its own storage and
  updates the moment new prices are written there. Claude writes them when
  asked, or on a schedule if you set one up.
- **In My positions (under Invest),** "Use live prices" sets each position's current
  price to the latest one.

Run `python3 scripts/live_quotes.py` to fetch them by hand.

## Adding any stock

The **Add any stock** card on the Shares tab takes any Yahoo Finance ticker
(`PLTR`, `WOW.AX`, `7974.T`, `VOD.L`...). The page itself can't download
prices, so:

- **Inside Claude,** ask in the chat ("Add WOW.AX to Share Odds"). Claude runs
  `python3 scripts/add_stocks.py WOW.AX`, which saves 10 years of prices to
  `data/extra/`, and writes them into the page's own storage. The stock then
  appears in every tab of the open page, with its market switched on. Live
  price refreshes include it too.
- **For the website,** run `python3 scripts/add_stocks.py WOW.AX --watchlist` and
  commit `watchlist.json`; the next workflow run includes it.

With a market-data connector connected in claude.ai (Twelve Data is
supported), the card searches the connector and adds the stock itself, live
prices refresh on their own, and each share gets a "Company and fundamentals"
section. See [CONNECTORS.md](CONNECTORS.md), which also explains how to add
another provider.

## US scan (the whole S&P 500)

The **US scan** tab runs the same odds for every share in the S&P 500 (about
500) and ranks them. Show the top 25, 50, 100 or all of them, filter by
sector, and sort by any column. It uses your settings: hold period, years to
learn from, and leverage if it's on. A full scan takes a few seconds in the
browser.

- **Sector odds**: each of the 11 sectors' own chance of making money, from
  its SPDR sector fund (XLK technology, XLF financials, XLE energy...), and how
  many of its shares made your list. Pick one to list only its shares.
- **When a share rises, these sectors rise too**: open a share to see, for
  every sector fund, how often it rose in the holding periods when that share
  rose, against how often it rose in general, and its average change in those
  periods. This is moving together, not cause and effect.
- **Shares in that sector**: the share's own sector (or any sector you pick
  above), ranked by chance of profit, with how often each rose when the chosen
  share did.
- **Full analysis** opens the share in the Shares tab, with charts, "always
  include in my portfolio" and a trade plan. With Twelve Data connected, the scan also shows each
  share's company facts.

Prices come from `scripts/fetch_universe.py`: 10 years of Yahoo Finance daily
closes for every member, its sector fund and SPY, with members and GICS
sectors from the open [datasets/s-and-p-500-companies](https://github.com/datasets/s-and-p-500-companies)
list. The file, `data/universe.json` (about 3.4 MB), stores daily returns
rounded to 0.01%, and is only loaded when the tab opens. It isn't committed:
the workflow rebuilds it each weekday for the website, and inside Claude you
ask "refresh the US scan". Shares listed for under a year are left out; those
with under 3 years of prices are marked, since their odds lean on one short
stretch.

Why not Twelve Data for the scan? Its free plan allows 800 requests a day,
8 a minute, so a 500-share download would take over an hour and most of a
day's allowance. Yahoo has no such limit; Twelve Data stays for live prices and
company facts on the shares you open.

## Trading bot (Alpaca, runs on your computer)

`bot/` holds a trading bot for US shares at Alpaca. It uses the same engine and S&P 500
data as the US scan:
- Once a day, near the close, it re-checks what it holds and ranks the S&P 500.
- It builds a whole portfolio from the money available in your account: 10 holdings by
  default, at most 2 per sector, sized for your hold period, with the portfolio's own
  odds worked out the same way as in the app's Invest tab.
- Every order goes through a risk gate built from your limits (`bot/limits.json`).
- It asks you, then buys with the stop loss and take profit attached at Alpaca.
- Every 15 minutes while the market is open, it watches the open trades.

It starts on a paper account. It has a kill switch (`npm run bot:kill`) and a weekly
report of how its odds held up. Set-up and every setting: [bot/README.md](bot/README.md).

```
npm run bot -- scan        # the portfolio it would build, places nothing (no keys needed)
npm run bot:loop           # run it
```

## Markets

Switch markets on and off with the **Markets** buttons on the page (US and
Australia are on to start). Each share is compared with an index fund for its
own market:

| Market | Yahoo suffix | Example | Index fund it's compared with |
| --- | --- | --- | --- |
| US | none | `AAPL` | SPY (S&P 500) |
| Australia | `.AX` | `BHP.AX` | STW.AX (ASX 200) |
| New Zealand | `.NZ` | `FPH.NZ` | FNZ.NZ (NZX 50) |
| UK | `.L` | `AZN.L` | ISF.L (FTSE 100) |
| Germany | `.DE` | `SAP.DE` | EXS1.DE (DAX) |
| Canada | `.TO` | `RY.TO` | XIU.TO (TSX 60) |
| Japan | `.T` | `7203.T` | 1306.T (TOPIX) |
| Hong Kong | `.HK` | `0700.HK` | 2800.HK (Hang Seng) |

Returns are in each share's own currency; exchange-rate moves are not included.
Shares from other Yahoo markets (for example `.PA` for Paris) can be added to
the watchlist too; they show up as their own market, without an index to beat.
To give a new market an index, add it to `MARKETS` in `scripts/fetch_prices.py`.

## Invest: build a portfolio from your money

The **Invest** tab holds three views, switched with the buttons at its top:
**Build a portfolio**, **Plan a trade** and **My positions**. (These replace the
old Portfolio, Trade plan and My positions tabs.)

**Build a portfolio** asks for four things and does the rest:

1. **Money to invest**, in AUD, USD, NZD, GBP, EUR, CAD, JPY or HKD.
2. **How many shares**: how many different companies, 1 to 20.
3. **Markets** to pick from: the US, Australia, New Zealand, the UK, Germany,
   Canada, Japan and Hong Kong. With the US on, tick **Pick US shares from the
   whole S&P 500** to choose from all 500 (scanned in the page the first time).
4. **Hold for**: 1 week to 5 years.

It then picks the shares and says how many of each to buy:

- **Best chance of profit first**, using only shares that made money in more than
  half the simulated paths over your hold period.
- **Spread out**: at most 1.5 × its fair share of the holdings from one market
  while the other markets you picked have good shares, at most 2 from one
  sector (more in bigger portfolios; sectors are known for S&P 500 shares), and
  no two shares that rose and fell together (weekly correlation of 0.75 or more
  over two years). Index funds are left out.
- **Split the money** equally, or **more in steadier shares** (by 1 / volatility).
- **Whole shares only**: one share costing more than its slice of the money is
  passed over; each holding is rounded down, and what is left buys extra shares
  where a holding is furthest under its share. Trading costs (under Adjust) are
  set aside first.
- **Prices in your money**: each market's latest close, turned into your
  currency at the day's exchange rate (downloaded with the prices).

Each row shows the number of shares to buy, the price, the cost in your money and
the share's own odds. Tap **×** to take a share out and let the next best take its
place (tap it under "You took out" to put it back). On the Shares tab, **+ Always
include in my portfolio** keeps a share in whatever its odds. "How the shares were
chosen" lists the rules and every share passed over, with the reason.

The panel beside it shows the **whole portfolio's odds** for the hold period:
chance of profit, chance of beating the same money in index funds, typical and
bad-case results, together versus alone, holding longer, and how closely the
holdings move together. Every holding is replayed on the same days, so they rise
and fall together as they really did. Money is split once at the start and not
rebalanced, and exchange-rate moves after you buy are not modelled. With
leverage on (under Adjust), the money is treated as margin and the odds include
the leverage. Link straight to it with `index.html#invest`.

## Trade plan (for Plus500 and similar brokers)

Plus500 has no API for retail accounts and its user agreement prohibits
automated trading, so Share Odds does not place or close trades. Instead the
**Plan a trade** view (under Invest) works out the levels to enter in the broker's own settings,
which then close the trade for you around the clock:

- **Close at Profit** and **Close at Loss** prices for the moves you choose, with
  the dollar result of each, and an optional **Trailing Stop**.
- The **broker close-out price** for your account balance, position size and
  leverage (close-out at 50% of margin, as in ASIC's CFD rules), and a
  **price alert** level halfway to it.
- How 2,000 simulated trades ended (profit target, stop, trailing stop, close-out
  or still open), compared with holding the same trade with no exits.
- A step-by-step checklist for Plus500, including switching on its margin call
  alert under Settings → Notifications settings.

Exits are checked on daily closing prices and assumed to fill at their level;
real orders can fill worse after an overnight gap (a Guaranteed Stop avoids
that, for a wider spread). Link to it with `index.html#plan`.

## My positions (screenshot check inside Claude)

The **My positions** view (under Invest) checks the trades you already have open:

1. **Add screenshots** of your positions (Plus500 or any broker) when the page
   is open in Claude: pick them from **Photos** (several at once if the list
   runs over more than one screen), take one with the **Camera** on a phone,
   **Paste** a copied screenshot (long-press the Paste box on a phone, or
   Ctrl/⌘+V on a computer), or drop image files in. They wait as thumbnails
   until you tap **Read**. iPhone HEIC photos and very large images are
   converted first. Claude reads each instrument, direction, units, open and
   current price, P/L and any Close at Profit / Close at Loss levels. Outside
   Claude, type the positions in. The images themselves are not stored.
2. **Check the numbers** on each card. Exchange rates are worked out from the
   P/L the broker shows; positions with no price data are kept in the account
   at today's value.
3. **See the odds** over the "Hold for" period: the chance each position ends in
   profit and which order fires first, the account's chance of a margin
   close-out (every position moving on the same days, close-out at 50% of
   margin), how big an all-round move triggers it, and suggestions with their
   probabilities: a Close at Loss where there is none, a Trailing Stop to
   protect a gain, or which position to cut to lower the close-out risk.
4. **Save the check** to track it over time. Inside Claude, saved checks are
   private to your account; elsewhere they stay in the browser.

Link to it with `index.html#positions`.

## How it works

1. **History**: 10 years of daily closes from Yahoo Finance, adjusted for dividends and splits.
2. **Simulation**: 2,000 price paths per share, stitched from 10-day blocks of
   its real daily returns (a stationary block bootstrap), so crashes and calm
   spells keep their shape. The index fund is replayed on the very same days,
   so "beat the index" compares like with like.
3. **Investment model**: trading cost is charged on the way in and out. With
   leverage on, interest is charged daily on the borrowed part and the trade is
   closed out if equity falls below the close-out level (default 50% of the
   margin the position needs, as in ASIC's CFD rules). A plain purchase can't
   be margin-called.
4. **Count**: chance of profit = paths that end above the amount invested ÷ all paths.

All settings (amount, trading cost, number of paths, history length, and with
leverage on: financing rate and close-out level) are under "Amount, costs and
rules" on the page.

**This is a statistics tool, not advice.** The odds describe what happened in
the past; a share that rose for years ranks well because it rose. The page warns
when a holding period is long compared with the history behind it (10 years of
prices hold only two separate 5-year periods). Currency and tax are not modelled.

## Layout

Each result opens with its headline: the chance of profit (or, for your
account, of a margin close-out) and three key numbers. The reasoning, full
tables and extra charts sit in sections you can expand ("Why these odds",
"Holding longer", "All the numbers" and so on), and stay open while you change
settings. "Hold for" is always at the top; everything else is behind
**Adjust** (the Build view has its own "Hold for"). On a phone the three tabs
(Shares, US scan, Invest) sit in a bar at the bottom.

## Use it

**In a browser**: open `index.html`. It works straight from disk, no server needed,
except the US scan, which loads a data file: for that, run
`python3 -m http.server` in the folder and open http://localhost:8000.

**As a website that updates itself**: in the repo's
**Settings → Pages**, set **Source** to **GitHub Actions**. Once this code is on
`main`, the workflow in `.github/workflows/share-odds.yml` downloads fresh
prices every weekday and publishes the site. Run it any time from the
**Actions** tab with **Run workflow**.

**In a terminal** (Node 18+):

```
node cli.js                        # bought and held 1 year
node cli.js --horizon 5y --top 10
node cli.js --markets Japan,UK
node cli.js --leverage 5 --horizon 3m --short   # optional trading tools
node cli.js --help
```

## Change the shares

Edit `watchlist.json`. Use Yahoo Finance symbols: `AAPL` for US shares,
`BHP.AX` for the ASX, `VOD.L` for London, and so on. Then refresh the data:

```
python3 scripts/fetch_prices.py      # writes data/prices.js
```

The matching index fund for each market (SPY for US shares, STW.AX for ASX,
ISF.L for London, XIU.TO for Toronto) is downloaded automatically. On GitHub,
committing the edited watchlist to `main` triggers the workflow, which does
this for you.

## Research

[`research/`](research/) tests what data could improve the odds and how to
diversify leveraged trades to limit losses, using this watchlist. Re-run the
figures with `npm run study`.

## Files

- `index.html`: the app
- `engine.js`: simulation and trade model (shared by the app, CLI and tests)
- `connectors.js`: market-data connectors (Twelve Data), see CONNECTORS.md
- `cli.js`: terminal ranking
- `scripts/fetch_prices.py`: price and exchange-rate downloader (Python standard library only)
- `scripts/fetch_universe.py`: S&P 500 downloader for the US scan (writes `data/universe.json`)
- `data/prices.js`: price snapshot the app loads (dates stored compactly, expanded on load)
- `bot/`: the Alpaca trading bot (see `bot/README.md`)
- `test/engine.test.js`, `test/connectors.test.js`, `test/bot.test.js`: tests, run with `npm test`
- `research/`: leverage and diversification study (`README.md` write-up, `leverage_study.js` figures)
