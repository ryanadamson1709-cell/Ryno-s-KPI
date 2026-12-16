"""Download daily price history for every ticker in watchlist.json.

Uses Yahoo Finance's public chart endpoint (no API key). Prices are
dividend- and split-adjusted closes, so returns include dividends.

Each market's index fund is downloaded too (SPY for US shares, STW.AX for
ASX shares, ...) so the app can show the chance of beating the index. The
market of a share comes from its Yahoo suffix (none = US, .AX = Australia, ...).
Exchange rates to the US dollar are saved too, so the Invest section can turn
your money into whole shares priced in other currencies.

Writes data/prices.js, which index.html loads with a plain <script> tag
(this also works when the page is opened straight from disk).

    python scripts/fetch_prices.py            # 10 years of history
    python scripts/fetch_prices.py --years 5
"""

import argparse
import json
import os
import sys
import time
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WATCHLIST_FILE = os.path.join(ROOT, "watchlist.json")
OUTPUT_FILE = os.path.join(ROOT, "data", "prices.js")
HOSTS = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]
USER_AGENT = "Mozilla/5.0 (compatible; share-odds/1.0)"

# Ticker suffix -> (market name, index fund its shares are compared with, index name).
# Funds are used rather than raw indices because their adjusted prices include dividends.
MARKETS = {
    "": ("US", "SPY", "S&P 500"),                 # SPDR S&P 500 ETF
    ".AX": ("Australia", "STW.AX", "ASX 200"),    # SPDR S&P/ASX 200 Fund
    ".NZ": ("New Zealand", "FNZ.NZ", "NZX 50"),   # Smartshares NZ Top 50
    ".L": ("UK", "ISF.L", "FTSE 100"),            # iShares Core FTSE 100
    ".DE": ("Germany", "EXS1.DE", "DAX"),         # iShares Core DAX
    ".TO": ("Canada", "XIU.TO", "TSX 60"),        # iShares S&P/TSX 60
    ".T": ("Japan", "1306.T", "TOPIX"),           # NEXT FUNDS TOPIX ETF
    ".HK": ("Hong Kong", "2800.HK", "Hang Seng"), # Tracker Fund of Hong Kong
}
BENCHMARKS = {sfx: m[1] for sfx, m in MARKETS.items()}


# Currencies the app lets you invest from, besides those the shares are priced in.
FUNDS_CURRENCIES = ["AUD", "USD", "NZD", "GBP", "EUR", "CAD", "JPY", "HKD"]


def base_currency(cur):
    """London prices come in pence (GBp): the exchange rate is the pound's."""
    return "GBP" if cur in ("GBp", "GBX") else cur


def fetch_fx(currencies):
    """US dollars per one unit of each currency, from Yahoo's latest daily close."""
    usd_per, days, errors = {"USD": 1.0}, [], {}
    for cur in sorted(set(currencies) - {"USD"}):
        try:
            r = parse_chart(fetch_chart(f"{cur}USD=X", 1))
            usd_per[cur] = r["close"][-1]
            days.append(r["dates"][-1])
            print(f"{cur}USD      ok  {usd_per[cur]:.6g} on {r['dates'][-1]}")
        except Exception as e:
            errors[cur] = str(e)
            print(f"{cur}USD      FAILED  {e}")
        time.sleep(0.4)
    return {"base": "USD", "date": max(days) if days else "", "usdPer": usd_per, "errors": errors}


def suffix_of(ticker):
    return ticker[ticker.rfind("."):] if "." in ticker else ""


def fetch_chart(ticker, years):
    params = urllib.parse.urlencode({
        "range": f"{years}y",
        "interval": "1d",
        "events": "div,split",
        "includeAdjustedClose": "true",
    })
    last_error = None
    for host in HOSTS:
        url = f"https://{host}/v8/finance/chart/{urllib.parse.quote(ticker)}?{params}"
        for attempt in range(3):
            try:
                req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
                with urllib.request.urlopen(req, timeout=30) as resp:
                    payload = json.loads(resp.read().decode("utf-8"))
                chart = payload.get("chart", {})
                if chart.get("error"):
                    raise RuntimeError(chart["error"].get("description") or "unknown symbol")
                result = (chart.get("result") or [None])[0]
                if not result:
                    raise RuntimeError("no data returned")
                return result
            except urllib.error.HTTPError as e:
                last_error = f"HTTP {e.code}"
                if e.code == 404:
                    break
            except Exception as e:  # network hiccup or bad payload
                last_error = str(e)
            time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(last_error or "download failed")


def clean(dates, prices):
    """Drops two kinds of bad data Yahoo sometimes serves.

    - A price frozen for 10+ days at the very start of the history (no real trading).
    - A spike of up to 5 days that jumps 60% or more and then returns to within
      15% of where it started (for example one bar quoted at a tenth of the price).
    Returns the cleaned lists and a short note for each fix.
    """
    notes = []
    run = 1
    while run < len(prices) and prices[run] == prices[0]:
        run += 1
    if run >= 10:
        notes.append(f"dropped {run} frozen days from {dates[0]}")
        dates, prices = dates[run:], prices[run:]
    i = 1
    while i < len(prices):
        jump = prices[i] / prices[i - 1]
        if jump > 1.6 or jump < 1 / 1.6:
            for k in range(i, min(len(prices) - 1, i + 5)):
                back = prices[k + 1] / prices[i - 1]
                if 0.85 < back < 1.18:
                    notes.append(f"dropped {k - i + 1}-day spike at {dates[i]}")
                    dates, prices = dates[:i] + dates[k + 1:], prices[:i] + prices[k + 1:]
                    break
        i += 1
    return dates, prices, notes


