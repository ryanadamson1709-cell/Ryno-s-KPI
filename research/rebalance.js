#!/usr/bin/env node
'use strict';
/*
 * Does "what to close, what to buy instead" help? A walk-forward test of the rule in My positions.
 *
 *   npm run test:rebalance                     1 month, 3 months and 1 year (about a minute)
 *   node research/rebalance.js --per 50        more random portfolios per month (default 30)
 *   node research/rebalance.js --money 100000  a bigger portfolio (default 20,000)
 *
 * At each month-end since 2018 it makes random small portfolios the way people often hold shares:
 * 3 to 6 S&P 500 shares in uneven amounts. Then it does what My positions would suggest that day,
 * using only prices known then (E.rebalance: spread 10 holdings across sectors in line with their
 * size in SPY, keep the biggest holdings that fit, close or trim the rest, buy the company closest
 * to each missing sector's fund, 0.1% trading cost each way). And it checks what really happened
 * to each version over the hold period, and to SPY.
 *
 * Writes research/rebalance.json. Results: research/REBALANCE.md.
 * Limits: today's S&P 500 members only (survivors), one 10-year stretch, overlapping periods.
 */
const fs = require('fs');
const path = require('path');
const E = require('../engine');
const U = require('../bot/universe');

const args = process.argv.slice(2);
const arg = (name, def) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : def; };
const HOLDS = { '1m': 21, '3m': 63, '1y': 252 };
const PER = Number(arg('per', 30));                  // random portfolios per test date
const MONEY = Number(arg('money', 20000));
const COUNT = Number(arg('count', 10));
const STEP = 21;
const MIN_DAYS = 504;
const COST = 0.001;
const OUT = arg('out', path.join(__dirname, 'rebalance.json'));

const u = U.load(arg('file'));
const cal = u.market.dates;
const N = cal.length;
const M = u.market.close;
const shares = u.shares.map((s) => ({ symbol: s.symbol, sector: s.sector, o: N - s.close.length, close: s.close }));
const fundBy = u.funds;
const cut = (t, o, close) => { const from = Math.max(0, t - o - 504); return { dates: cal.slice(o + from, t + 1), close: close.slice(from, t - o + 1) }; };
const px = (s, t) => s.close[t - s.o];
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const sd = (a) => { const m = mean(a); return Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / Math.max(1, a.length - 1)); };
const q = (a, p) => { const v = a.slice().sort((x, y) => x - y); return v[Math.min(v.length - 1, Math.max(0, Math.floor(p * (v.length - 1))))]; };
/* how far a share's weekly returns ran from its sector fund's over two years: the builder's "closest" measure */
function gap(a, b) {
  const g = [];
  const n = Math.min(a.close.length, b.close.length);
  const ac = a.close.slice(-n), bc = b.close.slice(-n);
  for (let i = 5; i < n; i += 5) g.push(Math.log(ac[i] / ac[i - 5]) - Math.log(bc[i] / bc[i - 5]));
  return g.length > 10 ? sd(g) * Math.sqrt(52) : Infinity;
}

const dates = [];
for (let t = MIN_DAYS; t + HOLDS['1m'] < N; t += STEP) dates.push(t);
const rows = [];
const started = Date.now();
dates.forEach((t, k) => {
  const live = shares.filter((s) => t - s.o >= MIN_DAYS);
  const sf = {};
  u.sectors.forEach((sec, i) => { const f = fundBy[sec.fund]; if (f && t - (N - f.close.length) > 60) sf[i] = cut(t, N - f.close.length, f.close); });
  const market = cut(t, 0, M);
  const sw = E.sectorWeights(market, sf);
  if (!sw) return;
  // the builder only ever takes the closest few in a sector, so 12 per sector is plenty and much quicker
  const bySec = new Map();
  live.forEach((s) => {
    const c = { symbol: s.symbol, market: '', sector: s.sector, price: px(s, t), share: cut(t, s.o, s.close) };
    c.fit = sf[s.sector] ? gap(c.share, sf[s.sector]) : gap(c.share, market);
    if (!bySec.has(s.sector)) bySec.set(s.sector, []);
    bySec.get(s.sector).push(c);
  });
  const cands = [];
  bySec.forEach((list) => { list.sort((a, b) => a.fit - b.fit); cands.push(...list.slice(0, 12)); });
  const rnd = E.mulberry32(E.hashString('rebalance|' + t));
  for (let p = 0; p < PER; p++) {
    const n = 3 + Math.floor(rnd() * 4);
    const pickd = new Set();
    while (pickd.size < n) pickd.add(live[Math.floor(rnd() * live.length)]);
    const raw = [...pickd].map(() => -Math.log(1 - rnd()));
    const sum = raw.reduce((a, b) => a + b, 0);
    const held = [...pickd].map((s, i) => {
      const value = MONEY * raw[i] / sum;
      return { symbol: s.symbol, sector: s.sector, price: px(s, t), units: value / px(s, t), value, share: cut(t, s.o, s.close) };
    });
    const r = E.rebalance(held, cands, { count: COUNT, sectorWeights: sw.weights, sectorFunds: sf, market, costPerSide: COST });
    const top = Math.max(...held.map((h) => h.value)) / MONEY;
    const secs = {};
    held.forEach((h) => { secs[h.sector] = (secs[h.sector] || 0) + h.value / MONEY; });
    const row = { t, top, topSector: Math.max(...Object.values(secs)), n, turnover: (r.freed + r.spent) / 2 / MONEY, out: {} };
    for (const [hold, H] of Object.entries(HOLDS)) {
      if (t + H >= N) continue;
      const end = (list) => list.reduce((a, h) => { const s = u.bySym.get(h.symbol); return a + h.units * s.close[t + H - (N - s.close.length)]; }, 0);
      row.out[hold] = {
        asis: end(held) / MONEY - 1,
        reb: (end(r.after) + r.leftover) / MONEY - 1,
        spy: M[t + H] / M[t] - 1,
      };
    }
    rows.push(row);
  }
  if ((k + 1) % 10 === 0 || k === dates.length - 1) process.stderr.write(`  ${k + 1}/${dates.length} dates, ${((Date.now() - started) / 1000).toFixed(0)}s\n`);
});

