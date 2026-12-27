'use strict';
/*
 * The bot's passes. Each takes a context:
 *   { broker, store, limits, getUniverse(), say(text), ask(question) -> Promise<boolean> | null, sleep(ms) }
 * and leaves everything it learnt in the store, so any pass can be run on its own.
 *
 *   trade    once a day near the close: re-check what's held, pick new trades, check limits, ask, buy
 *   watch    every few minutes while the market is open: fills, exits, protection, trailing stops
 *   approve  place trades that were waiting for you
 *   kill     the kill switch: stop the bot, cancel its orders, close its positions
 */
const O = require('./orders');
const R = require('./risk');
const S = require('./strategy');
const P = require('./portfolio');
const { etDay } = require('./config');

const pct = (x) => (x * 100).toFixed(0) + '%';
const usd = (x) => (x === null || x === undefined ? '-' : '$' + Number(x).toFixed(2));
const money = R.money;
const ACTIVE = (r) => r.status === 'pending' || r.status === 'open';
const holdCalendarDays = (H) => Math.ceil((H * 365) / 252);
const tradingDaysLeft = (rec, now) => Math.max(1, Math.round(((Date.parse(rec.exitBy) - now) / 864e5) * 252 / 365));
const holdText = (L) => ({ '1m': '1 month', '3m': '3 months', '6m': '6 months', '1y': '1 year' }[L.hold] || `${L.holdDays} trading days`);
const ignorable = (e) => e && (e.status === 404 || e.status === 422);

function event(ctx, kind, data, text) {
  ctx.store.log(kind, data);
  if (text) ctx.say(text);
}

async function snapshot(ctx) {
  const b = ctx.broker;
  const [clock, account, positions, orders] = await Promise.all([b.clock(), b.account(), b.positions(), b.openOrders()]);
  return { clock, account, positions, orders, flat: O.flatten(orders) };
}

/* ---------------- keeping the bot's records in step with the broker ---------------- */

function openRecord(rec, o, now) {
  rec.status = 'open';
  rec.entryPrice = o.filledAvgPrice;
  rec.qty = o.filledQty;
  rec.openedAt = o.filledAt || now;
  rec.exitBy = new Date(Date.parse(rec.openedAt) + holdCalendarDays(rec.holdDays) * 864e5).toISOString();
  rec.highWater = rec.entryPrice;
}

async function sync(ctx, state, snap) {
  const b = ctx.broker;
  const now = snap.clock.now;
  const posBy = new Map(snap.positions.map((p) => [p.symbol, p]));
  for (const rec of state.records) {
    if (rec.status === 'pending') {
      let o;
      try { o = await b.order(rec.orderId); } catch (e) {
        if (e.status !== 404) throw e;
        rec.status = 'cancelled';
        rec.note = 'the broker has no record of the order';
        rec.closedAt = now;
        continue;
      }
      if (o.status === 'filled' || (o.filledQty > 0 && !O.OPEN.has(o.status))) {
        openRecord(rec, o, now);
        event(ctx, 'filled', { symbol: rec.symbol, qty: rec.qty, price: rec.entryPrice },
          `Bought ${rec.qty} ${rec.symbol} at ${usd(rec.entryPrice)}. Exits are at the broker: stop ${usd(rec.stopPrice)}, target ${usd(rec.takeProfitPrice)}.`);
      } else if (!O.OPEN.has(o.status)) {
        rec.status = 'cancelled';
        rec.note = rec.timedOut ? `not filled within ${ctx.limits.entryTimeoutMinutes} minutes` : `entry ${o.status}`;
        rec.closedAt = now;
        event(ctx, 'entry-ended', { symbol: rec.symbol, status: o.status }, `${rec.symbol}: the buy order ended (${rec.note}).`);
      }
    } else if (rec.status === 'open') {
      const p = posBy.get(rec.symbol);
      if (p) { rec.qty = p.qty; rec.price = p.price; continue; }
      // gone: an exit filled at the broker, the bot closed it, or you closed it yourself
      const after = new Date(Date.parse(rec.submittedAt) - 60e3).toISOString();
      const sells = O.flatten(await b.closedOrders(rec.symbol, after))
        .filter((x) => x.side === 'sell' && x.status === 'filled' && x.filledAvgPrice > 0)
        .sort((x, y) => String(y.filledAt).localeCompare(String(x.filledAt)));
      const exit = sells[0];
      rec.status = 'closed';
      rec.closedAt = (exit && exit.filledAt) || now;
      rec.exitPrice = exit ? exit.filledAvgPrice : rec.price || null;
      rec.exitReason = rec.closing ? rec.closing.reason
        : !exit ? 'closed outside the bot'
          : /stop/.test(exit.type) ? 'stop loss'
            : exit.type === 'limit' ? 'take profit' : 'closed';
      rec.result = rec.exitPrice && rec.entryPrice ? rec.exitPrice / rec.entryPrice - 1 : null;
      delete rec.closing;
      event(ctx, 'closed', { symbol: rec.symbol, exitPrice: rec.exitPrice, reason: rec.exitReason, result: rec.result },
        `Closed ${rec.symbol} at ${usd(rec.exitPrice)} (${rec.exitReason})${rec.result !== null ? `: ${rec.result >= 0 ? '+' : ''}${(rec.result * 100).toFixed(1)}%` : ''}.`);
    }
  }
}

