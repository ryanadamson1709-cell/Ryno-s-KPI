'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const E = require('../engine');
const C = require('../bot/config');
const U = require('../bot/universe');
const S = require('../bot/strategy');
const O = require('../bot/orders');
const R = require('../bot/risk');
const B = require('../bot/bot');
const { createStore } = require('../bot/store');
const { createSim } = require('../bot/broker/sim');
const { createAlpaca } = require('../bot/broker/alpaca');

/* ---------- a small made-up S&P 500 file ---------- */

function series(seed, drift, vol, n, base) {
  const rand = E.mulberry32(seed);
  const rets = [];
  for (let i = 0; i < n; i++) {
    const z = Math.sqrt(-2 * Math.log(rand() || 1e-12)) * Math.cos(2 * Math.PI * rand());
    rets.push(drift + vol * z + (base ? base[i] : 0));
  }
  return rets;
}
function pack(rets) {
  const buf = Buffer.alloc(rets.length * 2);
  let c = 100;
  rets.forEach((r, i) => { const v = Math.max(-32767, Math.min(32767, Math.round(r * 1e4))); buf.writeInt16LE(v, 2 * i); c *= Math.exp(v / 1e4); });
  return { r: buf.toString('base64'), l: c, o: 0 };
}
function makeUniverse() {
  const N = 1000;
  const days = [];
  for (let t = Date.parse('2026-12-11T00:00:00Z'); days.length <= N; t -= 864e5) {
    const d = new Date(t);
    if (d.getUTCDay() % 6 !== 0) days.push(d.toISOString().slice(0, 10));
  }
  days.reverse();
  const gaps = days.slice(1).map((d, i) => (Date.parse(d) - Date.parse(days[i])) / 864e5);
  const a1 = series(1, 0.0012, 0.012, N);
  const sh = (rets, s, name) => Object.assign(pack(rets), { s, n: name, i: '' });
  return U.decodeUniverse({
    updated: 'test',
    calendar: { start: days[0], gaps },
    market: 'SPY',
    sectors: [{ name: 'Technology', fund: 'XLK' }, { name: 'Industrials', fund: 'XLI' }, { name: 'Health care', fund: 'XLV' }],
    funds: { SPY: Object.assign(pack(series(9, 0.0003, 0.01, N)), { n: 'S&P 500' }) },
    shares: {
      A1: sh(a1, 0, 'A one'),
      A2: sh(series(2, 0, 0.002, N, a1), 0, 'A two'),
      D1: sh(series(3, 0.0011, 0.012, N), 0, 'D one'),
      B1: sh(series(4, 0.001, 0.011, N), 1, 'B one'),
      C1: sh(series(5, 0.0009, 0.011, N), 2, 'C one'),
      LOSER: sh(series(6, -0.001, 0.015, N), 2, 'Loser'),
    },
  });
}
const UNI = makeUniverse();
const lastPrices = () => Object.fromEntries(UNI.shares.map((s) => [s.symbol, s.close[s.close.length - 1]]));

function makeCtx(over) {
  const limits = C.checkLimits(Object.assign({ approval: 'auto', paths: 400, maxPerSector: 1 }, over || {}));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-odds-bot-'));
  const clock = { now: Date.parse('2026-12-14T15:35:00-05:00'), open: true };
  const broker = createSim({
    prices: lastPrices(),
    now: () => new Date(clock.now),
    clock: () => ({
      now: new Date(clock.now).toISOString(),
      isOpen: clock.open,
      nextOpen: new Date(clock.now + 864e5).toISOString(),
      nextClose: new Date(clock.now + 25 * 60e3).toISOString(),
      day: C.etDay(clock.now),
    }),
  });
  const lines = [];
  const ctx = { broker, store: createStore(dir), limits, getUniverse: async () => UNI, say: (t) => lines.push(t), ask: null, sleep: async () => {} };
  return { ctx, clock, lines, broker, dir, advance: (ms) => { clock.now += ms; } };
}
const recs = (ctx) => ctx.store.loadState().records;

/* ---------- settings ---------- */

