#!/usr/bin/env node
/*
 * Share Odds trading bot for US shares on Alpaca. Run it on your own computer.
 *
 *   npm run bot -- check          test the keys, the account and the price data
 *   npm run bot -- scan           what it would buy today (places nothing; works without keys)
 *   npm run bot -- trade          one daily pass: re-check holdings, pick, check limits, ask, buy
 *   npm run bot -- watch          one check of open trades (fills, exits, trailing stops)
 *   npm run bot -- approve [SYM]  place trades that are waiting for you
 *   npm run bot -- status         account, the bot's positions, what's waiting
 *   npm run bot -- report         did trades win as often as the odds said?
 *   npm run bot -- kill [--all]   kill switch: stop, cancel the bot's orders, sell its positions
 *   npm run bot -- resume         turn the kill switch off
 *   npm run bot -- loop           keep running: daily pass near the close, checks every 15 minutes
 *
 * Flags: --sim (pretend broker, no keys needed), --live (required when limits.json says "live"),
 *        --anyway (trade: run while the market is closed; orders wait for the open)
 */
const path = require('path');
const readline = require('readline');
const C = require('./config');
const U = require('./universe');
const B = require('./bot');
const S = require('./strategy');
const R = require('./risk');
const { createStore } = require('./store');
const { createAlpaca } = require('./broker/alpaca');
const { createSim } = require('./broker/sim');

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const words = args.filter((a) => !a.startsWith('--'));
const cmd = (words[0] || 'help').toLowerCase();
const say = (t) => console.log(t);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const HELP = `Share Odds trading bot (US shares, Alpaca)

  npm run bot -- check           test your keys, account and price data
  npm run bot -- scan            what it would buy today (places nothing)
  npm run bot -- trade           one daily pass (asks before buying unless "approval" is "auto")
  npm run bot -- watch           one check of open trades
  npm run bot -- approve [SYM]   place trades waiting for your approval
  npm run bot -- status          account and the bot's positions
  npm run bot -- report          how the bot's odds have held up
  npm run bot -- kill [--all]    kill switch: stop, cancel orders, sell the bot's positions
  npm run bot -- resume          turn the kill switch off
  npm run bot -- loop            keep running (daily pass near the close, checks while open)

  --sim      practise with a pretend broker (no keys)
  --live     needed when bot/limits.json says "account": "live"
  --anyway   trade while the market is closed (orders wait for the open)

Set up: bot/README.md`;

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

let universeCache = null;
let universeMtime = 0;
let lastRefreshTry = 0;
function maybeRefresh(maxAgeHours) {
  if (flags.has('--no-refresh') || U.ageHours() <= maxAgeHours || Date.now() - lastRefreshTry < 3600e3) return;
  lastRefreshTry = Date.now();
  const r = U.refresh(say);
  say(r.ok ? 'Prices downloaded.' : `⚠ Couldn't download fresh prices: ${r.error}`);
}
async function getUniverse() {
  maybeRefresh(16);
  const fs = require('fs');
  const m = fs.existsSync(U.FILE) ? fs.statSync(U.FILE).mtimeMs : 0;
  if (!universeCache || m !== universeMtime) { universeCache = U.load(); universeMtime = m; }
  return universeCache;
}

function makeBroker(limits) {
  if (flags.has('--sim')) {
    const file = path.join(C.BOT_DIR, 'state', 'sim', 'broker.json');
    const sim = createSim({ file });
    if (!Object.keys(sim.raw().prices).length) {
      const uni = U.load();
      const prices = {};
      uni.shares.forEach((s) => { prices[s.symbol] = s.close[s.close.length - 1]; });
      sim.setPrices(prices);
    }
    return sim;
  }
  if (limits.account === 'live' && !flags.has('--live')) {
    fail('bot/limits.json says "account": "live", which trades real money. Add --live to the command to confirm, e.g.  npm run bot -- trade --live');
  }
  if (limits.account === 'paper' && flags.has('--live')) fail('--live was given, but bot/limits.json says "account": "paper". Change it there first.');
  const keys = C.loadKeys();
  return createAlpaca({ keyId: keys.keyId, secret: keys.secret, live: limits.account === 'live', feed: limits.dataFeed });
}

