const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../connectors');
const P = C.PROVIDERS[0];
// answers shaped like the Twelve Data connector's (values are made up)
const wrap = (text) => ({ result: text });

test('reads tables, JSON and error sentences', () => {
  assert.equal(C.unwrap(wrap('a;b\n1;2')).kind, 'table');
  assert.equal(C.unwrap(wrap('[{"a":1}]')).kind, 'json');
  assert.equal(C.unwrap({ already: 'json' }).kind, 'json');
  assert.throws(() => C.unwrap(wrap('This symbol is available starting with the Pro or Venture plan.')), (e) => e.code === 'plan');
  assert.throws(() => C.unwrap(wrap('Error: You have run out of API credits for the current minute. 9 API credits were used, with the current limit being 8. Consider a higher tier plan')), (e) => e.code === 'rate');
});

test('quotes from a table (one ticker) and from JSON (several, one refused)', () => {
  const one = P.quote.parse(C.unwrap(wrap('symbol;name;mic_code;currency;datetime;last_quote_at;close;previous_close;is_market_open;fifty_two_week_low;fifty_two_week_high\nZZZ;Test Co;XNGS;USD;2026-12-10;2;10.5;10;false;5;20')), ['ZZZ'], P);
  assert.deepEqual([one.ZZZ.p, one.ZZZ.pc, one.ZZZ.d, one.ZZZ.low52, one.ZZZ.high52], [10.5, 10, '2026-12-10', 5, 20]);
  const many = P.quote.parse(C.unwrap(wrap(JSON.stringify({ AAA: { symbol: 'AAA', close: '2.5', previous_close: '2', datetime: '2026-12-10', fifty_two_week: { low: '1', high: '3' } }, BBB: { code: 404, message: 'available starting with the Pro plan' } }))), ['AAA', 'BBB'], P);
  assert.equal(many.AAA.p, 2.5);
  assert.equal(many.AAA.high52, 3);
  assert.equal(many.BBB.error.code, 'plan');
});

test('history comes back oldest first; search maps exchanges to app tickers', () => {
  const h = P.history.parse(C.unwrap(wrap('datetime;open;high;low;close;volume\n2026-12-10;1;1;1;3;1\n2026-12-09;1;1;1;2;1\n')));
  assert.deepEqual(h, { dates: ['2026-12-09', '2026-12-10'], close: [2, 3] });
  const s = P.search.parse(C.unwrap(wrap(JSON.stringify([
    { symbol: 'XYZ', instrument_name: 'X', mic_code: 'XNGS' }, { symbol: 'ABC', instrument_name: 'Abc', mic_code: 'XASX' }, { symbol: 'Q', mic_code: 'XJSE' }]))), P);
  assert.deepEqual(s.map((r) => r.ticker), ['XYZ', 'ABC.AX']);
  assert.deepEqual(P.ident('BHP.AX'), { symbol: 'BHP', mic_code: 'XASX' });
  assert.deepEqual(P.ident('AAPL'), { symbol: 'AAPL' });
});

test('earnings: next date estimated from the usual gap; analyst ratings tallied', () => {
  const e = P.details.earnings.parse(C.unwrap(wrap('date;time;eps_estimate;eps_actual;difference;surprise_prc\n2026-11-02;After Hours;1;1.1;0.1;10\n2026-08-01;;1;1;0;0\n2026-05-01;;1;1;0;0\n2026-02-01;;1;1;0;0\n')));
  assert.equal(e.estimated, true);
  assert.ok(e.next.date > new Date().toISOString().slice(0, 10));
  assert.equal(e.past[0].surprise, 10);
  const today = new Date().toISOString().slice(0, 10);
  const a = P.details.analyst.parse(C.unwrap(wrap(JSON.stringify({ ratings: [
    { date: today, firm: 'F1', rating_current: 'Buy' }, { date: today, firm: 'F2', rating_current: 'Neutral' },
    { date: '2020-01-01', firm: 'F3', rating_current: 'Sell' }, { date: today, firm: 'F4', rating_current: 'Underweight' }] }))));
  assert.deepEqual([a.buy, a.hold, a.sell, a.firms], [1, 1, 1, 3]);
});

test('the meter spaces calls to the plan limit and errors are mapped', async () => {
  const calls = [];
  const fake = {
    listTools: async () => ({ servers: [{ server: 'Twelve Data', authStatus: 'connected', tools: [{ name: 'get_quote' }] }] }),
    callTool: async (server, tool, input) => { calls.push(input.symbol); if (input.symbol === 'NOPE') throw { code: 'server_not_connected', message: 'x' }; return { payload: wrap(JSON.stringify({ A: { close: '1' }, B: { close: '2' } })) }; },
  };
  const c = C.create(fake);
  assert.equal((await c.detect()).state, 'ready');
  const q = await c.quotes(['A', 'B']);
  assert.deepEqual([q.A.p, q.B.p], [1, 2]);
  assert.equal(c.creditsThisMinute, 2);
  await assert.rejects(() => c.history('NOPE'), (e) => e.code === 'not_connected');
  assert.equal(c.status.state, 'not_connected');
  const none = C.create({ listTools: async () => ({ servers: [] }), callTool: async () => ({}) });
  assert.equal((await none.detect()).state, 'not_connected');
});
