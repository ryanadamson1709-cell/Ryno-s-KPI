'use strict';
/*
 * Alpaca (alpaca.markets): account, positions and orders through the Trading API,
 * latest prices through the Market Data API. Paper and live use the same calls;
 * only the address and the keys differ.
 *
 * Every method returns plain objects with numbers (Alpaca sends most numbers as text).
 */
const { etDay } = require('../config');

const PAPER = 'https://paper-api.alpaca.markets';
const LIVE = 'https://api.alpaca.markets';
const DATA = 'https://data.alpaca.markets';

class BrokerError extends Error {
  constructor(status, message, body) {
    super(message);
    this.name = 'BrokerError';
    this.status = status;
    this.body = body;
  }
}

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

function normOrder(o) {
  return {
    id: o.id,
    clientId: o.client_order_id,
    symbol: o.symbol,
    side: o.side,
    type: o.type || o.order_type,
    status: o.status,
    orderClass: o.order_class || '',
    qty: num(o.qty),
    filledQty: num(o.filled_qty) || 0,
    filledAvgPrice: num(o.filled_avg_price),
    limitPrice: num(o.limit_price),
    stopPrice: num(o.stop_price),
    submittedAt: o.submitted_at || null,
    filledAt: o.filled_at || null,
    legs: (o.legs || []).map(normOrder),
  };
}

function normAccount(a) {
  return {
    number: a.account_number,
    status: a.status,
    currency: a.currency,
    equity: num(a.equity),
    lastEquity: num(a.last_equity),
    cash: num(a.cash),
    buyingPower: num(a.buying_power),
    multiplier: num(a.multiplier),
    patternDayTrader: Boolean(a.pattern_day_trader),
    daytradeCount: num(a.daytrade_count) || 0,
    tradingBlocked: Boolean(a.trading_blocked || a.account_blocked),
  };
}

function normPosition(p) {
  return {
    symbol: p.symbol,
    side: p.side,
    qty: num(p.qty),
    avgEntry: num(p.avg_entry_price),
    price: num(p.current_price),
    value: num(p.market_value),
    unrealizedPl: num(p.unrealized_pl),
  };
}

