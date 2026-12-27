# Share Odds

Odds for everyday investors in **US shares**. For each share it answers three
questions, learned from that share's own price history:

1. What could happen over the time I plan to hold it (1 week to 5 years): the typical
   result, a bad case and a good case?
2. How often does a share like this make money, and beat simply buying the index?
3. How does that change the longer I hold?

**Nothing is ranked by the odds.** A walk-forward test on every S&P 500 share since
2018 ([research/CALIBRATION.md](research/CALIBRATION.md)) found the chance of profit
right on average but no help in telling shares apart, while the range of outcomes held
up. So lists run A to Z, each with a bar from its bad case to its good case, and the
portfolio builder spreads money across the market the way the S&P 500 does.

Leverage and short selling are available behind a switch for people who trade,
but they are off by default.

| Column | Meaning |
| --- | --- |
| Bad case to good case | A bar from the 1-in-20 worst result to the 1-in-20 best, orange below zero, with a tick at the typical result |
| Typical | Median return |
| Bad case | The 1-in-20 worst result |
| Chance of profit | Share of 2,000 simulated paths that ended above the amount invested, after costs |
| Beat index | Chance it did better than buying the S&P 500 index fund (SPY) on the same days |
| Margin call | Only with leverage or shorting on: chance the broker closes the trade early |
| Past win | Same investment checked against every real holding period in the history |

Click a share to see its typical result, bad and good case, its outcome spread, a
chart of how its odds change with holding time, dollar figures for the amount invested,
and "How far to trust them" (what the accuracy test found). With leverage on, a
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
- **On your computer (`npm run app`):** the **Update** button in the top bar gets
  them from Alpaca. See "On your computer, with prices from Alpaca" below.
- **In My positions (under Invest),** "Use live prices" sets each position's current
  price to the latest one.

Run `python3 scripts/live_quotes.py` to fetch them by hand.

## Accounts and daily prices (Supabase)

On the website, a **Sign in** button in the top bar keeps your positions, the portfolio
builder's settings and your saved checks in your own account, so they follow you to every
device you sign in on. You sign in with your email: a link or a code, no password. Only you
can see your data (row-level security in `supabase/migrations/`). Screenshots stay on the device
you added them on. Without signing in, everything stays in your browser as before.

Signed in or not, the site also adds the **daily closes from Alpaca** that a job in Supabase
saves each weekday after the US close, for all 513 shares and funds. The odds, the US scan and
the builder then run to the latest close even if the price files fall behind. **Data sources**
shows when it last ran.

Setup, the steps only you can do (your Alpaca keys, the sign-in addresses, the code in the
email), and how to move the site to your own domain: **[SUPABASE.md](SUPABASE.md)**. Inside
Claude none of this loads; the Claude version keeps its own storage.

## Adding any stock

The **Add any stock** card on the Shares tab takes any US ticker as Yahoo
Finance writes it (`PLTR`, `BRK-B`...). Tickers from other exchanges (`.AX`,
`.L`, `.T`...) are turned away: Share Odds covers US shares only. The page
itself can't download prices, so:

- **Inside Claude,** ask in the chat ("Add PLTR to Share Odds"). Claude runs
  `python3 scripts/add_stocks.py PLTR`, which saves 10 years of prices to
  `data/extra/`, and writes them into the page's own storage. The stock then
  appears in every tab of the open page. Live price refreshes include it too.
- **For the website,** run `python3 scripts/add_stocks.py PLTR --watchlist` and
  commit `watchlist.json`; the next workflow run includes it.

With a market-data connector connected in claude.ai (Twelve Data is
supported), the card searches the connector and adds the stock itself, live
prices refresh on their own, and each share gets a "Company and fundamentals"
section. See [CONNECTORS.md](CONNECTORS.md), which also explains how to add
another provider.

## US scan (the whole S&P 500)

The **US scan** tab runs the same odds for every share in the S&P 500 (about
500) and lists them A to Z with the same range bars. Filter by sector or name,
and sort by any column. It uses your settings: hold period, years to
learn from, and leverage if it's on. A full scan takes a few seconds in the
browser.

- **Sectors**: how big each of the 11 sectors is in the S&P 500 (estimated from how
  SPY moved with the SPDR sector funds over the last year: XLK technology, XLF
  financials, XLE energy...) and its fund's typical result and bad case. Pick one to
  list only its shares.
- **When a share rises, these sectors rise too**: open a share to see, for
  every sector fund, how often it rose in the holding periods when that share
  rose, against how often it rose in general, and its average change in those
  periods. This is moving together, not cause and effect.
- **Shares in that sector**: the share's own sector (or any sector you pick
  above), the ones that most often rose when the chosen share did first, with each
  one's bad case.
- **Full analysis** opens the share in the Shares tab, with charts and "always
  include in my portfolio". With Twelve Data connected, the scan also shows each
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

