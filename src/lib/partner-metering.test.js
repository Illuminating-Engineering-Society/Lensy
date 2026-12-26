import { describe, it, expect, vi, afterEach } from 'vitest';
import { makePartnerTestDb } from './partner-test-db';
import { MigrationRequiredError, addDays, utcDay } from './partner-types';
import { createPartner, resetCoverage, updatePartner } from './partner-store';
import {
  consumeRequest, getBudgetStatus, getDayBudgets, logRequest, purgeOldRequests, readCounters, readUsage,
  recordRejected, reserveDisclosures,
} from './partner-metering';

const NOW = 1_800_000_000; // 2027-01-15T08:00:00Z, exactly on a minute
const TODAY = '2027-01-15';
const DAY = 86400;
const STAFF = 'staff@example.org';

const activeRows = (standard, n, active = 1) =>
  Array.from({ length: n }, (_, i) => ({ code: `${standard}_${active}_${i}`, Standard: standard, Active: active }));

/** Every budget unlimited unless the test names it, so one cap is tested at a time. */
const OPEN = {
  illumDailyNew: null, illum30dNew: null, illumCoverageCap: null, illumPerStandardPct: null,
  passageDailyNew: null, passage30dNew: null, passageCoverageCap: null, passagePerStandard: null,
};

async function setup(limits = {}, { applications = [], now = NOW } = {}) {
  const env = { DB: makePartnerTestDb({ applications }) };
  const partner = await createPartner(env, { name: 'Light Co', ...OPEN, ...limits }, STAFF, now);
  env.DB.queries.length = 0;
  return { env, partner };
}

const candidate = (key, extra = {}) => ({
  kind: 'illuminance', recordKey: `key-${key}`, recordId: `rec_${extra.kind ?? 'illuminance'}_${key}`,
  standardId: 'RP-10-20', units: 1, sourceCode: `code-${key}`, ...extra,
});
const passage = (key, extra = {}) => candidate(key, { kind: 'passage', sourceCode: null, ...extra });
const many = (from, count, extra) => Array.from({ length: count }, (_, i) => candidate(from + i, extra));

const ledgerUnits = (env, where = '1 = 1') =>
  env.DB.rows(`SELECT COALESCE(SUM(units), 0) AS n FROM partner_disclosures WHERE ${where}`)[0].n;
const counterRows = env => Object.fromEntries(
  env.DB.rows('SELECT bucket, count FROM partner_counters').map(r => [r.bucket, r.count]));

afterEach(() => { vi.restoreAllMocks(); });

