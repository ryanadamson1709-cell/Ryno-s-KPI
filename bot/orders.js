'use strict';
/*
 * Alpaca order bodies. Entries are limit orders a little above the price, with the stop loss
 * and take profit attached (a bracket), good until cancelled, so the exits wait at the broker
 * even when the bot is off. Whole shares only: Alpaca won't attach exits to fractions.
 */

/* Alpaca's price ticks: cents at $1 and up, 1/100 cent below. */
function px(v, mode) {
  const dp = v >= 1 ? 2 : 4;
  const f = 10 ** dp;
  const x = v * f;
  const r = mode === 'up' ? Math.ceil(x - 1e-7) : mode === 'down' ? Math.floor(x + 1e-7) : Math.round(x);
  return (r / f).toFixed(dp);
}

/* Entry limit, stop and target for a buy at `price`. */
function levels(price, limits) {
  return {
    limitPrice: Number(px(price * (1 + limits.entrySlippagePct / 100), 'up')),
    stopPrice: limits.stopLossPct > 0 ? Number(px(price * (1 - limits.stopLossPct / 100), 'down')) : null,
    takeProfitPrice: limits.takeProfitPct > 0 ? Number(px(price * (1 + limits.takeProfitPct / 100), 'up')) : null,
  };
}

function clientId(symbol, day) {
  const rnd = Math.random().toString(36).slice(2, 8);
  return `so-${String(day).replace(/-/g, '')}-${symbol.replace(/[^A-Z0-9]/gi, '')}-${rnd}`;
}

/* Buy with exits attached: bracket (both), one-triggers-other (one), or a plain limit (none). */
function entryBody(o) {
  const body = {
    symbol: o.symbol,
    qty: String(o.qty),
    side: 'buy',
    type: 'limit',
    time_in_force: 'gtc',
    limit_price: px(o.limitPrice, 'up'),
    client_order_id: o.clientId,
  };
  const tp = o.takeProfitPrice ? { limit_price: px(o.takeProfitPrice, 'up') } : null;
  const sl = o.stopPrice ? { stop_price: px(o.stopPrice, 'down') } : null;
  if (tp && sl) Object.assign(body, { order_class: 'bracket', take_profit: tp, stop_loss: sl });
  else if (tp) Object.assign(body, { order_class: 'oto', take_profit: tp });
  else if (sl) Object.assign(body, { order_class: 'oto', stop_loss: sl });
  return body;
}

/* Exits for shares already held: one-cancels-other (both), or a single stop or limit. */
function protectBody(o) {
  const base = { symbol: o.symbol, qty: String(o.qty), side: 'sell', time_in_force: 'gtc', client_order_id: o.clientId };
  if (o.takeProfitPrice && o.stopPrice) {
    return Object.assign(base, { type: 'limit', order_class: 'oco', take_profit: { limit_price: px(o.takeProfitPrice, 'up') }, stop_loss: { stop_price: px(o.stopPrice, 'down') } });
  }
  if (o.stopPrice) return Object.assign(base, { type: 'stop', stop_price: px(o.stopPrice, 'down') });
  if (o.takeProfitPrice) return Object.assign(base, { type: 'limit', limit_price: px(o.takeProfitPrice, 'up') });
  return null;
}

// Alpaca order states that are still working (or about to); anything else has ended.
const OPEN = new Set(['new', 'accepted', 'pending_new', 'partially_filled', 'pending_replace', 'accepted_for_bidding', 'held', 'calculated', 'pending_cancel', 'stopped', 'suspended']);
const LIVE = new Set(['new', 'accepted', 'pending_new', 'partially_filled', 'pending_replace', 'accepted_for_bidding', 'calculated']);

/* Orders and their legs as one list. */
function flatten(orders) {
  const out = [];
  const walk = (o) => { out.push(o); (o.legs || []).forEach(walk); };
  (orders || []).forEach(walk);
  return out;
}

module.exports = { px, levels, clientId, entryBody, protectBody, flatten, OPEN, LIVE };
