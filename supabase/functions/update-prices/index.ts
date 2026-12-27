/*
 * update-prices: daily closes from Alpaca into public.daily_closes.
 *
 * Called once each weekday by pg_cron (private.request_price_update, after the US close), with a
 * one-time token it checks with public.claim_run_token, so nobody else can run it and spend your
 * Alpaca calls. It asks Alpaca for every tracked share's daily bars over the last `days` calendar
 * days (60 by default), adjusted for splits and dividends, and replaces that window in the table:
 * every price in the window comes from the same request, so a split or dividend in it never
 * leaves old and new prices mixed. Rows older than the window are removed. Only finished days are
 * kept: a day counts once its session is over (16:00 New York plus 20 minutes for late trades).
 *
 * Secrets (Supabase dashboard -> Edge Functions -> Secrets):
 *   APCA_API_KEY_ID, APCA_API_SECRET_KEY   Alpaca keys; paper-account keys work for prices
 *   ALPACA_FEED (optional)                 sip (all US exchanges, the default) or iex
 * It reads market data only: it never places, changes or cancels an order.
 */
import { createClient } from 'npm:@supabase/supabase-js@2';

const DATA = 'https://data.alpaca.markets';
const DEFAULT_DAYS = 60;
const MAX_DAYS = 120;
const CHUNK = 200;          // symbols per Alpaca request
const WRITE = 4000;         // rows per database write

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const NY = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
function nyParts(t: number) {
  const p = Object.fromEntries(NY.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}
const shiftDay = (day: string, n: number) =>
  new Date(Date.parse(day + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);

/* Yahoo and the site write share classes BRK-B, Alpaca BRK.B; the table keeps the site's spelling. */
const toAlpaca = (sym: string) => sym.replace(/^([A-Z]+)-([A-Z])$/, '$1.$2');

function adminKey(): string {
  try {
    const keys = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}');
    if (keys && typeof keys.default === 'string') return keys.default;
  } catch (_) { /* fall back to the legacy key */ }
  return Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
}

type Bars = Record<string, Array<[string, number]>>;

async function dailyBars(symbols: string[], start: string, end: string, feed: string, keyId: string, secret: string) {
  const out: Bars = {};
  let use = feed;
  for (let i = 0; i < symbols.length; i += CHUNK) {
    const chunk = symbols.slice(i, i + CHUNK);
    let token: string | null = null;
    for (let page = 0; page < 200; page++) {
      const params = new URLSearchParams({
        symbols: chunk.join(','), timeframe: '1Day', start, end, adjustment: 'all', feed: use, limit: '10000', sort: 'asc',
      });
      if (token) params.set('page_token', token);
      const r = await fetch(`${DATA}/v2/stocks/bars?${params}`, {
        headers: { 'APCA-API-KEY-ID': keyId, 'APCA-API-SECRET-KEY': secret, Accept: 'application/json' },
      });
      if (!r.ok) {
        // the plan doesn't allow this feed: ask again on IEX, from the first page
        if (use === 'sip' && !token && (r.status === 403 || r.status === 422)) { use = 'iex'; page--; continue; }
        const text = (await r.text()).slice(0, 200);
        const e = new Error(`Alpaca said ${r.status}: ${text}`) as Error & { status?: number };
        e.status = r.status;
        throw e;
      }
      const j = await r.json();
      for (const [sym, list] of Object.entries((j && j.bars) || {})) {
        const acc = out[sym] || (out[sym] = []);
        for (const b of (list as Array<{ t: string; c: number }>) || []) {
          const c = Number(b.c);
          if (c > 0 && b.t) acc.push([nyParts(Date.parse(b.t)).day, c]);
        }
      }
      token = (j && j.next_page_token) || null;
      if (!token) break;
    }
  }
  return { bars: out, feed: use };
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ ok: false, error: 'POST only' }, 405);
  const url = Deno.env.get('SUPABASE_URL');
  const key = adminKey();
  if (!url || !key) return json({ ok: false, error: 'The function has no project URL or secret key' }, 500);
  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

  // only a run that pg_cron (or you, from SQL) asked for
  const tok = req.headers.get('x-run-token') || '';
  if (!/^[0-9a-f-]{36}$/i.test(tok)) return json({ ok: false, error: 'not allowed' }, 401);
  const claim = await db.rpc('claim_run_token', { t: tok });
  if (claim.error || claim.data !== true) return json({ ok: false, error: 'not allowed' }, 401);

  let days = DEFAULT_DAYS;
  try {
    const body = await req.json();
    if (Number.isFinite(body?.days)) days = Math.min(MAX_DAYS, Math.max(10, Math.round(body.days)));
  } catch (_) { /* no body: the default window */ }

  const run = await db.from('price_runs').insert({}).select('id').single();
  const runId = run.data?.id;
  const finish = async (fields: Record<string, unknown>) => {
    if (runId) await db.from('price_runs').update(Object.assign({ finished_at: new Date().toISOString() }, fields)).eq('id', runId);
  };

  try {
    const keyId = Deno.env.get('APCA_API_KEY_ID') || '';
    const secret = Deno.env.get('APCA_API_SECRET_KEY') || '';
    if (!keyId || !secret) {
      const message = 'No Alpaca keys yet: add APCA_API_KEY_ID and APCA_API_SECRET_KEY in Edge Functions -> Secrets.';
      await finish({ ok: false, message });
      return json({ ok: false, code: 'NO_KEYS', error: message }, 500);
    }
    const feed = (Deno.env.get('ALPACA_FEED') || 'sip').toLowerCase() === 'iex' ? 'iex' : 'sip';

    const tracked = await db.from('tracked_symbols').select('symbol').range(0, 4999);
    if (tracked.error) throw new Error('Could not read tracked_symbols: ' + tracked.error.message);
    const symbols = (tracked.data || []).map((r: { symbol: string }) => r.symbol);
    const alp = new Map(symbols.map((s: string) => [toAlpaca(s), s]));

    const now = Date.now();
    const ny = nyParts(now);
    const sessionOver = ny.minutes >= 16 * 60 + 20;
    const isFinal = (d: string) => d < ny.day || (d === ny.day && sessionOver);
    const start = shiftDay(ny.day, -days);
    // 16 minutes back: the free plan serves all-exchange (SIP) prices 15 minutes late
    const end = new Date(now - 16 * 60e3).toISOString().replace(/\.\d{3}Z$/, 'Z');

    const got = await dailyBars([...alp.keys()], start, end, feed, keyId, secret);
    const rows: Array<{ symbol: string; day: string; close: number }> = [];
    let first = '', last = '';
    for (const [a, list] of Object.entries(got.bars)) {
      const symbol = alp.get(a) || a;
      const seen = new Set<string>();
      for (const [day, close] of list) {
        if (!isFinal(day) || seen.has(day)) continue;
        seen.add(day);
        rows.push({ symbol, day, close: Number(close.toPrecision(8)) });
        if (!first || day < first) first = day;
        if (day > last) last = day;
      }
    }
    const missing = symbols.filter((s: string) => !(got.bars[toAlpaca(s)] || []).length);
    if (!rows.length || !(got.bars.SPY || []).length) {
      const message = 'Alpaca sent no daily prices, so nothing was changed.';
      await finish({ ok: false, feed: got.feed, symbols: symbols.length, rows: 0, missing, message });
      return json({ ok: false, error: message }, 502);
    }

    for (let i = 0; i < rows.length; i += WRITE) {
      const w = await db.from('daily_closes').upsert(rows.slice(i, i + WRITE), { onConflict: 'symbol,day' });
      if (w.error) throw new Error('Could not save prices: ' + w.error.message);
    }
    // older days came from an earlier request, so a later split or dividend would not show in them
    const old = await db.from('daily_closes').delete().lt('day', start);
    if (old.error) throw new Error('Could not remove old prices: ' + old.error.message);

    const summary = {
      ok: true, feed: got.feed, symbols: symbols.length, rows: rows.length, first_day: first, last_day: last,
      missing, message: `Saved ${rows.length} daily closes for ${symbols.length - missing.length} shares, ${first} to ${last}.`,
    };
    await finish(summary);
    return json(summary);
  } catch (e) {
    const err = e as Error & { status?: number };
    const message = err.status === 401 || err.status === 403
      ? `Alpaca turned down the keys (${err.status}). Copy APCA_API_KEY_ID and APCA_API_SECRET_KEY again from Alpaca's dashboard into Edge Functions -> Secrets.`
      : String(err.message || err).slice(0, 500);
    await finish({ ok: false, message });
    return json({ ok: false, error: message }, 500);
  }
});