describe('consumeRequest', () => {
  const limits = { ratePerMinute: 2, dailyRequests: 3, monthlyRequests: 4 };

  it('counts minute, day and month in one statement and reports what is left', async () => {
    const { env, partner } = await setup(limits);
    expect(await consumeRequest(env, partner, NOW + 5)).toEqual({
      allowed: true,
      counters: {
        minute: { used: 1, limit: 2, remaining: 1, resetAt: NOW + 60 },
        day: { used: 1, limit: 3, remaining: 2, resetAt: Date.UTC(2027, 0, 16) / 1000 },
        month: { used: 1, limit: 4, remaining: 3, resetAt: Date.UTC(2027, 1, 1) / 1000 },
      },
    });
    expect(env.DB.queries).toHaveLength(1);
  });

  it('does not burn the day or the month on a rate-limited call', async () => {
    const { env, partner } = await setup(limits);
    await consumeRequest(env, partner, NOW);
    await consumeRequest(env, partner, NOW);
    for (let i = 0; i < 5; i++) {
      expect(await consumeRequest(env, partner, NOW + 20)).toMatchObject({
        allowed: false, code: 'rate_limited', retryAfter: 40, counters: { minute: { remaining: 0 }, day: { used: 2 } },
      });
    }
    expect(counterRows(env)).toEqual({ [`m:${NOW / 60}`]: 2, 'd:2027-01-15': 2, 'M:2027-01': 2 });
  });

  it('names the longest window that is exhausted, and recovers when it resets', async () => {
    const { env, partner } = await setup(limits);
    for (let i = 0; i < 3; i++) expect((await consumeRequest(env, partner, NOW + i * 60)).allowed).toBe(true);
    expect(await consumeRequest(env, partner, NOW + 180)).toMatchObject({
      allowed: false, code: 'daily_quota_exceeded', retryAfter: 16 * 3600 - 180,
    });
    expect((await consumeRequest(env, partner, NOW + DAY)).allowed).toBe(true);
    expect(await consumeRequest(env, partner, NOW + DAY)).toMatchObject({ allowed: false, code: 'monthly_quota_exceeded' });
    // Both month and day spent: the month is the answer that is not misleading.
    env.DB.rows("UPDATE partner_counters SET count = 99 WHERE bucket LIKE 'd:%'");
    expect(await consumeRequest(env, partner, NOW + DAY)).toMatchObject({ code: 'monthly_quota_exceeded' });
    expect((await consumeRequest(env, partner, Date.UTC(2027, 1, 1) / 1000)).allowed).toBe(true);
  });

  it('rolls the month over at the end of the year', async () => {
    const { env, partner } = await setup(limits);
    const { month } = await readCounters(env, partner, Date.UTC(2027, 11, 31, 23, 59) / 1000);
    expect(month.resetAt).toBe(Date.UTC(2028, 0, 1) / 1000);
  });

  it.each([
    ['ratePerMinute', 0, 'rate_limited'], ['dailyRequests', 0, 'daily_quota_exceeded'],
    ['monthlyRequests', -1, 'monthly_quota_exceeded'], ['monthlyRequests', NaN, 'monthly_quota_exceeded'],
  ])('refuses the very first request when %s is %s', async (field, value, code) => {
    const { env, partner } = await setup(limits);
    expect(await consumeRequest(env, { ...partner, [field]: value }, NOW)).toMatchObject({ allowed: false, code });
    expect(counterRows(env)).toEqual({});
  });

  it('never lets a parallel burst past the cap', async () => {
    const { env, partner } = await setup({ ratePerMinute: 7, dailyRequests: 100, monthlyRequests: 100 });
    const results = await Promise.all(Array.from({ length: 40 }, () => consumeRequest(env, partner, NOW)));
    expect(results.filter(r => r.allowed)).toHaveLength(7);
    expect(counterRows(env)['M:2027-01']).toBe(7);
  });

  it('keeps partners apart', async () => {
    const { env, partner } = await setup({ ...limits, ratePerMinute: 1 });
    const other = await createPartner(env, { name: 'Other', ...limits }, STAFF, NOW);
    await consumeRequest(env, partner, NOW);
    expect((await consumeRequest(env, partner, NOW)).allowed).toBe(false);
    expect((await consumeRequest(env, other, NOW)).allowed).toBe(true);
  });

  it('throws rather than allow when D1 fails or 0034 is missing', async () => {
    const { env, partner } = await setup(limits);
    env.DB.failWith('network');
    await expect(consumeRequest(env, partner, NOW)).rejects.toThrow('network');
    const old = { DB: makePartnerTestDb({ migrated: false }) };
    await expect(consumeRequest(old, partner, NOW)).rejects.toThrow(MigrationRequiredError);
    await expect(reserveDisclosures(old, partner, [candidate(1)], NOW)).rejects.toThrow(MigrationRequiredError);
  });
});

describe('readCounters', () => {
  it('reports without counting', async () => {
    const { env, partner } = await setup();
    await consumeRequest(env, partner, NOW);
    await readCounters(env, partner, NOW);
    expect((await readCounters(env, partner, NOW)).day.used).toBe(1);
  });
});

