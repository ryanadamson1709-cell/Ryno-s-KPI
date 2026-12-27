"""Latest prices for every share in data/prices.js.

For each share: the latest traded price (live during market hours; Yahoo
delays some exchanges by 15-20 minutes), the previous close, and the last
month of daily closes, so the app can fill any gap since the last full
download. Writes data/live.json, which the app merges into its history.

    python scripts/live_quotes.py              # all shares in data/prices.js
    python scripts/live_quotes.py --print      # also print a summary
    python scripts/live_quotes.py --also WOW.AX,PLTR   # plus stocks added at runtime
"""

import argparse
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fetch_prices as F  # noqa: E402  (same downloader and data cleaning)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PRICES_FILE = os.path.join(ROOT, "data", "prices.js")
OUTPUT_FILE = os.path.join(ROOT, "data", "live.json")


def tickers_in_data():
    raw = open(PRICES_FILE).read()
    data = json.loads(raw[raw.index("=") + 1:raw.index(";\n")])
    return list(data["shares"])


def quote(ticker):
    params = "range=1mo&interval=1d&events=div,split&includeAdjustedClose=true"
    last_error = None
    for host in F.HOSTS:
        try:
            req = F.urllib.request.Request(
                f"https://{host}/v8/finance/chart/{F.urllib.parse.quote(ticker)}?{params}",
                headers={"User-Agent": F.USER_AGENT})
            with F.urllib.request.urlopen(req, timeout=20) as resp:
                result = json.loads(resp.read().decode("utf-8"))["chart"]["result"][0]
            break
        except Exception as e:  # try the other host
            last_error = e
    else:
        raise RuntimeError(str(last_error))

    meta = result.get("meta", {})
    offset = meta.get("gmtoffset") or 0
    stamps = result.get("timestamp") or []
    ind = result.get("indicators", {})
    closes = (ind.get("adjclose") or [{}])[0].get("adjclose") or (ind.get("quote") or [{}])[0].get("close") or []
    bars = []
    for ts, px in zip(stamps, closes):
        if px is None or px <= 0:
            continue
        day = (datetime.fromtimestamp(ts, timezone.utc) + timedelta(seconds=offset)).strftime("%Y-%m-%d")
        if bars and bars[-1][0] == day:
            bars[-1][1] = px
        else:
            bars.append([day, px])
    if bars:
        dates, prices, _ = F.clean([b[0] for b in bars], [b[1] for b in bars])
        bars = [list(b) for b in zip(dates, prices)]

    price = meta.get("regularMarketPrice")
    t = meta.get("regularMarketTime")
    if not price or not t:
        raise RuntimeError("no current price")
    day = (datetime.fromtimestamp(t, timezone.utc) + timedelta(seconds=offset)).strftime("%Y-%m-%d")
    # the latest bar is the live price for its trading day
    if bars and bars[-1][0] == day:
        bars[-1][1] = price
    elif not bars or bars[-1][0] < day:
        bars.append([day, price])
    prev = bars[-2][1] if len(bars) > 1 else meta.get("chartPreviousClose")
    sig = lambda x: float(f"{x:.6g}")  # noqa: E731
    return {
        "cur": meta.get("currency") or "",
        "p": sig(price),
        "pc": sig(prev) if prev else None,
        "t": int(t),
        "d": day,
        "bars": [[d, sig(c)] for d, c in bars],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--print", action="store_true", help="print a summary")
    parser.add_argument("--also", default="", help="extra tickers, comma separated (stocks added at runtime)")
    args = parser.parse_args()

    tickers = tickers_in_data()
    extra_dir = os.path.join(ROOT, "data", "extra")
    if os.path.isdir(extra_dir):
        tickers += [f[:-5] for f in sorted(os.listdir(extra_dir)) if f.endswith(".json")]
    tickers += [t.strip().upper() for t in args.also.split(",") if t.strip()]
    tickers = list(dict.fromkeys(tickers))
    started = time.time()
    quotes, errors = {}, {}

    def one(t):
        try:
            return t, quote(t), None
        except Exception as e:
            return t, None, str(e)

    with ThreadPoolExecutor(max_workers=8) as pool:
        for t, q, err in pool.map(one, tickers):
            if q:
                quotes[t] = q
            else:
                errors[t] = err

    if not quotes:
        print("No quotes downloaded; leaving data/live.json untouched.", file=sys.stderr)
        sys.exit(1)
    out = {
        "updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": "Yahoo Finance; some exchanges are delayed 15-20 minutes",
        "quotes": quotes,
        "errors": errors,
    }
    with open(OUTPUT_FILE, "w") as f:
        json.dump(out, f, separators=(",", ":"))
    if args.print:
        for t, q in list(quotes.items())[:8]:
            chg = (q["p"] / q["pc"] - 1) * 100 if q.get("pc") else 0
            print(f"{t:<9} {q['cur']:<4} {q['p']:>10}  {chg:+.2f}%  {q['d']}  {len(q['bars'])} bars")
    print(f"Wrote {OUTPUT_FILE}: {len(quotes)} quotes, {len(errors)} failed, {time.time() - started:.1f}s, {os.path.getsize(OUTPUT_FILE) // 1024} KB")


if __name__ == "__main__":
    main()
