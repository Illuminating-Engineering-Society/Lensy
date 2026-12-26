# IES Lens Partner API: operations runbook

For Illuminating Engineering Society (IES) staff and the engineers who operate
IES Lens. It is internal. Do not send it to partners.

The Partner API (`https://lens.ies.org/api/partner/v1`) lets select outside
companies pull current-standard content into their own software, server to
server. Each partner has its own keys, limits and licence.

Three words used throughout:

- **Partner**: one company record. Limits belong to the partner, not to a key.
- **Disclosure budget**: a limit on how much **new** content a partner can be
  given. A **unit** is what it counts. One illuminance record is 1 unit, a
  lower/upper limit pair is 2, a passage (a short excerpt of running text) is 1.
- **Coverage**: everything first given to the partner since its coverage start
  date (the day it was created, or the day of the last coverage reset).

Before opening the API, read [Known limitations](#known-limitations), including
what a member account can still collect outside the Partner API.

## Contents

1. [Architecture in brief](#architecture-in-brief)
2. [Configuration](#configuration)
3. [Launch checklist](#launch-checklist)
4. [Onboarding a partner](#onboarding-a-partner)
5. [Choosing and tuning limits](#choosing-and-tuning-limits)
6. [Key management](#key-management)
7. [Monitoring](#monitoring)
8. [Monthly statement](#monthly-statement)
9. [Offboarding](#offboarding)
10. [Data retention](#data-retention)
11. [Incident playbooks](#incident-playbooks)
12. [Known limitations](#known-limitations)
13. [Admin API reference](#admin-api-reference)
14. [Testing](#testing)

## Architecture in brief

The API runs inside the existing IES Lens Worker and uses the same D1 database.

### Request lifecycle

Checks run in this order. The first failure answers the request.

| Step | Check | Failure |
|---|---|---|
| 1 | `PARTNER_API` is `on` | 404 |
| 2 | Hostname is allowed | 404 |
| 3 | HTTPS (in production) | 400 `invalid_request` |
| 4 | Route, then method | 404, 405 |
| 5 | Key: shape, hash, not revoked, not expired | 401 `invalid_key` (503 if it cannot be read) |
| 6 | Partner active, agreement not ended, address allowed | 403 `partner_suspended`, `ip_not_allowed` |
| 7 | Burst limit | 429 `rate_limited` |
| 8 | Scope (data group) | 403 `scope_not_granted` |
| 9 | Request quota (minute, day, month) | 429 |
| 10 | `X-End-User` length, then input | 400, 413, 415, 422 |
| 11 | Licence of a named standard | 403, 404, 410 |
| 12 | Data lookup or search | 503 |
| 13 | Disclosure budget | 200, with placeholders for withheld records |
| 14 | Answer, then log | |

Consequences worth knowing:

- A request that fails at step 10 or 11 **spends request quota** and is billable.
  So does one that ends in 500 or 503 after step 9. A 401, a 403 for scope,
  suspension or address, and a 429 do not.
- Once an address has tripped the refused-key limiter, further refusals at steps
  5 and 6 answer 429 `rate_limited` instead of 401 or 403.
- An exhausted disclosure budget is **not an error**. The answer is 200 and the
  record is replaced by `{"rank": n, "withheld": true}`. An exhausted request
  quota is a 429.
- Every answer carries `X-Request-Id`, which equals `request_id` in the body.
  For a request that got through step 9 it is also the `id` in the request log.
  Refusals before that are only counted in daily totals. Ask partners to quote
  it.

The allowed hosts in production are `lens.ies.org`, `lens-staging.ies.org` and
`lensy-staging.ies.org`. Anything else, including `lensy.ies.org` and
`*.workers.dev`, is a 404.

### Modules

| File | What it does |
|---|---|
| `src/workers/partner-api.ts` | The public endpoints and the order of checks |
| `src/workers/partners-admin.ts` | The staff API under `/api/admin/partners` and the statement CSV |
| `src/lib/partner-types.ts` | Shared types, error table, presets |
| `src/lib/partner-keys.ts` | Key and id generation, hashing |
| `src/lib/partner-store.ts` | Partners, keys, audit, authentication, licence, field limits |
| `src/lib/partner-retrieval.ts` | Search, relevance floors, passage rules |
| `src/lib/partner-dto.ts` | The shape of what partners receive; record identity |
| `src/lib/partner-metering.ts` | Quotas, budgets, the ledger, request log, purge |
| `src/lib/partner-anomaly.ts` | Alerts, email, automatic suspension, daily checks |
| `src/lib/partner-test-db.js` | Test-only database over real SQLite |

Wiring is in `src/workers/api.ts` (routes and the daily job) and `wrangler.toml`.
The staff screen is the Partner API tab in `src/frontend/admin/index.html`.

### Tables

All nine come from `migrations/0034_partner_api.sql`. The migration changes no
existing table.

| Table | Holds |
|---|---|
| `partners` | One row per partner: settings, limits, status |
| `partner_keys` | Key hashes, last 4 characters, expiry, revocation, last use |
| `partner_counters` | Request quota counters per window |
| `partner_disclosures` | The **ledger**: every record a partner has been given |
| `partner_requests` | Request log |
| `partner_usage_daily` | Daily totals per partner and endpoint, refusals included |
| `partner_usage_standard_daily` | Daily totals per partner, standard and kind |
| `partner_alerts` | Alerts, one per partner, day and kind |
| `partner_audit` | Who changed what, and when |

## Configuration

There is no new secret.

| Name | Kind | Value in `wrangler.toml` | Meaning |
|---|---|---|---|
| `PARTNER_API` | var | `"off"` | Exactly `"on"` opens the API. Anything else: every `/api/partner` path is a 404 with no database read |
| `PARTNER_API_EXCLUDED_STANDARDS` | var | `""` | Comma-separated standard ids withheld from every partner, whatever the licence (case-insensitive) |
| `PARTNER_API_ALERT_EMAIL` | var | unset | One staff address for alerts. Never leave a placeholder here |
| `PARTNER_FLOOR_ILLUMINANCE` | var | unset (0.55) | Minimum relevance, 0 to 1, for an illuminance record to be returned and charged |
| `PARTNER_FLOOR_PASSAGE` | var | unset (0.45) | The same for passages |
| `PARTNER_RATE_LIMITER` | ratelimit binding, namespace `471001` | 600 per 60 s | Burst limit per key |
| `PARTNER_AUTH_LIMITER` | ratelimit binding, namespace `471002` | 20 per 60 s | Per address, counted only on refused keys. Slows key guessing |
| `ENVIRONMENT`, `LENSY_CANONICAL_HOST` | existing vars | `production`, `lens.ies.org` | Host and HTTPS rules |
| `DB`, `AI`, `VECTORIZE`, `SESSIONS`, `SEND_EMAIL` | existing bindings | | Database, search, embedding cache, mail |
| `LUCIUS_API_SECRET` | existing secret | | The staff bearer for the admin API |

Notes:

- The two burst limiters are approximate, counted per Cloudflare location, and
  allow the request through if the limiter itself fails. The partner quotas and
  budgets are enforced in the database and do not.
- The 600 per minute limiter equals the highest per-minute quota a partner can
  be given (`MAX_RATE_PER_MINUTE` in `src/lib/partner-store.ts`). Change both
  together.

### Member-side settings

These belong to the member search, not the Partner API. They apply whether
`PARTNER_API` is on or off. All four vars are optional and unset in
`wrangler.toml`.

| Name | Kind | Unset means | Meaning |
|---|---|---|---|
| `LENSY_DAILY_PIN_CODES` | var | 300 | Distinct illuminance rows one account may open per UTC day by clicking application suggestions. `"off"` or `"0"` removes the limit |
| `LENSY_USAGE_ALERT_EMAIL` | var | the daily check only logs | One staff address for the heavy-use report. Never leave a placeholder here |
| `LENSY_USAGE_ALERT_ROWS_DAY` | var | 1500 | Report a non-staff account that received more rows than this in a day. `"off"` or `"0"` disables |
| `LENSY_USAGE_ALERT_ROWS_7D` | var | 5000 | The same over 7 days |
| `SEARCH_RATE_LIMITER` | existing ratelimit binding | | 60 searches per 60 s, now counted per account as well as per address |

`migrations/0035_search_extraction_guard.sql` adds `illuminance_rows` and
`pinned_codes` to `search_usage_daily` and creates `search_pin_daily`.

## Launch checklist

### Before the first deploy

- [ ] Confirm the code being deployed includes the member-route hardening
      (commit c2083e6 and the later changes listed under
      [Member-facing endpoints](#member-facing-endpoints)).
- [ ] Record whether IES accepts what a subscriber can still collect through
      search, or wants a subscriber cap (same section).
- [ ] Name the inbox for `LENSY_USAGE_ALERT_EMAIL`. Until then the heavy-use
      check only writes to the Worker log.
- [ ] Settle the [open decisions](#open-decisions), at least plan numbers, terms,
      excluded standards and who receives alerts.
- [ ] Check that no other Worker in the Cloudflare account uses ratelimit
      namespace ids `471001` or `471002`. Ids are account-wide, and two bindings
      with the same id share one count. The repository cannot tell you this;
      check the other Workers' configuration.

### Deploy order

1. `npm run db:migrate:remote` (applies migrations 0034 and 0035). Do this
   **before** deploying the Worker. With the switch on and 0034 missing, every
   request with a well-formed key gets 503. Without 0035 no search fails, but
   clicked suggestions lose their picked rows and returned rows are not counted.
2. Fill in `PARTNER_API_EXCLUDED_STANDARDS` and `PARTNER_API_ALERT_EMAIL`, keep
   `PARTNER_API = "off"`, and deploy (`npm run deploy`). The staff tab is now
   usable.
3. Create a test partner that IES owns and issue it a key.
4. Set `PARTNER_API = "on"` and deploy.

CI runs typecheck and tests only. It does not deploy.

### Edge rate limiting

Add a Cloudflare WAF rate limiting rule on `/api/partner/*`. The built-in burst
limiters do not stop a flood that changes address on every request, and they run
inside the Worker.

- Match requests whose path starts with `/api/partner/`.
- Count by client IP address.
- Set the threshold **above** what one legitimate server may send. The highest
  settable partner quota is 600 requests per minute, and two partners can share
  one address. No threshold has been decided.

The rule is not in the repository. Record what you set.

### Alert email

`PARTNER_API_ALERT_EMAIL` must be one valid address. Mail is sent from "IES Lens"
`noreply@lensy.ies.org`. Unset or a failed send loses no alert: alerts are still
listed in the tab. A failed send logs `partner_alert_email_failed`. A malformed address
is skipped without any log line, so send yourself a test alert.

### Staging checks

This checklist is compiled from the code's behaviour. No such list existed
before.

**There is no separate staging deployment.** The staging hostnames are the same
Worker, the same database and the same variables, so `PARTNER_API = "on"` opens
production and staging together. To rehearse without opening production, run
locally: `npm run db:migrate:local`, put `PARTNER_API="on"` and
`ENVIRONMENT="development"` in `.dev.vars`, then `npm run dev` (port 8787).
`wrangler.toml` sets `ENVIRONMENT` to `production`, and without the override
`localhost` answers 404. A local database has no standards until you load some,
and the two searches also need Workers AI and Vectorize, which local development
may not provide (not tried). Otherwise open production with only the test partner
holding a key.

The code accepts `lens-staging.ies.org` and `lensy-staging.ies.org`, but
`[[routes]]` in `wrangler.toml` declares neither. Confirm in Cloudflare that the
domain you mean to use exists.

- [ ] While off: `GET /me` with a key gives 404; the tab says the API is switched OFF.
- [ ] After switching on: `/me` gives 200; no key gives 401.
- [ ] `http://` gives 400 (or Cloudflare redirects first). `lensy.ies.org` and `*.workers.dev` give 404.
- [ ] Call each endpoint once. A missing scope gives 403, a superseded standard 410, an excluded one 403.
- [ ] Repeat an illuminance search: same `record_id`, `remaining` unchanged.
- [ ] Set the test partner's daily budget to a small number that is above what it
      has used today (not 0), then ask for new records until one is a
      placeholder. A critical budget alert appears in the tab and by email.
- [ ] Ask about 20 typical questions and compare with the IES Lens app, to judge the relevance floors.
- [ ] Suspend: 403 at once. Resume. Revoke the key: 401.
- [ ] With `npx wrangler tail` running at 10:00 UTC, see the `partner checks:`
      line. `wrangler.toml` does not turn on stored Worker logs.
- [ ] Download the monthly statement.
- [ ] Confirm the WAF rule is in place.

## Onboarding a partner

Before you start, have in writing: the data groups, the licensed standards or
collections, the plan, the agreement reference and end date, and a contact.

One company gets **one** partner record. A second record has its own budgets.

### In /admin

1. Open `https://lens.ies.org/admin/` and the **Partner API** tab. Press
   **+ New partner**.
2. Fill in **Company name** (required), **Contact person** and **Contact email**.
3. Choose **Plan**: Evaluation, Standard or Enterprise. A table shows what each
   allows.
4. Under **Which data may they use?** tick the groups. Only **Catalogue** is
   ticked by default.

   | Box | Scope | Gives |
   |---|---|---|
   | Catalogue | `catalog` | Standards and collections |
   | Outlines | `outline` | Tables of contents |
   | Definitions | `definitions` | Terms from ANSI/IES LS-1, whatever the licensed standards (exclusions still apply) |
   | Illuminance values | `illuminance` | Recommended light levels |
   | Passages | `passages` | Short text excerpts. Without Illuminance values, excerpts that state light levels are left out |

5. Under **What they are licensed for, and from where**:
   - **Licensed collections**, one per line, and **Licensed standards** (ids).
     The licence is both lists added together. Both blank means all current
     standards. Collections are read at request time, so newly published
     standards in them are included automatically.
   - **Allowed IP addresses**, optional: up to 100 addresses or CIDR ranges.
     Blank means calls from anywhere.
6. Under **Agreement and notes** fill in **Agreement reference**, **Agreement
   ends** (the last day of access, UTC), **Terms version** and **Staff notes**.
   A blank terms version is sent to the partner as `2026-12`.
7. Press **Create partner**. The partner window opens with "Partner created.
   Next, issue a key." Read any warnings shown with it (a standard that will not
   be served, or another partner with the same contact email domain).
8. In **Limits and settings** check the numbers, **Partner may store answers for
   (hours)** (default 24) and **Suspend automatically if usage looks like copying
   (recommended)** (on by default). Press **Save changes** if you change anything.
9. Under **API keys** press **Issue key**. Enter a **Label** and, if wanted,
   **Expires after how many days?** (1 to 3650; blank means never). Press
   **Create key**.
10. Press **Copy key**, then **Done**. The key is shown once. Send it through a
    secure channel, not ordinary email or chat.
11. Ask the partner to call `GET /me`. Check **Recent requests** and the key's
    **Last used**.

Tell the partner: call from a server only; search text and caller addresses are
logged for 90 days (a key's last-used address and addresses named in alerts are
kept longer, see [Data retention](#data-retention)); do not put personal data in
`X-End-User` (an optional opaque id for their end user, at most 128 characters).

### With the admin API

The bearer is `LUCIUS_API_SECRET`. Partner keys do not work on admin routes.
Changes made this way are recorded as `staff-bearer`, not as a person. Partner
settings are camelCase; the key request takes `expires_in_days`. The values
below are examples. A collection or standard id that is not in the catalogue is
refused with 422.

```bash
BASE=https://lens.ies.org/api/admin/partners

curl -X POST "$BASE" \
  -H "Authorization: Bearer $LUCIUS_API_SECRET" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Example Lighting Calculator",
    "preset": "evaluation",
    "scopes": ["catalog", "illuminance"],
    "contactEmail": "dev@example.com",
    "collections": ["lighting applications"],
    "agreementEnds": "2027-12-31"
  }'
```

201 (abridged):

```json
{
  "partner": {
    "id": "ptn_q2r3s4t5u6v7",
    "name": "Example Lighting Calculator",
    "slug": "example-lighting-calculator",
    "status": "active",
    "preset": "evaluation",
    "scopes": ["catalog", "illuminance"],
    "collections": ["Lighting Applications"],
    "coverageSince": "2027-01-15",
    "autoSuspend": true,
    "agreementEnds": "2027-12-31"
  },
  "warnings": []
}
```

```bash
curl -X POST "$BASE/ptn_q2r3s4t5u6v7/keys" \
  -H "Authorization: Bearer $LUCIUS_API_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"label": "Production", "expires_in_days": 365}'
```

201. This is the only response that ever contains the key (`token`). The key
below is a placeholder.

```json
{
  "key": {
    "id": "abcdefghij",
    "partnerId": "ptn_q2r3s4t5u6v7",
    "label": "Production",
    "last4": "cdef",
    "status": "active",
    "createdAt": 1800026467,
    "createdBy": "staff-bearer",
    "expiresAt": 1831562467,
    "revokedAt": null,
    "revokedBy": null,
    "lastUsedAt": null,
    "lastUsedIp": null
  },
  "token": "lens_sk_live_<keyId>_<secret>"
}
```

To change a setting:

```bash
curl -X PATCH "$BASE/ptn_q2r3s4t5u6v7" \
  -H "Authorization: Bearer $LUCIUS_API_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"illumDailyNew": 20}'
```

The answer is `{ "partner": …, "warnings": [] }`, and `preset` is now `custom`.
Changes apply to the partner's next request.

## Choosing and tuning limits

### What each number means

Windows are UTC. The minute, day and month quota windows are fixed, not sliding.

| Label in the tab | Field | Evaluation | Standard | Enterprise | Meaning |
|---|---|---:|---:|---:|---|
| Requests per minute | `ratePerMinute` | 20 | 60 | 120 | Per clock minute. At most 600 |
| Requests per day | `dailyRequests` | 300 | 2,000 | 10,000 | Per UTC day |
| Requests per month | `monthlyRequests` | 3,000 | 30,000 | 200,000 | Per UTC calendar month |
| New values per day | `illumDailyNew` | 15 | 40 | 100 | New illuminance units per UTC day |
| New values per 30 days | `illum30dNew` | 60 | 250 | 600 | New units in the last 30 days, today included |
| Total new values | `illumCoverageCap` | 100 | 400 | 1,000 | Units since the coverage start date |
| Share of any one standard (%) | `illumPerStandardPct` | 20 | 35 | 60 | Of the standard's current rows, never less than 10 units (even if set to 0) |
| New passages per day | `passageDailyNew` | 20 | 60 | 150 | New passages per UTC day |
| New passages per 30 days | `passage30dNew` | 100 | 400 | 1,200 | In the last 30 days |
| Total new passages | `passageCoverageCap` | 200 | 1,500 | 5,000 | Since the coverage start date |
| Passages from any one standard | `passagePerStandard` | 10 | 25 | 60 | A plain count |
| Excerpt length (characters) | `snippetChars` | 200 | 280 | 400 | 40 to 500. Always the opening of the passage |

The plan numbers are a starting proposal in the code. IES has not confirmed them.

Rules:

- A record the partner already holds is **free** to receive again, on any day,
  with any key, even when budgets are used up or lowered. The request still
  counts against the quota.
- Identity is the record's content. Re-indexing a standard charges nothing again
  as long as the extracted content is the same. A changed printed value,
  footnote or row note makes a new illuminance record; a change to the general
  notes alone does not. A passage is new if its stored text changes, including
  when re-indexing splits the text differently.
- A request quota of 0 refuses everything. Quotas cannot be unlimited. Budgets
  can ("No limit").
- A budget with 1 unit left cannot give out a limit pair.
- `meta.budget.remaining` and `/me` do not show the per-standard cap, so a record
  can be withheld with `reason: "per_standard"` while all three remaining numbers
  are above zero.
- Presets set numbers only. Scopes, licence, storage hours and automatic
  suspension are separate. Choosing a named plan later overwrites all 12 numbers.

### How fast a partner can reach a cap

Daily budgets can be drawn within minutes. The table assumes a partner that takes
the full daily amount every day it can, starting on day 1, and is never
suspended.

| | Evaluation | Standard | Enterprise |
|---|---:|---:|---:|
| 30-day illuminance budget reached | day 4 | day 7 | day 6 |
| Total illuminance cap reached | day 33 (100) | day 34 (400) | day 34 (1,000) |
| 30-day passage budget reached | day 5 | day 7 | day 8 |
| Total passage cap reached | day 35 (200) | day 95 (1,500) | day 122 (5,000) |

With **automatic suspension** on, taking 80 % or more of the daily illuminance
budget on 3 days running (at least 12, 32 or 80 units) suspends the partner. The
check runs once a day at 10:00 UTC, so it can act on day 3 or 4. By then a
maximal client holds up to about 45, 120 or 300 units, plus whatever it takes on
day 4 before 10:00. It does not catch a client that stays under 80 % on one day
in three, and passages never cause suspension. The budgets are the real bound.

Per standard: a standard with 10 illuminance rows or fewer can be received whole
on any plan.

### Raising limits

- Find which limit is in the way: the partner window shows each budget, and
  **Coverage by standard** shows per-standard use.
- Check the agreement covers it, and look at **Recent requests**.
- Raise the smallest number that solves it. A higher daily budget does nothing if
  the 30-day or total cap is the one that is full.
- Raising the total cap is not the same as a coverage reset. Prefer raising the
  number for a partner that needs more, and reset only for a new agreement term.
- **Lowering** `illumDailyNew` can trigger automatic suspension. The daily check
  compares the last three days' use with the budget in force now.

## Key management

A key looks like `lens_sk_live_<10-character key id>_<64 hex characters>`. Only a
hash and the last 4 characters are stored, so a lost key cannot be recovered. A
partner can hold several live keys. All share the partner's limits and records.

The system sends no warning before a key expires. Note expiry dates when you
issue keys.

### Issue

Partner window, **API keys**, **Issue key**. Or `POST /:id/keys`.

### Rotate without downtime

1. Issue a second key.
2. The partner deploys it.
3. Watch **Last used** until the old key stops changing. It is updated at most
   once every 5 minutes.
4. **Revoke key** on the old one.

### Revoke

**Revoke key**, or `POST /:id/keys/:keyId/revoke`. It takes effect on the next
request and cannot be undone. The partner sees 401 `invalid_key`, the same answer
as for a wrong or expired key.

### Leaked key

1. Revoke it now. If you cannot tell which key leaked (**Ends in** shows the last
   4 characters), suspend the partner.
2. Issue a new key and send it through a secure channel.
3. In **Recent requests**, or `GET /:id/requests?limit=200`, look for unfamiliar
   addresses, countries and search text. Only the API answer shows which key
   made each request (`key_id`). The log goes back 90 days.
4. Check **Coverage by standard** and open alerts for what was drawn.
5. Consider setting **Allowed IP addresses**.
6. Records drawn with the leaked key count against the partner's budgets and
   appear on its statement. Agree with the partner how to treat that. A coverage
   reset restarts the total and per-standard caps but does not restore the daily
   or 30-day budgets, and does not take data back.

A key sent over plain `http://` in production is refused with "Use https. Replace
any key sent over plain http." Treat it as leaked. These refusals are answered
before the key is read, so nothing identifies the partner in the logs.

## Monitoring

### The tab

- **Banner**: says when migration 0034 is missing or the API is switched OFF.
- **Cards**: Active partners (and suspended), Requests today, Open alerts.
- **Alerts**: severity, title, partner, day, what happened, "What to do", and
  **Acknowledge**. Tick **Include acknowledged** to see old ones.
- **Partner table**: Partner, Plan, Status, Last call, Requests today, This month,
  Data used (of total cap), Open alerts, **Open**. Bars turn amber at 50 %, orange
  at 80 %, red at 100 %.
- **Partner window**: status, "Coverage counted since …", **Suspend** or
  **Resume**, **Reset coverage**, How much has been used, Requests, last 30
  days, Coverage by standard, API keys, Recent requests (latest 50), Limits and
  settings, History of changes.

Days and times are UTC. The newest request can be missing for a moment, because
logging happens after the answer.

### Alerts

One alert per partner, UTC day and kind. Illuminance and passages alert
separately. Budget and per-standard alerts are raised at once and checked again by
the daily job (10:00 UTC, for yesterday and today). `high_novelty` is checked
both at once and daily. The last four kinds in the table are found by the daily
job only. Warn and critical alerts are emailed. Info alerts are not. A budget
that stays full does not alert again on later days.

| Alert | Severity | Meaning | Check | Action |
|---|---|---|---|---|
| `budget_50` | info | A daily, 30-day or total budget passed 50 % | Is this expected? | None if so |
| `budget_80` | warn | Passed 80 % | Which window; recent queries | Contact the partner if unexpected |
| `budget_100` | critical | A budget is full, or a record was refused for lack of room | Is the use within the agreement? | New records are being withheld. Raise the limit only if agreed |
| `standard_cap_reached` | critical (illuminance), warn (passages) | The most allowed from one standard was reached. **No suspension** | Do the queries walk through one standard? | Suspend by hand if it is copying. Otherwise none |
| `high_novelty` | warn | At least 50 records returned in a day and new units over 70 % of that number | Queries that look systematic | Ask the partner; suspend if copying |
| `quota_exhausted` | warn | Requests refused for the daily or monthly quota | Volume and possible loops in their software | Raise the quota only if the agreement covers it |
| `auth_failures` | warn | 50 or more refused keys or addresses in a day | For a named partner: an old or revoked key, or a new server address. For "Unidentified callers": key guessing or a scanner | Ask the partner to check, revoke if they do not recognise it. For unidentified callers, look at the Cloudflare logs |
| `shared_ip` | warn | Two or more partners called from one address | Whether they are independent. A shared host or proxy is an innocent cause | None, or treat as one customer |
| `daily_budget_streak` | critical | 80 % or more of the daily illuminance budget on each of 3 days running | The request log and coverage | The partner is suspended if automatic suspension is on. Otherwise decide by hand |

Note on `high_novelty`: it divides units by records, so limit pairs push it up and
it can exceed 100 %. It needs more than 35 new units, so the Evaluation daily
budgets (15 and 20) cannot trigger it.

An unlimited budget raises no budget alert.

### Automatic suspension and resuming

Only `daily_budget_streak` suspends, and only with automatic suspension on. The
partner is suspended by `system` with the reason "Automatic suspension: 80% or
more of the daily illuminance budget used 3 days running." Keys are not revoked.
The history shows it as "Suspended". If the alert says automatic suspension
FAILED, suspend by hand at once.

To resume:

1. Read the alert, **Recent requests** and **Coverage by standard**.
2. Speak to the partner.
3. Press **Resume** and confirm, or `POST /:id/resume`.

The same finding does not suspend again. A later day that brings a new run of 3
days to 80 % does, and days from before the suspension count towards that run. So
one more heavy day just after resuming can suspend the partner again. If the
partner's normal use is that high, raise the daily budget (within the agreement)
or turn automatic suspension off.

### Coverage reset

**Reset coverage** (with a reason), or `POST /:id/coverage-reset`. It moves the
coverage start date to today, so the total and per-standard caps start again.

- Appropriate: a renewed agreement term, or another written decision by IES to
  grant a new allowance. Whether this happens at renewal only or yearly is not
  decided.
- Not appropriate: to clear an alert, or to get round a limit you could raise.
- It does not change the daily or 30-day budgets, or remove anything the partner
  holds (that stays free to repeat). What was given out earlier on the reset day
  still counts.
- It is audited as `partner.coverage_reset` with the actor, reason, and old and
  new dates.
- It does not resume a suspended partner.

## Monthly statement

In the tab, pick a month and press **Download monthly statement (CSV)**. Or:

```bash
curl -H "Authorization: Bearer $LUCIUS_API_SECRET" \
  "https://lens.ies.org/api/admin/partners/statement.csv?month=2027-01"
```

The file is `lens-partner-statement-YYYY-MM.csv`, one row per partner that existed
by the end of the month, with or without traffic. It holds counts, not prices or
amounts.

| Column | Meaning |
|---|---|
| `partner` | Company name |
| `partner_id` | |
| `agreement_ref` | The agreement reference in force now |
| `period` | `YYYY-MM` |
| `requests` | Billable requests, including ones that failed on input or licence |
| `requests_by_endpoint` | `endpoint: count`, separated by `; ` |
| `errors` | Error answers, refusals before the quota included, so it can exceed `requests` |
| `illuminance_new_records` | Records first given out this month |
| `illuminance_new_units` | The same in units |
| `illuminance_repeat_records` | Returns of records already held |
| `passage_new_records` | |
| `passage_new_units` | |
| `passage_repeat_records` | |
| `withheld` | Placeholders returned |
| `illuminance_coverage_units` | Units since the coverage start date in force at month end |
| `illuminance_coverage_cap` | The cap in force **now**, not then; `unlimited` if none |
| `illuminance_coverage_pct` | Whole percent, rounded down; blank if no cap or a cap of 0 |
| `suspensions` | Number of suspensions in the month |
| `suspension_detail` | Date, who and reason for each |

Repeat counts come from the request totals, which can in rare cases lose a write.
New records come from the ledger, which cannot. When the burst limiter has
tripped, refusal totals are estimates.

## Offboarding

1. **Suspend** with a reason. Access stops on the next request.
2. **Revoke** every key. The partner now sees 401 rather than 403.
3. Set **Agreement ends** to the last day, for the record. Setting it alone also
   stops access from the following day, while the status still reads active.
4. Download the final statements.
5. Remind the partner of the contract terms on stored answers, attribution,
   redistribution and AI training. These are contractual; nothing technical
   enforces them.

**Partners are never deleted.** There is no delete route. The partner record, its
keys, ledger, daily totals, alerts and audit trail are the billing record and the
evidence of what was given to whom. If a partner returns, reuse the record
(**Resume**, then issue a new key) so that what they already hold still counts.

## Data retention

| Data | Kept |
|---|---|
| `partner_requests`: search text (first 200 characters, refused queries included), filters, caller address, country, user agent (first 120 characters), hashed end-user id | **90 days**, then deleted by the daily job |
| `partner_counters` | Removed by the daily job after their window ends |
| `partner_disclosures`, `partner_usage_daily`, `partner_usage_standard_daily`, `partner_alerts`, `partner_audit`, `partners`, `partner_keys` | Indefinitely |

Two of the indefinite tables hold caller addresses: `partner_keys` keeps each
key's last-used address, and the detail of a `shared_ip` alert in
`partner_alerts` lists the addresses concerned.

Keys, response bodies and the raw `X-End-User` value are never logged. The
end-user id is stored as a per-partner keyed hash. Partner traffic is not written
to the member search log.

The daily job also runs while `PARTNER_API` is off.

The member side keeps one short-lived table of its own, `search_pin_daily`
(hashed row codes per account and day); the same job deletes each day once it is
over. See [Member-facing endpoints](#member-facing-endpoints).

## Incident playbooks

Worker logs: `npx wrangler tail`.

### Suspected scraping

1. **Suspend** the partner. It is immediate, needs no deploy and is reversible.
2. Open **Recent requests**. Look for queries that step through a table or a
   standard, high **New** counts and unfamiliar addresses. Save what you need:
   the log is deleted after 90 days.
3. Check **Coverage by standard** and `GET /:id/usage?days=365`.
4. Check for `shared_ip` alerts and a second partner with the same email domain.
5. If the key may be stolen, follow [Leaked key](#leaked-key).
6. Take it to whoever owns the agreement. Data already given cannot be recalled.
7. Before resuming, consider lower budgets or an address allowlist. Do not reset
   coverage.

### Database outage

The API **fails closed**. If D1 cannot be read or written while checking the key
or quota or charging a budget, the answer is 503 `service_unavailable` and nothing
is given out. No `Retry-After` is sent. A search engine failure is also 503, and
that request has spent quota. Request log rows can be lost during the outage.

Look for `partner_api_unavailable`, `partner authentication unavailable`,
`partner_api_error` and `partner_log_error` in the logs. There is nothing to reset
afterwards. If the daily job failed, its next run covers yesterday and today only.

### Runaway client

A loop in a partner's software is stopped by the per-minute, daily and monthly
quotas (429 with `Retry-After`) and by the 600 per minute burst limit.

- Tell the partner. Requests that fail on input still spend quota, so a broken
  loop can use up their month.
- To slow it, lower **Requests per minute**. To stop it, suspend. Suspension
  stops the content; the requests still arrive until the client stops.
- For a flood from many addresses or with bad keys, tighten the Cloudflare WAF
  rule.

### Emergency kill switch

Set `PARTNER_API = "off"` in `wrangler.toml` and run `npm run deploy`. Every
partner path becomes a 404. Nothing is lost, and the staff tab keeps working. The
deploy ships whatever is in the working tree, so deploy from a known good commit.

To stop one partner, suspend it instead.

## Known limitations

### Of the Partner API

- **Budgets bound disclosure; they do not prevent it.** Up to its caps a partner
  does receive the data, and nothing technical stops it storing or passing it on.
  Independent partners could combine what they hold.
- Budgets are per partner record. One company set up twice has two budgets. The
  only warning is the shared email domain.
- The tab says "so no one can copy a whole standard". That is too strong: a
  standard with 10 rows or fewer can be received whole, and so can any standard
  under "No limit" or a 100 % share.
- The per-standard cap is not visible to partners.
- Alerts are found after the fact. Automatic suspension runs once a day.
- Burst limits are approximate.
- Search looks at a limited pool, so filters can return fewer records than exist.
  An empty list does not prove that IES has no recommendation.
- `library_url` and source links open the IES Lighting Library, which applies its
  own access rules. The API grants no reading access.
- Not available in version 1: fetching a record by id, superseded content,
  AI-written answers, bulk export, webhooks to partners, test keys, browser
  (CORS) access, a partner self-service portal, per-key limits or scopes, and
  prices or invoices.

### Member-facing endpoints

These are the existing IES Lens endpoints, not the Partner API. Partner keys do
not open them. The routes that handed a member account far more than a partner's
budgets allow have been closed or bounded. Confirm that the deployed Worker
includes these changes.

While IES Lens is in staff-only mode (the `LENSY_ACCESS_MODE` value in
`wrangler.toml`; the switch on the /admin **Users** tab overrides it), only staff
sessions pass, apart from the public pages and shared collection links.

Closed by commit c2083e6:

| Endpoint | What it does now | Who can call it |
|---|---|---|
| `GET /api/applications` and `/api/applications/:code` | Full illuminance rows | IES administrators, or the staff bearer |
| `GET /api/standards/:id` | Catalogue fields only. The stored row goes to administrators and the staff bearer | Any signed-in session |
| `POST /api/search` with `"debug": true` | The flag is ignored unless the caller is staff; the search runs normally, with caching | Honoured for staff sessions (the test search analytics uses, which includes the `ies-staff` role and `staff` invitations) and the staff bearer |

`/api/applications/names` (names only, never a value) stays open to anyone who
may search. Only subscribers and staff get row codes with the names.

Closed or bounded since:

| What | What it does now | Who it applies to |
|---|---|---|
| Reading saved rows back (`GET /api/projects/:id`, its export, the responses to `PATCH`) | No illuminance values or table notes. The stored snapshot is kept whole, but only names are sent. One save takes at most 250 items, a collection holds 1,000, an account 500 collections | Every account, staff included |
| Shared collection link | Sends named collection fields only, no longer the owner's email or internal columns | Anyone with the link |
| Comma lists in search | At most 8 different parts are searched, the rest are dropped without a notice, and results stay within the request's limit. Usage counts it as that many searches | Every searcher |
| Picked rows (`filters.application_codes`) | Honoured only when the query and codes are what one suggestion click sends | Subscribers. Ignored from non-subscribers; staff are not limited |
| Daily allowance of picked rows | 300 distinct rows per account per UTC day (`LENSY_DAILY_PIN_CODES`). Over it the search runs without them | Subscribers |
| Rate limit | 60 searches per minute per account, as well as per address. Approximate, and allows the request if the limiter fails | Every signed-in searcher; the address limit covers everyone |
| Usage alerting | The daily job reports accounts over 1,500 rows in the last full day or 5,000 in the last 7, in the Worker log and to `LENSY_USAGE_ALERT_EMAIL`. It blocks nothing. The usage CSV export does not include the new columns yet | Non-staff accounts |

With `LENSY_LITE` off, a search carries no account: picked rows are ignored unless
the allowance is off, and nothing is counted per account.

**Still open, whatever ships:** a subscriber can collect illuminance values
through ordinary search, which has no daily cap. Detection reports it after the
fact. IES must accept this or set a subscriber cap. The limits, assuming a table
of about 2,500 rows:

- By suggestion, 300 distinct rows per UTC day, so about 9 days for the table
  (600 within minutes across midnight UTC). Neighbouring rows also come back and
  do not count against the 300.
- By ordinary search, about 50 rows per search and at most about 86. At 60
  searches a minute the theoretical best case for the table is about 50
  searches. Overlap between results will slow this; it has not been measured on
  the live index.
- About 700 rows a day stays under both alert levels and still takes the table in
  about 4 days.

Decisions for IES:

- Accept collection through ordinary search in writing, or set a daily cap on
  distinct rows. The 300-row allowance does not protect the table by itself.
- "Staff" means two things. Raw rows and the stored standards row need
  administrator rights or the bearer. `debug` also accepts the `ies-staff` role
  and `staff` invitations. Confirm that non-administrator staff should have it.
- Outlines (`/api/standards/:id/outline`) are open to every signed-in account,
  whatever its tier.
- Bookmarks no longer return values. Confirm that is what IES wants.

### Open decisions

These are gathered from placeholders in the code and configuration. None is
decided.

- Prices and plan numbers.
- Terms text. The code sends version `2026-12`; no terms document is in the
  repository. Storage period and attribution wording need sign-off.
- Standards to exclude. The list is empty. Whether IES may sublicense joint
  standards is a legal question.
- Which data groups partners may have.
- The alert inbox, and who acts on alerts, including out of hours.
- Whether automatic suspension is acceptable for paying partners, and who may
  resume.
- When to reset coverage.
- Support contact, response times and availability commitment. Error messages say
  "Contact IES" without an address.
- Privacy: the 90-day log, and usage and ledger kept indefinitely.
- First partners and opening date.
- Key hand-over channel, default key lifetime, and whether an address allowlist
  is required.
- Alert sender address.
- Relevance floors, after trying real questions.

## Admin API reference

Prefix: `/api/admin/partners`. Access is a signed-in IES administrator (writes
need a same-origin request) or `Authorization: Bearer <LUCIUS_API_SECRET>`. These
routes work while the Partner API is off.

| Method and path | Request | Response |
|---|---|---|
| `GET` (prefix) | | `{ apiEnabled, partners, unidentifiedAlerts }`; each partner adds `requestsToday`, `requestsMonth`, `budgetPct`, `activeKeys`, `lastCallAt`, `openAlerts` |
| `POST` (prefix) | `name` required; `slug`, `preset`, any setting | 201 `{ partner, warnings }` |
| `GET /:id` | | `{ partner, keys, budgets, counters }` |
| `PATCH /:id` | any setting | `{ partner, warnings }` |
| `POST /:id/suspend` | `{ reason }` (required, at most 500) | `{ partner, changed }`. `changed: false`: already suspended, the first reason stands |
| `POST /:id/resume` | | `{ partner, changed }` |
| `POST /:id/keys` | `{ label?, expires_in_days? }` (at most 80 characters; 1 to 3650) | 201 `{ key, token }` |
| `POST /:id/keys/:keyId/revoke` | | `{ key }` |
| `POST /:id/coverage-reset` | `{ reason }` (required) | `{ partner }` |
| `GET /:id/usage?days=` | default 30, at most 365 | `{ days, by_endpoint, by_standard }` |
| `GET /:id/requests?limit=` | default 50, at most 200 | `{ requests }`, newest first |
| `GET /:id/coverage` | | `{ coverageSince, illuminance, passage }`, each kind `{ total, standards }` |
| `GET /:id/audit?limit=` | default 100, at most 500 | `{ audit }` |
| `GET /alerts?status=open&partner_id=&limit=` | default 100, at most 500; without `status=open`, all | `{ alerts }` with `title`, `sentence`, `recommendedAction` |
| `POST /alerts/:id/ack` | | `{ alert }` |
| `GET /statement.csv?month=YYYY-MM` | `month` required | CSV |

Settings accepted by `POST` and `PATCH` (unknown fields are refused; `slug` only
on creation):

| Setting | Limit |
|---|---|
| `name` | required, at most 120 |
| `contactName` | at most 120 |
| `contactEmail` | a valid address, at most 254; stored in lower case |
| `preset` | `evaluation`, `standard`, `enterprise`, `custom` |
| `scopes` | at least one of `catalog`, `outline`, `definitions`, `illuminance`, `passages` |
| `standardsAllowlist`, `collections` | at most 500 and 50 entries; `null` = no restriction; `[]` licenses nothing from that list |
| `ipAllowlist` | at most 100 addresses or CIDR ranges; `null` or `[]` = any address |
| `cacheTtlHours` | 0 to 720 |
| `termsVersion`, `agreementRef`, `notes` | at most 40, 200 and 4000 |
| `agreementEnds` | `YYYY-MM-DD` |
| `autoSuspend` | boolean |
| `ratePerMinute` | 0 to 600 |
| `dailyRequests`, `monthlyRequests` | 0 to 100,000,000 |
| The eight budgets (`illum…` and `passage…`) | whole number from 0, or `null` for unlimited; `illumPerStandardPct` 0 to 100 |
| `snippetChars` | 40 to 500 |

`POST` without `preset` or `scopes` gives the Evaluation numbers and `catalog`
only.

Errors have the shape `{ error, code, field? }`:

| Status | `code` | Meaning |
|---|---|---|
| 400 | `invalid_request` | Unreadable body, unknown field on an action, or a missing `month` |
| 404 | `not_found` | No such route, partner, key or alert |
| 409 | `conflict` | The slug is taken |
| 409 | `migration_required` | Migration 0034 is not applied. The partner list and the alert list instead answer 200 with `migration_required: true` |
| 422 | `validation` | A value is refused; `field` names it |
| 500 | `internal_error` | Check the Worker logs (`partner admin failed:`) |

The staff gate itself answers 401, 403 or 503.

Audit actions: `partner.create`, `partner.update` (from and to), `partner.suspend`,
`partner.resume`, `partner.coverage_reset`, `key.create`, `key.revoke`,
`alert.ack`.

## Testing

Tests need Node 20 or newer.

```bash
npm test                    # all tests
npx vitest run partner      # the partner tests: 421 tests in 10 files when written
npm run typecheck
```

### The real-SQLite shim

`src/lib/partner-test-db.js` is a test-only database with the shape of D1 on top
of `better-sqlite3`. The partner SQL is executed, not pattern-matched, because the
statements that enforce quotas and budgets are the product.

- `makePartnerTestDb({ standards, applications, definitions })` builds the schema
  by running every file in `migrations/` in order, then inserts the fixtures.
- `migrated: false` stops before 0034, which is how production looks between
  deploy and migration.
- It copies these D1 behaviours: errors on execution, immutable `bind()`,
  `undefined` refused, the 100-parameter ceiling, a wrong parameter count refused,
  `batch()` as one transaction, and the result shape. It is not D1; other
  behaviour is not reproduced.
- For tests: `queries` (every statement run), `failWith(error)` to simulate an
  outage, `rows(sql, …)` and `insert(table, row)`.

The API tests call `handlePartnerApi` with an injected clock, random source and
search function, so no AI or search index is needed. Search quality and the
Cloudflare limiters are therefore not covered; check them with the staging list.
`src/frontend/admin/partners-tab.test.js` fails if the presets in the tab differ
from those in `partner-types.ts`.
