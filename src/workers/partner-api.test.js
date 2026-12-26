import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import worker from './api';
import { handlePartnerApi } from './partner-api';
import { makePartnerTestDb } from '../lib/partner-test-db';
import { createKey, createPartner, getPartner, revokeKey, suspendPartner } from '../lib/partner-store';
import { ALL_SCOPES, PARTNER_ERRORS } from '../lib/partner-types';

const NOW = 1_800_000_000; // 2027-01-15T08:00:00Z, the first second of a minute
const BASE = 'https://lens.ies.org/api/partner/v1';
const IP = '203.0.113.9';
const std = (id, over = {}) => ({
  id, title: `Practice for ${id}`, full_designation: `ANSI/IES ${id}`, status: 'Active',
  collection: 'Applications', vitrium_web_url: `https://view.protectedpdf.com/${id.replace(/\W/g, '')}`, ...over,
});
const STANDARDS = [
  std('RP-10-20', { outline_json: JSON.stringify([{ number: '1', title: 'Scope and Purpose', page: 9 }]) }),
  std('LM-79-19+E1', { collection: 'Testing' }),
  std('RP-8-22', { status: 'Deprecated', superseded_by: 'RP-8-25' }),
];
const DEFINITIONS = [{ slug: 'glare', term: 'glare', text: 'The sensation of excess brightness.' }];

let n = 0;
const row = (name, lux, over = {}) => ({
  resultType: 'application', relevanceScore: 0.8, excerpt: null, citationPage: 4, relatedApplications: [],
  application: {
    code: `SECRETCODE_${++n}`, category: 'Offices', sub1: name, sub2: null, sub3: null, fullName: name,
    standard: 'RP-10-20', standardFull: 'ANSI/IES RP-10-20', tableRef: 'Table A-1', rowRef: null, areaOrTask: 'Area',
    indoorOutdoor: 'Indoor', horizontal: { category: 'M', lux, fc: lux / 10, avgMaxMin: null, uniformity: null, notes: null },
    vertical: null, task: null, tm24Eligible: false, outdoor: null, footnotes: null, footnoteMarks: null,
    generalNotes: null, appNotes: null, ...over,
  },
});
const passage = text => ({
  resultType: 'excerpt', relevanceScore: 0.7, relatedApplications: [],
  application: { code: `SECRETCODE_${++n}`, fullName: 'RP-10-20', standard: 'RP-10-20' },
  excerpt: { text, pageNumber: 3, section: null, chunkType: 'text' },
});

/** A partner with a key, and `call()` to use it. */
async function setup({ vars = {}, partner: input = {}, results = [] } = {}) {
  const env = {
    PARTNER_API: 'on', ENVIRONMENT: 'production', LENSY_CANONICAL_HOST: 'lens.ies.org',
    DB: makePartnerTestDb({ standards: STANDARDS, definitions: DEFINITIONS }),
    ASSETS: { fetch: vi.fn(async () => new Response('page')) },
    ...vars,
  };
  const partner = await createPartner(env, { name: 'Light Co', preset: 'standard', scopes: [...ALL_SCOPES], ...input }, 'staff', NOW - 100);
  const { key, token } = await createKey(env, partner.id, { label: 'prod' }, 'staff', NOW - 100);
  const pending = [];
  const ctx = { waitUntil: p => pending.push(p) };
  const state = { results, now: NOW };
  const deps = {
    clock: () => state.now * 1000,
    random: () => 0, // the flood sampling writes every refusal
    retrieval: { runSingleSearch: vi.fn(async () => ({ results: state.results })) },
  };
  const call = async (path, { method = 'GET', headers = {}, body, auth = `Bearer ${token}`, base = BASE } = {}) => {
    const request = new Request(`${base}${path}`, {
      method,
      headers: { 'CF-Connecting-IP': IP, ...(auth ? { Authorization: auth } : {}), ...headers },
      ...(body === undefined ? {} : { body, duplex: 'half' }),
    });
    const response = await handlePartnerApi(request, env, ctx, new URL(request.url), deps);
    await Promise.all(pending.splice(0));
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, json: JSON.parse(text) };
  };
  const post = (path, value, opts = {}) => call(path, {
    method: 'POST', body: typeof value === 'string' ? value : JSON.stringify(value), ...opts,
    headers: { 'Content-Type': 'application/json', ...opts.headers },
  });
  return { env, partner, key, token, call, post, state, deps, ctx, pending };
}

const ILLUM = '/illuminance/search';
const PASSAGES = '/passages/search';
const errorOf = r => [r.status, r.json.error.code];

/** What must hold for every answer, whatever it is. */
function expectSealed(r) {
  for (const [name] of r.headers) expect(name).not.toMatch(/^access-control-/i);
  expect(r.headers.get('content-type')).toMatch(/^application\/json/);
  expect(r.headers.get('cache-control')).toBe('no-store');
  expect(r.headers.get('x-content-type-options')).toBe('nosniff');
  expect(r.headers.get('strict-transport-security')).toBe('max-age=31536000');
  expect(r.headers.get('x-request-id')).toMatch(/^req_[0-9a-f]{24}$/);
  expect(r.json.request_id).toBe(r.headers.get('x-request-id'));
  expect(r.text).not.toMatch(/SECRET/);
}

