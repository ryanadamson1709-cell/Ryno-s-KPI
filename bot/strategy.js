'use strict';
/*
 * Decide: the same odds as the site's US scan, then a balanced set of new trades.
 * Everything here is pure (no broker, no files), so it can be tested on made-up prices.
 */
const E = require('../engine');

// Alpaca keeps most shares at 30% maintenance margin: below that, a margin call.
const MAINTENANCE = 0.3;
const RECENT_DAYS = 504;   // two years of daily returns for "do these two move together?"

const pct = (x) => Math.round(x * 100) + '%';

/* Engine settings for a plain hold (as on the site), with Alpaca's margin terms when leverage > 1. */
function engineParams(limits) {
  const L = limits.leverage;
  return {
    leverage: L,
    direction: 1,
    horizon: limits.holdDays,
    financeRate: limits.financeRatePct / 100,     // charged on the borrowed part only
    costPerSide: limits.costPerSidePct / 100,
    closeOut: L > 1 ? Math.min(0.95, MAINTENANCE * L) : 0.5,
    negativeBalanceProtection: false,              // a share account can owe money
  };
}

/* The same trade with your stop loss, take profit and trailing stop (the site's Trade plan model). */
function planFor(limits) {
  const L = limits.leverage;
  return {
    direction: 1,
    exposure: L,
    marginRate: 1 / L,
    closeOut: L > 1 ? Math.min(0.95, MAINTENANCE * L) : 0,
    costPerSide: limits.costPerSidePct / 100,
    financeRate: (limits.financeRatePct / 100) * (L - 1) / L,   // the plan model charges the whole position
    takeProfit: limits.takeProfitPct / 100,
    stopLoss: limits.stopLossPct / 100,
    trailing: limits.trailingPct / 100,
    negativeBalanceProtection: false,
  };
}

function slim(r) {
  const o = Object.assign({}, r);
  delete o.rets;
  delete o.mc;
  return o;
}

/* Odds for every share in the S&P 500 file, best first (the site's ranking). */
function analyzeAll(uni, limits) {
  const p = engineParams(limits);
  const opts = { paths: limits.paths, lookbackYears: limits.learnFromYears, benchmark: uni.market };
  const out = [];
  for (const s of uni.shares) {
    const r = E.analyzeShare(s.symbol, s, p, opts);
    if (r.error) { out.push({ symbol: s.symbol, error: r.error }); continue; }
    out.push({
      symbol: s.symbol,
      name: s.name,
      sector: s.sector,
      sectorName: s.sectorName,
      last: s.close[s.close.length - 1],
      pProfit: r.mc.pProfit,
      pBeat: r.mc.pBeat,
      median: r.mc.median,
      p5: r.mc.p5,
      pastWinRate: r.bt ? r.bt.pProfit : null,
      years: r.stats.years,
      seed: r.seed,
      rets: r.rets,
      mc: { pProfit: r.mc.pProfit, mean: r.mc.mean },
    });
  }
  return E.rank(out);
}

function recentRets(uni, sym) {
  const s = uni.bySym.get(sym);
  return s ? E.logReturns(s.close.slice(-RECENT_DAYS - 1)) : null;
}

function corrOf(a, b) {
  const n = Math.min(a.length, b.length);
  return E.correlation(a.slice(a.length - n), b.slice(b.length - n));
}

/*
 * Picks today's new trades.
 *   held: [{ symbol, sector }] what the bot already holds or is buying
 * Returns { picks, skipped, qualifying, analysed, slots, top }.
 */