def parse_chart(result):
    meta = result.get("meta", {})
    stamps = result.get("timestamp") or []
    indicators = result.get("indicators", {})
    adj = (indicators.get("adjclose") or [{}])[0].get("adjclose")
    raw = (indicators.get("quote") or [{}])[0].get("close")
    closes = adj or raw or []
    offset = meta.get("gmtoffset") or 0

    dates, prices = [], []
    for ts, px in zip(stamps, closes):
        if px is None or px <= 0:
            continue
        day = (datetime.fromtimestamp(ts, timezone.utc) + timedelta(seconds=offset)).strftime("%Y-%m-%d")
        value = float(f"{px:.6g}")
        if dates and dates[-1] == day:  # Yahoo sometimes repeats the live bar
            prices[-1] = value
            continue
        dates.append(day)
        prices.append(value)

    dates, prices, notes = clean(dates, prices)
    for note in notes:
        print(f"[{meta.get('symbol')}: {note}]", end=" ")
    if len(prices) < 30:
        raise RuntimeError(f"only {len(prices)} days of prices")

    return {
        "name": meta.get("longName") or meta.get("shortName") or meta.get("symbol"),
        "currency": meta.get("currency") or "",
        "exchange": meta.get("fullExchangeName") or meta.get("exchangeName") or "",
        "type": meta.get("instrumentType") or "",
        "dates": dates,
        "close": prices,
    }


def encode_dates(dates):
    """First date plus the day gaps between trading days: about a sixth of the size."""
    days = [datetime.strptime(d, "%Y-%m-%d") for d in dates]
    return dates[0], [(b - a).days for a, b in zip(days, days[1:])]


# Appended to data/prices.js: turns {start, gaps} back into a list of dates on load.
DECODER = """(function (d) {
  for (var k in d.shares) {
    var s = d.shares[k];
    if (!s.gaps) continue;
    var t = Date.parse(s.start + 'T00:00:00Z'), out = [s.start];
    for (var i = 0; i < s.gaps.length; i++) { t += s.gaps[i] * 864e5; out.push(new Date(t).toISOString().slice(0, 10)); }
    s.dates = out; delete s.start; delete s.gaps;
  }
})(window.SHARE_DATA);
"""


def write_data(data, path=OUTPUT_FILE):
    compact = dict(data)
    compact["shares"] = {}
    for ticker, s in data["shares"].items():
        c = {k: v for k, v in s.items() if k != "dates"}
        c["start"], c["gaps"] = encode_dates(s["dates"])
        compact["shares"][ticker] = c
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write("/* Generated by scripts/fetch_prices.py - do not edit by hand. */\n")
        f.write("window.SHARE_DATA = ")
        json.dump(compact, f, separators=(",", ":"))
        f.write(";\n")
        f.write(DECODER)


def markets_for(tickers, shares):
    """Market name and index fund for every suffix used in the watchlist."""
    out = {}
    order = list(MARKETS)
    for sfx in sorted({suffix_of(t) for t in tickers}, key=lambda x: (order.index(x) if x in order else len(order), x)):
        name, idx, idx_name = MARKETS.get(sfx, (sfx.lstrip("."), None, None))
        out[sfx] = {"name": name, "index": idx if idx in shares else None, "indexName": idx_name if idx in shares else None}
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--years", type=int, default=10, help="years of history to download (default 10)")
    args = parser.parse_args()

    with open(WATCHLIST_FILE) as f:
        watchlist = [t.strip().upper() for t in json.load(f) if t.strip()]

    wanted = {BENCHMARKS[s] for s in {suffix_of(t) for t in watchlist} if s in BENCHMARKS}
    extra = sorted(wanted - set(watchlist))

    shares, errors = {}, {}
    for ticker in list(dict.fromkeys(watchlist)) + extra:
        print(f"{ticker:<10}", end=" ", flush=True)
        try:
            shares[ticker] = parse_chart(fetch_chart(ticker, args.years))
            s = shares[ticker]
            if ticker in extra:
                s["benchmarkOnly"] = True
            print(f"ok  {len(s['close'])} days  {s['dates'][0]} -> {s['dates'][-1]}")
        except Exception as e:
            errors[ticker] = str(e)
            print(f"FAILED  {e}")
        time.sleep(0.4)

    if not shares:
        print("No data downloaded; leaving the existing data file untouched.", file=sys.stderr)
        sys.exit(1)

    markets = markets_for(watchlist, shares)
    fx = fetch_fx({base_currency(s.get("currency") or "") for s in shares.values()} - {""} | set(FUNDS_CURRENCIES))
    data = {
        "updated": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
        "source": "Yahoo Finance daily adjusted close",
        "shares": shares,
        "markets": markets,
        "benchmarks": {sfx: m["index"] for sfx, m in markets.items() if m["index"]},
        "fx": fx,
        "errors": errors,
    }
    write_data(data)
    print(f"\nWrote {OUTPUT_FILE}: {len(shares)} shares, {len(errors)} failed.")


if __name__ == "__main__":
    main()