let consoleError;
beforeEach(() => { consoleError = vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

describe('the door', () => {
  it.each([undefined, 'off', '', 'ON', 'true'])('is dark when PARTNER_API is %j, for known and unknown paths alike', async (value) => {
    const { call, env } = await setup({ vars: { PARTNER_API: value } });
    env.DB.queries.length = 0;
    for (const [path, opts] of [['/me', {}], ['/nope', {}], ['/me', { method: 'OPTIONS' }], ['/me', { auth: null }]]) {
      const r = await call(path, opts);
      expect(errorOf(r)).toEqual([404, 'not_found']);
      expectSealed(r);
    }
    expect(env.DB.queries).toEqual([]);
  });

  it('answers 404, never a redirect, on another host', async () => {
    const { call } = await setup();
    const r = await call('/me', { base: 'https://lensy.ies.org/api/partner/v1' });
    expect(errorOf(r)).toEqual([404, 'not_found']);
    expect(r.headers.get('location')).toBeNull();
  });

  it('refuses plain http in production before looking at the key', async () => {
    const { call, env } = await setup();
    env.DB.queries.length = 0;
    expect(errorOf(await call('/me', { base: 'http://lens.ies.org/api/partner/v1' }))).toEqual([400, 'invalid_request']);
    expect(env.DB.queries).toEqual([]);
  });

  it.each([
    ['lens.ies.org', 'lens.ies.org', 200], ['LENS.ies.org:443', 'lens.ies.org', 200],
    ['lens-staging.ies.org', 'lens.ies.org', 200], ['lensy-staging.ies.org', undefined, 200],
    ['lensy.example.workers.dev', 'lens.ies.org', 404], ['lens.ies.org.evil.example', 'lens.ies.org', 404],
    ['localhost', 'lens.ies.org', 404], ['127.0.0.1', undefined, 404], ['lens.ies.org', undefined, 404],
  ])('in production answers %s (canonical host %j) with %i', async (host, canonical, status) => {
    const { call, env } = await setup({ vars: { LENSY_CANONICAL_HOST: canonical } });
    env.DB.queries.length = 0;
    expect((await call('/me', { base: `https://${host}/api/partner/v1` })).status).toBe(status);
    if (status === 404) expect(env.DB.queries).toEqual([]);
  });

  it.each(['development', undefined])('answers localhost, over http, when ENVIRONMENT is %j', async (ENVIRONMENT) => {
    const { call } = await setup({ vars: { ENVIRONMENT } });
    expect((await call('/me', { base: 'http://localhost:8787/api/partner/v1' })).status).toBe(200);
  });

  it.each(['', '/', '/nope', '/me/', '/standards/A/B', '/standards/', '/illuminance', '/../v2/me'])('404 for %j', async (path) => {
    const { call } = await setup();
    expect(errorOf(await call(path))).toEqual([404, 'not_found']);
  });

  it.each([['/me', 'POST', 'GET'], ['/me', 'OPTIONS', 'GET'], [ILLUM, 'GET', 'POST'], [PASSAGES, 'OPTIONS', 'POST']])(
    '405 with Allow: %s %s', async (path, method, allow) => {
      const { call } = await setup();
      const r = await call(path, { method });
      expect(errorOf(r)).toEqual([405, 'method_not_allowed']);
      expect(r.headers.get('allow')).toBe(allow);
      expectSealed(r);
    });
});

describe('credentials', () => {
  it('answers every bad key with the same bytes', async () => {
    const { env, call, partner, token } = await setup({ vars: { LUCIUS_API_SECRET: 'staff-secret' } });
    const { key: revoked, token: revokedToken } = await createKey(env, partner.id, {}, 'staff', NOW);
    await revokeKey(env, partner.id, revoked.id, 'staff', NOW);
    const { token: expired } = await createKey(env, partner.id, { expiresAt: NOW + 10 }, 'staff', NOW - 5);
    env.DB.rows('UPDATE partner_keys SET expires_at = ? WHERE expires_at IS NOT NULL', NOW);

    const wrongSecret = token.slice(0, -1) + (token.endsWith('0') ? '1' : '0');
    const attempts = [
      { auth: null },
      { auth: 'Bearer nonsense' },
      { auth: `Basic ${token}` },
      { auth: `Bearer lens_sk_live_aaaaaaaaaa_${'0'.repeat(64)}` },
      { auth: `Bearer ${wrongSecret}` },
      { auth: `Bearer ${revokedToken}` },
      { auth: `Bearer ${expired}` },
      { auth: 'Bearer staff-secret' },
      { auth: null, headers: { Cookie: 'ies_auth=anything; lensy_session=anything' } },
    ];
    const seen = new Set();
    for (const attempt of attempts) {
      const r = await call('/me', attempt);
      expect(errorOf(r)).toEqual([401, 'invalid_key']);
      expectSealed(r);
      const headers = [...r.headers].filter(([k]) => k !== 'x-request-id');
      seen.add(JSON.stringify([r.text.replace(r.json.request_id, ''), headers]));
    }
    expect(seen.size).toBe(1);
    // Rolled up, not logged one by one; known key ids under their partner.
    expect(env.DB.rows("SELECT partner_id, endpoint, requests, errors FROM partner_usage_daily ORDER BY partner_id")).toEqual([
      { partner_id: '-', endpoint: 'rejected:invalid_key', requests: 0, errors: 6 },
      { partner_id: partner.id, endpoint: 'rejected:invalid_key', requests: 0, errors: 3 },
    ]);
    expect(env.DB.rows('SELECT * FROM partner_requests')).toEqual([]);
  });

  it('refuses a suspended partner and an address off the allowlist', async () => {
    const { env, call, partner } = await setup({ partner: { ipAllowlist: ['198.51.100.0/24'] } });
    expect(errorOf(await call('/me'))).toEqual([403, 'ip_not_allowed']);
    expect((await call('/me', { headers: { 'CF-Connecting-IP': '198.51.100.7' } })).status).toBe(200);
    await suspendPartner(env, partner.id, 'test', 'staff', NOW);
    expect(errorOf(await call('/me', { headers: { 'CF-Connecting-IP': '198.51.100.7' } }))).toEqual([403, 'partner_suspended']);
  });

  it('refuses every address but the listed ones, an unknown one included', async () => {
    const { env, token, deps, ctx, pending } = await setup({ partner: { ipAllowlist: ['198.51.100.0/24'] } });
    const request = new Request(`${BASE}/me`, { headers: { Authorization: `Bearer ${token}` } }); // no CF-Connecting-IP
    const response = await handlePartnerApi(request, env, ctx, new URL(request.url), deps);
    await Promise.all(pending);
    expect([response.status, (await response.json()).error.code]).toEqual([403, 'ip_not_allowed']);
  });

  it('stops working the day after the agreement ends, and says why', async () => {
    const { call, state } = await setup({ partner: { agreementEnds: '2027-01-15' } });
    expect((await call('/me')).status).toBe(200);
    state.now = Date.UTC(2027, 0, 16) / 1000;
    const r = await call('/me');
    expect(errorOf(r)).toEqual([403, 'partner_suspended']);
    expect(r.json.error.message).toMatch(/agreement .*ended/);
    expectSealed(r);
  });

  it('slows down guessing by address, and only guessing', async () => {
    const limit = vi.fn(async () => ({ success: false }));
    const { env, call } = await setup({ vars: { PARTNER_AUTH_LIMITER: { limit } } });
    expect((await call('/me')).status).toBe(200);
    expect(limit).not.toHaveBeenCalled();
    const r = await call('/me', { auth: 'Bearer x' });
    expect(errorOf(r)).toEqual([429, 'rate_limited']);
    expect(r.headers.get('retry-after')).toBe('60');
    expect(limit).toHaveBeenCalledWith({ key: IP });
    expect(env.DB.rows("SELECT endpoint, errors FROM partner_usage_daily WHERE partner_id = '-'"))
      .toEqual([{ endpoint: 'rejected:invalid_key', errors: 20 }]);
  });

  it.each([
    ['PARTNER_AUTH_LIMITER', { auth: 'Bearer x' }, 'rejected:invalid_key'], ['PARTNER_RATE_LIMITER', {}, 'rejected:rate_limited'],
  ])('writes one refusal in twenty once %s has tripped, counting for all of them', async (name, opts, endpoint) => {
    let success = true;
    const { env, call, deps } = await setup({ vars: { [name]: { limit: async () => ({ success }) } } });
    const refusals = () => env.DB.rows("SELECT endpoint, errors FROM partner_usage_daily WHERE endpoint LIKE 'rejected:%'");
    if (opts.auth) {
      await call('/me', opts);
      expect(refusals()).toEqual([{ endpoint, errors: 1 }]);
    }
    success = false;
    const before = refusals();
    for (let i = 1; i < 20; i++) {
      deps.random = () => i / 20;
      expect(errorOf(await call('/me', opts))).toEqual([429, 'rate_limited']);
    }
    expect(refusals()).toEqual(before);
    deps.random = () => 0.049;
    await call('/me', opts);
    expect(refusals()).toEqual([{ endpoint, errors: 20 + (before[0]?.errors ?? 0) }]);
  });

  it('notes when the key was last used', async () => {
    const { env, call, key } = await setup();
    await call('/me');
    expect(env.DB.rows('SELECT last_used_at, last_used_ip FROM partner_keys WHERE id = ?', key.id)).toEqual([{ last_used_at: NOW, last_used_ip: IP }]);
  });
});

describe('scopes and quotas', () => {
  it('refuses an endpoint outside the scopes without spending quota', async () => {
    const { env, call, post } = await setup({ partner: { scopes: ['catalog'] } });
    for (const r of [
      await call('/definitions?term=glare'), await call('/standards/RP-10-20/outline'),
      await post(ILLUM, { query: 'office' }), await post(PASSAGES, { query: 'office' }),
    ]) {
      expect(errorOf(r)).toEqual([403, 'scope_not_granted']);
      expect(r.headers.get('x-ratelimit-remaining')).toBe('60');
      expectSealed(r);
    }
    expect((await call('/collections')).status).toBe(200);
    expect(env.DB.rows("SELECT errors FROM partner_usage_daily WHERE endpoint = 'rejected:scope_not_granted'")).toEqual([{ errors: 4 }]);
    expect(env.DB.rows('SELECT endpoint FROM partner_requests')).toEqual([{ endpoint: 'GET /collections' }]);
  });

  it.each([
    ['ratePerMinute', 'rate_limited', 60],
    ['dailyRequests', 'daily_quota_exceeded', 16 * 3600],
    ['monthlyRequests', 'monthly_quota_exceeded', 16 * 3600 + 16 * 86400],
  ])('%s used up: 429 with Retry-After', async (limit, code, retryAfter) => {
    const { env, call } = await setup({ partner: { [limit]: 2 } });
    const first = await call('/me');
    expect(first.headers.get('x-ratelimit-limit')).toBe(limit === 'ratePerMinute' ? '2' : '60');
    expect(first.headers.get('x-ratelimit-reset')).toBe(String(NOW + 60));
    expect((await call('/me')).status).toBe(200);
    const r = await call('/me');
    expect(errorOf(r)).toEqual([429, code]);
    expect(r.headers.get('retry-after')).toBe(String(retryAfter));
    expect(r.headers.has('x-ratelimit-remaining')).toBe(true);
    expectSealed(r);
    expect(env.DB.rows('SELECT COUNT(*) AS n FROM partner_requests')).toEqual([{ n: 2 }]);
  });

  it('sheds a burst before D1 counts it, and survives a broken shield', async () => {
    const limit = vi.fn(async () => ({ success: false }));
    const { env, call, key } = await setup({ vars: { PARTNER_RATE_LIMITER: { limit } } });
    const r = await call('/me');
    expect(errorOf(r)).toEqual([429, 'rate_limited']);
    expect(r.headers.get('retry-after')).toBe('60');
    expect(r.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(limit).toHaveBeenCalledWith({ key: key.id });
    expect(env.DB.rows('SELECT * FROM partner_counters')).toEqual([]);
    limit.mockRejectedValue(new Error('SECRET_DETAIL'));
    expect((await call('/me')).status).toBe(200);
  });
});

describe('endpoints', () => {
  it('GET /me', async () => {
    const { call, partner, key } = await setup({ partner: { standardsAllowlist: ['RP-10-20'], passageCoverageCap: null } });
    const r = await call('/me');
    expect(r.status).toBe(200);
    expectSealed(r);
    const { data, meta } = r.json;
    expect(Object.keys(data)).toEqual(['partner', 'key', 'scopes', 'licensed_standards', 'limits', 'usage', 'budgets', 'terms']);
    expect(data.partner).toEqual({ id: partner.id, name: 'Light Co', status: 'active' });
    expect(data.key).toEqual({ id: key.id, label: 'prod', expires_at: null });
    expect(data.licensed_standards).toEqual(['RP-10-20']);
    expect(data.usage.minute).toEqual({ used: 1, limit: 60, remaining: 59, resets_at: NOW + 60 });
    expect(data.budgets.illuminance.daily).toEqual({ used: 0, limit: 40, remaining: 40 });
    expect(data.budgets.passage.coverage).toEqual({ used: 0, limit: null, remaining: null });
    expect(meta).toEqual({ terms: data.terms });
    expect(meta.terms).toMatchObject({ cache_ttl_hours: 24, redistribution_prohibited: true, ai_training_prohibited: true });
    expect(r.text).not.toContain(partner.idSalt);
  });

  it('GET /usage', async () => {
    const { call } = await setup();
    await call('/collections');
    const r = await call('/usage?days=7');
    expect(r.json.data.days).toEqual([{ day: '2027-01-15', requests: 1, errors: 0, results: 2, new_records: 0, withheld: 0 }]);
    expect(r.json.data.by_endpoint).toMatchObject([{ endpoint: 'GET /collections', requests: 1 }]);
    for (const days of ['0', '91', 'x', '1.5', '']) {
      expect(errorOf(await call(`/usage?days=${days}`))).toEqual([400, 'invalid_request']);
    }
  });

  it('GET /collections, /standards with a cursor, and one standard', async () => {
    const { call } = await setup();
    expect((await call('/collections')).json.data).toEqual([
      { name: 'Applications', standard_count: 1 }, { name: 'Testing', standard_count: 1 },
    ]);
    const first = await call('/standards?limit=1');
    expect(first.json.data.map(s => s.standard_id)).toEqual(['LM-79-19+E1']);
    const second = await call(`/standards?limit=1&cursor=${first.json.meta.next_cursor}`);
    expect(second.json.data.map(s => s.standard_id)).toEqual(['RP-10-20']);
    expect(second.json.meta).not.toHaveProperty('next_cursor');
    expect(errorOf(await call('/standards?cursor=%21'))).toEqual([400, 'invalid_cursor']);
    expect(errorOf(await call('/standards?limit=51'))).toEqual([400, 'invalid_request']);
    expect((await call('/standards?q=rp-10&collection=applications')).json.data).toHaveLength(1);

    for (const id of ['LM-79-19+E1', 'LM-79-19%2BE1']) {
      expect((await call(`/standards/${id}`)).json.data.standard_id).toBe('LM-79-19+E1');
    }
    // Decoded once: a doubly encoded id is a different, unknown id.
    for (const id of ['LM-79-19%252BE1', 'NOPE', '%E0%A4%A']) {
      expect(errorOf(await call(`/standards/${id}`))).toEqual([404, 'not_found']);
    }
  });

  it('GET outline and definitions', async () => {
    const { call } = await setup();
    const outline = await call('/standards/RP-10-20/outline');
    expect(outline.json.data.entries).toMatchObject([{ number: '1', title: 'Scope and Purpose', page: 9 }]);
    const terms = await call('/definitions?term=gla');
    expect(terms.json.data).toMatchObject([{ term: 'glare' }]);
    expect(errorOf(await call('/definitions'))).toEqual([400, 'invalid_request']);
    expect(errorOf(await call('/definitions?term=a&limit=6'))).toEqual([400, 'invalid_request']);
  });

  it('says why a named standard cannot be served', async () => {
    const { call, post } = await setup({ partner: { standardsAllowlist: ['RP-10-20'] } });
    for (const ask of [
      id => call(`/standards/${encodeURIComponent(id)}`), id => call(`/standards/${encodeURIComponent(id)}/outline`),
      id => post(ILLUM, { query: 'office', filters: { standard_id: id } }),
      id => post(PASSAGES, { query: 'office', filters: { standard_id: id } }),
    ]) {
      expect(errorOf(await ask('LM-79-19+E1'))).toEqual([403, 'standard_not_licensed']);
      expect(errorOf(await ask('NOPE'))).toEqual([404, 'not_found']);
      const old = await ask('RP-8-22');
      expect(errorOf(old)).toEqual([410, 'standard_superseded']);
      expect(old.json.error.superseded_by).toBe('RP-8-25');
    }
  });

  it('POST /illuminance/search', async () => {
    const { env, post, deps } = await setup({ results: [row('Open office', 300), row('Lobby', 100)] });
    const r = await post(ILLUM, { query: ' office ', units: 'lux', filters: { indoor_outdoor: 'Indoor' } });
    expect(r.status).toBe(200);
    expectSealed(r);
    expect(r.json.data.map(d => [d.rank, d.horizontal.lux, d.horizontal.fc])).toEqual([[1, 300, undefined], [2, 100, undefined]]);
    expect(r.json.meta.budget).toEqual({ limited: false, remaining: { daily: 38, rolling_30d: 248, coverage: 398 } });
    const [query, filters, , safeEnv] = deps.retrieval.runSingleSearch.mock.calls[0];
    expect([query, filters]).toEqual(['office', { indoor_outdoor: 'Indoor' }]);
    expect('VECTORIZE_DEPRECATED' in safeEnv).toBe(false);
    expect(env.DB.rows('SELECT standard_id, kind, returns, new_units FROM partner_usage_standard_daily'))
      .toEqual([{ standard_id: 'RP-10-20', kind: 'illuminance', returns: 2, new_units: 2 }]);
  });

  it('POST /passages/search, and nothing found is an empty 200 with a budget', async () => {
    const { post, state } = await setup({ results: [passage('Daylight reaches the back of a room only when the ceiling is bright.')] });
    const r = await post(PASSAGES, { query: 'daylight' });
    expect(r.json.data).toMatchObject([{ rank: 1, text: expect.stringContaining('Daylight') }]);
    state.results = [];
    for (const path of [ILLUM, PASSAGES]) {
      const none = await post(path, { query: 'daylight' });
      expect([none.status, none.json.data, none.json.meta.budget.limited]).toEqual([200, [], false]);
    }
  });
});

describe('disclosure budgets', () => {
  it('withholds new records when the budget is gone, keeps their rank, and still returns known ones', async () => {
    const { env, post, state } = await setup({ partner: { illumDailyNew: 1 } });
    const known = row('Open office', 300);
    state.results = [known];
    await post(ILLUM, { query: 'office' });
    state.results = [row('Lobby', 100), known, row('Stairs', 50)];
    const r = await post(ILLUM, { query: 'office' });
    expect(r.status).toBe(200);
    expect(r.json.data[0]).toEqual({ rank: 1, withheld: true });
    expect(r.json.data[1]).toMatchObject({ rank: 2, horizontal: { lux: 300 } });
    expect(r.json.data[2]).toEqual({ rank: 3, withheld: true });
    expect(r.json.meta.budget).toMatchObject({ limited: true, reason: 'daily', remaining: { daily: 0 } });
    expect(env.DB.rows('SELECT results, new_units, withheld FROM partner_requests ORDER BY rowid')).toEqual([
      { results: 1, new_units: 1, withheld: 0 }, { results: 1, new_units: 0, withheld: 2 },
    ]);
    expect(env.DB.rows('SELECT kind FROM partner_alerts').map(a => a.kind)).toContain('budget_100:illuminance');
  });

  it('withholds at a per-standard cap and alerts staff, without suspending', async () => {
    const { env, call, post, partner, state } = await setup({ partner: { illumPerStandardPct: 0 } }); // floor: 10 units
    for (const batch of [0, 5]) {
      state.results = [1, 2, 3, 4, 5].map(i => row(`A${batch + i}`, (batch + i) * 10));
      const r = await post(ILLUM, { query: 'office', limit: 5 });
      expect(r.json.data.filter(d => d.withheld)).toEqual([]);
    }
    expect(env.DB.rows("SELECT kind, severity FROM partner_alerts WHERE kind LIKE 'standard_cap%'"))
      .toEqual([{ kind: 'standard_cap_reached:illuminance', severity: 'critical' }]);
    expect((await getPartner(env, partner.id)).status).toBe('active');
    state.results = [row('A1', 10), row('A11', 110)];
    const r = await post(ILLUM, { query: 'office' });
    expect(r.json.data).toMatchObject([{ rank: 1, horizontal: { lux: 10 } }, { rank: 2, withheld: true }]);
    expect(r.json.meta.budget.reason).toBe('per_standard');
    expect((await call('/me')).status).toBe(200);
  });

  it('alerts when only a pair no longer fits, and counts it as one record', async () => {
    const { env, post, state } = await setup({ partner: { illumDailyNew: 3 } });
    const pair = (name, lux) => row(name, lux, { limitRange: { lowerCode: 'x', upperCode: 'y', qualifier: null } });
    state.results = [pair('A', 10)];
    await post(ILLUM, { query: 'office' });
    expect(env.DB.rows('SELECT new_records, new_units FROM partner_usage_daily WHERE results = 1')).toEqual([{ new_records: 1, new_units: 2 }]);
    expect(env.DB.rows('SELECT new_records, new_units FROM partner_usage_standard_daily')).toEqual([{ new_records: 1, new_units: 2 }]);
    state.results = [pair('B', 20)];
    const r = await post(ILLUM, { query: 'office' });
    expect(r.json.meta.budget).toMatchObject({ reason: 'daily', remaining: { daily: 1 } });
    expect(env.DB.rows('SELECT kind FROM partner_alerts').map(a => a.kind)).toContain('budget_100:illuminance');
  });
});

describe('request bodies', () => {
  const ok = { query: 'office' };

  it('logs filters only once they are validated', async () => {
    const { env, call, post } = await setup();
    const logged = () => JSON.parse(env.DB.rows('SELECT filters FROM partner_requests ORDER BY rowid DESC LIMIT 1')[0].filters);
    const junk = 'j'.repeat(900);
    for (const body of [
      { ...ok, units: junk }, { ...ok, limit: junk }, { ...ok, filters: { lighting_zone: junk } },
      { query: 'a', filters: { standard_id: 'RP-10-20' } },
    ]) {
      expect((await post(ILLUM, body)).status).toBeGreaterThanOrEqual(400);
      expect(logged()).toBeNull();
    }
    await post(PASSAGES, { ...ok, limit: junk });
    expect(logged()).toBeNull();
    for (const path of [`/usage?days=${junk}`, `/standards?limit=${junk}`, `/standards?cursor=${junk}`, `/standards?collection=${junk}`]) {
      expect((await call(path)).status).toBe(400);
      expect(logged()).toBeNull();
    }
    await post(ILLUM, { ...ok, units: 'lux', limit: 2, filters: { standard_id: ' RP-10-20 ', lighting_zone: 'Lz3', indoor_outdoor: 'Outdoor' } });
    expect(logged()).toEqual({ units: 'lux', limit: 2, standard_id: 'RP-10-20', lighting_zone: 'LZ3', indoor_outdoor: 'Outdoor' });
    await call('/standards?limit=2&collection=Testing');
    expect(logged()).toEqual({ limit: 2, collection: 'Testing' });
    await call('/usage?days=7');
    expect(logged()).toEqual({ days: 7 });
  });
  it.each([
    [ILLUM, { ...ok, application_codes: ['x'] }, 'application_codes'],
    [ILLUM, { ...ok, debug: true }, 'debug'],
    [ILLUM, { ...ok, filters: { standard: 'RP-10-20' } }, 'filters.standard'],
    [PASSAGES, { ...ok, units: 'lux' }, 'units'],
    [PASSAGES, { ...ok, filters: { lighting_zone: 'LZ1' } }, 'filters.lighting_zone'],
    [ILLUM, '{"query":"office","__proto__":{}}', '__proto__'],
  ])('%s refuses unknown field %j', async (path, body, field) => {
    const { post } = await setup();
    const r = await post(path, body);
    expect(errorOf(r)).toEqual([400, 'unknown_field']);
    expect(r.json.error.field).toBe(field);
  });

  it.each([
    [{}, 'query'], [{ query: 7 }, 'query'], [[], 'body'], ['null', 'body'],
    [{ ...ok, limit: 6 }, 'limit'], [{ ...ok, limit: '3' }, 'limit'], [{ ...ok, limit: 1.5 }, 'limit'], [{ ...ok, limit: null }, 'limit'],
    [{ ...ok, units: 'cd' }, 'units'], [{ ...ok, units: null }, 'units'],
    [{ ...ok, filters: null }, 'filters'], [{ ...ok, filters: [] }, 'filters'],
    [{ ...ok, filters: { indoor_outdoor: 'indoor' } }, 'filters.indoor_outdoor'],
    [{ ...ok, filters: { lighting_zone: 'LZ9' } }, 'filters.lighting_zone'],
    [{ ...ok, filters: { standard_id: '' } }, 'filters.standard_id'],
    [{ ...ok, filters: { standard_id: ['RP-10-20'] } }, 'filters.standard_id'],
  ])('refuses %j as invalid_request', async (body, field) => {
    const { post, deps } = await setup();
    const r = await post(ILLUM, body);
    expect(errorOf(r)).toEqual([400, 'invalid_request']);
    expect(r.json.error.field).toBe(field);
    expect(deps.retrieval.runSingleSearch).not.toHaveBeenCalled();
  });

  it('checks the query itself', async () => {
    const { env, post } = await setup();
    for (const path of [ILLUM, PASSAGES]) {
      expect(errorOf(await post(path, { query: ' a ' }))).toEqual([422, 'query_too_short']);
      expect(errorOf(await post(path, { query: 'x'.repeat(301) }))).toEqual([422, 'query_too_long']);
      expect(errorOf(await post(path, { query: 'how to build a bomb' }))).toEqual([422, 'query_refused']);
      expect((await post(path, { query: 'é'.repeat(300) })).status).toBe(200);
    }
    // Refused queries are billable and visible to staff, clipped to 200 characters.
    expect(env.DB.rows("SELECT MAX(LENGTH(query)) AS n FROM partner_requests WHERE error_code = 'query_too_long'")).toEqual([{ n: 200 }]);
  });

  it('413 by declared length and by what actually arrives; 415; invalid JSON', async () => {
    const { post, call } = await setup();
    const big = JSON.stringify({ query: 'x'.repeat(5000) });
    expect(errorOf(await post(ILLUM, big))).toEqual([413, 'payload_too_large']);
    expect(errorOf(await post(ILLUM, { query: 'office' }, { headers: { 'Content-Length': '99999' } }))).toEqual([413, 'payload_too_large']);
    let cancelled = false;
    let sent = 0;
    const endless = new ReadableStream({
      pull(c) { sent++; c.enqueue(new TextEncoder().encode(' '.repeat(1000))); },
      cancel() { cancelled = true; },
    });
    const json = { 'Content-Type': 'application/json' };
    expect(errorOf(await call(ILLUM, { method: 'POST', body: endless, headers: json }))).toEqual([413, 'payload_too_large']);
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThan(10);

    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'application/jsonp']) {
      expect(errorOf(await post(ILLUM, { query: 'office' }, { headers: { 'Content-Type': type } }))).toEqual([415, 'unsupported_media_type']);
    }
    expect((await post(ILLUM, { query: 'office' }, { headers: { 'Content-Type': 'Application/JSON; charset=utf-8' } })).status).toBe(200);
    for (const body of ['', '{', 'query=office', new Uint8Array([0x22, 0xff, 0x22])]) {
      expect(errorOf(await call(ILLUM, { method: 'POST', body, headers: json }))).toEqual([400, 'invalid_json']);
    }
  });

  it('refuses unknown and repeated URL parameters', async () => {
    const { call, post } = await setup();
    for (const path of ['/me?debug=1', '/standards?offset=5', '/standards/RP-10-20?all=1', '/definitions?term=a&q=b']) {
      expect(errorOf(await call(path))).toEqual([400, 'unknown_field']);
    }
    expect(errorOf(await call('/standards?limit=1&limit=2'))).toEqual([400, 'invalid_request']);
    expect(errorOf(await post(`${ILLUM}?limit=50`, { query: 'office' }))).toEqual([400, 'unknown_field']);
  });
});

describe('the request log', () => {
  it('records every field, and the end user only as a hash', async () => {
    const { env, post, partner, key } = await setup({ results: [row('Open office', 300)] });
    const r = await post(ILLUM, { query: 'office', filters: { standard_id: 'RP-10-20' }, limit: 2 }, {
      headers: { 'X-End-User': 'dana@example.org', 'User-Agent': 'LightCo/1.0' },
    });
    const [entry] = env.DB.rows('SELECT * FROM partner_requests');
    expect(entry).toMatchObject({
      id: r.json.request_id, ts: NOW, day: '2027-01-15', partner_id: partner.id, key_id: key.id,
      endpoint: 'POST /illuminance/search', method: 'POST', status: 200, error_code: null, query: 'office',
      results: 1, new_units: 1, withheld: 0, ip: IP, user_agent: 'LightCo/1.0', ms: 0,
    });
    expect(JSON.parse(entry.filters)).toEqual({ standard_id: 'RP-10-20', limit: 2 });
    expect(entry.end_user_hash).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(entry)).not.toContain('dana');
  });

  it('logs the route template and refuses an oversize X-End-User', async () => {
    const { env, call } = await setup();
    await call('/standards/NOPE');
    expect(errorOf(await call('/me', { headers: { 'X-End-User': 'x'.repeat(129) } }))).toEqual([400, 'invalid_request']);
    expect(env.DB.rows('SELECT endpoint, status, error_code, filters FROM partner_requests ORDER BY rowid')).toEqual([
      { endpoint: 'GET /standards/{standard_id}', status: 404, error_code: 'not_found', filters: '{"standard_id":"NOPE"}' },
      { endpoint: 'GET /me', status: 400, error_code: 'invalid_request', filters: null },
    ]);
  });
});

