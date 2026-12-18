#!/usr/bin/env node
'use strict';
/*
 * Brings the site's prices up to date from Alpaca, with the keys in bot/.env.
 *
 *   npm run update            (or the "Update prices" button on the page from npm run app)
 *
 * - data/live.json: for every share the page knows (the watchlist in data/prices.js, stocks in
 *   data/extra/ and the S&P 500), every trading day since the last full download plus the latest
 *   price. The page merges it into its history and re-runs the odds (the same file the Yahoo
 *   live-price script writes).
 * - data/universe.json: the S&P 500 file the US scan, the portfolio builder and the bot use gets
 *   each finished trading day added, so it stays current without a 10-year download.
 * - The AUD/USD rate comes from Yahoo Finance (Alpaca has no exchange rates); without it the
 *   last downloaded rate stays.
 *
 * Daily prices are adjusted for splits and dividends, like the Yahoo history they extend. Only
 * finished days go into the S&P 500 file; today's price during the session goes into live.json.
 * It reads market data only: it never places, changes or cancels an order.
 */
const fs = require('fs');
const path = require('path');
const { ROOT, loadKeys, loadLimits, etDay } = require('../bot/config');
const { createAlpaca } = require('../bot/broker/alpaca');
const U = require('../bot/universe');

const FILES = {
  prices: path.join(ROOT, 'data', 'prices.js'),
  universe: path.join(ROOT, 'data', 'universe.json'),
  live: path.join(ROOT, 'data', 'live.json'),
  extra: path.join(ROOT, 'data', 'extra'),
};
const SYMBOL = /^[A-Z][A-Z0-9]{0,6}([.\-][A-Z]{1,2})?$/;
const sig = (x) => Number(x.toPrecision(6));

/* Yahoo writes share classes BRK-B, Alpaca BRK.B */
const toAlpaca = (sym) => sym.replace(/^([A-Z]+)-([A-Z])$/, '$1.$2');

