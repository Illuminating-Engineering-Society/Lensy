/**
 * Per-account daily search counts (Dan, 2026-11-02). What is tested is the
 * privacy contract — only day, account and count are written — and the
 * fail-soft posture; the counting point lives in handleSearch.
 */

import { describe, it, expect } from 'vitest';
import { recordSearchUsage, usageDay } from './search-usage';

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
    expect(env.calls[0].args).toEqual(['2026-11-02', 'ada@example.org', 'uuid-1', 'lite', 0]);
    expect(env.calls[0].sql).toMatch(/searches = searches \+ 1/);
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
    expect(calls[0].args).toEqual(['2026-12-03', 'a@b.org', 'u', 'lite']);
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