describe('failure', () => {
  it('never lets an exception text out', async () => {
    const { env, call, post, deps } = await setup();
    deps.retrieval.runSingleSearch.mockRejectedValueOnce(new Error('SECRET_DETAIL'));
    const search = await post(ILLUM, { query: 'office' });
    expect(errorOf(search)).toEqual([503, 'service_unavailable']);
    expectSealed(search);

    // The failed request was billed, so it is logged.
    expect(env.DB.rows('SELECT status, error_code FROM partner_requests')).toEqual([{ status: 503, error_code: 'service_unavailable' }]);

    deps.clock = () => { throw new Error('SECRET_DETAIL'); };
    const bug = await call('/me');
    expect(errorOf(bug)).toEqual([500, 'internal_error']);
    expect(bug.json.error).toEqual({ code: 'internal_error', message: PARTNER_ERRORS.internal_error.message });
    expectSealed(bug);
    expect(consoleError).toHaveBeenCalled();
  });

  it('fails closed when D1 is down', async () => {
    const { env, call } = await setup();
    env.DB.failWith('SECRET_DETAIL');
    const r = await call('/me');
    expect(errorOf(r)).toEqual([503, 'service_unavailable']);
    expectSealed(r);
  });

  it.each([
    ['the quota', 'partner_counters', '/me'], ['the ledger', 'partner_disclosures', ILLUM],
  ])('fails closed when only %s is unreachable', async (_what, table, path) => {
    const { env, call, post } = await setup({ results: [row('Open office', 300)] });
    env.DB.rows(`DROP TABLE ${table}`);
    const r = path === ILLUM ? await post(path, { query: 'office' }) : await call(path);
    expect(errorOf(r)).toEqual([503, 'service_unavailable']);
    expect(r.text).not.toMatch(/300|no such table|0034/);
  });

  it('is 503 before the migration is applied', async () => {
    const { env, call } = await setup();
    env.DB = makePartnerTestDb({ migrated: false });
    expect(errorOf(await call('/me'))).toEqual([503, 'service_unavailable']);
  });
});

