"""Download daily price history for every ticker in watchlist.json.

Uses Yahoo Finance's public chart endpoint (no API key). Prices are
dividend- and split-adjusted closes, so returns include dividends.

Each market's index fund is downloaded too (SPY for US shares, STW.AX for
ASX shares, ...) so the app can show the chance of beating the index.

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

# Ticker suffix -> index fund that shares from that market are compared with.
# Funds are used rather than raw indices because their adjusted prices include dividends.
BENCHMARKS = {
    "": "SPY",         # US: SPDR S&P 500 ETF
    ".AX": "STW.AX",   # Australia: SPDR S&P/ASX 200 Fund
    ".L": "ISF.L",     # London: iShares Core FTSE 100
    ".TO": "XIU.TO",   # Toronto: iShares S&P/TSX 60
}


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

    data = {
        "updated": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
        "source": "Yahoo Finance daily adjusted close",
        "shares": shares,
        "benchmarks": {sfx: t for sfx, t in BENCHMARKS.items() if t in shares},
        "errors": errors,
    }
    os.makedirs(os.path.dirname(OUTPUT_FILE), exist_ok=True)
    with open(OUTPUT_FILE, "w") as f:
        f.write("/* Generated by scripts/fetch_prices.py - do not edit by hand. */\n")
        f.write("window.SHARE_DATA = ")
        json.dump(data, f, separators=(",", ":"))
        f.write(";\n")
    print(f"\nWrote {OUTPUT_FILE}: {len(shares)} shares, {len(errors)} failed.")


if __name__ == "__main__":
    main()
