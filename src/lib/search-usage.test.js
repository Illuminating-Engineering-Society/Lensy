/**
 * Per-account daily search counts (Dan, 2026-11-02). What is tested is the
 * privacy contract — only day, account and count are written — and the
 * fail-soft posture; the counting point lives in handleSearch.
 */

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { countIlluminanceRows, recordSearchUsage, runDailyUsageCheck, usageDay } from './search-usage';
import { makePartnerTestDb } from './partner-test-db';

function fakeDb({ fail = false } = {}) {
  const calls = [];
  return {
    calls,
    DB: {
      prepare(sql) {
        return {
          bind(...args) {
            return {
              async run() {
                if (fail) throw new Error('no such table: search_usage_daily');
                calls.push({ sql, args });
                return { success: true };
              },
            };
          },
        };
      },
    },
  };
}

describe('usageDay', () => {
  it('is the UTC date', () => {
    expect(usageDay(new Date('2026-11-02T23:30:00-05:00'))).toBe('2026-11-03');
  });
});

describe('recordSearchUsage', () => {
  it('writes day, normalized email, account id and tier — nothing else', async () => {
    const env = fakeDb();
    await recordSearchUsage(env, { sub: 'uuid-1', email: ' Ada@Example.org ' }, 'lite', new Date('2026-11-02T12:00:00Z'));
    expect(env.calls).toHaveLength(1);
    expect(env.calls[0].args).toEqual(['2026-11-02', 'ada@example.org', 'uuid-1', 'lite', 1, 0]);
    expect(env.calls[0].sql).toMatch(/searches = searches \+ excluded\.searches/);
  });

  // Dan, 12/03/26 #3: "Unique users" leaves staff out, so the row says whether
  // the account searched as staff — and once staff that day, stays staff.
  it('marks a staff account, and a later non-staff search cannot unmark it', async () => {
    const env = fakeDb();
    await recordSearchUsage(env, { sub: 'u', email: 'staff@ies.org' }, 'full', new Date('2026-12-03T12:00:00Z'), true);
    expect(env.calls[0].args.at(-1)).toBe(1);
    expect(env.calls[0].sql).toMatch(/staff = MAX\(COALESCE\(search_usage_daily\.staff, 0\), COALESCE\(excluded\.staff, 0\)\)/);
  });

  it('still counts the search before migration 0033 adds the staff column', async () => {
    const calls = [];
    const env = {
      DB: {
        prepare(sql) {
          return {
            bind(...args) {
              return {
                async run() {
                  if (/staff/.test(sql)) throw new Error('D1_ERROR: table search_usage_daily has no column named staff');
                  calls.push({ sql, args });
                  return { success: true };
                },
              };
            },
          };
        },
      },
    };
    await recordSearchUsage(env, { sub: 'u', email: 'a@b.org' }, 'lite', new Date('2026-12-03T12:00:00Z'), true);
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual(['2026-12-03', 'a@b.org', 'u', 'lite', 1]);
  });

  it('skips an account with no email', async () => {
    const env = fakeDb();
    await recordSearchUsage(env, { sub: 'uuid-1', email: '  ' }, 'full');
    expect(env.calls).toHaveLength(0);
  });

  it('never throws when the table is missing', async () => {
    await expect(
      recordSearchUsage(fakeDb({ fail: true }), { sub: 'u', email: 'a@b.org' }, 'full'),
    ).resolves.toBeUndefined();
  });
});

// ─── Migration 0035, against real SQLite ─────────────────────────────────────

const NOW = new Date('2026-12-20T10:00:00Z');   // the cron's hour; yesterday is the 19th
const ada = { sub: 'uuid-1', email: 'ada@example.org' };
const usage = DB => DB.rows('SELECT searches, illuminance_rows, pinned_codes, staff FROM search_usage_daily');

describe('rows returned and rows opened by name', () => {
  it('adds to the same row, without counting another search', async () => {
    const DB = makePartnerTestDb();
    await recordSearchUsage({ DB }, ada, 'full', NOW);
    await recordSearchUsage({ DB }, ada, 'full', NOW, false, { illuminanceRows: 40, pinnedCodes: 3 });
    await recordSearchUsage({ DB }, ada, 'full', NOW, false, { searches: 7, illuminanceRows: 2 });
    expect(usage(DB)).toEqual([{ searches: 8, illuminance_rows: 42, pinned_codes: 3, staff: 0 }]);
  });

  it('before migration 0035: still counts the searches, and drops only the rest', async () => {
    const DB = makePartnerTestDb();
    DB.rows('ALTER TABLE search_usage_daily DROP COLUMN illuminance_rows');
    DB.rows('ALTER TABLE search_usage_daily DROP COLUMN pinned_codes');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await recordSearchUsage({ DB }, ada, 'full', NOW);
    await recordSearchUsage({ DB }, ada, 'full', NOW, false, { illuminanceRows: 40 });
    await recordSearchUsage({ DB }, ada, 'full', NOW, true, { searches: 2, illuminanceRows: 40 });
    expect(DB.rows('SELECT searches, staff FROM search_usage_daily')).toEqual([{ searches: 3, staff: 1 }]);
    vi.restoreAllMocks();
  });

  it('counts distinct rows: related rows and both halves of a range, never a passage', () => {
    expect(countIlluminanceRows([
      { application: { code: 'A_1' }, relatedApplications: [{ code: 'A_2' }, { code: 'A_3' }] },
      { resultType: 'application', application: { code: 'A_2' } },
      { resultType: 'application', application: { code: 'A_4', limitRange: { lowerCode: 'A_4', upperCode: 'A_5' } } },
      { resultType: 'excerpt', application: { code: 'chunk-9' } },
    ])).toBe(5);
    expect(countIlluminanceRows(undefined)).toBe(0);
  });
});

