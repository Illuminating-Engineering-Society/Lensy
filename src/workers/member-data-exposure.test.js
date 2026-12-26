/**
 * Partner API launch prerequisites: what an ORDINARY signed-in account can pull
 * out of the member-facing API.
 *
 * The Partner API meters how much illuminance data a partner accumulates. Three
 * member routes went around that for the price of one subscription:
 *
 *   1. GET /api/applications[/:code] — the raw rows, enumerable. Now staff only.
 *   2. GET /api/standards/:id — `SELECT *`, storage identifiers and extracted
 *      content included. Now an explicit catalogue allowlist for non-staff.
 *   3. POST /api/search `debug` — cache bypass for anyone. Now staff only.
 *
 * Driven through the Worker's own router with real ies_auth cookies, so the
 * gates are tested where they are wired, not in isolation.
 */
import { describe, it, expect } from 'vitest';
import worker from './api';
import { debugAllowed } from './search';
import { buildAuthCookieValue } from '../lib/sso';

const ENC_KEY = 'test-session-encryption-key';
const SIG_KEY = 'test-cookie-signing-secret';
const BEARER = 'staff-bearer-secret';

// Everything a stored standards row carries that a member must never be sent.
const INTERNAL = {
  r2_key: 'standards/RP-9-23.pdf',
  vitrium_doc_id: 'vit-doc-0001',
  lease_addon_doc_ids: '["vit-addon-1"]',
  pages_json: '[{"number":1,"text":"full page text"}]',
  tables_json: '[{"footnotes":["1. A footnote"]}]',
  statements_json: '[{"text":"IES Statement text"}]',
  sections_json: '{"4.2":"Lobbies"}',
  outline_json: '[{"number":"4.2","title":"Lobbies","page":12}]',
  reference_markers_json: '{"marker":"ref-7"}',
  assets_json: '[{"asset":"fig-3"}]',
  coverage_json: '{"coverage":0.97}',
  illuminance_tables_json: '[{"table":"B-1"}]',
  page_labels_json: null,
  chunk_count: 412,
};
const CATALOGUE = {
  id: 'RP-9-23', title: 'Lighting Hospitality Spaces', full_designation: 'ANSI/IES RP-9-23',
  year: 2023, status: 'Active', vitrium_web_url: 'https://view.protectedpdf.com/AbCdEf', page_count: 80,
  description: 'Hospitality.', author: 'Hospitality Committee', collection: 'Applications',
  thumbnail_url: '/api/covers/RP-9-23', buy_url: 'https://store.ies.org/rp-9-23',
  elearning_json: null, published_date: '2023-05-01',
};
const STORED = { ...CATALOGUE, ...INTERNAL };

const APPLICATION = { code: 'RP-9-23_17', Standard: 'RP-9-23', App: 'Lobbies', Active: 1, Eh_Target_lux: 100 };

/** `SELECT a, b FROM standards …` → the row cut down to a and b, as D1 would. */
function project(sql, row) {
  const cols = sql.match(/^\s*SELECT\s+([\s\S]+?)\s+FROM\s/i)[1].trim();
  if (cols === '*') return { ...row };
  return Object.fromEntries(cols.split(',').map(c => c.trim()).map(c => [c, row[c] ?? null]));
}

function makeEnv({ invites = {} } = {}) {
  const queries = [];
  return {
    queries,
    ENVIRONMENT: 'production',
    LUCIUS_API_SECRET: BEARER,
    SESSION_ENCRYPTION_KEY: ENC_KEY,
    COOKIE_SIGNING_SECRET: SIG_KEY,
    LENSY_LITE: 'on',
    LENSY_SESSION_CAP: 'off',
    SESSIONS: { get: async () => null, put: async () => {}, delete: async () => {} },
    DB: {
      prepare(sql) {
        let bound = [];
        const stmt = {
          bind(...b) { bound = b; return stmt; },
          async first() {
            queries.push(sql);
            if (/FROM invited_users/.test(sql)) return invites[bound[0]] || null;
            if (/FROM standards WHERE id = \?/.test(sql)) return bound[0] === STORED.id ? project(sql, STORED) : null;
            if (/FROM applications WHERE code = \?/.test(sql)) return bound[0] === APPLICATION.code ? APPLICATION : null;
            return null;
          },
          async all() {
            queries.push(sql);
            if (/FROM applications WHERE 1=1/.test(sql)) return { results: [APPLICATION] };
            return { results: [] };
          },
          async run() { return { meta: { changes: 0 } }; },
        };
        return stmt;
      },
    },
  };
}

