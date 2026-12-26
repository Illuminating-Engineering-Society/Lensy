/**
 * Per-account daily search counts (Dan, 2026-11-02; migration 0028).
 *
 * "Counts search usage per user without any search content. 'Total searches
 * per day' per user is likely the safest." So the only thing recorded is
 * (UTC day, account) → count. No query, no results, no timestamp finer than a
 * day — that is what keeps it from being joinable to search_log.
 *
 * Counted where the daily cap counts: after validation (a 400 spends
 * nothing), cache hits included (a cached answer is still one of the reader's
 * searches). Only cookie sessions are counted; the staff bearer has no account.
 * Fail-soft: usage bookkeeping must never fail a search.
 *
 * Since migration 0035 the row also counts how many illuminance rows went back,
 * and a daily check tells staff which accounts stand out. Still counts only:
 * how much was returned, never what.
 */

import { describeSendError, isEmailAddress } from './email';

export interface SearchUsageAccount {
  sub: string;
  email: string;
}

/** YYYY-MM-DD in UTC. */
export function usageDay(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** What one write adds to the account's day. */
export interface SearchUsageAmounts {
  searches?: number;
  /** Illuminance rows with values that were sent back (migration 0035). */
  illuminanceRows?: number;
  /** Rows opened by name for the first time today (migration 0035, lib/search-pins.ts). */
  pinnedCodes?: number;
}

export async function recordSearchUsage(
  env: { DB: D1Database },
  account: SearchUsageAccount,
  tier: string,
  now: Date = new Date(),
  /**
   * IES staff (session.ts isStaffSession) — a CLASS, like search_log.audience;
   * it lets "Unique users" leave staff out (Dan, 12/03/26 #3; migration 0033).
   */
  staff = false,
  amounts: SearchUsageAmounts = { searches: 1 },
): Promise<void> {
  const email = account.email.trim().toLowerCase();
  if (!email) return;
  const { searches = 0, illuminanceRows = 0, pinnedCodes = 0 } = amounts;
  const day = usageDay(now);

  const upsert = (columns: ReadonlyArray<readonly [name: string, value: number, onConflict: string]>) => env.DB.prepare(
    `INSERT INTO search_usage_daily (day, email, person_uuid, tier, searches${columns.map(c => `, ${c[0]}`).join('')}, updated_at)
     VALUES (?, ?, ?, ?, ?${', ?'.repeat(columns.length)}, datetime('now'))
     ON CONFLICT (day, email) DO UPDATE SET
       searches = searches + excluded.searches,
       tier = excluded.tier,
       person_uuid = COALESCE(excluded.person_uuid, search_usage_daily.person_uuid),
       ${columns.map(c => `${c[0]} = ${c[2]},\n       `).join('')}updated_at = excluded.updated_at`,
  ).bind(day, email, account.sub || null, tier, searches, ...columns.map(c => c[1])).run();

  const staffColumn = ['staff', staff ? 1 : 0,
    'MAX(COALESCE(search_usage_daily.staff, 0), COALESCE(excluded.staff, 0))'] as const;
  // The columns of 0035 are named only when there is something to put in them,
  // so an ordinary count never depends on that migration.
  const returned = ([['illuminance_rows', illuminanceRows], ['pinned_codes', pinnedCodes]] as const)
    .filter(([, n]) => n > 0)
    .map(([name, n]) => [name, n, `search_usage_daily.${name} + excluded.${name}`] as const);

  // Newest schema first, then without 0035, then without 0033: the count
  // matters more than what is recorded beside it.
  const attempts = [...(returned.length ? [[staffColumn, ...returned]] : []), ...(searches > 0 ? [[staffColumn], []] : [])];
  for (const [i, columns] of attempts.entries()) {
    try {
      await upsert(columns);
      return;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Anything but a missing column — the table itself (0028), a transient
      // D1 error — will not be cured by asking for less.
      if (i < attempts.length - 1 && /no such column|has no column named/i.test(message)) continue;
      console.error('search usage write failed (non-fatal):', message);
      return;
    }
  }
}

/**
 * How many illuminance rows a response hands over, for `illuminance_rows`:
 * distinct row codes, the related rows printed under a card included (they carry
 * their lux too), and both rows of a merged lower/upper card.
 */
export function countIlluminanceRows(results: ReadonlyArray<{
  resultType?: string;
  application?: { code?: string | null; limitRange?: { lowerCode: string; upperCode: string } | null } | null;
  relatedApplications?: ReadonlyArray<{ code: string }> | null;
}> | null | undefined): number {
  const codes = new Set<string>();
  for (const r of results || []) {
    for (const related of r.relatedApplications || []) codes.add(related.code);
    if ((r.resultType || 'application') !== 'application') continue;
    const range = r.application?.limitRange;
    if (range) codes.add(range.lowerCode).add(range.upperCode);
    else if (r.application?.code) codes.add(r.application.code);
  }
  return codes.size;
}

// ─── Daily check: who is reading the table out? ───────────────────────────────
//
// Subscribers have no daily cap (the client's instruction, lib/search-cap.ts),
// so a patient account can always collect the illuminance table by searching.
// That cannot be prevented without a cap; it can be noticed. Staff are told
// which accounts took far more rows than a person reads. Nothing is blocked.

const DEFAULT_ALERT_ROWS_DAY = 1500;
const DEFAULT_ALERT_ROWS_7D = 5000;
/** The mail is read by a person; the CSV export has the rest. */
const ALERT_LIST_MAX = 25;

/** A threshold var: unset or unreadable → the default, "off" or 0 → never flags. */
function threshold(value: string | undefined, fallback: number): number | null {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === 'off' || raw === '0') return null;
  return /^[1-9]\d*$/.test(raw) ? Number(raw) : fallback;
}

