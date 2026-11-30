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

  /* Ranks analysed shares: highest chance of profit first, then by average return. */
  function rank(results) {
    return results.slice().sort(function (a, b) {
      if (a.error && b.error) return 0;
      if (a.error) return 1;
      if (b.error) return -1;
      return (b.mc.pProfit - a.mc.pProfit) || (b.mc.mean - a.mc.mean);
    });
  }

  /* The index fund a symbol is compared with, from the data file's suffix map (".AX" -> "STW.AX"). */
  function benchmarkFor(symbol, map) {
    if (!map) return null;
    let best = null;
    let bestLen = -1;
    Object.keys(map).forEach(function (suffix) {
      if ((suffix === '' || symbol.endsWith(suffix)) && suffix.length > bestLen) {
        best = map[suffix];
        bestLen = suffix.length;
      }
    });
    return best;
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
    leverageCurve,
    horizonCurve,
    alignTo,
    analyzeShare,
    rank,
    benchmarkFor,
    quantile,
  };
});