/* ---------------- acting on open trades ---------------- */

async function closeRecord(ctx, rec, reason, snap) {
  const b = ctx.broker;
  for (const x of snap.flat.filter((y) => y.symbol === rec.symbol && y.side === 'sell' && O.OPEN.has(y.status))) {
    try { await b.cancel(x.id); } catch (e) { if (!ignorable(e)) throw e; }
  }
  rec.closing = { reason, at: snap.clock.now };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await b.closePosition(rec.symbol);
      event(ctx, 'closing', { symbol: rec.symbol, reason }, `Selling ${rec.symbol}: ${reason}.`);
      return true;
    } catch (e) {
      if (e.status === 404) return true;                        // already gone
      if (e.status !== 403 && e.status !== 422) throw e;
      await ctx.sleep(1500);                                     // the exit orders are still being cancelled
    }
  }
  event(ctx, 'close-failed', { symbol: rec.symbol, reason }, `Couldn't sell ${rec.symbol} yet; the bot will try again on its next check.`);
  return false;
}

async function placeEntry(ctx, state, o, clock, extra) {
  const b = ctx.broker;
  const cid = O.clientId(o.symbol, clock.day);
  const body = O.entryBody(Object.assign({}, o, { clientId: cid }));
  let res = null;
  try { res = await b.submit(body); } catch (e) {
    if (e.status === 0) res = await b.orderByClientId(cid).catch(() => null);   // did it arrive?
    if (!res) {
      event(ctx, 'order-failed', { symbol: o.symbol, error: e.message }, `✗ ${o.symbol}: ${e.message}`);
      return null;
    }
  }
  const rec = Object.assign({
    id: cid,
    symbol: o.symbol,
    name: o.name,
    sector: o.sector,
    sectorName: o.sectorName,
    status: 'pending',
    orderId: res.id,
    clientId: cid,
    submittedAt: clock.now,
    seenOpenAt: clock.isOpen ? clock.now : null,
    retries: 0,
    qty: o.qty,
    refPrice: o.price,
    limitPrice: o.limitPrice,
    stopPrice: o.stopPrice,
    takeProfitPrice: o.takeProfitPrice,
    trailingPct: o.trailingPct,
    chance: o.chance,
    holdChance: o.holdChance,
    beat: o.beat,
    median: o.median,
    holdDays: ctx.limits.holdDays,
  }, extra || {});
  state.records.push(rec);
  ctx.store.saveState(state);                                     // never lose an order to a crash
  event(ctx, 'order', { symbol: o.symbol, qty: o.qty, body },
    `Sent: buy ${o.qty} ${o.symbol} at up to ${usd(o.limitPrice)}, stop ${usd(o.stopPrice)}, target ${usd(o.takeProfitPrice)}.`);
  return rec;
}