test('limits: defaults load, bad values are refused with every problem listed', () => {
  const d = C.checkLimits({});
  assert.equal(d.account, 'paper');
  assert.equal(d.approval, 'ask');
  assert.equal(d.holdDays, 63);
  assert.equal(C.checkLimits({ hold: '1y' }).holdDays, 252);
  assert.throws(() => C.checkLimits({ account: 'real', leverage: 5, hold: 'forever', maxPerTradePct: 90, stopLoss: 3 }), (e) => {
    assert.equal(e.problems.length, 5);
    assert.match(e.message, /"account"/);
    assert.match(e.message, /"leverage"/);
    assert.match(e.message, /unknown limit "stopLoss"/);
    assert.match(e.message, /"maxPerTradePct" is now "maxPerHoldingPct"/);
    return true;
  });
  assert.throws(() => C.checkLimits({ leverage: 2, stopLossPct: 0 }), /stopLossPct/);
  assert.doesNotThrow(() => C.checkLimits({ _note: 'comments are fine' }));
});

test('limits file: the shipped bot/limits.json is valid and safe', () => {
  const l = C.loadLimits();
  assert.equal(l.account, 'paper');
  assert.equal(l.approval, 'ask');
  assert.equal(l.leverage, 1);
});

test('.env reader: comments, quotes and export are handled', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'env-')), '.env');
  fs.writeFileSync(f, '# keys\nAPCA_API_KEY_ID="PKABC"\nexport APCA_API_SECRET_KEY = s3cr3t \n\nBAD LINE\n');
  assert.deepEqual(C.readEnvFile(f), { APCA_API_KEY_ID: 'PKABC', APCA_API_SECRET_KEY: 's3cr3t' });
});

/* ---------- orders ---------- */

test('orders: prices round to Alpaca ticks in the safe direction', () => {
  assert.equal(O.px(101.234, 'up'), '101.24');
  assert.equal(O.px(101.239, 'down'), '101.23');
  assert.equal(O.px(100.1, 'up'), '100.10');           // no float creep
  assert.equal(O.px(0.123456, 'down'), '0.1234');
  const lv = O.levels(200, C.checkLimits({}));
  assert.deepEqual(lv, { limitPrice: 200.6, stopPrice: 170, takeProfitPrice: 250 });
});

test('orders: entry is a GTC bracket; exits alone become OTO; held shares get OCO', () => {
  const b = O.entryBody({ symbol: 'BRK.B', qty: 3, limitPrice: 400.123, stopPrice: 340.009, takeProfitPrice: 500.001, clientId: 'so-1' });
  assert.deepEqual(b, {
    symbol: 'BRK.B', qty: '3', side: 'buy', type: 'limit', time_in_force: 'gtc', limit_price: '400.13', client_order_id: 'so-1',
    order_class: 'bracket', take_profit: { limit_price: '500.01' }, stop_loss: { stop_price: '340.00' },
  });
  assert.equal(O.entryBody({ symbol: 'X', qty: 1, limitPrice: 10, stopPrice: 9 }).order_class, 'oto');
  assert.equal(O.entryBody({ symbol: 'X', qty: 1, limitPrice: 10 }).order_class, undefined);
  const p = O.protectBody({ symbol: 'X', qty: 5, stopPrice: 9, takeProfitPrice: 12, clientId: 'c' });
  assert.equal(p.order_class, 'oco');
  assert.equal(p.side, 'sell');
  assert.equal(p.type, 'limit');
  assert.equal(O.protectBody({ symbol: 'X', qty: 5, stopPrice: 9 }).type, 'stop');
  assert.match(O.clientId('BRK.B', '2026-12-14'), /^so-20261214-BRKB-[a-z0-9]+$/);
});

/* ---------- risk gate ---------- */

const pick = (symbol, sector, amount) => ({ symbol, name: symbol, sector, sectorName: 'S' + sector, amount, pProfit: 0.7, pBeat: 0.6, median: 0.05, plan: { pProfit: 0.68, median: 0.04 } });
const acct = (equity, lastEquity, buyingPower, cash) => ({ equity, lastEquity: lastEquity || equity, buyingPower: buyingPower === undefined ? equity : buyingPower, cash: cash === undefined ? equity : cash });

