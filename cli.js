#!/usr/bin/env node
/*
 * Rank the watchlist in the terminal.
 *
 *   node cli.js                       # 1x long, 1 month, 5 years of history
 *   node cli.js --leverage 5 --horizon 63 --short
 *   node cli.js --help
 */
const path = require('path');
const E = require('./engine');

const HORIZONS = { '1w': 5, '1m': 21, '3m': 63, '6m': 126, '1y': 252 };
const args = process.argv.slice(2);
const flag = (name) => args.includes('--' + name);
const opt = (name, fallback) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};

if (flag('help') || flag('h')) {
  console.log(`Usage: node cli.js [options]

  --leverage N      position size / stake, e.g. 1, 2, 5, 10   (default 1)
  --short           sell the share instead of buying it
  --horizon H       1w, 1m, 3m, 6m, 1y or a number of trading days (default 1m)
  --lookback Y      years of history to learn from              (default 5)
  --finance P       yearly financing % on the borrowed part     (default 7)
  --cost P          trading cost % of position value, each way  (default 0.1)
  --closeout P      broker close-out level, % of margin         (default 50)
  --paths N         Monte Carlo paths per share                 (default 2000)
  --top N           only show the best N`);
  process.exit(0);
}

global.window = {};
require(path.join(__dirname, 'data', 'prices.js'));
const data = global.window.SHARE_DATA;

const h = opt('horizon', '1m').toLowerCase();
const params = {
  leverage: Number(opt('leverage', 1)),
  direction: flag('short') ? -1 : 1,
  horizon: HORIZONS[h] || Number(h) || 21,
  financeRate: Number(opt('finance', 7)) / 100,
  costPerSide: Number(opt('cost', 0.1)) / 100,
  closeOut: Number(opt('closeout', 50)) / 100,
};
const lookbackYears = Number(opt('lookback', 5));
const paths = Number(opt('paths', 2000));

const results = E.rank(Object.entries(data.shares).map(([sym, s]) =>
  Object.assign(E.analyzeShare(sym, s, params, { paths, lookbackYears }), { name: s.name, currency: s.currency, last: s.close[s.close.length - 1] })));

const pct = (x, d = 0) => (Number.isFinite(x) ? (x * 100).toFixed(d) + '%' : '-');
const sgn = (x) => (x > 0 ? '+' : '') + pct(x, 1);
const top = Number(opt('top', results.length));

console.log(`\n${params.leverage}x ${params.direction > 0 ? 'long' : 'short'}, held ${params.horizon} trading days, learning from ${lookbackYears}y of history (data ${data.updated})\n`);
console.log('  #  Share      Profit  Typical  Average  Bad 5%  Margin call  Past win');
results.slice(0, top).forEach((r, i) => {
  if (r.error) return console.log(`     ${r.symbol.padEnd(9)}  ${r.error}`);
  console.log(
    `${String(i + 1).padStart(3)}  ${r.symbol.padEnd(9)} ${pct(r.mc.pProfit).padStart(6)}  ${sgn(r.mc.median).padStart(7)}  ${sgn(r.mc.mean).padStart(7)}  ${sgn(r.mc.p5).padStart(6)}  ${pct(r.mc.pCall).padStart(11)}  ${pct(r.bt.pProfit).padStart(8)}`);
});
console.log('\nReturns are on the stake (margin) after costs. Estimates from past prices, not a forecast.\n');