async function manage(ctx, state, snap) {
  const b = ctx.broker;
  const L = ctx.limits;
  const { clock } = snap;
  const now = Date.parse(clock.now);
  const today = clock.day;

  // 1. buy orders that haven't filled: wait, retry once at today's price, then give up
  for (const rec of state.records.filter((r) => r.status === 'pending')) {
    if (!rec.seenOpenAt) { rec.seenOpenAt = clock.now; continue; }
    if (now - Date.parse(rec.seenOpenAt) < L.entryTimeoutMinutes * 60e3) continue;
    try { await b.cancel(rec.orderId); } catch (e) { if (!ignorable(e)) throw e; }
    const o = await b.order(rec.orderId);
    if (o.filledQty > 0 || O.OPEN.has(o.status)) { rec.timedOut = true; continue; }   // part-filled, or cancel still going through
    if (rec.retries < 1) {
      const price = (await b.prices([rec.symbol]))[rec.symbol];
      if (price > 0 && Math.abs(price / rec.refPrice - 1) <= L.maxPriceMovePct / 100) {
        rec.status = 'cancelled';
        rec.note = 'replaced by a fresh order';
        rec.closedAt = clock.now;
        const keep = ['symbol', 'name', 'sector', 'sectorName', 'qty', 'trailingPct', 'chance', 'holdChance', 'beat', 'median'];
        const again = Object.fromEntries(keep.map((k) => [k, rec[k]]));
        await placeEntry(ctx, state, Object.assign(again, O.levels(price, L), { price }), clock, { retries: rec.retries + 1 });
        continue;
      }
    }
    rec.status = 'cancelled';
    rec.note = `not filled within ${L.entryTimeoutMinutes} minutes`;
    rec.closedAt = clock.now;
    event(ctx, 'entry-cancelled', { symbol: rec.symbol }, `${rec.symbol}: buy order cancelled (${rec.note}).`);
  }

  // 2. open trades: hold period, trailing stop, and exits that must be at the broker
  const posBy = new Map(snap.positions.map((p) => [p.symbol, p]));
  for (const rec of state.records.filter((r) => r.status === 'open')) {
    const p = posBy.get(rec.symbol);
    if (!p) continue;
    const price = p.price;
    rec.highWater = Math.max(rec.highWater || rec.entryPrice, price);
    const openedToday = etDay(rec.openedAt) === today;          // closing today would be a day trade
    if (rec.closing) { await closeRecord(ctx, rec, rec.closing.reason, snap); continue; }
    if (!openedToday && now >= Date.parse(rec.exitBy)) { await closeRecord(ctx, rec, 'hold period over', snap); continue; }
    const sells = snap.flat.filter((x) => x.symbol === rec.symbol && x.side === 'sell');
    if (rec.trailingPct > 0) {
      const trail = Number(O.px(rec.highWater * (1 - rec.trailingPct / 100), 'down'));
      if (price <= trail && !openedToday) { await closeRecord(ctx, rec, 'trailing stop', snap); continue; }
      if (!rec.stopPrice || trail > rec.stopPrice * 1.002) {
        const leg = sells.find((x) => /stop/.test(x.type) && O.LIVE.has(x.status));
        if (leg) {
          try {
            await b.replace(leg.id, { stop_price: O.px(trail, 'down') });
            event(ctx, 'stop-raised', { symbol: rec.symbol, from: rec.stopPrice, to: trail }, `${rec.symbol}: stop raised to ${usd(trail)}.`);
            rec.stopPrice = trail;
          } catch (e) {
            event(ctx, 'stop-raise-failed', { symbol: rec.symbol, error: e.message });
          }
        }
      }
    }
    const live = sells.filter((x) => O.LIVE.has(x.status));
    if (!live.length && (rec.stopPrice || rec.takeProfitPrice)) {
      if (rec.stopPrice && price <= rec.stopPrice && !openedToday) { await closeRecord(ctx, rec, 'below its stop loss', snap); continue; }
      if (rec.takeProfitPrice && price >= rec.takeProfitPrice && !openedToday) { await closeRecord(ctx, rec, 'reached its take profit', snap); continue; }
      if ((rec.stopPrice && price <= rec.stopPrice) || (rec.takeProfitPrice && price >= rec.takeProfitPrice)) continue;
      for (const x of sells.filter((y) => y.status === 'held')) { try { await b.cancel(x.id); } catch (e) { if (!ignorable(e)) throw e; } }
      try {
        await b.submit(O.protectBody({ symbol: rec.symbol, qty: p.qty, stopPrice: rec.stopPrice, takeProfitPrice: rec.takeProfitPrice, clientId: O.clientId(rec.symbol, today) }));
        event(ctx, 'protected', { symbol: rec.symbol }, `${rec.symbol} had no exit orders at the broker; placed its stop ${usd(rec.stopPrice)} and target ${usd(rec.takeProfitPrice)} again.`);
      } catch (e) {
        event(ctx, 'protect-failed', { symbol: rec.symbol, error: e.message }, `⚠ ${rec.symbol} has no exit orders at the broker and placing them failed: ${e.message}`);
      }
    }
  }
}

/* ---------------- passes ---------------- */