describe('mounted in the Worker', () => {
  const fetchWorker = (env, path, init = {}) =>
    worker.fetch(new Request(`https://lens.ies.org${path}`, init), env, { waitUntil() {} });

  it('comes before CORS, the redirect, the SSO gate and the assets', async () => {
    const { env } = await setup();
    for (const [path, method, status] of [
      ['/api/partner', 'GET', 404], ['/api/partner/', 'GET', 404], ['/api/partner/v1/anything', 'GET', 404],
      ['/api/partner/v1/me', 'OPTIONS', 405], ['/api/partner/v1/me', 'GET', 401],
    ]) {
      const r = await fetchWorker(env, path, { method });
      expect([path, method, r.status]).toEqual([path, method, status]);
      expect([...r.headers.keys()].filter(k => k.startsWith('access-control-'))).toEqual([]);
      expect((await r.json()).request_id).toMatch(/^req_/);
    }
    const old = await worker.fetch(new Request('https://lensy.ies.org/api/partner/v1/me'), env, { waitUntil() {} });
    expect(old.status).toBe(404);
    env.PARTNER_API = 'off';
    expect((await fetchWorker(env, '/api/partner/v1/me')).status).toBe(404);
    expect(env.ASSETS.fetch).not.toHaveBeenCalled();
  });

  it('leaves every other route as it was', async () => {
    const { env } = await setup();
    const preflight = await fetchWorker(env, '/api/search', { method: 'OPTIONS' });
    expect([preflight.status, preflight.headers.get('access-control-allow-origin')]).toEqual([204, '*']);
    const redirect = await worker.fetch(new Request('https://lensy.ies.org/standards'), env, { waitUntil() {} });
    expect(redirect.status).toBe(301);
    await fetchWorker(env, '/api-partner');
    expect(env.ASSETS.fetch).toHaveBeenCalledTimes(1);
    const admin = await fetchWorker(env, '/api/admin/partners');
    // No session, no SSO secrets: turned away by the admin gate, not "not found".
    expect(admin.ok).toBe(false);
    expect(admin.status).not.toBe(404);
    expect(admin.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('runs the daily checks with the purge', async () => {
    const { env, partner } = await setup();
    env.DB.insert('partner_counters', { partner_id: partner.id, bucket: 'm:1', count: 1, expires_at: 5 });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    const pending = [];
    await worker.scheduled({}, env, { waitUntil: p => pending.push(p) });
    await Promise.all(pending);
    expect(env.DB.rows('SELECT * FROM partner_counters')).toEqual([]);
    expect(log).toHaveBeenCalledWith('partner checks:', expect.stringContaining('"suspended":[]'));
  });
});