test('risk gate: sizes each holding to its share of the money, whole shares only', () => {
  const L = C.checkLimits({});
  const g = R.gate({ picks: [pick('A', 0, 900), pick('B', 1, 900)], account: acct(10000), positions: [], records: [], limits: L, prices: { A: 99, B: 1000 }, state: {} });
  assert.equal(g.orders.length, 1);
  assert.equal(g.orders[0].symbol, 'A');
  assert.equal(g.orders[0].qty, Math.floor(900 / 99.3));
  assert.match(g.dropped[0].why, /more than its share of the money/);
  const capped = R.gate({ picks: [pick('A', 0, 5000)], account: acct(10000), positions: [], records: [], limits: L, prices: { A: 10 }, state: {} });
  assert.equal(capped.orders[0].qty, Math.floor(2000 / 10.03), 'no holding over maxPerHoldingPct (20%)');
});

test('risk gate: holding count, sector cap and the invested cap', () => {
  const L = C.checkLimits({ portfolioSize: 3, maxPerSector: 1, investPct: 12 });
  const records = [{ status: 'open', symbol: 'H', sector: 0, qty: 1, limitPrice: 1 }];
  const g = R.gate({ picks: [pick('A', 0, 500), pick('B', 1, 500), pick('C', 2, 500), pick('D', 3, 500)], account: acct(10000), positions: [{ symbol: 'H', value: 500 }], records, limits: L, prices: { A: 10, B: 10, C: 10, D: 10 }, state: {} });
  assert.deepEqual(g.orders.map((o) => o.symbol), ['B', 'C']);
  assert.match(g.dropped.find((d) => d.symbol === 'A').why, /already 1 in S0/);
  assert.match(g.dropped.find((d) => d.symbol === 'D').why, /3 holdings/);
  // B takes its $500 (to about $1,000 invested); C only fits what's left under the $1,200 cap
  assert.equal(g.orders[0].qty, Math.floor(500 / 10.03));
  assert.equal(g.orders[1].qty, Math.floor((1200 - 500 - g.orders[0].qty * 10.03) / 10.03));
});

test('risk gate: without leverage it spends cash, never a margin account\'s borrowing power', () => {
  const L = C.checkLimits({ maxPerHoldingPct: 100 });
  const g = R.gate({ picks: [pick('A', 0, 50000)], account: acct(10000, 10000, 20000, 3000), positions: [], records: [], limits: L, prices: { A: 10 }, state: {} });
  assert.ok(g.orders[0].cost <= 3000);
  const L2 = C.checkLimits({ maxPerHoldingPct: 100, leverage: 2, stopLossPct: 10 });
  const g2 = R.gate({ picks: [pick('A', 0, 50000)], account: acct(10000, 10000, 20000, 3000), positions: [], records: [], limits: L2, prices: { A: 10 }, state: {} });
  assert.ok(g2.orders[0].cost > 3000, 'with leverage 2 it may borrow');
});

test('risk gate: daily loss limit and the drawdown halt block every trade', () => {
  const L = C.checkLimits({});
  const day = R.gate({ picks: [pick('A', 0)], account: acct(9600, 10000), positions: [], records: [], limits: L, prices: { A: 10 }, state: {} });
  assert.equal(day.orders.length, 0);
  assert.match(day.blocked, /down 4\.0% today/);
  assert.equal(day.halt, null);
  const halt = R.gate({ picks: [pick('A', 0)], account: acct(8400, 8400), positions: [], records: [], limits: L, prices: { A: 10 }, state: { peakEquity: 10000 } });
  assert.match(halt.halt, /16\.0% below its peak/);
  assert.equal(halt.orders.length, 0);
});

/* ---------- strategy and the portfolio builder ---------- */

const P = require('../bot/portfolio');
const buildFor = (over, account, held, positions, prices) => {
  const L = C.checkLimits(Object.assign({ paths: 400 }, over));
  const h = held || [];
  const c = S.candidates(UNI, L, h);
  return P.build({ uni: UNI, limits: L, cands: c.eligible, held: h, account: account || acct(100000), positions: positions || [], prices: prices || lastPrices() });
};

