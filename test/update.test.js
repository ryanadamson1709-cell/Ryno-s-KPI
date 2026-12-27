'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const U = require('../bot/universe');
const A = require('../scripts/alpaca_update');
const { createAlpaca } = require('../bot/broker/alpaca');
const { createServer } = require('../server');

/* New York times as instants (December: UTC-5) */
const ny = (day, hhmm) => Date.parse(`${day}T${hhmm}:00-05:00`);

/* ---------- a small S&P 500 file in the format scripts/fetch_universe.py writes ---------- */
function tradingDays(end, n) {
  const out = [];
  let t = Date.parse(end + 'T00:00:00Z');
  while (out.length < n) {
    const d = new Date(t);
    if (d.getUTCDay() % 6) out.unshift(d.toISOString().slice(0, 10));
    t -= 864e5;
  }
  return out;
}
function pack(closes) {
  const b = Buffer.alloc(2 * (closes.length - 1));
  for (let i = 1; i < closes.length; i++) b.writeInt16LE(Math.round(Math.log(closes[i] / closes[i - 1]) * 1e4), 2 * (i - 1));
  return b.toString('base64');
}
function makeUniverse(cal) {
  const gaps = cal.slice(1).map((d, i) => Math.round((Date.parse(d) - Date.parse(cal[i])) / 864e5));
  const walk = (start, k) => cal.map((_, i) => start * Math.exp(0.0004 * i + 0.01 * Math.sin(i * k)));
  const entry = (closes, extra) => {
    const r = pack(closes);
    const back = Array.from(require('../engine').unpackCloses(r, closes[closes.length - 1]));
    return Object.assign({ o: 0, l: Number(back[back.length - 1].toPrecision(6)), r }, extra);
  };
  return {
    updated: '2026-12-15 06:00 UTC', source: 'Yahoo Finance', format: 'test',
    calendar: { start: cal[0], gaps }, market: 'SPY',
    sectors: [{ name: 'Technology', gics: 'Information Technology', fund: 'XLK' }],
    funds: { SPY: entry(walk(400, 0.3), { n: 'SPY' }), XLK: entry(walk(200, 0.5), { n: 'XLK' }) },
    shares: {
      AAA: entry(walk(50, 0.7), { n: 'Alpha', s: 0, i: 'x' }),
      'BRK.B': entry(walk(400, 0.9), { n: 'Berkshire', s: 0, i: 'y' }),
      GONE: entry(walk(30, 1.1), { n: 'Gone', s: 0, i: 'z' }),
    },
    errors: {},
  };
}

test('a quote has the finished days plus today so far while the market is open', () => {
  const bars = [['2026-12-14', 100], ['2026-12-15', 101], ['2026-12-16', 101.2]];
  const snap = { trade: { p: 102.5, t: '2026-12-16T15:59:00Z' }, day: { d: '2026-12-16', c: 102.4 }, prev: { d: '2026-12-15', c: 101 } };
  const open = A.makeQuote(bars, snap, A.finalDays(ny('2026-12-16', '11:00')));
  assert.equal(open.d, '2026-12-16');
  assert.equal(open.p, 102.5);
  assert.equal(open.pc, 101);
  assert.deepEqual(open.bars, [['2026-12-14', 100], ['2026-12-15', 101], ['2026-12-16', 102.5]]);
  // after the close the day's bar is final and is the price
  const closed = A.makeQuote(bars, snap, A.finalDays(ny('2026-12-16', '17:00')));
  assert.equal(closed.p, 101.2);
  assert.equal(closed.pc, 101);
  assert.deepEqual(closed.bars.map((b) => b[0]), ['2026-12-14', '2026-12-15', '2026-12-16']);
  // before the open: yesterday's close
  const early = A.makeQuote(bars.slice(0, 2), { trade: { p: 100.9, t: '2026-12-15T21:00:00Z' }, day: { d: '2026-12-15', c: 101 } }, A.finalDays(ny('2026-12-16', '08:00')));
  assert.equal(early.p, 101);
  assert.equal(early.d, '2026-12-15');
  assert.equal(A.makeQuote([], null, A.finalDays(ny('2026-12-16', '11:00'))), null);
});