describe('reserveDisclosures', () => {
  it('charges new records and stores what staff need to trace them', async () => {
    const { env, partner } = await setup();
    const result = await reserveDisclosures(env, partner, [candidate(1), candidate(2, { units: 2 })], NOW);
    expect(result).toMatchObject({ newUnits: 3, reason: null });
    expect(result.allowed).toEqual(new Set(['key-1', 'key-2']));
    expect(result.newKeys).toEqual(result.allowed);
    expect(result.withheld.size).toBe(0);
    expect(env.DB.rows('SELECT * FROM partner_disclosures ORDER BY record_key')[1]).toEqual({
      partner_id: partner.id, kind: 'illuminance', record_key: 'key-2', record_id: 'rec_illuminance_2',
      standard_id: 'RP-10-20', units: 2, source_code: 'code-2', first_seen_day: TODAY, last_seen_day: TODAY, hits: 1,
    });
  });

  it('spends the budget in one batch', async () => {
    const { env, partner } = await setup({ illumPerStandardPct: 50 });
    const batch = vi.spyOn(env.DB, 'batch');
    await reserveDisclosures(env, partner, many(1, 5), NOW);
    expect(batch).toHaveBeenCalledTimes(1);
  });

  it('lets the best ranks win what is left', async () => {
    const { env, partner } = await setup({ illumDailyNew: 2 });
    const result = await reserveDisclosures(env, partner, [candidate(9), candidate(4), candidate(1)], NOW);
    expect(result.allowed).toEqual(new Set(['key-9', 'key-4']));
    expect(result.withheld).toEqual(new Set(['key-1']));
    expect(result.reason).toBe('daily');
  });

  it('withholds a pair that does not fit, and still uses the last unit for a single', async () => {
    const { env, partner } = await setup({ illumDailyNew: 3 });
    const result = await reserveDisclosures(env, partner, [
      candidate(1, { units: 2 }), candidate(2, { units: 2 }), candidate(3),
    ], NOW);
    expect(result.allowed).toEqual(new Set(['key-1', 'key-3']));
    expect(result.newUnits).toBe(3);
    expect(ledgerUnits(env)).toBe(3);
  });

  it('returns known records for ever, free, even with every budget spent', async () => {
    const { env, partner } = await setup({ illumDailyNew: 1, illum30dNew: 1, illumCoverageCap: 1 });
    await reserveDisclosures(env, partner, [candidate(1)], NOW);
    for (const later of [0, 1, 45, 400]) {
      const result = await reserveDisclosures(env, partner, [candidate(1)], NOW + later * DAY);
      expect(result).toMatchObject({ newUnits: 0, reason: null });
      expect(result.allowed.has('key-1')).toBe(true);
      expect(result.newKeys.size).toBe(0);
    }
    expect(env.DB.rows('SELECT hits, first_seen_day, last_seen_day, units FROM partner_disclosures')).toEqual([
      { hits: 5, first_seen_day: TODAY, last_seen_day: addDays(TODAY, 400), units: 1 },
    ]);
  });

  it('charges a duplicate once', async () => {
    const { env, partner } = await setup();
    const result = await reserveDisclosures(env, partner, [candidate(1), candidate(1)], NOW);
    expect(result.newUnits).toBe(1);
    expect(result.newKeys.size).toBe(1);
  });

  it('starts the daily budget over at UTC midnight', async () => {
    const { env, partner } = await setup({ illumDailyNew: 1 });
    const midnight = Date.UTC(2027, 0, 16) / 1000;
    await reserveDisclosures(env, partner, [candidate(1)], NOW);
    expect((await reserveDisclosures(env, partner, [candidate(2)], midnight - 1)).reason).toBe('daily');
    expect((await reserveDisclosures(env, partner, [candidate(2)], midnight)).newUnits).toBe(1);
  });

  it('counts 30 days including today, then lets them go', async () => {
    const { env, partner } = await setup({ illum30dNew: 1 });
    await reserveDisclosures(env, partner, [candidate(1)], NOW);
    expect((await reserveDisclosures(env, partner, [candidate(2)], NOW + 29 * DAY)).reason).toBe('rolling_30d');
    expect((await reserveDisclosures(env, partner, [candidate(2)], NOW + 30 * DAY)).newUnits).toBe(1);
  });

  it('never releases coverage by itself, only by a staff reset', async () => {
    const { env, partner } = await setup({ illumCoverageCap: 2 });
    await reserveDisclosures(env, partner, many(1, 2), NOW);
    const later = NOW + 500 * DAY;
    expect((await reserveDisclosures(env, partner, [candidate(3)], later)).reason).toBe('coverage');

    const fresh = await resetCoverage(env, partner.id, 'renewed', STAFF, later);
    const result = await reserveDisclosures(env, fresh, [candidate(1), ...many(3, 3)], later);
    expect(result.allowed).toEqual(new Set(['key-1', 'key-3', 'key-4']));
    expect(result.after.illuminance.coverage).toEqual({ used: 2, cap: 2, remaining: 0 });
  });

  it('caps one standard at a share of its Active rows, not at a share of all rows', async () => {
    const applications = [...activeRows('RP-10-20', 40), ...activeRows('RP-10-20', 60, 0), ...activeRows('RP-8-25', 200)];
    const { env, partner } = await setup({ illumPerStandardPct: 35 }, { applications });
    const result = await reserveDisclosures(env, partner, many(1, 15), NOW); // 35 % of 40 = 14
    expect(result).toMatchObject({ newUnits: 14, reason: 'per_standard' });
    expect(result.withheld).toEqual(new Set(['key-15']));
    expect(result.after.illuminance.perStandard).toEqual([{ standardId: 'RP-10-20', used: 14, cap: 14, remaining: 0 }]);
    // Another standard is unaffected.
    expect((await reserveDisclosures(env, partner, [candidate('x', { standardId: 'RP-8-25' })], NOW)).newUnits).toBe(1);
  });

  it.each([['a small standard', activeRows('RP-10-20', 12)], ['a standard without rows', []]])(
    'gives %s the floor of 10 units', async (_name, applications) => {
      const { env, partner } = await setup({ illumPerStandardPct: 20 }, { applications });
      expect((await reserveDisclosures(env, partner, many(1, 12), NOW)).newUnits).toBe(10);
    });

  it('takes percentages without floating-point loss', async () => {
    const { env, partner } = await setup({ illumPerStandardPct: 29 }, { applications: activeRows('RP-10-20', 100) });
    expect((await reserveDisclosures(env, partner, many(1, 30), NOW)).newUnits).toBe(29);
  });

  it('resets the per-standard cap together with coverage', async () => {
    const { env, partner } = await setup({ passagePerStandard: 1 });
    await reserveDisclosures(env, partner, [passage(1)], NOW);
    expect((await reserveDisclosures(env, partner, [passage(2)], NOW + DAY)).reason).toBe('per_standard');
    const fresh = await resetCoverage(env, partner.id, 'renewed', STAFF, NOW + DAY);
    expect((await reserveDisclosures(env, fresh, [passage(2)], NOW + DAY)).newUnits).toBe(1);
  });

  it('keeps the two kinds and other partners out of the sums', async () => {
    const { env, partner } = await setup({ illumDailyNew: 1, passageDailyNew: 1 });
    const other = await createPartner(env, { name: 'Other', ...OPEN, illumDailyNew: 1 }, STAFF, NOW);
    expect((await reserveDisclosures(env, partner, [candidate(1)], NOW)).newUnits).toBe(1);
    expect((await reserveDisclosures(env, partner, [passage(1)], NOW)).newUnits).toBe(1);
    expect((await reserveDisclosures(env, other, [candidate(1)], NOW)).newUnits).toBe(1);
    expect((await reserveDisclosures(env, partner, [passage(2)], NOW)).reason).toBe('daily');
  });

  it('treats a cap of 0 as nothing new and null as unlimited', async () => {
    const { env, partner } = await setup({ passageDailyNew: 0 });
    expect((await reserveDisclosures(env, partner, [passage(1)], NOW)).reason).toBe('daily');
    expect((await reserveDisclosures(env, partner, many(1, 30), NOW)).newUnits).toBe(30);
  });

  it('gives the longest-lasting reason when several budgets are spent', async () => {
    const { env, partner } = await setup({ passageDailyNew: 1, passage30dNew: 1, passagePerStandard: 1, passageCoverageCap: 1 });
    await reserveDisclosures(env, partner, [passage(1)], NOW);
    const reasonWith = async (patch) => {
      const changed = await updatePartner(env, partner.id, patch, STAFF, NOW);
      return (await reserveDisclosures(env, changed, [passage(2)], NOW)).reason;
    };
    expect(await reasonWith({})).toBe('coverage');
    expect(await reasonWith({ passageCoverageCap: null })).toBe('per_standard');
    expect(await reasonWith({ passagePerStandard: null })).toBe('rolling_30d');
    expect(await reasonWith({ passage30dNew: null })).toBe('daily');
  });

  it('never exceeds a cap under parallel requests', async () => {
    const { env, partner } = await setup(
      { illumDailyNew: 23, illumPerStandardPct: 50 }, { applications: activeRows('RP-10-20', 30) },
    );
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => reserveDisclosures(env, partner, [
      candidate(`a${i}`), candidate(`b${i}`, { units: 2, standardId: 'RP-8-25' }), candidate(`c${i}`, { standardId: 'LS-1' }),
    ], NOW)));
    expect(ledgerUnits(env)).toBe(23);
    expect(ledgerUnits(env, "standard_id = 'RP-8-25'")).toBeLessThanOrEqual(10);
    expect(results.reduce((n, r) => n + r.newUnits, 0)).toBe(23);
  });

  it('charges a record once when parallel requests all want it', async () => {
    const { env, partner } = await setup({ illumDailyNew: 1 });
    const results = await Promise.all(Array.from({ length: 20 }, () => reserveDisclosures(env, partner, [candidate(1)], NOW)));
    expect(results.every(r => r.allowed.has('key-1'))).toBe(true);
    expect(results.reduce((n, r) => n + r.newUnits, 0)).toBe(1);
  });

  it('reports the status before, and an after that matches a fresh read', async () => {
    const { env, partner } = await setup(
      { illumDailyNew: 4, illumPerStandardPct: 50 }, { applications: activeRows('RP-8-25', 60) },
    );
    await reserveDisclosures(env, partner, [candidate(1)], NOW - DAY);
    const result = await reserveDisclosures(env, partner, [
      candidate(1), candidate(2), candidate(3, { units: 2, standardId: 'RP-8-25' }), candidate(4, { units: 2 }),
    ], NOW);
    expect(result.before.illuminance).toMatchObject({ daily: { used: 0 }, rolling30d: { used: 1 } });
    expect(result.before.illuminance.perStandard).toEqual([]); // before coverageSince
    expect(result.after.illuminance.daily).toEqual({ used: 3, cap: 4, remaining: 1 });
    expect(result.after.illuminance.perStandard[0]).toEqual({ standardId: 'RP-8-25', used: 2, cap: 30, remaining: 28 });
    expect(result.after).toEqual(await getBudgetStatus(env, partner, NOW));
  });

  it('writes nothing for an empty list but still knows the remaining budget', async () => {
    const { env, partner } = await setup({ illumDailyNew: 5 });
    await reserveDisclosures(env, partner, [candidate(1)], NOW);
    const result = await reserveDisclosures(env, partner, [], NOW);
    expect(result).toMatchObject({ newUnits: 0, reason: null, after: { illuminance: { daily: { used: 1, remaining: 4 } } } });
    expect(result.allowed.size + result.withheld.size).toBe(0);
  });

  it.each([0, -1, 1.5, NaN])('refuses a record of %s units', async (units) => {
    const { env, partner } = await setup();
    await expect(reserveDisclosures(env, partner, [candidate(1, { units })], NOW)).rejects.toThrow('units');
  });

  it('does not read a damaged cap as unlimited', async () => {
    const { env, partner } = await setup();
    await expect(reserveDisclosures(env, { ...partner, illumDailyNew: NaN }, [candidate(1)], NOW)).rejects.toThrow('budget');
    expect(ledgerUnits(env)).toBe(0);
  });

  it('charges nothing at all when one statement of the batch fails', async () => {
    const { env, partner } = await setup();
    const clash = { ...candidate(2), recordId: candidate(1).recordId }; // UNIQUE(partner_id, record_id)
    await expect(reserveDisclosures(env, partner, [candidate(1), clash], NOW)).rejects.toThrow();
    expect(ledgerUnits(env)).toBe(0);
  });
});

