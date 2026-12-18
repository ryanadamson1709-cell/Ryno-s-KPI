#!/usr/bin/env node
'use strict';
/*
 * Does Share Odds' "chance of profit" come true?
 *
 *   npm run calibrate                          all three hold periods (a few minutes)
 *   node research/calibration.js --hold 1y     one hold period: 1m, 3m or 1y
 *   node research/calibration.js --paths 1000  more simulated paths per share (slower)
 *
 * A walk-forward test on the S&P 500 file (data/universe.json): at each month-end it works out
 * every share's odds using only the prices before that day, exactly as the app would have shown
 * them then (up to 10 years of history, 0.1% trading cost each way), and then checks what really
 * happened over the hold period. It asks:
 *   1. Calibration: of the shares given about 80%, did about 80% make money?
 *   2. Skill: are the odds better than a know-nothing guess (the share of all past holding periods
 *      that made money, the same for every share)? Measured with the Brier score.
 *   3. Ranking: did the shares with the best odds do better than those with the worst?
 *   4. The builder: did its 10-share portfolio beat simply buying SPY?
 * It also tries two changes to the model, to see whether they would make the odds more honest:
 *   half    each share keeps its own swings, but its average growth is pulled halfway to the market's
 *   market  each share keeps its own swings and grows like the market on average
 *
 * Writes research/calibration.json. Results: research/CALIBRATION.md.
 * Limits: today's S&P 500 members only (survivors), one 10-year stretch, overlapping periods.
 */
const fs = require('fs');
const path = require('path');
const E = require('../engine');
const U = require('../bot/universe');

const args = process.argv.slice(2);
const arg = (name, def) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : def; };
const HOLDS = { '1m': 21, '3m': 63, '1y': 252 };
const holds = String(arg('hold', '1m,3m,1y')).split(',').map((h) => h.trim()).filter((h) => HOLDS[h]);
const PATHS = Number(arg('paths', 400));
const STEP = Number(arg('step', 21));               // a test date every 21 trading days (about a month)
const MIN_DAYS = Math.round(Number(arg('min-years', 2)) * 252);
const LOOKBACK = Math.round(Number(arg('lookback', 10)) * 252);
const COST = 0.001;
const VARIANTS = String(arg('variants', 'asis,half,market')).split(',');
const OUT = arg('out', path.join(__dirname, 'calibration.json'));

const u = U.load(arg('file'));
const cal = u.market.dates;
const N = cal.length;
const M = u.market.close;
const logs = (c) => { const r = new Float64Array(c.length - 1); for (let i = 1; i < c.length; i++) r[i - 1] = Math.log(c[i] / c[i - 1]); return r; };
const mret = logs(M);                                 // mret[i] = return on calendar day i+1
const shares = u.shares.map((s) => ({ symbol: s.symbol, sector: s.sector, o: N - s.close.length, close: s.close, lr: logs(s.close) }));
// index funds hold whatever is in the index at the time, so they have no survivor bias
const funds = Object.values(u.funds).map((f) => ({ symbol: f.symbol, o: N - f.close.length, close: f.close, lr: logs(f.close) }));
const mean = (a) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return a.length ? s / a.length : NaN; };
const gain = (R) => R * (1 - COST) - COST - 1;       // a plain purchase, after costs both ways

/* the share of all holding periods (every share, every start day) that made money, using only windows that ended by day t */
function baseRates(H, list) {
  const ends = new Float64Array(N), wins = new Float64Array(N);
  for (const s of list || shares) {
    for (let e = s.o + H; e < N; e++) {
      ends[e]++;
      if (gain(s.close[e - s.o] / s.close[e - H - s.o]) > 0) wins[e]++;
    }
  }
  const rate = new Float64Array(N);
  let a = 0, b = 0;
  for (let e = 0; e < N; e++) { a += ends[e]; b += wins[e]; rate[e] = a ? b / a : 0.5; }
  return rate;
}

