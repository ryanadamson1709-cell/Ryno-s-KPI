'use strict';
/*
 * Builds the portfolio from the money available in the account, for your hold period.
 *
 *   1. How much to invest: the account's equity x investPct (x leverage), less shares in the
 *      account that aren't the bot's. That target is split into `portfolioSize` holdings.
 *   2. What's free to spend now: cash (buying power when leverage > 1), less buys still waiting,
 *      and never more than the target still unfilled.
 *   3. Which shares: the best odds first, at most `maxPerSector` per sector, none that moves
 *      too closely with a share already chosen or held, each still good with your exits, and
 *      each affordable as whole shares.
 *   4. How much in each: an even share of the target, or more in steadier shares
 *      ("volatility", as in the app's Portfolio builder), capped by `maxPerHoldingPct`,
 *      scaled down to the money free, in whole shares; cash left over by the rounding buys
 *      extra shares where they fit.
 *   5. The whole portfolio's odds over the hold, with the app's portfolio model
 *      (every holding on the same simulated days, so they rise and fall together as they did).
 *
 * Pure: account, positions and prices are passed in.
 */
const E = require('../engine');
const S = require('./strategy');
const O = require('./orders');

const money = (x) => '$' + Math.round(x).toLocaleString('en-US');
const sum = (xs) => xs.reduce((a, b) => a + b, 0);

/*
 * uni, limits
 * cands:      eligible shares, best first (S.candidates().eligible)
 * held:       [{ symbol, sector, value, pending? }] the bot's holdings and buys still waiting
 * account:    { equity, cash, buyingPower }
 * positions:  [{ symbol, value }] everything in the account
 * prices:     { SYMBOL: latest price }
 */