describe('getBudgetStatus', () => {
  it('reports every window of both kinds in one round trip', async () => {
    const { env, partner } = await setup({ illumDailyNew: 5, passageCoverageCap: 3 });
    await reserveDisclosures(env, partner, [candidate(1)], NOW);
    await reserveDisclosures(env, partner, [passage(1), passage(2, { standardId: 'LS-1' }), passage(3)], NOW);
    const batch = vi.spyOn(env.DB, 'batch');
    const status = await getBudgetStatus(env, partner, NOW);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(status).toEqual({
      day: TODAY,
      illuminance: {
        daily: { used: 1, cap: 5, remaining: 4 }, rolling30d: { used: 1, cap: null, remaining: null },
        coverage: { used: 1, cap: null, remaining: null },
        perStandard: [{ standardId: 'RP-10-20', used: 1, cap: null, remaining: null }], returnedToday: 0,
      },
      passage: {
        daily: { used: 3, cap: null, remaining: null }, rolling30d: { used: 3, cap: null, remaining: null },
        coverage: { used: 3, cap: 3, remaining: 0 },
        perStandard: [
          { standardId: 'RP-10-20', used: 2, cap: null, remaining: null },
          { standardId: 'LS-1', used: 1, cap: null, remaining: null },
        ],
        returnedToday: 0,
      },
    });
  });

  it('never shows a negative remainder after staff lower a cap', async () => {
    const { env, partner } = await setup();
    await reserveDisclosures(env, partner, many(1, 5), NOW);
    const status = await getBudgetStatus(env, { ...partner, illumDailyNew: 2 }, NOW);
    expect(status.illuminance.daily).toEqual({ used: 5, cap: 2, remaining: 0 });
  });
});

