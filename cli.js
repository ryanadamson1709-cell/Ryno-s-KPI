#!/usr/bin/env node
/*
 * Rank the watchlist in the terminal.
 *
 *   node cli.js                         # buy and hold 1 year, 10 years of history
 *   node cli.js --horizon 5y
 *   node cli.js --leverage 5 --horizon 3m --short   # optional trading tools
 *   node cli.js --help
 */
const path = require('path');
const E = require('./engine');

const HORIZONS = { '1w': 5, '1m': 21, '3m': 63, '6m': 126, '1y': 252, '3y': 756, '5y': 1260 };
const args = process.argv.slice(2);
const flag = (name) => args.includes('--' + name);
const opt = (name, fallback) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};

if (flag('help') || flag('h')) {
  console.log(`Usage: node cli.js [options]

  --horizon H       1w, 1m, 3m, 6m, 1y, 3y, 5y or trading days   (default 1y)
  --lookback Y      years of history to learn from              (default 10)
  --cost P          trading cost % of position value, each way  (default 0.1)
  --paths N         Monte Carlo paths per share                 (default 2000)
  --markets LIST    e.g. US,Australia,Japan or US,AX,T          (default all)
  --top N           only show the best N

Trading tools (optional):
  --leverage N      position size / stake, e.g. 2, 5, 10        (default 1)
  --short           sell the share instead of buying it
  --finance P       yearly financing % on the borrowed part     (default 7)
  --closeout P      broker close-out level, % of margin         (default 50)`);
  process.exit(0);
}

global.window = {};
require(path.join(__dirname, 'data', 'prices.js'));
const data = global.window.SHARE_DATA;

const h = opt('horizon', '1y').toLowerCase();
const params = {
  leverage: Number(opt('leverage', 1)),
  direction: flag('short') ? -1 : 1,
  horizon: HORIZONS[h] || Number(h) || 252,
  financeRate: Number(opt('finance', 7)) / 100,
  costPerSide: Number(opt('cost', 0.1)) / 100,
  closeOut: Number(opt('closeout', 50)) / 100,
};
const trading = E.isMarginTrade(params);
const lookbackYears = Number(opt('lookback', 10));
const markets = data.markets || {};
const wanted = opt('markets', '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
const keys = Object.keys(markets).filter((k) => !wanted.length || wanted.some((w) =>
  w === (k ? k.slice(1).toLowerCase() : 'us') || w === String(markets[k].name).toLowerCase()));
if (wanted.length && !keys.length) {
  console.error(`No market matches "${opt('markets')}". Available: ${Object.values(markets).map((m) => m.name).join(', ')}`);
  process.exit(1);
}
const paths = Number(opt('paths', 2000));

const results = E.rank(Object.entries(data.shares).filter(([sym]) => keys.includes(E.marketOf(sym))).map(([sym, s]) => {
  const b = E.benchmarkFor(sym, data.benchmarks);
  const benchmark = b && data.shares[b] ? Object.assign({ symbol: b }, data.shares[b]) : null;
  return E.analyzeShare(sym, s, params, { paths, lookbackYears, benchmark });
}));

const pct = (x, d = 0) => (Number.isFinite(x) ? (x * 100).toFixed(d) + '%' : '-');
const sgn = (x) => (x > 0 ? '+' : '') + pct(x, 1);
const top = Number(opt('top', results.length));
const what = trading ? `${params.leverage}x ${params.direction > 0 ? 'long' : 'short'}` : 'Bought';

console.log(`\n${what}, held ${params.horizon} trading days, learning from ${lookbackYears}y of history (data ${data.updated})`);
console.log(`Markets: ${keys.map((k) => markets[k].name).join(', ')}\n`);
console.log('  #  Share      Profit  Beat index  Typical  Bad 5%' + (trading ? '  Margin call' : '') + '  Past win');
results.slice(0, top).forEach((r, i) => {
  if (r.error) return console.log(`     ${r.symbol.padEnd(9)}  ${r.error}`);
  const beat = r.mc.pBeat === null ? 'index' : pct(r.mc.pBeat);
  console.log(`${String(i + 1).padStart(3)}  ${r.symbol.padEnd(9)} ${pct(r.mc.pProfit).padStart(6)}  ${beat.padStart(10)}  ${sgn(r.mc.median).padStart(7)}  ${sgn(r.mc.p5).padStart(6)}`
    + (trading ? `  ${pct(r.mc.pCall).padStart(11)}` : '') + `  ${(r.bt ? pct(r.bt.pProfit) : '-').padStart(8)}`);
});
console.log('\nReturns after trading costs. Estimates from past prices, not a forecast.\n');
