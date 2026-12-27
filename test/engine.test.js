const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../engine');

const noCosts = { financeRate: 0, costPerSide: 0 };
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('1x long with no costs returns the price change', () => {
  const path = Float64Array.from([1.02, 0.99, 1.1]);
  const ctx = {};
  close(E.runTrade(path, 3, { ...E.DEFAULTS, ...noCosts, leverage: 1, direction: 1 }, ctx) - 1, 0.1);
  assert.equal(ctx.called, false);
});

test('leverage multiplies the move and short flips it', () => {
  const path = Float64Array.from([1.05]);
  const ctx = {};
  close(E.runTrade(path, 1, { ...E.DEFAULTS, ...noCosts, leverage: 4, direction: 1 }, ctx) - 1, 0.2);
  close(E.runTrade(path, 1, { ...E.DEFAULTS, ...noCosts, leverage: 4, direction: -1 }, ctx) - 1, -0.2);
});

test('trading costs and financing are charged', () => {
  const flat = new Float64Array(21).fill(1);
  const ctx = {};
  // 0.1% each way on 5x the stake = 1% total
  close(E.runTrade(flat, 21, { ...E.DEFAULTS, financeRate: 0, costPerSide: 0.001, leverage: 5 }, ctx) - 1, -0.01);
  // 7% a year on 4x borrowed for 21 trading days
  close(E.runTrade(flat, 21, { ...E.DEFAULTS, financeRate: 0.07, costPerSide: 0, leverage: 5 }, ctx) - 1, -0.07 / 252 * 4 * 21);
});

test('margin close-out stops the trade early', () => {
  // 10x long, 50% close-out: equity 1 + 10(r-1) < 0.5r  ->  r < 0.947...
  const path = Float64Array.from([0.97, 0.94, 1.5]);
  const ctx = {};
  const eq = E.runTrade(path, 3, { ...E.DEFAULTS, ...noCosts, leverage: 10 }, ctx);
  assert.equal(ctx.called, true);
  assert.equal(ctx.exitDay, 2);
  close(eq, 1 + 10 * (0.94 - 1)); // closed at the day-2 price, the later rally is missed
});

test('negative balance protection floors the loss at the stake', () => {
  const gap = Float64Array.from([0.8]);
  const ctx = {};
  assert.equal(E.runTrade(gap, 1, { ...E.DEFAULTS, ...noCosts, leverage: 10 }, ctx), 0);
  close(E.runTrade(gap, 1, { ...E.DEFAULTS, ...noCosts, leverage: 10, negativeBalanceProtection: false }, ctx), -1);
});

test('backtest counts every holding period', () => {
  const closes = [100, 101, 102, 101, 103, 104];
  const r = E.backtest(closes, { ...noCosts, horizon: 2 });
  assert.equal(r.n, 4);
  // windows: 100->102 up, 101->101 flat, 102->103 up, 101->104 up
  close(r.pProfit, 0.75);
});

test('Monte Carlo is repeatable and sensible', () => {
  const rng = E.mulberry32(42);
  const closes = [100];
  for (let i = 0; i < 1000; i++) closes.push(closes[i] * Math.exp(0.0004 + 0.015 * (rng() + rng() + rng() - 1.5)));
  const rets = E.logReturns(closes);
  const a = E.simulate(rets, { horizon: 21 }, { paths: 500, seed: 7 });
  const b = E.simulate(rets, { horizon: 21 }, { paths: 500, seed: 7 });
  assert.deepEqual(a.pProfit, b.pProfit);
  assert.ok(a.pProfit > 0.4 && a.pProfit < 0.9);
  assert.equal(a.pCall, 0); // 1x long can't be margin called here

  const curve = E.leverageCurve(rets, { horizon: 63 }, [1, 5, 20], { paths: 800, seed: 3 });
  assert.ok(curve[2].pCall > curve[1].pCall, 'more leverage, more margin calls');
  assert.ok(curve[2].pCall > 0.2);
});

test('a share that only rises wins every simulated trade', () => {
  const closes = Array.from({ length: 300 }, (_, i) => 100 * 1.001 ** i);
  const r = E.analyzeShare('UP', { close: closes }, { ...noCosts, horizon: 21, leverage: 3 }, { paths: 300 });
  assert.equal(r.mc.pProfit, 1);
  assert.equal(r.bt.pProfit, 1);
});

test('too little history is reported, not guessed', () => {
  const r = E.analyzeShare('NEW', { close: [1, 2, 3, 4, 5] }, { horizon: 21 });
  assert.match(r.error, /Not enough/);
});

