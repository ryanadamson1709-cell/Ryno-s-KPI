'use strict';
/*
 * The S&P 500 prices the site's US scan uses (data/universe.json, written by
 * scripts/fetch_universe.py from Yahoo Finance), decoded the same way the page does.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const E = require('../engine');
const { ROOT } = require('./config');

const FILE = path.join(ROOT, 'data', 'universe.json');

function decodeDates(start, gaps) {
  let t = Date.parse(start + 'T00:00:00Z');
  const out = [start];
  for (const g of gaps) { t += g * 864e5; out.push(new Date(t).toISOString().slice(0, 10)); }
  return out;
}

function decodeUniverse(d) {
  const cal = decodeDates(String(d.calendar.start), d.calendar.gaps);
  const mk = (sym, e) => {
    if (typeof e.r !== 'string' || !(e.l > 0) || !Number.isInteger(e.o)) return null;
    const close = Array.from(E.unpackCloses(e.r, e.l));
    if (e.o + close.length !== cal.length) return null;
    return { symbol: sym, name: String(e.n || sym), close, dates: cal.slice(e.o) };
  };
  const sectors = (Array.isArray(d.sectors) ? d.sectors : []).map((s, i) => ({ i, name: String(s.name), fund: String(s.fund) }));
  const funds = {};
  for (const [sym, e] of Object.entries(d.funds || {})) { const f = mk(sym, e); if (f) funds[sym] = f; }
  const shares = [];
  for (const [sym, e] of Object.entries(d.shares || {})) {
    if (!/^[A-Z0-9][A-Z0-9.\-]{0,9}$/.test(sym) || !sectors[e.s]) continue;
    const s = mk(sym, e);
    if (s) shares.push(Object.assign(s, { sector: e.s, sectorName: sectors[e.s].name, industry: String(e.i || '') }));
  }
  const market = funds[String(d.market)] || funds.SPY;
  if (!market || !shares.length) throw new Error('the S&P 500 file has no usable prices');
  return {
    updated: String(d.updated || ''),
    lastDay: cal[cal.length - 1],
    market,
    sectors,
    funds,
    shares,
    bySym: new Map(shares.map((s) => [s.symbol, s])),
  };
}

function load(file) {
  const f = file || FILE;
  if (!fs.existsSync(f)) {
    const e = new Error('data/universe.json is missing. Run: npm run fetch:scan');
    e.code = 'MISSING';
    throw e;
  }
  return decodeUniverse(JSON.parse(fs.readFileSync(f, 'utf8')));
}

function ageHours(file) {
  const f = file || FILE;
  if (!fs.existsSync(f)) return Infinity;
  return (Date.now() - fs.statSync(f).mtimeMs) / 36e5;
}

/* Downloads fresh prices with the site's own script. Needs Python 3 (no extra packages). */
function refresh(log) {
  const tries = process.env.PYTHON ? [process.env.PYTHON] : process.platform === 'win32' ? ['py', 'python'] : ['python3', 'python'];
  for (const py of tries) {
    if (log) log(`Downloading 10 years of S&P 500 prices (${py} scripts/fetch_universe.py)…`);
    const r = spawnSync(py, [path.join('scripts', 'fetch_universe.py')], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 15 * 60e3 });
    if (r.error && r.error.code === 'ENOENT') continue;
    if (r.status === 0) return { ok: true };
    return { ok: false, error: (r.stderr || r.stdout || String(r.error || 'failed')).trim().split('\n').slice(-3).join(' ') };
  }
  return { ok: false, error: 'Python 3 was not found. Install it from python.org, or set PYTHON to its path.' };
}

module.exports = { FILE, decodeDates, decodeUniverse, load, ageHours, refresh };