function bins(rows, key, out) {
  const edges = [0, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0001];
  return edges.slice(0, -1).map((lo, k) => {
    const hi = edges[k + 1];
    const r = rows.filter((x) => x[key] >= lo && x[key] < hi);
    return { from: lo, to: Math.min(1, hi), n: r.length, said: r.length ? mean(r.map((x) => x[key])) : null, happened: r.length ? mean(r.map((x) => (x[out] ? 1 : 0))) : null };
  });
}
const brier = (rows, key, out) => mean(rows.map((x) => (x[key] - (x[out] ? 1 : 0)) ** 2));
function spearman(a, b) {
  const rank = (v) => { const idx = v.map((x, i) => [x, i]).sort((p, q) => p[0] - q[0]); const r = new Array(v.length); idx.forEach(([, i], k) => { r[i] = k; }); return r; };
  const ra = rank(a), rb = rank(b);
  const ma = mean(ra), mb = mean(rb);
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < ra.length; i++) { num += (ra[i] - ma) * (rb[i] - mb); da += (ra[i] - ma) ** 2; db += (rb[i] - mb) ** 2; }
  return num / Math.sqrt(da * db);
}

function runHold(hold) {
  const H = HOLDS[hold];
  const base = baseRates(H);
  const fundBase = baseRates(H, funds);
  const fundRows = [];
  const dates = [];
  for (let t = MIN_DAYS; t + H < N; t += STEP) dates.push(t);
  const rows = Object.fromEntries(VARIANTS.map((v) => [v, []]));
  const periods = Object.fromEntries(VARIANTS.map((v) => [v, []]));
  const started = Date.now();
  dates.forEach((t, k) => {
    const Rm = M[t + H] / M[t];
    const perVar = Object.fromEntries(VARIANTS.map((v) => [v, []]));
    for (const s of shares) {
      const have = t - s.o;                           // returns before day t
      if (have < MIN_DAYS) continue;
      const L = Math.min(have, LOOKBACK);
      const rets = s.lr.subarray(have - L, have);
      const bench = mret.subarray(t - L, t);
      const R = s.close[t + H - s.o] / s.close[t - s.o];
      const shift = mean(rets) - mean(bench);
      for (const v of VARIANTS) {
        const k2 = v === 'asis' ? 0 : v === 'half' ? 0.5 : 1;
        const r = k2 ? Float64Array.from(rets, (x) => x - k2 * shift) : rets;
        const mc = E.simulate(r, { horizon: H, costPerSide: COST }, { paths: PATHS, block: 10, seed: E.hashString(s.symbol + '|' + t + '|' + H), bench });
        const row = { t, symbol: s.symbol, sector: s.sector, p: mc.pProfit, pBeat: mc.pBeat, median: mc.median, p5: mc.p5, p95: mc.p95, R, profit: gain(R) > 0, beat: R > Rm, base: base[t] };
        rows[v].push(row);
        perVar[v].push(row);
      }
    }
    for (const f of funds) {
      const have = t - f.o;
      if (have < MIN_DAYS) continue;
      const L = Math.min(have, LOOKBACK);
      const mc = E.simulate(f.lr.subarray(have - L, have), { horizon: H, costPerSide: COST }, { paths: PATHS, block: 10, seed: E.hashString(f.symbol + '|' + t + '|' + H) });
      fundRows.push({ t, symbol: f.symbol, p: mc.pProfit, profit: gain(f.close[t + H - f.o] / f.close[t - f.o]) > 0, base: fundBase[t] });
    }
    // each test date: ranking and the builder's 10 shares against SPY
    for (const v of VARIANTS) {
      const list = perVar[v];
      if (list.length < 50) continue;
      const sorted = list.slice().sort((a, b) => b.p - a.p);
      const dec = Math.max(1, Math.round(list.length / 10));
      const avg = (a) => mean(a.map((x) => x.R - 1));
      const med = (a) => { const v = a.map((x) => x.R - 1).sort((p, q) => p - q); return v[Math.floor(v.length / 2)]; };
      const cands = list.map((x) => {
        const s = shares.find((q) => q.symbol === x.symbol);
        const from = Math.max(0, t - s.o - 504);
        return { symbol: x.symbol, market: '', sector: x.sector, price: 1, pProfit: x.p, share: { dates: cal.slice(s.o + from, t + 1), close: s.close.slice(from, t - s.o + 1) } };
      });
      const b = E.buildPortfolio(cands, { funds: 1e7, count: 10, weighting: 'equal', costPerSide: COST });
      const byS = new Map(list.map((x) => [x.symbol, x]));
      const w = b.picks.reduce((a, p) => a + p.cost, 0);
      const built = b.picks.length ? b.picks.reduce((a, p) => a + (p.cost / w) * gain(byS.get(p.symbol).R), 0) : null;
      periods[v].push({
        t, day: cal[t], n: list.length,
        ic: spearman(list.map((x) => x.p), list.map((x) => x.R)),
        top: avg(sorted.slice(0, dec)), bottom: avg(sorted.slice(-dec)), all: avg(list),
        topMed: med(sorted.slice(0, dec)), bottomMed: med(sorted.slice(-dec)),
        built, builtCount: b.picks.length, spy: gain(Rm),
      });
    }
    if ((k + 1) % 10 === 0 || k === dates.length - 1) process.stderr.write(`  ${hold}: ${k + 1}/${dates.length} dates, ${((Date.now() - started) / 1000).toFixed(0)}s\n`);
  });

  const fb0 = brier(fundRows, 'base', 'profit'), fb1 = brier(fundRows, 'p', 'profit');
  const fundYears = {};
  for (const x of fundRows) { const y = cal[x.t].slice(0, 4); (fundYears[y] = fundYears[y] || []).push(x); }
  const out = {
    funds: {
      tests: fundRows.length, said: mean(fundRows.map((x) => x.p)), happened: mean(fundRows.map((x) => (x.profit ? 1 : 0))),
      baseRate: mean(fundRows.map((x) => x.base)), brier: fb1, brierBase: fb0, skill: 1 - fb1 / fb0,
      calibration: bins(fundRows, 'p', 'profit'),
      byYear: Object.fromEntries(Object.entries(fundYears).map(([y, a]) => [y, { n: a.length, said: mean(a.map((x) => x.p)), happened: mean(a.map((x) => (x.profit ? 1 : 0))) }])),
    },
  };
  for (const v of VARIANTS) {
    const r = rows[v], per = periods[v];
    const b0 = brier(r, 'base', 'profit');
    const b1 = brier(r, 'p', 'profit');
    const withBuilt = per.filter((x) => x.built !== null);
    const byYear = {};
    for (const x of r) { const y = cal[x.t].slice(0, 4); (byYear[y] = byYear[y] || []).push(x); }
    out[v] = {
      tests: r.length,
      dates: per.length,
      first: cal[dates[0]], last: cal[dates[dates.length - 1]],
      independentPeriods: Math.floor((dates[dates.length - 1] + H - dates[0]) / H),
      said: mean(r.map((x) => x.p)),
      happened: mean(r.map((x) => (x.profit ? 1 : 0))),
      baseRate: mean(r.map((x) => x.base)),
      brier: b1, brierBase: b0, skill: 1 - b1 / b0,
      calibration: bins(r, 'p', 'profit'),
      beat: { said: mean(r.map((x) => x.pBeat)), happened: mean(r.map((x) => (x.beat ? 1 : 0))), calibration: bins(r, 'pBeat', 'beat') },
      // the risk side: the real result should fall below the "bad case, 1 in 20" about 5% of the time
      risk: {
        belowBad: mean(r.map((x) => (gain(x.R) < x.p5 ? 1 : 0))),
        aboveGood: mean(r.map((x) => (gain(x.R) > x.p95 ? 1 : 0))),
        belowMedian: mean(r.map((x) => (gain(x.R) < x.median ? 1 : 0))),
      },
      sell: (() => { const s = r.filter((x) => x.p < 0.5); return { n: s.length, fell: s.length ? mean(s.map((x) => (x.profit ? 0 : 1))) : null, allFell: mean(r.map((x) => (x.profit ? 0 : 1))) }; })(),
      ranking: {
        ic: mean(per.map((x) => x.ic)),
        top: mean(per.map((x) => x.top)), bottom: mean(per.map((x) => x.bottom)), all: mean(per.map((x) => x.all)),
        topBeatBottom: mean(per.map((x) => (x.top > x.bottom ? 1 : 0))),
        topMedian: mean(per.map((x) => x.topMed)), bottomMedian: mean(per.map((x) => x.bottomMed)),
      },
      builder: {
        periods: withBuilt.length,
        avgShares: mean(withBuilt.map((x) => x.builtCount)),
        built: mean(withBuilt.map((x) => x.built)), spy: mean(withBuilt.map((x) => x.spy)),
        beatSpy: mean(withBuilt.map((x) => (x.built > x.spy ? 1 : 0))),
      },
      byYear: Object.fromEntries(Object.entries(byYear).map(([y, a]) => [y, { n: a.length, said: mean(a.map((x) => x.p)), happened: mean(a.map((x) => (x.profit ? 1 : 0))) }])),
      periods: per,
    };
  }
  return out;
}

