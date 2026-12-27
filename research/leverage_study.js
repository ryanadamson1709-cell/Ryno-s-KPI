#!/usr/bin/env node
/*
 * Leverage study: what data improves the odds, and how diversification
 * changes leveraged risk. Produces every figure quoted in research/README.md.
 *
 *   node research/leverage_study.js
 *
 * Uses the same trade model as the app (engine.js) and the price snapshot in
 * data/prices.js, so results change when the prices are refreshed.
 */
const path = require('path');
const E = require(path.join(__dirname, '..', 'engine.js'));
global.window = {};
require(path.join(__dirname, '..', 'data', 'prices.js'));
const DATA = global.window.SHARE_DATA;
const D = DATA.shares;

const INDEX_FUNDS = ['SPY', 'QQQ'];
// The share list the write-up was based on. It is fixed so that adding shares or
// markets to the watchlist doesn't change the published figures.
const syms = ['AAPL', 'MSFT', 'NVDA', 'AMZN', 'GOOGL', 'META', 'TSLA', 'AMD', 'NFLX', 'JPM', 'V', 'KO', 'JNJ',
  'XOM', 'WMT', 'COST', 'SPY', 'QQQ', 'BHP.AX', 'CBA.AX', 'CSL.AX', 'WES.AX', 'FMG.AX', 'XRO.AX'].filter((s) => D[s]);
const stocks = syms.filter((s) => !INDEX_FUNDS.includes(s));
const us = stocks.filter((s) => !s.endsWith('.AX'));
const asx = stocks.filter((s) => s.endsWith('.AX'));

const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sd = (xs) => { const m = avg(xs); return Math.sqrt(avg(xs.map((x) => (x - m) ** 2))); };
const pct = (x, d = 0) => (x * 100).toFixed(d) + '%';
function corr(a, b) {
  const ma = avg(a), mb = avg(b);
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < a.length; i++) { sab += (a[i] - ma) * (b[i] - mb); saa += (a[i] - ma) ** 2; sbb += (b[i] - mb) ** 2; }
  return sab / Math.sqrt(saa * sbb);
}
const heading = (t) => console.log(`\n## ${t}\n`);

// ---------- shared calendar: days every share traded (US and ASX) ----------
const dateSets = syms.map((s) => new Set(D[s].dates));
const calendar = D.SPY.dates.filter((d) => dateSets.every((set) => set.has(d)));
const px = {};
for (const s of syms) {
  const byDate = new Map(D[s].dates.map((d, i) => [d, D[s].close[i]]));
  px[s] = calendar.map((d) => byDate.get(d));
}
const FIVE_YEARS = 5 * 252;
const start5 = calendar.length - FIVE_YEARS;

console.log(`# Leverage study\n\nPrices: ${DATA.source}, updated ${DATA.updated}`);
console.log(`Shared calendar: ${calendar[0]} to ${calendar[calendar.length - 1]} (${calendar.length} days); last 5 years from ${calendar[start5]}`);

// ---------- 1. how related are the shares? ----------
heading('1. How closely the shares move together (last 5 years)');
const logRets = (s, step) => {
  const out = [];
  for (let i = start5 + step; i < calendar.length; i += step) out.push(Math.log(px[s][i] / px[s][i - step]));
  return out;
};
const pairAvg = (A, B, step) => {
  const v = [];
  for (const a of A) for (const b of B) if (A === B ? a < b : true) v.push(corr(logRets(a, step), logRets(b, step)));
  return avg(v);
};
console.log('Average correlation     daily   weekly');
console.log(`  US with US            ${pairAvg(us, us, 1).toFixed(2)}    ${pairAvg(us, us, 5).toFixed(2)}`);
console.log(`  US with ASX           ${pairAvg(us, asx, 1).toFixed(2)}    ${pairAvg(us, asx, 5).toFixed(2)}`);
console.log('  (daily US-ASX figures read too low: the markets trade at different hours, so use weekly)');
const pairs = [];
for (let i = 0; i < stocks.length; i++) for (let j = i + 1; j < stocks.length; j++) {
  pairs.push([stocks[i], stocks[j], corr(logRets(stocks[i], 1), logRets(stocks[j], 1))]);
}
pairs.sort((a, b) => b[2] - a[2]);
console.log('Most related (daily):  ', pairs.slice(0, 6).map((p) => `${p[0]}/${p[1]} ${p[2].toFixed(2)}`).join(', '));
console.log('Least related (daily): ', pairs.slice(-6).reverse().map((p) => `${p[0]}/${p[1]} ${p[2].toFixed(2)}`).join(', '));