test('finished days are added to the S&P 500 file and line up with Alpaca\'s prices', () => {
  const cal = tradingDays('2026-12-14', 300);
  const raw = makeUniverse(cal);
  const before = U.decodeUniverse(raw);
  const aaa = before.bySym.get('AAA').close;
  const last = aaa[aaa.length - 1];
  // Alpaca's adjusted prices sit on another scale (a dividend since): only the day-to-day moves matter
  const k = 0.98;
  const bars = {
    SPY: [['2026-12-11', 1], ['2026-12-14', 2], ['2026-12-15', 2.02], ['2026-12-16', 2.04], ['2026-12-17', 2.05]],
    XLK: [['2026-12-14', 10], ['2026-12-15', 10.1], ['2026-12-16', 10.2]],
    AAA: [['2026-12-14', last * k], ['2026-12-15', last * k * 1.05], ['2026-12-16', last * k * 1.05 * 0.9]],
    'BRK.B': [['2026-12-12', 400], ['2026-12-15', 404]],
  };
  const isFinal = A.finalDays(ny('2026-12-17', '12:00')).isFinal;
  const r = A.appendUniverse(raw, bars, isFinal, Date.parse('2026-12-17T17:00:00Z'));
  assert.equal(r.added, 2);
  assert.equal(r.lastDay, '2026-12-16');
  assert.equal(raw.calendar.gaps.length, 299, 'the original is left alone');
  const after = U.decodeUniverse(r.doc);
  assert.equal(after.lastDay, '2026-12-16');
  assert.equal(after.updated, '2026-12-17 17:00 UTC');
  const a2 = after.bySym.get('AAA').close;
  assert.equal(a2.length, aaa.length + 2);
  assert.ok(Math.abs(a2[a2.length - 1] - last * k * 1.05 * 0.9) < 1e-3, 'the last close is Alpaca\'s');
  assert.ok(Math.abs(a2[a2.length - 2] / a2[a2.length - 3] - 1.05) < 2e-4, 'the new days keep their moves');
  assert.ok(Math.abs(a2[100] / a2[99] - aaa[100] / aaa[99]) < 1e-9, 'the old moves are unchanged');
  assert.equal(r.doc.shares.AAA.stale, undefined);
  // a share with a price on one new day only, and one with none, carry their close and are marked
  assert.equal(r.doc.shares['BRK.B'].stale, '2026-12-15');
  assert.equal(r.doc.shares.GONE.stale, '2026-12-14');
  const g = after.bySym.get('GONE').close;
  assert.equal(g[g.length - 1], g[g.length - 3]);
  assert.deepEqual(r.stale.sort(), ['BRK.B', 'GONE']);
  assert.match(r.doc.source, /Alpaca/);
  // nothing new: nothing changes
  assert.equal(A.appendUniverse(r.doc, bars, isFinal).added, 0);
});

test('dailyBars pages through the results and falls back to the IEX feed', async () => {
  const calls = [];
  const f = async (url) => {
    calls.push(url);
    const u = new URL(url);
    const reply = (status, body) => ({ ok: status < 300, status, text: async () => JSON.stringify(body) });
    if (u.searchParams.get('feed') === 'sip') return reply(403, { message: 'subscription does not permit querying recent SIP data' });
    if (!u.searchParams.get('page_token')) return reply(200, { bars: { AAPL: [{ t: '2026-12-15T05:00:00Z', c: '201.5' }] }, next_page_token: 'p2' });
    return reply(200, { bars: { AAPL: [{ t: '2026-12-16T05:00:00Z', c: 203 }, { t: '2026-12-14T05:00:00Z', c: 200 }], 'BRK.B': [{ t: '2026-12-16T05:00:00Z', c: 480 }] }, next_page_token: null });
  };
  const a = createAlpaca({ keyId: 'k', secret: 's', fetchImpl: f, sleep: async () => {} });
  const r = await a.dailyBars(['AAPL', 'BRK.B'], '2026-12-04', '2026-12-16T20:00:00Z');
  assert.equal(r.feed, 'iex');
  assert.deepEqual(r.bars.AAPL, [['2026-12-14', 200], ['2026-12-15', 201.5], ['2026-12-16', 203]]);
  assert.deepEqual(r.bars['BRK.B'], [['2026-12-16', 480]]);
  assert.equal(calls.length, 3);
  assert.equal(new URL(calls[0]).searchParams.get('adjustment'), 'all');

  const snapF = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ AAPL: { latestTrade: { p: 204.1, t: '2026-12-17T15:00:00Z' }, dailyBar: { t: '2026-12-17T05:00:00Z', c: 204 }, prevDailyBar: { t: '2026-12-16T05:00:00Z', c: 203 } } }) });
  const s = await createAlpaca({ keyId: 'k', secret: 's', fetchImpl: snapF }).snapshots(['AAPL', 'MSFT']);
  assert.deepEqual(s.AAPL, { trade: { p: 204.1, t: '2026-12-17T15:00:00Z' }, day: { d: '2026-12-17', c: 204 }, prev: { d: '2026-12-16', c: 203 } });
  assert.equal(s.MSFT, undefined);
});