async function watch(ctx) {
  const state = ctx.store.loadState();
  const snap = await snapshot(ctx);
  await sync(ctx, state, snap);
  const stopped = ctx.store.stopped();
  if (snap.clock.isOpen) {
    if (!stopped) await manage(ctx, state, snap);
    // even with the kill switch on, finish selling what it started to sell
    else for (const rec of state.records.filter((r) => r.status === 'open' && r.closing)) await closeRecord(ctx, rec, rec.closing.reason, snap);
  }
  state.lastWatchAt = snap.clock.now;
  state.peakEquity = Math.max(state.peakEquity || 0, snap.account.equity);
  ctx.store.saveState(state);
  return { state, snap, stopped };
}

/* The bot's holdings and waiting buys, with what each is worth now. */
function botHoldings(state, snap) {
  const posBy = new Map(snap.positions.map((p) => [p.symbol, p]));
  return state.records.filter((r) => ACTIVE(r) && !r.closing).map((r) => {
    const p = posBy.get(r.symbol);
    const pending = r.status === 'pending';
    const value = pending ? r.qty * r.limitPrice : p ? Math.abs(p.value) : r.qty * (r.price || r.entryPrice || 0);
    return { symbol: r.symbol, sector: r.sector, pending, value };
  });
}

/* Today's portfolio: the candidates, live prices for the best of them, then the build. */
async function planPortfolio(limits, uni, held, account, positions, getPrices) {
  const c = S.candidates(uni, limits, held);
  const look = c.eligible.slice(0, Math.max(40, limits.portfolioSize * 6));
  const prices = look.length ? await getPrices(look.map((r) => r.symbol)) : {};
  const plan = P.build({ uni, limits, cands: look, held, account, positions, prices });
  return { c, plan, prices };
}

function describePortfolio(say, L, c, plan, held) {
  say(`Looked at ${c.analysed} S&P 500 shares: ${c.qualifying} have at least a ${L.minChancePct}% chance of profit over ${holdText(L)} and pass your filters.`);
  say(`Portfolio target ${money(plan.target)} (${L.investPct}% of the account${plan.others > 0 ? `, less ${money(plan.others)} of shares that aren't the bot's` : ''}): ${L.portfolioSize} holdings of about ${money(plan.perHolding)}, ${L.weighting === 'volatility' ? 'more in steadier shares' : 'equal amounts'}.`);
  say(`The bot holds ${held.length} (${money(plan.invested)}). Cash free to invest now: ${money(plan.budget)}.`);
  if (!plan.slots) say(`The portfolio is full: ${held.length} of ${L.portfolioSize} holdings. New buys come when a holding is sold.`);
  else if (plan.budget < 1) say('No cash free to invest today.');
  for (const p of plan.picks) {
    say(`  ✓ ${p.symbol.padEnd(6)} ${p.sectorName.padEnd(23)} ${String(p.qty).padStart(5)} × ${usd(p.limitPrice).padStart(9)} = ${money(p.cost).padStart(8)}  ${pct(p.plan.pProfit)} chance with your exits, beats the S&P 500 in ${pct(p.pBeat)}`);
  }
  for (const s of plan.skipped.slice(0, 6)) say(`  · ${s.symbol.padEnd(6)} skipped: ${s.why}`);
  if (plan.picks.length) say(`Cash left over after these buys: ${money(plan.leftover)}.`);
  const pf = plan.portfolio;
  if (pf) {
    say(`The whole portfolio (${pf.holdings} holdings in ${pf.sectors} sector${pf.sectors === 1 ? '' : 's'}, ${money(pf.value)}), held for ${holdText(L)} before stops and targets: ${pct(pf.pProfit)} chance of profit, beats the S&P 500 in ${pct(pf.pBeat)} of paths; middle outcome ${(pf.median * 100).toFixed(1)}%, 1-in-20 worst ${(pf.p5 * 100).toFixed(1)}%.`);
  }
}

