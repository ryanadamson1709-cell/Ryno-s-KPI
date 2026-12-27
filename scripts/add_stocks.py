"""Download 10 years of prices for extra tickers, ready to load into Share Odds.

    python scripts/add_stocks.py WOW.AX PLTR          # writes data/extra/<ticker>.json
    python scripts/add_stocks.py WOW.AX --watchlist   # also adds them to watchlist.json

Each file is one stock in the same compact form as data/prices.js (dates as a
start date plus day gaps). Inside Claude, Claude writes these files into the
page's own storage (collection "stocks"), and the open page adds them to every
tab. With --watchlist they are also added for the GitHub Pages website.
"""

import argparse
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fetch_prices as F  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, "data", "extra")
TICKER = re.compile(r"^[A-Z0-9][A-Z0-9.\-^=]{0,14}$")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("tickers", nargs="+", help="Yahoo Finance symbols, e.g. WOW.AX PLTR 7974.T")
    parser.add_argument("--years", type=int, default=10)
    parser.add_argument("--watchlist", action="store_true", help="also add them to watchlist.json")
    args = parser.parse_args()

    os.makedirs(OUT_DIR, exist_ok=True)
    added = []
    for raw in args.tickers:
        t = raw.strip().upper()
        if not TICKER.match(t):
            print(f"{raw:<10} skipped: not a ticker")
            continue
        try:
            s = F.parse_chart(F.fetch_chart(t, args.years))
        except Exception as e:
            print(f"{t:<10} FAILED: {e}")
            continue
        start, gaps = F.encode_dates(s["dates"])
        doc = {k: v for k, v in s.items() if k != "dates"}
        doc.update({"symbol": t, "start": start, "gaps": gaps, "market": F.suffix_of(t)})
        path = os.path.join(OUT_DIR, t + ".json")
        with open(path, "w") as f:
            json.dump(doc, f, separators=(",", ":"))
        added.append(t)
        print(f"{t:<10} ok  {s['name']}  {len(s['close'])} days from {s['dates'][0]}  {os.path.getsize(path) // 1024} KB")

    if args.watchlist and added:
        path = os.path.join(ROOT, "watchlist.json")
        wl = json.load(open(path))
        wl += [t for t in added if t not in wl]
        with open(path, "w") as f:
            f.write("[\n" + ",\n".join(f'  "{t}"' for t in wl) + "\n]\n")
        print(f"Added to watchlist.json: {', '.join(added)}")


if __name__ == "__main__":
    main()