The bot still picks by chance of profit and sells when the odds turn, which the
accuracy test ([research/CALIBRATION.md](research/CALIBRATION.md)) found no edge in.
The app's builder has moved to spreading money like the S&P 500; the bot hasn't yet.

```
npm run bot -- scan        # the portfolio it would build, places nothing (no keys needed)
npm run bot:loop           # run it
```

## US shares only

Share Odds covers US shares: the 18 on the Shares tab (`watchlist.json`), the
whole S&P 500 in the US scan and the portfolio builder, and any US ticker you add.
Each is compared with SPY, the S&P 500 index fund. Other markets were taken out
to get the US right first. The engine still handles other Yahoo markets
(`scripts/fetch_prices.py` keeps their index funds in `MARKETS`), so adding one
back is a watchlist change, not a rewrite.

Prices are in US dollars. The builder and My positions turn them into your
money (AUD by default) at the day's AUD/USD rate, downloaded with the prices.

## Invest: build a portfolio from your money

The **Invest** tab holds two views, switched with the buttons at its top:
**Build a portfolio** and **My positions**.

**Build a portfolio** asks for three things and does the rest:

1. **Money to invest**, in AUD or USD.
2. **How many shares**: how many different companies, 1 to 20.
3. **Hold for**: 1 week to 5 years.

It picks from all 500 companies in the S&P 500 (scanned in the page the first
time), plus the US shares on the Shares tab.

It then spreads the money across the market the way the S&P 500 does, and says how
many of each share to buy:

- **Sectors by size**: bigger sectors get more of the shares. Sizes are estimated
  from how SPY moved with the 11 SPDR sector funds over the last year (technology
  about a third at the end of 2026).
- **The company closest to its sector**: in each sector, the share whose weekly
  moves over the last two years stayed closest to its sector fund's goes first, so
  a few shares stand in for the whole sector. No two shares that rose and fell
  together (weekly correlation of 0.75 or more over two years). Index funds are
  left out.
- **The odds play no part.** In the accuracy test, the old rule (best chance of
  profit first) trailed SPY by 3.8 points a year; this one kept level with it
  (+16.4% against +16.8% a year with 10 shares). The "Tested against SPY" box shows
  the figures.
- **Split the money** equally, or **more in steadier shares** (by 1 / volatility).
- **Whole shares only**: one share costing more than its slice of the money is
  passed over; each holding is rounded down, and what is left buys extra shares
  where a holding is furthest under its share. Trading costs (under Adjust) are
  set aside first.
- **Prices in your money**: the latest close in US dollars, turned into your
  currency at the day's exchange rate (downloaded with the prices).

Each row shows the number of shares to buy, the price, the cost in your money and
the share's own bad case. Tap **+** to put that share into **My positions** at that
price and number of shares (it turns into a ✓ that opens My positions), or
**Add all to My positions** for the whole list. Tap **×** to take a share out and
let the next in its sector take its place (tap it under "You took out" to put it back). On the Shares tab, **+ Always
include in my portfolio** keeps a share in, taking one of its sector's places. "How the shares were
chosen" lists the rules and every share passed over, with the reason.

The panel beside it shows the **whole portfolio** for the hold period next to SPY:
typical and bad-case results, chance of profit, the accuracy test's results for this
way of building ("Tested against SPY"), together versus alone, holding longer, and
how closely the holdings move together. Every holding is replayed on the same days, so they rise
and fall together as they really did. Money is split once at the start and not
rebalanced, and exchange-rate moves after you buy are not modelled. With
leverage on (under Adjust), the money is treated as margin and the odds include
the leverage. Link straight to it with `index.html#invest`.

## My positions: risk checks

The **My positions** view (under Invest) checks the shares you hold. Each card shows
what could happen from today over your "Hold for" period: the typical change and the
bad case (1 in 20), in your money. The panel leads with the bad case for all your
holdings together, then lists **risk checks**, most urgent first:

- one share making up 30% or more of your holdings, or one sector making up half or
  more (and well over its size in the S&P 500);
- a gain you could protect with a Trailing Stop, or a position down on your price and
  how often it got back;
- with leverage: no Close at Loss, which order fires first, and the chance of a margin
  close-out, with what would lower it.

**There are no buy, hold or sell signals.** The rule this view used (sell when a fall
was more likely than not, buy more on a dip with 60% odds) didn't predict what happened
next in the accuracy test: over a year, the shares it would have sold fell 29% of the
time, against 34% for all shares. A signal comes back only once a rule passes that test.

### What to close, and what to buy instead

Under your positions, this section suggests trades that spread your shares like the
S&P 500. Pick how many shares to spread over (5, 8, 10, 15 or 20) and it lists:

- **Close or trim.** Each sector gets holdings in line with its size in the S&P 500.
  In each sector your biggest holdings keep its places and the rest close. A share
  you keep is trimmed to an equal slice when it's more than a quarter over.
- **Buy instead.** Each empty place goes to the company that moved most like its
  sector's fund, skipping shares that move with one you keep. Buying never spends
  more than the selling frees.
- **Bad case before and after.** Both are replayed on the same past days, each share
  with its own swings but growing like the S&P 500 on average. A share's own past
  growth didn't carry forward in the accuracy test.

It works on buy positions in S&P 500 shares. Sell positions, shares outside the file
and positions whose prices and P/L don't agree yet are left as they are.

**It doesn't pick shares that will earn more.** In a test on past prices
([research/REBALANCE.md](research/REBALANCE.md)), random portfolios of 3 to 6 shares
were rebalanced to 10 this way, using only prices known at the time. Over a year:

- the typical result rose from +14.2% to +17.3%;
- the bad case halved, from −20.4% to −11.0%;
- fewer portfolios lost money: 16% instead of 26%;
- the average dipped from +19.4% to +18.0%, because a few concentrated portfolios
  caught a huge winner;
- the rebalanced portfolio ended ahead 53% of the time.

Rebalanced portfolios behaved much like SPY. Tax on gains isn't included.

Shares added with **+** from the builder **follow the latest price**: each time
the prices update, the card's current price and exchange rate update with them.
Type a price on a card to fix it instead. Shares bought outright (Leverage: None)
have no margin, close-out or overnight funding; with leverage set, the headline is
the chance of a margin close-out.

Positions can also come from screenshots or be typed in:

1. **Add screenshots** of your positions (Plus500 or any broker) when the page
   is open in Claude: pick them from **Photos** (several at once if the list
   runs over more than one screen), take one with the **Camera** on a phone,
   **Paste** a copied screenshot (long-press the Paste box on a phone, or
   Ctrl/⌘+V on a computer), or drop image files in. iPhone HEIC photos and very
   large images are converted first. Claude reads each instrument, direction,
   units, open and current price, P/L and any Close at Profit / Close at Loss
   levels. Outside Claude, type the positions in.
   - **Screenshots stay.** They're kept on this device (in the browser's own
     storage, up to 12) and come back next time. Claude sees them only when
     you tap **Read**, and only the new ones are sent.
   - **New screenshots add to what you have**, so a portfolio that runs over
     several screens, or screenshots taken on different days, are checked
     together. A position read again (same share, direction, size and open
     price) is updated with the newer numbers instead of added twice.
   - Each card says which screenshot it came from; tap the number to see the
     screenshot full size and check the card against it. Removing a screenshot
     also removes the positions read only from it (it asks first). **Remove
     all screenshots** keeps your positions.
2. **Check the numbers** on each card. The open price, current price and the
   P/L the broker shows must agree:
   - If the P/L says up but the prices say down (or the other way round), the
     open and current prices were most likely read the wrong way round. When
     today's market price agrees, they're swapped and the card says so, with
     **Undo**. Positions read before this check get it once.
   - If the market price says the current price was read right, nothing is
     changed: the card turns orange, the fields to check are marked, and the
     position goes to the top of the risk checks until it's fixed. **Swap
     open and current** fixes the common case in one tap.
   - If the screenshot has no current price, it's worked out from the open
     price and the P/L shown; failing that, it follows the latest price.

   Exchange rates are worked out from the P/L the broker shows; positions with
   no price data are kept in the account at today's value.
3. **See the odds** over the "Hold for" period: each position's typical change and
   bad case from today, the chance it ends in profit and which order fires first, and for leveraged
   positions the account's chance of a margin close-out (every position moving
   on the same days, close-out at 50% of margin), how big an all-round move
   triggers it, and suggestions with their probabilities: a Close at Loss where
   there is none, a Trailing Stop to protect a gain, or which position to cut to
   lower the close-out risk.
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
the past. Tested against what really happened, the range of outcomes held up but the
chance of profit didn't tell winners from losers ([research/CALIBRATION.md](research/CALIBRATION.md)). The page warns
when a holding period is long compared with the history behind it (10 years of
prices hold only two separate 5-year periods). Currency and tax are not modelled.

## Layout

Each result opens with its headline: the typical result (for your positions, the bad
case; for a leveraged account, the chance of a margin close-out) and three key numbers. The reasoning, full
tables and extra charts sit in sections you can expand ("Why these odds",
"Holding longer", "All the numbers" and so on), and stay open while you change
settings. "Hold for" is always at the top; everything else is behind
**Adjust** (the Build view has its own "Hold for"). On a phone the three tabs
(Shares, US scan, Invest) sit in a bar at the bottom.

## Use it

**On your computer, with prices from Alpaca** (Node 18+ and Python 3):

```
npm run fetch:scan     # once: 10 years of S&P 500 prices (a few minutes)
npm run app            # then open http://localhost:8000
```