function makeAsk() {
  if (!process.stdin.isTTY || flags.has('--no-ask')) return null;
  return (question) => new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (a) => { rl.close(); resolve(/^y(es)?$/i.test(a.trim())); });
  });
}

async function check(limits) {
  say(`Limits OK: ${limits.account} account, approval "${limits.approval}", hold ${limits.hold}, up to ${limits.maxPositions} positions, ${limits.maxPerTradePct}% of equity a trade, leverage ${limits.leverage}x, stop ${limits.stopLossPct || 'none'}%, target ${limits.takeProfitPct || 'none'}%.`);
  try {
    const uni = U.load();
    say(`S&P 500 prices: ${uni.shares.length} shares, up to ${uni.lastDay}, downloaded ${U.ageHours().toFixed(0)} hours ago.`);
  } catch (e) { say(`⚠ ${e.message}`); }
  if (flags.has('--sim')) { say('Using the pretend broker (--sim): no keys needed.'); return; }
  const keys = C.loadKeys();
  if (!keys.keyId || !keys.secret) {
    say('⚠ No Alpaca keys yet. Copy bot/.env.example to bot/.env and paste your keys in (see bot/README.md).');
    return;
  }
  const looksLive = /^AK/i.test(keys.keyId);
  const looksPaper = /^PK/i.test(keys.keyId);
  if (limits.account === 'paper' && looksLive) say('⚠ The key looks like a LIVE key, but limits.json says "paper". Paper keys come from the Paper Trading view in Alpaca.');
  if (limits.account === 'live' && looksPaper) say('⚠ The key looks like a paper key, but limits.json says "live".');
  const b = makeBroker(limits);
  const [a, clock] = await Promise.all([b.account(), b.clock()]);
  say(`Alpaca ${b.live ? 'LIVE' : 'paper'} account ${a.number}: ${a.status}, equity $${Math.round(a.equity).toLocaleString('en-US')}, buying power $${Math.round(a.buyingPower).toLocaleString('en-US')}${a.tradingBlocked ? ', TRADING BLOCKED' : ''}.`);
  say(`Market ${clock.isOpen ? 'open, closes ' + new Date(clock.nextClose).toLocaleTimeString() : 'closed, opens ' + new Date(clock.nextOpen).toLocaleString()} (your time).`);
  try {
    const p = await b.prices(['SPY']);
    say(`Live prices (${limits.dataFeed} feed): SPY $${p.SPY}.`);
  } catch (e) { say(`⚠ Live prices failed: ${e.message}`); }
  if (a.equity < 25000) say('Note: a live account under $25,000 is limited to 3 day trades in 5 days. The bot never sells on the day it buys, but broker-side stops can.');
  say('All set. Try: npm run bot -- scan');
}