/* Sizes, checks and (with your approval) places today's picks. */
async function gateAndPlace(ctx, state, snap, uni, picks, opts, knownPrices) {
  const L = ctx.limits;
  const b = ctx.broker;
  const prices = knownPrices || await b.prices(picks.map((p) => p.symbol));
  const g = R.gate({ picks, account: snap.account, positions: snap.positions, records: state.records, limits: L, prices, state });
  if (g.halt) {
    ctx.store.setStop(g.halt);
    event(ctx, 'halt', { reason: g.halt }, `⚠ Kill switch turned on: ${g.halt}.`);
  }
  if (g.blocked) { event(ctx, 'blocked', { reason: g.blocked }, `No new trades: ${g.blocked}.`); return { gate: g, placed: [] }; }
  if (L.leverage > 1 && g.orders.length) {
    const held = snap.positions.map((p) => {
      const rec = state.records.find((r) => r.status === 'open' && r.symbol === p.symbol) || {};
      return { symbol: p.symbol, value: p.value, price: p.price, stopPrice: rec.stopPrice, takeProfitPrice: rec.takeProfitPrice };
    });
    for (;;) {
      const all = held.concat(g.orders.map((o) => ({ symbol: o.symbol, value: o.cost, price: o.price, stopPrice: o.stopPrice, takeProfitPrice: o.takeProfitPrice })));
      const call = S.accountCallChance(uni, all, snap.account.equity, L);
      if (call <= L.maxMarginCallPct / 100 || !g.orders.length) break;
      const o = g.orders.pop();
      g.dropped.push({ symbol: o.symbol, why: `would lift the account's margin-call chance to ${pct(call)}` });
    }
  }
  for (const d of g.dropped) ctx.say(`  ✗ ${d.symbol.padEnd(6)} ${d.why}`);
  event(ctx, 'proposed', { orders: g.orders.map((o) => ({ symbol: o.symbol, qty: o.qty, limit: o.limitPrice, stop: o.stopPrice, target: o.takeProfitPrice, chance: o.chance })), dropped: g.dropped });
  if (!g.orders.length) { ctx.say('Nothing to buy today.'); return { gate: g, placed: [] }; }

  let approved = g.orders;
  const line = (o) => `Buy ${o.qty} ${o.symbol} at up to ${usd(o.limitPrice)} (${money(o.cost)}), stop ${usd(o.stopPrice)}, target ${usd(o.takeProfitPrice)}, ${pct(o.chance)} chance`;
  const total = g.orders.reduce((a, o) => a + o.cost, 0);
  if (!(L.approval === 'auto' || opts.approved)) {
    const n = g.orders.length;
    if (!ctx.ask) {
      ctx.store.savePending({ createdAt: snap.clock.now, day: snap.clock.day, picks: picks.filter((p) => g.orders.some((o) => o.symbol === p.symbol)) });
      ctx.say(`${n} order${n > 1 ? 's' : ''} (${money(total)}) waiting for your approval:`);
      g.orders.forEach((o) => ctx.say('  ' + line(o)));
      ctx.say('Approve with:  npm run bot -- approve      (or approve some: npm run bot -- approve AAPL MSFT)');
      return { gate: g, placed: [], waiting: true };
    }
    g.orders.forEach((o) => ctx.say('  ' + line(o)));
    const yes = (a) => /^y(es)?$/i.test(String(a || '').trim());
    const answer = String(await ctx.ask(`Place ${n === 1 ? 'this order' : `all ${n} orders`} (${money(total)})? [y = yes, n = no, o = one at a time] `) || '').trim().toLowerCase();
    if (yes(answer)) approved = g.orders;
    else if (answer === 'o') {
      approved = [];
      for (const o of g.orders) {
        if (yes(await ctx.ask(line(o) + '? [y/N] '))) approved.push(o);
        else event(ctx, 'declined', { symbol: o.symbol });
      }
    } else {
      approved = [];
      event(ctx, 'declined', { symbols: g.orders.map((o) => o.symbol) }, 'Nothing placed.');
    }
  }
  const placed = [];
  for (const o of approved) {
    if (ctx.store.stopped()) break;
    const rec = await placeEntry(ctx, state, o, snap.clock);
    if (rec) placed.push(rec);
  }
  return { gate: g, placed };
}