interface HeavyAccount {
  email: string;
  person_uuid: string | null;
  tier: string | null;
  searches: number;
  day_rows: number;
  week_rows: number;
  day_pinned: number;
  week_pinned: number;
}

type UsageAlertEnv = Pick<Env,
  'DB' | 'SEND_EMAIL' | 'LENSY_USAGE_ALERT_EMAIL' | 'LENSY_USAGE_ALERT_ROWS_DAY' | 'LENSY_USAGE_ALERT_ROWS_7D'>;

/**
 * Cron (src/workers/api.ts `scheduled`): yesterday, the last UTC day that is
 * over, and the seven days ending with it — a script that keeps under the daily
 * number shows in the week. An account over the weekly number is reported each
 * day until it falls below, which is meant. Never throws.
 */
export async function runDailyUsageCheck(
  env: UsageAlertEnv, now: Date = new Date(),
): Promise<{ day: string; flagged: number; emailed: boolean }> {
  const daysBack = (n: number) => usageDay(new Date(now.getTime() - n * 86_400_000));
  const day = daysBack(1);
  const perDay = threshold(env.LENSY_USAGE_ALERT_ROWS_DAY, DEFAULT_ALERT_ROWS_DAY);
  const perWeek = threshold(env.LENSY_USAGE_ALERT_ROWS_7D, DEFAULT_ALERT_ROWS_7D);
  let accounts: HeavyAccount[];
  try {
    // staff NULL (rows from before migration 0033) is not staff. A threshold
    // that is off is NULL, and nothing is greater than NULL.
    const { results } = await env.DB.prepare(`
      SELECT * FROM (
        SELECT email, MAX(person_uuid) AS person_uuid, MAX(tier) AS tier, SUM(searches) AS searches,
          SUM(CASE WHEN day = ?2 THEN illuminance_rows ELSE 0 END) AS day_rows, SUM(illuminance_rows) AS week_rows,
          SUM(CASE WHEN day = ?2 THEN pinned_codes ELSE 0 END) AS day_pinned, SUM(pinned_codes) AS week_pinned
        FROM search_usage_daily
        WHERE day >= ?1 AND day <= ?2 AND COALESCE(staff, 0) = 0
        GROUP BY email
      ) WHERE day_rows > ?3 OR week_rows > ?4
      ORDER BY week_rows DESC, email
    `).bind(daysBack(7), day, perDay, perWeek).all<HeavyAccount>();
    accounts = results || [];
  } catch (err) {
    // Migration 0035 not applied, or a transient D1 error.
    console.error('usage check failed (non-fatal):', err instanceof Error ? err.message : String(err));
    return { day, flagged: 0, emailed: false };
  }
  if (accounts.length === 0) return { day, flagged: 0, emailed: false };

  // The log names accounts by id; the address goes only to the staff inbox.
  console.log('heavy illuminance use:', JSON.stringify(accounts.slice(0, ALERT_LIST_MAX).map(a => ({
    account: a.person_uuid, dayRows: a.day_rows, weekRows: a.week_rows,
  }))));
  return { day, flagged: accounts.length, emailed: await mailHeavyAccounts(env, day, perDay, perWeek, accounts) };
}

async function mailHeavyAccounts(
  env: UsageAlertEnv, day: string, perDay: number | null, perWeek: number | null, accounts: readonly HeavyAccount[],
): Promise<boolean> {
  const to = (env.LENSY_USAGE_ALERT_EMAIL || '').trim();
  if (!to || !isEmailAddress(to) || !env.SEND_EMAIL) return false;
  const text = [
    `These accounts received more illuminance rows through search than the alert level`
      + ` (${perDay ?? 'off'} in a day, ${perWeek ?? 'off'} in 7 days). Nothing was blocked.`,
    `Day (UTC): ${day}`,
    '',
    ...accounts.slice(0, ALERT_LIST_MAX).flatMap(a => [
      `${a.email} (${a.tier ?? 'unknown tier'})`,
      `  Rows returned: ${a.day_rows} that day, ${a.week_rows} in 7 days`,
      `  Applications opened by name: ${a.day_pinned} that day, ${a.week_pinned} in 7 days`,
      `  Searches in 7 days: ${a.searches}`,
      '',
    ]),
    ...(accounts.length > ALERT_LIST_MAX ? [`…and ${accounts.length - ALERT_LIST_MAX} more.`, ''] : []),
    'A row that comes back in several searches is counted each time, so a busy person can appear here.',
    'What to do: look at the pattern over a few days, and contact the account if it looks automated.',
  ].join('\n');
  try {
    await env.SEND_EMAIL.send({
      to,
      from: { email: 'noreply@lensy.ies.org', name: 'IES Lens' },
      subject: `IES Lens: unusually heavy illuminance use, ${accounts.length} account${accounts.length === 1 ? '' : 's'} (${day})`,
      text,
    });
    return true;
  } catch (err) {
    console.error('usage_alert_email_failed', { error: describeSendError(err) });
    return false;
  }
}