test('a plain cash purchase is never margin-called', () => {
  const crash = Float64Array.from([0.3, 0.2, 0.25]);
  const ctx = {};
  const eq = E.runTrade(crash, 3, { ...E.DEFAULTS, ...noCosts, leverage: 1, direction: 1, closeOut: 1 }, ctx);
  assert.equal(ctx.called, false);
  close(eq, 0.25);
  // short selling at 1x still borrows shares, so it can be closed out
  E.runTrade(Float64Array.from([1.5]), 1, { ...E.DEFAULTS, ...noCosts, leverage: 1, direction: -1 }, ctx);
  assert.equal(ctx.called, true);
});

test('chance of beating the index compares the same days', () => {
  const rng = E.mulberry32(9);
  const days = 800;
  const dates = Array.from({ length: days }, (_, i) => new Date(Date.UTC(2020, 0, 1) + i * 864e5).toISOString().slice(0, 10));
  const idx = [100];
  const lead = [100];
  for (let i = 1; i < days; i++) {
    const m = 0.0003 + 0.01 * (rng() - 0.5);
    idx.push(idx[i - 1] * Math.exp(m));
    lead.push(lead[i - 1] * Math.exp(m + 0.002)); // always 0.2% a day ahead of the index
  }
  const bench = { symbol: 'IDX', dates, close: idx };
  const ahead = E.analyzeShare('LEAD', { dates, close: lead }, { ...noCosts, horizon: 21 }, { paths: 300, benchmark: bench, lookbackYears: 5 });
  assert.equal(ahead.mc.pBeat, 1);
  assert.equal(ahead.bt.pBeat, 1);
  const same = E.analyzeShare('COPY', { dates, close: idx.slice() }, { ...noCosts, horizon: 21 }, { paths: 300, benchmark: bench, lookbackYears: 5 });
  assert.equal(same.mc.pBeat, 0, 'matching the index is not beating it');
  const itself = E.analyzeShare('IDX', bench, { horizon: 21 }, { paths: 100, benchmark: bench });
  assert.equal(itself.mc.pBeat, null);
});

test('holding-period curve matches the main simulation at the same horizon', () => {
  const closes = Array.from({ length: 600 }, (_, i) => 100 * Math.exp(0.0004 * i + 0.05 * Math.sin(i / 7)));
  const r = E.analyzeShare('WAVE', { close: closes }, { horizon: 63 }, { paths: 300, lookbackYears: 2 });
  const curve = E.horizonCurve('WAVE', 2, r.rets, null, { horizon: 63 }, [21, 63, 252], { paths: 300, block: 10 });
  assert.equal(curve[1].pProfit, r.mc.pProfit);
});

test('benchmarks are matched by symbol suffix', () => {
  const map = { '': 'SPY', '.AX': 'STW.AX' };
  assert.equal(E.benchmarkFor('BHP.AX', map), 'STW.AX');
  assert.equal(E.benchmarkFor('AAPL', map), 'SPY');
  assert.equal(E.benchmarkFor('AAPL', null), null);
  assert.equal(E.benchmarkFor('7203.T', { ...map, '.T': '1306.T', '.TO': 'XIU.TO' }), '1306.T');
  assert.equal(E.benchmarkFor('RY.TO', { ...map, '.T': '1306.T', '.TO': 'XIU.TO' }), 'XIU.TO');
  assert.equal(E.benchmarkFor('MC.PA', map), null, 'an unknown market is not compared with the US index');
  assert.equal(E.marketOf('0700.HK'), '.HK');
});

// ---------- portfolios ----------
function series(seed, days, drift, vol) {
  const rng = E.mulberry32(seed);
  const dates = Array.from({ length: days }, (_, i) => new Date(Date.UTC(2018, 0, 1) + i * 864e5).toISOString().slice(0, 10));
  const close = [100];
  for (let i = 1; i < days; i++) close.push(close[i - 1] * Math.exp(drift + vol * (rng() + rng() + rng() - 1.5)));
  return { dates, close };
}

test('portfolio of one share matches that share alone', () => {
  const a = series(1, 900, 0.0004, 0.02);
  const pf = E.analyzePortfolio([{ symbol: 'A', share: a, bench: null }], { ...noCosts, horizon: 63 }, { paths: 400, lookbackYears: 3 });
  const solo = E.backtest(a.close.slice(-pf.days), { ...noCosts, horizon: 63 });
  close(pf.bt.pProfit, solo.pProfit);
  assert.equal(pf.weights[0], 1);
});

