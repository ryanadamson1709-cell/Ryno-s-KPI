'use strict';
/*
 * What the bot remembers between runs, all as plain files in one folder (bot/ by default):
 *   state.json    its trades (pending, open, closed) and a few markers
 *   pending.json  trades waiting for your approval
 *   STOP          the kill switch: while this file exists the bot places no orders
 *   logs/         one line per event, a file per day
 */
const fs = require('fs');
const path = require('path');

function createStore(dir) {
  const f = (name) => path.join(dir, name);
  const readJson = (name, fallback) => {
    try { return JSON.parse(fs.readFileSync(f(name), 'utf8')); } catch (e) { return fallback; }
  };
  const writeJson = (name, value) => {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = f(name + '.tmp');
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, f(name));
  };
  return {
    dir,
    loadState() {
      return Object.assign({ version: 1, records: [], peakEquity: null, lastTradeDay: null, lastWatchAt: null }, readJson('state.json', {}));
    },
    saveState(s) { writeJson('state.json', s); },
    loadPending() { return readJson('pending.json', null); },
    savePending(p) { writeJson('pending.json', p); },
    clearPending() { try { fs.unlinkSync(f('pending.json')); } catch (e) {} },
    stopped() {
      try { return fs.readFileSync(f('STOP'), 'utf8').trim() || 'stopped'; } catch (e) { return null; }
    },
    setStop(reason) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(f('STOP'), `${new Date().toISOString()} ${reason}\n`);
    },
    clearStop() { try { fs.unlinkSync(f('STOP')); } catch (e) {} },
    log(kind, data) {
      const at = new Date().toISOString();
      fs.mkdirSync(f('logs'), { recursive: true });
      fs.appendFileSync(f(path.join('logs', at.slice(0, 10) + '.jsonl')), JSON.stringify(Object.assign({ at, kind }, data || {})) + '\n');
    },
  };
}

module.exports = { createStore };