// breadth on the market's worst days, on the US calendar
const spyDates = D.SPY.dates.slice(-FIVE_YEARS);
const spyClose = D.SPY.close.slice(-FIVE_YEARS);
const usIndex = Object.fromEntries(us.map((s) => [s, new Map(D[s].dates.map((d, i) => [d, i]))]));
const shareFell = (s, d) => { const j = usIndex[s].get(d); return D[s].close[j] < D[s].close[j - 1] ? 1 : 0; };
const spyDays = spyDates.slice(1).map((d, i) => ({ d, r: spyClose[i + 1] / spyClose[i] - 1 }));
const worstDays = spyDays.slice().sort((a, b) => a.r - b.r).slice(0, Math.floor(spyDays.length * 0.05));
const flatDays = spyDays.filter((x) => Math.abs(x.r) < 0.005);
console.log(`On the market's worst 5% of days, ${pct(avg(worstDays.map((x) => avg(us.map((s) => shareFell(s, x.d))))))} of US shares fell`
  + ` (on flat days: ${pct(avg(flatDays.map((x) => avg(us.map((s) => shareFell(s, x.d))))))})`);

// ---------- 2. portfolios under leverage ----------
const gross = {};
for (const s of syms) gross[s] = Float64Array.from(E.logReturns(px[s].slice(start5)), Math.exp);
const nDays = gross.SPY.length;

/* Joint block bootstrap: every share uses the same sampled days, keeping their co-movement. */
function portfolioOdds(weights, leverage, horizon, paths, seed) {
  const names = Object.keys(weights);
  const g = names.map((s) => gross[s]);
  const w = names.map((s) => weights[s]);
  const rand = E.mulberry32(seed);
  const pathBuf = new Float64Array(horizon);
  const level = new Float64Array(names.length);
  const params = Object.assign({}, E.DEFAULTS, { leverage, horizon });
  const ctx = {};
  let wins = 0, calls = 0;
  for (let k = 0; k < paths; k++) {
    level.fill(1);
    let idx = (rand() * nDays) | 0;
    for (let t = 0; t < horizon; t++) {
      if (t > 0) { if (rand() < 0.1) idx = (rand() * nDays) | 0; else if (++idx === nDays) idx = 0; }
      let v = 0;
      for (let a = 0; a < names.length; a++) { level[a] *= g[a][idx]; v += w[a] * level[a]; }
      pathBuf[t] = v;
    }
    if (E.runTrade(pathBuf, horizon, params, ctx) > 1) wins++;
    if (ctx.called) calls++;
  }
  return { pProfit: wins / paths, pCall: calls / paths };
}
const equal = (list) => Object.fromEntries(list.map((s) => [s, 1 / list.length]));
const dailyVol = (s) => sd(Array.from(gross[s], Math.log));
const bySwing = (list) => {
  const total = list.reduce((a, s) => a + 1 / dailyVol(s), 0);
  return Object.fromEntries(list.map((s) => [s, 1 / dailyVol(s) / total]));
};

heading('2. Spreading a 5x long, 3-month trade across more shares (random baskets, equal amounts)');
console.log('Shares   Chance of profit   Chance of margin call');
const pickRand = E.mulberry32(99);
for (const k of [1, 2, 4, 8]) {
  const res = [];
  const baskets = k === 1 ? stocks.length : 150;
  for (let b = 0; b < baskets; b++) {
    const pick = k === 1 ? [stocks[b]] : stocks.slice().sort(() => pickRand() - 0.5).slice(0, k);
    res.push(portfolioOdds(equal(pick), 5, 63, 400, b + 1));
  }
  console.log(`${String(k).padStart(6)}   ${pct(avg(res.map((r) => r.pProfit))).padStart(16)}   ${pct(avg(res.map((r) => r.pCall))).padStart(21)}`);
}

heading('3. Sizing by how much each share swings (5x long, 3 months)');
const mixed = ['NVDA', 'TSLA', 'AMD', 'KO', 'JNJ', 'WMT', 'XOM', 'CBA.AX'];
const eqRes = portfolioOdds(equal(mixed), 5, 63, 3000, 7);
const swRes = portfolioOdds(bySwing(mixed), 5, 63, 3000, 7);
console.log(`Basket: ${mixed.join(', ')}`);
console.log(`  Equal amounts:        profit ${pct(eqRes.pProfit)}, margin call ${pct(eqRes.pCall)}`);
console.log(`  Sized by volatility:  profit ${pct(swRes.pProfit)}, margin call ${pct(swRes.pCall)}`);
console.log('  Weights:', Object.entries(bySwing(mixed)).map(([s, w]) => `${s} ${pct(w)}`).join(', '));