test('candidates: the good shares, best first, without losers or held shares', () => {
  const L = C.checkLimits({ paths: 400 });
  const c = S.candidates(UNI, L, [{ symbol: 'B1' }]);
  assert.equal(c.analysed, 6);
  assert.ok(!c.eligible.some((r) => r.symbol === 'LOSER' || r.symbol === 'B1'));
  assert.ok(c.skipped.some((s) => s.symbol === 'B1' && /already held/.test(s.why)));
  for (let i = 1; i < c.eligible.length; i++) assert.ok(c.eligible[i - 1].pProfit >= c.eligible[i].pProfit);
});

test('portfolio: invests the available money across holdings, one per sector, no look-alikes', () => {
  const pf = buildFor({ maxPerSector: 1 });
  assert.equal(pf.target, 90000);                        // 90% of a $100,000 account
  assert.equal(pf.perHolding, 9000);                     // split into 10 holdings
  assert.equal(pf.picks.length, 3);                      // only 3 sectors in the test file
  assert.deepEqual(new Set(pf.picks.map((p) => p.sector)), new Set([0, 1, 2]));
  pf.picks.forEach((p) => {
    assert.ok(p.cost <= 9000 * 1.5 && p.cost > 8000, `${p.symbol} ${p.cost}`);
    assert.equal(p.qty, Math.round(p.qty));
    assert.ok(p.plan.pProfit >= 0.6);
    assert.equal(p.rets, undefined);
  });
  assert.ok(pf.portfolio.pProfit > 0 && pf.portfolio.pProfit <= 1);
  assert.equal(pf.portfolio.holdings, 3);
  assert.equal(pf.portfolio.sectors, 3);

  const wide = buildFor({ maxPerSector: 3 });
  assert.equal(wide.picks.filter((p) => p.symbol === 'A1' || p.symbol === 'A2').length, 1, 'A1 and A2 move together');
  assert.ok(wide.skipped.some((s) => /moves with A[12]/.test(s.why)));
});

test('portfolio: little cash is scaled down and spent in whole shares', () => {
  const pf = buildFor({ maxPerSector: 1 }, acct(100000, 100000, 100000, 3000));
  assert.ok(pf.budget <= 3000 && pf.budget > 2900);
  const spent = pf.picks.reduce((a, p) => a + p.cost, 0);
  assert.ok(spent <= pf.budget);
  assert.ok(pf.leftover < Math.max(...pf.picks.map((p) => p.limitPrice)), 'leftover is less than one more share');
});

test('portfolio: shares too dear for a holding\'s share are passed over for the next best', () => {
  const prices = Object.assign(lastPrices(), {});
  const best = S.candidates(UNI, C.checkLimits({ paths: 400 }), []).eligible[0].symbol;
  prices[best] = 5000;
  const pf = buildFor({ maxPerSector: 3 }, acct(10000), [], [], prices);
  assert.ok(!pf.picks.some((p) => p.symbol === best));
  assert.ok(pf.skipped.some((s) => s.symbol === best && /more than a holding's share/.test(s.why)));
  assert.ok(pf.picks.length >= 2);
});

test('portfolio: holdings already owned count toward it, and shares that aren\'t the bot\'s shrink it', () => {
  const held = [{ symbol: 'B1', sector: 1, value: 9000 }];
  const pf = buildFor({ maxPerSector: 1, portfolioSize: 3 }, acct(100000, 100000, 100000, 91000), held, [{ symbol: 'B1', value: 9000 }, { symbol: 'MINE', value: 40000 }]);
  assert.equal(pf.target, 50000);                        // $90,000 less $40,000 of your own shares
  assert.equal(pf.slots, 2);
  assert.ok(!pf.picks.some((p) => p.sector === 1));
  assert.ok(pf.portfolio.holdings === 3);
  const full = buildFor({ portfolioSize: 1 }, acct(100000), held, [{ symbol: 'B1', value: 9000 }]);
  assert.equal(full.slots, 0);
  assert.equal(full.picks.length, 0);
});

test('portfolio: by volatility puts more in steadier shares', () => {
  const pf = buildFor({ maxPerSector: 3, weighting: 'volatility' });
  const byVol = pf.picks.slice().sort((a, b) => a.vol - b.vol);
  assert.ok(byVol[0].cost > byVol[byVol.length - 1].cost);
});

test('strategy: odds re-check falls when a position is under water', () => {
  const L = C.checkLimits({ paths: 400 });
  const s = UNI.bySym.get('B1');
  const last = s.close[s.close.length - 1];
  const up = S.recheck(UNI, { symbol: 'B1', entryPrice: last, stopPrice: last * 0.85, takeProfitPrice: last * 1.25 }, last * 1.1, L, 40);
  const down = S.recheck(UNI, { symbol: 'B1', entryPrice: last, stopPrice: last * 0.85, takeProfitPrice: last * 1.25 }, last * 0.88, L, 40);
  assert.ok(up.pProfit > down.pProfit);
  assert.equal(S.recheck(UNI, { symbol: 'NOPE', entryPrice: 1 }, 1, L, 10), null);
});

/* ---------- Alpaca adapter (no network: a fake fetch records the requests) ---------- */

function fakeFetch(handler) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    const r = handler(url, init, calls.length);
    return { ok: r.status < 300, status: r.status, statusText: '', text: async () => (r.body === undefined ? '' : JSON.stringify(r.body)) };
  };
  return { f, calls };
}