const entry = (partnerId, extra = {}) => ({
  id: 'req_1', ts: NOW, partnerId, keyId: 'abcdefghij', endpoint: 'POST /illuminance/search', method: 'POST',
  status: 200, errorCode: null, query: 'office', filters: { standard_id: 'RP-10-20' }, results: 3, newRecords: 2, newUnits: 2,
  withheld: 1, ip: '203.0.113.9', country: 'US', userAgent: 'ua', endUserHash: null, ms: 12.6,
  perStandard: [{ standardId: 'RP-10-20', kind: 'illuminance', returns: 3, newRecords: 2, newUnits: 2 }], ...extra,
});

describe('logRequest', () => {
  it('writes the request and both rollups in one batch, and adds up', async () => {
    const { env, partner } = await setup();
    const batch = vi.spyOn(env.DB, 'batch');
    await logRequest(env, entry(partner.id));
    expect(batch).toHaveBeenCalledTimes(1);
    await logRequest(env, entry(partner.id, { id: 'req_2', status: 422, errorCode: 'query_refused', results: 0, newRecords: 0, newUnits: 0, withheld: 0, perStandard: [] }));
    await logRequest(env, entry(partner.id, { id: 'req_3' }));
    expect(env.DB.rows('SELECT * FROM partner_usage_daily')).toEqual([{
      partner_id: partner.id, day: TODAY, endpoint: 'POST /illuminance/search',
      requests: 3, errors: 1, results: 6, new_records: 4, new_units: 4, withheld: 2,
    }]);
    expect(env.DB.rows('SELECT returns, new_units FROM partner_usage_standard_daily')).toEqual([{ returns: 6, new_units: 4 }]);
    expect(env.DB.rows("SELECT * FROM partner_requests WHERE id = 'req_1'")[0]).toMatchObject({
      ts: NOW, day: TODAY, key_id: 'abcdefghij', status: 200, filters: '{"standard_id":"RP-10-20"}', ms: 13,
    });
    expect((await getBudgetStatus(env, partner, NOW)).illuminance.returnedToday).toBe(6);
  });

  it('clips free text without cutting a character in half', async () => {
    const { env, partner } = await setup();
    await logRequest(env, entry(partner.id, { query: '💡'.repeat(300), userAgent: 'u'.repeat(500), filters: { q: 'x'.repeat(5000) } }));
    const [row] = env.DB.rows('SELECT query, user_agent, filters FROM partner_requests');
    expect(row).toEqual({ query: '💡'.repeat(200), user_agent: 'u'.repeat(120), filters: '{"truncated":true}' });
  });

  it('never throws', async () => {
    const { env, partner } = await setup();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    env.DB.failWith('down');
    await logRequest(env, entry(partner.id));
    await recordRejected(env, '-', 'GET /me', 'invalid_key', NOW);
    await logRequest({}, entry(partner.id));
    expect(error).toHaveBeenCalledTimes(3);
  });
});

