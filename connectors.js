/*
 * Share Odds connectors: plug claude.ai market-data connectors into the app.
 *
 * Inside Claude the page can call the viewer's connectors (the `mcp` capability). This file
 * knows how to talk to each supported provider and turns its answers into what the app uses:
 *
 *   quotes(tickers)      latest price, previous close and day for each ticker
 *   history(ticker)      up to ~20 years of daily closes, to add any stock
 *   search(text)         find tickers by name or symbol
 *   details(ticker)      company profile, key statistics, earnings dates, analyst view, news
 *
 * To add a provider: add an entry to PROVIDERS (its claude.ai connector name, the tools it
 * calls, and how to read each answer), then publish the page with that connector and those
 * tools listed in capabilities.mcp.servers. See CONNECTORS.md.
 *
 * Tickers are Yahoo Finance style throughout the app (AAPL, BHP.AX, 7203.T); each provider
 * maps them to its own form.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ShareOddsConnectors = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------- reading connector answers ---------- */

  class ConnectorError extends Error {
    constructor(code, message, extra) {
      super(message);
      this.code = code;          // plan | rate | not_found | format | not_connected | denied | reauth | unavailable | error
      Object.assign(this, extra || {});
    }
  }

  /* Answers arrive as JSON, as a table (one header line, then rows; ';' or ',' between
     fields), or as a sentence (usually an error), often wrapped as {result: "..."}. */
  function unwrap(payload) {
    let text = null;
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      if (typeof payload.result === 'string' && Object.keys(payload).length === 1) text = payload.result;
      else return { kind: 'json', data: payload };
    } else if (typeof payload === 'string') text = payload;
    else if (Array.isArray(payload)) return { kind: 'json', data: payload };
    else throw new ConnectorError('format', 'Empty answer');
    const t = text.trim();
    if (/^[[{]/.test(t)) {
      try { return { kind: 'json', data: JSON.parse(t) }; } catch (e) { /* fall through */ }
    }
    if (/run out of API credits|credits? (?:for|per) the current minute|rate limit/i.test(t)) throw new ConnectorError('rate', t);
    if (/available starting with|upgrad(?:e|ing) .*plan|requires .*plan/i.test(t)) throw new ConnectorError('plan', firstSentence(t));
    if (/^error\b|not found|invalid symbol|no data/i.test(t)) throw new ConnectorError(/not found|invalid symbol|no data/i.test(t) ? 'not_found' : 'error', firstSentence(t));
    const lines = t.split(/\r?\n/).filter((l) => l.trim());
    if (lines.length >= 2) {
      const sep = (lines[0].match(/;/g) || []).length >= (lines[0].match(/,/g) || []).length ? ';' : ',';
      if (lines[0].includes(sep)) {
        const head = lines[0].split(sep).map((h) => h.trim());
        const rows = lines.slice(1).map((l) => {
          const cells = l.split(sep);
          const o = {};
          head.forEach((h, i) => { o[h] = cells[i] === undefined ? '' : cells[i].trim(); });
          return o;
        });
        return { kind: 'table', data: rows };
      }
    }
    return { kind: 'text', data: t };
  }
  function firstSentence(t) { return String(t).split(/\n/)[0].slice(0, 200); }
  const num = (x) => { const v = typeof x === 'number' ? x : parseFloat(x); return Number.isFinite(v) ? v : null; };

  /* ---------- exchanges: Yahoo suffix <-> market identifier code (MIC) ---------- */

  const MIC = {
    '.AX': 'XASX', '.NZ': 'XNZE', '.L': 'XLON', '.DE': 'XETR', '.TO': 'XTSE', '.T': 'XTKS', '.HK': 'XHKG',
    '.PA': 'XPAR', '.AS': 'XAMS', '.SW': 'XSWX', '.MI': 'XMIL', '.MC': 'XMAD', '.ST': 'XSTO', '.OL': 'XOSL',
    '.CO': 'XCSE', '.HE': 'XHEL', '.SI': 'XSES', '.KS': 'XKRX', '.NS': 'XNSE', '.BO': 'XBOM', '.SA': 'BVMF',
  };
  const US_MICS = new Set(['XNGS', 'XNAS', 'XNCM', 'XNMS', 'XNYS', 'ARCX', 'BATS', 'XASE', 'IEXG', 'OTCM']);
  const SUFFIX_BY_MIC = Object.fromEntries(Object.entries(MIC).map(([s, m]) => [m, s]));
  function suffixOf(t) { const i = t.lastIndexOf('.'); return i > 0 ? t.slice(i) : ''; }
  function baseOf(t) { const s = suffixOf(t); return s ? t.slice(0, -s.length) : t; }

  /* ---------- providers ---------- */

  const PROVIDERS = [
    {
      id: 'twelvedata',
      server: 'Twelve Data',                         // the connector's display name in claude.ai
      site: 'https://twelvedata.com/pricing',
      creditsPerMinute: 8,                           // free plan; raised automatically if the plan allows more
      tools: ['get_quote', 'get_time_series', 'search_symbol', 'get_company_info', 'get_statistics', 'get_earnings', 'get_analyst_data', 'get_company_news'],
      notes: 'Free plan: US stocks and ETFs. Other exchanges need a paid plan. Daily closes are not adjusted for dividends.',
      ident(ticker) {
        const s = suffixOf(ticker);
        if (!s) return { symbol: ticker };
        return MIC[s] ? { symbol: baseOf(ticker), mic_code: MIC[s] } : { symbol: ticker };
      },
      tickerOf(symbol, mic) {
        if (!mic || US_MICS.has(mic)) return String(symbol).toUpperCase();
        return SUFFIX_BY_MIC[mic] ? String(symbol).toUpperCase() + SUFFIX_BY_MIC[mic] : null;
      },
      quote: {
        tool: 'get_quote',
        batch: 8,                                    // tickers per call (each costs a credit)
        args(tickers, p) {
          // one exchange per call: tickers outside the US go one at a time with their MIC
          if (tickers.length === 1) return p.ident(tickers[0]);
          return { symbol: tickers.join(',') };
        },
        parse(u, tickers, p) {
          const one = (o, ticker) => {
            if (!o || typeof o !== 'object') return null;
            if (o.code && o.message) return { error: new ConnectorError(/plan|upgrad/i.test(o.message) ? 'plan' : 'not_found', firstSentence(o.message)) };
            const price = num(o.close);
            if (!(price > 0)) return null;
            return {
              p: price, pc: num(o.previous_close), d: String(o.datetime || '').slice(0, 10), t: num(o.last_quote_at) || num(o.timestamp),
              cur: o.currency || '', name: o.name || '', open: o.is_market_open === true || o.is_market_open === 'true',
              low52: num(o.fifty_two_week_low ?? (o.fifty_two_week && o.fifty_two_week.low)), high52: num(o.fifty_two_week_high ?? (o.fifty_two_week && o.fifty_two_week.high)),
              avgVol: num(o.average_volume), vol: num(o.volume), ticker,
            };
          };
          const out = {};
          if (u.kind === 'table') { tickers.forEach((t, i) => { out[t] = one(u.data[i], t); }); return out; }
          if (u.kind === 'json') {
            const d = u.data;
            if (tickers.length === 1 && d.symbol) { out[tickers[0]] = one(d, tickers[0]); return out; }
            tickers.forEach((t) => { out[t] = one(d[p.ident(t).symbol] || d[t], t); });
            return out;
          }
          throw new ConnectorError('format', 'Unexpected quote answer');
        },
      },
      history: {
        tool: 'get_time_series',
        args(ticker, p, days) { return Object.assign(p.ident(ticker), { interval: '1day', outputsize: Math.min(5000, days) }); },
        parse(u) {
          const rows = u.kind === 'table' ? u.data : u.kind === 'json' && Array.isArray(u.data.values) ? u.data.values : null;
          if (!rows) throw new ConnectorError('format', 'Unexpected history answer');
          const pts = rows.map((r) => [String(r.datetime || r.date || '').slice(0, 10), num(r.close)]).filter(([d, c]) => /^\d{4}-\d{2}-\d{2}$/.test(d) && c > 0);
          pts.sort((a, b) => (a[0] < b[0] ? -1 : 1));
          const dates = [], close = [];
          for (const [d, c] of pts) { if (dates[dates.length - 1] === d) close[close.length - 1] = c; else { dates.push(d); close.push(c); } }
          return { dates, close };
        },
      },
      search: {
        tool: 'search_symbol',
        args(text) { return { symbol: text, outputsize: 12 }; },
        parse(u, p) {
          const arr = u.kind === 'json' ? (Array.isArray(u.data) ? u.data : u.data.data || []) : u.kind === 'table' ? u.data : [];
          return arr.map((r) => ({
            ticker: p.tickerOf(r.symbol, r.mic_code), symbol: r.symbol, name: r.instrument_name || r.name || r.symbol,
            exchange: r.exchange || '', country: r.country || '', currency: r.currency || '', type: r.instrument_type || '',
          })).filter((r) => r.ticker);
        },
      },
      details: {
        profile: { tool: 'get_company_info', args: (t, p) => Object.assign(p.ident(t), { data_type: 'profile' }), parse: (u) => {
          const o = u.kind === 'json' ? u.data : (u.data && u.data[0]) || {};
          return { name: o.name, sector: o.sector, industry: o.industry, employees: num(o.employees), website: o.website, description: o.description, ceo: o.CEO || o.ceo, country: o.country };
        } },
        stats: { tool: 'get_statistics', args: (t, p) => p.ident(t), parse: (u) => {
          const s = (u.kind === 'json' && u.data.statistics) || {};
          const v = s.valuations_metrics || {}, f = s.financials || {}, inc = f.income_statement || {}, ps = s.stock_price_summary || {}, dv = s.dividends_and_splits || {}, st = s.stock_statistics || {};
          return {
            marketCap: num(v.market_capitalization), pe: num(v.trailing_pe), forwardPe: num(v.forward_pe), ps: num(v.price_to_sales_ttm), pb: num(v.price_to_book_mrq),
            profitMargin: num(f.profit_margin), roe: num(f.return_on_equity_ttm), revenueGrowth: num(inc.quarterly_revenue_growth), earningsGrowth: num(inc.quarterly_earnings_growth_yoy),
            beta: num(ps.beta), ma50: num(ps.day_50_ma), ma200: num(ps.day_200_ma), low52: num(ps.fifty_two_week_low), high52: num(ps.fifty_two_week_high),
            divYield: num(dv.forward_annual_dividend_yield), exDividend: dv.ex_dividend_date || null, shortOfFloat: num(st.short_percent_of_shares_outstanding),
          };
        } },
        earnings: { tool: 'get_earnings', args: (t, p) => p.ident(t), parse: (u) => {
          // past results only; the next date is estimated from the usual gap between reports
          const d = u.kind === 'json' ? u.data : { earnings: u.data };
          const rows = (Array.isArray(d) ? d : d.earnings || d.data || []).map((r) => ({
            date: String(r.date || r.datetime || '').slice(0, 10), time: r.time || '', estimate: num(r.eps_estimate), actual: num(r.eps_actual), surprise: num(r.surprise_prc ?? r.surprise_percent),
          })).filter((r) => /^\d{4}-\d{2}-\d{2}$/.test(r.date)).sort((a, b) => (a.date < b.date ? -1 : 1));
          const today = new Date().toISOString().slice(0, 10);
          const past = rows.filter((r) => r.date <= today);
          let next = rows.find((r) => r.date > today) || null;
          let estimated = false;
          if (!next && past.length >= 2) {
            const gaps = [];
            for (let i = 1; i < past.length; i++) gaps.push((Date.parse(past[i].date) - Date.parse(past[i - 1].date)) / 864e5);
            const gap = gaps.slice(-4).reduce((a, b) => a + b, 0) / Math.min(4, gaps.length);
            if (gap > 50 && gap < 200) {
              let t = Date.parse(past[past.length - 1].date) + gap * 864e5;
              while (t < Date.now()) t += gap * 864e5;
              next = { date: new Date(t).toISOString().slice(0, 10), time: past[past.length - 1].time };
              estimated = true;
            }
          }
          return { next, estimated, past: past.slice(-4).reverse() };
        } },
        analyst: { tool: 'get_analyst_data', args: (t, p) => Object.assign(p.ident(t), { data_type: 'ratings' }), parse: (u) => {
          // each firm's latest rating in the last six months, sorted into buy / hold / sell
          const list = (u.kind === 'json' && Array.isArray(u.data.ratings)) ? u.data.ratings : u.kind === 'table' ? u.data : [];
          const since = new Date(Date.now() - 183 * 864e5).toISOString().slice(0, 10);
          const latest = new Map();
          for (const r of list) {
            const date = String(r.date || '').slice(0, 10);
            if (!r.firm || date < since) continue;
            const prev = latest.get(r.firm);
            if (!prev || prev.date < date) latest.set(r.firm, { date, rating: String(r.rating_current || ''), change: String(r.rating_change || '') });
          }
          const bucket = (x) => (/strong buy|buy|outperform|overweight|accumulate|positive/i.test(x) ? 'buy' : /sell|underperform|underweight|reduce|negative/i.test(x) ? 'sell' : /hold|neutral|equal|market perform|sector perform|peer perform|in-line/i.test(x) ? 'hold' : null);
          const counts = { buy: 0, hold: 0, sell: 0 };
          for (const v of latest.values()) { const b = bucket(v.rating); if (b) counts[b]++; }
          const recent = [...latest.entries()].sort((a, b) => (a[1].date < b[1].date ? 1 : -1)).slice(0, 4).map(([firm, v]) => ({ firm, date: v.date, rating: v.rating, change: v.change }));
          return { buy: counts.buy, hold: counts.hold, sell: counts.sell, firms: latest.size, recent };
        } },
        news: { tool: 'get_company_news', args: (t, p) => Object.assign(p.ident(t), { outputsize: 5 }), parse: (u) => {
          const d = u.data;
          const arr = Array.isArray(d) ? d : (d && (d.press_releases || d.data || d.news || d.results)) || [];
          return arr.map((r) => ({ title: String(r.title || r.headline || '').slice(0, 220), date: String(r.datetime || r.date || '').slice(0, 10), source: String(r.source || '').slice(0, 80), url: /^https:\/\//.test(r.url || '') ? r.url : '' }))
            .filter((r) => r.title).slice(0, 5);
        } },
      },
    },
  ];

  function flatten(o, pre, out) {
    out = out || {};
    if (o && typeof o === 'object' && !Array.isArray(o)) for (const [k, v] of Object.entries(o)) {
      const key = pre ? pre + '_' + k : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out); else out[key] = v;
    }
    return out;
  }

  /* ---------- runtime: one active provider, a credit meter, caching ---------- */

  function create(mcp, opts) {
    const o = Object.assign({ onStatus: () => {}, onWait: () => {} }, opts || {});
    let provider = null;
    let status = { state: 'checking' };
    const used = [];                                 // timestamps of credits spent in the last minute
    let waitUntil = 0;                               // when a waiting request will go ahead
    let queue = Promise.resolve();
    const setStatus = (s) => { status = Object.assign({ provider: provider && provider.server }, s); o.onStatus(status); };

    async function detect() {
      if (!mcp) { setStatus({ state: 'unavailable' }); return status; }
      let listed;
      try { listed = await mcp.listTools(); } catch (e) { setStatus({ state: e && e.code === 'held_export' ? 'blocked' : 'unavailable', message: e && e.message }); return status; }
      const servers = (listed && listed.servers) || [];
      for (const p of PROVIDERS) {
        const s = servers.find((x) => x.server === p.server);
        if (!s) continue;
        provider = p;
        if (s.authStatus === 'needs_reauth') { setStatus({ state: 'reauth' }); return status; }
        if (!s.tools || !s.tools.length) { setStatus({ state: 'not_connected' }); return status; }
        setStatus({ state: s.authStatus === 'connected' ? 'ready' : 'ask' });
        return status;
      }
      provider = PROVIDERS[0];
      setStatus({ state: 'not_connected' });
      return status;
    }

    // spend `credits`, waiting if the plan's per-minute limit would be passed
    async function meter(credits) {
      const limit = provider.creditsPerMinute;
      for (;;) {
        const now = Date.now();
        while (used.length && now - used[0] > 61000) used.shift();
        if (used.length + credits <= limit) { for (let i = 0; i < credits; i++) used.push(now); waitUntil = 0; o.onWait(0); return; }
        const wait = Math.max(500, 61000 - (now - used[0]));
        waitUntil = now + wait;
        o.onWait(wait);                              // tell the page it is waiting for the plan's per-minute limit
        await new Promise((r) => setTimeout(r, wait));
      }
    }

    function call(tool, input, credits, cacheMs) {
      // one call at a time keeps the meter honest
      const run = async () => {
        if (!provider) throw new ConnectorError('not_connected', 'No connector');
        await meter(credits);
        let res;
        try {
          res = await mcp.callTool(provider.server, tool, input, cacheMs ? { cache: { staleTime: cacheMs, gcTime: Math.max(cacheMs, 300000) } } : undefined);
        } catch (e) {
          const code = e && e.code;
          const map = { server_not_connected: 'not_connected', selection_required: 'not_connected', needs_reauth: 'reauth', not_in_manifest: 'denied', blocked_by_policy: 'denied', approval_required: 'denied', server_unavailable: 'unavailable', tool_error: 'error' };
          const err = new ConnectorError(map[code] || 'error', (e && e.message) || 'Connector call failed', { mcpCode: code });
          if (err.code === 'not_connected' || err.code === 'reauth' || err.code === 'denied') setStatus({ state: err.code });
          throw err;
        }
        if (status.state !== 'ready') setStatus({ state: 'ready' });
        return unwrap(res && res.payload !== undefined ? res.payload : res);
      };
      const p = queue.then(run, run);
      queue = p.catch(() => {});
      return p;
    }

    async function quotes(tickers) {
      const out = {};
      const us = tickers.filter((t) => !suffixOf(t));
      const other = tickers.filter((t) => suffixOf(t));
      const groups = [];
      for (let i = 0; i < us.length; i += provider.quote.batch) groups.push(us.slice(i, i + provider.quote.batch));
      other.forEach((t) => groups.push([t]));
      for (const g of groups) {
        try {
          const u = await call(provider.quote.tool, provider.quote.args(g, provider), g.length, 60000);
          Object.assign(out, provider.quote.parse(u, g, provider));
        } catch (e) {
          if (e.code === 'not_connected' || e.code === 'reauth' || e.code === 'denied') throw e;
          g.forEach((t) => { out[t] = { error: e }; });
        }
      }
      return out;
    }

    async function history(ticker, days) {
      const u = await call(provider.history.tool, provider.history.args(ticker, provider, days || 2520), 1, 12 * 3600000);
      return provider.history.parse(u);
    }

    async function search(text) {
      const u = await call(provider.search.tool, provider.search.args(text), 1, 24 * 3600000);
      return provider.search.parse(u, provider);
    }

    async function details(ticker, parts) {
      const out = {};
      for (const k of parts || Object.keys(provider.details)) {
        const d = provider.details[k];
        try { out[k] = d.parse(await call(d.tool, d.args(ticker, provider), 1, k === 'news' ? 3600000 : 24 * 3600000)); } catch (e) {
          if (e.code === 'not_connected' || e.code === 'reauth' || e.code === 'denied') throw e;
          out[k] = { error: e };
        }
      }
      return out;
    }

    return {
      detect, quotes, history, search, details,
      get status() { return status; },
      get provider() { return provider; },
      get waitingMs() { return Math.max(0, waitUntil - Date.now()); },
      get creditsThisMinute() { const now = Date.now(); return used.filter((t) => now - t <= 61000).length; },
    };
  }

  /* The capabilities.mcp declaration to publish the page with. */
  function manifest() {
    return { servers: PROVIDERS.map((p) => ({ server: p.server, tools: p.tools })) };
  }

  return { PROVIDERS, MIC, ConnectorError, unwrap, create, manifest, suffixOf, baseOf };
});
