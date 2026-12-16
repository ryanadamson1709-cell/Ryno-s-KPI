'use strict';
/*
 * Settings: your limits (bot/limits.json) and your Alpaca keys (bot/.env or the environment).
 * The bot reads both and never writes either.
 */
const fs = require('fs');
const path = require('path');

const BOT_DIR = __dirname;
const ROOT = path.join(__dirname, '..');
const HOLDS = { '1m': 21, '3m': 63, '6m': 126, '1y': 252 };

// Every limit, with its default and allowed range. Percentages are written as percent (5 = 5%).
const SPEC = {
  account:                 { def: 'paper', one: ['paper', 'live'] },
  approval:                { def: 'ask', one: ['ask', 'auto'] },
  hold:                    { def: '3m' },
  learnFromYears:          { def: 10, min: 2, max: 10 },
  minChancePct:            { def: 60, min: 50, max: 99 },
  minBeatPct:              { def: 50, min: 0, max: 99 },
  portfolioSize:           { def: 10, min: 1, max: 30, int: true },
  investPct:               { def: 90, min: 1, max: 100 },
  weighting:               { def: 'equal', one: ['equal', 'volatility'] },
  maxPerHoldingPct:        { def: 20, min: 1, max: 100 },
  maxPerSector:            { def: 2, min: 1, max: 10, int: true },
  maxNewPerDay:            { def: 10, min: 1, max: 30, int: true },
  leverage:                { def: 1, min: 1, max: 2 },
  maxMarginCallPct:        { def: 5, min: 0, max: 50 },
  stopLossPct:             { def: 15, min: 0, max: 50 },
  takeProfitPct:           { def: 25, min: 0, max: 200 },
  trailingPct:             { def: 0, min: 0, max: 50 },
  exitIfChanceBelowPct:    { def: 45, min: 0, max: 90 },
  maxDailyLossPct:         { def: 3, min: 0.5, max: 20 },
  haltIfDownPct:           { def: 15, min: 1, max: 50 },
  minPrice:                { def: 5, min: 0, max: 1000 },
  maxCorrelation:          { def: 0.8, min: 0, max: 1 },
  minYearsOfPrices:        { def: 3, min: 1, max: 10 },
  entrySlippagePct:        { def: 0.3, min: 0, max: 3 },
  entryTimeoutMinutes:     { def: 30, min: 5, max: 390, int: true },
  maxPriceMovePct:         { def: 2, min: 0.2, max: 10 },
  decideMinutesBeforeClose:{ def: 30, min: 5, max: 120, int: true },
  watchEveryMinutes:       { def: 15, min: 1, max: 120, int: true },
  costPerSidePct:          { def: 0.05, min: 0, max: 2 },
  financeRatePct:          { def: 7, min: 0, max: 30 },
  paths:                   { def: 2000, min: 200, max: 20000, int: true },
  dataFeed:                { def: 'iex', one: ['iex', 'sip'] },
  exclude:                 { def: [] },
};

// Settings from the first version, before the bot built whole portfolios.
const RENAMED = { maxPositions: 'portfolioSize', maxPerTradePct: 'maxPerHoldingPct', maxInvestedPct: 'investPct' };

function holdDays(hold) {
  if (HOLDS[hold]) return HOLDS[hold];
  const n = Number(hold);
  return Number.isInteger(n) && n >= 5 && n <= 252 ? n : null;
}

/* Merges a limits object over the defaults and checks it. Throws with every problem listed. */
function checkLimits(raw) {
  const out = {};
  const problems = [];
  for (const [k, s] of Object.entries(SPEC)) {
    let v = raw && raw[k] !== undefined ? raw[k] : s.def;
    if (s.one) {
      if (!s.one.includes(v)) problems.push(`"${k}" must be one of ${s.one.map((x) => `"${x}"`).join(', ')}`);
    } else if (typeof s.def === 'number') {
      v = Number(v);
      if (!Number.isFinite(v) || v < s.min || v > s.max) problems.push(`"${k}" must be a number from ${s.min} to ${s.max}`);
      else if (s.int && !Number.isInteger(v)) problems.push(`"${k}" must be a whole number`);
    }
    out[k] = v;
  }
  if (!holdDays(out.hold)) problems.push('"hold" must be 1m, 3m, 6m, 1y or a number of trading days from 5 to 252');
  if (!Array.isArray(out.exclude)) problems.push('"exclude" must be a list of symbols, like ["TSLA", "GME"]');
  else out.exclude = out.exclude.map((s) => String(s).toUpperCase());
  if (out.leverage > 1 && !(out.stopLossPct > 0)) problems.push('with "leverage" above 1, "stopLossPct" must be set');
  if (out.takeProfitPct > 0 && out.takeProfitPct < out.entrySlippagePct + 1) problems.push('"takeProfitPct" must be at least 1 point above "entrySlippagePct", or 0 for none');
  if (out.stopLossPct > 0 && out.stopLossPct < 1) problems.push('"stopLossPct" must be at least 1, or 0 for none');
  for (const k of Object.keys(raw || {})) {
    if (RENAMED[k]) problems.push(`"${k}" is now "${RENAMED[k]}" (the bot builds a whole portfolio now; see bot/README.md)`);
    else if (!SPEC[k] && !k.startsWith('_')) problems.push(`unknown limit "${k}" (check the spelling)`);
  }
  if (problems.length) {
    const e = new Error('bot/limits.json has problems:\n  - ' + problems.join('\n  - '));
    e.problems = problems;
    throw e;
  }
  out.holdDays = holdDays(out.hold);
  return out;
}

function loadLimits(file) {
  const f = file || path.join(BOT_DIR, 'limits.json');
  let raw = {};
  if (fs.existsSync(f)) {
    try { raw = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { throw new Error(`${f} isn't valid JSON: ${e.message}`); }
  }
  return checkLimits(raw);
}

/* KEY=value lines; blank lines and # comments are skipped. Quotes around a value are removed. */
function readEnvFile(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v[v.length - 1] === v[0]) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/* Alpaca keys: the environment wins over bot/.env. */
function loadKeys(envFile) {
  const file = readEnvFile(envFile || path.join(BOT_DIR, '.env'));
  const get = (k) => process.env[k] || file[k] || '';
  return { keyId: get('APCA_API_KEY_ID'), secret: get('APCA_API_SECRET_KEY') };
}

/* The date in New York (the US market's calendar day) for a time. */
const ET = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
function etDay(t) { return ET.format(new Date(t)); }

module.exports = { BOT_DIR, ROOT, HOLDS, SPEC, holdDays, checkLimits, loadLimits, readEnvFile, loadKeys, etDay };
