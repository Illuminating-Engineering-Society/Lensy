import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from './api';
import { makePartnerTestDb } from '../lib/partner-test-db';
import { createKey, createPartner } from '../lib/partner-store';

/**
 * The Partner API through the Worker's own front door (the default export of
 * api.ts), with the real search pipeline over real SQLite. Only the Cloudflare
 * bindings are stubbed — nothing of ours is.
 */

const ORIGIN = 'https://lens.ies.org';
const SEARCH = '/api/partner/v1/illuminance/search';
const nowSeconds = () => Math.floor(Date.now() / 1000);

const ROWS = [
  { code: 'RP1020_0001', App: 'Offices', App_s1: 'Open plan', Hor_Lux: 300, Hor_Fc: 30, score: 0.9 },
  { code: 'RP1020_0002', App: 'Offices', App_s1: 'Private', Hor_Lux: 500, Hor_Fc: 50, score: 0.8 },
  // Below the 0.55 floor: neither returned nor charged.
  { code: 'RP1020_0003', App: 'Warehouses', App_s1: 'Bulk', Hor_Lux: 50, Hor_Fc: 5, score: 0.3 },
];

async function setup(vars = {}, { scopes = ['illuminance'], extraMatches = [] } = {}) {
  const matches = ROWS.map(({ code, score }) => ({
    id: code, score, metadata: { chunk_type: 'application', application_code: code, standard_code: 'RP-10-20' },
  })).concat(extraMatches);
  const env = {
    PARTNER_API: 'on',
    ENVIRONMENT: 'production',
    LENSY_CANONICAL_HOST: 'lens.ies.org',
    DB: makePartnerTestDb({
      standards: [{ id: 'RP-10-20', full_designation: 'ANSI/IES RP-10-20', status: 'Active', collection: 'Applications' }],
      applications: ROWS.map(({ score: _score, ...columns }) => ({
        ...columns, Standard: 'RP-10-20', Table_Ref: 'Table A-1', Page_Number: 4,
        Area_or_Task: 'Area', Indoor_Outdoor: 'Indoor', Active: 1,
      })),
    }),
    AI: { run: vi.fn(async () => ({ data: [[0.1, 0.2]] })) },
    VECTORIZE: { query: vi.fn(async () => ({ matches: structuredClone(matches), count: matches.length })) },
    VECTORIZE_DEPRECATED: { query: vi.fn(async () => { throw new Error('the deprecated index was queried'); }) },
    SESSIONS: { get: vi.fn(async () => null), put: vi.fn(async () => {}) },
    PARTNER_RATE_LIMITER: { limit: vi.fn(async () => ({ success: true })) },
    PARTNER_AUTH_LIMITER: { limit: vi.fn(async () => ({ success: true })) },
    ASSETS: { fetch: vi.fn(async () => new Response('page')) },
    ...vars,
  };
  const partner = await createPartner(
    env, { name: 'Light Co', preset: 'standard', scopes }, 'staff', nowSeconds(),
  );
  const { token } = await createKey(env, partner.id, { label: 'prod' }, 'staff', nowSeconds());

  const fetchWorker = async (path, init = {}) => {
    const pending = [];
    const response = await worker.fetch(new Request(`${ORIGIN}${path}`, init), env, { waitUntil: p => pending.push(p) });
    await Promise.all(pending);
    return response;
  };
  const search = (body, path = SEARCH) => fetchWorker(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.9' },
    body: JSON.stringify(body),
  });
  return { env, partner, fetchWorker, search };
}

const corsHeaders = response => [...response.headers.keys()].filter(name => name.startsWith('access-control-'));