describe('recordRejected and readUsage', () => {
  it('rolls refusals up by code, without a billable request or a request row', async () => {
    const { env } = await setup();
    await recordRejected(env, '-', 'GET /me', 'invalid_key', NOW);
    await recordRejected(env, '-', 'GET /standards', 'invalid_key', NOW);
    expect(env.DB.rows('SELECT * FROM partner_usage_daily')).toEqual([{
      partner_id: '-', day: TODAY, endpoint: 'rejected:invalid_key', requests: 0, errors: 2, results: 0, new_records: 0, new_units: 0, withheld: 0,
    }]);
    expect(env.DB.rows('SELECT id FROM partner_requests')).toEqual([]);
  });

  it('sums by day and by endpoint over the asked days only', async () => {
    const { env, partner } = await setup();
    await logRequest(env, entry(partner.id, { id: 'a' }));
    await logRequest(env, entry(partner.id, { id: 'b', endpoint: 'GET /me', results: 0, newRecords: 0, newUnits: 0, withheld: 0, perStandard: [] }));
    await logRequest(env, entry(partner.id, { id: 'c', ts: NOW - DAY }));
    await logRequest(env, entry(partner.id, { id: 'd', ts: NOW - 2 * DAY }));
    await logRequest(env, entry('ptn_other', { id: 'e' }));
    await recordRejected(env, partner.id, 'GET /me', 'rate_limited', NOW);

    expect(await readUsage(env, partner.id, 2, NOW)).toEqual({
      days: [
        { day: TODAY, requests: 2, errors: 1, results: 3, new_records: 2, withheld: 1 },
        { day: '2027-01-14', requests: 1, errors: 0, results: 3, new_records: 2, withheld: 1 },
      ],
      by_endpoint: [
        { endpoint: 'POST /illuminance/search', requests: 2, errors: 0, results: 6, new_records: 4, withheld: 2 },
        { endpoint: 'GET /me', requests: 1, errors: 0, results: 0, new_records: 0, withheld: 0 },
        { endpoint: 'rejected:rate_limited', requests: 0, errors: 1, results: 0, new_records: 0, withheld: 0 },
      ],
    });
    expect((await readUsage(env, partner.id, 1, NOW)).days).toHaveLength(1);
    expect(await readUsage(env, 'ptn_none', 30, NOW)).toEqual({ days: [], by_endpoint: [] });
  });
});

