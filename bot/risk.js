'use strict';
/*
 * The risk gate. Sizes each proposed trade and refuses anything outside your limits,
 * whatever the odds say. Pure: account, positions and prices are passed in.
 */
const O = require('./orders');

const money = (x) => '$' + Math.round(x).toLocaleString('en-US');

/*
 * picks:     [{ symbol, sector, sectorName, amount?, ... }] best first; `amount` is the money the
 *            portfolio builder gave it (without one, the per-holding cap)
 * account:   { equity, lastEquity, cash, buyingPower }
 * positions: [{ symbol, value }] everything in the account
 * records:   the bot's own trades (status 'pending' or 'open' count)
 * prices:    { SYMBOL: latest price }
 * state:     { peakEquity }
 * Returns { orders, dropped, blocked, halt }.
 */
function gate({ picks, account, positions, records, limits, prices, state }) {
  const out = { orders: [], dropped: [], blocked: null, halt: null };
  const eq = account.equity;
  const L = limits.leverage;
  if (!(eq > 0)) { out.blocked = 'the account has no equity'; return out; }

  const peak = Math.max(eq, (state && state.peakEquity) || 0);
  if (eq <= peak * (1 - limits.haltIfDownPct / 100)) {
    out.halt = `equity ${money(eq)} is ${((1 - eq / peak) * 100).toFixed(1)}% below its peak of ${money(peak)}, past your ${limits.haltIfDownPct}% limit`;
    out.blocked = out.halt;
    return out;
  }
  const day = account.lastEquity > 0 ? eq / account.lastEquity - 1 : 0;
  if (day <= -limits.maxDailyLossPct / 100) {
    out.blocked = `the account is down ${(-day * 100).toFixed(1)}% today, past your ${limits.maxDailyLossPct}% daily loss limit`;
    return out;
  }

  const mine = (records || []).filter((r) => (r.status === 'pending' || r.status === 'open') && !r.closing);
  let count = mine.length;
  const sectorCount = {};
  mine.forEach((r) => { sectorCount[r.sector] = (sectorCount[r.sector] || 0) + 1; });
  const pendingCost = mine.filter((r) => r.status === 'pending').reduce((a, r) => a + r.qty * r.limitPrice, 0);
  let invested = (positions || []).reduce((a, p) => a + Math.abs(p.value), 0) + pendingCost;
  const cap = eq * (limits.investPct / 100) * L;
  // without leverage, only cash is spent: a margin account's extra buying power is borrowing
  const cash = account.cash !== undefined && account.cash !== null ? account.cash : account.buyingPower;
  const spendable = L > 1 ? account.buyingPower || 0 : Math.min(cash || 0, account.buyingPower || 0);
  let power = Math.max(0, spendable - pendingCost) * 0.99;
  const perHolding = eq * (limits.maxPerHoldingPct / 100) * L;

  for (const p of picks) {
    const drop = (why) => out.dropped.push({ symbol: p.symbol, why });
    if (count >= limits.portfolioSize) { drop(`the portfolio already has ${count} holdings, your limit`); continue; }
    if ((sectorCount[p.sector] || 0) >= limits.maxPerSector) { drop(`already ${limits.maxPerSector} in ${p.sectorName}`); continue; }
    const price = prices[p.symbol];
    if (!(price > 0)) { drop('no live price'); continue; }
    if (price < limits.minPrice) { drop(`price under $${limits.minPrice}`); continue; }
    const lv = O.levels(price, limits);
    const want = p.amount !== undefined ? p.amount : perHolding;
    const room = Math.min(want, perHolding, cap - invested, power);
    const qty = Math.floor(room / lv.limitPrice);
    if (qty < 1) {
      if (perHolding < lv.limitPrice) drop(`one share (${money(lv.limitPrice)}) is more than your per-holding limit of ${money(perHolding)}`);
      else if (want < lv.limitPrice) drop(`one share (${money(lv.limitPrice)}) is more than its share of the money (${money(want)})`);
      else if (cap - invested < lv.limitPrice) drop(`the account is already ${money(invested)} invested, your limit is ${money(cap)}`);
      else drop(`not enough cash (${money(power)})`);
      continue;
    }
    const cost = qty * lv.limitPrice;
    out.orders.push(Object.assign({
      symbol: p.symbol,
      name: p.name,
      sector: p.sector,
      sectorName: p.sectorName,
      qty,
      price,
      cost,
      trailingPct: limits.trailingPct,
      chance: p.plan ? p.plan.pProfit : p.pProfit,
      holdChance: p.pProfit,
      beat: p.pBeat,
      median: p.plan ? p.plan.median : p.median,
    }, lv));
    count++;
    sectorCount[p.sector] = (sectorCount[p.sector] || 0) + 1;
    invested += cost;
    power -= cost;
  }
  return out;
}

module.exports = { gate, money };