test('spreading across unrelated shares narrows the bad case', () => {
  const list = [2, 3, 4, 5, 6, 7].map((s) => ({ symbol: 'S' + s, share: series(s, 1200, 0.0003, 0.03), bench: null }));
  const p = { ...noCosts, horizon: 126 };
  const pf = E.analyzePortfolio(list, p, { paths: 600, lookbackYears: 4 });
  const alone = list.map((h) => E.analyzeShare(h.symbol, h.share, p, { paths: 600, lookbackYears: 4 }).mc.p5);
  assert.ok(pf.mc.p5 > Math.max(...alone), `portfolio bad case ${pf.mc.p5} should beat every single share`);
  assert.ok(pf.corr[0][0] > 0.999 && Math.abs(pf.corr[0][1]) < 0.2);
});

test('volatility weighting puts less money in jumpier shares', () => {
  const calm = series(8, 600, 0.0003, 0.01);
  const wild = series(9, 600, 0.0003, 0.04);
  const pf = E.analyzePortfolio([{ symbol: 'CALM', share: calm, bench: null }, { symbol: 'WILD', share: wild, bench: null }],
    { horizon: 21 }, { paths: 200, lookbackYears: 2, weighting: 'volatility' });
  assert.ok(pf.weights[0] > 0.75 && pf.weights[1] < 0.25);
  close(pf.weights[0] + pf.weights[1], 1);
});

test('custom weights are scaled to 100% and the index blend follows them', () => {
  const idx = series(10, 500, 0.0003, 0.01);
  const bench = { symbol: 'IDX', ...idx };
  const pf = E.analyzePortfolio([
    { symbol: 'A', weight: 30, share: series(11, 500, 0.0003, 0.02), bench },
    { symbol: 'B', weight: 10, share: series(12, 500, 0.0003, 0.02), bench },
  ], { horizon: 21 }, { paths: 200, lookbackYears: 2, weighting: 'custom' });
  close(pf.weights[0], 0.75);
  close(pf.benchWeights[0], 1);
  assert.ok(pf.mc.pBeat !== null);
});

test('portfolio holding-period curve matches the main result at the same horizon', () => {
  const list = [13, 14].map((s) => ({ symbol: 'P' + s, share: series(s, 700, 0.0004, 0.02), bench: null }));
  const pf = E.analyzePortfolio(list, { horizon: 63 }, { paths: 300, lookbackYears: 2 });
  const curve = E.portfolioHorizonCurve(pf, { horizon: 63 }, [21, 63], { paths: 300 });
  assert.equal(curve[1].pProfit, pf.mc.pProfit);
});

// ---------- trade plans ----------
const plan0 = { costPerSide: 0, financeRate: 0, marginRate: 0.2, closeOut: 0.5 };

test('close-out level matches the margin rules', () => {
  // all of the account used as margin at 5:1 -> about an 11% fall closes the trade
  close(E.closeOutMove({ ...E.DEFAULTS, ...plan0, direction: 1, exposure: 5 }), -0.5 / 4.5);
  // same position with twice the cash behind it (2.5x exposure) -> about a 33% fall
  close(E.closeOutMove({ ...plan0, direction: 1, exposure: 2.5 }), -0.75 / 2.25);
  const lv = E.planLevels({ ...plan0, exposure: 2.5, takeProfit: 0.1, stopLoss: 0.05 }, 100);
  close(lv.takeProfit, 110); close(lv.stopLoss, 95); close(lv.closeOut, 100 * (1 - 0.75 / 2.25)); close(lv.margin, 0.5);
});

test('take profit, stop and trailing stop exit at their levels', () => {
  const ctx = {};
  const q = { ...plan0, exposure: 2, takeProfit: 0.1, stopLoss: 0.05 };
  close(E.runPlan(Float64Array.from([1.03, 1.12, 0.9]), 3, q, ctx), 1 + 2 * 0.1);
  assert.equal(ctx.exit, 'profit'); assert.equal(ctx.day, 2);
  close(E.runPlan(Float64Array.from([0.98, 0.93, 1.2]), 3, q, ctx), 1 - 2 * 0.05);
  assert.equal(ctx.exit, 'loss');
  // trailing 4%: best +8%, then falls to +3% -> closes at +4%
  const t = { ...plan0, exposure: 1, trailing: 0.04 };
  close(E.runPlan(Float64Array.from([1.05, 1.08, 1.03, 1.2]), 4, t, ctx), 1.04);
  assert.equal(ctx.exit, 'trail');
  // a short position profits when the price falls
  close(E.runPlan(Float64Array.from([0.95, 0.89]), 2, { ...q, direction: -1 }, ctx), 1 + 2 * 0.1);
  assert.equal(ctx.exit, 'profit');
});

