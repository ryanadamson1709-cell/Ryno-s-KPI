# Share Odds

Ranks a watchlist of shares by their **chance of making money** over a holding
period you choose, with a **leverage toggle** (1× to 30×), long or short.

For every share it shows:

| Column | Meaning |
| --- | --- |
| Chance of profit | Share of 2,000 simulated trades that ended above the stake, after costs |
| Typical | Median return on your stake |
| Average | Mean return on your stake (leverage inflates this; read Typical first) |
| Bad case | The 1-in-20 worst result |
| Margin call | Chance the broker closes the trade before the holding period ends |
| Past win | Same trade checked against every real holding period in the history |

Click a share to see its outcome spread, how its odds change with leverage, the
leverage where its typical result peaks, and the dollar figures for your stake.

## How it works

1. **History**: 10 years of daily closes from Yahoo Finance, adjusted for dividends and splits.
2. **Simulation**: 2,000 price paths per share, stitched from 10-day blocks of
   its real daily returns (a stationary block bootstrap), so crashes and calm
   spells keep their shape.
3. **Trade model**: position = stake × leverage. Trading cost is charged on
   entry and exit, financing interest daily on the borrowed part, and the
   trade is closed out if equity falls below the close-out level (default 50%
   of the margin the position needs). Negative-balance protection is on by default.
4. **Count**: chance of profit = paths that end above the stake ÷ all paths.

All settings (stake, financing rate, trading cost, close-out level, number of
paths, history length) are under "Stake, costs and margin rules" on the page.

**This is a statistics tool, not advice.** The odds describe what happened in
the past; a share that rose for years ranks well because it rose. Daily closes
miss intraday spikes, and currency, tax and gap risk are not modelled.

## Use it

**In a browser**: open `index.html`. It works straight from disk, no server needed.

**As a website that updates itself**: in the repo's
**Settings → Pages**, set **Source** to **GitHub Actions**. Once this code is on
`main`, the workflow in `.github/workflows/share-odds.yml` downloads fresh
prices every weekday and publishes the site. Run it any time from the
**Actions** tab with **Run workflow**.

**In a terminal** (Node 18+):

```
node cli.js --leverage 5 --horizon 3m
node cli.js --leverage 10 --short --horizon 1w --top 10
node cli.js --help
```

## Change the shares

Edit `watchlist.json`. Use Yahoo Finance symbols: `AAPL` for US shares,
`BHP.AX` for the ASX, `VOD.L` for London, and so on. Then refresh the data:

```
python3 scripts/fetch_prices.py      # writes data/prices.js
```

(On GitHub, committing the edited watchlist to `main` triggers the workflow,
which does this for you.)

## Research

[`research/`](research/) tests what data could improve the odds and how to
diversify leveraged trades to limit losses, using this watchlist. Re-run the
figures with `npm run study`.

## Files

- `index.html`: the app
- `engine.js`: simulation and trade model (shared by the app, CLI and tests)
- `cli.js`: terminal ranking
- `scripts/fetch_prices.py`: price downloader (Python standard library only)
- `data/prices.js`: price snapshot the app loads
- `test/engine.test.js`: tests, run with `npm test`
- `research/`: leverage and diversification study (`README.md` write-up, `leverage_study.js` figures)