function decide(uni, limits, held, opts) {
  const ranked = (opts && opts.ranked) || analyzeAll(uni, limits);
  const slots = Math.max(0, Math.min(limits.maxNewPerDay, limits.maxPositions - held.length));
  const heldSyms = new Set(held.map((h) => h.symbol));
  const sectorCount = {};
  held.forEach((h) => { if (h.sector !== undefined && h.sector !== null) sectorCount[h.sector] = (sectorCount[h.sector] || 0) + 1; });
  const minChance = limits.minChancePct / 100;
  const minBeat = limits.minBeatPct / 100;
  const plan = planFor(limits);
  const chosen = held.map((h) => ({ symbol: h.symbol, rets: recentRets(uni, h.symbol) })).filter((x) => x.rets);
  const picks = [];
  const skipped = [];
  let qualifying = 0;
  for (const r of ranked) {
    if (r.error) continue;
    if (r.pProfit < minChance) break;              // ranked by chance: the rest are lower
    let why = null;
    if (limits.exclude.includes(r.symbol)) why = 'on your exclude list';
    else if (heldSyms.has(r.symbol)) why = 'already held';
    else if (r.years < limits.minYearsOfPrices) why = `only ${r.years.toFixed(1)} years of prices`;
    else if (r.pBeat !== null && r.pBeat < minBeat) why = `beats the S&P 500 in only ${pct(r.pBeat)} of paths`;
    else if (r.last < limits.minPrice) why = `price under $${limits.minPrice}`;
    if (why) { skipped.push({ symbol: r.symbol, why }); continue; }
    qualifying++;
    if (picks.length >= slots) continue;
    if ((sectorCount[r.sector] || 0) >= limits.maxPerSector) {
      skipped.push({ symbol: r.symbol, why: `already ${limits.maxPerSector} in ${r.sectorName}` });
      continue;
    }
    const rr = recentRets(uni, r.symbol);
    let twin = null;
    for (const c of chosen) {
      const k = corrOf(c.rets, rr);
      if (k > limits.maxCorrelation) { twin = { symbol: c.symbol, k }; break; }
    }
    if (twin) { skipped.push({ symbol: r.symbol, why: `moves with ${twin.symbol} (correlation ${twin.k.toFixed(2)})` }); continue; }
    const pl = E.simulatePlan(r.rets, plan, limits.holdDays, { paths: limits.paths, seed: r.seed });
    if (pl.pProfit < minChance) { skipped.push({ symbol: r.symbol, why: `with your stop and target the chance falls to ${pct(pl.pProfit)}` }); continue; }
    picks.push(Object.assign(slim(r), { plan: { pProfit: pl.pProfit, median: pl.median, p5: pl.p5, exits: pl.exits } }));
    chosen.push({ symbol: r.symbol, rets: rr });
    sectorCount[r.sector] = (sectorCount[r.sector] || 0) + 1;
  }
  return {
    picks,
    skipped,
    qualifying,
    analysed: ranked.filter((r) => !r.error).length,
    slots,
    top: ranked.filter((r) => !r.error).slice(0, 25).map(slim),
  };
}

/* Fresh chance that an open position ends in profit (against its entry), with its exits. */
function recheck(uni, rec, price, limits, daysLeft) {
  const s = uni.bySym.get(rec.symbol);
  if (!s || !(rec.entryPrice > 0) || !(price > 0)) return null;
  const keep = Math.round(limits.learnFromYears * E.TRADING_DAYS) + 1;
  const rets = E.logReturns(s.close.slice(-keep));
  const H = Math.max(1, Math.round(daysLeft));
  const sim = E.simulatePosition(rets, {
    direction: 1,
    open: rec.entryPrice,
    current: price,
    takeProfit: rec.takeProfitPrice || 0,
    stopLoss: rec.stopPrice || 0,
    trailing: (rec.trailingPct || 0) / 100,
  }, H, { paths: limits.paths, seed: E.hashString(rec.symbol + '|' + H) });
  return { pProfit: sim.pProfit, median: sim.median, daysLeft: H };
}

/*
 * Chance of a margin call on the whole account over the hold (only matters with leverage above 1).
 * holdings: [{ symbol, value, price, stopPrice?, takeProfitPrice? }]
 */
function accountCallChance(uni, holdings, equity, limits) {
  if (limits.leverage <= 1 || !holdings.length || !(equity > 0)) return 0;
  const keep = Math.round(limits.learnFromYears * E.TRADING_DAYS) + 1;
  const known = holdings.filter((h) => uni.bySym.has(h.symbol));
  const fixed = holdings.filter((h) => !uni.bySym.has(h.symbol)).map((h) => ({ value: h.value, marginRate: MAINTENANCE }));
  const n = Math.min(keep, ...known.map((h) => uni.bySym.get(h.symbol).close.length));
  const sims = known.map((h) => ({
    rets: E.logReturns(uni.bySym.get(h.symbol).close.slice(-n)),
    direction: 1,
    value: h.value,
    marginRate: MAINTENANCE,
    current: h.price,
    takeProfit: h.takeProfitPrice || 0,
    stopLoss: h.stopPrice || 0,
  }));
  const L = limits.leverage;
  const r = E.simulateAccount(sims, fixed, equity, { closeOut: 1, financeRate: (limits.financeRatePct / 100) * (L - 1) / L }, limits.holdDays, { paths: limits.paths, seed: 7 });
  return r.pCall;
}

module.exports = { MAINTENANCE, engineParams, planFor, analyzeAll, decide, recheck, accountCallChance, pct };