async function scan(limits) {
  const uni = await getUniverse();
  let account = { equity: 10000, lastEquity: 10000, buyingPower: 10000 };
  let positions = [];
  let prices = {};
  let records = [];
  let pretend = true;
  const keys = C.loadKeys();
  if (flags.has('--sim') || (keys.keyId && keys.secret)) {
    const b = makeBroker(limits);
    [account, positions] = await Promise.all([b.account(), b.positions()]);
    records = createStore(stateDir(limits)).loadState().records;
    pretend = false;
    const d0 = S.decide(uni, limits, records.filter((r) => r.status === 'pending' || r.status === 'open'));
    prices = await b.prices(d0.picks.map((p) => p.symbol));
    return show(d0);
  }
  return show(S.decide(uni, limits, []));

  function show(d) {
    say(`Prices up to ${uni.lastDay}. ${d.analysed} shares analysed, ${d.qualifying} pass your filters (chance ≥ ${limits.minChancePct}%, beat the S&P 500 ≥ ${limits.minBeatPct}%).`);
    say('\nTop 10 by chance of profit:');
    d.top.slice(0, 10).forEach((r, i) => say(`  ${String(i + 1).padStart(2)}. ${r.symbol.padEnd(6)} ${r.sectorName.padEnd(23)} ${S.pct(r.pProfit).padStart(4)} profit  ${S.pct(r.pBeat).padStart(4)} beat  median ${(r.median * 100).toFixed(1)}%`));
    say(`\nToday's picks (room for ${d.slots}):`);
    d.picks.forEach((p) => say(`  ✓ ${p.symbol.padEnd(6)} ${p.sectorName.padEnd(23)} ${S.pct(p.plan.pProfit)} chance with your exits`));
    d.skipped.slice(0, 8).forEach((s) => say(`  · ${s.symbol.padEnd(6)} ${s.why}`));
    if (pretend) d.picks.forEach((p) => { prices[p.symbol] = p.last; });
    const g = R.gate({ picks: d.picks, account, positions, records, limits, prices, state: {} });
    say(`\nOrders it would place${pretend ? ' on a pretend $10,000 account (add keys for yours)' : ''}:`);
    if (g.blocked) say(`  none: ${g.blocked}`);
    g.orders.forEach((o) => say(`  Buy ${o.qty} ${o.symbol} at up to $${o.limitPrice.toFixed(2)} ($${Math.round(o.cost).toLocaleString('en-US')}), stop $${o.stopPrice ? o.stopPrice.toFixed(2) : '-'}, target $${o.takeProfitPrice ? o.takeProfitPrice.toFixed(2) : '-'}`));
    g.dropped.forEach((x) => say(`  ✗ ${x.symbol}: ${x.why}`));
    if (!g.orders.length && !g.dropped.length && !g.blocked) say('  none');
    say('\nNothing was sent. "npm run bot -- trade" places them (after asking you).');
  }
}

function stateDir(limits) {
  return path.join(C.BOT_DIR, 'state', flags.has('--sim') ? 'sim' : limits.account);
}

async function main() {
  if (cmd === 'help' || flags.has('--help')) { say(HELP); return; }
  let limits;
  try { limits = C.loadLimits(); } catch (e) { fail(e.message); }
  const known = ['check', 'scan', 'resume', 'report', 'trade', 'watch', 'approve', 'status', 'kill', 'loop'];
  if (!known.includes(cmd)) fail(`Unknown command "${cmd}".\n\n${HELP}`);
  if (cmd === 'check') return check(limits);
  if (cmd === 'scan') return scan(limits);
  const store = createStore(stateDir(limits));
  if (cmd === 'resume') {
    store.clearStop();
    store.log('resume', {});
    say('Kill switch off. The bot will trade again at its next daily pass.');
    return;
  }
  if (cmd === 'report') { B.report({ store, say }); return; }
  const broker = makeBroker(limits);
  const ctx = {
    broker,
    store,
    limits,
    getUniverse,
    say,
    ask: makeAsk(),
    sleep,
    prepare: async () => maybeRefresh(12),
  };
  if (broker.live) say('LIVE ACCOUNT: real money.');
  switch (cmd) {
    case 'trade': await B.trade(ctx, { anyway: flags.has('--anyway') }); break;
    case 'watch': {
      const r = await B.watch(ctx);
      say(`Checked ${r.state.records.filter((x) => x.status === 'open').length} open and ${r.state.records.filter((x) => x.status === 'pending').length} waiting trades. Market ${r.snap.clock.isOpen ? 'open' : 'closed'}.`);
      break;
    }
    case 'approve': await B.approve(ctx, words.slice(1)); break;
    case 'status': await B.status(ctx); break;
    case 'kill': await B.kill(ctx, { all: flags.has('--all') }); break;
    case 'loop': {
      ctx.ask = null;                                          // a loop can't wait on you: trades go to "approve"
      ctx.say = (t) => console.log(t.startsWith('\n') ? t : `[${new Date().toLocaleTimeString()}] ${t}`);
      process.on('SIGINT', () => { console.log('\nStopped. Orders already at Alpaca (stops and targets) stay in place.'); process.exit(0); });
      await B.loop(ctx);
      break;
    }
    default: fail(`Unknown command "${cmd}".\n\n${HELP}`);
  }
}

main().catch((e) => fail(`✗ ${e.message}`));