test('alpaca: paper address, key headers, numbers parsed from text', async () => {
  const { f, calls } = fakeFetch((url) => {
    if (url.endsWith('/v2/account')) return { status: 200, body: { account_number: 'PA1', status: 'ACTIVE', equity: '1000.5', last_equity: '990', cash: '400', buying_power: '800', multiplier: '2' } };
    if (url.includes('/v2/clock')) return { status: 200, body: { timestamp: '2026-12-14T15:35:00.1-05:00', is_open: true, next_open: '2026-12-15T09:30:00-05:00', next_close: '2026-12-14T16:00:00-05:00' } };
    if (url.includes('snapshots')) return { status: 200, body: { AAPL: { latestTrade: { p: 201.5 } }, MSFT: { dailyBar: { c: 400 } } } };
    return { status: 404, body: { message: 'nope' } };
  });
  const a = createAlpaca({ keyId: 'PKID', secret: 'SEC', fetchImpl: f, sleep: async () => {} });
  const acc = await a.account();
  assert.equal(acc.equity, 1000.5);
  assert.equal(acc.lastEquity, 990);
  assert.equal(calls[0].url, 'https://paper-api.alpaca.markets/v2/account');
  assert.equal(calls[0].headers['APCA-API-KEY-ID'], 'PKID');
  assert.equal(calls[0].headers['APCA-API-SECRET-KEY'], 'SEC');
  const c = await a.clock();
  assert.equal(c.day, '2026-12-14');
  assert.equal(c.isOpen, true);
  const p = await a.prices(['AAPL', 'MSFT', 'AAPL']);
  assert.deepEqual(p, { AAPL: 201.5, MSFT: 400 });
  assert.match(calls[2].url, /^https:\/\/data\.alpaca\.markets\/v2\/stocks\/snapshots\?symbols=AAPL%2CMSFT&feed=iex$/);
  await assert.rejects(a.asset('ZZZ'), (e) => e.status === 404 && /nope/.test(e.message));
  assert.equal(createAlpaca({ keyId: 'a', secret: 'b', live: true, fetchImpl: f }).base, 'https://api.alpaca.markets');
  assert.throws(() => createAlpaca({ keyId: '', secret: '' }), /keys are missing/);
});

test('alpaca: retries rate limits, never retries a failed order on a server error', async () => {
  const { f, calls } = fakeFetch((url, init, n) => {
    if (init.method === 'GET') return n === 1 ? { status: 429, body: { message: 'slow down' } } : { status: 200, body: [] };
    return { status: 500, body: { message: 'boom' } };
  });
  const a = createAlpaca({ keyId: 'k', secret: 's', fetchImpl: f, sleep: async () => {} });
  assert.deepEqual(await a.positions(), []);
  assert.equal(calls.length, 2);
  await assert.rejects(a.submit(O.entryBody({ symbol: 'X', qty: 1, limitPrice: 10, clientId: 'c' })), /500/);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].body.client_order_id, 'c');
  assert.equal(calls[2].headers['Content-Type'], 'application/json');
});