With your Alpaca keys in `bot/.env` (the same keys as the trading bot, see
[bot/README.md](bot/README.md); paper-account keys work), the **Update** button in
the top bar downloads the latest prices and re-runs everything: the Shares tab, the
US scan, the portfolio builder and My positions. The keys stay with
`server.js` on your computer; the page never sees them. What one press does:

- **Every share the page knows** (the watchlist, the S&P 500 and anything you hold)
  gets each trading day since the last full download, adjusted for splits and
  dividends like the history it extends. While the US market is open it also gets
  today's price so far. These go in `data/live.json`.
- **The S&P 500 file** (`data/universe.json`, also used by the trading bot) gets each
  finished trading day added, so the scan and the builder stay current without the
  10-year download.
- **AUD/USD** comes from Yahoo Finance, since Alpaca has no exchange rates. If that
  fails, the last downloaded rate stays.
- It only reads prices: it never places or changes an order.

Daily prices come from all US exchanges when your Alpaca plan allows (the free plan
does for anything older than 15 minutes), otherwise from the IEX exchange alone;
today's price comes from the feed in `bot/limits.json` (`dataFeed`, IEX by default).
`npm run update` does the same from the terminal, for example on a schedule. Run
`npm run fetch:scan` again now and then (once a month is plenty) to pick up changes to
the S&P 500's members.

The app only answers this computer (it listens on 127.0.0.1) and serves only the
site's own files. The button doesn't appear inside Claude or on the GitHub Pages site,
which can't reach Alpaca without the keys.

**In a browser**: open `index.html`. It works straight from disk, no server needed,
except the US scan, which loads a data file: for that, use `npm run app` above, or
run `python3 -m http.server` in the folder and open http://localhost:8000.

**As a website that updates itself**: in the repo's
**Settings → Pages**, set **Source** to **GitHub Actions**. Once this code is on
`main`, the workflow in `.github/workflows/share-odds.yml` downloads fresh
prices every weekday and publishes the site. Run it any time from the
**Actions** tab with **Run workflow**.

**In a terminal** (Node 18+):

```
node cli.js                        # bought and held 1 year
node cli.js --horizon 5y --top 10
node cli.js --leverage 5 --horizon 3m --short   # optional trading tools
node cli.js --help
```

## Change the shares

Edit `watchlist.json`. Use US tickers as Yahoo Finance writes them (`AAPL`,
`BRK-B`). Then refresh the data:

```
python3 scripts/fetch_prices.py      # writes data/prices.js
```

SPY, the index fund each share is compared with, and the AUD/USD exchange rate
are downloaded automatically. On GitHub,
committing the edited watchlist to `main` triggers the workflow, which does
this for you.

## Research

[`research/`](research/) tests what data could improve the odds and how to
diversify leveraged trades to limit losses, using this watchlist. Re-run the
figures with `npm run study`.

[`research/CALIBRATION.md`](research/CALIBRATION.md) tests whether the odds come
true: every S&P 500 share at every month-end since Dec 2018, with the odds worked
out from earlier prices only and checked against what happened. In short, the odds
are right on average and the risk figures hold up, but the odds don't tell one share
from another, so the app doesn't rank or pick by them. It also tests the portfolio
builder against SPY: the old rule (best odds first) trailed it, the new one (spread
like the S&P 500) kept level. Run it again after any change to the model with
`npm run calibrate`.

## Files

- `index.html`: the app
- `engine.js`: simulation and trade model (shared by the app, CLI and tests)
- `connectors.js`: market-data connectors (Twelve Data), see CONNECTORS.md
- `cli.js`: terminal ranking
- `scripts/fetch_prices.py`: price and exchange-rate downloader (Python standard library only)
- `scripts/fetch_universe.py`: S&P 500 downloader for the US scan (writes `data/universe.json`)
- `server.js`: runs the site on your computer (`npm run app`), with the Update button
- `scripts/alpaca_update.js`: the Alpaca price update behind the button (`npm run update`)
- `data/prices.js`: price snapshot the app loads (dates stored compactly, expanded on load)
- `config.js`: the Supabase project the website signs in to (its address and publishable key, both public)
- `vendor/supabase-js-2.120.0.js`: supabase-js, the browser library for it (unchanged, MIT licence)
- `supabase/`: the database tables (`migrations/`) and the daily Alpaca price job (`functions/update-prices/`), see SUPABASE.md
- `bot/`: the Alpaca trading bot (see `bot/README.md`)
- `test/engine.test.js`, `test/connectors.test.js`, `test/bot.test.js`, `test/update.test.js`: tests, run with `npm test`
- `research/`: leverage and diversification study (`README.md` write-up, `leverage_study.js` figures) and the accuracy test (`CALIBRATION.md`, `calibration.js`)
