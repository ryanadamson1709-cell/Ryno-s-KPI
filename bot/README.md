# Share Odds trading bot (US shares, Alpaca)

A program that runs on your own computer and trades US shares at Alpaca. It uses the
Share Odds engine and the same S&P 500 data as the site's US scan. **It builds a whole
portfolio from the money available in your account**, sized for your hold period, then
keeps it topped up as holdings are sold. It starts on a **paper account** (pretend money)
and **asks you before it buys**. Both can be changed in `bot/limits.json`.

This is a tool, not advice. The odds come from past prices. The project's own research
found that the top-ranked shares did *worse* than average the following month. Run it
on paper long enough to see whether it has an edge before it touches real money.

## What it does

Once a day, 30 minutes before the US close, it does a daily check:

1. **Gather.** It reads your Alpaca account, positions and orders, plus 10 years of
   daily prices for the S&P 500. The prices download again by themselves when they are
   more than 16 hours old.
2. **Re-check what it holds.** It works out fresh odds for each open trade and sells
   any trade whose chance of ending in profit has dropped below your limit.
3. **Decide.** It ranks all 500 shares by their chance of profit over your hold period,
   exactly as the US scan tab does. Then it keeps the shares that meet all of these:
   - at least a 60% chance of profit;
   - beat the S&P 500 in at least half of the simulated paths;
   - at least 3 years of prices;
   - not already held.

4. **Build the portfolio from the money available.** See the next section.
5. **Risk gate.** It checks every order against your limits and refuses anything
   outside them: holdings, sector cap, money per holding, money invested in total,
   cash, the daily loss limit and the drawdown halt.
6. **You approve.** In a terminal it shows the whole portfolio and asks once: yes to
   all, no, or one at a time. When it runs in the background, the orders wait for
   `npm run bot -- approve`.
7. **Act.** It sends a limit buy a little above the price, with the stop loss and take
   profit attached (a "bracket", good until cancelled). The exits sit at Alpaca, so they
   still work when your computer is off.

## How it builds the portfolio

The portfolio builder (`bot/portfolio.js`) uses the same maths as the site's Portfolio
builder:

1. **How much to invest.** Your account's equity × `investPct` (90%), less any shares in
   the account that the bot didn't buy. On a $100,000 account that's $90,000, and
   $10,000 stays as cash.
2. **How many holdings.** That money is split into `portfolioSize` holdings (10), so about
   $9,000 each.
3. **What's free now.** The cash in the account, less buys still waiting, and never more
   than the part of the target not yet invested. Without leverage it spends only cash.
   A margin account's extra buying power would be borrowing, so it's never used.
4. **Which shares.** It works down the ranked list and takes a share only if it passes
   every check:
   - fewer than `maxPerSector` (2) already in its sector;
   - doesn't move too closely with a share already chosen or held (`maxCorrelation`);
   - still at or above 60% with your stop loss and take profit;
   - one whole share costs no more than a holding's share of the money (expensive
     shares are skipped on small accounts, and the next one is used).
5. **How much in each.** Either equal amounts (`"weighting": "equal"`), or more in
   steadier shares (`"volatility"`), as in the app. No holding goes over
   `maxPerHoldingPct` (20%) of the account. When cash is short, every holding shrinks to
   fit. Whole shares leave cash over, which buys extra shares where they fit.
6. **The whole portfolio's odds.** It reports the chance the portfolio makes money over
   your hold period, and the chance it beats the S&P 500. All the holdings are
   simulated on the same days, so they rise and fall together as they really have.

On a pretend $100,000 account, the build on 11 December 2026 prices had:
- 10 holdings in 6 sectors, about $9,000 each, with $28 left over;
- an 84% chance the whole portfolio is up after 3 months, before stops and targets;
- a 75% chance it beats the S&P 500.

After that it keeps the portfolio full. When a holding is sold (stop loss, take profit,
odds turned, or hold period over), the next daily check replaces it with the money that
freed up. Money you deposit is used the same way: it fills holdings as they become
free, or all at once if you raise `portfolioSize`. It never sells a holding just to
rebalance.

Try different account sizes without keys:

```
npm run bot -- scan --funds 5000
npm run bot -- scan --funds 100000
```

## Watching open trades

Every 15 minutes while the market is open, it watches open trades:

- It records fills and exits.
- It cancels a buy that hasn't filled after 30 minutes. It tries once more at the new
  price, but only if the price hasn't run more than 2%.
- It puts the exits back if they have gone missing.
- It moves a trailing stop up, if you use one.
- It sells a trade when its hold period ends.

It logs every step under `bot/state/`. `npm run bot -- report` then checks whether
trades called at 70% really won about 70% of the time.

## What you need

- **Node.js 18 or newer:** nodejs.org. Check with `node --version`.
- **Python 3**, for the price download: python.org. It needs no extra packages.
- **An Alpaca account:** alpaca.markets. Paper trading is free and needs only an email.
  For a live account, check that Alpaca accepts residents of your country.