const pct = (x, d = 0) => (x === null || Number.isNaN(x) ? '–' : (x * 100).toFixed(d) + '%');
const sp = (x, d = 1) => (x === null || Number.isNaN(x) ? '–' : (x >= 0 ? '+' : '−') + Math.abs(x * 100).toFixed(d) + '%');

const result = { file: u.updated, from: cal[0], to: cal[N - 1], shares: shares.length, paths: PATHS, step: STEP, minYears: MIN_DAYS / 252, lookbackYears: LOOKBACK / 252, costPerSide: COST, holds: {} };
for (const h of holds) {
  console.error(`Testing ${h} holds…`);
  result.holds[h] = runHold(h);
}
fs.writeFileSync(OUT, JSON.stringify(result, null, 1));

for (const [h, res] of Object.entries(result.holds)) {
  const a = res.asis || res[VARIANTS[0]];
  console.log(`\n## Held ${h}: ${a.tests.toLocaleString('en-US')} tests on ${a.dates} dates, ${a.first} to ${a.last} (about ${a.independentPeriods} separate periods)\n`);
  console.log('| Model | Said (avg chance) | Happened | Brier skill vs base rate | Top 10% vs bottom 10% (avg return) | Rank correlation | Builder vs SPY (avg) | Builder beat SPY |');
  console.log('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const v of VARIANTS) {
    const x = res[v];
    console.log(`| ${v} | ${pct(x.said)} | ${pct(x.happened)} | ${x.skill >= 0 ? '+' : ''}${x.skill.toFixed(3)} | ${sp(x.ranking.top)} vs ${sp(x.ranking.bottom)} | ${x.ranking.ic.toFixed(3)} | ${sp(x.builder.built)} vs ${sp(x.builder.spy)} | ${pct(x.builder.beatSpy)} of ${x.builder.periods} |`);
  }
  for (const v of VARIANTS) {
    console.log(`\n${v}: when it said… it happened (tests)`);
    console.log(res[v].calibration.filter((b) => b.n).map((b) => `  ${pct(b.from)}–${pct(b.to)}: said ${pct(b.said)}, happened ${pct(b.happened)} (${b.n})`).join('\n'));
  }
  console.log(`\nBy start year (as is): ${Object.entries(a.byYear).map(([y, x]) => `${y} said ${pct(x.said)} happened ${pct(x.happened)}`).join(' · ')}`);
  const f = res.funds;
  console.log(`Index funds (no survivor bias, as is): said ${pct(f.said)}, happened ${pct(f.happened)}, Brier skill ${f.skill.toFixed(3)} (${f.tests} tests). ${f.calibration.filter((b) => b.n).map((b) => `${pct(b.from)}–${pct(b.to)}: said ${pct(b.said)} happened ${pct(b.happened)} (${b.n})`).join(' · ')}`);
  console.log(`Funds by start year: ${Object.entries(f.byYear).map(([y, x]) => `${y} said ${pct(x.said)} happened ${pct(x.happened)}`).join(' · ')}`);
  console.log(`Risk (as is): below the 1-in-20 bad case ${pct(a.risk.belowBad, 1)} (should be 5%), above the 1-in-20 good case ${pct(a.risk.aboveGood, 1)} (should be 5%), below the typical result ${pct(a.risk.belowMedian)} (should be 50%). Median return, top 10% vs bottom 10%: ${sp(a.ranking.topMedian)} vs ${sp(a.ranking.bottomMedian)}.`);
  console.log(`Beat SPY (as is): said ${pct(a.beat.said)}, happened ${pct(a.beat.happened)}. Below 50% ("Sell"): ${a.sell.n} tests, fell ${pct(a.sell.fell)} vs ${pct(a.sell.allFell)} of all.`);
}
console.log(`\nWrote ${path.relative(process.cwd(), OUT)}`);