function createAlpaca(opts) {
  const o = Object.assign({ live: false, feed: 'iex' }, opts || {});
  if (!o.keyId || !o.secret) {
    throw new Error('Alpaca keys are missing. Put APCA_API_KEY_ID and APCA_API_SECRET_KEY in bot/.env (see bot/.env.example).');
  }
  const f = o.fetchImpl || globalThis.fetch;
  const wait = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const base = o.live ? LIVE : PAPER;
  const headers = { 'APCA-API-KEY-ID': o.keyId, 'APCA-API-SECRET-KEY': o.secret, Accept: 'application/json' };

  async function req(method, url, body) {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await f(url, {
          method,
          headers: body ? Object.assign({ 'Content-Type': 'application/json' }, headers) : headers,
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (e) {
        // a read can be retried; an order may or may not have arrived, so the caller checks by its id
        if (method === 'GET' && attempt < 2) { await wait(1000 * 2 ** attempt); continue; }
        throw new BrokerError(0, `couldn't reach Alpaca (${e.message})`);
      }
      const retry = res.status === 429 || (res.status >= 500 && method === 'GET');
      if (retry && attempt < 3) { await wait(1500 * 2 ** attempt); continue; }
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch (e) { json = null; }
      if (!res.ok) {
        const msg = (json && (json.message || json.msg)) || text || `HTTP ${res.status}`;
        throw new BrokerError(res.status, `Alpaca said ${res.status}: ${msg}`, json);
      }
      return json;
    }
  }
  const q = (params) => new URLSearchParams(params).toString();
  const enc = encodeURIComponent;

  return {
    name: 'alpaca',
    live: o.live,
    base,
    async account() { return normAccount(await req('GET', `${base}/v2/account`)); },
    async clock() {
      const c = await req('GET', `${base}/v2/clock`);
      return { now: c.timestamp, isOpen: Boolean(c.is_open), nextOpen: c.next_open, nextClose: c.next_close, day: etDay(c.timestamp) };
    },
    async positions() { return (await req('GET', `${base}/v2/positions`)).map(normPosition); },
    async openOrders() { return (await req('GET', `${base}/v2/orders?${q({ status: 'open', nested: 'true', limit: '500' })}`)).map(normOrder); },
    async order(id) { return normOrder(await req('GET', `${base}/v2/orders/${enc(id)}?nested=true`)); },
    async orderByClientId(cid) {
      try { return normOrder(await req('GET', `${base}/v2/orders:by_client_order_id?${q({ client_order_id: cid })}`)); } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
    },
    async closedOrders(symbol, after) {
      const list = await req('GET', `${base}/v2/orders?${q({ status: 'closed', symbols: symbol, after, nested: 'true', direction: 'desc', limit: '100' })}`);
      return list.map(normOrder);
    },
    async submit(body) { return normOrder(await req('POST', `${base}/v2/orders`, body)); },
    async cancel(id) { await req('DELETE', `${base}/v2/orders/${enc(id)}`); },
    async replace(id, patch) { return normOrder(await req('PATCH', `${base}/v2/orders/${enc(id)}`, patch)); },
    async closePosition(symbol) { return normOrder(await req('DELETE', `${base}/v2/positions/${enc(symbol)}`)); },
    async cancelAll() { await req('DELETE', `${base}/v2/orders`); },
    async closeAll() { await req('DELETE', `${base}/v2/positions?cancel_orders=true`); },
    async asset(symbol) {
      const a = await req('GET', `${base}/v2/assets/${enc(symbol)}`);
      return { symbol: a.symbol, tradable: Boolean(a.tradable), fractionable: Boolean(a.fractionable), status: a.status };
    },
    /* Latest trade price per symbol (falls back to today's bar, then yesterday's close). */
    async prices(symbols) {
      const out = {};
      const list = Array.from(new Set(symbols));
      for (let i = 0; i < list.length; i += 100) {
        const chunk = list.slice(i, i + 100);
        const j = await req('GET', `${DATA}/v2/stocks/snapshots?${q({ symbols: chunk.join(','), feed: o.feed })}`);
        const map = (j && j.snapshots) || j || {};
        for (const sym of chunk) {
          const s = map[sym];
          if (!s) continue;
          const p = (s.latestTrade && s.latestTrade.p) || (s.dailyBar && s.dailyBar.c) || (s.prevDailyBar && s.prevDailyBar.c);
          if (p > 0) out[sym] = Number(p);
        }
      }
      return out;
    },
    /*
     * Daily closes, adjusted for splits and dividends, as { SYM: [[yyyy-mm-dd, close], ...] } (New York dates).
     * `end` is a time; the consolidated (SIP) feed is tried first, since the free plan allows it
     * for anything older than 15 minutes, then the IEX feed.
     */
    async dailyBars(symbols, start, end, feed) {
      const out = {};
      const list = Array.from(new Set(symbols));
      let use = feed || 'sip';
      for (let i = 0; i < list.length; i += 200) {
        const chunk = list.slice(i, i + 200);
        let token = null;
        for (let page = 0; page < 1000; page++) {
          const params = { symbols: chunk.join(','), timeframe: '1Day', start, end, adjustment: 'all', feed: use, limit: '10000', sort: 'asc' };
          if (token) params.page_token = token;
          let j;
          try {
            j = await req('GET', `${DATA}/v2/stocks/bars?${q(params)}`);
          } catch (e) {
            // the plan doesn't allow this feed: ask again on IEX, from the first page
            if (use === 'sip' && !token && (e.status === 403 || e.status === 422)) { use = 'iex'; page--; continue; }
            throw e;
          }
          for (const [sym, bars] of Object.entries((j && j.bars) || {})) {
            const acc = out[sym] || (out[sym] = []);
            for (const b of bars || []) if (num(b.c) > 0 && b.t) acc.push([etDay(b.t), num(b.c)]);
          }
          token = (j && j.next_page_token) || null;
          if (!token) break;
        }
      }
      for (const sym of Object.keys(out)) {
        const byDay = new Map(out[sym]);
        out[sym] = [...byDay.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
      }
      return { bars: out, feed: use };
    },
    /* Latest trade, today's bar and the previous day's bar per symbol (not adjusted: today's prices). */
    async snapshots(symbols) {
      const out = {};
      const list = Array.from(new Set(symbols));
      for (let i = 0; i < list.length; i += 100) {
        const chunk = list.slice(i, i + 100);
        const j = await req('GET', `${DATA}/v2/stocks/snapshots?${q({ symbols: chunk.join(','), feed: o.feed })}`);
        const map = (j && j.snapshots) || j || {};
        for (const sym of chunk) {
          const s = map[sym];
          if (!s) continue;
          const bar = (b) => (b && num(b.c) > 0 && b.t ? { d: etDay(b.t), c: num(b.c) } : null);
          out[sym] = {
            trade: s.latestTrade && num(s.latestTrade.p) > 0 && s.latestTrade.t ? { p: num(s.latestTrade.p), t: s.latestTrade.t } : null,
            day: bar(s.dailyBar),
            prev: bar(s.prevDailyBar),
          };
        }
      }
      return out;
    },
  };
}

module.exports = { createAlpaca, BrokerError, normOrder, normAccount, normPosition, PAPER, LIVE, DATA };