## Set up (about 10 minutes)

1. Get the code. Download the repository, or clone it with git:
   `git clone https://github.com/ryanadamson1709-cell/Ryno-s-KPI.git`. Then open a
   terminal in that folder.
2. In Alpaca, switch to **Paper Trading**. Open **API Keys**, choose **Generate**, and
   copy both keys. Paper keys start with `PK`.
3. Copy `bot/.env.example` to `bot/.env`, then paste the two keys after the `=` signs.
   `bot/.env` is ignored by git, so the keys stay on your computer.
4. `npm run fetch:scan` downloads the S&P 500 prices. It takes about a minute.
5. `npm run bot -- check` tests the keys, the account and live prices.
6. `npm run bot -- scan` shows the portfolio it would build with your account's
   money today. It places nothing.

You can try steps 4 to 6 without an account: `npm run bot -- scan` works without keys,
and adding `--sim` to any command uses a pretend broker.

The same keys work the **Update** button of the site on your computer (`npm run app`,
see the main README). It adds each finished trading day from Alpaca to
`data/universe.json`, so the bot's S&P 500 prices stay current too; the bot then skips
its own download while the file is under 12 hours old.

## Run it

```
npm run bot:loop
```

Leave the window open. The computer has to be on and awake while the US market is open.
In Sydney time that is:
- **November to March:** 1:30 am to 8:00 am, with the daily check at about 7:30 am.
- **April to October:** 11:30 pm to 6:00 am, with the daily check at about 5:30 am.
- **A few weeks around each daylight saving change:** an hour either side of these times.

To keep the computer awake:
- **Mac:** run `caffeinate -i npm run bot:loop`.
- **Windows:** set Sleep to Never in Power settings.

A small always-on machine or a cheap server works too.

When trades are waiting, the loop prints them. Approve them within 20 hours of being
proposed:

```
npm run bot -- approve            # all of them
npm run bot -- approve AAPL MSFT  # some
```

Orders approved after the close wait at Alpaca for the next open.

You can also skip the loop and run single passes yourself, or on a schedule (cron,
launchd or Task Scheduler): `npm run bot -- trade` near the close, and
`npm run bot -- watch` every 15 minutes.

## Commands

| Command | What it does |
|---|---|
| `npm run bot -- check` | Tests the keys, account, live prices and data file |
| `npm run bot -- scan` | Shows the portfolio it would build today; places nothing. Add `--funds 25000` to try an amount |
| `npm run bot -- trade` | Runs one daily pass: re-checks holdings, picks, risk gate, asks, buys |
| `npm run bot -- watch` | Runs one check of open trades |
| `npm run bot -- approve [SYM…]` | Places the trades waiting for you |
| `npm run bot -- status` | Shows the account, the bot's positions and what's waiting |
| `npm run bot -- report` | Shows how often trades won compared with the odds given |
| `npm run bot:kill` | **Kill switch:** cancels the bot's orders, sells its positions and stops it |
| `npm run bot -- kill --all` | Kill switch for the whole account: cancels every order and closes every position |
| `npm run bot -- resume` | Turns the kill switch off |
| `npm run bot:loop` | Keeps running: the daily pass near the close, checks while open |

These flags work with any command:
- `--sim`: uses the pretend broker.
- `--live`: required when trading real money.
- `--anyway`: runs `trade` while the market is closed.
- `--no-refresh`: doesn't download prices.

## Your limits (`bot/limits.json`)

The bot reads this file and never changes it. Percentages are written as percent, so
`5` means 5%.