async function trade(ctx, opts) {
  const o = opts || {};
  const L = ctx.limits;
  const stopped = ctx.store.stopped();
  if (stopped) { ctx.say(`The kill switch is on (${stopped}). No new trades. Turn it off with: npm run bot -- resume`); return { stopped: true }; }
  const state = ctx.store.loadState();
  let snap = await snapshot(ctx);
  if (!snap.clock.isOpen && !o.anyway) {
    ctx.say(`The US market is closed. It opens ${new Date(snap.clock.nextOpen).toLocaleString()}.`);
    return { closed: true };
  }
  if (snap.account.tradingBlocked) { ctx.say('Alpaca has blocked trading on this account. Check your Alpaca dashboard.'); return { blocked: true }; }
  const uni = await ctx.getUniverse();
  const age = (Date.parse(snap.clock.day) - Date.parse(uni.lastDay)) / 864e5;
  if (age > 5) {
    event(ctx, 'stale-data', { lastDay: uni.lastDay }, `The S&P 500 prices end on ${uni.lastDay}, ${Math.round(age)} days ago. Refresh them (npm run fetch:scan) before trading.`);
    return { stale: true };
  }

  await sync(ctx, state, snap);
  if (snap.clock.isOpen) await manage(ctx, state, snap);

  // fresh odds for what's held: sell if they have turned against it
  const posBy = new Map(snap.positions.map((p) => [p.symbol, p]));
  const now = Date.parse(snap.clock.now);
  for (const rec of state.records.filter((r) => r.status === 'open' && !r.closing)) {
    const p = posBy.get(rec.symbol);
    if (!p || etDay(rec.openedAt) === snap.clock.day) continue;
    const r = S.recheck(uni, rec, p.price, L, tradingDaysLeft(rec, now));
    if (!r) continue;
    rec.lastChance = r.pProfit;
    rec.lastCheckedAt = snap.clock.now;
    event(ctx, 'recheck', { symbol: rec.symbol, chance: r.pProfit, daysLeft: r.daysLeft });
    if (r.pProfit < L.exitIfChanceBelowPct / 100 && snap.clock.isOpen) {
      await closeRecord(ctx, rec, `odds turned: ${pct(r.pProfit)} chance it ends in profit`, snap);
    }
  }

  snap = await snapshot(ctx);
  await sync(ctx, state, snap);
  state.peakEquity = Math.max(state.peakEquity || 0, snap.account.equity);

  const held = botHoldings(state, snap);
  const { c, plan, prices } = await planPortfolio(L, uni, held, snap.account, snap.positions, (syms) => ctx.broker.prices(syms));
  event(ctx, 'portfolio', {
    analysed: c.analysed, qualifying: c.qualifying, target: plan.target, invested: plan.invested, budget: plan.budget,
    picks: plan.picks.map((p) => ({ symbol: p.symbol, qty: p.qty, cost: p.cost, chance: p.pProfit, withExits: p.plan.pProfit, beat: p.pBeat })),
    skipped: plan.skipped.slice(0, 20), portfolio: plan.portfolio,
  });
  describePortfolio(ctx.say, L, c, plan, held);
  let res = { gate: null, placed: [] };
  if (plan.picks.length) res = await gateAndPlace(ctx, state, snap, uni, plan.picks, o, prices);
  state.lastTradeDay = snap.clock.day;
  ctx.store.saveState(state);
  return Object.assign({ candidates: c, plan, state }, res);
}

async function approve(ctx, symbols) {
  const pending = ctx.store.loadPending();
  if (!pending) { ctx.say('Nothing is waiting for approval.'); return { placed: [] }; }
  const stopped = ctx.store.stopped();
  if (stopped) { ctx.say(`The kill switch is on (${stopped}); nothing was placed.`); return { placed: [] }; }
  const state = ctx.store.loadState();
  const snap = await snapshot(ctx);
  if (Date.parse(snap.clock.now) - Date.parse(pending.createdAt) > 20 * 36e5) {
    ctx.store.clearPending();
    ctx.say(`Those trades were proposed on ${pending.day} and have expired. The bot will propose fresh ones at its next daily check.`);
    return { placed: [], expired: true };
  }
  await sync(ctx, state, snap);
  const want = symbols && symbols.length ? new Set(symbols.map((s) => s.toUpperCase())) : null;
  const picks = pending.picks.filter((p) => !want || want.has(p.symbol));
  if (!picks.length) { ctx.say('None of those symbols are waiting for approval.'); return { placed: [] }; }
  const uni = await ctx.getUniverse();
  const res = await gateAndPlace(ctx, state, snap, uni, picks, { approved: true });
  const left = pending.picks.filter((p) => !picks.includes(p));
  if (left.length) ctx.store.savePending(Object.assign({}, pending, { picks: left })); else ctx.store.clearPending();
  ctx.store.saveState(state);
  if (!snap.clock.isOpen && res.placed.length) ctx.say('The market is closed: the orders wait at Alpaca for the next open.');
  return res;
}