async function cookieFor(overrides = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  const value = await buildAuthCookieValue({
    sub: 'person-uuid-1234', email: 'dana@firm.com', firstName: 'Dana', lastName: 'Ruiz',
    isMember: true, memberTier: 'Individual', roles: ['member'],
    iat: nowSec, exp: nowSec + 3600, sid: 'sid-1',
    ...overrides,
  }, ENC_KEY, SIG_KEY);
  return `ies_auth=${value}`;
}

// A paying subscriber: full tier, no staff rights — the account a partner would buy.
const subscriber = () => cookieFor({ memberTier: 'Lighting Library Subscriber' });
const administrator = () => cookieFor({ email: 'staff@ies.org', roles: ['administrator'] });

async function get(env, path, headers = {}) {
  const res = await worker.fetch(new Request(`https://lens.ies.org${path}`, { headers }), env, { waitUntil() {} });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body, text };
}

describe('GET /api/applications — the raw illuminance rows are staff only', () => {
  it('refuses a full-tier subscriber, on the list and on a row code, without touching the table', async () => {
    const env = makeEnv();
    const Cookie = await subscriber();
    for (const path of [
      '/api/applications',
      '/api/applications?standard=RP-9-23',
      '/api/applications?active=0',
      '/api/applications/RP-9-23_17',
    ]) {
      const res = await get(env, path, { Cookie });
      expect(res.status, path).toBe(403);
      expect(res.body.error, path).toBe('admin_required');
      expect(res.text, path).not.toContain('Eh_Target_lux');
    }
    expect(env.queries.some(q => /FROM applications/.test(q))).toBe(false);
  });

  it('refuses a caller with no session', async () => {
    const res = await get(makeEnv(), '/api/applications');
    expect(res.status).toBe(401);
  });

  it('refuses a wrong bearer', async () => {
    const res = await get(makeEnv(), '/api/applications', { Authorization: 'Bearer nope' });
    expect([401, 403]).toContain(res.status);
    expect(res.text).not.toContain('Eh_Target_lux');
  });

  it('still serves the staff bearer (scripts/verify-ingest.js, verify-feedback.js)', async () => {
    const env = makeEnv();
    const auth = { Authorization: `Bearer ${BEARER}` };
    const list = await get(env, '/api/applications?standard=RP-9-23', auth);
    expect(list.status).toBe(200);
    expect(list.body.applications).toEqual([APPLICATION]);
    const one = await get(env, '/api/applications/RP-9-23_17', auth);
    expect(one.body.application).toEqual(APPLICATION);
  });

  it('still serves an administrator session', async () => {
    const res = await get(makeEnv(), '/api/applications', { Cookie: await administrator() });
    expect(res.status).toBe(200);
    expect(res.body.applications).toHaveLength(1);
  });

  it('leaves /api/applications/names (the search box suggestions) open to a subscriber', async () => {
    const env = makeEnv();
    const res = await get(env, '/api/applications/names', { Cookie: await subscriber() });
    expect(res.status).toBe(200);
    // Names only: the query behind it selects hierarchy columns, never a value.
    const sql = env.queries.find(q => /FROM applications a/.test(q));
    expect(sql).toBeTruthy();
    expect(sql).not.toMatch(/SELECT\s+\*/i);
    expect(sql).not.toMatch(/lux|_fc\b/i);
  });
});

describe('GET /api/standards/:id — catalogue fields only for a member', () => {
  it('sends a subscriber the catalogue allowlist and nothing stored beside it', async () => {
    const env = makeEnv();
    const res = await get(env, '/api/standards/RP-9-23', { Cookie: await subscriber() });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.standard).sort()).toEqual(
      [...Object.keys(CATALOGUE), 'committee', 'elearning'].sort(),
    );
    for (const [column, value] of Object.entries(INTERNAL)) {
      expect(res.body.standard, column).not.toHaveProperty(column);
      if (typeof value === 'string') expect(res.text, column).not.toContain(value);
    }
    // The link and cover are served the way the public list serves them.
    expect(res.body.standard.thumbnail_url).toBe('https://lens.ies.org/api/covers/RP-9-23');
    expect(res.body.standard.elearning).toEqual([]);
    // And the row was never read whole on a member's behalf.
    expect(env.queries.some(q => /SELECT \* FROM standards/.test(q))).toBe(false);
  });

  it('answers a missing standard with 404 and no session with 401', async () => {
    expect((await get(makeEnv(), '/api/standards/NOPE-1', { Cookie: await subscriber() })).status).toBe(404);
    expect((await get(makeEnv(), '/api/standards/RP-9-23')).status).toBe(401);
  });

  it('keeps the stored row for the staff bearer and for an administrator', async () => {
    for (const headers of [{ Authorization: `Bearer ${BEARER}` }, { Cookie: await administrator() }]) {
      const res = await get(makeEnv(), '/api/standards/RP-9-23', headers);
      expect(res.status).toBe(200);
      expect(res.body.standard.chunk_count).toBe(412);
      expect(res.body.standard.sections_json).toBe(INTERNAL.sections_json);
    }
    // The verify scripts' preflight probes an id that does not exist.
    expect((await get(makeEnv(), '/api/standards/__preflight__', { Authorization: `Bearer ${BEARER}` })).status).toBe(404);
  });

  it('still serves the table of contents the List Standards page opens, without the stored row', async () => {
    const env = makeEnv();
    const res = await get(env, '/api/standards/RP-9-23/outline', { Cookie: await subscriber() });
    expect(res.status).toBe(200);
    expect(res.body.source).toBe('index');
    expect(res.body.outline[0]).toMatchObject({ number: '4.2', title: 'Lobbies', page: 12 });
    expect(res.body.standard).toMatchObject({ id: 'RP-9-23', designation: 'ANSI/IES RP-9-23', page_count: 80 });
    expect(env.queries.some(q => /SELECT \* FROM standards/.test(q))).toBe(false);
    for (const column of ['r2_key', 'vitrium_doc_id', 'lease_addon_doc_ids', 'pages_json']) {
      expect(res.text).not.toContain(column);
    }
  });
});