describe('counting records apart from units', () => {
  it('reports a limit pair as one new record of two units', async () => {
    const { env, partner } = await setup();
    await logRequest(env, entry(partner.id, {
      results: 1, newRecords: 1, newUnits: 2, withheld: 0,
      perStandard: [{ standardId: 'RP-10-20', kind: 'illuminance', returns: 1, newRecords: 1, newUnits: 2 }],
    }));
    const usage = await readUsage(env, partner.id, 1, NOW);
    expect(usage.days[0].new_records).toBe(1);
    expect(usage.by_endpoint[0].new_records).toBe(1);
    expect(env.DB.rows('SELECT new_records, new_units FROM partner_usage_standard_daily')).toEqual([{ new_records: 1, new_units: 2 }]);
  });

  it('lets one write stand for several refusals', async () => {
    const { env } = await setup();
    await recordRejected(env, '-', 'GET /me', 'invalid_key', NOW, 20);
    await recordRejected(env, '-', 'GET /me', 'invalid_key', NOW);
    expect(env.DB.rows('SELECT errors FROM partner_usage_daily')).toEqual([{ errors: 21 }]);
  });
});

describe('budgets that turn a record away', () => {
  it('names every one, also when it still has a unit left', async () => {
    const applications = activeRows('RP-10-20', 20);
    const { env, partner } = await setup({ illumPerStandardPct: 50, illumDailyNew: 10 }, { applications });
    await reserveDisclosures(env, partner, many(0, 9), NOW);
    const result = await reserveDisclosures(env, partner, [candidate('pair', { units: 2 })], NOW);
    expect(result).toMatchObject({ reason: 'per_standard', after: { illuminance: { daily: { used: 9 } } } });
    expect(result.refusals).toEqual([
      { kind: 'illuminance', budget: 'per_standard', standardId: 'RP-10-20' },
      { kind: 'illuminance', budget: 'daily', standardId: 'RP-10-20' },
    ]);
    expect((await reserveDisclosures(env, partner, [candidate(0)], NOW)).refusals).toEqual([]);
  });
});