async function kill(ctx, opts) {
  const o = opts || {};
  const b = ctx.broker;
  ctx.store.setStop(o.all ? 'kill switch (everything)' : 'kill switch');
  ctx.store.clearPending();
  const state = ctx.store.loadState();
  if (o.all) {
    await b.cancelAll();
    await b.closeAll();
    state.records.filter(ACTIVE).forEach((r) => { if (r.status === 'open') r.closing = { reason: 'kill switch', at: new Date().toISOString() }; });
    event(ctx, 'kill', { all: true }, 'Kill switch: cancelled every open order and asked Alpaca to close every position in the account.');
  } else {
    const snap = await snapshot(ctx);
    await sync(ctx, state, snap);
    for (const rec of state.records.filter((r) => r.status === 'pending')) {
      try { await b.cancel(rec.orderId); } catch (e) { if (!ignorable(e)) throw e; }
      rec.status = 'cancelled';
      rec.note = 'kill switch';
      rec.closedAt = snap.clock.now;
    }
    const open = state.records.filter((r) => r.status === 'open');
    for (const rec of open) await closeRecord(ctx, rec, 'kill switch', snap);
    event(ctx, 'kill', { all: false, closed: open.map((r) => r.symbol) },
      `Kill switch: cancelled the bot's buy orders and is selling its ${open.length} position${open.length === 1 ? '' : 's'}${open.length ? ' (' + open.map((r) => r.symbol).join(', ') + ')' : ''}. Shares you bought yourself were left alone.`);
    if (!snap.clock.isOpen && open.length) ctx.say('The market is closed: the sales go through at the next open.');
  }
  ctx.store.saveState(state);
  ctx.say('The bot places no new orders until you run: npm run bot -- resume');
}

/* ---------------- reading ---------------- */

async function status(ctx) {
  const state = ctx.store.loadState();
  const snap = await snapshot(ctx);
  await sync(ctx, state, snap);
  ctx.store.saveState(state);
  const a = snap.account;
  const day = a.lastEquity > 0 ? a.equity / a.lastEquity - 1 : 0;
  ctx.say(`${ctx.broker.name === 'sim' ? 'Simulated' : ctx.broker.live ? 'LIVE' : 'Paper'} account ${a.number || ''}: equity ${money(a.equity)} (${day >= 0 ? '+' : ''}${(day * 100).toFixed(2)}% today), cash ${money(a.cash)}, buying power ${money(a.buyingPower)}`);
  const held = botHoldings(state, snap);
  const L = ctx.limits;
  const mineSyms = new Set(held.map((h) => h.symbol));
  const othersValue = snap.positions.filter((p) => !mineSyms.has(p.symbol)).reduce((x, p) => x + Math.abs(p.value), 0);
  const target = Math.max(0, a.equity * (L.investPct / 100) * L.leverage - othersValue);
  const invested = held.reduce((x, h) => x + h.value, 0);
  ctx.say(`Portfolio: ${held.length} of ${L.portfolioSize} holdings, ${money(invested)} of a ${money(target)} target (${target > 0 ? Math.round((invested / target) * 100) : 0}% built).`);
  ctx.say(`Market ${snap.clock.isOpen ? 'open' : 'closed'}. Kill switch ${ctx.store.stopped() ? 'ON (' + ctx.store.stopped() + ')' : 'off'}. Last daily check: ${state.lastTradeDay || 'never'}.`);
  const mine = new Set(state.records.filter(ACTIVE).map((r) => r.symbol));
  for (const rec of state.records.filter((r) => r.status === 'open')) {
    const p = snap.positions.find((x) => x.symbol === rec.symbol);
    const now = p ? p.price : rec.price;
    const pl = now && rec.entryPrice ? now / rec.entryPrice - 1 : null;
    ctx.say(`  ${rec.symbol.padEnd(6)} ${String(rec.qty).padStart(5)} @ ${usd(rec.entryPrice)}  now ${usd(now)}  ${pl === null ? '' : (pl >= 0 ? '+' : '') + (pl * 100).toFixed(1) + '%'}  stop ${usd(rec.stopPrice)}  target ${usd(rec.takeProfitPrice)}  until ${String(rec.exitBy).slice(0, 10)}  chance ${pct(rec.lastChance !== undefined ? rec.lastChance : rec.chance)}${rec.closing ? '  (selling)' : ''}`);
  }
  for (const rec of state.records.filter((r) => r.status === 'pending')) ctx.say(`  ${rec.symbol.padEnd(6)} buy order waiting: ${rec.qty} at up to ${usd(rec.limitPrice)}`);
  const others = snap.positions.filter((p) => !mine.has(p.symbol));
  if (others.length) ctx.say(`  Not the bot's (left alone): ${others.map((p) => p.symbol).join(', ')}`);
  const pending = ctx.store.loadPending();
  if (pending) ctx.say(`Waiting for approval: ${pending.picks.map((p) => p.symbol).join(', ')} (npm run bot -- approve)`);
  return { state, snap };
}

