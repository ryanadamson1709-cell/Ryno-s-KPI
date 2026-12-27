# Connectors

When Share Odds is open inside Claude, it can use the market-data connectors
you have connected in claude.ai (**Settings → Connectors**, or
https://claude.ai/customize/connectors). A connector signs in with your own
account, so nothing about it is stored in this repo.

With a connector connected, the page:

- **refreshes live prices** for the shares you are looking at (the selected
  share, your trade plan, your positions) every 1, 5 or 15 minutes — set under
  **Adjust → Data sources**;
- **adds any stock**: the "Add any stock" card searches the connector, then
  downloads up to 20 years of daily prices, and the stock joins every tab;
- **shows company details** in each share's "Company and fundamentals"
  section: profile, valuation and margins, beta, moving averages, recent and
  next results (with a warning when results fall inside your holding period),
  analyst ratings and press releases.

The odds themselves still come from prices only; company details are context.

Without a connector everything keeps working from the built-in prices and the
updates Claude writes when you ask ("refresh prices", "add WOW.AX").

## Supported now: Twelve Data

| | |
| --- | --- |
| Connector name | `Twelve Data` |
| Tools used | `get_quote`, `get_time_series`, `search_symbol`, `get_company_info`, `get_statistics`, `get_earnings`, `get_analyst_data`, `get_company_news` |
| Free plan | 8 requests a minute, 800 a day; **US shares and ETFs only** |
| Paid plans | other exchanges (ASX, LSE, TSX, ...) and higher limits |

Every call goes through a meter that keeps to the plan's per-minute limit and
tells you when a request is waiting for it. Answers are cached (quotes 1 minute,
price history 12 hours, company details a day), so moving around the app
doesn't spend requests twice. Twelve Data's daily closes are not adjusted for
dividends; stocks added from it say so.

## Adding another provider

Everything provider-specific lives in `connectors.js`:

1. Add an entry to `PROVIDERS` with:
   - `server`: the connector's display name in claude.ai (exactly as shown);
   - `tools`: the tool names the page will call;
   - `creditsPerMinute`: the plan's request limit;
   - `ident(ticker)` / `tickerOf(symbol, mic)`: how app tickers (Yahoo style,
     e.g. `BHP.AX`) map to the provider's identifiers and back;
   - `quote`, `history`, `search` and `details.{profile, stats, earnings,
     analyst, news}`: for each, the tool, how to build its arguments, and how
     to read its answer into the app's shape (see the Twelve Data entry).
     `unwrap()` already handles JSON, `;`/`,` tables and error sentences.
2. Learn each tool's real arguments and answer shape before relying on it:
   in a Claude Code session with the connector connected, read the tool
   definitions and make one small call to each (they appear as
   `mcp__<Connector_Name>__<tool>`).
3. Add tests for the new readers in `test/connectors.test.js` (with made-up
   values in the provider's format) and run `npm test`.
4. Publish the page with the connector declared, using
   `ShareOddsConnectors.manifest()` as `capabilities.mcp`, alongside the page's
   other capabilities. A connector that isn't declared can't be called.

The page uses the first provider in `PROVIDERS` that the viewer has connected.