test('a stop placed inside the close-out level fires first; one placed beyond it does not', () => {
  const ctx = {};
  const big = { ...plan0, exposure: 5 }; // close-out near -11%
  E.runPlan(Float64Array.from([0.8]), 1, { ...big, stopLoss: 0.05 }, ctx);
  assert.equal(ctx.exit, 'loss');
  E.runPlan(Float64Array.from([0.8]), 1, { ...big, stopLoss: 0.2 }, ctx);
  assert.equal(ctx.exit, 'closeout');
  E.runPlan(Float64Array.from([1.01, 1.02]), 2, big, ctx);
  assert.equal(ctx.exit, 'time');
});

test('plan simulation reports how each path ended', () => {
  const rng = E.mulberry32(21);
  const closes = [100];
  for (let i = 0; i < 800; i++) closes.push(closes[i] * Math.exp(0.0003 + 0.02 * (rng() + rng() + rng() - 1.5)));
  const rets = E.logReturns(closes);
  const r = E.simulatePlan(rets, { ...plan0, exposure: 2, takeProfit: 0.08, stopLoss: 0.04 }, 63, { paths: 800, seed: 4 });
  const total = E.EXITS.reduce((a, k) => a + r.exits[k].p, 0);
  close(total, 1);
  assert.ok(r.exits.profit.p > 0.1 && r.exits.loss.p > 0.1);
  close(r.exits.profit.avg, 2 * 0.08);
  assert.ok(r.avgDays > 0 && r.avgDays <= 63);
  const bt = E.backtestPlan(closes, { ...plan0, exposure: 2, takeProfit: 0.08, stopLoss: 0.04 }, 63);
  assert.equal(bt.n, closes.length - 63);
});

// ---------- open positions ----------
test('a position up 10% that only rises keeps its profit; exit orders fire at their level', () => {
  const up = Float64Array.from({ length: 200 }, () => 0.002);
  const pos = { direction: 1, open: 100, current: 110, takeProfit: 0, stopLoss: 0 };
  const r = E.simulatePosition(up, pos, 21, { paths: 200 });
  assert.equal(r.pProfit, 1);
  close(r.pnlNow, 0.1);
  const withTp = E.simulatePosition(up, { ...pos, takeProfit: 112 }, 21, { paths: 200 });
  assert.equal(withTp.exits.profit, 1);
  close(withTp.median, 0.12);
  // a stop above today's price for a long position is already passed: ignored, and flagged
  const passed = E.simulatePosition(up, { ...pos, stopLoss: 115 }, 21, { paths: 50 });
  assert.equal(passed.ignoredStopLoss, true);
});

test('a short position profits when the price falls', () => {
  const down = Float64Array.from({ length: 200 }, () => -0.003);
  const r = E.simulatePosition(down, { direction: -1, open: 100, current: 100, stopLoss: 105, takeProfit: 95 }, 63, { paths: 100 });
  assert.equal(r.exits.profit, 1);
  close(r.median, 0.05);
});

test('account close-out: distance and simulation agree with the margin rules', () => {
  // $10,000 equity, one $50,000 long at 5:1 (margin $10,000): close-out when equity < $5,000
  const pos = [{ direction: 1, value: 50000, marginRate: 0.2 }];
  close(E.accountCloseOutMove(pos, 10000, 0.5), 0.5 / 4.5, 1e-6);
  // with lots of spare cash it takes a much bigger move
  assert.ok(E.accountCloseOutMove(pos, 40000, 0.5) > 0.7);
  assert.equal(E.accountCloseOutMove([{ direction: 1, value: 1000, marginRate: 0.2 }], 100000, 0.5), null);
  // a steady 1% daily fall closes the first account within a month, never the cash-rich one
  const fall = Float64Array.from({ length: 300 }, () => Math.log(0.99));
  const thin = E.simulateAccount([{ rets: fall, direction: 1, value: 50000, marginRate: 0.2, current: 1 }], [], 10000, { financeRate: 0 }, 21, { paths: 50 });
  assert.equal(thin.pCall, 1);
  const rich = E.simulateAccount([{ rets: fall, direction: 1, value: 50000, marginRate: 0.2, current: 1 }], [], 100000, { financeRate: 0 }, 21, { paths: 50 });
  assert.equal(rich.pCall, 0);
  // a stop on the position closes it before the account is closed out
  const stopped = E.simulateAccount([{ rets: fall, direction: 1, value: 50000, marginRate: 0.2, current: 100, stopLoss: 95 }], [], 10000, { financeRate: 0 }, 21, { paths: 50 });
  assert.equal(stopped.pCall, 0);
  close(stopped.median, -50000 * 0.05 / 10000);
});