describe('getDayBudgets', () => {
  it('gives a past day as it began and as it ended, without what came later', async () => {
    const { env, partner } = await setup({ illumCoverageCap: 20 }, { now: NOW - 5 * DAY });
    await reserveDisclosures(env, partner, many(0, 3), NOW - 2 * DAY);
    await reserveDisclosures(env, partner, many(3, 4), NOW - DAY);
    await reserveDisclosures(env, partner, many(7, 5), NOW);
    const { before, after } = await getDayBudgets(env, partner, utcDay(NOW - DAY));
    expect(before.illuminance).toMatchObject({ daily: { used: 0 }, rolling30d: { used: 3 }, coverage: { used: 3 }, perStandard: [{ used: 3 }] });
    expect(after.illuminance).toMatchObject({ daily: { used: 4 }, rolling30d: { used: 7 }, coverage: { used: 7 }, perStandard: [{ used: 7 }] });
  });
});

describe('the cost of a request', () => {
  it('reads by index: never the whole applications table, nor the whole ledger for today', async () => {
    const { env, partner } = await setup({ illumPerStandardPct: 50, illumDailyNew: 10, illum30dNew: 20 },
      { applications: activeRows('RP-10-20', 20) });
    await reserveDisclosures(env, partner, [candidate(1)], NOW);
    const plans = env.DB.queries.map(({ sql, params }) =>
      env.DB.rows(`EXPLAIN QUERY PLAN ${sql}`,
        ...(/\?\d/.test(sql) ? [Object.fromEntries(params.map((p, i) => [i + 1, p]))] : params)).map(p => p.detail).join('\n'));
    const counts = plans.filter(p => /\bapplications\b/.test(p));
    expect(counts).toHaveLength(2);
    for (const plan of counts) {
      expect(plan).toMatch(/applications USING (?:COVERING )?INDEX idx_applications_(?:standard|page) \(Standard=\?\)/);
      expect(plan).not.toContain('idx_applications_active');
    }
    const upsert = plans.find((_, i) => /INSERT INTO partner_disclosures/.test(env.DB.queries[i].sql));
    expect(upsert).toMatch(/idx_partner_disclosures_day \(partner_id=\? AND kind=\? AND first_seen_day=\?\)/);
    expect(upsert).not.toMatch(/PRIMARY KEY \(partner_id=\? AND kind=\?\)/);
  });
});

describe('purgeOldRequests', () => {
  it('deletes past 90 days in chunks, and leaves rollups and the ledger alone', async () => {
    const { env, partner } = await setup();
    await reserveDisclosures(env, partner, [candidate(1)], NOW - 200 * DAY);
    await logRequest(env, entry(partner.id, { id: 'old', ts: NOW - 91 * DAY }));
    await logRequest(env, entry(partner.id, { id: 'edge', ts: NOW - 90 * DAY }));
    env.DB.rows(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
      INSERT INTO partner_requests (id, ts, day, partner_id, endpoint, method, status)
      SELECT 'bulk' || i, 0, ?, 'p', 'e', 'GET', 200 FROM n`, utcDay(NOW - 100 * DAY));
    env.DB.queries.length = 0;

    expect(await purgeOldRequests(env, NOW)).toEqual({ requests: 5001, counters: 0 });
    expect(env.DB.queries.filter(q => q.sql.includes('partner_requests'))).toHaveLength(2);
    expect(env.DB.rows('SELECT id FROM partner_requests')).toEqual([{ id: 'edge' }]);
    expect(env.DB.rows('SELECT day FROM partner_usage_daily')).toHaveLength(2);
    expect(ledgerUnits(env)).toBe(1);
  });

  it('deletes counters only once their window is over', async () => {
    const { env, partner } = await setup();
    await consumeRequest(env, partner, NOW);
    expect(await purgeOldRequests(env, NOW + 1800)).toEqual({ requests: 0, counters: 0 });
    expect((await purgeOldRequests(env, NOW + 2 * 3600)).counters).toBe(1);
    expect(Object.keys(counterRows(env)).sort()).toEqual(['M:2027-01', 'd:2027-01-15']);
    expect((await purgeOldRequests(env, NOW + 40 * DAY)).counters).toBe(2);
  });
});
