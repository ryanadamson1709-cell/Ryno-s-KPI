# Share Odds on Supabase, and on your own web address

Supabase gives the website two things:

- **Accounts.** Sign in with your email (we send a link, no password). Your positions, the
  portfolio builder's settings and your saved checks are then kept in your account and follow you
  to every device you sign in on. Only you can see them. Screenshots stay on the device you added
  them on. Without signing in, everything stays in your browser as before.
- **Daily prices from Alpaca.** A small job in Supabase asks Alpaca for the daily closes of all
  513 shares and funds the site uses, each weekday after the US close. The site adds the days
  since its price files were made, so the odds, the US scan and the builder stay current even if
  the files fall behind.

None of this runs inside Claude: the Claude version of the page works as before.

## What is already set up

| Part | Where |
|---|---|
| Project `share-odds`, Sydney region, free plan | supabase.com, your organisation |
| Tables with row-level security: `user_state` and `checks` (each person reaches only their own rows); `daily_closes`, `tracked_symbols` and `price_runs` (prices are read-only to everyone) | [`supabase/migrations/`](supabase/migrations/) |
| The price job, an Edge Function | [`supabase/functions/update-prices/`](supabase/functions/update-prices/index.ts) |
| Its schedule: weekdays 21:40 UTC (4:40 pm New York in winter, 8:40 am in Sydney in summer) | `pg_cron`, in the migration |
| The website's settings: the project address and its **publishable** key, both meant to be public | [`config.js`](config.js) |
| supabase-js 2.120.0, the browser library, kept in the repo | [`vendor/`](vendor/) |

The job can only be started by the schedule: it checks a one-time pass that the database hands it,
so nobody else can make it spend your Alpaca calls. It never places, changes or cancels an order.

## What only you can do (about 10 minutes)

Open your project at **supabase.com → Dashboard → share-odds**.

### 1. Give the price job your Alpaca keys

**Edge Functions → Secrets → Add new secret**, twice:

| Name | Value |
|---|---|
| `APCA_API_KEY_ID` | your Alpaca key ID |
| `APCA_API_SECRET_KEY` | your Alpaca secret key |

Use the same keys as `bot/.env`; paper-account keys work for prices. Type them only into this
Supabase page, never into a chat or a file in the repo. Optional: `ALPACA_FEED` = `iex` if you
want the free IEX feed only (by default it asks for all US exchanges and falls back to IEX).

To run the job once now instead of waiting for the evening, open **SQL Editor** and run:

```sql
select private.request_price_update();
```

then, a minute later:

```sql
select started_at, ok, feed, rows, last_day, message from price_runs order by id desc limit 1;
```

`ok = true` with a message like "Saved 21,000 daily closes for 512 shares" means it works. If it
says "No Alpaca keys yet" or "Alpaca turned down the keys", check step 1.

### 2. Tell sign-in where your website is

**Authentication → URL Configuration**:

- **Site URL**: your site's address, for example `https://ryanadamson1709-cell.github.io/Ryno-s-KPI/`
  now, and your own domain later (see below).
- **Redirect URLs**, add each of:
  - `https://ryanadamson1709-cell.github.io/Ryno-s-KPI/**`
  - `http://localhost:8000/**` (for `npm run app` on your computer)
  - later, `https://www.your-domain.com/**` and `https://your-domain.com/**`

The sign-in link in the email only goes back to addresses on this list.

### 3. Sign in once

Open the site, press **Sign in** and use **the same email as your Supabase account**. Until you add
an email service (next step), Supabase only sends to the people in your Supabase team, and only a
few emails an hour.

Open the link in the browser you use the site in. On a phone the mail app may open it in its own
browser instead, and you'd be signed in there. To avoid that, hold the link in the email, copy it,
and paste it into Safari's or Chrome's address bar. Each link works once.

### 4. Later, before anyone else signs in: your own email service

Add one under **Authentication → Emails → SMTP Settings**. Resend, Postmark and Brevo have
Supabase guides. They ask you to prove you own a domain, so do this after you have one.

This also unlocks editing the sign-in email: on the free plan, projects created since June 2026
can't change it while they use Supabase's built-in email. You can then add a code, which people
type on the site instead of opening the link. Edit both **Magic link or OTP** and
**Confirm sign up**, keep the link, and add:

```html
<p>Or type this code on the site: <b>{{ .Token }}</b></p>
```

## Putting the website on your own domain