// ---------- 4. does the ranking predict? does risk repeat? ----------
heading('4. Walk-forward test: rank on the prior 3 years only, then look at the next month');
const H = 21, LOOK = 3 * 252;
const top = [], bottom = [], everyone = [], spread = [], topWin = [], bottomWin = [];
const volBefore = [], volAfter = [];
for (let t = LOOK; t + H < calendar.length; t += H) {
  const scored = stocks.map((s) => {
    const past = px[s].slice(t - LOOK, t + 1);
    const odds = E.simulate(E.logReturns(past), { horizon: H }, { paths: 400, seed: 5 });
    volBefore.push(sd(Array.from(E.logReturns(px[s].slice(t - 63, t + 1)))));
    volAfter.push(sd(Array.from(E.logReturns(px[s].slice(t, t + H + 1)))));
    return { p: odds.pProfit, next: px[s][t + H] / px[s][t] - 1 };
  }).sort((a, b) => b.p - a.p);
  const t5 = scored.slice(0, 5), b5 = scored.slice(-5);
  top.push(avg(t5.map((x) => x.next)));
  bottom.push(avg(b5.map((x) => x.next)));
  everyone.push(avg(scored.map((x) => x.next)));
  spread.push(top[top.length - 1] - bottom[bottom.length - 1]);
  topWin.push(avg(t5.map((x) => (x.next > 0 ? 1 : 0))));
  bottomWin.push(avg(b5.map((x) => (x.next > 0 ? 1 : 0))));
}
const tStat = avg(spread) / (sd(spread) / Math.sqrt(spread.length));
console.log(`${spread.length} months, ${calendar[LOOK]} to ${calendar[calendar.length - 1]}`);
console.log(`  Top 5 ranked:     next month ${pct(avg(top), 2)} on average, rose ${pct(avg(topWin))} of the time`);
console.log(`  Bottom 5 ranked:  next month ${pct(avg(bottom), 2)} on average, rose ${pct(avg(bottomWin))} of the time`);
console.log(`  All shares:       next month ${pct(avg(everyone), 2)} on average`);
console.log(`  Top minus bottom: ${pct(avg(spread), 2)} a month (t = ${tStat.toFixed(1)})`);
console.log(`Volatility repeats: last 3 months vs next month, correlation ${corr(volBefore, volAfter).toFixed(2)}`);

// ---------- 5. trend and volatility filters on the index ----------
heading('5. Filters on a 3x long SPY trade held 1 month (every start day, 10 years)');
const spy = D.SPY.close;
const p3 = Object.assign({}, E.DEFAULTS, { leverage: 3, horizon: 21 });
const ctx = {};
const recentVol = (t) => sd(Array.from(E.logReturns(spy.slice(t - 20, t + 1))));
const vols = [];
for (let t = 200; t + 21 < spy.length; t++) vols.push(recentVol(t));
const medianVol = vols.slice().sort((a, b) => a - b)[vols.length >> 1];
const groups = { above: [], below: [], calm: [], wild: [] };
for (let t = 200; t + 21 < spy.length; t++) {
  const avg200 = avg(spy.slice(t - 199, t + 1));
  const trade = Float64Array.from({ length: 21 }, (_, k) => spy[t + k + 1] / spy[t]);
  const won = E.runTrade(trade, 21, p3, ctx) > 1 ? 1 : 0;
  const rec = [won, ctx.called ? 1 : 0];
  groups[spy[t] > avg200 ? 'above' : 'below'].push(rec);
  groups[vols[t - 200] <= medianVol ? 'calm' : 'wild'].push(rec);
}
for (const [key, label] of [['above', 'SPY above its 200-day average'], ['below', 'SPY below its 200-day average'],
  ['calm', 'last month calmer than usual'], ['wild', 'last month wilder than usual']]) {
  const g = groups[key];
  console.log(`  Entered with ${label.padEnd(31)} profit ${pct(avg(g.map((r) => r[0])))}, margin call ${pct(avg(g.map((r) => r[1])), 1)} (${g.length} days)`);
}
console.log('');