function tempSite() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'so-upd-'));
  fs.mkdirSync(path.join(dir, 'data'));
  const cal = tradingDays('2026-12-14', 300);
  const prices = { updated: 'x', shares: { AAPL: { name: 'Apple', currency: 'USD', close: [190, 199, 200], start: '2026-12-10', gaps: [1, 3] }, 'BRK-B': { name: 'Berkshire', currency: 'USD', close: [470, 472, 475], start: '2026-12-10', gaps: [1, 3] } }, fx: { base: 'USD', usdPer: { USD: 1, AUD: 0.64 } } };
  fs.writeFileSync(path.join(dir, 'data', 'prices.js'), `/* test */\nwindow.SHARE_DATA = ${JSON.stringify(prices)};\n(function(){})();\n`);
  fs.writeFileSync(path.join(dir, 'data', 'universe.json'), JSON.stringify(makeUniverse(cal)));
  return {
    dir,
    files: { prices: path.join(dir, 'data', 'prices.js'), universe: path.join(dir, 'data', 'universe.json'), live: path.join(dir, 'data', 'live.json'), extra: path.join(dir, 'data', 'extra') },
  };
}
function fakeAlpaca(asked) {
  const series = (p) => [['2026-12-11', p], ['2026-12-14', p * 1.01], ['2026-12-15', p * 1.02], ['2026-12-16', p * 1.03], ['2026-12-17', p * 1.031]];
  return {
    async dailyBars(symbols, start, end) {
      asked.push({ symbols, start, end });
      const bars = {};
      for (const s of symbols) if (s !== 'GONE') bars[s] = series(s === 'BRK.B' ? 480 : 100);
      return { bars, feed: 'sip' };
    },
    async snapshots(symbols) {
      const out = {};
      for (const s of symbols) if (s !== 'GONE') out[s] = { trade: { p: 105, t: '2026-12-17T16:00:00Z' }, day: { d: '2026-12-17', c: 104.9 }, prev: { d: '2026-12-16', c: 103 } };
      return out;
    },
  };
}

test('update writes live.json for the page and extends the S&P 500 file', async () => {
  const site = tempSite();
  const asked = [];
  const { summary, live } = await A.update({ files: site.files, alpaca: fakeAlpaca(asked), now: ny('2026-12-17', '11:00'), skipFx: true });
  // BRK-B on the page is BRK.B at Alpaca
  assert.ok(asked[0].symbols.includes('BRK.B'));
  assert.ok(!asked[0].symbols.includes('BRK-B'));
  assert.equal(asked[0].start, '2026-12-04');
  assert.equal(asked[0].end, '2026-12-17T15:44:00Z');
  const file = JSON.parse(fs.readFileSync(site.files.live, 'utf8'));
  assert.deepEqual(file, live);
  assert.equal(live.quotes.AAPL.p, 105);
  assert.equal(live.quotes.AAPL.d, '2026-12-17');
  assert.equal(live.quotes['BRK-B'].bars[0][0], '2026-12-11');
  assert.ok(live.quotes.AAA && live.quotes.SPY, 'S&P 500 shares are in it too, for positions in them');
  assert.ok(live.errors.GONE);
  assert.equal(summary.sessionOpen, true);
  assert.equal(summary.universe.added, 2);
  assert.equal(summary.universe.lastDay, '2026-12-16');
  assert.equal(U.load(site.files.universe).lastDay, '2026-12-16');
  // asking again adds nothing more to the S&P 500 file
  const again = await A.update({ files: site.files, alpaca: fakeAlpaca([]), now: ny('2026-12-17', '11:05'), skipFx: true });
  assert.equal(again.summary.universe.added, 0);
});