**Recommendation: GitHub Pages now, with your own domain on it. Move to Cloudflare Pages only if
Share Odds becomes a paid product.**

Why GitHub Pages first: it's already wired up. The workflow
[`.github/workflows/share-odds.yml`](.github/workflows/share-odds.yml) refreshes the prices every
weekday, rebuilds the site and publishes it, with free HTTPS on a custom domain. The site is plain
files (no server), Supabase does the accounts, so nothing else is needed.

Its limit: GitHub's terms don't allow Pages to be used mainly to run a business or a paid service
(SaaS). Once you charge for Share Odds, move to Cloudflare Pages. Its free plan allows commercial
sites, has no bandwidth limit and can sell you the domain at cost. The same files work there
unchanged, and Supabase stays as it is; only the addresses in step 2 change.

### Steps

1. **Get the site live on GitHub Pages.** First, in the repo: **Settings → Pages → Build and
   deployment → Source: GitHub Actions** (without it the publish step fails). Then merge the
   Share Odds pull request into `main`; the workflow publishes from there. When its run finishes,
   the site is at `https://ryanadamson1709-cell.github.io/Ryno-s-KPI/`.
2. **Buy a domain** from any registrar: Cloudflare Registrar (sells at cost), Namecheap, or for an
   `.au` name an Australian registrar such as VentraIP. `.com` is about US$10 a year; `.com.au`
   needs an ABN.
3. **Point it at GitHub.** In the registrar's DNS settings:

   | Type | Name | Value |
   |---|---|---|
   | `CNAME` | `www` | `ryanadamson1709-cell.github.io` |
   | `A` | `@` | `185.199.108.153` |
   | `A` | `@` | `185.199.109.153` |
   | `A` | `@` | `185.199.110.153` |
   | `A` | `@` | `185.199.111.153` |

   If you use Cloudflare's DNS, set these records to **DNS only** (grey cloud) so GitHub can issue
   the HTTPS certificate.
4. **Tell GitHub.** First **your GitHub profile → Settings → Pages → Add a domain** to verify you
   own it (this stops anyone else from claiming it). Then **repo Settings → Pages → Custom domain**:
   `www.your-domain.com`, Save, and once the check passes tick **Enforce HTTPS**. The site then
   lives at `https://www.your-domain.com/` and the bare domain redirects to it.
5. **Tell Supabase**: step 2 above, with the new address as the Site URL and in the Redirect URLs.
   Keep the github.io address in the list until you've checked the new one.

Your positions and saved checks are in Supabase, tied to your email, so they're the same on every
address the site moves to. The public repo only ever holds the site's code and the share prices.

## How it fits together

```
weekday 21:40 UTC   pg_cron ─▶ private.request_price_update() ─▶ Edge Function update-prices
                                (leaves a one-time pass)          ├─ checks the pass
                                                                  ├─ Alpaca: daily bars, last 60 days, adjusted
                                                                  └─ daily_closes (rewritten), price_runs (log)

the website          config.js + vendor/supabase-js
                     ├─ closes_since(day) ─▶ new days joined onto the price files (anyone)
                     └─ signed in: user_state + checks, only your own rows
```

- **Last change wins.** Signed in, each change to your positions or the builder is saved to your
  account a second later. Coming back to the page picks up changes made on another device. The
  first time you sign in on a device that already had different positions, the account's copy is
  used and the site offers to switch back to the device's.
- **Prices stay consistent.** The job rewrites the whole 60-day window each run from one Alpaca
  request, so a split or dividend never leaves old and new prices mixed; the site joins the new
  days onto its files at their last day.
- **Free plan.** All of this fits Supabase's free plan. Supabase pauses a free project after a
  week without use; the weekday job and visits to the site keep it in use. If it is ever paused,
  restore it from the dashboard: nothing is lost.

## Changing it later

- Schema: add a new file to `supabase/migrations/` (for example with Claude and the Supabase
  connector, or `supabase db push` from the Supabase CLI).
- Price job: edit `supabase/functions/update-prices/index.ts` and deploy it (`supabase functions
  deploy update-prices --no-verify-jwt`, or with Claude). It does its own check of the one-time
  pass, so it is deployed without Supabase's JWT check.
- More shares: add rows to `tracked_symbols` (SQL Editor:
  `insert into tracked_symbols (symbol, kind) values ('PLTR', 'watch');`).
- Without accounts: set `window.SHARE_ODDS_CLOUD = null` in `config.js`; the site works as before.