function build({ uni, limits, cands, held, account, positions, prices }) {
  const L = limits.leverage;
  const botSyms = new Set(held.map((h) => h.symbol));
  const others = sum((positions || []).filter((p) => !botSyms.has(p.symbol)).map((p) => Math.abs(p.value)));
  const invested = sum(held.map((h) => h.value));
  const pendingCost = sum(held.filter((h) => h.pending).map((h) => h.value));
  const target = Math.max(0, account.equity * (limits.investPct / 100) * L - others);
  const cash = account.cash !== undefined && account.cash !== null ? account.cash : account.buyingPower;
  const free = Math.max(0, (L > 1 ? account.buyingPower : Math.min(cash, account.buyingPower)) - pendingCost);
  const budget = Math.max(0, Math.min(target - invested, free * 0.99));
  const perHolding = target / limits.portfolioSize;
  const cap = account.equity * (limits.maxPerHoldingPct / 100) * L;
  const slots = Math.max(0, Math.min(limits.maxNewPerDay, limits.portfolioSize - held.length));
  const out = { target, invested, others, free, budget, perHolding, cap, slots, picks: [], skipped: [], leftover: budget, portfolio: null };

  // 3. which shares
  const unit = Math.min(perHolding, cap, budget);              // about what one new holding gets
  const sectorCount = {};
  held.forEach((h) => { if (h.sector !== undefined && h.sector !== null) sectorCount[h.sector] = (sectorCount[h.sector] || 0) + 1; });
  const chosen = held.map((h) => ({ symbol: h.symbol, rets: S.recentRets(uni, h.symbol) })).filter((x) => x.rets);
  const plan = S.planFor(limits);
  const skip = (r, why) => out.skipped.push({ symbol: r.symbol, why });
  if (slots && unit >= 1) {
    for (const r of cands) {
      if (out.picks.length >= slots) break;
      if ((sectorCount[r.sector] || 0) >= limits.maxPerSector) { skip(r, `already ${limits.maxPerSector} in ${r.sectorName}`); continue; }
      const price = prices[r.symbol];
      if (!(price > 0)) { skip(r, 'no live price'); continue; }
      const lv = O.levels(price, limits);
      if (lv.limitPrice > unit) { skip(r, `one share (${money(lv.limitPrice)}) is more than a holding's share of the money (${money(unit)})`); continue; }
      const rr = S.recentRets(uni, r.symbol);
      let twin = null;
      for (const c of chosen) {
        const k = S.corrOf(c.rets, rr);
        if (k > limits.maxCorrelation) { twin = { symbol: c.symbol, k }; break; }
      }
      if (twin) { skip(r, `moves with ${twin.symbol} (correlation ${twin.k.toFixed(2)})`); continue; }
      const pl = E.simulatePlan(r.rets, plan, limits.holdDays, { paths: limits.paths, seed: r.seed });
      if (pl.pProfit < limits.minChancePct / 100) { skip(r, `with your stop and target the chance falls to ${S.pct(pl.pProfit)}`); continue; }
      const vol = Math.sqrt(sum(r.rets.map((x) => x * x)) / r.rets.length - (sum(r.rets) / r.rets.length) ** 2) * Math.sqrt(E.TRADING_DAYS);
      out.picks.push(Object.assign(S.slim(r), { price, limitPrice: lv.limitPrice, vol, plan: { pProfit: pl.pProfit, median: pl.median, p5: pl.p5, exits: pl.exits } }));
      chosen.push({ symbol: r.symbol, rets: rr });
      sectorCount[r.sector] = (sectorCount[r.sector] || 0) + 1;
    }
  }

  // 4. how much in each, in whole shares
  const raw = out.picks.map((p) => (limits.weighting === 'volatility' ? (p.vol > 0 ? 1 / p.vol : 0) : 1));
  const mean = raw.length ? sum(raw) / raw.length : 1;
  out.picks.forEach((p, i) => { p.want = Math.min(perHolding * (raw[i] / mean), cap); });
  for (let pass = 0; pass < 3; pass++) {
    const scale = Math.min(1, out.budget / Math.max(1e-9, sum(out.picks.map((p) => p.want))));
    const dropped = [];
    out.picks.forEach((p) => {
      p.amount = p.want * scale;
      p.qty = Math.floor(p.amount / p.limitPrice);
      p.cost = p.qty * p.limitPrice;
      if (p.qty < 1) dropped.push(p);
    });
    if (!dropped.length) break;
    dropped.forEach((p) => skip(p, `not enough money left for one share (${money(p.limitPrice)})`));
    out.picks = out.picks.filter((p) => !dropped.includes(p));
  }
  // whole shares leave cash over: add a share at a time to the holdings furthest below their
  // share of the money, letting none go more than half over it (or over the per-holding cap)
  let left = out.budget - sum(out.picks.map((p) => p.cost));
  for (;;) {
    const fits = out.picks
      .filter((p) => p.limitPrice <= left && p.cost + p.limitPrice <= Math.min(cap, p.want * 1.5))
      .sort((a, b) => a.cost / a.want - b.cost / b.want);
    if (!fits.length) break;
    const p = fits[0];
    p.qty += 1;
    p.cost = p.qty * p.limitPrice;
    left -= p.limitPrice;
  }
  out.picks.forEach((p) => { p.amount = Math.max(p.amount, p.cost + 0.01); });
  const total = sum(out.picks.map((p) => p.cost));
  out.leftover = Math.max(0, out.budget - total);
  out.picks.forEach((p) => { p.weight = total > 0 ? p.cost / total : 0; });

  // 5. the whole portfolio's odds (the bot's holdings plus today's buys)
  const whole = held.map((h) => ({ symbol: h.symbol, value: h.value })).concat(out.picks.map((p) => ({ symbol: p.symbol, value: p.cost })))
    .filter((h) => h.value > 0 && uni.bySym.has(h.symbol));
  if (whole.length) {
    const pf = E.analyzePortfolio(
      whole.map((h) => ({ symbol: h.symbol, weight: h.value, share: uni.bySym.get(h.symbol), bench: uni.market })),
      S.engineParams(limits),
      { paths: limits.paths, lookbackYears: limits.learnFromYears, weighting: 'custom' },
    );
    if (!pf.error) {
      out.portfolio = {
        holdings: whole.length,
        value: sum(whole.map((h) => h.value)),
        sectors: new Set(whole.map((h) => uni.bySym.get(h.symbol).sectorName)).size,
        pProfit: pf.mc.pProfit,
        pBeat: pf.mc.pBeat,
        median: pf.mc.median,
        p5: pf.mc.p5,
        pastWinRate: pf.bt ? pf.bt.pProfit : null,
      };
    }
  }
  return out;
}

module.exports = { build, money };