describe('runDailyUsageCheck', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  const setup = (rows, vars = {}) => {
    const DB = makePartnerTestDb();
    for (const [day, email, illuminance_rows, staff = 0] of rows) {
      DB.insert('search_usage_daily', { day, email, person_uuid: `id-${email}`, tier: 'full', searches: 9, staff, illuminance_rows });
    }
    const mails = [];
    return { DB, mails, LENSY_USAGE_ALERT_EMAIL: 'staff@ies.org', SEND_EMAIL: { send: async m => { mails.push(m); } }, ...vars };
  };

  it('mails the accounts over the daily number, for yesterday only', async () => {
    const env = setup([
      ['2026-12-19', 'heavy@x.org', 1501], ['2026-12-19', 'normal@x.org', 1500], ['2026-12-20', 'today@x.org', 9999],
    ]);
    expect(await runDailyUsageCheck(env, NOW)).toEqual({ day: '2026-12-19', flagged: 1, emailed: true });
    expect(env.mails).toHaveLength(1);
    expect(env.mails[0]).toMatchObject({ to: 'staff@ies.org', from: { email: 'noreply@lensy.ies.org' } });
    expect(env.mails[0].text).toContain('heavy@x.org');
    expect(env.mails[0].text).not.toMatch(/normal@|today@/);
    // The Worker log names the account by id, not by address.
    expect(JSON.stringify(console.log.mock.calls)).not.toContain('heavy@x.org"');
    expect(JSON.stringify(console.log.mock.calls)).toContain('dayRows');
  });

  it('catches an account that stays under the daily number all week, and no older day', async () => {
    const week = ['13', '14', '15', '16', '17', '18', '19'];
    const env = setup([
      ...week.map(d => [`2026-12-${d}`, 'slow@x.org', 800]),
      ...['12', ...week.slice(1)].map(d => [`2026-12-${d}`, 'under@x.org', 800]),
    ]);
    expect((await runDailyUsageCheck(env, NOW)).flagged).toBe(1);
    expect(env.mails[0].text).toMatch(/slow@x\.org[\s\S]*800 that day, 5600 in 7 days/);
  });

  it('leaves staff out, and reads a missing marker as not staff', async () => {
    const env = setup([['2026-12-19', 'staff@ies.org', 9000, 1], ['2026-12-19', 'old@x.org', 9000, null]]);
    expect((await runDailyUsageCheck(env, NOW)).flagged).toBe(1);
    expect(env.mails[0].text).toContain('old@x.org');
  });

  it('takes its numbers from the vars; "off" silences one', async () => {
    const rows = [['2026-12-19', 'a@x.org', 60]];
    expect((await runDailyUsageCheck(setup(rows, { LENSY_USAGE_ALERT_ROWS_DAY: '50' }), NOW)).flagged).toBe(1);
    expect((await runDailyUsageCheck(setup([['2026-12-19', 'a@x.org', 4000]], { LENSY_USAGE_ALERT_ROWS_DAY: 'off' }), NOW)).flagged).toBe(0);
    expect((await runDailyUsageCheck(setup([['2026-12-19', 'a@x.org', 4000]], { LENSY_USAGE_ALERT_ROWS_DAY: 'lots' }), NOW)).flagged).toBe(1);
  });

  it('never throws: no inbox, a mail that fails, a table without the columns', async () => {
    const rows = [['2026-12-19', 'a@x.org', 9000]];
    expect(await runDailyUsageCheck(setup(rows, { LENSY_USAGE_ALERT_EMAIL: undefined }), NOW)).toMatchObject({ flagged: 1, emailed: false });
    const failing = setup(rows, { SEND_EMAIL: { send: async () => { throw new Error('E_SENDER_NOT_VERIFIED'); } } });
    expect(await runDailyUsageCheck(failing, NOW)).toMatchObject({ flagged: 1, emailed: false });
    const old = setup(rows);
    old.DB.failWith(new Error('no such column: illuminance_rows'));
    expect(await runDailyUsageCheck(old, NOW)).toMatchObject({ flagged: 0, emailed: false });
  });
});
