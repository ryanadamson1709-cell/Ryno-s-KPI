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