/* ---------- whole passes on the pretend broker ---------- */

test('trade pass: picks, sizes and buys with exits attached; watch records the fills', async () => {
  const { ctx, broker } = makeCtx();
  const res = await B.trade(ctx);
  assert.equal(res.placed.length, 3);
  assert.ok(recs(ctx).every((r) => r.status === 'pending'));
  const orders = await broker.openOrders();
  assert.ok(orders.every((o) => o.orderClass === 'bracket' && o.legs.length === 2));
  await B.watch(ctx);
  const open = recs(ctx).filter((r) => r.status === 'open');
  assert.equal(open.length, 3);
  open.forEach((r) => {
    assert.ok(r.entryPrice > 0);
    assert.ok(r.stopPrice < r.entryPrice && r.takeProfitPrice > r.entryPrice);
    assert.ok(Date.parse(r.exitBy) > Date.parse(r.openedAt) + 80 * 864e5);
  });
  // a second pass the same day finds nothing new to buy in full sectors
  const again = await B.trade(ctx);
  assert.equal(again.placed.length, 0);
});

test('watch: a stop filled at the broker closes the trade with its result', async () => {
  const { ctx, broker, advance } = makeCtx();
  await B.trade(ctx);
  await B.watch(ctx);
  const r = recs(ctx).find((x) => x.status === 'open');
  advance(864e5);
  broker.setPrice(r.symbol, r.stopPrice * 0.98);
  await B.watch(ctx);
  const done = recs(ctx).find((x) => x.symbol === r.symbol);
  assert.equal(done.status, 'closed');
  assert.equal(done.exitReason, 'stop loss');
  assert.ok(done.result < -0.15);
  assert.equal((await broker.positions()).some((p) => p.symbol === r.symbol), false);
  assert.equal((await broker.openOrders()).some((o) => o.symbol === r.symbol), false, 'the take profit was cancelled');
});

test('watch: exits missing at the broker are placed again', async () => {
  const { ctx, broker, advance, lines } = makeCtx();
  await B.trade(ctx);
  await B.watch(ctx);
  const r = recs(ctx).find((x) => x.status === 'open');
  for (const o of O.flatten(await broker.openOrders()).filter((x) => x.symbol === r.symbol && x.side === 'sell')) await broker.cancel(o.id);
  advance(864e5);
  await B.watch(ctx);
  const sells = O.flatten(await broker.openOrders()).filter((x) => x.symbol === r.symbol && x.side === 'sell' && O.LIVE.has(x.status));
  assert.equal(sells.length, 2);
  assert.ok(sells.some((x) => x.orderClass === 'oco'));
  assert.ok(lines.some((l) => /had no exit orders/.test(l)));
});

test('watch: the trailing stop follows the price up and locks in a gain', async () => {
  const { ctx, broker, advance } = makeCtx({ trailingPct: 10, maxNewPerDay: 1 });
  await B.trade(ctx);
  await B.watch(ctx);
  const r = recs(ctx)[0];
  advance(864e5);
  broker.setPrice(r.symbol, r.entryPrice * 1.2);
  await B.watch(ctx);
  const raised = recs(ctx)[0];
  assert.ok(Math.abs(raised.stopPrice - r.entryPrice * 1.2 * 0.9) < 0.02, `stop ${raised.stopPrice}`);
  const stopLeg = O.flatten(await broker.openOrders()).find((x) => x.symbol === r.symbol && x.type === 'stop' && O.LIVE.has(x.status));
  assert.equal(stopLeg.stopPrice, raised.stopPrice);
  broker.setPrice(r.symbol, r.entryPrice * 1.05);
  await B.watch(ctx);
  const done = recs(ctx)[0];
  assert.equal(done.status, 'closed');
  assert.ok(done.result > 0.04);
});