describe('POST /api/search — the debug flag is staff only', () => {
  // Through the router: `debugAllowed` alone would stay green if handleSearch
  // went back to reading body.debug. The cache holds an answer to every search,
  // so whoever is served it was not allowed past the cache.
  const CACHED = { query: 'x', results: [], marker: 'from-the-cache' };
  async function debugSearch(headers, { invites } = {}) {
    const env = makeEnv({ invites });
    let embeds = 0;
    Object.assign(env, {
      SESSIONS: {
        get: async key => (String(key).startsWith('cache:search:') ? CACHED : null),
        put: async () => {}, delete: async () => {},
      },
      AI: { run: async (_m, input) => { if (input?.text) { embeds++; return { data: [new Array(8).fill(0.1)] }; } return { response: '' }; } },
      VECTORIZE: { query: async () => ({ matches: [] }), getByIds: async () => [] },
      VECTORIZE_DEPRECATED: { query: async () => ({ matches: [] }), getByIds: async () => [] },
    });
    const res = await worker.fetch(new Request('https://lens.ies.org/api/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ query: "what's new in RP-9-23?", debug: true }),
    }), env, { waitUntil() {} });
    return { status: res.status, body: await res.json(), embeds: () => embeds };
  }

  it('serves a member the cached answer, with no diagnostics and no fresh AI run', async () => {
    const members = {
      subscriber: await subscriber(),
      lite: await cookieFor(),
      guest: await cookieFor({ isMember: false, memberTier: null, roles: [] }),
    };
    for (const [who, Cookie] of Object.entries(members)) {
      const res = await debugSearch({ Cookie }, who === 'guest'
        ? { invites: { 'dana@firm.com': { email: 'dana@firm.com', role: 'guest', status: 'active' } } } : {});
      expect(res.status, who).toBe(200);
      expect(res.body, who).toMatchObject({ cached: true, marker: 'from-the-cache' });
      expect(res.body, who).not.toHaveProperty('_depDbg');
      expect(res.embeds(), who).toBe(0);
    }
  });

  it('runs the live pipeline, with diagnostics, for every kind of staff', async () => {
    const staff = {
      bearer: { Authorization: `Bearer ${BEARER}` },
      administrator: { Cookie: await administrator() },
      // With a subscription: the diagnostics come from a version comparison,
      // which the staff role alone does not unlock.
      'ies-staff role': {
        Cookie: await cookieFor({ email: 'staff@ies.org', roles: ['ies-staff'], memberTier: 'Lighting Library Subscriber' }),
      },
    };
    for (const [who, headers] of Object.entries(staff)) {
      const res = await debugSearch(headers);
      expect(res.status, who).toBe(200);
      expect(res.body.cached, who).toBe(false);
      expect(res.body, who).not.toHaveProperty('marker');
      expect(res.body._depDbg, who).toBeTruthy();
      expect(res.embeds(), who).toBeGreaterThan(0);
    }
  });

  it('is honoured for staff and ignored for everyone else', () => {
    expect(debugAllowed({ debug: true }, { staff: true })).toBe(true);
    expect(debugAllowed({ debug: true }, { staff: false })).toBe(false);
  });

  it('needs the literal flag, not something truthy', () => {
    for (const body of [{}, null, undefined, { debug: 'true' }, { debug: 1 }, { debug: false }]) {
      expect(debugAllowed(body, { staff: true })).toBe(false);
    }
  });
});