test('co-movement counts how often the second series rose when the first did', () => {
  const a = [1, 2, 1, 2, 3];
  const b = [1, 1, 2, 1, 2];
  const c = E.coMovement(a, b, 1);
  assert.equal(c.windows, 4);
  assert.equal(c.aUp, 3);
  close(c.pUp, 0.5);
  close(c.pUpIfUp, 1 / 3);
  close(c.avgIfUp, (0 - 0.5 + 1) / 3);
  const same = E.coMovement(a, a, 2);
  close(same.pUpIfUp, 1);
  close(same.corr, 1);
  const mirror = E.coMovement(a, a.map((x) => 1 / x), 1);
  close(mirror.pUpIfUp, 0);
  close(mirror.corr, -1);
});

test('packed universe prices rebuild from the last close backwards', () => {
  // +100 and -50 basis points as little-endian int16: 64 00 ce ff
  const r = Buffer.from([0x64, 0x00, 0xce, 0xff]).toString('base64');
  const c = E.unpackCloses(r, 10);
  assert.equal(c.length, 3);
  close(c[2], 10);
  close(c[1], 10 / Math.exp(-0.005));
  close(c[0], c[1] / Math.exp(0.01));
});

/* ---------- portfolio builder ---------- */
function walk(seed, n = 600, start = 100) {
  const rnd = E.mulberry32(seed);
  const dates = [], close = [];
  let t = Date.parse('2024-01-01T00:00:00Z'), p = start;
  while (dates.length < n) {
    const d = new Date(t);
    if (d.getUTCDay() % 6) { dates.push(d.toISOString().slice(0, 10)); close.push(p); p *= Math.exp((rnd() - 0.5) * 0.04); }
    t += 864e5;
  }
  return { dates, close };
}
const cand = (symbol, pProfit, price, extra = {}) => Object.assign({ symbol, market: '', pProfit, price, vol: 0.25, share: walk(E.hashString(symbol)) }, extra);

test('the builder picks the best odds first and buys whole shares', () => {
  const list = [cand('A', 0.7, 40), cand('B', 0.8, 90), cand('C', 0.6, 15), cand('D', 0.65, 230), cand('E', 0.55, 7)];
  const b = E.buildPortfolio(list, { funds: 10000, count: 4 });
  assert.deepEqual(b.picks.map((p) => p.symbol), ['B', 'A', 'D', 'C']);
  b.picks.forEach((p) => { assert.ok(Number.isInteger(p.qty) && p.qty > 0); close(p.cost, p.qty * p.price); });
  assert.ok(b.spent <= 10000 + 1e-9);
  assert.ok(b.leftover < 230, 'what is left is less than one of the dearest share');
  close(b.picks.reduce((a, p) => a + p.weight, 0), 1);
  // equal split: every holding within one share of 2,500
  b.picks.forEach((p) => assert.ok(Math.abs(p.cost - 2500) <= p.price * 1.5 + 1e-9));
});

test('the builder leaves out shares under the odds and says how many', () => {
  const b = E.buildPortfolio([cand('A', 0.7, 10), cand('B', 0.45, 10), cand('C', 0.3, 10)], { funds: 1000, count: 3 });
  assert.deepEqual(b.picks.map((p) => p.symbol), ['A']);
  assert.equal(b.belowOdds, 2);
});

test('the builder skips a share that moves with one already picked', () => {
  const a = cand('A', 0.8, 50);
  const twin = cand('B', 0.75, 50, { share: { dates: a.share.dates, close: a.share.close.map((x) => x * 2) } });
  const b = E.buildPortfolio([a, twin, cand('C', 0.7, 50)], { funds: 3000, count: 2 });
  assert.deepEqual(b.picks.map((p) => p.symbol), ['A', 'C']);
  const s = b.skipped.find((x) => x.symbol === 'B');
  assert.equal(s.code, 'twin');
  assert.equal(s.with, 'A');
  close(s.corr, 1);
});