test('update says plainly when Alpaca turns the keys down', async () => {
  const site = tempSite();
  const err = Object.assign(new Error('Alpaca said 401: unauthorized.'), { status: 401 });
  const alpaca = { dailyBars: async () => { throw err; }, snapshots: async () => ({}) };
  await assert.rejects(A.update({ files: site.files, alpaca, now: ny('2026-12-17', '11:00'), skipFx: true }), (e) => e.code === 'BAD_KEYS' && /bot\/\.env/.test(e.message));
  assert.equal(fs.existsSync(site.files.live), false, 'nothing is written');
});

/* ---------- the local server ---------- */
function request(port, opts, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(Object.assign({ host: '127.0.0.1', port }, opts), (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('the server serves only the site, and only its own page can ask for an update', async () => {
  let updates = 0;
  let keys = true;
  const root = tempSite().dir;
  for (const f of ['index.html', 'engine.js', 'config.js']) fs.copyFileSync(path.join(__dirname, '..', f), path.join(root, f));
  fs.mkdirSync(path.join(root, 'vendor'));
  fs.writeFileSync(path.join(root, 'vendor', 'supabase-js-2.120.0.js'), '/* supabase-js */');
  fs.writeFileSync(path.join(root, 'vendor', 'other.js'), '/* not the site */');
  fs.mkdirSync(path.join(root, 'bot'));
  fs.writeFileSync(path.join(root, 'bot', '.env'), 'APCA_API_SECRET_KEY=secret\n');
  const server = createServer({ root, hasKeys: () => keys, update: async () => { updates++; return { summary: { shares: 3, latestDay: '2026-12-17', universe: { added: 1 } }, live: { updated: 'now', quotes: {} } }; } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const H = { Host: `localhost:${port}` };
  try {
    const home = await request(port, { path: '/', headers: H });
    assert.equal(home.status, 200);
    assert.match(home.headers['content-type'], /text\/html/);
    assert.equal((await request(port, { path: '/engine.js', headers: H })).status, 200);
    assert.equal((await request(port, { path: '/data/live.json', headers: H })).status, 204, 'no live prices yet');
    // the Supabase project's public settings and supabase-js, for signing in on the website
    assert.equal((await request(port, { path: '/config.js', headers: H })).status, 200);
    assert.equal((await request(port, { path: '/vendor/supabase-js-2.120.0.js', headers: H })).status, 200);
    for (const p of ['/vendor/other.js', '/supabase/functions/update-prices/index.ts', '/bot/.env', '/bot/.env.example', '/bot/state/records.json', '/../bot/.env', '/%2e%2e/bot/.env', '/data/../bot/.env', '/package.json', '/.git/config', '/server.js']) {
      assert.equal((await request(port, { path: p, headers: H })).status, 404, p);
    }
    // a page elsewhere, through a look-alike address
    assert.equal((await request(port, { path: '/', headers: { Host: 'evil.example:' + port } })).status, 403);
    const st = JSON.parse((await request(port, { path: '/api/status', headers: H })).body);
    assert.deepEqual(st, { app: 'share-odds', alpaca: true, running: false, last: null });
    // updates need POST, the page's own header and no other site's origin
    assert.equal((await request(port, { path: '/api/update', headers: H })).status, 405);
    assert.equal((await request(port, { path: '/api/update', method: 'POST', headers: H })).status, 403);
    assert.equal((await request(port, { path: '/api/update', method: 'POST', headers: Object.assign({ 'X-Share-Odds': 'update', Origin: 'https://evil.example' }, H) })).status, 403);
    const ok = await request(port, { path: '/api/update', method: 'POST', headers: Object.assign({ 'X-Share-Odds': 'update', Origin: `http://localhost:${port}` }, H) });
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(ok.body).summary.latestDay, '2026-12-17');
    assert.equal(updates, 1);
    keys = false;
    const no = await request(port, { path: '/api/update', method: 'POST', headers: Object.assign({ 'X-Share-Odds': 'update' }, H) });
    assert.equal(no.status, 400);
    assert.equal(JSON.parse(no.body).code, 'NO_KEYS');
    assert.equal(updates, 1);
  } finally {
    server.close();
  }
});