function summary(list, hold) {
  const a = list.filter((x) => x.out[hold]).map((x) => x.out[hold]);
  if (!a.length) return null;
  const side = (key) => {
    const v = a.map((x) => x[key]);
    const g = a.map((x) => x[key] - x.spy);
    return { average: mean(v), median: q(v, 0.5), bad: q(v, 0.05), worst: Math.min(...v), sd: sd(v), lostMoney: mean(v.map((x) => (x < 0 ? 1 : 0))), down20: mean(v.map((x) => (x <= -0.2 ? 1 : 0))), gapSd: sd(g), within5: mean(g.map((x) => (Math.abs(x) <= 0.05 ? 1 : 0))) };
  };
  return {
    tests: a.length, months: new Set(list.filter((x) => x.out[hold]).map((x) => x.t)).size,
    asis: side('asis'), rebalanced: side('reb'), spy: side('spy'),
    rebAhead: mean(a.map((x) => (x.reb > x.asis ? 1 : 0))),
    diffAverage: mean(a.map((x) => x.reb - x.asis)),
  };
}
const out = {
  ran: new Date().toISOString().slice(0, 10), from: cal[dates[0]], to: cal[dates[dates.length - 1]],
  per: PER, money: MONEY, count: COUNT, cost: COST,
  turnover: mean(rows.map((x) => x.turnover)),
  all: {}, concentrated: {}, spread: {},
};
for (const hold of Object.keys(HOLDS)) {
  out.all[hold] = summary(rows, hold);
  // the portfolios My positions would flag: one share at 40% or more, or one sector at 60% or more
  out.concentrated[hold] = summary(rows.filter((x) => x.top >= 0.4 || x.topSector >= 0.6), hold);
  out.spread[hold] = summary(rows.filter((x) => !(x.top >= 0.4 || x.topSector >= 0.6)), hold);
}
fs.writeFileSync(OUT, JSON.stringify(out, (k, v) => (typeof v === 'number' && !Number.isInteger(v) ? +v.toPrecision(5) : v), 1));

const pc = (x, d = 1) => (x >= 0 ? '+' : '−') + Math.abs(x * 100).toFixed(d) + '%';
const pp = (x) => Math.round(x * 100) + '%';
for (const [label, group] of [['All portfolios', out.all], ['Concentrated (one share 40%+ or one sector 60%+)', out.concentrated]]) {
  console.log(`\n### ${label}\n`);
  console.log('| Held | Tests | Version | Average | Median | Bad case (1 in 20) | Worst | Lost money | Fell 20%+ | Within 5 pts of SPY |');
  console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const hold of Object.keys(HOLDS)) {
    const s = group[hold];
    if (!s) continue;
    for (const [name, key] of [['As held', 'asis'], ['Rebalanced', 'rebalanced'], ['SPY', 'spy']]) {
      const x = s[key];
      console.log(`| ${hold} | ${s.tests} | ${name} | ${pc(x.average)} | ${pc(x.median)} | ${pc(x.bad)} | ${pc(x.worst)} | ${pp(x.lostMoney)} | ${pp(x.down20)} | ${key === 'spy' ? '–' : pp(x.within5)} |`);
    }
  }
  console.log('\nRebalanced ended ahead of as held: ' + Object.keys(HOLDS).map((h) => group[h] ? `${h} ${pp(group[h].rebAhead)} (average ${pc(group[h].diffAverage)})` : '').join(', '));
}
console.log(`\nAverage share of the money traded: ${pp(out.turnover)}. Dates ${out.from} to ${out.to}, ${PER} portfolios a month, ${MONEY.toLocaleString('en-US')} each.`);