let log;
beforeEach(() => {
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

describe('Partner API through the Worker', () => {
  it('does not exist while the switch is off, even for a valid key', async () => {
    const { env, search, fetchWorker } = await setup({ PARTNER_API: 'off' });
    env.DB.queries.length = 0;
    for (const response of [await search({ query: 'office' }), await fetchWorker('/api/partner/v1/me')]) {
      expect(response.status).toBe(404);
      expect((await response.json()).error.code).toBe('not_found');
    }
    expect(env.DB.queries).toEqual([]);
    expect(env.VECTORIZE.query).not.toHaveBeenCalled();
    expect(env.ASSETS.fetch).not.toHaveBeenCalled();
  });

  it('answers a preflight with 405 and no CORS header', async () => {
    const { fetchWorker } = await setup();
    const response = await fetchWorker(SEARCH, {
      method: 'OPTIONS', headers: { Origin: 'https://example.com', 'Access-Control-Request-Method': 'POST' },
    });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
    expect(corsHeaders(response)).toEqual([]);
  });

  it('searches, charges the ledger once and writes the usage rollups', async () => {
    const { env, partner, search } = await setup();
    const response = await search({ query: 'open plan office', units: 'lux' });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(corsHeaders(response)).toEqual([]);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-ratelimit-remaining')).toBe('59');

    const { data, meta } = JSON.parse(text);
    expect(data.map(d => [d.rank, d.application.path, d.horizontal.lux])).toEqual([
      [1, ['Offices', 'Open plan'], 300], [2, ['Offices', 'Private'], 500],
    ]);
    expect(meta.budget).toEqual({ limited: false, remaining: { daily: 38, rolling_30d: 248, coverage: 398 } });
    expect(meta.terms.redistribution_prohibited).toBe(true);
    // Sequential row codes and scores would make enumeration easy.
    expect(text).not.toMatch(/RP1020_|"score"|"fc"/);
    expect(env.VECTORIZE.query).toHaveBeenCalled();
    expect(env.VECTORIZE_DEPRECATED.query).not.toHaveBeenCalled();

    const ledger = () => env.DB.rows(
      'SELECT partner_id, kind, record_id, standard_id, units, hits FROM partner_disclosures ORDER BY source_code');
    const entry = (record, hits) => ({
      partner_id: partner.id, kind: 'illuminance', record_id: record.record_id, standard_id: 'RP-10-20', units: 1, hits,
    });
    expect(ledger()).toEqual(data.map(d => entry(d, 1)));

    // The same question again: same ids, no new charge.
    const again = await (await search({ query: 'open plan office', units: 'lux' })).json();
    expect(again.data).toEqual(data);
    expect(again.meta.budget).toEqual(meta.budget);
    expect(ledger()).toEqual(data.map(d => entry(d, 2)));

    expect(env.DB.rows('SELECT endpoint, SUM(requests) AS requests, SUM(errors) AS errors, SUM(results) AS results, '
      + 'SUM(new_units) AS new_units, SUM(withheld) AS withheld FROM partner_usage_daily WHERE partner_id = ? GROUP BY endpoint', partner.id))
      .toEqual([{ endpoint: 'POST /illuminance/search', requests: 2, errors: 0, results: 4, new_units: 2, withheld: 0 }]);
    expect(env.DB.rows('SELECT standard_id, kind, SUM(returns) AS returns, SUM(new_units) AS new_units '
      + 'FROM partner_usage_standard_daily WHERE partner_id = ? GROUP BY standard_id, kind', partner.id))
      .toEqual([{ standard_id: 'RP-10-20', kind: 'illuminance', returns: 4, new_units: 2 }]);
    expect(env.DB.rows('SELECT status, results, new_units, ip FROM partner_requests ORDER BY rowid')).toEqual([
      { status: 200, results: 2, new_units: 2, ip: '203.0.113.9' }, { status: 200, results: 2, new_units: 0, ip: '203.0.113.9' },
    ]);
    expect(env.DB.rows("SELECT name FROM sqlite_master WHERE name = 'search_log'")).toHaveLength(1);
    expect(env.DB.rows('SELECT COUNT(*) AS n FROM search_log')).toEqual([{ n: 0 }]);
  });
});

describe('passages through the Worker', () => {
  const chunk = (id, page, text, score) => ({
    id: `RP-10-20-chunk-${id}`, score, metadata: {
      chunk_type: 'text', standard_id: 'RP-10-20', standard_code: 'RP-10-20', page_number: page, section: '3.2', excerpt_text: text,
    },
  });
  const PROSE = 'Glare is reduced when the luminance of the source is kept low relative to its surroundings.';

  it('serves prose with exactly the contract\'s members, and no table fragment', async () => {
    const { env, search } = await setup({}, {
      scopes: ['passages', 'illuminance'],
      extraMatches: [
        chunk(1, 9, 'Sorting A M P 300 lx @ 0.76 m 30 fc @ 2.5 ft Avg 3:1 Avg:Min L 75 lx @ 1.22 m', 0.95),
        chunk(2, 4, `On the page of a table. ${PROSE}`, 0.93), // the page of ROWS
        chunk(42, 12, PROSE, 0.87654),
      ],
    });
    env.DB.rows("UPDATE standards SET vitrium_web_url = 'https://view.protectedpdf.com/AbC123', title = 'Common Applications'");
    const response = await search({ query: 'glare' }, '/api/partner/v1/passages/search');
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const { data, meta } = JSON.parse(text);
    expect(data).toEqual([{
      passage_id: expect.stringMatching(/^rec_[A-Za-z0-9_-]+$/), rank: 1, text: PROSE, truncated: false, formula_omitted: false,
      section: '3.2',
      source: {
        standard_id: 'RP-10-20', designation: 'ANSI/IES RP-10-20', title: 'Common Applications', page: 12,
        url: 'https://lighting.ies.org/AbC123#page=12', citation: expect.stringContaining('RP-10-20'),
      },
    }]);
    expect(meta.budget.limited).toBe(false);
    expect(text).not.toMatch(/chunk|"score"|0\.87654|protectedpdf|RP1020_/);
    expect(env.DB.rows('SELECT kind, units FROM partner_disclosures')).toEqual([{ kind: 'passage', units: 1 }]);
    expect(env.VECTORIZE_DEPRECATED.query).not.toHaveBeenCalled();
  });
});

describe('the daily cron', () => {
  const runCron = async (env) => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
    const pending = [];
    await worker.scheduled({}, env, { waitUntil: p => pending.push(p) });
    await Promise.all(pending);
  };

  it('runs the partner checks: raises alerts and purges old request rows', async () => {
    const { env, partner } = await setup();
    const today = new Date().toISOString().slice(0, 10);
    env.DB.insert('partner_usage_daily', {
      partner_id: '-', day: today, endpoint: 'rejected:invalid_key', requests: 0, errors: 60, results: 0, new_units: 0, withheld: 0,
    });
    env.DB.insert('partner_requests', {
      id: 'req_old', ts: 1, day: '2020-01-01', partner_id: partner.id, key_id: 'k', endpoint: 'GET /me', method: 'GET', status: 200,
    });
    await runCron(env);
    expect(env.DB.rows('SELECT partner_id, kind FROM partner_alerts')).toEqual([{ partner_id: '-', kind: 'auth_failures' }]);
    expect(env.DB.rows('SELECT id FROM partner_requests')).toEqual([]);
    expect(log).toHaveBeenCalledWith('partner checks:', JSON.stringify({ alerts: 1, suspended: [] }));
  });

  it('does not throw before migration 0034 is applied', async () => {
    const { env } = await setup();
    env.DB = makePartnerTestDb({ migrated: false });
    await runCron(env);
    expect(log).toHaveBeenCalledWith('partner checks:', JSON.stringify({ alerts: 0, suspended: [] }));
  });
});
