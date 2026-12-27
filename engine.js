/*
 * Share Odds engine.
 *
 * Estimates the chance that an investment in a share ends in profit after a
 * chosen holding period, and the chance it beats simply buying the market
 * index over the same days, from that share's own price history.
 *
 * Two estimates are produced for every share:
 *   1. Monte Carlo: thousands of price paths built by stitching together
 *      blocks of the share's real daily returns (stationary block bootstrap),
 *      so fat tails and volatile spells are kept. The index is sampled on the
 *      very same days, so "beat the index" compares like with like.
 *   2. Backtest: every real holding period in the lookback window, i.e. "if I
 *      had bought on each past day, how often did it make money?"
 *
 * Each path is run through the same trade model:
 *   - stake of 1, position size = leverage x stake (leverage 1 = plain purchase)
 *   - trading cost charged on the position value at entry and at exit
 *   - with leverage: financing charged daily on the borrowed part,
 *     (leverage - 1) x stake, and the broker closes the trade if equity falls
 *     below `closeOut` x the margin the position needs
 *   - a plain cash purchase (1x long) can't be margin-called
 *   - optional negative-balance protection floors the loss at the stake
 *
 * Works in the browser (window.ShareOdds) and in Node (require('./engine')).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ShareOdds = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const TRADING_DAYS = 252;

  const DEFAULTS = {
    leverage: 1,          // position size / stake
    direction: 1,         // 1 = long (buy), -1 = short (sell)
    horizon: 21,          // holding period in trading days
    financeRate: 0.07,    // yearly interest on the borrowed part
    costPerSide: 0.001,   // spread + commission, fraction of position value, each way
    closeOut: 0.5,        // margin close-out level (0.5 = 50% of required margin)
    negativeBalanceProtection: true,
  };

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function hashString(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  }

  /* One seed per share, history length and holding period, so results are repeatable. */
  function seedFor(symbol, lookbackYears, horizon) {
    return hashString(symbol + '|' + lookbackYears + '|' + horizon);
  }

  function withDefaults(params) {
    const p = Object.assign({}, DEFAULTS, params || {});
    p.leverage = Math.max(1, Number(p.leverage) || 1);
    p.direction = p.direction < 0 ? -1 : 1;
    p.horizon = Math.max(1, Math.round(p.horizon));
    return p;
  }

  /* Borrowing (leverage) or short selling: the broker can close the trade. */
  function isMarginTrade(p) {
    return p.leverage > 1 || p.direction < 0;
  }

  /* Return of simply buying the index with cash and holding it: price ratio r, cost c each way. */
  function cashReturn(r, c) {
    return r * (1 - c) - c - 1;
  }

  /*
   * Runs one trade along `path`, where path[t] is the price after t+1 days
   * divided by the entry price. Returns final equity per 1 of stake and sets
   * ctx.called / ctx.exitDay.
   */
  function runTrade(path, H, p, ctx) {
    const L = p.leverage;
    const dir = p.direction;
    const c = p.costPerSide;
    const start = 1 - c * L;
    let eq = start;
    let r = 1;
    ctx.called = false;
    ctx.exitDay = H;
    if (!isMarginTrade(p)) {
      // a plain purchase only depends on where the price ends up
      r = path[H - 1];
      eq = start + (r - 1);
    } else {
      const finPerDay = (p.financeRate / TRADING_DAYS) * (L - 1);
      for (let t = 0; t < H; t++) {
        r = path[t];
        eq = start + dir * L * (r - 1) - finPerDay * (t + 1);
        // margin required for the open position is (L * r) / L = r
        if (eq < p.closeOut * r) {
          ctx.called = true;
          ctx.exitDay = t + 1;
          break;
        }
      }
    }
    let final = eq - c * L * r;
    if (p.negativeBalanceProtection && final < 0) final = 0;
    return final;
  }

  function logReturns(closes) {
    const out = new Float64Array(Math.max(0, closes.length - 1));
    for (let i = 1; i < closes.length; i++) out[i - 1] = Math.log(closes[i] / closes[i - 1]);
    return out;
  }

  function quantile(sorted, q) {
    if (!sorted.length) return NaN;
    const pos = (sorted.length - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  }

  function summarize(outcomes, calls, beats, extra) {
    const n = outcomes.length;
    const sorted = Float64Array.from(outcomes).sort();
    let sum = 0;
    let wins = 0;
    let wiped = 0;
    let down20 = 0;
    for (let i = 0; i < n; i++) {
      const x = outcomes[i];
      sum += x;
      if (x > 0) wins++;
      if (x <= -0.2) down20++;
      if (x <= -0.99) wiped++;
    }
    return Object.assign({
      n,
      pProfit: n ? wins / n : NaN,
      pBeat: beats === null || !n ? null : beats / n,
      pCall: n ? calls / n : NaN,
      pDown20: n ? down20 / n : NaN,
      pWipeout: n ? wiped / n : NaN,
      mean: n ? sum / n : NaN,
      median: quantile(sorted, 0.5),
      p5: quantile(sorted, 0.05),
      p25: quantile(sorted, 0.25),
      p75: quantile(sorted, 0.75),
      p95: quantile(sorted, 0.95),
      outcomes,
    }, extra || {});
  }

  /*
   * Monte Carlo with a stationary block bootstrap of daily log returns.
   * `opts.bench` (optional) holds the index's log returns on the same days;
   * it is sampled on the same days as the share to give the chance of beating it.
   * `opts.seed` makes results repeatable; reusing the seed while changing
   * leverage gives smooth, comparable curves (common random numbers).
   */
  function simulate(rets, params, opts) {
    const p = withDefaults(params);
    const o = Object.assign({ paths: 2000, block: 10, seed: 1, bench: null }, opts || {});
    const n = rets.length;
    const H = p.horizon;
    if (n < 2) return null;
    const rand = mulberry32(o.seed);
    const restart = 1 / (o.block >= 1 ? o.block : 10);
    const gross = new Float64Array(n);
    for (let i = 0; i < n; i++) gross[i] = Math.exp(rets[i]);
    const benchGross = o.bench && o.bench.length === n ? Float64Array.from(o.bench, Math.exp) : null;
    const path = new Float64Array(H);
    const outcomes = new Float64Array(o.paths);
    const ctx = {};
    const margin = isMarginTrade(p);
    let calls = 0;
    let beats = benchGross ? 0 : null;
    for (let k = 0; k < o.paths; k++) {
      let idx = (rand() * n) | 0;
      let level = 1;
      let benchLevel = 1;
      for (let t = 0; t < H; t++) {
        if (t > 0) {
          if (rand() < restart) idx = (rand() * n) | 0;
          else if (++idx === n) idx = 0;
        }
        level *= gross[idx];
        if (margin) path[t] = level;
        if (benchGross) benchLevel *= benchGross[idx];
      }
      path[H - 1] = level;
      const outcome = runTrade(path, H, p, ctx) - 1;
      outcomes[k] = outcome;
      if (ctx.called) calls++;
      if (benchGross && outcome > cashReturn(benchLevel, p.costPerSide)) beats++;
    }
    return summarize(outcomes, calls, beats, { method: 'monte-carlo' });
  }

  /* Every overlapping holding period that fits inside `closes` (index closes on the same days optional). */
  function backtest(closes, params, benchCloses) {
    const p = withDefaults(params);
    const H = p.horizon;
    const windows = closes.length - H;
    if (windows < 1) return null;
    const margin = isMarginTrade(p);
    const bench = benchCloses && benchCloses.length === closes.length ? benchCloses : null;
    const path = new Float64Array(H);
    const outcomes = new Float64Array(windows);
    const ctx = {};
    let calls = 0;
    let beats = bench ? 0 : null;
    for (let s = 0; s < windows; s++) {
      const base = closes[s];
      if (margin) for (let t = 0; t < H; t++) path[t] = closes[s + t + 1] / base;
      else path[H - 1] = closes[s + H] / base;
      const outcome = runTrade(path, H, p, ctx) - 1;
      outcomes[s] = outcome;
      if (ctx.called) calls++;
      if (bench && outcome > cashReturn(bench[s + H] / bench[s], p.costPerSide)) beats++;
    }
    return summarize(outcomes, calls, beats, {
      method: 'backtest',
      independentPeriods: Math.floor(closes.length / H),
    });
  }

  /* Annualised volatility and growth of the underlying share. */
  function shareStats(closes, dates) {
    const rets = logReturns(closes);
    const n = rets.length;
    let mean = 0;
    for (let i = 0; i < n; i++) mean += rets[i];
    mean /= n || 1;
    let v = 0;
    for (let i = 0; i < n; i++) v += (rets[i] - mean) ** 2;
    const vol = Math.sqrt(v / Math.max(1, n - 1)) * Math.sqrt(TRADING_DAYS);
    let years = n / TRADING_DAYS;
    if (dates && dates.length === closes.length) {
      const d0 = Date.parse(dates[0]);
      const d1 = Date.parse(dates[dates.length - 1]);
      if (d1 > d0) years = (d1 - d0) / (365.25 * 864e5);
    }
    const growth = Math.pow(closes[closes.length - 1] / closes[0], 1 / Math.max(years, 1e-9)) - 1;
    let peak = closes[0];
    let maxDrawdown = 0;
    for (const c of closes) {
      if (c > peak) peak = c;
      maxDrawdown = Math.min(maxDrawdown, c / peak - 1);
    }
    return { vol, growth, years, maxDrawdown, days: closes.length };
  }

  /* Runs the Monte Carlo at several leverage levels with the same random paths. */
  function leverageCurve(rets, params, levels, opts) {
    return levels.map(function (L) {
      const r = simulate(rets, Object.assign({}, params, { leverage: L }), opts);
      return { leverage: L, pProfit: r.pProfit, pCall: r.pCall, median: r.median, mean: r.mean, p5: r.p5 };
    });
  }

  /* Runs the Monte Carlo at several holding periods, each with the seed analyzeShare uses. */
  function horizonCurve(symbol, lookbackYears, rets, benchRets, params, horizons, opts) {
    return horizons.map(function (H) {
      const r = simulate(rets, Object.assign({}, params, { horizon: H }),
        Object.assign({}, opts, { seed: seedFor(symbol, lookbackYears, H), bench: benchRets }));
      return { horizon: H, pProfit: r.pProfit, pBeat: r.pBeat, pCall: r.pCall, median: r.median };
    });
  }

  /* Keeps only the days both the share and its index traded. */
  function alignTo(share, bench) {
    const byDate = new Map(bench.dates.map(function (d, i) { return [d, bench.close[i]]; }));
    const close = [];
    const benchClose = [];
    const dates = [];
    share.dates.forEach(function (d, i) {
      const b = byDate.get(d);
      if (b !== undefined) {
        close.push(share.close[i]);
        benchClose.push(b);
        dates.push(d);
      }
    });
    return { close, benchClose, dates };
  }

  /*
   * Full analysis of one share. `share` = { close: [...], dates: [...] }.
   * `opts.lookbackYears` limits history to the most recent N years.
   * `opts.benchmark` = { symbol, close, dates } adds the chance of beating that index.
   */
  function analyzeShare(symbol, share, params, opts) {
    const p = withDefaults(params);
    const o = Object.assign({ paths: 2000, lookbackYears: 5, minDays: 120, block: 10, benchmark: null }, opts || {});
    const b = o.benchmark;
    const useBench = Boolean(b && b.symbol !== symbol && share.dates && b.dates);
    let all = share.close;
    let allDates = share.dates || null;
    let allBench = null;
    if (useBench) {
      const a = alignTo(share, b);
      all = a.close;
      allDates = a.dates;
      allBench = a.benchClose;
    }
    const keep = Math.round(o.lookbackYears * TRADING_DAYS) + 1;
    const from = Math.max(0, all.length - keep);
    const closes = all.slice(from);
    const dates = allDates ? allDates.slice(from) : null;
    const benchCloses = allBench ? allBench.slice(from) : null;
    if (closes.length < o.minDays) {
      return { symbol, error: 'Not enough price history', days: closes.length };
    }
    const rets = logReturns(closes);
    const benchRets = benchCloses ? logReturns(benchCloses) : null;
    const seed = seedFor(symbol, o.lookbackYears, p.horizon);
    const mc = simulate(rets, p, { paths: o.paths, seed, block: o.block, bench: benchRets });
    const bt = closes.length - p.horizon >= 30 ? backtest(closes, p, benchCloses) : null;
    return {
      symbol,
      benchSymbol: useBench ? b.symbol : null,
      stats: shareStats(closes, dates),
      shortHistory: closes.length < keep * 0.95,
      mc,
      bt,
      rets,
      benchRets,
      seed,
      closes,
      dates,
    };
  }

  /* ---------------- portfolios ---------------- */

  function stdev(xs) {
    const n = xs.length;
    if (n < 2) return 0;
    let m = 0;
    for (let i = 0; i < n; i++) m += xs[i];
    m /= n;
    let v = 0;
    for (let i = 0; i < n; i++) v += (xs[i] - m) ** 2;
    return Math.sqrt(v / (n - 1));
  }

  /* Keeps only the days on which every series traded. */
  function alignMany(list) {
    const maps = list.map(function (s) { return new Map(s.dates.map(function (d, i) { return [d, s.close[i]]; })); });
    const dates = list[0].dates.filter(function (d) { return maps.every(function (m) { return m.has(d); }); });
    return { dates, closes: maps.map(function (m) { return dates.map(function (d) { return m.get(d); }); }) };
  }

  /* Correlation of `step`-day log returns (weekly by default, which suits markets in different time zones). */
  function correlationMatrix(closesList, step) {
    const st = step || 5;
    const rets = closesList.map(function (c) {
      const out = [];
      for (let i = st; i < c.length; i += st) out.push(Math.log(c[i] / c[i - st]));
      return out;
    });
    return rets.map(function (a) {
      return rets.map(function (b) {
        const n = Math.min(a.length, b.length);
        let ma = 0, mb = 0;
        for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
        ma /= n; mb /= n;
        let sab = 0, saa = 0, sbb = 0;
        for (let i = 0; i < n; i++) { sab += (a[i] - ma) * (b[i] - mb); saa += (a[i] - ma) ** 2; sbb += (b[i] - mb) ** 2; }
        return saa && sbb ? sab / Math.sqrt(saa * sbb) : 0;
      });
    });
  }

  /* Correlation of two equal-length series of returns (0 when either is flat). */
  function correlation(a, b) {
    const n = Math.min(a.length, b.length);
    if (n < 3) return 0;
    let ma = 0, mb = 0;
    for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
    ma /= n; mb /= n;
    let sab = 0, saa = 0, sbb = 0;
    for (let i = 0; i < n; i++) { sab += (a[i] - ma) * (b[i] - mb); saa += (a[i] - ma) ** 2; sbb += (b[i] - mb) ** 2; }
    return saa && sbb ? sab / Math.sqrt(saa * sbb) : 0;
  }

  /*
   * Rebuilds closing prices from the packed form scripts/fetch_universe.py writes:
   * `r` is base64 of little-endian 16-bit daily log returns in basis points,
   * `last` the final close. Returns closes from the first day to the last.
   */
  function unpackCloses(r, last) {
    const bin = atob(r);
    const n = bin.length >> 1;
    const closes = new Float64Array(n + 1);
    closes[n] = last;
    for (let i = n - 1; i >= 0; i--) {
      let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
      if (v >= 0x8000) v -= 0x10000;
      closes[i] = closes[i + 1] / Math.exp(v / 10000);
    }
    return closes;
  }

  /*
   * How `b` (a sector fund, another share) behaved when `a` (a share) rose.
   * `a` and `b` are closes on the same days. Every H-day window in the history
   * is one observation (windows overlap, as in the backtest).
   *   pUp      share of windows in which b rose
   *   pUpIfUp  share of the windows where a rose in which b rose too
   *   avgIfUp  b's average change over the windows where a rose
   *   corr     correlation of daily log returns
   * This measures moving together, not cause: both usually respond to the same news.
   */
  function coMovement(a, b, H) {
    const n = Math.min(a.length, b.length);
    const out = { windows: 0, aUp: 0, pUp: NaN, pUpIfUp: NaN, avgIfUp: NaN, corr: 0, independent: Math.floor((n - 1) / H) };
    if (n - H < 1) return out;
    let up = 0, aUp = 0, both = 0, sumIfUp = 0;
    for (let s = 0; s + H < n; s++) {
      const ra = a[s + H] / a[s] - 1;
      const rb = b[s + H] / b[s] - 1;
      if (rb > 0) up++;
      if (ra > 0) { aUp++; sumIfUp += rb; if (rb > 0) both++; }
    }
    const w = n - H;
    out.windows = w;
    out.aUp = aUp;
    out.pUp = up / w;
    out.pUpIfUp = aUp ? both / aUp : NaN;
    out.avgIfUp = aUp ? sumIfUp / aUp : NaN;
    out.corr = correlation(logReturns(a.slice(0, n)), logReturns(b.slice(0, n)));
    return out;
  }

  /*
   * Monte Carlo for a buy-and-hold mix: every holding uses the same sampled days,
   * so they rise and fall together as they really did. `weights` sum to 1.
   * `benchList`/`benchWeights` describe the same money put in index funds instead.
   */
  function simulatePortfolio(retsList, weights, benchList, benchWeights, params, opts) {
    const p = withDefaults(params);
    const o = Object.assign({ paths: 2000, block: 10, seed: 1 }, opts || {});
    const k = retsList.length;
    const n = retsList[0].length;
    const H = p.horizon;
    const rand = mulberry32(o.seed);
    const restart = 1 / (o.block >= 1 ? o.block : 10);
    const g = retsList.map(function (r) { return Float64Array.from(r, Math.exp); });
    const gb = benchList ? benchList.map(function (r) { return Float64Array.from(r, Math.exp); }) : null;
    const lv = new Float64Array(k);
    const blv = gb ? new Float64Array(gb.length) : null;
    const path = new Float64Array(H);
    const outcomes = new Float64Array(o.paths);
    const ctx = {};
    let calls = 0;
    let beats = gb ? 0 : null;
    for (let q = 0; q < o.paths; q++) {
      lv.fill(1);
      if (blv) blv.fill(1);
      let idx = (rand() * n) | 0;
      for (let t = 0; t < H; t++) {
        if (t > 0) {
          if (rand() < restart) idx = (rand() * n) | 0;
          else if (++idx === n) idx = 0;
        }
        let v = 0;
        for (let a = 0; a < k; a++) { lv[a] *= g[a][idx]; v += weights[a] * lv[a]; }
        path[t] = v;
        if (blv) for (let j = 0; j < blv.length; j++) blv[j] *= gb[j][idx];
      }
      const outcome = runTrade(path, H, p, ctx) - 1;
      outcomes[q] = outcome;
      if (ctx.called) calls++;
      if (blv) {
        let rb = 0;
        for (let j = 0; j < blv.length; j++) rb += benchWeights[j] * blv[j];
        if (outcome > cashReturn(rb, p.costPerSide)) beats++;
      }
    }
    return summarize(outcomes, calls, beats, { method: 'monte-carlo' });
  }

  /* Every real holding period for the same mix. */
  function backtestPortfolio(closesList, weights, benchList, benchWeights, params) {
    const p = withDefaults(params);
    const H = p.horizon;
    const k = closesList.length;
    const windows = closesList[0].length - H;
    if (windows < 1) return null;
    const margin = isMarginTrade(p);
    const path = new Float64Array(H);
    const outcomes = new Float64Array(windows);
    const ctx = {};
    let calls = 0;
    let beats = benchList ? 0 : null;
    const valueAt = function (s, t) {
      let v = 0;
      for (let a = 0; a < k; a++) v += weights[a] * closesList[a][s + t] / closesList[a][s];
      return v;
    };
    for (let s = 0; s < windows; s++) {
      if (margin) for (let t = 0; t < H; t++) path[t] = valueAt(s, t + 1);
      else path[H - 1] = valueAt(s, H);
      const outcome = runTrade(path, H, p, ctx) - 1;
      outcomes[s] = outcome;
      if (ctx.called) calls++;
      if (benchList) {
        let rb = 0;
        for (let j = 0; j < benchList.length; j++) rb += benchWeights[j] * benchList[j][s + H] / benchList[j][s];
        if (outcome > cashReturn(rb, p.costPerSide)) beats++;
      }
    }
    return summarize(outcomes, calls, beats, { method: 'backtest', independentPeriods: Math.floor(closesList[0].length / H) });
  }

  /*
   * Full analysis of a portfolio.
   * holdings: [{ symbol, weight, share: { dates, close }, bench: { symbol, dates, close } | null }]
   * opts.weighting: 'equal' | 'volatility' | 'custom' (custom uses each holding's weight)
   */
  function analyzePortfolio(holdings, params, opts) {
    const p = withDefaults(params);
    const o = Object.assign({ paths: 2000, lookbackYears: 5, minDays: 120, block: 10, weighting: 'equal' }, opts || {});
    if (!holdings.length) return { error: 'No shares in the portfolio yet' };
    const symbols = holdings.map(function (h) { return h.symbol; });
    const benches = [];
    const benchOf = holdings.map(function (h) {
      if (!h.bench) return -1;
      let j = benches.findIndex(function (b) { return b.symbol === h.bench.symbol; });
      if (j < 0) { benches.push(h.bench); j = benches.length - 1; }
      return j;
    });
    const useBench = benchOf.every(function (j) { return j >= 0; });
    const aligned = alignMany(holdings.map(function (h) { return h.share; }).concat(useBench ? benches : []));
    const keep = Math.round(o.lookbackYears * TRADING_DAYS) + 1;
    const from = Math.max(0, aligned.dates.length - keep);
    const dates = aligned.dates.slice(from);
    const all = aligned.closes.map(function (c) { return c.slice(from); });
    if (dates.length < o.minDays) {
      return { error: 'Only ' + dates.length + ' days on which all of these shares traded', days: dates.length };
    }
    const closes = all.slice(0, holdings.length);
    const benchCloses = useBench ? all.slice(holdings.length) : null;
    const rets = closes.map(logReturns);
    const vols = rets.map(function (r) { return stdev(r) * Math.sqrt(TRADING_DAYS); });
    let raw;
    if (o.weighting === 'volatility') raw = vols.map(function (v) { return v > 0 ? 1 / v : 0; });
    else if (o.weighting === 'custom') raw = holdings.map(function (h) { return Math.max(0, Number(h.weight) || 0); });
    else raw = holdings.map(function () { return 1; });
    let total = raw.reduce(function (a, b) { return a + b; }, 0);
    if (!(total > 0)) { raw = holdings.map(function () { return 1; }); total = raw.length; }
    const weights = raw.map(function (x) { return x / total; });
    const benchWeights = useBench ? benches.map(function (_, j) {
      return weights.reduce(function (a, w, i) { return a + (benchOf[i] === j ? w : 0); }, 0);
    }) : null;
    const benchRets = benchCloses ? benchCloses.map(logReturns) : null;
    const seedKey = 'portfolio|' + symbols.join(',') + '|' + o.lookbackYears;
    const mc = simulatePortfolio(rets, weights, benchRets, benchWeights, p,
      { paths: o.paths, block: o.block, seed: hashString(seedKey + '|' + p.horizon) });
    const bt = dates.length - p.horizon >= 30 ? backtestPortfolio(closes, weights, benchCloses, benchWeights, p) : null;
    return {
      symbols,
      weights,
      vols,
      benchSymbols: useBench ? benches.map(function (b) { return b.symbol; }) : [],
      benchWeights,
      mc,
      bt,
      corr: correlationMatrix(closes, 5),
      rets,
      benchRets,
      seedKey,
      dates,
      days: dates.length,
      shortHistory: dates.length < keep * 0.95,
    };
  }

  /* Portfolio odds across holding periods, each with the seed analyzePortfolio would use. */
  function portfolioHorizonCurve(pf, params, horizons, opts) {
    return horizons.map(function (H) {
      const r = simulatePortfolio(pf.rets, pf.weights, pf.benchRets, pf.benchWeights, Object.assign({}, params, { horizon: H }),
        Object.assign({ paths: 2000, block: 10 }, opts, { seed: hashString(pf.seedKey + '|' + H) }));
      return { horizon: H, pProfit: r.pProfit, pBeat: r.pBeat, pCall: r.pCall, median: r.median };
    });
  }

  /* ---------------- trade plans (exit rules, as set at a broker) ---------------- */

  const EXITS = ['profit', 'trail', 'loss', 'closeout', 'time'];

  function withPlanDefaults(plan) {
    const q = Object.assign({
      direction: 1,          // 1 = buy, -1 = sell
      exposure: 1,           // position value / account balance
      marginRate: 0.2,       // margin the broker asks for, fraction of position value (0.2 = 5:1)
      closeOut: 0.5,         // broker closes everything when equity < closeOut x margin
      costPerSide: 0.001,    // spread, fraction of position value, each way
      financeRate: 0.07,     // yearly overnight funding, charged on the full position value (CFD style)
      takeProfit: 0,         // close when the price has moved this much in your favour (0 = off)
      stopLoss: 0,           // close when the price has moved this much against you (0 = off)
      trailing: 0,           // close when the price falls this far from its best point (0 = off)
      negativeBalanceProtection: true,
    }, plan || {});
    q.direction = q.direction < 0 ? -1 : 1;
    q.exposure = Math.max(1e-6, Number(q.exposure) || 1);
    q.normalized = true;
    return q;
  }

  /*
   * Price move (in your favour, as a fraction) at which the broker closes the trade:
   * equity = closeOut x margin. `finAcc` is funding paid so far per 1 of account.
   */
  function closeOutMove(plan, finAcc) {
    const q = plan.normalized ? plan : withPlanDefaults(plan);
    const L = q.exposure;
    const start = 1 - q.costPerSide * L;
    const need = q.closeOut * q.marginRate * L;
    return (need - start + (finAcc || 0)) / (L * (1 - q.closeOut * q.marginRate * q.direction));
  }

  /*
   * Runs one planned trade along `path` (price after t+1 days / entry price), checking the exit
   * levels at each daily close. Levels fill at their own price (real orders can slip on gaps).
   * Returns final account value per 1 of account; ctx.exit = one of EXITS, ctx.day = days held.
   */
  function runPlan(path, H, plan, ctx) {
    const q = plan.normalized ? plan : withPlanDefaults(plan);
    const L = q.exposure;
    const dir = q.direction;
    const c = q.costPerSide;
    const finDay = (q.financeRate / TRADING_DAYS) * L;
    let best = 0;
    let exitMove = null;
    ctx.exit = 'time';
    ctx.day = H;
    for (let t = 0; t < H; t++) {
      const m = dir * (path[t] - 1);
      const finAcc = finDay * (t + 1);
      if (q.takeProfit > 0 && m >= q.takeProfit) { exitMove = q.takeProfit; ctx.exit = 'profit'; ctx.day = t + 1; break; }
      // the adverse level crossed first is the highest one below the previous price
      let level = -Infinity;
      let kind = null;
      if (q.stopLoss > 0 && m <= -q.stopLoss && -q.stopLoss > level) { level = -q.stopLoss; kind = 'loss'; }
      if (q.trailing > 0 && best - m >= q.trailing && best - q.trailing > level) { level = best - q.trailing; kind = 'trail'; }
      const co = closeOutMove(q, finAcc);
      if (m <= co && co > level) { level = co; kind = 'closeout'; }
      if (kind) { exitMove = level; ctx.exit = kind; ctx.day = t + 1; break; }
      if (m > best) best = m;
    }
    if (exitMove === null) exitMove = dir * (path[H - 1] - 1);
    const r = 1 + dir * exitMove;
    let final = 1 - c * L + L * exitMove - finDay * ctx.day - c * L * r;
    if (q.negativeBalanceProtection && final < 0) final = 0;
    return final;
  }

  function summarizePlan(outcomes, exits, days, extra) {
    const n = outcomes.length;
    const by = {};
    EXITS.forEach(function (k) { by[k] = { count: 0, sum: 0 }; });
    let daySum = 0;
    for (let i = 0; i < n; i++) { by[exits[i]].count++; by[exits[i]].sum += outcomes[i]; daySum += days[i]; }
    const exitStats = {};
    EXITS.forEach(function (k) { exitStats[k] = { p: n ? by[k].count / n : 0, avg: by[k].count ? by[k].sum / by[k].count : null }; });
    return summarize(outcomes, by.closeout.count, null, Object.assign({ exits: exitStats, avgDays: n ? daySum / n : NaN }, extra || {}));
  }

  /* Monte Carlo of a planned trade (same block bootstrap as `simulate`). */
  function simulatePlan(rets, plan, H, opts) {
    const q = withPlanDefaults(plan);
    const o = Object.assign({ paths: 2000, block: 10, seed: 1 }, opts || {});
    const n = rets.length;
    const rand = mulberry32(o.seed);
    const restart = 1 / (o.block >= 1 ? o.block : 10);
    const gross = Float64Array.from(rets, Math.exp);
    const path = new Float64Array(H);
    const outcomes = new Float64Array(o.paths);
    const exits = new Array(o.paths);
    const days = new Float64Array(o.paths);
    const ctx = {};
    for (let k = 0; k < o.paths; k++) {
      let idx = (rand() * n) | 0;
      let level = 1;
      for (let t = 0; t < H; t++) {
        if (t > 0) {
          if (rand() < restart) idx = (rand() * n) | 0;
          else if (++idx === n) idx = 0;
        }
        level *= gross[idx];
        path[t] = level;
      }
      outcomes[k] = runPlan(path, H, q, ctx) - 1;
      exits[k] = ctx.exit;
      days[k] = ctx.day;
    }
    return summarizePlan(outcomes, exits, days, { method: 'monte-carlo' });
  }

  /* The same plan opened on every past day in `closes`. */
  function backtestPlan(closes, plan, H) {
    const q = withPlanDefaults(plan);
    const windows = closes.length - H;
    if (windows < 1) return null;
    const path = new Float64Array(H);
    const outcomes = new Float64Array(windows);
    const exits = new Array(windows);
    const days = new Float64Array(windows);
    const ctx = {};
    for (let s = 0; s < windows; s++) {
      for (let t = 0; t < H; t++) path[t] = closes[s + t + 1] / closes[s];
      outcomes[s] = runPlan(path, H, q, ctx) - 1;
      exits[s] = ctx.exit;
      days[s] = ctx.day;
    }
    return summarizePlan(outcomes, exits, days, { method: 'backtest', independentPeriods: Math.floor(closes.length / H) });
  }

  /* Prices to enter at the broker for a plan opened at `entry`. */
  function planLevels(plan, entry) {
    const q = withPlanDefaults(plan);
    const at = function (move) { return entry * (1 + q.direction * move); };
    const co = closeOutMove(q, 0);
    return {
      takeProfit: q.takeProfit > 0 ? at(q.takeProfit) : null,
      stopLoss: q.stopLoss > 0 ? at(-q.stopLoss) : null,
      closeOut: co > -1 && co < 0 ? at(co) : null,
      closeOutMove: co,
      warning: co > -1 && co < 0 ? at(co / 2) : null,
      margin: q.marginRate * q.exposure,
    };
  }

  /* ---------------- open positions (from a broker screenshot or typed in) ---------------- */

  /* Exit price levels as price relative to now; a level already passed (or on the wrong side) is dropped. */
  function exitLevels(pos) {
    const dir = pos.direction < 0 ? -1 : 1;
    const cur = pos.current;
    let tp = pos.takeProfit > 0 ? pos.takeProfit / cur : null;
    let sl = pos.stopLoss > 0 ? pos.stopLoss / cur : null;
    if (tp !== null && dir * (tp - 1) <= 0) tp = null;
    if (sl !== null && dir * (sl - 1) >= 0) sl = null;
    return { dir, tp, sl };
  }

  /*
   * One open position, simulated forward from today's price. Exit orders close it at their level.
   * Results are the position's own profit or loss against its OPEN price (pnl), so "profit" means
   * the trade as a whole ends up, not just from here.
   * pos: { direction, open, current, takeProfit?, stopLoss? (prices), trailing? (fraction) }
   */
  function simulatePosition(rets, pos, H, opts) {
    const o = Object.assign({ paths: 2000, block: 10, seed: 1 }, opts || {});
    const lv = exitLevels(pos);
    const dir = lv.dir;
    const trail = pos.trailing > 0 ? pos.trailing : 0;
    const n = rets.length;
    const rand = mulberry32(o.seed);
    const restart = 1 / (o.block >= 1 ? o.block : 10);
    const g = Float64Array.from(rets, Math.exp);
    const now = pos.current / pos.open;          // current price relative to the open price
    const out = new Float64Array(o.paths);
    const count = { profit: 0, loss: 0, trail: 0, time: 0 };
    let better = 0;
    for (let k = 0; k < o.paths; k++) {
      let idx = (rand() * n) | 0;
      let r = 1;
      let best = 0;
      let exitR = null;
      let kind = 'time';
      for (let t = 0; t < H; t++) {
        if (t > 0) {
          if (rand() < restart) idx = (rand() * n) | 0;
          else if (++idx === n) idx = 0;
        }
        r *= g[idx];
        if (lv.tp !== null && dir * (r - lv.tp) >= 0) { exitR = lv.tp; kind = 'profit'; break; }
        if (lv.sl !== null && dir * (r - lv.sl) <= 0) { exitR = lv.sl; kind = 'loss'; break; }
        const fav = dir * (r - 1);
        if (trail > 0 && best - fav >= trail) { exitR = 1 + dir * (best - trail); kind = 'trail'; break; }
        if (fav > best) best = fav;
      }
      if (exitR === null) exitR = r;
      count[kind]++;
      if (dir * (exitR - 1) > 0) better++;
      out[k] = dir * (now * exitR - 1);           // pnl against the open price, as a fraction of the open value
    }
    const s = summarize(out, 0, null, { method: 'monte-carlo' });
    const P = o.paths;
    return Object.assign(s, {
      pBetterThanNow: better / P,
      exits: { profit: count.profit / P, loss: count.loss / P, trail: count.trail / P, time: count.time / P },
      pnlNow: dir * (now - 1),
      ignoredTakeProfit: pos.takeProfit > 0 && lv.tp === null,
      ignoredStopLoss: pos.stopLoss > 0 && lv.sl === null,
    });
  }

  /*
   * The whole account: every simulated position moves on the same sampled days; exit orders close
   * single positions; the broker closes everything once equity < closeOut x total margin.
   * sims:  [{ rets (aligned, same length), direction, value (account currency, today), marginRate, takeProfit?, stopLoss?, current }]
   * fixed: [{ value, marginRate }] positions that can't be simulated (held at today's value)
   * Returns the change in equity as a fraction of today's equity.
   */
  function simulateAccount(sims, fixed, equity, params, H, opts) {
    const o = Object.assign({ paths: 2000, block: 10, seed: 1 }, opts || {});
    const q = Object.assign({ closeOut: 0.5, financeRate: 0.07 }, params || {});
    const k = sims.length;
    const n = k ? sims[0].rets.length : 0;
    const rand = mulberry32(o.seed);
    const restart = 1 / (o.block >= 1 ? o.block : 10);
    const g = sims.map(function (x) { return Float64Array.from(x.rets, Math.exp); });
    const lvls = sims.map(exitLevels);
    const fixedMargin = (fixed || []).reduce(function (a, f) { return a + f.value * f.marginRate; }, 0);
    const fixedValue = (fixed || []).reduce(function (a, f) { return a + f.value; }, 0);
    const finDay = q.financeRate / TRADING_DAYS;
    const out = new Float64Array(o.paths);
    const lv = new Float64Array(k);
    const open = new Uint8Array(k);
    const locked = new Float64Array(k);
    let closeOuts = 0;
    for (let p = 0; p < o.paths; p++) {
      lv.fill(1); open.fill(1); locked.fill(0);
      let idx = k ? (rand() * n) | 0 : 0;
      let eq = equity;
      let fin = 0;
      let closed = false;
      for (let t = 0; t < H && k; t++) {
        if (t > 0) {
          if (rand() < restart) idx = (rand() * n) | 0;
          else if (++idx === n) idx = 0;
        }
        let pnl = 0;
        let margin = fixedMargin;
        let openValue = fixedValue;
        for (let a = 0; a < k; a++) {
          if (!open[a]) { pnl += locked[a]; continue; }
          lv[a] *= g[a][idx];
          const x = sims[a];
          const L = lvls[a];
          let exit = null;
          if (L.tp !== null && L.dir * (lv[a] - L.tp) >= 0) exit = L.tp;
          else if (L.sl !== null && L.dir * (lv[a] - L.sl) <= 0) exit = L.sl;
          if (exit !== null) { open[a] = 0; locked[a] = L.dir * x.value * (exit - 1); pnl += locked[a]; continue; }
          pnl += L.dir * x.value * (lv[a] - 1);
          margin += x.value * lv[a] * x.marginRate;
          openValue += x.value * lv[a];
        }
        fin += finDay * openValue;
        eq = equity + pnl - fin;
        if (eq < q.closeOut * margin) { closed = true; break; }
      }
      if (closed) closeOuts++;
      out[p] = (eq - equity) / equity;
    }
    return summarize(out, closeOuts, null, { method: 'monte-carlo' });
  }

  /*
   * How far every position would have to move against you, all at once, before the broker closes
   * the account (equity = closeOut x margin). Returns a fraction (0.12 = a 12% move), or null if
   * even a 100% move wouldn't do it.
   */
  function accountCloseOutMove(positions, equity, closeOut) {
    const co = closeOut === undefined ? 0.5 : closeOut;
    const at = function (x) {
      let eq = equity;
      let margin = 0;
      positions.forEach(function (p) {
        const dir = p.direction < 0 ? -1 : 1;
        eq -= p.value * x;
        margin += p.value * (1 - dir * x) * p.marginRate;
      });
      return eq - co * margin;
    };
    if (at(0) <= 0) return 0;
    if (at(1) > 0) return null;
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 50; i++) {
      const mid = (lo + hi) / 2;
      if (at(mid) > 0) lo = mid; else hi = mid;
    }
    return (lo + hi) / 2;
  }

  /* The closest point to v whose entries are all 0 or more and add up to 1. */
  function projectToSimplex(v) {
    const s = v.slice().sort(function (a, b) { return b - a; });
    let sum = 0, theta = 0;
    for (let i = 0; i < s.length; i++) {
      sum += s[i];
      const t = (sum - 1) / (i + 1);
      if (s[i] - t > 0) theta = t;
    }
    return v.map(function (x) { return Math.max(0, x - theta); });
  }

  /*
   * How big each sector is in the market, read from prices alone. A market fund like SPY is the sum
   * of its sectors, so its daily return is the sector funds' returns mixed in proportion to their
   * size. This finds that mix: weights of 0 or more that add to 1, fitted by least squares over the
   * last `days` trading days that all the funds share.
   * market: { dates, close }; funds: { key: { dates, close } }.
   * Returns { weights: { key: w }, days, fit (R squared) }, or null with too little shared history.
   */
  function sectorWeights(market, funds, opts) {
    const o = Object.assign({ days: 252, minDays: 60, iterations: 4000 }, opts || {});
    const keys = Object.keys(funds || {}).filter(function (k) { return funds[k] && funds[k].close && funds[k].close.length > 1; });
    if (!market || !keys.length) return null;
    const al = alignMany([market].concat(keys.map(function (k) { return funds[k]; })));
    const n = al.dates.length;
    const take = Math.min(o.days, n - 1);
    if (take < o.minDays) return null;
    const m = keys.length;
    const y = new Float64Array(take);
    const X = keys.map(function () { return new Float64Array(take); });
    for (let t = 0; t < take; t++) {
      const i = n - take + t;
      y[t] = al.closes[0][i] / al.closes[0][i - 1] - 1;
      for (let j = 0; j < m; j++) X[j][t] = al.closes[j + 1][i] / al.closes[j + 1][i - 1] - 1;
    }
    const dot = function (a, b) { let s = 0; for (let t = 0; t < take; t++) s += a[t] * b[t]; return s; };
    const G = X.map(function (a) { return X.map(function (b) { return dot(a, b); }); });
    const g = X.map(function (a) { return dot(a, y); });
    let L = 0;
    for (let j = 0; j < m; j++) L += G[j][j];
    if (!(L > 0)) return null;
    // accelerated projected gradient on ½ wᵀGw − gᵀw over the weights that add to 1
    let w = keys.map(function () { return 1 / m; });
    let z = w.slice();
    let tk = 1;
    for (let it = 0; it < o.iterations; it++) {
      const step = z.map(function (zj, j) {
        let grad = -g[j];
        for (let k = 0; k < m; k++) grad += G[j][k] * z[k];
        return zj - grad / L;
      });
      const next = projectToSimplex(step);
      const t2 = (1 + Math.sqrt(1 + 4 * tk * tk)) / 2;
      z = next.map(function (x, j) { return x + ((tk - 1) / t2) * (x - w[j]); });
      w = next;
      tk = t2;
    }
    let ss = 0, sr = 0;
    const my = dot(y, new Float64Array(take).fill(1)) / take;
    for (let t = 0; t < take; t++) {
      let fit = 0;
      for (let j = 0; j < m; j++) fit += w[j] * X[j][t];
      sr += (y[t] - fit) * (y[t] - fit);
      ss += (y[t] - my) * (y[t] - my);
    }
    const weights = {};
    keys.forEach(function (k, j) { weights[k] = w[j]; });
    return { weights, days: take, fit: ss > 0 ? 1 - sr / ss : null };
  }

  /* Ranks analysed shares: highest chance of profit first, then by average return. */
  function rank(results) {
    return results.slice().sort(function (a, b) {
      if (a.error && b.error) return 0;
      if (a.error) return 1;
      if (b.error) return -1;
      return (b.mc.pProfit - a.mc.pProfit) || (b.mc.mean - a.mc.mean);
    });
  }

  /*
   * Builds a portfolio of `count` holdings from the money available, buying whole shares.
   * cands: [{ symbol, market, sector?, price, vol, pProfit, share: { dates, close }, pinned? }]
   *   price is one share in the money's currency; vol is its yearly volatility.
   *   Pinned shares go in first, whatever their odds.
   * opts: { funds, count, pick: 'odds' | 'spread', weighting: 'equal' | 'volatility',
   *         minChance (0.5), maxCorrelation (0.75), perMarket, perSector, costPerSide,
   *         sectorWeights, sectorFunds, market, within: 'closest' | 'correlation' }
   *
   * pick 'spread' (what the app uses) follows the market instead of the odds, because the odds
   * proved no help in telling shares apart (research/CALIBRATION.md):
   *   - each sector gets holdings in line with its size: sectorWeights { sector: weight } (from
   *     sectorWeights() below), or the number of candidates in it if none are given. Seats go out
   *     one at a time to the sector with the highest weight / (2 x holdings so far + 1);
   *   - within a sector, the company whose weekly returns over two years stayed closest to its
   *     sector fund's goes first: the smallest spread of the gap between them (sectorFunds
   *     { sector: { dates, close } }; or the market fund, `market`, for a share with no sector
   *     fund). within: 'correlation' ranks by correlation instead, which picks swingier shares
   *     and strays further from the market (see the test);
   *   - skipping a share that costs more for one share than its slice ('dear') or moved with a
   *     share already picked ('twin').
   *
   * pick 'odds' (the bot's default) goes best chance of profit first, skipping a share that:
   *   - made money in fewer than minChance of the paths ('odds'),
   *   - costs more for one share than its slice of the money ('dear'),
   *   - would give its market more than perMarket holdings ('market'; relaxed if slots are left),
   *   - would give its sector more than perSector holdings ('sector'),
   *   - moved with a share already picked: weekly correlation over two years at or above
   *     maxCorrelation ('twin').
   * The money is split equally or by steadiness (1 / volatility), each holding is rounded down
   * to whole shares, and what is left buys extra shares where the holding is furthest under its
   * target, never more than 1.5 times it.
   */
  function buildPortfolio(cands, opts) {
    const o = Object.assign({ funds: 0, count: 10, pick: 'odds', within: 'closest', weighting: 'equal', minChance: 0.5, maxCorrelation: 0.75, costPerSide: 0 }, opts || {});
    const count = Math.max(1, Math.floor(o.count) || 1);
    const funds = Math.max(0, Number(o.funds) || 0);
    const budget = funds / (1 + Math.max(0, o.costPerSide));
    const slice = budget / count;
    const marketSet = new Set(cands.map(function (c) { return c.market; }));
    const perMarket = o.perMarket || (marketSet.size > 1 ? Math.ceil(1.5 * count / marketSet.size) : count);
    const perSector = o.perSector || Math.max(2, Math.ceil(count / 5));
    const picks = [];
    const skipped = new Map();
    const recent = new Map();
    function closesByDate(c) {
      let m = recent.get(c.symbol);
      if (!m) {
        const s = c.share || { dates: [], close: [] };
        const from = Math.max(0, s.close.length - 505);
        m = new Map();
        for (let i = from; i < s.close.length; i++) m.set(s.dates[i], s.close[i]);
        recent.set(c.symbol, m);
      }
      return m;
    }
    function corrWith(a, b) {
      const ma = closesByDate(a), mb = closesByDate(b);
      const days = [];
      ma.forEach(function (_, d) { if (mb.has(d)) days.push(d); });
      if (days.length < 60) return 0;
      const ra = [], rb = [];
      for (let i = 5; i < days.length; i += 5) {
        ra.push(Math.log(ma.get(days[i]) / ma.get(days[i - 5])));
        rb.push(Math.log(mb.get(days[i]) / mb.get(days[i - 5])));
      }
      return correlation(ra, rb);
    }
    /* how far apart two series' weekly returns run: the spread (sd) of the gap, a year's worth */
    function gapTo(a, b) {
      const ma = closesByDate(a), mb = closesByDate(b);
      const days = [];
      ma.forEach(function (_, d) { if (mb.has(d)) days.push(d); });
      if (days.length < 60) return Infinity;
      const g = [];
      for (let i = 5; i < days.length; i += 5) g.push(Math.log(ma.get(days[i]) / ma.get(days[i - 5])) - Math.log(mb.get(days[i]) / mb.get(days[i - 5])));
      return stdev(g) * Math.sqrt(52);
    }
    const inMarket = function (m) { return picks.filter(function (p) { return p.market === m; }).length; };
    const inSector = function (s) { return picks.filter(function (p) { return p.sector === s; }).length; };
    function check(c, capMarkets) {
      if (!(c.price > 0)) return { code: 'price' };
      if (c.price > slice) return { code: 'dear', price: c.price, slice };
      if (c.pinned) return null;
      if (!(c.pProfit >= o.minChance)) return { code: 'odds', pProfit: c.pProfit };
      if (capMarkets && inMarket(c.market) >= perMarket) return { code: 'market', market: c.market, limit: perMarket };
      if (c.sector !== undefined && c.sector !== null && c.sector !== '' && inSector(c.sector) >= perSector) return { code: 'sector', sector: c.sector, limit: perSector };
      for (const p of picks) {
        const k = corrWith(c, p);
        if (k >= o.maxCorrelation) return { code: 'twin', with: p.symbol, corr: k };
      }
      return null;
    }
    const pinned = cands.filter(function (c) { return c.pinned; });
    const ranked = cands.filter(function (c) { return !c.pinned; }).sort(function (a, b) { return (b.pProfit || 0) - (a.pProfit || 0); });
    let belowOdds = 0;
    function pass(list, capMarkets) {
      for (let i = 0; i < list.length && picks.length < count; i++) {
        const c = list[i];
        if (picks.some(function (p) { return p.symbol === c.symbol; })) continue;
        if (!c.pinned && !(c.pProfit >= o.minChance)) {
          // ranked best first, so every share from here on misses the odds too
          belowOdds = list.length - i;
          break;
        }
        const why = check(c, capMarkets);
        if (why) skipped.set(c.symbol, Object.assign({ symbol: c.symbol }, why));
        else { picks.push(c); skipped.delete(c.symbol); }
      }
    }
    const sectorKey = function (c) { return c.sector === undefined || c.sector === null ? '' : String(c.sector); };
    const fits = new Map();
    function fitOf(c) {
      if (fits.has(c.symbol)) return fits.get(c.symbol);
      const k = sectorKey(c);
      const fund = o.sectorFunds && k !== '' && o.sectorFunds[k] ? { symbol: '#sector:' + k, share: o.sectorFunds[k] }
        : o.market ? { symbol: '#market', share: o.market } : null;
      const f = fund ? (o.within === 'correlation' ? corrWith(c, fund) : -gapTo(c, fund)) : 0;
      fits.set(c.symbol, f);
      return f;
    }
    let sectorShare = null;
    function spread() {
      const groups = new Map();
      cands.forEach(function (c) {
        if (c.pinned) return;
        const k = sectorKey(c);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(c);
      });
      const wts = {};
      groups.forEach(function (list, k) {
        const w = o.sectorWeights ? Number(o.sectorWeights[k]) || 0 : list.length;
        if (w > 0) wts[k] = w;
      });
      const sum = Object.keys(wts).reduce(function (a, k) { return a + wts[k]; }, 0);
      sectorShare = {};
      Object.keys(wts).forEach(function (k) { sectorShare[k] = wts[k] / sum; });
      groups.forEach(function (list) {
        list.sort(function (a, b) { return (fitOf(b) - fitOf(a)) || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0); });
      });
      const taken = {};
      picks.forEach(function (p) { const k = sectorKey(p); taken[k] = (taken[k] || 0) + 1; });
      const next = {};
      const open = new Set(Object.keys(wts));
      while (picks.length < count && open.size) {
        let best = null, top = -1;
        open.forEach(function (k) {
          const v = wts[k] / (2 * (taken[k] || 0) + 1);
          if (v > top) { top = v; best = k; }
        });
        const list = groups.get(best);
        let i = next[best] || 0, chosen = null;
        for (; i < list.length; i++) {
          const c = list[i];
          if (picks.some(function (p) { return p.symbol === c.symbol; })) continue;
          let why = null;
          if (!(c.price > 0)) why = { code: 'price' };
          else if (c.price > slice) why = { code: 'dear', price: c.price, slice };
          else {
            for (const p of picks) {
              const k = corrWith(c, p);
              if (k >= o.maxCorrelation) { why = { code: 'twin', with: p.symbol, corr: k }; break; }
            }
          }
          if (why) skipped.set(c.symbol, Object.assign({ symbol: c.symbol }, why));
          else { chosen = c; i++; break; }
        }
        next[best] = i;
        if (chosen) { picks.push(chosen); skipped.delete(chosen.symbol); taken[best] = (taken[best] || 0) + 1; }
        else open.delete(best);
      }
    }
    pass(pinned, false);
    if (o.pick === 'spread') spread();
    else {
      pass(ranked, true);
      if (picks.length < count) pass(ranked.filter(function (c) { const s = skipped.get(c.symbol); return s && s.code === 'market'; }), false);
    }
    // how closely each pick follows its sector fund: correlation and the yearly spread of the gap
    if (o.pick === 'spread') {
      picks.forEach(function (p, i) {
        const k = sectorKey(p);
        const fund = o.sectorFunds && k !== '' && o.sectorFunds[k] ? { symbol: '#sector:' + k, share: o.sectorFunds[k] }
          : o.market ? { symbol: '#market', share: o.market } : null;
        picks[i] = Object.assign({}, p, fund ? { fundCorr: corrWith(p, fund), fundGap: gapTo(p, fund) } : {});
      });
    }

    // split the money, then whole shares
    const raw = picks.map(function (p) { return o.weighting === 'volatility' && p.vol > 0 ? 1 / p.vol : 1; });
    const total = raw.reduce(function (a, b) { return a + b; }, 0) || 1;
    let out = picks.map(function (p, i) {
      const amount = budget * raw[i] / total;
      return Object.assign({}, p, { amount, qty: Math.floor(amount / p.price + 1e-9) });
    });
    let left = budget - out.reduce(function (a, p) { return a + p.qty * p.price; }, 0);
    // a holding whose slice is under one share gets one if the money allows, else it is dropped
    out = out.filter(function (p) {
      if (p.qty > 0) return true;
      if (p.price <= left + 1e-9) { p.qty = 1; left -= p.price; return true; }
      skipped.set(p.symbol, { symbol: p.symbol, code: 'dear', price: p.price, slice: p.amount });
      return false;
    });
    for (;;) {
      let best = null, gap = -Infinity;
      for (const p of out) {
        if (p.price > left + 1e-9 || (p.qty + 1) * p.price > p.amount * 1.5 + 1e-9) continue;
        const g = p.amount - p.qty * p.price;
        if (g > gap) { gap = g; best = p; }
      }
      if (!best) break;
      best.qty++;
      left -= best.price;
    }
    const spent = out.reduce(function (a, p) { return a + p.qty * p.price; }, 0);
    out.forEach(function (p) { p.cost = p.qty * p.price; p.weight = spent > 0 ? p.cost / spent : 0; });
    const fees = spent * Math.max(0, o.costPerSide);
    return {
      picks: out,
      skipped: Array.from(skipped.values()).filter(function (s) { return !out.some(function (p) { return p.symbol === s.symbol; }); }),
      belowOdds,
      count,
      budget,
      slice,
      spent,
      fees,
      leftover: Math.max(0, funds - spent - fees),
      perMarket,
      perSector,
      pick: o.pick,
      sectorShare,
    };
  }

  /* Seats for `count` holdings across sectors in line with their weights, handed out one at a time
     to the sector with the highest weight / (2 x seats so far + 1), as the spread builder does. */
  function sectorSeats(weights, count) {
    const keys = Object.keys(weights || {}).filter(function (k) { return Number(weights[k]) > 0; });
    const seats = {};
    keys.forEach(function (k) { seats[k] = 0; });
    for (let n = 0; n < count && keys.length; n++) {
      let best = null, top = -1;
      keys.forEach(function (k) { const v = Number(weights[k]) / (2 * seats[k] + 1); if (v > top) { top = v; best = k; } });
      seats[best]++;
    }
    return seats;
  }

  /* Each share's own day-to-day swings, but growing like the market on average (`bench` on the same days):
     the test found a share's own past growth didn't carry forward, while its swings did. */
  function marketGrowth(rets, bench) {
    let a = 0, b = 0;
    for (let i = 0; i < rets.length; i++) a += rets[i];
    for (let i = 0; i < bench.length; i++) b += bench[i];
    const shift = a / Math.max(1, rets.length) - b / Math.max(1, bench.length);
    return Float64Array.from(rets, function (x) { return x - shift; });
  }

  /*
   * What to close and what to buy instead, to move the shares you hold toward the spread the builder
   * makes with the same money (count holdings, each sector in line with its size, equal amounts):
   *   - each sector's seats go to the biggest of your holdings in it; the rest close ('sector');
   *   - a holding you keep is trimmed or topped up to an equal slice, unless it is within
   *     `tolerance` (a quarter) of the slice already;
   *   - empty seats are filled as the builder fills them: the company that moves most like its
   *     sector fund, skipping twins of what you keep and shares that cost more than a slice.
   * held:  [{ symbol, sector, price, units, value, share: { dates, close } }]  price and value in the money's currency
   *        (a holding with no sector, or no value, is left alone and kept out of the sums)
   * cands: the shares it may buy, as for buildPortfolio
   * opts:  { count, cash (more money to put in, 0), sectorWeights, sectorFunds, market, costPerSide,
   *          maxCorrelation, tolerance }
   * Returns { total, count, slice, seats, sells, buys, keeps, outside, target, before, after, freed, spent, fees, leftover }
   *   sells: [{ symbol, sector, units, value, all, why: 'sector' | 'dear' | 'trim' }]
   *   buys:  [{ symbol, sector, units, value, why: 'new' | 'top', share?, fundGap? }]
   */
  function rebalance(held, cands, opts) {
    const o = Object.assign({ count: 10, cash: 0, costPerSide: 0, tolerance: 0.25, maxCorrelation: 0.75 }, opts || {});
    const key = function (c) { return c.sector === undefined || c.sector === null ? '' : String(c.sector); };
    const inSpread = held.filter(function (h) { return key(h) !== '' && h.value > 0 && h.price > 0 && h.units > 0; });
    const outside = held.filter(function (h) { return inSpread.indexOf(h) < 0; }).map(function (h) { return h.symbol; });
    const total = inSpread.reduce(function (a, h) { return a + h.value; }, 0) + Math.max(0, Number(o.cash) || 0);
    const count = Math.max(1, Math.floor(o.count) || 1);
    let weights = o.sectorWeights;
    if (!weights) {
      weights = {};
      cands.concat(inSpread).forEach(function (c) { const k = key(c); if (k !== '') weights[k] = (weights[k] || 0) + 1; });
    }
    const seats = sectorSeats(weights, count);
    // per sector, the biggest holdings keep its seats
    const bySec = new Map();
    inSpread.forEach(function (h) { const k = key(h); if (!bySec.has(k)) bySec.set(k, []); bySec.get(k).push(h); });
    const keep = [], closing = new Set();
    bySec.forEach(function (list, k) {
      list.sort(function (a, b) { return (b.value - a.value) || (a.symbol < b.symbol ? -1 : 1); });
      list.forEach(function (h, i) { if (i < (seats[k] || 0)) keep.push(h); else closing.add(h.symbol); });
    });
    const heldSet = new Set(inSpread.map(function (h) { return h.symbol; }));
    const pool = keep.map(function (h) { return Object.assign({ market: '' }, h, { pinned: true }); })
      .concat(cands.filter(function (c) { return !heldSet.has(c.symbol); }));
    const b = buildPortfolio(pool, { funds: total, count, pick: 'spread', weighting: 'equal', costPerSide: o.costPerSide,
      sectorWeights: weights, sectorFunds: o.sectorFunds, market: o.market, maxCorrelation: o.maxCorrelation });
    const pick = new Map(b.picks.map(function (p) { return [p.symbol, p]; }));
    const dear = new Set(b.skipped.filter(function (s) { return s.code === 'dear'; }).map(function (s) { return s.symbol; }));
    const slice = total / count;
    const round = function (x) { return Math.round(x * 1e4) / 1e4; };
    const sells = [], buys = [], keeps = [];
    inSpread.forEach(function (h) {
      const p = pick.get(h.symbol);
      if (!p) { sells.push({ symbol: h.symbol, sector: key(h), units: h.units, value: h.value, all: true, why: closing.has(h.symbol) ? 'sector' : dear.has(h.symbol) ? 'dear' : 'sector' }); return; }
      const d = round(p.qty - h.units);
      if (!d || Math.abs(d * h.price) < o.tolerance * slice) { keeps.push({ symbol: h.symbol, sector: key(h), units: h.units, value: h.value }); return; }
      if (d < 0) sells.push({ symbol: h.symbol, sector: key(h), units: -d, value: -d * h.price, all: false, why: 'trim' });
      else buys.push({ symbol: h.symbol, sector: key(h), units: d, value: d * h.price, why: 'top' });
    });
    b.picks.forEach(function (p) {
      if (heldSet.has(p.symbol)) return;
      buys.push({ symbol: p.symbol, sector: key(p), units: p.qty, value: p.qty * p.price, why: 'new', fundGap: p.fundGap, share: p.share, price: p.price });
    });
    buys.forEach(function (x) { if (x.why === 'top') x.price = x.value / x.units; });
    // buys never cost more than the sales free up (plus any cash): a holding kept a little over its
    // slice leaves less for the rest, so the biggest buys give up whole shares until it fits
    const cost = Math.max(0, o.costPerSide);
    const freedNow = sells.reduce(function (a, x) { return a + x.value; }, 0) * (1 - cost) + Math.max(0, Number(o.cash) || 0);
    let need = buys.reduce(function (a, x) { return a + x.value; }, 0) * (1 + cost) - freedNow;
    while (need > 1e-9) {
      let big = null;
      buys.forEach(function (x) { if (x.units >= 1 && (!big || x.value > big.value)) big = x; });
      if (!big) break;
      big.units = round(big.units - 1);
      big.value = big.units * big.price;
      need -= big.price * (1 + cost);
    }
    for (let i = buys.length - 1; i >= 0; i--) if (!(buys[i].units > 0)) buys.splice(i, 1);
    // what you would hold afterwards: kept holdings as they stand, trims and top-ups applied, new buys added
    const after = [];
    inSpread.forEach(function (h) {
      const s = sells.find(function (x) { return x.symbol === h.symbol; });
      const t = buys.find(function (x) { return x.symbol === h.symbol; });
      const units = round(h.units - (s ? s.units : 0) + (t ? t.units : 0));
      if (units > 0) after.push({ symbol: h.symbol, sector: key(h), units, value: units * h.price, share: h.share });
    });
    buys.forEach(function (x) { if (x.why === 'new') after.push({ symbol: x.symbol, sector: x.sector, units: x.units, value: x.value, share: x.share }); });
    const shareBy = function (list) {
      const sum = list.reduce(function (a, x) { return a + x.value; }, 0) || 1;
      const out = {};
      list.forEach(function (x) { out[x.sector] = (out[x.sector] || 0) + x.value / sum; });
      return out;
    };
    const freed = sells.reduce(function (a, x) { return a + x.value; }, 0);
    const spent = buys.reduce(function (a, x) { return a + x.value; }, 0);
    const fees = (freed + spent) * Math.max(0, o.costPerSide);
    return {
      total, count, slice, seats, sells, buys, keeps, outside, target: b.picks, after,
      before: shareBy(inSpread), afterShare: shareBy(after),
      freed, spent, fees, leftover: total - after.reduce(function (a, x) { return a + x.value; }, 0) - fees,
    };
  }

  /*
   * Buy more, hold or sell, from what you paid and the odds from today's price.
   * pos: { direction, open, current, pBetterThanNow (ends better than today), pProfit (ends above the open price) }
   *   sell: it ends lower than today in more than half the paths (pBetterThanNow under sellBelow, 0.5)
   *   buy:  it ends higher than today in at least buyFrom (0.6) of paths and today's price is at least
   *         buyDip (2%) under what you paid, so adding lowers your average price
   *   hold: anything in between
   * buyBelow is the price under which a buy would show, while the odds hold.
   */
  function positionSignal(pos, opts) {
    const o = Object.assign({ sellBelow: 0.5, buyFrom: 0.6, buyDip: 0.02 }, opts || {});
    const dir = pos.direction < 0 ? -1 : 1;
    const b = pos.pBetterThanNow;
    if (!(b >= 0) || !(pos.open > 0) || !(pos.current > 0)) return null;
    const move = dir * (pos.current / pos.open - 1);
    let action = 'hold';
    if (b < o.sellBelow) action = 'sell';
    else if (b >= o.buyFrom && move <= -o.buyDip + 1e-12) action = 'buy';
    return { action, move, pUp: b, pAboveOpen: pos.pProfit, buyBelow: pos.open * (1 - dir * o.buyDip), buyFrom: o.buyFrom, sellBelow: o.sellBelow, buyDip: o.buyDip };
  }

  /* A symbol's market key: its Yahoo suffix ("BHP.AX" -> ".AX", "AAPL" -> "" for US). */
  function marketOf(symbol) {
    const dot = symbol.lastIndexOf('.');
    return dot > 0 ? symbol.slice(dot) : '';
  }

  /* The index fund a symbol is compared with, from the data file's suffix map (".AX" -> "STW.AX"). */
  function benchmarkFor(symbol, map) {
    if (!map) return null;
    return map[marketOf(symbol)] || null;
  }

  return {
    TRADING_DAYS,
    DEFAULTS,
    mulberry32,
    hashString,
    seedFor,
    isMarginTrade,
    cashReturn,
    logReturns,
    runTrade,
    simulate,
    backtest,
    shareStats,
    sectorSeats,
    marketGrowth,
    rebalance,
    leverageCurve,
    horizonCurve,
    alignTo,
    analyzeShare,
    rank,
    marketOf,
    benchmarkFor,
    quantile,
    alignMany,
    correlationMatrix,
    correlation,
    coMovement,
    unpackCloses,
    simulatePortfolio,
    backtestPortfolio,
    analyzePortfolio,
    buildPortfolio,
    sectorWeights,
    projectToSimplex,
    portfolioHorizonCurve,
    EXITS,
    closeOutMove,
    runPlan,
    simulatePlan,
    backtestPlan,
    planLevels,
    simulatePosition,
    positionSignal,
    simulateAccount,
    accountCloseOutMove,
  };
});