const ET = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
/* minutes after midnight in New York */
function etMinutes(t) {
  const p = Object.fromEntries(ET.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return Number(p.hour) * 60 + Number(p.minute);
}
/* A day's bar is final once its session is over: 16:00 New York, plus 20 minutes for late prints. */
function finalDays(now) {
  const today = etDay(now);
  const after = etMinutes(now) >= 16 * 60 + 20;
  return { today, isFinal: (d) => d < today || (d === today && after), open: etMinutes(now) >= 9 * 60 + 30 && !after };
}

function shiftDay(day, n) {
  return new Date(Date.parse(day + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
}

/* The watchlist in data/prices.js: symbols, each one's last day and the currencies it has rates for. */
function readPrices(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const d = JSON.parse(raw.slice(raw.indexOf('=') + 1, raw.indexOf(';\n')));
  const last = {};
  for (const [sym, s] of Object.entries(d.shares || {})) {
    if (Array.isArray(s.dates) && s.dates.length) last[sym] = s.dates[s.dates.length - 1];
    else if (s.start && Array.isArray(s.gaps)) last[sym] = U.decodeDates(s.start, s.gaps).pop();
  }
  return { symbols: Object.keys(last), last, currencies: Object.keys((d.fx && d.fx.usdPer) || {}).filter((c) => c !== 'USD') };
}

function extraSymbols(dir) {
  try { return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5).toUpperCase()); } catch (e) { return []; }
}

/*
 * One live.json quote per symbol, in the format scripts/live_quotes.py writes:
 * { cur, p (latest price), pc (previous close), t (time of the price, seconds), d (its day), bars: [[day, close]] }
 * `bars` are finished days; during the session today's latest trade is added as today's bar.
 */
function makeQuote(bars, snap, clock) {
  const done = (bars || []).filter(([d]) => clock.isFinal(d));
  let p = null, d = null, t = null;
  const out = done.map(([day, c]) => [day, sig(c)]);
  const s = snap || {};
  const tradedToday = s.trade && etDay(s.trade.t) === clock.today;
  if (!clock.isFinal(clock.today) && s.day && s.day.d === clock.today) {
    // the session is on (or just closed): today's price so far
    p = tradedToday && clock.open ? s.trade.p : s.day.c;
    d = clock.today;
    t = tradedToday ? Math.floor(Date.parse(s.trade.t) / 1000) : null;
    out.push([d, sig(p)]);
  } else if (out.length) {
    [d, p] = out[out.length - 1];
    t = s.trade && etDay(s.trade.t) === d ? Math.floor(Date.parse(s.trade.t) / 1000) : null;
  } else return null;
  const before = out.filter(([day]) => day < d);
  const pc = before.length ? before[before.length - 1][1] : s.prev && s.prev.d < d ? sig(s.prev.c) : null;
  return { cur: 'USD', p: sig(p), pc, t, d, bars: out };
}

/*
 * Adds finished days to the S&P 500 file (format in scripts/fetch_universe.py): the calendar
 * follows SPY; each share gets its daily log returns in basis points, and its last close
 * becomes Alpaca's latest, so the whole history lines up with today's price as an adjusted
 * history does. A share with no price on a new day carries its last close and is marked stale.
 */
function appendUniverse(raw, bars, isFinal, stamp) {
  const cal = U.decodeDates(String(raw.calendar.start), raw.calendar.gaps);
  const lastCal = cal[cal.length - 1];
  const market = String(raw.market || 'SPY');
  const spy = bars[market] || [];
  const newDays = spy.map(([d]) => d).filter((d) => d > lastCal && isFinal(d));
  if (!newDays.length) return { doc: raw, added: 0, lastDay: lastCal, stale: [] };
  const doc = JSON.parse(JSON.stringify(raw));
  const stale = [];
  let prevDay = lastCal;
  for (const d of newDays) {
    doc.calendar.gaps.push(Math.round((Date.parse(d) - Date.parse(prevDay)) / 864e5));
    prevDay = d;
  }
  const extend = (sym, e) => {
    const series = bars[sym] || [];
    const byDay = new Map(series);
    // the close on (or before) the file's last day ties the new days to the old ones
    let anchor = null;
    for (const [d, c] of series) if (d <= lastCal) anchor = c;
    const ret = Buffer.alloc(2 * newDays.length);
    let prev = anchor;
    let lastSeen = null;
    newDays.forEach((d, k) => {
      const c = byDay.get(d);
      let bp = 0;
      if (prev > 0 && c > 0) { bp = Math.max(-32767, Math.min(32767, Math.round(Math.log(c / prev) * 10000))); prev = c; lastSeen = d; }
      ret.writeInt16LE(bp, 2 * k);
    });
    e.r = Buffer.concat([Buffer.from(e.r, 'base64'), ret]).toString('base64');
    if (lastSeen) e.l = sig(prev);
    if (lastSeen === newDays[newDays.length - 1]) delete e.stale;
    else { e.stale = lastSeen || e.stale || lastCal; stale.push(sym); }
  };
  for (const [sym, e] of Object.entries(doc.funds || {})) extend(sym, e);
  for (const [sym, e] of Object.entries(doc.shares || {})) extend(sym, e);
  doc.updated = new Date(stamp || Date.now()).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  if (!/Alpaca/.test(doc.source || '')) doc.source = String(doc.source || '') + '; days since the last download from Alpaca';
  return { doc, added: newDays.length, lastDay: newDays[newDays.length - 1], stale };
}

/* US dollars per unit of each currency, from Yahoo's latest daily close. */
async function fetchFx(currencies, fetchImpl) {
  const f = fetchImpl || globalThis.fetch;
  const usdPer = { USD: 1 };
  let date = '';
  for (const cur of currencies) {
    try {
      const res = await f(`https://query1.finance.yahoo.com/v8/finance/chart/${cur}USD=X?range=5d&interval=1d`, { headers: { 'User-Agent': 'Mozilla/5.0 (share-odds)' } });
      if (!res.ok) continue;
      const r = (await res.json()).chart.result[0];
      const closes = r.indicators.quote[0].close;
      for (let i = closes.length - 1; i >= 0; i--) {
        if (closes[i] > 0) { usdPer[cur] = sig(closes[i]); const day = new Date(r.timestamp[i] * 1000).toISOString().slice(0, 10); if (day > date) date = day; break; }
      }
    } catch (e) { /* keep the downloaded rate */ }
  }
  return Object.keys(usdPer).length > 1 ? { base: 'USD', date, usdPer } : null;
}

function writeAtomic(file, text) {
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

async function update(opts) {
  const o = Object.assign({ files: FILES, now: Date.now(), log: () => {} }, opts || {});
  const now = new Date(o.now).getTime();
  const files = Object.assign({}, FILES, o.files);
  let alpaca = o.alpaca;
  if (!alpaca) {
    const keys = loadKeys();
    if (!keys.keyId || !keys.secret) {
      const e = new Error('No Alpaca keys yet. Put APCA_API_KEY_ID and APCA_API_SECRET_KEY in bot/.env (see bot/.env.example), then try again.');
      e.code = 'NO_KEYS';
      throw e;
    }
    let feed = 'iex';
    try { feed = loadLimits().dataFeed; } catch (e) { /* default feed */ }
    alpaca = createAlpaca(Object.assign({ feed }, keys));
  }
  const clock = finalDays(now);

  const prices = readPrices(files.prices);
  let uniRaw = null;
  try { uniRaw = JSON.parse(fs.readFileSync(files.universe, 'utf8')); U.decodeUniverse(uniRaw); } catch (e) { uniRaw = null; }
  const uniLast = uniRaw ? U.decodeDates(String(uniRaw.calendar.start), uniRaw.calendar.gaps).pop() : null;
  const site = Array.from(new Set(prices.symbols.concat(extraSymbols(files.extra))
    .concat(uniRaw ? Object.keys(uniRaw.funds || {}).concat(Object.keys(uniRaw.shares || {})) : [])))
    .filter((s) => SYMBOL.test(s));
  const alp = new Map(site.map((s) => [s, toAlpaca(s)]));

  // from a little before the oldest "last day", so every series overlaps what it extends
  const lasts = Object.values(prices.last).concat(uniLast ? [uniLast] : []);
  const oldest = lasts.reduce((a, d) => (d < a ? d : a), clock.today);
  const start = shiftDay(oldest, -10);
  const end = new Date(now - 16 * 60e3).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const ask = async (what) => {
    try { return await what(); } catch (e) {
      if (e.status === 401 || e.status === 403) {
        const err = new Error(`Alpaca turned down the keys (${e.status}). Check APCA_API_KEY_ID and APCA_API_SECRET_KEY in bot/.env: copy both again from Alpaca's dashboard (paper keys work for prices).`);
        err.code = 'BAD_KEYS';
        throw err;
      }
      throw e;
    }
  };
  o.log(`Asking Alpaca for daily prices of ${site.length} shares since ${start}…`);
  const got = await ask(() => alpaca.dailyBars([...new Set(alp.values())], start, end));
  o.log('Asking Alpaca for the latest prices…');
  const snaps = await ask(() => alpaca.snapshots([...new Set(alp.values())]));

  const quotes = {}, errors = {};
  for (const sym of site) {
    const q = makeQuote(got.bars[alp.get(sym)], snaps[alp.get(sym)], clock);
    if (q) quotes[sym] = q; else errors[sym] = 'no prices from Alpaca';
  }
  if (!Object.keys(quotes).length) throw new Error('Alpaca sent no prices, so nothing was changed. Check that the keys are for Alpaca\'s Market Data and try again later.');

  const fx = o.skipFx ? null : await fetchFx(prices.currencies, o.fetchImpl);
  const updated = new Date(now).toISOString().slice(0, 19) + 'Z';
  const live = {
    updated,
    source: `Alpaca (${got.feed === 'sip' ? 'all US exchanges' : 'IEX exchange'})`,
    quotes,
    errors,
  };
  if (fx) live.fx = fx;
  writeAtomic(files.live, JSON.stringify(live));

  let uni = { added: 0, lastDay: uniLast, stale: [] };
  if (uniRaw) {
    const bySite = {};
    for (const sym of Object.keys(uniRaw.funds || {}).concat(Object.keys(uniRaw.shares || {}))) bySite[sym] = got.bars[alp.get(sym)] || [];
    uni = appendUniverse(uniRaw, bySite, clock.isFinal, now);
    if (uni.added) {
      U.decodeUniverse(uni.doc);   // never write a file the site can't read
      writeAtomic(files.universe, JSON.stringify(uni.doc));
    }
  }
  const summary = {
    updated,
    source: live.source,
    feed: got.feed,
    shares: Object.keys(quotes).length,
    missing: Object.keys(errors),
    latestDay: Object.values(quotes).reduce((a, q) => (q.d > a ? q.d : a), ''),
    sessionOpen: clock.open,
    universe: { added: uni.added, lastDay: uni.lastDay, stale: uni.stale.length },
    fx: fx ? { date: fx.date, usdPer: fx.usdPer } : null,
  };
  return { summary, live };
}

if (require.main === module) {
  update({ log: (m) => console.log(m) }).then(({ summary: s }) => {
    console.log(`Wrote data/live.json: ${s.shares} shares, prices to ${s.latestDay}${s.sessionOpen ? ' (market open: today\'s price so far)' : ''}, from ${s.source}.`);
    console.log(s.universe.added ? `Added ${s.universe.added} day${s.universe.added > 1 ? 's' : ''} to data/universe.json (now to ${s.universe.lastDay}).` : `data/universe.json is already up to date (to ${s.universe.lastDay || 'n/a'}).`);
    if (s.missing.length) console.log(`No prices for ${s.missing.length}: ${s.missing.slice(0, 12).join(', ')}${s.missing.length > 12 ? '…' : ''}`);
    if (s.fx) console.log(`AUD/USD ${s.fx.usdPer.AUD || '–'} on ${s.fx.date}.`);
  }).catch((e) => { console.error(e.message); process.exit(1); });
}

module.exports = { update, makeQuote, appendUniverse, finalDays, readPrices, fetchFx, toAlpaca, FILES };