test('watch: the trade is sold when the hold period ends, then the score adds up', async () => {
  const { ctx, advance, lines } = makeCtx();
  await B.trade(ctx);
  await B.watch(ctx);
  advance(100 * 864e5);
  await B.watch(ctx);          // sells (cancelling the exits first)
  await B.watch(ctx);          // sees them gone
  const closed = recs(ctx).filter((x) => x.status === 'closed');
  assert.equal(closed.length, 3);
  closed.forEach((x) => assert.equal(x.exitReason, 'hold period over'));
  const rep = B.report(ctx);
  assert.equal(rep.closed, 3);
  assert.match(lines.join('\n'), /3 closed trades/);
  assert.match(lines.join('\n'), /Fewer than 30 trades/);
});

test('trade pass: sells a holding whose odds have turned', async () => {
  const { ctx, broker, advance } = makeCtx({ maxNewPerDay: 1, stopLossPct: 40, exitIfChanceBelowPct: 60 });
  await B.trade(ctx);
  await B.watch(ctx);
  const r = recs(ctx)[0];
  advance(864e5);
  broker.setPrice(r.symbol, r.entryPrice * 0.75);
  await B.trade(ctx);
  await B.watch(ctx);
  const done = recs(ctx).find((x) => x.symbol === r.symbol);
  assert.equal(done.status, 'closed');
  assert.match(done.exitReason, /odds turned/);
});

test('approval: yes to the whole portfolio, no, one at a time, or wait for "approve"', async () => {
  const all = makeCtx({ approval: 'ask' });
  all.ctx.ask = async () => 'y';
  assert.equal((await B.trade(all.ctx)).placed.length, 3);

  const none = makeCtx({ approval: 'ask' });
  none.ctx.ask = async () => '';
  assert.equal((await B.trade(none.ctx)).placed.length, 0);

  const one = makeCtx({ approval: 'ask' });
  const answers = ['o', 'yes', 'n', 'n'];
  const asked = [];
  one.ctx.ask = async (q) => { asked.push(q); return answers.shift(); };
  const res = await B.trade(one.ctx);
  assert.equal(res.placed.length, 1);
  assert.match(asked[0], /Place all 3 orders/);

  const two = makeCtx({ approval: 'ask' });
  const waiting = await B.trade(two.ctx);
  assert.equal(waiting.waiting, true);
  assert.equal(recs(two.ctx).length, 0);
  const sym = two.ctx.store.loadPending().picks[0].symbol;
  const a = await B.approve(two.ctx, [sym]);
  assert.deepEqual(a.placed.map((r) => r.symbol), [sym]);
  assert.equal(two.ctx.store.loadPending().picks.length, 2);
  two.advance(21 * 36e5);
  const late = await B.approve(two.ctx);
  assert.equal(late.expired, true);
  assert.equal(two.ctx.store.loadPending(), null);
});

test('kill switch: sells the bot\'s positions, leaves yours, and blocks trading until resumed', async () => {
  const { ctx, broker, advance } = makeCtx();
  await broker.submit({ symbol: 'LOSER', qty: '10', side: 'buy', type: 'limit', time_in_force: 'gtc', limit_price: '1000' });   // "yours"
  await B.trade(ctx);
  await B.watch(ctx);
  advance(864e5);
  await B.kill(ctx);
  assert.ok(ctx.store.stopped());
  await B.watch(ctx);
  assert.ok(recs(ctx).every((r) => r.status === 'closed' && r.exitReason === 'kill switch'));
  assert.deepEqual((await broker.positions()).map((p) => p.symbol), ['LOSER']);
  assert.equal((await B.trade(ctx)).stopped, true);
  ctx.store.clearStop();
  advance(864e5);
  const after = await B.trade(ctx);
  assert.ok(after.placed.length > 0);
});

test('kill switch: a sale that failed is retried while the bot is stopped', async () => {
  const { ctx, broker, advance } = makeCtx({ maxNewPerDay: 1 });
  await B.trade(ctx);
  await B.watch(ctx);
  advance(864e5);
  const real = broker.closePosition;
  broker.closePosition = async () => { const e = new Error('busy'); e.status = 403; throw e; };
  await B.kill(ctx);
  assert.equal(recs(ctx)[0].status, 'open');
  broker.closePosition = real;
  advance(15 * 60e3);
  await B.watch(ctx);
  await B.watch(ctx);
  assert.equal(recs(ctx)[0].status, 'closed');
  assert.equal(recs(ctx)[0].exitReason, 'kill switch');
});

