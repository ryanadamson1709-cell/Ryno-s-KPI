#!/usr/bin/env node
'use strict';
/*
 * Runs Share Odds on your computer.
 *
 *   npm run app                 then open http://localhost:8000
 *   PORT=8080 npm run app       on another port
 *
 * With your Alpaca keys in bot/.env, the page shows an "Update" button. It asks this server to
 * download the latest prices from Alpaca (scripts/alpaca_update.js), then re-runs the odds. The
 * keys stay here: the browser never sees them.
 *
 * Only this computer can open it (it listens on 127.0.0.1), and it serves only the site's own
 * files, never bot/.env or the bot's records.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { ROOT, loadKeys } = require('./bot/config');

const SERVE = /^(index\.html|engine\.js|connectors\.js|config\.js|vendor\/supabase-js-[0-9.]+\.js|data\/(prices\.js|universe\.json|live\.json)|research\/[A-Za-z0-9_\-]+\.(md|html|svg|png))$/;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

function createServer(opts) {
  const o = Object.assign({
    root: ROOT,
    hasKeys: () => { const k = loadKeys(); return Boolean(k.keyId && k.secret); },
    update: () => require('./scripts/alpaca_update').update(),
    log: () => {},
  }, opts || {});
  let running = null;
  let last = null;

  return http.createServer(async (req, res) => {
    const head = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
    const send = (code, body, type, extra) => {
      res.writeHead(code, Object.assign({ 'Content-Type': type || 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }, head, extra || {}));
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    const json = (code, obj) => send(code, JSON.stringify(obj), 'application/json; charset=utf-8');

    // a web page elsewhere can't reach this server through a look-alike address
    if (!LOCAL.test(String(req.headers.host || ''))) return send(403, 'Forbidden');
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch (e) { return send(400, 'Bad request'); }

    if (url.pathname === '/api/status') {
      if (req.method !== 'GET') return json(405, { error: 'GET only' });
      return json(200, { app: 'share-odds', alpaca: o.hasKeys(), running: Boolean(running), last });
    }
    if (url.pathname === '/api/update') {
      if (req.method !== 'POST') return json(405, { error: 'POST only' });
      // only this site's own page may ask: other sites can't send this header without permission
      const origin = req.headers.origin;
      if ((origin && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)) || req.headers['x-share-odds'] !== 'update') {
        return json(403, { error: 'Only the Share Odds page on this computer can ask for an update.' });
      }
      if (!o.hasKeys()) return json(400, { error: 'No Alpaca keys yet. Put APCA_API_KEY_ID and APCA_API_SECRET_KEY in bot/.env (see bot/.env.example). Paper-account keys work.', code: 'NO_KEYS' });
      if (!running) {
        o.log('Updating prices from Alpaca…');
        running = Promise.resolve().then(o.update).finally(() => { running = null; });
      }
      try {
        const r = await running;
        last = r.summary;
        o.log(`Updated: ${r.summary.shares} shares, prices to ${r.summary.latestDay}${r.summary.universe.added ? `, S&P 500 file +${r.summary.universe.added} day(s)` : ''}.`);
        return json(200, r);
      } catch (e) {
        o.log('Update failed: ' + e.message);
        return json(e.code === 'NO_KEYS' ? 400 : 502, { error: e.message, code: e.code || null });
      }
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'Method not allowed');
    let rel;
    try { rel = decodeURIComponent(url.pathname).replace(/^\/+/, ''); } catch (e) { return send(400, 'Bad request'); }
    if (rel === '' || rel === 'research/') rel = rel + 'index.html';
    if (rel === 'research/index.html') rel = 'research/README.md';
    if (!SERVE.test(rel)) return send(404, 'Not found');
    fs.readFile(path.join(o.root, rel), (err, buf) => {
      // the page checks for live prices every minute: before the first update there are none yet
      if (err && rel === 'data/live.json') return send(204, '');
      if (err) return send(404, 'Not found');
      send(200, buf, TYPES[path.extname(rel)] || 'application/octet-stream');
    });
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 8000;
  const server = createServer({ log: (m) => console.log(`[${new Date().toLocaleTimeString()}] ${m}`) });
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. Try another: PORT=8080 npm run app` : e.message);
    process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    const k = loadKeys();
    console.log(`Share Odds is running at http://localhost:${port}`);
    console.log(k.keyId && k.secret
      ? 'Alpaca keys found: the Update button downloads the latest prices from Alpaca.'
      : 'No Alpaca keys yet: put them in bot/.env (see bot/.env.example) and the Update button will use them.');
    if (!fs.existsSync(path.join(ROOT, 'data', 'universe.json'))) console.log('The US scan and the portfolio builder need the S&P 500 prices once: npm run fetch:scan');
    console.log('Press Ctrl+C to stop.');
  });
}

module.exports = { createServer, SERVE };