test('the builder skips a share dearer than its slice, but keeps a pinned one', () => {
  const b = E.buildPortfolio([cand('BIG', 0.9, 600), cand('A', 0.7, 20), cand('B', 0.6, 20), cand('LOW', 0.3, 20, { pinned: true })], { funds: 1000, count: 3 });
  assert.equal(b.skipped.find((x) => x.symbol === 'BIG').code, 'dear');
  assert.deepEqual(b.picks.map((p) => p.symbol), ['LOW', 'A', 'B']);
});

test('the builder spreads across markets, then fills from any', () => {
  const us = ['A', 'B', 'C', 'D', 'E'].map((s, i) => cand(s, 0.9 - i * 0.02, 10));
  const au = [cand('X.AX', 0.6, 10, { market: '.AX' }), cand('Y.AX', 0.55, 10, { market: '.AX' })];
  const b = E.buildPortfolio(us.concat(au), { funds: 4000, count: 4 });
  assert.equal(b.perMarket, 3);
  assert.deepEqual(b.picks.map((p) => p.symbol), ['A', 'B', 'C', 'X.AX']);
  // with no Australian share good enough, the US fills every slot
  const only = E.buildPortfolio(us.concat([cand('Z.AX', 0.4, 10, { market: '.AX' })]), { funds: 4000, count: 4 });
  assert.deepEqual(only.picks.map((p) => p.symbol), ['A', 'B', 'C', 'D']);
});

test('the builder holds at most two a sector in a small portfolio', () => {
  const list = ['A', 'B', 'C', 'D'].map((s, i) => cand(s, 0.9 - i * 0.05, 10, { sector: i < 3 ? 1 : 2 }));
  const b = E.buildPortfolio(list, { funds: 1000, count: 3 });
  assert.deepEqual(b.picks.map((p) => p.symbol), ['A', 'B', 'D']);
  assert.equal(b.skipped.find((x) => x.symbol === 'C').code, 'sector');
});

test('the builder can put more in steadier shares, and allows for costs', () => {
  const b = E.buildPortfolio([cand('CALM', 0.7, 1, { vol: 0.1 }), cand('WILD', 0.7, 1, { vol: 0.4 })], { funds: 10100, count: 2, weighting: 'volatility', costPerSide: 0.01 });
  const calm = b.picks.find((p) => p.symbol === 'CALM'), wild = b.picks.find((p) => p.symbol === 'WILD');
  close(calm.weight, 0.8, 0.001);
  close(wild.weight, 0.2, 0.001);
  close(b.budget, 10000);
  close(b.fees, b.spent * 0.01);
  assert.ok(b.leftover >= 0 && b.leftover < 2);
});

test('position signal: sell when a fall is more likely, buy more only 2% or more below what you paid', () => {
  const sig = (current, b, dir = 1) => E.positionSignal({ direction: dir, open: 100, current, pBetterThanNow: b, pProfit: 0.5 }).action;
  assert.equal(sig(110, 0.45), 'sell');
  assert.equal(sig(90, 0.45), 'sell');
  assert.equal(sig(90, 0.65), 'buy');
  assert.equal(sig(98, 0.6), 'buy');
  assert.equal(sig(100, 0.7), 'hold', 'just bought: not a buy until it dips 2% under what you paid');
  assert.equal(sig(99, 0.7), 'hold');
  assert.equal(sig(110, 0.65), 'hold', 'already above what you paid: keep rather than add');
  assert.equal(sig(90, 0.55), 'hold');
  assert.equal(sig(110, 0.65, -1), 'buy', 'a short is "under what you paid" when the price has risen');
  assert.equal(E.positionSignal({ direction: 1, open: 0, current: 10, pBetterThanNow: 0.7 }), null);
  const g = E.positionSignal({ direction: 1, open: 100, current: 90, pBetterThanNow: 0.7 });
  close(g.move, -0.1);
  close(g.buyBelow, 98);
});

/* ---------- spread builder ---------- */
/* a series that follows `base`'s daily moves plus its own noise */
function follow(base, seed, noise) {
  const rnd = E.mulberry32(seed);
  const close = [base.close[0]];
  for (let i = 1; i < base.close.length; i++) close.push(close[i - 1] * (base.close[i] / base.close[i - 1]) * Math.exp((rnd() - 0.5) * noise));
  return { dates: base.dates.slice(), close };
}

