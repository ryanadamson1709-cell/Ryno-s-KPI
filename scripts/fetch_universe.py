"""Download the whole S&P 500 plus one index fund per sector, for the US scan tab.

The member list and each company's GICS sector come from the open
datasets/s-and-p-500-companies list on GitHub. Prices are Yahoo Finance's
daily dividend- and split-adjusted closes, the same source as fetch_prices.py.

About 515 series of 10 years would be some 12 MB as plain prices, so the file
stores what the engine needs instead: one shared trading calendar (SPY's days)
and, per share, its daily log returns in basis points packed as 16-bit numbers
(base64), plus the last close. The page rebuilds the price series from those.
Rounding each day to 0.01% moves a 10-year price path by about 0.15% at most.

Writes data/universe.json (not committed: it is rebuilt each day).

    python scripts/fetch_universe.py               # 10 years, whole S&P 500
    python scripts/fetch_universe.py --years 5
    python scripts/fetch_universe.py --limit 40    # quick test with the first 40
"""

import argparse
import base64
import csv
import io
import json
import math
import os
import struct
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fetch_prices import USER_AGENT, encode_dates, fetch_chart, parse_chart  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUTPUT_FILE = os.path.join(ROOT, "data", "universe.json")
MEMBERS_URL = "https://raw.githubusercontent.com/datasets/s-and-p-500-companies/main/data/constituents.csv"
MARKET_FUND = "SPY"

# GICS sector -> (short name, SPDR Select Sector fund that holds that sector of the S&P 500)
SECTORS = {
    "Information Technology": ("Technology", "XLK"),
    "Communication Services": ("Communication", "XLC"),
    "Consumer Discretionary": ("Consumer discretionary", "XLY"),
    "Consumer Staples": ("Consumer staples", "XLP"),
    "Health Care": ("Health care", "XLV"),
    "Financials": ("Financials", "XLF"),
    "Industrials": ("Industrials", "XLI"),
    "Energy": ("Energy", "XLE"),
    "Materials": ("Materials", "XLB"),
    "Utilities": ("Utilities", "XLU"),
    "Real Estate": ("Real estate", "XLRE"),
}


def load_members():
    req = urllib.request.Request(MEMBERS_URL, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=30) as resp:
        text = resp.read().decode("utf-8")
    members = []
    for row in csv.DictReader(io.StringIO(text)):
        sym = (row.get("Symbol") or "").strip().upper()
        sector = (row.get("GICS Sector") or "").strip()
        if not sym or sector not in SECTORS:
            continue
        members.append({
            "symbol": sym,
            "name": (row.get("Security") or sym).strip(),
            "sector": sector,
            "industry": (row.get("GICS Sub-Industry") or "").strip(),
        })
    return members


def yahoo_symbol(sym):
    return sym.replace(".", "-")  # BRK.B -> BRK-B


def download(sym, years):
    try:
        return sym, parse_chart(fetch_chart(yahoo_symbol(sym), years)), None
    except Exception as e:  # one bad symbol must not stop the scan
        return sym, None, str(e)


def pack(calendar_index, series):
    """Returns (first calendar day, last close, base64 of int16 log returns in basis points).

    Days the share did not trade (halts) carry the previous close, i.e. a zero return.
    """
    closes = {}
    for d, px in zip(series["dates"], series["close"]):
        if d in calendar_index:
            closes[calendar_index[d]] = px
    if not closes:
        return None
    first = min(closes)
    last_day = max(closes)
    prev = closes[first]
    out = []
    for i in range(first + 1, len(calendar_index)):
        px = closes.get(i, prev)
        bp = round(math.log(px / prev) * 10000)
        out.append(max(-32767, min(32767, bp)))
        prev = px
    raw = struct.pack("<%dh" % len(out), *out)
    return first, prev, base64.b64encode(raw).decode("ascii"), last_day


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--years", type=int, default=10, help="years of history (default 10)")
    parser.add_argument("--limit", type=int, default=0, help="only the first N members (for testing)")
    parser.add_argument("--workers", type=int, default=6, help="downloads at once (default 6)")
    args = parser.parse_args()

    members = load_members()
    if args.limit:
        members = members[: args.limit]
    funds = [MARKET_FUND] + [etf for _, etf in SECTORS.values()]
    print(f"{len(members)} S&P 500 members, {len(funds)} funds")

    wanted = funds + [m["symbol"] for m in members]
    got, errors = {}, {}
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        for n, (sym, series, err) in enumerate(pool.map(lambda s: download(s, args.years), wanted), 1):
            if series:
                got[sym] = series
            else:
                errors[sym] = err
            if n % 50 == 0 or n == len(wanted):
                print(f"  {n}/{len(wanted)} downloaded, {len(errors)} failed", flush=True)

    if MARKET_FUND not in got:
        print("Could not download SPY, which sets the calendar; leaving the old file in place.", file=sys.stderr)
        sys.exit(1)

    calendar = got[MARKET_FUND]["dates"]
    index = {d: i for i, d in enumerate(calendar)}
    start, gaps = encode_dates(calendar)

    def entry(sym, extra):
        packed = pack(index, got[sym])
        if not packed:
            errors[sym] = "no days in common with SPY"
            return None
        first, last, rets, last_day = packed
        if len(calendar) - first < 250:
            errors[sym] = f"only {len(calendar) - first} days of prices"
            return None
        e = {"o": first, "l": float(f"{last:.6g}"), "r": rets}
        if last_day < len(calendar) - 1:
            e["stale"] = calendar[last_day]
        e.update(extra)
        return e

    sectors = []
    for gics, (short, etf) in SECTORS.items():
        sectors.append({"name": short, "gics": gics, "fund": etf})
    sector_no = {s["gics"]: i for i, s in enumerate(sectors)}

    out_funds = {}
    for sym in funds:
        if sym in got:
            e = entry(sym, {"n": got[sym]["name"]})
            if e:
                out_funds[sym] = e
    shares = {}
    for m in members:
        if m["symbol"] in got:
            e = entry(m["symbol"], {"n": m["name"], "s": sector_no[m["sector"]], "i": m["industry"]})
            if e:
                shares[m["symbol"]] = e

    data = {
        "updated": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC"),
        "source": "Yahoo Finance daily adjusted close; S&P 500 members and GICS sectors from datasets/s-and-p-500-companies",
        "format": "o = first day in the calendar, l = last close, r = base64 int16 little-endian daily log returns in basis points from day o+1",
        "calendar": {"start": start, "gaps": gaps},
        "market": MARKET_FUND,
        "sectors": sectors,
        "funds": out_funds,
        "shares": shares,
        "errors": errors,
    }
    os.makedirs(os.path.dirname(OUTPUT_FILE), exist_ok=True)
    with open(OUTPUT_FILE, "w") as f:
        json.dump(data, f, separators=(",", ":"))
    size = os.path.getsize(OUTPUT_FILE) / 1e6
    print(f"Wrote {OUTPUT_FILE}: {len(shares)} shares, {len(out_funds)} funds, {len(errors)} failed, {size:.1f} MB, "
          f"{calendar[0]} to {calendar[-1]}")
    for sym, err in sorted(errors.items()):
        print(f"  {sym}: {err}")


if __name__ == "__main__":
    main()
