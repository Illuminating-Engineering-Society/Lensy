/**
 * How much of the illuminance table one ordinary subscriber can take through
 * POST /api/search. Driven through the Worker's router with a real cookie and
 * the real migrations; only Workers AI and Vectorize are stubbed.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import worker from './api';
import { limitSubQueries, mergeSubQueryResults, MAX_SUB_QUERIES } from './search';
import { buildAuthCookieValue } from '../lib/sso';
import { makePartnerTestDb } from '../lib/partner-test-db';
import { runDailyUsageCheck } from '../lib/search-usage';

const ENC_KEY = 'test-session-encryption-key';
const SIG_KEY = 'test-cookie-signing-secret';
const ROW_COUNT = 1000;
const codeOf = i => `RP923_${String(i).padStart(4, '0')}`;
// Ten rows to an application: "Space 3 > Task 0" … "Task 9".
const APPLICATIONS = Array.from({ length: ROW_COUNT }, (_, i) => ({
  code: codeOf(i), Standard: 'RP-9-23', Standard_Full: 'ANSI/IES RP-9-23', Sub_Category: 'INTERIOR',
  App: `Space ${Math.floor(i / 10)}`, App_s1: `Task ${i % 10}`, Hor_Lux: 100, Active: 1,
}));
const spaceCodes = n => Array.from({ length: 10 }, (_, i) => codeOf(n * 10 + i));
const spaceQuery = n => `RP-9-23 Space ${n}`;

function makeEnv(vars = {}) {
  const DB = makePartnerTestDb({
    standards: [{ id: 'RP-9-23', status: 'Active', full_designation: 'ANSI/IES RP-9-23' }], applications: APPLICATIONS,
  });
  const calls = { embed: 0, limiter: [] };
  let next = 500;   // every vector query answers with rows nobody has been given yet
  const kv = new Map();
  return {
    DB, calls, kv,
    ENVIRONMENT: 'production', LUCIUS_API_SECRET: 'staff-bearer', SESSION_ENCRYPTION_KEY: ENC_KEY, COOKIE_SIGNING_SECRET: SIG_KEY,
    LENSY_LITE: 'on', LENSY_SESSION_CAP: 'off', LENSY_ACCESS_MODE: 'open',
    SESSIONS: {
      get: async (k, o) => { const v = kv.get(k) ?? null; return v && (o === 'json' || o?.type === 'json') ? JSON.parse(v) : v; },
      put: async (k, v) => { kv.set(k, v); }, delete: async k => { kv.delete(k); },
    },
    SEARCH_RATE_LIMITER: { limit: async ({ key }) => { calls.limiter.push(key); return { success: true }; } },
    AI: {
      run: async (_model, input) => {
        if (input?.text) { calls.embed++; return { data: [new Array(1024).fill(0.1)] }; }
        return { response: '' };
      },
    },
    VECTORIZE: {
      query: async () => ({
        matches: Array.from({ length: 5 }, () => codeOf(next++ % ROW_COUNT)).map(code => ({
          id: code, score: 0.8, metadata: { chunk_type: 'application', application_code: code, standard_code: 'RP-9-23' },
        })),
      }),
      getByIds: async () => [],
    },
    ...vars,
  };
}

async function cookie(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return `ies_auth=${await buildAuthCookieValue({
    sub: 'person-1', email: 'dana@firm.com', firstName: 'Dana', lastName: 'Ruiz', isMember: true,
    memberTier: 'Lighting Library Subscriber', roles: ['member'], iat: now, exp: now + 3600, sid: 's', ...overrides,
  }, ENC_KEY, SIG_KEY)}`;
}

async function search(env, body, who) {
  const pending = [];
  const res = await worker.fetch(new Request('https://lens.ies.org/api/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '192.0.2.1', Cookie: await cookie(who) },
    body: JSON.stringify({ limit: 200, ...body, filters: { content_types: ['tables'], ...body.filters } }),
  }), env, { waitUntil: p => pending.push(p) });
  const json = await res.json();
  await Promise.all(pending);
  return { status: res.status, ...json };
}
const codesIn = res => (res.results || []).filter(r => (r.resultType || 'application') === 'application').map(r => r.application.code);
const usage = env => env.DB.rows('SELECT searches, illuminance_rows, pinned_codes FROM search_usage_daily')[0];

beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

describe('a comma list', () => {
  const terms = Array.from({ length: 160 }, (_, i) => String.fromCharCode(97 + (i % 26)) + String.fromCharCode(97 + Math.floor(i / 26)));

  it('of 160 terms runs eight searches, and counts as eight', async () => {
    const env = makeEnv();
    const res = await search(env, { query: terms.join(',') });
    expect(res.status).toBe(200);
    expect(env.calls.embed).toBeLessThanOrEqual(MAX_SUB_QUERIES);
    expect(res.subQueries).toEqual(terms.slice(0, 8));
    expect(codesIn(res).length).toBeGreaterThan(0);
    expect(codesIn(res).length).toBeLessThanOrEqual(8 * 5);
    expect(usage(env).searches).toBe(8);
  });

  it('honours the limit across the merged list', async () => {
    const res = await search(makeEnv(), { query: 'office lobby, conference room, break room', limit: 5 });
    expect(res.isMultiQuery).toBe(true);
    expect(res.results).toHaveLength(5);
  });

  it('does not treat a limit that is not a number as no limit', async () => {
    const res = await search(makeEnv(), { query: 'office lobby, conference room, break room', limit: 'all' });
    expect(res.results).toHaveLength(1);
  });
});

describe('limitSubQueries / mergeSubQueryResults', () => {
  it('drops repeats whatever their case, keeping the first and the order', () => {
    expect(limitSubQueries(['Office', 'lobby', 'office', 'LOBBY', 'stairs'])).toEqual(['Office', 'lobby', 'stairs']);
  });

  const list = (...codes) => codes.map(code => ({ application: { code } }));
  const merged = (lists, limit) => mergeSubQueryResults(lists, limit).map(r => r.application.code);
  it('shares a small limit between the parts', () => {
    expect(merged([list('a1', 'a2', 'a3', 'a4', 'a5'), list('b1', 'b2'), list('c1')], 5)).toEqual(['a1', 'a2', 'b1', 'b2', 'c1']);
  });
  it('changes nothing when everything fits', () => {
    expect(merged([list('a1', 'a2'), list('a2', 'b1')], 200)).toEqual(['a1', 'a2', 'b1']);
  });
});

describe('rows picked by name', () => {
  it('a clicked suggestion still leads with its rows', async () => {
    const env = makeEnv();
    const res = await search(env, { query: spaceQuery(3), filters: { application_codes: spaceCodes(3) } });
    expect(codesIn(res).slice(0, 10).sort()).toEqual(spaceCodes(3));
    expect(usage(env)).toMatchObject({ searches: 1, pinned_codes: 10 });
    expect(usage(env).illuminance_rows).toBeGreaterThanOrEqual(10);
  });

  it('arbitrary codes are ignored and the search runs as typed', async () => {
    const env = makeEnv();
    const codes = Array.from({ length: 12 }, (_, i) => codeOf(i * 11));
    const res = await search(env, { query: 'office illuminance', filters: { application_codes: codes } });
    expect(res.status).toBe(200);
    expect(codesIn(res).length).toBeGreaterThan(0);
    expect(codesIn(res).filter(c => codes.includes(c))).toEqual([]);
  });

  it('walking the table one valid suggestion at a time stops at the allowance', async () => {
    const env = makeEnv({ LENSY_DAILY_PIN_CODES: '30' });
    const taken = new Set();
    for (let n = 0; n < 8; n++) {
      const res = await search(env, { query: spaceQuery(n), filters: { application_codes: spaceCodes(n) } });
      expect(res.status).toBe(200);
      for (const c of codesIn(res)) if (spaceCodes(n).includes(c)) taken.add(c);
    }
    expect(taken.size).toBe(30);
    expect(usage(env).pinned_codes).toBe(30);
  });

  it('a cached answer is charged like any other', async () => {
    const env = makeEnv({ LENSY_DAILY_PIN_CODES: '10' });
    const ask = n => ({ query: spaceQuery(n), filters: { application_codes: spaceCodes(n) } });
    await search(env, ask(1), { sub: 'person-2', email: 'other@firm.com' });
    const own = await search(env, ask(2));
    expect(codesIn(own)).toEqual(expect.arrayContaining(spaceCodes(2)));
    const again = await search(env, ask(2));
    expect(again.cached).toBe(true);
    expect(codesIn(again)).toEqual(codesIn(own));
    // Space 1 is in the cache, pinned, for the other account; this one is out of allowance.
    const refused = await search(env, ask(1));
    expect(refused.status).toBe(200);
    expect(codesIn(refused).filter(c => spaceCodes(1).includes(c))).toEqual([]);
    const mine = env.DB.rows("SELECT illuminance_rows AS n FROM search_usage_daily WHERE email = 'dana@firm.com'")[0].n;
    expect(mine).toBeGreaterThanOrEqual(codesIn(own).length * 2);
  });

  it('before migration 0035 the search still answers, without the pins', async () => {
    const env = makeEnv();
    env.DB.rows('DROP TABLE search_pin_daily');
    const res = await search(env, { query: spaceQuery(3), filters: { application_codes: spaceCodes(3) } });
    expect(res.status).toBe(200);
    expect(codesIn(res).filter(c => spaceCodes(3).includes(c))).toEqual([]);
  });
});

describe('ways around the one-suggestion rule', () => {
  const pinnedIn = (res, codes) => codesIn(res).filter(c => codes.includes(c));

  it('mixed case names no row; padding and repeats are one row, charged once', async () => {
    const env = makeEnv();
    const lower = spaceCodes(3).map(c => c.toLowerCase());
    expect(pinnedIn(await search(env, { query: spaceQuery(3), filters: { application_codes: lower } }), spaceCodes(3))).toEqual([]);
    const [a] = spaceCodes(4);
    const res = await search(env, { query: spaceQuery(4), filters: { application_codes: [a, ` ${a} `, a, `${a}\n`] } });
    expect(pinnedIn(res, spaceCodes(4))).toEqual([a]);
    expect(usage(env).pinned_codes).toBe(1);
  });

  it('one stray row voids the list, wherever it stands; codes in any other shape are not codes', async () => {
    const env = makeEnv();
    const lists = [
      [...spaceCodes(5).slice(0, 5), codeOf(99)], [codeOf(99), ...spaceCodes(5).slice(0, 5)],
      { 0: codeOf(50), length: 1 }, codeOf(50), [[codeOf(50)]], [{ toString: 'x' }],
    ];
    for (const application_codes of lists) {
      const res = await search(env, { query: spaceQuery(5), filters: { application_codes } });
      expect(res.status).toBe(200);
      expect(pinnedIn(res, [...spaceCodes(5), codeOf(99)]), JSON.stringify(application_codes)).toEqual([]);
    }
    const proto = JSON.parse(`{"application_codes":["${codeOf(99)}"],"__proto__":{"application_codes":["${codeOf(99)}"]}}`);
    expect(pinnedIn(await search(env, { query: 'office', filters: proto }), [codeOf(99)])).toEqual([]);
    expect(usage(env).pinned_codes).toBe(0);
  });

  it('parallel clicks cannot pass the allowance together', async () => {
    const env = makeEnv({ LENSY_DAILY_PIN_CODES: '30' });
    const all = await Promise.all(Array.from({ length: 20 }, (_, n) =>
      search(env, { query: spaceQuery(n), filters: { application_codes: spaceCodes(n) } })));
    const taken = all.reduce((sum, res, n) => sum + pinnedIn(res, spaceCodes(n)).length, 0);
    expect(taken).toBe(30);
    expect(env.DB.rows('SELECT COUNT(*) AS n FROM search_pin_daily')[0].n).toBe(30);
  });

  it('a ledger that errors grants nothing, and the search still answers', async () => {
    const env = makeEnv();
    const batch = env.DB.batch.bind(env.DB);
    env.DB.batch = async stmts => {
      if (stmts.some(s => /search_pin_daily/.test(s.sql))) throw new Error('D1_ERROR: overloaded');
      return batch(stmts);
    };
    const res = await search(env, { query: spaceQuery(3), filters: { application_codes: spaceCodes(3) } });
    expect(res.status).toBe(200);
    expect(pinnedIn(res, spaceCodes(3))).toEqual([]);
  });
});

// What stays possible, by the client's decision (no daily cap for subscribers):
// ordinary searches collect rows. This is the number, and the proof it is seen.
describe('ordinary searching', () => {
  it('still hands over about 50 rows a search, every one counted, and staff are told', async () => {
    const env = makeEnv();
    let next = 0;
    env.VECTORIZE.query = async (_vector, { filter }) => ({
      matches: filter ? [] : Array.from({ length: 50 }, () => codeOf(next++ % ROW_COUNT)).map(code => ({
        id: code, score: 0.8, metadata: { chunk_type: 'application', application_code: code, standard_code: 'RP-9-23' },
      })),
    });
    const taken = new Set();
    for (let n = 0; n < 32; n++) {
      const res = await search(env, { query: `space ${n}` });
      expect(codesIn(res)).toHaveLength(50);
      codesIn(res).forEach(c => taken.add(c));
    }
    expect(taken.size).toBe(ROW_COUNT);   // the whole table, in 20 searches at best
    expect(usage(env)).toMatchObject({ searches: 32, illuminance_rows: 1600, pinned_codes: 0 });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runDailyUsageCheck(env, new Date(Date.now() + 86_400_000))).toMatchObject({ flagged: 1, emailed: false });
  });
});

describe('the rate limiter', () => {
  it('is asked for the address first, then for the account', async () => {
    const env = makeEnv();
    await search(env, { query: 'office' });
    expect(env.calls.limiter).toEqual(['192.0.2.1', 'acct:person-1']);
  });

  it('refuses an account over its rate from any address, and lets it search when it fails', async () => {
    const over = makeEnv({ SEARCH_RATE_LIMITER: { limit: async ({ key }) => ({ success: !key.startsWith('acct:') }) } });
    expect((await search(over, { query: 'office' })).status).toBe(429);
    expect(over.calls.embed).toBe(0);
    const broken = makeEnv({ SEARCH_RATE_LIMITER: { limit: async () => { throw new Error('limiter down'); } } });
    expect((await search(broken, { query: 'office' })).status).toBe(200);
  });
});