test('points are moved onto weights that are 0 or more and add up to 1', () => {
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  assert.deepEqual(E.projectToSimplex([2, 0, 0]), [1, 0, 0]);
  E.projectToSimplex([0.5, 0.5, 0.5]).forEach((x) => close(x, 1 / 3));
  const w = E.projectToSimplex([0.9, -0.4, 0.3, 0.2]);
  close(sum(w), 1);
  assert.ok(w.every((x) => x >= 0));
  assert.equal(w[1], 0);
});

test('sector sizes are read back from how the market fund moves with its sectors', () => {
  const a = walk(11), b = walk(12), c = walk(13);
  const mix = [0.6, 0.3, 0.1];
  const close = [100];
  for (let i = 1; i < a.close.length; i++) {
    const r = mix[0] * (a.close[i] / a.close[i - 1] - 1) + mix[1] * (b.close[i] / b.close[i - 1] - 1) + mix[2] * (c.close[i] / c.close[i - 1] - 1);
    close.push(close[i - 1] * (1 + r));
  }
  const res = E.sectorWeights({ dates: a.dates, close }, { 0: a, 1: b, 2: c });
  assert.equal(res.days, 252);
  assert.ok(res.fit > 0.999, `fit ${res.fit}`);
  mix.forEach((m, k) => assert.ok(Math.abs(res.weights[k] - m) < 0.01, `sector ${k}: ${res.weights[k]} vs ${m}`));
  assert.equal(E.sectorWeights({ dates: a.dates.slice(0, 30), close: close.slice(0, 30) }, { 0: a }), null, 'too little shared history');
});

test('the spread builder gives sectors seats by size and takes the share closest to its sector first', () => {
  const f1 = walk(21), f2 = walk(22);
  const s = (symbol, sector, base, seed, noise, extra = {}) => Object.assign({ symbol, market: '', sector, price: 10, vol: 0.25, pProfit: 0.3, share: follow(base, seed, noise) }, extra);
  const list = [
    s('FAR1', 1, f1, 1, 0.03), s('NEAR1', 1, f1, 2, 0.002), s('MID1', 1, f1, 3, 0.01),
    s('NEAR2', 2, f2, 4, 0.002), s('FAR2', 2, f2, 5, 0.03),
    s('NOSECTOR', undefined, f1, 6, 0.001),
  ];
  const opts = { funds: 10000, pick: 'spread', maxCorrelation: 0.999, sectorWeights: { 1: 0.7, 2: 0.3 }, sectorFunds: { 1: f1, 2: f2 } };
  const b = E.buildPortfolio(list, Object.assign({ count: 3 }, opts));
  // seats: sector 1 (0.7), sector 2 (0.3 beats 0.7 / 3), sector 1 again (0.7 / 3 beats 0.3 / 3)
  assert.deepEqual(b.picks.map((p) => p.symbol).sort(), ['MID1', 'NEAR1', 'NEAR2']);
  assert.equal(b.belowOdds, 0, 'the odds play no part');
  assert.ok(b.picks.find((p) => p.symbol === 'NEAR1').fundGap < b.picks.find((p) => p.symbol === 'MID1').fundGap);
  close(b.sectorShare[1], 0.7);
  assert.equal(b.pick, 'spread');
  // a share kept by hand takes its sector's seat
  const kept = E.buildPortfolio(list.map((c) => (c.symbol === 'FAR2' ? Object.assign({}, c, { pinned: true }) : c)), Object.assign({ count: 3 }, opts));
  assert.deepEqual(kept.picks.map((p) => p.symbol), ['FAR2', 'NEAR1', 'MID1']);
  // with no sector sizes, the count of companies decides, and a share with no sector follows the market fund
  const byCount = E.buildPortfolio(list.filter((c) => c.sector === undefined), { funds: 1000, count: 1, pick: 'spread', market: f1 });
  assert.deepEqual(byCount.picks.map((p) => p.symbol), ['NOSECTOR']);
});

test('the spread builder skips twins and shares dearer than their slice', () => {
  const f1 = walk(31);
  const s = (symbol, seed, noise, price) => ({ symbol, market: '', sector: 0, price, vol: 0.25, pProfit: 0.6, share: follow(f1, seed, noise) });
  const b = E.buildPortfolio([s('A', 1, 0.002, 10), s('TWIN', 2, 0.003, 10), s('DEAR', 3, 0.001, 900), s('OTHER', 4, 0.2, 10)],
    { funds: 1000, count: 2, pick: 'spread', sectorWeights: { 0: 1 }, sectorFunds: { 0: f1 } });
  assert.deepEqual(b.picks.map((p) => p.symbol), ['A', 'OTHER']);
  assert.equal(b.skipped.find((x) => x.symbol === 'DEAR').code, 'dear');
  assert.equal(b.skipped.find((x) => x.symbol === 'TWIN').code, 'twin');
});