/* Did the odds hold up? Closed trades grouped by the chance the bot gave them. */
function report(ctx) {
  const state = ctx.store.loadState();
  const done = state.records.filter((r) => r.status === 'closed' && r.result !== null && r.result !== undefined);
  const lines = [];
  if (!done.length) {
    lines.push('No closed trades yet. The score needs at least a few dozen before it means much.');
  } else {
    const wins = done.filter((r) => r.result > 0).length;
    const avgChance = done.reduce((a, r) => a + (r.chance || 0), 0) / done.length;
    const avg = done.reduce((a, r) => a + r.result, 0) / done.length;
    lines.push(`${done.length} closed trade${done.length > 1 ? 's' : ''}: ${wins} made money (${pct(wins / done.length)}). The bot expected about ${pct(avgChance)}. Average result ${(avg * 100).toFixed(1)}% a trade.`);
    const buckets = [[0.5, 0.6], [0.6, 0.7], [0.7, 0.8], [0.8, 0.9], [0.9, 1.01]];
    for (const [lo, hi] of buckets) {
      const g = done.filter((r) => (r.chance || 0) >= lo && (r.chance || 0) < hi);
      if (!g.length) continue;
      const w = g.filter((r) => r.result > 0).length;
      lines.push(`  Called ${Math.round(lo * 100)}–${Math.min(100, Math.round(hi * 100)) - (hi > 1 ? 0 : 1)}%: ${g.length} trade${g.length > 1 ? 's' : ''}, ${pct(w / g.length)} made money`);
    }
    const by = {};
    done.forEach((r) => { by[r.exitReason] = (by[r.exitReason] || 0) + 1; });
    lines.push('  How they ended: ' + Object.entries(by).map(([k, v]) => `${k} ${v}`).join(', '));
    if (done.length < 30) lines.push('  Fewer than 30 trades: too few to tell luck from skill yet.');
    else if (wins / done.length < avgChance - 0.1) lines.push('  The bot is winning well below its own odds. Raise minChancePct, or stop and rethink.');
  }
  lines.forEach((l) => ctx.say(l));
  return { closed: done.length, lines };
}

/* ---------------- the long-running loop ---------------- */

async function loop(ctx, opts) {
  const o = Object.assign({ tickMs: 60e3, maxTicks: Infinity }, opts || {});
  const L = ctx.limits;
  let lastWatch = 0;
  let saidStop = false;
  ctx.say(`Running. Daily check ${L.decideMinutesBeforeClose} minutes before the US close; open positions every ${L.watchEveryMinutes} minutes while the market is open. Ctrl+C stops it (open orders stay at Alpaca).`);
  for (let tick = 0; tick < o.maxTicks; tick++) {
    let wait = o.tickMs;
    try {
      const stopped = ctx.store.stopped();
      if (stopped && !saidStop) { ctx.say(`Kill switch is on (${stopped}). Watching only; no orders. Turn it off with: npm run bot -- resume`); saidStop = true; }
      if (!stopped) saidStop = false;
      const clock = await ctx.broker.clock();
      const state = ctx.store.loadState();
      if (clock.isOpen) {
        const minsToClose = (Date.parse(clock.nextClose) - Date.parse(clock.now)) / 60e3;
        if (!stopped && minsToClose <= L.decideMinutesBeforeClose && state.lastTradeDay !== clock.day) {
          ctx.say(`\n— Daily check ${clock.day} —`);
          await trade(ctx);
          lastWatch = Date.now();
        } else if (Date.now() - lastWatch >= L.watchEveryMinutes * 60e3) {
          await watch(ctx);
          lastWatch = Date.now();
        }
      } else {
        if (ctx.prepare) await ctx.prepare(clock);                // e.g. download fresh prices overnight
        const untilOpen = Date.parse(clock.nextOpen) - Date.parse(clock.now);
        wait = Math.max(o.tickMs, Math.min(30 * 60e3, untilOpen + 5e3));
      }
    } catch (e) {
      event(ctx, 'error', { error: e.message }, `⚠ ${e.message} (trying again in 2 minutes)`);
      wait = Math.max(o.tickMs, 120e3);
    }
    if (tick + 1 < o.maxTicks) await ctx.sleep(wait);
  }
}

module.exports = { snapshot, sync, manage, watch, trade, approve, kill, status, report, loop, closeRecord, placeEntry, botHoldings, planPortfolio, describePortfolio };
