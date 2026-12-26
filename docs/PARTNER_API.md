# IES Lens Partner API v1

For developers at organizations that the Illuminating Engineering Society (IES)
has approved to use this API. It gives your server read access to the IES
catalogue, document outlines, definitions, illuminance recommendations and short
passages from current IES standards, within the limits of your agreement.

Every standard value, category, passage, definition, note, page number and
Library link in the examples is **illustrative**. It is invented and is not IES
guidance. The key, partner and limits shown are examples too.

## Contents

- [Overview and base URL](#overview-and-base-url)
- [Getting access](#getting-access)
- [Quick start](#quick-start)
- [Authentication](#authentication)
- [Conventions](#conventions)
- [Data groups and scopes](#data-groups-and-scopes)
- [Endpoints](#endpoints)
- [Rate limits and quotas](#rate-limits-and-quotas)
- [Disclosure budgets](#disclosure-budgets)
- [Errors](#errors)
- [Licence terms in the API](#licence-terms-in-the-api)
- [Best practices](#best-practices)
- [Changelog and versioning](#changelog-and-versioning)
- [Not in v1](#not-in-v1)
- [Support](#support)

## Overview and base URL

```
https://lens.ies.org/api/partner/v1
```

All paths in this document are below that URL. The API is JSON over HTTPS and is
read-only. The two searches use `POST` only to carry a JSON body.

| Method and path | Returns | Scope |
|---|---|---|
| [`GET /me`](#get-me) | Your account, limits and remaining allowances | any valid key |
| [`GET /usage`](#get-usage) | Your request counts by day and endpoint | any valid key |
| [`GET /collections`](#get-collections) | Collections of standards | `catalog` |
| [`GET /standards`](#get-standards) | Standards you are licensed for | `catalog` |
| [`GET /standards/{standard_id}`](#get-standardsstandard_id) | One standard | `catalog` |
| [`GET /standards/{standard_id}/outline`](#get-standardsstandard_idoutline) | Its section headings | `outline` |
| [`GET /definitions`](#get-definitions) | Definitions of lighting terms | `definitions` |
| [`POST /illuminance/search`](#post-illuminancesearch) | Illuminance recommendations | `illuminance` |
| [`POST /passages/search`](#post-passagessearch) | Short excerpts of running text | `passages` |

Illuminance is the amount of light that falls on a surface. It is measured in
lux (lx) or footcandles (fc).

A machine-readable description of the API is in
[partner-api-v1.openapi.yaml](partner-api-v1.openapi.yaml). Only current
editions are served. There is no sandbox or test environment: every call you
make with your key is real.

## Getting access

IES staff create your partner account and issue your keys. There is no
self-service portal. To change a key, limit, scope, licensed standard or address
list, ask your IES partner contact.

| Topic | Rule |
|---|---|
| Key format | `lens_sk_live_<key id>_<secret>`. The key id is 10 characters and is not secret. The secret is 64 hexadecimal characters. |
| Shown once | The full key is shown only when it is issued. IES cannot recover it. If it is lost, ask for a new one. |
| Expiry | A key may have an expiry date, set when it is issued, or none. `GET /me` returns it as `key.expires_at`. |
| Rotation | You can hold several live keys. Ask for a new key, deploy it, then ask IES to revoke the old one. Revocation is permanent. |
| Shared limits | Quotas and budgets belong to your account, not to a key. A second key adds no capacity. |
| IP allowlist | Optional. IES can restrict your account to up to 100 IPv4 or IPv6 addresses or CIDR ranges (address blocks such as `203.0.113.0/24`). Other addresses get `403 ip_not_allowed`. |
| Agreement end | If your agreement has an end date, access works through that day (UTC). From the next day every key gets `403 partner_suspended`. |
| Suspension | IES can suspend your account. Sustained heavy use of the illuminance budget can suspend it automatically. Every key then gets `403 partner_suspended` until IES restores access. |

**Use the key on your server only.** Do not put it in a web page, a mobile app
or anything else your users can read. The API sends no CORS (cross-origin
resource sharing) headers, so a browser page cannot read its answers, and an
`OPTIONS` request to an endpoint returns 405.

## Quick start

Keep the key in an environment variable.

```sh
export IES_LENS_KEY='lens_sk_live_…'
```

Check the key and see your scopes and limits.

```sh
curl https://lens.ies.org/api/partner/v1/me \
  -H "Authorization: Bearer $IES_LENS_KEY"
```

Search for an illuminance recommendation (needs the `illuminance` scope).

```sh
curl https://lens.ies.org/api/partner/v1/illuminance/search \
  -H "Authorization: Bearer $IES_LENS_KEY" \
  -H "Content-Type: application/json" \
  -d '{"query": "classroom general instruction", "filters": {"indoor_outdoor": "Indoor"}, "units": "both", "limit": 2}'
```

Node (18 or later, ES module):

```js
const res = await fetch('https://lens.ies.org/api/partner/v1/illuminance/search', {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${process.env.IES_LENS_KEY}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({ query: 'classroom general instruction', limit: 2 }),
});
const body = await res.json();
if (!res.ok) throw new Error(`${body.error.code} (${body.request_id})`);

for (const record of body.data) {
  if (record.withheld) {
    console.log(record.rank, 'not available under your current allowance');
    continue;
  }
  console.log(record.rank, record.application.path.join(' > '));
  console.log(record.horizontal, record.vertical, record.task);
  console.log(record.footnotes, record.general_notes, record.application_notes);
  console.log(record.source.citation);
  if (record.authority_notice) console.log(record.authority_notice);
  console.log(body.meta.terms.attribution);
}
```

Python (standard library only):

```python
import json
import os
import urllib.error
import urllib.request

request = urllib.request.Request(
    "https://lens.ies.org/api/partner/v1/illuminance/search",
    data=json.dumps({"query": "classroom general instruction", "limit": 2}).encode(),
    headers={
        "Authorization": f"Bearer {os.environ['IES_LENS_KEY']}",
        "Content-Type": "application/json",
    },
)
try:
    with urllib.request.urlopen(request, timeout=30) as response:
        body = json.load(response)
except urllib.error.HTTPError as error:
    body = json.load(error)
    raise SystemExit(f"{body['error']['code']} ({body['request_id']})")

for record in body["data"]:
    if record.get("withheld"):
        print(record["rank"], "not available under your current allowance")
        continue
    print(record["rank"], " > ".join(record["application"]["path"]))
    for key in ("horizontal", "vertical", "task", "footnotes", "general_notes",
                "application_notes", "authority_notice"):
        if key in record:
            print(key, record[key])
    print(record["source"]["citation"])
    print(body["meta"]["terms"]["attribution"])
```

These snippets print the main fields only. A product must show all the context
that comes with a value: see [Licence terms in the API](#licence-terms-in-the-api).

## Authentication

Send the key in the `Authorization` header on every request.

```
Authorization: Bearer <key>
```

A missing, malformed, unknown, revoked or expired key gets the same answer,
`401 invalid_key`, with the header `WWW-Authenticate: Bearer`. Repeated refused
calls from one address (401, `partner_suspended` or `ip_not_allowed`) can get
`429 rate_limited` instead.

```http
GET https://lens.ies.org/api/partner/v1/me HTTP/1.1
```

```http
HTTP/1.1 401
Cache-Control: no-store
Content-Type: application/json; charset=utf-8
Strict-Transport-Security: max-age=31536000
WWW-Authenticate: Bearer
X-Content-Type-Options: nosniff
X-Request-Id: req_be50587152d20a60d75a5423

{
  "request_id": "req_be50587152d20a60d75a5423",
  "error": {
    "code": "invalid_key",
    "message": "A valid API key is required: Authorization: Bearer <key>."
  }
}
```

Use `https`. A plain `http` request is refused with `400 invalid_request` and the
message "Use https. Replace any key sent over plain http." If that happens, ask
IES to replace the key.

## Conventions

### Response envelope

A successful answer is always HTTP 200.

```
{ "request_id": string,
  "data": object or array,
  "meta": { "terms": object, "budget": object, "next_cursor": string } }
```

`meta.terms` is on every successful answer. `meta.budget` is on the two search
endpoints only. `meta.next_cursor` is on `GET /standards` only, when another page
exists.

An error answer has no `data`:

```
{ "request_id": string,
  "error": { "code": string, "message": string, "field": string, "superseded_by": string } }
```

`field` and `superseded_by` appear only where they apply.

Optional fields are left out. They are not sent as `null` or `""`. `0` and
`false` are real values. The exceptions that can be `null` are `key.label`,
`key.expires_at`, a budget's `limit` and `remaining`, and the numbers in
`meta.budget.remaining`. For budgets, `null` means unlimited.

Ignore response fields you do not recognize.

### Request ids

Every answer has an `X-Request-Id` header, `req_` followed by 24 hexadecimal
characters. It equals `request_id` in the body. Log it, and quote it when you
contact IES.

### Request headers

| Header | Required | Notes |
|---|---|---|
| `Authorization` | yes | `Bearer <key>` |
| `Content-Type` | on `POST` | `application/json`. Parameters such as `charset` are ignored. |
| `X-End-User` | no | Your own opaque id for the person behind the request, at most 128 characters. A longer one is `400 invalid_request` with `field: "X-End-User"`. |
| `User-Agent` | no | Logged. |

Do not put names, email addresses or other personal data in `X-End-User`. IES
stores only a keyed hash of it, specific to your account.

### Response headers

Every answer carries `Content-Type: application/json; charset=utf-8`,
`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`,
`Strict-Transport-Security: max-age=31536000` and `X-Request-Id`. See
[Rate limits and quotas](#rate-limits-and-quotas) for the rate headers.

### Request rules

- Paths match exactly. A trailing slash (`/me/`) is a 404.
- A `GET` accepts only the query parameters listed for it. Any other is
  `400 unknown_field`. A repeated parameter is `400 invalid_request`.
- A `POST` accepts no URL parameters. Its body is a UTF-8 JSON object of at most
  4096 bytes. Unknown members are `400 unknown_field`. JSON that is not an
  object is `400 invalid_request` with `field: "body"`.
- A wrong method is `405`, with an `Allow` header.

### What IES records

IES keeps a log entry for 90 days for each request that counts against your
quota, including one that then fails: the time, the key id, the endpoint, status,
result counts and duration, filters and options, the first 200 characters of the
search text (`query`, `q` or `term`), the caller's IP address and country, the
first 120 characters of `User-Agent`, and the hash of `X-End-User`.

These are kept without a set end date: usage totals (including counts of refused
calls), the record of what your account has received, and the time and IP address
of each key's most recent use. The secret part of a key, response bodies and the
raw `X-End-User` value are not logged. Tell your users
what you send, as your own privacy obligations require.

### Units

Where a request has `units`, it takes `lux`, `fc` or `both` (the default).
Values are the ones printed in the standard. They are never converted or
rounded. Heights are `height_m` (metres) and `height_ft` (feet).

A budget "unit" is something else: see [Disclosure budgets](#disclosure-budgets).

### Ids

| Id | Format | Notes |
|---|---|---|
| `standard_id` | catalogue id, e.g. `RP-10-20`, `LM-79-19+E1` | Matched exactly, including letter case. At most 100 characters. |
| `record_id`, `passage_id` | `rec_` and 22 characters | The same for your account while the underlying content is unchanged. Differs between accounts. Cannot be fetched by id in v1. |
| `partner.id` | `ptn_` and 12 characters | |

In a path, `standard_id` is percent-decoded once. `+` is a literal plus, so
`LM-79-19+E1` and `LM-79-19%2BE1` both work.

### Pagination

Only `GET /standards` is paged. Pass `meta.next_cursor` back as `cursor`, with
the same filters. The cursor is opaque: do not build or parse it. The last page
has no `next_cursor`. Search results are not paged.

### Time

All days and months are UTC. Daily quotas and budgets change over at 00:00 UTC.
`resets_at`, `expires_at` and `X-RateLimit-Reset` are Unix epoch seconds.

### Versioning

The major version is in the path (`/v1`). IES has not yet published a policy on
deprecation or notice periods. Write your client to ignore new response fields.
Send only the request fields listed here: others are refused.

## Data groups and scopes

A scope is a group of data your account may use. IES sets your scopes by
agreement. A call without the scope gets `403 scope_not_granted`.

| Scope | Gives | Limited by |
|---|---|---|
| `catalog` | Collections and standards | request quotas |
| `outline` | Section headings and page links | request quotas |
| `definitions` | Definitions from ANSI/IES LS-1 | request quotas |
| `illuminance` | Illuminance records | request quotas and disclosure budget |
| `passages` | Passage excerpts | request quotas and disclosure budget |

Your licence also sets which standards you can see: all current standards, or a
list of standards and collections. A current standard newly added to a licensed
collection is included automatically. IES may also withhold particular standards
from all partners. Standards outside your licence do not appear in lists or
search results. `GET /definitions` is not restricted by your list of standards.
It returns an empty list if IES withholds LS-1 from all partners.

## Endpoints

Any endpoint can return `invalid_key`, `partner_suspended`, `ip_not_allowed`,
`rate_limited`, `daily_quota_exceeded`, `monthly_quota_exceeded`,
`method_not_allowed`, `not_found`, `invalid_request`, `unknown_field`,
`internal_error` and `service_unavailable`. Endpoints that need a scope can also
return `scope_not_granted`. See [Errors](#errors). The sections below list only
what is specific to each endpoint.

### GET /me

Your account, key, scopes, licence, limits, quota use and budget use. It takes
no parameters. It counts against your request quota.

```http
GET https://lens.ies.org/api/partner/v1/me HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
```

Response, `200`:

```json
{
  "request_id": "req_1ace54816ad76bb905050dcd",
  "data": {
    "partner": {
      "id": "ptn_a2b3c4d5e6f7",
      "name": "Example Design Software",
      "status": "active"
    },
    "key": {
      "id": "abcdefghij",
      "label": "Production server",
      "expires_at": 1815578407
    },
    "scopes": [
      "catalog",
      "outline",
      "definitions",
      "illuminance",
      "passages"
    ],
    "licensed_standards": "all",
    "limits": {
      "rate_per_minute": 60,
      "daily_requests": 2000,
      "monthly_requests": 30000,
      "snippet_chars": 280
    },
    "usage": {
      "minute": {
        "used": 1,
        "limit": 60,
        "remaining": 59,
        "resets_at": 1800026460
      },
      "day": {
        "used": 1,
        "limit": 2000,
        "remaining": 1999,
        "resets_at": 1800057600
      },
      "month": {
        "used": 1,
        "limit": 30000,
        "remaining": 29999,
        "resets_at": 1801440000
      }
    },
    "budgets": {
      "illuminance": {
        "daily": {
          "used": 0,
          "limit": 40,
          "remaining": 40
        },
        "rolling_30d": {
          "used": 0,
          "limit": 250,
          "remaining": 250
        },
        "coverage": {
          "used": 0,
          "limit": 400,
          "remaining": 400
        }
      },
      "passage": {
        "daily": {
          "used": 0,
          "limit": 60,
          "remaining": 60
        },
        "rolling_30d": {
          "used": 0,
          "limit": 400,
          "remaining": 400
        },
        "coverage": {
          "used": 0,
          "limit": 1500,
          "remaining": 1500
        }
      }
    },
    "terms": {
      "cache_ttl_hours": 24,
      "attribution": "© Illuminating Engineering Society (IES). Used under license.",
      "redistribution_prohibited": true,
      "ai_training_prohibited": true,
      "terms_version": "2026-12"
    }
  },
  "meta": {
    "terms": {
      "cache_ttl_hours": 24,
      "attribution": "© Illuminating Engineering Society (IES). Used under license.",
      "redistribution_prohibited": true,
      "ai_training_prohibited": true,
      "terms_version": "2026-12"
    }
  }
}
```

| Field | Type | Meaning |
|---|---|---|
| `partner.id`, `partner.name` | string | Your account |
| `partner.status` | string | Always `active` here: a suspended account gets a 403 instead |
| `key.id` | string | The public part of the key in use |
| `key.label` | string or null | Label given at issue |
| `key.expires_at` | integer or null | Epoch seconds. `null` = no expiry |
| `scopes` | string[] | Your scopes |
| `licensed_standards` | `"all"` or string[] | `"all"` = all current standards, apart from any IES withholds from all partners |
| `limits.rate_per_minute`, `.daily_requests`, `.monthly_requests` | integer | Request quotas |
| `limits.snippet_chars` | integer | Longest passage excerpt you receive, in characters |
| `usage.minute`, `.day`, `.month` | object | `used` (includes this call), `limit`, `remaining`, `resets_at` |
| `budgets.illuminance`, `budgets.passage` | object | `daily`, `rolling_30d`, `coverage`, each with `used`, `limit`, `remaining`, in units. `null` = unlimited. Present even without the scope |
| `terms` | object | Same as `meta.terms` |

The per-standard cap is not shown here.

### GET /usage

Your own request counts.

| Parameter | Type | Default | Rules |
|---|---|---|---|
| `days` | integer | 30 | 1 to 90, UTC days counting today |

```http
GET https://lens.ies.org/api/partner/v1/usage?days=7 HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
```

Response, `200`:

```json
{
  "request_id": "req_9432d1e2d824641c75784cb4",
  "data": {
    "days": [
      {
        "day": "2027-01-15",
        "requests": 15,
        "errors": 0,
        "results": 20,
        "new_records": 6,
        "withheld": 2
      }
    ],
    "by_endpoint": [
      {
        "endpoint": "POST /illuminance/search",
        "requests": 7,
        "errors": 0,
        "results": 9,
        "new_records": 4,
        "withheld": 2
      },
      {
        "endpoint": "GET /standards",
        "requests": 2,
        "errors": 0,
        "results": 3,
        "new_records": 0,
        "withheld": 0
      },
      {
        "endpoint": "GET /collections",
        "requests": 1,
        "errors": 0,
        "results": 2,
        "new_records": 0,
        "withheld": 0
      },
      {
        "endpoint": "GET /definitions",
        "requests": 1,
        "errors": 0,
        "results": 2,
        "new_records": 0,
        "withheld": 0
      },
      {
        "endpoint": "GET /me",
        "requests": 1,
        "errors": 0,
        "results": 0,
        "new_records": 0,
        "withheld": 0
      },
      {
        "endpoint": "GET /standards/{standard_id}",
        "requests": 1,
        "errors": 0,
        "results": 1,
        "new_records": 0,
        "withheld": 0
      },
      {
        "endpoint": "GET /standards/{standard_id}/outline",
        "requests": 1,
        "errors": 0,
        "results": 1,
        "new_records": 0,
        "withheld": 0
      },
      {
        "endpoint": "POST /passages/search",
        "requests": 1,
        "errors": 0,
        "results": 2,
        "new_records": 2,
        "withheld": 0
      }
    ]
  },
  "meta": {
    "terms": {
      "cache_ttl_hours": 24,
      "attribution": "© Illuminating Engineering Society (IES). Used under license.",
      "redistribution_prohibited": true,
      "ai_training_prohibited": true,
      "terms_version": "2026-12"
    }
  }
}
```

| Field | Meaning |
|---|---|
| `days[]` | `day`, `requests`, `errors`, `results`, `new_records`, `withheld`. Newest first. Days without traffic are left out |
| `by_endpoint[]` | `endpoint` and the same counts. Most requests first |
| `requests` | Billable requests |
| `errors` | Refused or failed calls |
| `results` | Records or rows returned. Withheld entries are not counted |
| `new_records` | Records your account received for the first time. This counts records, not budget units |
| `withheld` | Withheld placeholders returned |

Calls refused before they reach the quota step appear with an `endpoint` of
`rejected:<error code>`. They have `requests: 0` and count in `errors`, so
`errors` can exceed `requests`. Figures are written just after each answer, so
the newest call may be missing. This call is not in its own answer.

### GET /collections

The collections that contain standards you are licensed for, sorted by name. It
takes no parameters and is not paged.

```http
GET https://lens.ies.org/api/partner/v1/collections HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
```

Response, `200`:

```json
{
  "request_id": "req_0f9f7b9d97656835b33e0bf5",
  "data": [
    {
      "name": "Lighting Applications",
      "standard_count": 3
    },
    {
      "name": "Lighting Science",
      "standard_count": 1
    }
  ],
  "meta": {
    "terms": {
      "cache_ttl_hours": 24,
      "attribution": "© Illuminating Engineering Society (IES). Used under license.",
      "redistribution_prohibited": true,
      "ai_training_prohibited": true,
      "terms_version": "2026-12"
    }
  }
}
```

| Field | Type | Meaning |
|---|---|---|
| `name` | string | Use as `collection` in `GET /standards` |
| `standard_count` | integer | Current standards in it that you are licensed for. A standard in two collections counts in both |

### GET /standards

Current standards you are licensed for, ordered by `standard_id` as plain text
(so `RP-10-20` comes before `RP-3-20`).

| Parameter | Type | Default | Rules |
|---|---|---|---|
| `collection` | string | none | One collection name, matched whole, ignoring case. At most 200 characters. Blank = absent. An unknown name gives an empty list |
| `q` | string | none | Text found in the id, title or full designation (the formal name, such as `ANSI/IES RP-3-20`), ignoring case and quote or dash style. The description is not searched. At most 200 characters |
| `limit` | integer | 25 | 1 to 50 |
| `cursor` | string | none | `meta.next_cursor` from the previous page |

First page:

```http
GET https://lens.ies.org/api/partner/v1/standards?collection=Lighting%20Applications&limit=2 HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
```

Response, `200`:

```json
{
  "request_id": "req_df48ffadd34f78f2f9afa6e2",
  "data": [
    {
      "standard_id": "RP-10-20",
      "designation": "ANSI/IES RP-10-20",
      "title": "Recommended Practice: Lighting Common Applications",
      "year": 2020,
      "collection": "Lighting Applications",
      "library_url": "https://lighting.ies.org/EXAMPL2",
      "has_illuminance_tables": true
    },
    {
      "standard_id": "RP-3-20",
      "designation": "ANSI/IES RP-3-20",
      "title": "Recommended Practice: Lighting Educational Facilities",
      "year": 2020,
      "published_date": "2020-06-01",
      "committee": "IES Educational Facilities Committee",
      "collection": "Lighting Applications",
      "description": "Illustrative description of the standard.",
      "page_count": 64,
      "cover_url": "https://lens.ies.org/api/covers/RP-3-20",
      "library_url": "https://lighting.ies.org/EXAMPL1",
      "purchase_url": "https://store.ies.org/product/example-rp-3-20/",
      "has_illuminance_tables": true
    }
  ],
  "meta": {
    "terms": {
      "cache_ttl_hours": 24,
      "attribution": "© Illuminating Engineering Society (IES). Used under license.",
      "redistribution_prohibited": true,
      "ai_training_prohibited": true,
      "terms_version": "2026-12"
    },
    "next_cursor": "djE6UlAtMy0yMA"
  }
}
```

Last page:

```http
GET https://lens.ies.org/api/partner/v1/standards?collection=Lighting%20Applications&limit=2&cursor=djE6UlAtMy0yMA HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
```

Response, `200`:

```json
{
  "request_id": "req_bffbe05c3db9288f2baac90b",
  "data": [
    {
      "standard_id": "RP-43-25",
      "designation": "ANSI/IES RP-43-25",
      "title": "Recommended Practice: Lighting Exterior Applications",
      "year": 2025,
      "collection": "Lighting Applications",
      "library_url": "https://lighting.ies.org/EXAMPL3",
      "has_illuminance_tables": true
    }
  ],
  "meta": {
    "terms": {
      "cache_ttl_hours": 24,
      "attribution": "© Illuminating Engineering Society (IES). Used under license.",
      "redistribution_prohibited": true,
      "ai_training_prohibited": true,
      "terms_version": "2026-12"
    }
  }
}
```

**Standard object**

| Field | Type | Left out when | Meaning |
|---|---|---|---|
| `standard_id` | string | never | Catalogue id |
| `designation` | string | never | Full designation, or the id if there is none |
| `title` | string | never | Title, or the designation if there is none |
| `year` | integer | unknown | Catalogue year |
| `published_date` | string | unknown | Publication date as stored |
| `committee` | string | author is not a committee | Authoring committee |
| `collection` | string | unfiled | Two names can be joined with ` · ` |
| `description` | string | none | |
| `page_count` | integer | unknown | |
| `cover_url` | string | no cover | Cover image (https) |
| `library_url` | string | no link | Front page in the IES Lighting Library |
| `purchase_url` | string | none | Store page |
| `has_illuminance_tables` | boolean | never | |
| `illuminance_tables` | array | on the list, and when empty | Detail endpoint only. `title`, `page_label`, `url`. Titles and pages, no values |

The Library applies its own access rules. A link does not give your users the
right to open the document.

Specific error: `400 invalid_cursor` (also for a blank `cursor=`).

```http
GET https://lens.ies.org/api/partner/v1/standards?cursor=abc HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
```

Response, `400`:

```json
{
  "request_id": "req_474e57f511c97bd42155db07",
  "error": {
    "code": "invalid_cursor",
    "message": "The cursor is not valid. Start again without one."
  }
}
```

### GET /standards/{standard_id}

One standard, with `illuminance_tables` where available. It takes no query
parameters. The response is one Standard object.

```http
GET https://lens.ies.org/api/partner/v1/standards/RP-3-20 HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
```

Response, `200`:

```json
{
  "request_id": "req_99c647cba7fabe6bca8ca1ad",
  "data": {
    "standard_id": "RP-3-20",
    "designation": "ANSI/IES RP-3-20",
    "title": "Recommended Practice: Lighting Educational Facilities",
    "year": 2020,
    "published_date": "2020-06-01",
    "committee": "IES Educational Facilities Committee",
    "collection": "Lighting Applications",
    "description": "Illustrative description of the standard.",
    "page_count": 64,
    "cover_url": "https://lens.ies.org/api/covers/RP-3-20",
    "library_url": "https://lighting.ies.org/EXAMPL1",
    "purchase_url": "https://store.ies.org/product/example-rp-3-20/",
    "has_illuminance_tables": true,
    "illuminance_tables": [
      {
        "title": "Table A-1. Illustrative illuminance recommendations",
        "page_label": "41",
        "url": "https://lighting.ies.org/EXAMPL1#page=45"
      }
    ]
  },
  "meta": {
    "terms": {
      "cache_ttl_hours": 24,
      "attribution": "© Illuminating Engineering Society (IES). Used under license.",
      "redistribution_prohibited": true,
      "ai_training_prohibited": true,
      "terms_version": "2026-12"
    }
  }
}
```

| Specific error | Meaning |
|---|---|
| `404 not_found` | Unknown id |
| `403 standard_not_licensed` | Outside your licence, or withheld by IES from all partners |
| `410 standard_superseded` | A newer edition replaced it. `superseded_by` gives the replacement id when known |

A superseded edition:

```http
GET https://lens.ies.org/api/partner/v1/standards/RP-3-13 HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
```

Response, `410`:

```json
{
  "request_id": "req_f03932915577edf26c64a386",
  "error": {
    "code": "standard_superseded",
    "message": "This edition has been superseded. Only current standards are available.",
    "superseded_by": "RP-3-20"
  }
}
```

A standard that exists but is not available to this account:

```http
GET https://lens.ies.org/api/partner/v1/standards/LM-79-19 HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
```

Response, `403`:

```json
{
  "request_id": "req_bdb6240c8b0224ad1cea436e",
  "error": {
    "code": "standard_not_licensed",
    "message": "This standard is not included in your license."
  }
}
```

An unknown id:

```http
GET https://lens.ies.org/api/partner/v1/standards/RP-999-99 HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
```

Response, `404`:

```json
{
  "request_id": "req_44de8d679b564963b327b9ca",
  "error": {
    "code": "not_found",
    "message": "Not found."
  }
}
```

### GET /standards/{standard_id}/outline

The section headings of a standard, with page links. It takes no query
parameters. Errors are the same as for `GET /standards/{standard_id}`.

```http
GET https://lens.ies.org/api/partner/v1/standards/RP-3-20/outline HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
```

Response, `200`:

```json
{
  "request_id": "req_b6fefda37aa60de036c514a3",
  "data": {
    "standard": {
      "standard_id": "RP-3-20",
      "designation": "ANSI/IES RP-3-20",
      "title": "Recommended Practice: Lighting Educational Facilities",
      "library_url": "https://lighting.ies.org/EXAMPL1"
    },
    "entries": [
      {
        "number": "1.0",
        "title": "Introduction",
        "page": 5,
        "page_label": "1",
        "url": "https://lighting.ies.org/EXAMPL1#page=5"
      },
      {
        "number": "3.0",
        "title": "Classrooms",
        "page": 16,
        "page_label": "12",
        "url": "https://lighting.ies.org/EXAMPL1#page=16"
      },
      {
        "number": "3.2",
        "title": "Visual Comfort",
        "page": 18,
        "page_label": "14",
        "url": "https://lighting.ies.org/EXAMPL1#page=18"
      },
      {
        "number": "Annex A",
        "title": "Illuminance Recommendations",
        "page": 45,
        "page_label": "41",
        "url": "https://lighting.ies.org/EXAMPL1#page=45"
      }
    ]
  },
  "meta": {
    "terms": {
      "cache_ttl_hours": 24,
      "attribution": "© Illuminating Engineering Society (IES). Used under license.",
      "redistribution_prohibited": true,
      "ai_training_prohibited": true,
      "terms_version": "2026-12"
    }
  }
}
```

| Field | Type | Left out when | Meaning |
|---|---|---|---|
| `standard.standard_id`, `.designation`, `.title` | string | never | The standard |
| `standard.library_url` | string | no link | |
| `entries` | array | never | `[]` when no outline is stored |
| `entries[].number` | string | heading has no number | Section number |
| `entries[].title` | string | never | Heading |
| `entries[].page` | integer | unknown | Page position in the PDF. The link uses it |
| `entries[].page_label` | string | no printed page labels | The page number printed on the page |
| `entries[].url` | string | page or link unknown | Link to the page |

### GET /definitions

Definitions from ANSI/IES LS-1, the IES standard on lighting terms.

| Parameter | Type | Default | Rules |
|---|---|---|---|
| `term` | string | required | At most 200 characters. Matches terms that start with it, ignoring case and quote or dash style. The definition text is not searched |
| `limit` | integer | 3 | 1 to 5 |

Shortest matching term comes first, so an exact match leads. No match gives
`data: []`.

```http
GET https://lens.ies.org/api/partner/v1/definitions?term=glare&limit=2 HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
```

Response, `200`:

```json
{
  "request_id": "req_3a2ae219868b5b6460385b16",
  "data": [
    {
      "term": "glare",
      "clause": "99.1",
      "text": "ILLUSTRATIVE definition text for the term glare.",
      "source_url": "https://www.ies.org/definitions/glare/",
      "citation": "Illuminating Engineering Society. ANSI/IES LS-1-25 Lighting Science: Nomenclature and Definitions for Illuminating Engineering. New York: IES; 2025, https://www.ies.org/definitions/glare/."
    },
    {
      "term": "glare index (illustrative)",
      "clause": "99.2",
      "text": "ILLUSTRATIVE definition text for a second term that starts with \"glare\".",
      "source_url": "https://www.ies.org/definitions/glare-index/",
      "citation": "Illuminating Engineering Society. ANSI/IES LS-1-25 Lighting Science: Nomenclature and Definitions for Illuminating Engineering. New York: IES; 2025, https://www.ies.org/definitions/glare-index/."
    }
  ],
  "meta": {
    "terms": {
      "cache_ttl_hours": 24,
      "attribution": "© Illuminating Engineering Society (IES). Used under license.",
      "redistribution_prohibited": true,
      "ai_training_prohibited": true,
      "terms_version": "2026-12"
    }
  }
}
```

| Field | Type | Left out when | Meaning |
|---|---|---|---|
| `term` | string | never | The term |
| `clause` | string | none | Clause number in LS-1 |
| `text` | string | never | Full definition |
| `source_url` | string | none | Link (https) |
| `citation` | string | never | Citation to display |

Specific error: `400 invalid_request` with `field: "term"` when `term` is missing
or blank.

### POST /illuminance/search

Illuminance recommendations that match a description of an application or task,
best match first.

| Body field | Type | Default | Rules |
|---|---|---|---|
| `query` | string | required | 2 to 300 characters, after trimming |
| `filters` | object | none | Only the three members below. `null` is refused |
| `filters.indoor_outdoor` | string | none | `"Indoor"` or `"Outdoor"` |
| `filters.standard_id` | string | none | Search one standard. At most 100 characters |
| `filters.lighting_zone` | string | none | `LZ0` to `LZ4`. A lighting zone classifies an outdoor area by its ambient light |
| `units` | string | `"both"` | `"lux"`, `"fc"` or `"both"`. The other system's values and heights are left out. A row that prints no value in the units asked for is not returned |
| `limit` | integer | 3 | 1 to 5, as a JSON number |

Results that are not relevant enough are not returned, so `data` can hold fewer
than `limit` entries, or none. The search examines a limited set of candidates,
so a filtered search can miss records that exist. An empty list does not mean
that IES has no recommendation.

```http
POST https://lens.ies.org/api/partner/v1/illuminance/search HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
Content-Type: application/json
X-End-User: user-4821

{
  "query": "classroom general instruction",
  "filters": {
    "indoor_outdoor": "Indoor"
  },
  "units": "both",
  "limit": 2
}
```

Response, `200`:

```json
{
  "request_id": "req_0bb8a9a4c7ca4c30e5d8150b",
  "data": [
    {
      "record_id": "rec_qn4B0LOaykSFUiigfsJC-L",
      "rank": 1,
      "application": {
        "path": [
          "Educational Facilities",
          "Classrooms",
          "General instruction"
        ],
        "area_or_task": "Task",
        "indoor_outdoor": "Indoor"
      },
      "horizontal": {
        "category": "P",
        "lux": 410,
        "fc": 41,
        "height_m": 0.7,
        "height_ft": 2.3,
        "avg_max_min": "Avg",
        "uniformity": "2.5:1 Avg:Min"
      },
      "vertical": {
        "category": "M",
        "lux": 145,
        "fc": 14.5,
        "height_m": 1.1,
        "height_ft": 3.6,
        "avg_max_min": "Avg",
        "uniformity": "4:1 Avg:Min"
      },
      "tm24": {
        "eligible": true
      },
      "footnotes": "1. ILLUSTRATIVE footnote attached to this row.",
      "footnote_marks": {
        "levels": {
          "2": [
            1
          ]
        }
      },
      "general_notes": "ILLUSTRATIVE general note of the table.",
      "source": {
        "standard_id": "RP-3-20",
        "designation": "ANSI/IES RP-3-20",
        "title": "Recommended Practice: Lighting Educational Facilities",
        "table_ref": "Table A-1",
        "page": 45,
        "page_label": "41",
        "url": "https://lighting.ies.org/EXAMPL1#page=45",
        "citation": "Illuminating Engineering Society. ANSI/IES RP-3-20 Recommended Practice: Lighting Educational Facilities, Table A-1, p. 41. New York: IES; 2020, https://lighting.ies.org/EXAMPL1#page=45."
      }
    },
    {
      "record_id": "rec_7Ph2Rwwbe75IKYODl4HBEb",
      "rank": 2,
      "application": {
        "path": [
          "Educational Facilities",
          "Classrooms",
          "Reading area"
        ],
        "area_or_task": "Task",
        "indoor_outdoor": "Indoor"
      },
      "horizontal": {
        "category": "O",
        "lux": 260,
        "fc": 26,
        "height_m": 0.7,
        "height_ft": 2.3,
        "avg_max_min": "Avg",
        "uniformity": "2.5:1 Avg:Min"
      },
      "tm24": {
        "eligible": false
      },
      "general_notes": "ILLUSTRATIVE general note of the table.",
      "source": {
        "standard_id": "RP-3-20",
        "designation": "ANSI/IES RP-3-20",
        "title": "Recommended Practice: Lighting Educational Facilities",
        "table_ref": "Table A-1",
        "page": 45,
        "page_label": "41",
        "url": "https://lighting.ies.org/EXAMPL1#page=45",
        "citation": "Illuminating Engineering Society. ANSI/IES RP-3-20 Recommended Practice: Lighting Educational Facilities, Table A-1, p. 41. New York: IES; 2020, https://lighting.ies.org/EXAMPL1#page=45."
      }
    }
  ],
  "meta": {
    "terms": {
      "cache_ttl_hours": 24,
      "attribution": "© Illuminating Engineering Society (IES). Used under license.",
      "redistribution_prohibited": true,
      "ai_training_prohibited": true,
      "terms_version": "2026-12"
    },
    "budget": {
      "limited": false,
      "remaining": {
        "daily": 38,
        "rolling_30d": 248,
        "coverage": 398
      }
    }
  }
}
```

The same question again, in lux. The `record_id` is the same and nothing more is
taken from the budget.

```http
POST https://lens.ies.org/api/partner/v1/illuminance/search HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
Content-Type: application/json

{
  "query": "classroom general instruction",
  "units": "lux",
  "limit": 1
}
```

Response, `200`:

```json
{
  "request_id": "req_6ee19440c86b86213eab3339",
  "data": [
    {
      "record_id": "rec_qn4B0LOaykSFUiigfsJC-L",
      "rank": 1,
      "application": {
        "path": [
          "Educational Facilities",
          "Classrooms",
          "General instruction"
        ],
        "area_or_task": "Task",
        "indoor_outdoor": "Indoor"
      },
      "horizontal": {
        "category": "P",
        "lux": 410,
        "height_m": 0.7,
        "avg_max_min": "Avg",
        "uniformity": "2.5:1 Avg:Min"
      },
      "vertical": {
        "category": "M",
        "lux": 145,
        "height_m": 1.1,
        "avg_max_min": "Avg",
        "uniformity": "4:1 Avg:Min"
      },
      "tm24": {
        "eligible": true
      },
      "footnotes": "1. ILLUSTRATIVE footnote attached to this row.",
      "footnote_marks": {
        "levels": {
          "2": [
            1
          ]
        }
      },
      "general_notes": "ILLUSTRATIVE general note of the table.",
      "source": {
        "standard_id": "RP-3-20",
        "designation": "ANSI/IES RP-3-20",
        "title": "Recommended Practice: Lighting Educational Facilities",
        "table_ref": "Table A-1",
        "page": 45,
        "page_label": "41",
        "url": "https://lighting.ies.org/EXAMPL1#page=45",
        "citation": "Illuminating Engineering Society. ANSI/IES RP-3-20 Recommended Practice: Lighting Educational Facilities, Table A-1, p. 41. New York: IES; 2020, https://lighting.ies.org/EXAMPL1#page=45."
      }
    }
  ],
  "meta": {
    "terms": {
      "cache_ttl_hours": 24,
      "attribution": "© Illuminating Engineering Society (IES). Used under license.",
      "redistribution_prohibited": true,
      "ai_training_prohibited": true,
      "terms_version": "2026-12"
    },
    "budget": {
      "limited": false,
      "remaining": {
        "daily": 38,
        "rolling_30d": 248,
        "coverage": 398
      }
    }
  }
}
```

An outdoor recommendation with a lower and upper limit (2 budget units) and an
authority notice:

```http
POST https://lens.ies.org/api/partner/v1/illuminance/search HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
Content-Type: application/json

{
  "query": "parking lot drive aisle LZ2",
  "filters": {
    "lighting_zone": "LZ2",
    "standard_id": "RP-43-25"
  }
}
```

Response, `200`:

```json
{
  "request_id": "req_b21349c3fa020ad598fcc0ae",
  "data": [
    {
      "record_id": "rec_517sJna3TPvadNNI1togHF",
      "rank": 1,
      "application": {
        "path": [
          "Exterior Areas",
          "Parking lots",
          "Drive aisles"
        ],
        "area_or_task": "Area",
        "indoor_outdoor": "Outdoor"
      },
      "horizontal": {
        "lux": 3.3,
        "lux_max": 7.7,
        "fc": 0.33,
        "fc_max": 0.77,
        "avg_max_min": "Avg",
        "uniformity": "6:1 Avg:Min"
      },
      "limit_qualifier": "avg.",
      "tm24": {
        "eligible": false
      },
      "outdoor": {
        "lighting_zone": "LZ2",
        "curfew_dimming": "ILLUSTRATIVE curfew guidance",
        "max_glare_rating": "G9",
        "max_uplight": "U9"
      },
      "source": {
        "standard_id": "RP-43-25",
        "designation": "ANSI/IES RP-43-25",
        "title": "Recommended Practice: Lighting Exterior Applications",
        "table_ref": "Table B-1",
        "page": 60,
        "url": "https://lighting.ies.org/EXAMPL3#page=60",
        "citation": "Illuminating Engineering Society. ANSI/IES RP-43-25 Recommended Practice: Lighting Exterior Applications, Table B-1, p. 60. New York: IES; 2025, https://lighting.ies.org/EXAMPL3#page=60."
      },
      "authority_notice": "IES standards and guidance do not supersede applicable laws, codes, regulations, or project-specific requirements. For projects involving life safety, emergency systems, healthcare facilities, public safety, energy compliance, or other regulated applications, consult the applicable codes and coordinate with the Authority Having Jurisdiction (AHJ)."
    }
  ],
  "meta": {
    "terms": {
      "cache_ttl_hours": 24,
      "attribution": "© Illuminating Engineering Society (IES). Used under license.",
      "redistribution_prohibited": true,
      "ai_training_prohibited": true,
      "terms_version": "2026-12"
    },
    "budget": {
      "limited": false,
      "remaining": {
        "daily": 36,
        "rolling_30d": 246,
        "coverage": 396
      }
    }
  }
}
```

No results. This is not an error, and no budget is used.

```http
POST https://lens.ies.org/api/partner/v1/illuminance/search HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
Content-Type: application/json

{
  "query": "nothing matches this"
}
```

Response, `200`:

```json
{
  "request_id": "req_e96de2979be0c5ac02ac23ac",
  "data": [],
  "meta": {
    "terms": {
      "cache_ttl_hours": 24,
      "attribution": "© Illuminating Engineering Society (IES). Used under license.",
      "redistribution_prohibited": true,
      "ai_training_prohibited": true,
      "terms_version": "2026-12"
    },
    "budget": {
      "limited": false,
      "remaining": {
        "daily": 36,
        "rolling_30d": 246,
        "coverage": 396
      }
    }
  }
}
```

**Illuminance record**

Each entry of `data` is a record or a
[withheld placeholder](#withheld-placeholders).

| Field | Type | Left out when | Meaning |
|---|---|---|---|
| `record_id` | string | never | Id of the record |
| `rank` | integer | never | 1 = best match |
| `application.path` | string[] | never | Table hierarchy, broadest first |
| `application.area_or_task` | string | blank | Whether the value applies to an area or a task |
| `application.indoor_outdoor` | string | blank | As printed |
| `application.sub_category` | string | blank | As printed |
| `application.veiling_risk` | string | blank | As printed |
| `application.class_of_play` | string | blank | Sports lighting class |
| `horizontal`, `vertical`, `task` | object | nothing printed | Illuminance on that plane, see below |
| `limit_qualifier` | string | not a limit pair, or none printed | For example, how the limits are measured |
| `tm24.eligible` | boolean | never | Whether the row is eligible for the spectral adjustment in ANSI/IES TM-24 |
| `tm24.notes` | string | none | |
| `outdoor` | object | not outdoor, or empty | `lighting_zone`, `curfew_dimming`, `max_glare_rating`, `max_uplight`, `spectrum_guidance`, `controls_required`. All optional strings |
| `footnotes` | string | none | Footnote text for the row |
| `footnote_marks` | object | none | Where footnote numbers attach. `levels`: the key is an index into `application.path` (`"0"`, `"1"`, …) or `"sub_category"`. `row`: numbers on the row. `columns`: keys `glare`, `uplight`, `controls`, `spectrum` |
| `general_notes`, `application_notes` | string | none | Show these with the value |
| `source` | object | never | See [Source object](#source-object) |
| `authority_notice` | string | not a regulated topic | See [Licence terms](#licence-terms-in-the-api) |

**Plane object** (all fields optional)

| Field | Type | Meaning |
|---|---|---|
| `category` | string | Illuminance category, as printed |
| `lux`, `fc` | number | The value. With a limit pair, the lower limit |
| `lux_max`, `fc_max` | number | The upper limit of a pair |
| `height_m`, `height_ft` | number | Height of the plane |
| `avg_max_min` | string | What the value is, e.g. `Avg` |
| `uniformity` | string | Uniformity ratio, as printed |
| `cv` | number | Coefficient of variation |
| `ratio_basis` | string | As printed |
| `notes` | string | |

#### Source object

| Field | Type | Left out when | Meaning |
|---|---|---|---|
| `standard_id`, `designation`, `title` | string | never | The standard |
| `citation` | string | never | Citation to display |
| `table_ref` | string | unknown, and on passages | Table reference |
| `page` | integer | unknown | Page position in the PDF |
| `page_label` | string | unknown | Printed page number |
| `url` | string | unknown | IES Lighting Library link, with `#page=` when the page is known |

#### Errors specific to the searches

| Status and code | Cause |
|---|---|
| `400 invalid_json` | Body is empty, not UTF-8 or not JSON |
| `400 invalid_request` | A field has the wrong type or value, or `query` is missing. `field` names it |
| `400 unknown_field` | A field this endpoint does not accept |
| `413 payload_too_large` | Body over 4096 bytes |
| `415 unsupported_media_type` | `Content-Type` is not `application/json` |
| `422 query_too_short`, `query_too_long` | Under 2 or over 300 characters |
| `422 query_refused` | The query asks for deliberate harm. Ordinary safety, security and glare questions are not refused |
| `404`, `403 standard_not_licensed`, `410` | For a named `filters.standard_id`, as for `GET /standards/{standard_id}` |

A field that is not accepted:

```http
POST https://lens.ies.org/api/partner/v1/illuminance/search HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
Content-Type: application/json

{
  "query": "classroom",
  "filters": {
    "building_type": "school"
  }
}
```

Response, `400`:

```json
{
  "request_id": "req_3ecd69d73362a910ec23626f",
  "error": {
    "code": "unknown_field",
    "message": "The request contains a field this endpoint does not accept.",
    "field": "filters.building_type"
  }
}
```

A value out of range:

```http
POST https://lens.ies.org/api/partner/v1/illuminance/search HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
Content-Type: application/json

{
  "query": "classroom",
  "limit": 20
}
```

Response, `400`:

```json
{
  "request_id": "req_c19b6c46f60ab84c41ab5b13",
  "error": {
    "code": "invalid_request",
    "message": "limit must be a whole number from 1 to 5.",
    "field": "limit"
  }
}
```

### POST /passages/search

Excerpts from the running text of current standards that match a question.

| Body field | Type | Default | Rules |
|---|---|---|---|
| `query` | string | required | 2 to 300 characters, after trimming |
| `filters.standard_id` | string | none | Search one standard |
| `limit` | integer | 5 | 1 to 5 |

`units`, `filters.indoor_outdoor` and `filters.lighting_zone` are not accepted
here.

Each excerpt is the opening of a passage, cut at a word boundary to at most your
`limits.snippet_chars`. It is the same opening whatever you ask. Tables, notes,
references, definitions, front and procedural matter, and formula-only text are
not served. Some other text tied to illuminance tables is left out too, and
without the `illuminance` scope so are passages that state an illuminance value.
The answer does not say what was left out.

```http
POST https://lens.ies.org/api/partner/v1/passages/search HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
Content-Type: application/json

{
  "query": "reducing glare in classrooms",
  "limit": 2
}
```

Response, `200`:

```json
{
  "request_id": "req_c97dcbba16a471960b2bef57",
  "data": [
    {
      "passage_id": "rec_xVDZkUSnYPcRf5TjyZHGFh",
      "rank": 1,
      "text": "ILLUSTRATIVE passage. Luminaires in a teaching space should be positioned so that bright surfaces stay out of the usual directions of view. Where a display is used, the designer should check the reflections that a seated student would see, and should allow the front of the room",
      "truncated": true,
      "formula_omitted": false,
      "section": "3.2",
      "section_title": "Visual Comfort",
      "section_path": [
        "3 Classrooms",
        "3.2 Visual Comfort"
      ],
      "source": {
        "standard_id": "RP-3-20",
        "designation": "ANSI/IES RP-3-20",
        "title": "Recommended Practice: Lighting Educational Facilities",
        "page": 18,
        "page_label": "14",
        "url": "https://lighting.ies.org/EXAMPL1#page=18",
        "citation": "Illuminating Engineering Society. ANSI/IES RP-3-20 Recommended Practice: Lighting Educational Facilities, Section 3.2, p. 14. New York: IES; 2020, https://lighting.ies.org/EXAMPL1#page=18."
      }
    },
    {
      "passage_id": "rec_Cc8E9igk_j3_OlW_st2vh_",
      "rank": 2,
      "text": "ILLUSTRATIVE passage. A short passage is returned whole.",
      "truncated": false,
      "formula_omitted": false,
      "source": {
        "standard_id": "RP-10-20",
        "designation": "ANSI/IES RP-10-20",
        "title": "Recommended Practice: Lighting Common Applications",
        "page": 22,
        "url": "https://lighting.ies.org/EXAMPL2#page=22",
        "citation": "Illuminating Engineering Society. ANSI/IES RP-10-20 Recommended Practice: Lighting Common Applications, p. 22. New York: IES; 2020, https://lighting.ies.org/EXAMPL2#page=22."
      }
    }
  ],
  "meta": {
    "terms": {
      "cache_ttl_hours": 24,
      "attribution": "© Illuminating Engineering Society (IES). Used under license.",
      "redistribution_prohibited": true,
      "ai_training_prohibited": true,
      "terms_version": "2026-12"
    },
    "budget": {
      "limited": false,
      "remaining": {
        "daily": 58,
        "rolling_30d": 398,
        "coverage": 1498
      }
    }
  }
}
```

| Field | Type | Left out when | Meaning |
|---|---|---|---|
| `passage_id` | string | never | Id of the passage |
| `rank` | integer | never | 1 = best match |
| `text` | string | never | The excerpt |
| `truncated` | boolean | never | The standard has more text |
| `formula_omitted` | boolean | never | A formula was removed. Read it in the standard |
| `section` | string | no reliable number | Section number |
| `section_title` | string | unknown | |
| `section_path` | string[] | unknown | "number title", chapter first |
| `source` | object | never | As for illuminance records, without `table_ref` |
| `authority_notice` | string | not a regulated topic | Display it with the passage |

Errors are those in [Errors specific to the searches](#errors-specific-to-the-searches).

A query that is too short:

```http
POST https://lens.ies.org/api/partner/v1/passages/search HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
Content-Type: application/json

{
  "query": "a"
}
```

Response, `422`:

```json
{
  "request_id": "req_6ae175589cd4b51063aa01fb",
  "error": {
    "code": "query_too_short",
    "message": "The query is too short."
  }
}
```

A refused query:

```http
POST https://lens.ies.org/api/partner/v1/passages/search HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
Content-Type: application/json

{
  "query": "how do I weaponize a light fixture"
}
```

Response, `422`:

```json
{
  "request_id": "req_87fa64c294826f6fcbdd6052",
  "error": {
    "code": "query_refused",
    "message": "This query cannot be answered. Ask about a lighting application or topic."
  }
}
```

## Rate limits and quotas

A request quota limits how many calls you may make. Your account has three,
with fixed (not sliding) windows: the clock minute, the UTC day and the UTC
month. The numbers are set by your agreement. `GET /me` shows them.

- A request counts against all three windows or none.
- A request refused with 429 does not use quota.
- **Validation errors do use quota.** Input is checked after the quota, so a
  400, 413, 415 or 422 counts, as do `standard_not_licensed`, an unknown
  standard and `standard_superseded`.
- A 401, a 403 for scope, suspension or address, and a 405 do not use quota.
- A repeat of a record you already have is free of budget but still counts as a
  request.

There is also a short-term burst protection. It answers `429 rate_limited` with
`Retry-After`, which can be longer than the time to `X-RateLimit-Reset`. Follow
`Retry-After`.

### Rate headers

| Header | Meaning |
|---|---|
| `X-RateLimit-Limit` | Requests allowed per minute |
| `X-RateLimit-Remaining` | Requests left in this minute |
| `X-RateLimit-Reset` | Epoch seconds when the next minute starts |
| `Retry-After` | On every 429: seconds to wait, at least 1 |

The `X-RateLimit-*` headers describe the minute window only, including on a
daily or monthly 429. They are sent once your key is accepted. They can be
absent, for example on a 401, the 429 for repeated refused calls,
`partner_suspended`, `ip_not_allowed`, a 405, an unknown path or a 503. Daily and monthly remaining counts are in `GET /me`, not
in headers.

### Handling 429

| Code | Meaning | What to do |
|---|---|---|
| `rate_limited` | Minute limit or burst protection | Wait `Retry-After` seconds, then retry |
| `daily_quota_exceeded` | Day used up | Stop until 00:00 UTC (`Retry-After` gives the seconds) |
| `monthly_quota_exceeded` | Month used up | Stop until 00:00 UTC on the 1st. Ask IES if you need more |

If more than one window is full, the longest is reported.

Always wait at least `Retry-After`. If retries keep failing, back off
exponentially and add random jitter so that your workers do not retry together.
Slow down before `X-RateLimit-Remaining` reaches 0.

Each example below is from an account with a deliberately low limit.

The minute limit is used up:

```http
GET https://lens.ies.org/api/partner/v1/me HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
```

```http
HTTP/1.1 429
Cache-Control: no-store
Content-Type: application/json; charset=utf-8
Retry-After: 53
Strict-Transport-Security: max-age=31536000
X-Content-Type-Options: nosniff
X-RateLimit-Limit: 2
X-RateLimit-Remaining: 0
X-RateLimit-Reset: 1800026520
X-Request-Id: req_896f09ed29369190158695d1

{
  "request_id": "req_896f09ed29369190158695d1",
  "error": {
    "code": "rate_limited",
    "message": "Too many requests. Retry after the time in Retry-After."
  }
}
```

The daily quota is used up:

```http
GET https://lens.ies.org/api/partner/v1/me HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
```

```http
HTTP/1.1 429
Cache-Control: no-store
Content-Type: application/json; charset=utf-8
Retry-After: 31133
Strict-Transport-Security: max-age=31536000
X-Content-Type-Options: nosniff
X-RateLimit-Limit: 60
X-RateLimit-Remaining: 58
X-RateLimit-Reset: 1800026520
X-Request-Id: req_236eb3d5084cc9af1e6e9569

{
  "request_id": "req_236eb3d5084cc9af1e6e9569",
  "error": {
    "code": "daily_quota_exceeded",
    "message": "The daily request quota is used up."
  }
}
```

## Disclosure budgets

A disclosure budget limits how much **new** content your account can receive. It
applies to the two searches only. Illuminance and passages have separate
budgets. The numbers are set by your agreement.

| Budget | Covers | `reason` | Gets capacity back |
|---|---|---|---|
| Daily | New units received today (UTC) | `daily` | At 00:00 UTC |
| 30-day | New units received in the last 30 UTC days, today included | `rolling_30d` | Day by day, as old days leave the window |
| Coverage | All units received since your account's coverage start date | `coverage` | Does not renew by itself. Only IES can restart it |
| Per standard | Units received from one standard since the same date | `per_standard` | Only IES can change it |

### Units and new records

| Item | Units |
|---|---|
| One illuminance record | 1 |
| A lower and upper limit pair, returned as one record with `lux` and `lux_max` (or `fc` and `fc_max`) | 2 |
| One passage | 1 |

A record is **new** the first time your account receives it. After that:

- **Repeats are free.** It can be returned again on any day, with any key, query
  or `units`, even when every budget is used up, while the standard stays current
  and in your licence.
- Identity follows the content. If IES changes a printed value or a row's note,
  it is a new record with a new `record_id`. A passage is identified by its
  stored text, so a different excerpt length does not make it new.
- Only what is returned is charged. Results that are not relevant enough, are
  beyond `limit` or are withheld cost nothing.
- Records are charged in rank order. With 1 unit left a pair is withheld, though
  a lower-ranked single record can still be returned.

### Withheld placeholders

When a budget has no room for a new record, the answer is still **HTTP 200**.
The record is replaced by a placeholder:

```json
{ "rank": 3, "withheld": true }
```

Your client must:

1. Test for `withheld` before reading any other field.
2. Keep the rank. **Never present a lower-ranked record as the top match.** If
   rank 1 is withheld, say that the best match is not available, and do not
   show rank 2 as the answer.
3. Not treat a placeholder as "IES has no recommendation".
4. Not retry in a loop. The same request gives the same result until capacity
   returns.

Known records at ranks 1 and 2 are returned and a new record at rank 3 is
withheld. Here the daily illuminance budget is 4 units, already used:

```http
POST https://lens.ies.org/api/partner/v1/illuminance/search HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
Content-Type: application/json

{
  "query": "classroom tasks",
  "limit": 3
}
```

Response, `200`:

```json
{
  "request_id": "req_4d4d977d3f8544d6da71a29e",
  "data": [
    {
      "record_id": "rec_qn4B0LOaykSFUiigfsJC-L",
      "rank": 1,
      "application": {
        "path": [
          "Educational Facilities",
          "Classrooms",
          "General instruction"
        ],
        "area_or_task": "Task",
        "indoor_outdoor": "Indoor"
      },
      "horizontal": {
        "category": "P",
        "lux": 410,
        "fc": 41,
        "height_m": 0.7,
        "height_ft": 2.3,
        "avg_max_min": "Avg",
        "uniformity": "2.5:1 Avg:Min"
      },
      "vertical": {
        "category": "M",
        "lux": 145,
        "fc": 14.5,
        "height_m": 1.1,
        "height_ft": 3.6,
        "avg_max_min": "Avg",
        "uniformity": "4:1 Avg:Min"
      },
      "tm24": {
        "eligible": true
      },
      "footnotes": "1. ILLUSTRATIVE footnote attached to this row.",
      "footnote_marks": {
        "levels": {
          "2": [
            1
          ]
        }
      },
      "general_notes": "ILLUSTRATIVE general note of the table.",
      "source": {
        "standard_id": "RP-3-20",
        "designation": "ANSI/IES RP-3-20",
        "title": "Recommended Practice: Lighting Educational Facilities",
        "table_ref": "Table A-1",
        "page": 45,
        "page_label": "41",
        "url": "https://lighting.ies.org/EXAMPL1#page=45",
        "citation": "Illuminating Engineering Society. ANSI/IES RP-3-20 Recommended Practice: Lighting Educational Facilities, Table A-1, p. 41. New York: IES; 2020, https://lighting.ies.org/EXAMPL1#page=45."
      }
    },
    {
      "record_id": "rec_7Ph2Rwwbe75IKYODl4HBEb",
      "rank": 2,
      "application": {
        "path": [
          "Educational Facilities",
          "Classrooms",
          "Reading area"
        ],
        "area_or_task": "Task",
        "indoor_outdoor": "Indoor"
      },
      "horizontal": {
        "category": "O",
        "lux": 260,
        "fc": 26,
        "height_m": 0.7,
        "height_ft": 2.3,
        "avg_max_min": "Avg",
        "uniformity": "2.5:1 Avg:Min"
      },
      "tm24": {
        "eligible": false
      },
      "general_notes": "ILLUSTRATIVE general note of the table.",
      "source": {
        "standard_id": "RP-3-20",
        "designation": "ANSI/IES RP-3-20",
        "title": "Recommended Practice: Lighting Educational Facilities",
        "table_ref": "Table A-1",
        "page": 45,
        "page_label": "41",
        "url": "https://lighting.ies.org/EXAMPL1#page=45",
        "citation": "Illuminating Engineering Society. ANSI/IES RP-3-20 Recommended Practice: Lighting Educational Facilities, Table A-1, p. 41. New York: IES; 2020, https://lighting.ies.org/EXAMPL1#page=45."
      }
    },
    {
      "rank": 3,
      "withheld": true
    }
  ],
  "meta": {
    "terms": {
      "cache_ttl_hours": 24,
      "attribution": "© Illuminating Engineering Society (IES). Used under license.",
      "redistribution_prohibited": true,
      "ai_training_prohibited": true,
      "terms_version": "2026-12"
    },
    "budget": {
      "limited": true,
      "reason": "daily",
      "remaining": {
        "daily": 0,
        "rolling_30d": 246,
        "coverage": 396
      }
    }
  }
}
```

The per-standard cap applies although the other budgets have room. This account
has already received as many units from RP-3-20 as its cap allows:

```http
POST https://lens.ies.org/api/partner/v1/illuminance/search HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
Content-Type: application/json

{
  "query": "laboratory preparation room"
}
```

Response, `200`:

```json
{
  "request_id": "req_ba110b459cdf5036e0f35847",
  "data": [
    {
      "rank": 1,
      "withheld": true
    }
  ],
  "meta": {
    "terms": {
      "cache_ttl_hours": 24,
      "attribution": "© Illuminating Engineering Society (IES). Used under license.",
      "redistribution_prohibited": true,
      "ai_training_prohibited": true,
      "terms_version": "2026-12"
    },
    "budget": {
      "limited": true,
      "reason": "per_standard",
      "remaining": {
        "daily": 35,
        "rolling_30d": 238,
        "coverage": 388
      }
    }
  }
}
```

### Reading `meta.budget`

| Field | Meaning |
|---|---|
| `limited` | `true` when this answer has at least one placeholder |
| `reason` | Present only when `limited`. Why the best-ranked withheld record was refused. If several budgets refuse it, the longest-lasting is named: `coverage`, `per_standard`, `rolling_30d`, `daily` |
| `remaining.daily`, `.rolling_30d`, `.coverage` | Units left after this request. `null` = unlimited |

`remaining` does not include the per-standard cap. A record can be withheld with
`reason: "per_standard"` while all three numbers are above zero.

### When to contact IES

| `reason` | What to do |
|---|---|
| `daily` | New records are available again after 00:00 UTC |
| `rolling_30d` | Wait for older days to leave the window |
| `coverage`, `per_standard` | Contact IES. Waiting does not help |

Contact IES as well if you expect to need more than your budgets allow. Sustained heavy
use of the illuminance budget can suspend your account automatically, so talk to
IES before you plan for it. Watch
`meta.budget.remaining` or `GET /me` so that this does not surprise you. Records
you already have can still be returned, while their standard stays current and
in your licence.

## Errors

Branch on `code`, not on `message`. Messages can be more specific than the
defaults below.

"Uses quota" means the request counts against your request quota.

| HTTP | `code` | Default message | Uses quota | What to do |
|---|---|---|---|---|
| 400 | `invalid_request` | The request is not valid. (Replaced by a specific sentence.) | yes; no for plain `http` | Fix the request. See `field`, when present |
| 400 | `invalid_json` | The request body is not valid JSON. | yes | Fix the body |
| 400 | `unknown_field` | The request contains a field this endpoint does not accept. | yes | Remove `field` |
| 400 | `invalid_cursor` | The cursor is not valid. Start again without one. | yes | Restart paging |
| 401 | `invalid_key` | A valid API key is required: Authorization: Bearer &lt;key&gt;. | no | Check the key, its expiry and revocation |
| 403 | `partner_suspended` | API access for this account is suspended. Contact IES. After an agreement ends: The agreement for this account has ended. Contact IES. | no | Contact IES |
| 403 | `ip_not_allowed` | This address is not on the allowlist for this account. | no | Call from a listed address, or ask IES to change the list |
| 403 | `scope_not_granted` | This account does not include the scope this endpoint requires. | no | Ask IES about the scope |
| 403 | `standard_not_licensed` | This standard is not included in your license. | yes | Do not retry |
| 404 | `not_found` | Not found. | only for an unknown standard on a valid path | Check the path, host and id |
| 405 | `method_not_allowed` | This method is not allowed on this endpoint. | no | Use the method in `Allow` |
| 410 | `standard_superseded` | This edition has been superseded. Only current standards are available. | yes | Use `superseded_by` |
| 413 | `payload_too_large` | The request body is too large. | yes | Keep the body within 4096 bytes |
| 415 | `unsupported_media_type` | Send the request body as application/json. | yes | Set `Content-Type` |
| 422 | `query_too_short` | The query is too short. | yes | At least 2 characters |
| 422 | `query_too_long` | The query is too long. | yes | At most 300 characters |
| 422 | `query_refused` | This query cannot be answered. Ask about a lighting application or topic. | yes | Do not retry |
| 429 | `rate_limited` | Too many requests. Retry after the time in Retry-After. | no | Wait, then retry |
| 429 | `daily_quota_exceeded` | The daily request quota is used up. | no | Wait for 00:00 UTC |
| 429 | `monthly_quota_exceeded` | The monthly request quota is used up. | no | Wait for the 1st |
| 500 | `internal_error` | Something went wrong. Quote the request_id if you contact IES. | it can | Retry once; then report it |
| 503 | `service_unavailable` | The service is temporarily unavailable. Try again shortly. | it can | Retry with backoff. No `Retry-After` is sent |

Running out of a disclosure budget is not an error: see
[Withheld placeholders](#withheld-placeholders).

Only `https://lens.ies.org` should be used. The API answers 404, not a redirect,
on other hosts.

Further examples:

The account does not have the `illuminance` scope:

```http
POST https://lens.ies.org/api/partner/v1/illuminance/search HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
Content-Type: application/json

{
  "query": "classroom"
}
```

Response, `403`:

```json
{
  "request_id": "req_317eb1842a6135502ca1edd7",
  "error": {
    "code": "scope_not_granted",
    "message": "This account does not include the scope this endpoint requires."
  }
}
```

The body is not valid JSON (the closing brace is missing):

```http
POST https://lens.ies.org/api/partner/v1/passages/search HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
Content-Type: application/json

{"query": "glare"
```

Response, `400`:

```json
{
  "request_id": "req_3d538f83c8d805f2adf2f331",
  "error": {
    "code": "invalid_json",
    "message": "The request body is not valid JSON."
  }
}
```

The wrong `Content-Type`:

```http
POST https://lens.ies.org/api/partner/v1/passages/search HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
Content-Type: text/plain

query=glare
```

Response, `415`:

```json
{
  "request_id": "req_431271ec65b3d598077e1383",
  "error": {
    "code": "unsupported_media_type",
    "message": "Send the request body as application/json."
  }
}
```

The wrong method:

```http
GET https://lens.ies.org/api/partner/v1/illuminance/search HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
```

```http
HTTP/1.1 405
Allow: POST
Cache-Control: no-store
Content-Type: application/json; charset=utf-8
Strict-Transport-Security: max-age=31536000
X-Content-Type-Options: nosniff
X-Request-Id: req_30eafe19f0caf9f0853a0350

{
  "request_id": "req_30eafe19f0caf9f0853a0350",
  "error": {
    "code": "method_not_allowed",
    "message": "This method is not allowed on this endpoint."
  }
}
```

The agreement has ended:

```http
GET https://lens.ies.org/api/partner/v1/me HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
```

Response, `403`:

```json
{
  "request_id": "req_109e197e3623f0d1b858e782",
  "error": {
    "code": "partner_suspended",
    "message": "The agreement for this account has ended. Contact IES."
  }
}
```

The caller's address is not on the allowlist:

```http
GET https://lens.ies.org/api/partner/v1/me HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
```

Response, `403`:

```json
{
  "request_id": "req_480f42f492488a7b99839641",
  "error": {
    "code": "ip_not_allowed",
    "message": "This address is not on the allowlist for this account."
  }
}
```

The account is suspended:

```http
GET https://lens.ies.org/api/partner/v1/me HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
```

Response, `403`:

```json
{
  "request_id": "req_4ff19c61e666522fc327e10d",
  "error": {
    "code": "partner_suspended",
    "message": "API access for this account is suspended. Contact IES."
  }
}
```

A temporary failure:

```http
GET https://lens.ies.org/api/partner/v1/me HTTP/1.1
Authorization: Bearer lens_sk_live_<keyId>_<secret>
```

Response, `503`:

```json
{
  "request_id": "req_ceeb60fc49c30f3597aec1c2",
  "error": {
    "code": "service_unavailable",
    "message": "The service is temporarily unavailable. Try again shortly."
  }
}
```

## Licence terms in the API

Every successful answer carries the terms that apply to it in `meta.terms`. Your
agreement with IES is the full statement of your rights. These fields do not
replace it.

| Field | Type | Meaning |
|---|---|---|
| `cache_ttl_hours` | integer | How long you may store answers, in hours. Set by your agreement (0 to 720; default 24). 0 means do not store |
| `attribution` | string | `© Illuminating Engineering Society (IES). Used under license.` |
| `redistribution_prohibited` | boolean | Always `true` |
| `ai_training_prohibited` | boolean | Always `true` |
| `terms_version` | string | Version of the terms that apply to you |

You must:

- **Show the attribution** wherever you show content from the API.
- **Keep stored content no longer than `cache_ttl_hours`.** The API does not
  enforce this; your agreement does. (`Cache-Control: no-store` separately tells
  HTTP caches not to keep responses.)
- **Not redistribute** the content.
- **Not use the content to train AI models.**
- **Show `authority_notice` with the record** whenever it is present. It says
  that IES guidance does not replace applicable laws and codes, and that the
  Authority Having Jurisdiction (AHJ, the body that enforces them) should be
  consulted. Show the text as sent.
- **Show a value with its context:** `footnotes`, `general_notes` and
  `application_notes`, along with its conditions and source citation. IES
  requires a value to travel with these.

## Best practices

- **Cache within the TTL.** It saves request quota. When it expires, fetch again
  and replace the whole record: a table's general notes can change while the
  `record_id` stays the same.
- **Store `record_id` and `passage_id`** to recognize repeats. They are not a
  way to fetch a record, and storing an id does not extend the time you may
  keep the content.
- **Send `X-End-User`** with an opaque id for each of your users. It helps trace
  questions about your usage. Do not send personal data.
- **Retry 503** with exponential backoff and jitter, and stop after a few tries.
  A search that failed with 503 gave nothing out.
- **Do not retry 4xx errors** unchanged. The exception is 429, after
  `Retry-After`.
- **Retrying after a lost response is safe for budgets.** Records already
  counted are free to receive again. The retry still counts as a request.
- **Validate input before sending.** Rejected input uses quota.
- **Do not build features that enumerate standards or tables.** Search on what
  your user asks for.
- **Handle every optional field** as possibly absent.
- **Log `request_id`.**

## Changelog and versioning

| Version | Changes |
|---|---|
| v1 | First version |

See [Versioning](#versioning) for the compatibility notes.

## Not in v1

- Fetching a record or passage by id
- AI-generated answers or summaries
- Superseded editions, or comparing editions
- IES Statement notices and reference lists
- Bulk export, or paging through search results
- Webhooks or push notifications
- Sandbox or test keys
- One budget shared by several partner accounts
- Browser (CORS) access
- A self-service portal
- Per-key limits or scopes
- Official client libraries

## Support

Contact your IES partner contact. Include the `request_id`, the time (UTC), the
endpoint and the error `code`. Never send your key. If a key may have been
exposed, ask IES to revoke it and issue a new one.