| Setting | Default | Meaning |
|---|---|---|
| `account` | `paper` | `paper` or `live`. Live also needs `--live` on every command |
| `approval` | `ask` | `ask`: you approve each trade. `auto`: it trades inside these limits |
| `hold` | `3m` | Hold period: `1m`, `3m`, `6m`, `1y` or a number of trading days |
| `learnFromYears` | 10 | Years of history the odds learn from |
| `minChancePct` | 60 | Lowest chance of profit it will buy |
| `minBeatPct` | 50 | Lowest chance of beating the S&P 500 |
| `minYearsOfPrices` | 3 | Skips newer listings with too little history |
| `minPrice` | 5 | Skips shares under $5 |
| `exclude` | `[]` | Symbols never to buy, e.g. `["TSLA"]` |
| `portfolioSize` | 10 | Holdings in the portfolio |
| `investPct` | 90 | Share of the account to keep invested. The rest stays as cash |
| `weighting` | `equal` | `equal` amounts, or `volatility`: more in steadier shares |
| `maxPerHoldingPct` | 20 | Most money in any one holding, % of the account |
| `maxPerSector` | 2 | Most holdings in one sector |
| `maxCorrelation` | 0.8 | Skips a share that moves this closely with one already held |
| `maxNewPerDay` | 10 | Most new buys a day. Lower it to build the portfolio over several days |
| `leverage` | 1 | 1 = no borrowing. Up to 2 on an Alpaca margin account |
| `maxMarginCallPct` | 5 | With leverage: the highest chance of a margin call it accepts |
| `stopLossPct` | 15 | Stop loss below the entry. 0 = none, but required with leverage |
| `takeProfitPct` | 25 | Take profit above the entry. 0 = none |
| `trailingPct` | 0 | Trailing stop below the highest price since entry. 0 = off |
| `exitIfChanceBelowPct` | 45 | Sells when the fresh odds fall below this |
| `maxDailyLossPct` | 3 | No new trades on a day the account is down this much |
| `haltIfDownPct` | 15 | Turns the kill switch on if equity falls this far below its peak |
| `decideMinutesBeforeClose` | 30 | When the daily pass runs |
| `watchEveryMinutes` | 15 | How often open trades are checked |
| `entrySlippagePct` | 0.3 | How far above the price the buy limit sits |
| `entryTimeoutMinutes` | 30 | How long a buy may wait before it's cancelled |
| `maxPriceMovePct` | 2 | Retries an unfilled buy only if the price moved less than this |
| `costPerSidePct` | 0.05 | Spread allowed for in the odds (Alpaca charges no commission) |
| `financeRatePct` | 7 | Yearly margin interest, used only with leverage |
| `paths` | 2000 | Simulated paths per share |
| `dataFeed` | `iex` | `iex` is free. `sip` needs a paid Alpaca data plan |

## Safety built in

- **Paper by default.** Live trading needs both `"account": "live"` and `--live` on
  the command.
- **Your approval by default.** The bot never changes its own limits.
- **Exits at the broker.** Stops and targets are placed with each buy, so they work
  even when the bot is off. Missing exits are placed again on the next check.
- **Kill switch.** `npm run bot:kill` writes a `STOP` file. While that file exists,
  the bot places no orders, including in a running loop.
- **Drawdown halt.** The kill switch turns on by itself if equity falls 15% below its
  peak.
- **Daily loss limit.** It stops buying on bad days.
- **No day trades of its own.** It never sells a share on the day it bought it. This
  matters for live accounts under $25,000, which are limited to 3 day trades in 5 days.
  The broker-side stop can still fire that day.
- **Leaves your own shares alone.** It manages only trades it opened. `kill --all` is
  the exception.
- **Safe re-sends.** Every order carries its own ID, so the bot can tell whether one
  went through after a dropped connection.

## Before going live

1. Run on paper for at least 3 months, with `npm run bot -- report` each week.
2. Move on only if the report shows wins close to the odds the bot gave, and the losses
   stayed inside your limits.
3. Start small: set `investPct` to 20 so only a fifth of the account is used, keep
   `approval` on `ask`, and keep `leverage` at 1.
4. Change `"account"` to `"live"`, put **live** keys (they start with `AK`) in
   `bot/.env`, then add `--live` to every command.
5. Test the kill switch on paper first. Know how to stop the bot from your phone too:
   the Alpaca app can close positions and cancel orders.

## Good to know

- **Not tested against Alpaca here.** Its requests follow Alpaca's API (Trading API v2
  and Market Data v2). The tests run every pass against a pretend broker that behaves
  like Alpaca, but the code hasn't been run against a real account yet. Paper trading
  is where to find any surprises.
- **Data source.** The prices come from Yahoo Finance, the same as the site. That's an
  unofficial source that can change or break. Live prices come from Alpaca's free IEX
  feed.
- **No earnings dates.** It doesn't check for results due during the hold.
- **Whole shares only.** Alpaca won't attach exits to fractional shares. A share
  costing more than a holding's share of the money is skipped for the next one, with a
  message saying so. On a small account that leaves out dear shares; fewer holdings
  (`portfolioSize`) gives each one more money.
- **Trailing stops.** A trailing stop is moved up by replacing the stop order at
  Alpaca. If Alpaca refuses, the bot logs it and sells at its next check once the price
  falls below the trailing level.
- **Folder per account.** Each account type keeps its own folder: `bot/state/paper/`,
  `bot/state/live/` and `bot/state/sim/`. Inside are the trades (`state.json`), trades
  waiting for approval (`pending.json`), the kill switch (`STOP`) and daily logs
  (`logs/`).

## Files

- `run.js`: the commands
- `bot.js`: the passes (trade, watch, approve, kill, loop, status, report)
- `strategy.js`: the odds (same engine as the site), the candidate list and re-checks
- `portfolio.js`: builds the portfolio from the money available
- `risk.js`: the risk gate
- `orders.js`: Alpaca order bodies (bracket, OTO, OCO) and price ticks
- `broker/alpaca.js`: Alpaca Trading and Market Data API
- `broker/sim.js`: the pretend broker
- `universe.js`: loads and refreshes `data/universe.json`
- `config.js`, `limits.json`, `.env.example`: settings
- Tests: `test/bot.test.js` (run `npm test`)
