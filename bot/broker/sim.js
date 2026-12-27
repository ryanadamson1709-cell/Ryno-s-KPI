'use strict';
/*
 * A pretend broker with the same methods as the Alpaca adapter, for tests and for trying the
 * bot without an account (`--sim`). Orders fill at the current price as soon as it allows;
 * exits attached to an entry wait ("held") until it fills; one exit filling cancels the other.
 * Like Alpaca, it refuses to sell shares that an open exit order is already holding.
 */
const fs = require('fs');
const path = require('path');
const { BrokerError, normOrder } = require('./alpaca');
const { etDay } = require('../config');

const LIVE = new Set(['new', 'accepted', 'partially_filled']);

function createSim(opts) {
  const o = Object.assign({ cash: 100000, prices: {}, file: null, now: () => new Date() }, opts || {});
  let st = null;
  if (o.file && fs.existsSync(o.file)) {
    try { st = JSON.parse(fs.readFileSync(o.file, 'utf8')); } catch (e) { st = null; }
  }
  if (!st) st = { cash: o.cash, lastEquity: o.cash, positions: {}, orders: [], seq: 0, prices: {} };
  Object.assign(st.prices, o.prices);
  const save = () => {
    if (!o.file) return;
    fs.mkdirSync(path.dirname(o.file), { recursive: true });
    fs.writeFileSync(o.file, JSON.stringify(st));
  };
  const iso = () => o.now().toISOString();
  const nextId = () => 'sim-' + (++st.seq);
  const byId = (id) => st.orders.find((x) => x.id === id) || st.orders.flatMap((x) => x.legs || []).find((x) => x.id === id);
  const all = () => st.orders.flatMap((x) => [x].concat(x.legs || []));
  const parentOf = (x) => (x.parent_id ? byId(x.parent_id) : null);
  const equity = () => st.cash + Object.entries(st.positions).reduce((a, [s, p]) => a + p.qty * (st.prices[s] || p.cost / p.qty), 0);
  const heldBySells = (sym, except) => {
    // an OCO pair (or a bracket's two exits) hold the shares once
    const groups = new Set();
    let held = 0;
    for (const x of all()) {
      if (x === except || x.symbol !== sym || x.side !== 'sell' || !(LIVE.has(x.status) || x.status === 'held')) continue;
      const g = x.parent_id && parentOf(x) ? (parentOf(x).side === 'sell' ? parentOf(x).id : x.parent_id) : x.id;
      if (groups.has(g)) continue;
      groups.add(g);
      held += Number(x.qty);
    }
    return held;
  };

  function mkOrder(b, parent) {
    return {
      id: nextId(),
      client_order_id: b.client_order_id || null,
      symbol: b.symbol,
      side: b.side,
      type: b.type,
      status: parent ? 'held' : 'new',
      order_class: b.order_class || '',
      qty: String(b.qty),
      filled_qty: '0',
      filled_avg_price: null,
      limit_price: b.limit_price || null,
      stop_price: b.stop_price || null,
      submitted_at: iso(),
      filled_at: null,
      parent_id: parent ? parent.id : null,
      legs: [],
    };
  }

  function fill(x, price) {
    const qty = Number(x.qty);
    x.status = 'filled';
    x.filled_qty = String(qty);
    x.filled_avg_price = String(price);
    x.filled_at = iso();
    const pos = st.positions[x.symbol] || { qty: 0, cost: 0 };
    if (x.side === 'buy') {
      st.cash -= qty * price;
      pos.qty += qty;
      pos.cost += qty * price;
      (x.legs || []).forEach((l) => { if (l.status === 'held') l.status = 'new'; });
    } else {
      st.cash += qty * price;
      pos.cost -= pos.qty ? (pos.cost / pos.qty) * qty : 0;
      pos.qty -= qty;
      // one exit done: cancel the other side of the pair
      const p = parentOf(x);
      const group = p ? [p].concat(p.legs) : x.legs || [];
      group.forEach((g) => { if (g !== x && g.side === 'sell' && (LIVE.has(g.status) || g.status === 'held')) g.status = 'canceled'; });
    }
    if (pos.qty > 1e-9) st.positions[x.symbol] = pos;
    else delete st.positions[x.symbol];
  }

  function process() {
    for (let pass = 0; pass < 3; pass++) {
      for (const x of all()) {
        if (!LIVE.has(x.status)) continue;
        const p = st.prices[x.symbol];
        if (!(p > 0)) continue;
        const lim = Number(x.limit_price);
        const stop = Number(x.stop_price);
        if (x.side === 'buy' && (x.type === 'market' || (x.type === 'limit' && p <= lim))) fill(x, x.type === 'market' ? p : Math.min(p, lim));
        else if (x.side === 'sell' && x.type === 'market') fill(x, p);
        else if (x.side === 'sell' && x.type === 'limit' && p >= lim) fill(x, p);
        else if (x.side === 'sell' && x.type === 'stop' && p <= stop) fill(x, p);
      }
    }
  }

  function refuse(status, msg) { throw new BrokerError(status, `Alpaca said ${status}: ${msg}`); }

  const api = {
    name: 'sim',
    live: false,
    async account() {
      const eq = equity();
      return { number: 'SIM', status: 'ACTIVE', currency: 'USD', equity: eq, lastEquity: st.lastEquity, cash: st.cash, buyingPower: Math.max(0, st.cash), multiplier: 1, patternDayTrader: false, daytradeCount: 0, tradingBlocked: false };
    },
    async clock() {
      if (o.clock) return o.clock();
      const now = o.now();
      return { now: now.toISOString(), isOpen: true, nextOpen: new Date(+now + 864e5).toISOString(), nextClose: new Date(+now + 20 * 60e3).toISOString(), day: etDay(now) };
    },
    async positions() {
      return Object.entries(st.positions).map(([s, p]) => {
        const price = st.prices[s] || p.cost / p.qty;
        return { symbol: s, side: 'long', qty: p.qty, avgEntry: p.cost / p.qty, price, value: p.qty * price, unrealizedPl: p.qty * price - p.cost };
      });
    },
    async openOrders() {
      return st.orders.filter((x) => LIVE.has(x.status) || x.status === 'held' || (x.legs || []).some((l) => LIVE.has(l.status) || l.status === 'held')).map(normOrder);
    },
    async order(id) {
      const x = byId(id);
      if (!x) refuse(404, 'order not found');
      return normOrder(x);
    },
    async orderByClientId(cid) { const x = all().find((y) => y.client_order_id === cid); return x ? normOrder(x) : null; },
    async closedOrders(symbol, after) {
      const done = (x) => !(LIVE.has(x.status) || x.status === 'held');
      return st.orders.filter((x) => x.symbol === symbol && x.submitted_at >= after && (done(x) || (x.legs || []).some(done))).map(normOrder);
    },
    async submit(b) {
      const qty = Number(b.qty);
      if (!(qty > 0)) refuse(422, 'qty must be > 0');
      if (b.order_class && !Number.isInteger(qty)) refuse(422, 'fractional orders must be simple orders');
      if (b.client_order_id && all().some((x) => x.client_order_id === b.client_order_id)) refuse(422, 'client_order_id must be unique');
      const price = st.prices[b.symbol];
      if (b.side === 'buy') {
        const cost = qty * Number(b.limit_price || price || 0);
        if (cost > st.cash + 1e-6) refuse(403, 'insufficient buying power');
      } else {
        const have = (st.positions[b.symbol] || { qty: 0 }).qty;
        if (qty > have - heldBySells(b.symbol) + 1e-9) refuse(403, `insufficient qty available for order (requested: ${qty}, available: ${have - heldBySells(b.symbol)})`);
      }
      let parent;
      if (b.order_class === 'oco') {
        parent = mkOrder({ symbol: b.symbol, side: 'sell', type: 'limit', qty, limit_price: b.take_profit.limit_price, client_order_id: b.client_order_id, order_class: 'oco' });
        parent.legs.push(mkOrder({ symbol: b.symbol, side: 'sell', type: 'stop', qty, stop_price: b.stop_loss.stop_price }, parent));
        parent.legs.forEach((l) => { l.status = 'new'; });
      } else {
        parent = mkOrder(b);
        if (b.take_profit) parent.legs.push(mkOrder({ symbol: b.symbol, side: 'sell', type: 'limit', qty, limit_price: b.take_profit.limit_price }, parent));
        if (b.stop_loss) parent.legs.push(mkOrder({ symbol: b.symbol, side: 'sell', type: 'stop', qty, stop_price: b.stop_loss.stop_price }, parent));
      }
      st.orders.push(parent);
      process();
      save();
      return normOrder(parent);
    },
    async cancel(id) {
      const x = byId(id);
      if (!x) refuse(404, 'order not found');
      if (!(LIVE.has(x.status) || x.status === 'held')) refuse(422, 'order is not cancelable');
      x.status = 'canceled';
      (x.legs || []).forEach((l) => { if (LIVE.has(l.status) || l.status === 'held') l.status = 'canceled'; });
      save();
    },
    async replace(id, patch) {
      const x = byId(id);
      if (!x || !LIVE.has(x.status)) refuse(422, 'order is not replaceable');
      const y = Object.assign({}, x, { id: nextId(), submitted_at: iso(), legs: [] });
      if (patch.stop_price) y.stop_price = String(patch.stop_price);
      if (patch.limit_price) y.limit_price = String(patch.limit_price);
      x.status = 'replaced';
      const p = parentOf(x);
      if (p) p.legs.push(y); else st.orders.push(y);
      process();
      save();
      return normOrder(y);
    },
    async closePosition(symbol) {
      const pos = st.positions[symbol];
      if (!pos) refuse(404, 'position does not exist');
      if (heldBySells(symbol) > 0) refuse(403, `insufficient qty available for order (requested: ${pos.qty}, available: ${pos.qty - heldBySells(symbol)})`);
      const x = mkOrder({ symbol, side: 'sell', type: 'market', qty: pos.qty });
      st.orders.push(x);
      process();
      save();
      return normOrder(x);
    },
    async cancelAll() {
      for (const x of all()) if (LIVE.has(x.status) || x.status === 'held') x.status = 'canceled';
      save();
    },
    async closeAll() {
      await api.cancelAll();
      for (const s of Object.keys(st.positions)) await api.closePosition(s);
    },
    async asset(symbol) { return { symbol, tradable: true, fractionable: true, status: 'active' }; },
    async prices(symbols) {
      const out = {};
      symbols.forEach((s) => { if (st.prices[s] > 0) out[s] = st.prices[s]; });
      return out;
    },
    // for tests and dry runs
    setPrice(symbol, p) { st.prices[symbol] = p; process(); save(); },
    setPrices(map) { Object.assign(st.prices, map); process(); save(); },
    newDay() { st.lastEquity = equity(); save(); },
    raw() { return st; },
  };
  return api;
}

module.exports = { createSim };