test('kill --all: everything in the account is closed', async () => {
  const { ctx, broker } = makeCtx();
  await broker.submit({ symbol: 'LOSER', qty: '10', side: 'buy', type: 'limit', time_in_force: 'gtc', limit_price: '1000' });
  await B.trade(ctx);
  await B.kill(ctx, { all: true });
  assert.deepEqual(await broker.positions(), []);
  assert.deepEqual(await broker.openOrders(), []);
});

async function unfilledEntry(over) {
  const t = makeCtx(Object.assign({ maxNewPerDay: 1 }, over));
  const state = t.ctx.store.loadState();
  const price = lastPrices().B1;
  const lv = O.levels(price * 0.99, t.ctx.limits);             // limit below the market: won't fill
  await B.placeEntry(t.ctx, state, Object.assign({ symbol: 'B1', name: 'B one', sector: 1, sectorName: 'Industrials', qty: 2, price: price * 0.99, trailingPct: 0, chance: 0.7 }, lv), await t.broker.clock());
  await B.watch(t.ctx);
  assert.equal(recs(t.ctx)[0].status, 'pending');
  return Object.assign(t, { price });
}

test('entries: an unfilled buy is sent again once, at the latest price', async () => {
  const { ctx, advance } = await unfilledEntry();
  advance(31 * 60e3);
  await B.watch(ctx);
  const rs = recs(ctx);
  assert.equal(rs.length, 2);
  assert.equal(rs[0].status, 'cancelled');
  assert.equal(rs[1].retries, 1);
  assert.ok(rs[1].limitPrice > rs[0].limitPrice);
  assert.notEqual(rs[1].clientId, rs[0].clientId);
  await B.watch(ctx);
  assert.equal(recs(ctx)[1].status, 'open');
});

test('entries: a buy is dropped when the price has run away', async () => {
  const { ctx, broker, advance, price } = await unfilledEntry();
  broker.setPrice('B1', price * 1.1);
  advance(31 * 60e3);
  await B.watch(ctx);
  const rs = recs(ctx);
  assert.equal(rs.length, 1);
  assert.equal(rs[0].status, 'cancelled');
  assert.match(rs[0].note, /not filled within 30 minutes/);
});

test('trade pass: refuses old prices and a closed market', async () => {
  const { ctx, clock, advance } = makeCtx();
  clock.open = false;
  assert.equal((await B.trade(ctx)).closed, true);
  clock.open = true;
  advance(10 * 864e5);
  assert.equal((await B.trade(ctx)).stale, true);
});

test('loop: one daily pass near the close, checks in between, nothing while closed', async () => {
  const { ctx, clock, lines } = makeCtx();
  const seen = [];
  ctx.sleep = async (ms) => { seen.push(ms); clock.now += ms; };
  await B.loop(ctx, { maxTicks: 3, tickMs: 60e3 });
  assert.equal(recs(ctx).length, 3, 'bought once, not on every tick');
  assert.equal(ctx.store.loadState().lastTradeDay, '2026-12-14');
  assert.ok(lines.some((l) => /Daily check 2026-12-14/.test(l)));
  clock.open = false;
  await B.loop(ctx, { maxTicks: 2, tickMs: 60e3 });
  assert.ok(seen[seen.length - 1] >= 30 * 60e3 - 1, 'sleeps longer while the market is closed');
});

test('sim broker: like Alpaca, it won\'t sell shares an exit order is holding', async () => {
  const sim = createSim({ prices: { X: 10 } });
  await sim.submit(O.entryBody({ symbol: 'X', qty: 5, limitPrice: 10.05, stopPrice: 9, takeProfitPrice: 12, clientId: 'a' }));
  await assert.rejects(sim.closePosition('X'), /insufficient qty/);
  await assert.rejects(sim.submit(O.entryBody({ symbol: 'X', qty: 5, limitPrice: 10.05, clientId: 'a' })), /unique/);
  sim.setPrice('X', 12.5);
  assert.deepEqual(await sim.positions(), []);
  assert.equal((await sim.account()).equity, 100000 + 5 * 2.5);
});