test('seats go to sectors by size, and a share can be made to grow like the market', () => {
  assert.deepEqual(E.sectorSeats({ a: 0.7, b: 0.3 }, 3), { a: 2, b: 1 });
  assert.deepEqual(E.sectorSeats({ a: 0.7, b: 0.3, c: 0 }, 1), { a: 1, b: 0 });
  const g = E.marketGrowth(Float64Array.from([0.03, 0.01, 0.02]), Float64Array.from([0.001, -0.001, 0.003]));
  close(g.reduce((a, x) => a + x, 0) / 3, 0.001);
  close(g[0] - g[1], 0.02, 1e-12);
});

test('rebalance closes the extra holdings in a crowded sector and buys into the missing one', () => {
  const f1 = walk(41), f2 = walk(42);
  const s = (symbol, sector, base, seed, noise, extra = {}) => Object.assign({ symbol, market: '', sector, price: 10, share: follow(base, seed, noise) }, extra);
  const held = [
    s('BIG1', 1, f1, 1, 0.01, { units: 500, value: 5000 }),
    s('MID1', 1, f1, 2, 0.01, { units: 150, value: 1500 }),
    s('SMALL1', 1, f1, 3, 0.01, { units: 100, value: 1000 }),
    s('FUND', undefined, f1, 4, 0.001, { units: 10, value: 100 }),
  ];
  const cands = [s('NEAR2', 2, f2, 5, 0.002), s('FAR2', 2, f2, 6, 0.03), s('OTHER1', 1, f1, 7, 0.002)];
  const opts = { count: 3, sectorWeights: { 1: 0.7, 2: 0.3 }, sectorFunds: { 1: f1, 2: f2 }, maxCorrelation: 0.999 };
  const r = E.rebalance(held, cands, opts);
  assert.equal(r.total, 7500, 'the holding with no sector is left out');
  assert.deepEqual(r.outside, ['FUND']);
  assert.deepEqual(r.seats, { 1: 2, 2: 1 });
  const sell = Object.fromEntries(r.sells.map((x) => [x.symbol, x]));
  const buy = Object.fromEntries(r.buys.map((x) => [x.symbol, x]));
  assert.equal(sell.SMALL1.why, 'sector', 'the smallest of three in a two-seat sector closes');
  assert.equal(sell.SMALL1.all, true);
  assert.equal(sell.BIG1.why, 'trim');
  assert.equal(sell.BIG1.units, 250);
  assert.equal(buy.MID1.why, 'top');
  assert.equal(buy.MID1.units, 100);
  assert.equal(buy.NEAR2.why, 'new', 'the share closest to its sector fund fills the empty seat');
  assert.equal(buy.NEAR2.units, 250);
  assert.ok(!buy.OTHER1 && !buy.FAR2);
  close(r.freed, 3500);
  close(r.spent, 3500);
  close(r.before[1], 1);
  close(r.afterShare[1], 2 / 3);
  close(r.afterShare[2], 1 / 3);
});

test('rebalance leaves holdings near their slice alone and never spends more than it frees', () => {
  const f1 = walk(51), f2 = walk(52);
  const s = (symbol, sector, base, seed, noise, extra = {}) => Object.assign({ symbol, market: '', sector, price: 10, share: follow(base, seed, noise) }, extra);
  const held = [s('A', 1, f1, 1, 0.01, { units: 120, value: 1200 }), s('B', 1, f1, 2, 0.01, { units: 100, value: 1000 })];
  const r = E.rebalance(held, [s('C', 2, f2, 3, 0.002)], { count: 2, sectorWeights: { 1: 0.5, 2: 0.5 }, sectorFunds: { 1: f1, 2: f2 } });
  assert.deepEqual(r.keeps.map((x) => x.symbol), ['A'], 'A is within a quarter of its slice, so it stays as it is');
  assert.deepEqual(r.sells.map((x) => [x.symbol, x.why]), [['B', 'sector']]);
  assert.deepEqual(r.buys.map((x) => [x.symbol, x.units]), [['C', 100]], 'cut from 110 shares to what selling B pays for');
  assert.ok(r.spent <= r.freed + 1e-9);
});
