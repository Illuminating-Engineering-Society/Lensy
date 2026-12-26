/**
 * Which of a search's `filters.application_codes` are honoured (2026-12).
 *
 * A clicked "Illuminance Recommendations" suggestion sends the codes of the
 * rows under it, and the search leads with exactly those rows. The page is
 * handed every code to build its suggestions, so without a limit the same field
 * reads the whole illuminance table, twelve chosen rows per call, whatever the
 * query says — around the Partner API's budgets for the price of one
 * subscription.
 *
 * Three conditions, for anyone but staff:
 *
 *   1. The codes are what ONE click can send: `suggestionPins`.
 *   2. The account has allowance left today: `reservePins`.
 *   3. The reader is a subscriber. Everyone else receives the names without
 *      codes, so a code from them was not clicked; and the AI Guide reads the
 *      pool before their cards are cut, so it could recite the row.
 *
 * Pins that fail are IGNORED, never refused: the query is the suggestion's own
 * text, so the ordinary search still finds the application. That is also what
 * makes failing CLOSED affordable here, where search-cap.ts must fail open.
 */
import {
  APPLICATION_PATH_COLUMNS, applicationPath, cleanLabel, pinnedApplicationCodes,
  type ApplicationNameRow,
} from './application-names';
import { usageDay } from './search-usage';
import { normalizeTypography } from './query-expander';

/** Distinct rows an account may open by name per UTC day, unless the var says otherwise. */
export const DEFAULT_DAILY_PIN_CODES = 300;

/** The longest query the search reads (handleSearch cuts it there). */
const MAX_QUERY_LENGTH = 500;

/** The allowance, or null when it is switched off ("off" or 0). A typo keeps the default. */
export function dailyPinAllowance(env: { LENSY_DAILY_PIN_CODES?: string }): number | null {
  const raw = String(env.LENSY_DAILY_PIN_CODES ?? '').trim().toLowerCase();
  if (raw === 'off' || raw === '0') return null;
  return /^[1-9]\d*$/.test(raw) ? Number(raw) : DEFAULT_DAILY_PIN_CODES;
}

// Typography is folded on BOTH sides: handleSearch straightens curly quotes and
// dashes in the query (stripQueryLabel → normalizeTypography) before it reaches
// here, so a stored label like "Children’s play areas" would otherwise never
// match the text of its own click and the reader would lose the pinned rows.
const fold = (text: unknown): string => normalizeTypography(cleanLabel(text)).toLowerCase();

/**
 * The codes one suggestion click can have sent with this query, or [].
 *
 * application-suggest.js builds a suggestion from the rows of one standard and
 * one table banner that share a hierarchy path, and puts "<standard> <path
 * joined by ' > '>" in the search box; index.html sends the codes only while
 * that text is still what is being searched. So the query must BE the standard
 * and a path, and every row must lie under that path. One row that does not
 * voids them all: no click produces a mixture.
 *
 * `rows` are the current rows behind the codes. A code without one is dropped,
 * not held against the rest — the page keeps its list for ten minutes, and an
 * ingest may have retired the row since.
 */
export function suggestionPins(
  query: string, codes: readonly string[], rows: readonly ApplicationNameRow[],
): string[] {
  const byCode = new Map(rows.map(row => [row.code, row]));
  const known = codes.filter(code => byCode.has(code));
  if (known.length === 0) return [];

  const first = byCode.get(known[0]!)!;
  const standard = fold(first.Standard);
  const group = fold(first.Sub_Category);
  const path = applicationPath(first).map(fold);
  const asked = fold(query);
  const depth = path.findIndex((_, i) =>
    fold(`${standard} ${path.slice(0, i + 1).join(' > ')}`.slice(0, MAX_QUERY_LENGTH)) === asked) + 1;
  if (!standard || depth === 0) return [];

  const under = (row: ApplicationNameRow): boolean => {
    const levels = applicationPath(row).map(fold);
    return fold(row.Standard) === standard && fold(row.Sub_Category) === group
      && path.slice(0, depth).every((level, i) => levels[i] === level);
  };
  return known.every(code => under(byCode.get(code)!)) ? known : [];
}

async function pinHash(day: string, account: string, code: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${day}\n${account}\n${code}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Charge the day's ledger for these rows: all of them or none, since half a
 * suggestion is a wrong answer. Rows already opened today are free.
 *
 * THE DATABASE DECIDES, as in partner-metering.ts: the count and the insert are
 * one statement, so parallel requests cannot all pass on the same reading. The
 * KV counter behind the daily search cap could not promise that. Throws on any
 * D1 error; the caller treats that as "not granted".
 */
export async function reservePins(
  env: { DB: D1Database }, account: string, codes: readonly string[], allowance: number | null, now: Date = new Date(),
): Promise<{ granted: boolean; newCodes: number }> {
  const day = usageDay(now);
  const hashes = [...new Set(await Promise.all(codes.map(code => pinHash(day, account, code))))];
  const wanted = JSON.stringify(hashes);
  const [inserted, held] = await env.DB.batch<{ n: number }>([
    env.DB.prepare(`
      INSERT INTO search_pin_daily (day, account, code_hash)
      SELECT ?1, ?2, value FROM json_each(?3)
      WHERE ?4 IS NULL OR (
        SELECT COUNT(*) FROM search_pin_daily WHERE day = ?1 AND account = ?2
      ) + (
        SELECT COUNT(*) FROM json_each(?3) WHERE value NOT IN (
          SELECT code_hash FROM search_pin_daily WHERE day = ?1 AND account = ?2)
      ) <= ?4
      ON CONFLICT DO NOTHING
      RETURNING 1 AS n
    `).bind(day, account, wanted, allowance),
    env.DB.prepare(`
      SELECT COUNT(*) AS n FROM search_pin_daily
      WHERE day = ?1 AND account = ?2 AND code_hash IN (SELECT value FROM json_each(?3))
    `).bind(day, account, wanted),
  ]);
  return { granted: held!.results[0]?.n === hashes.length, newCodes: inserted!.results.length };
}

/** Drop the ledger of every day that is over (its count lives on in search_usage_daily). */
export async function purgeOldPins(env: { DB: D1Database }, now: Date = new Date()): Promise<void> {
  try {
    await env.DB.prepare('DELETE FROM search_pin_daily WHERE day < ?').bind(usageDay(now)).run();
  } catch (err) {
    console.error('pinned-row ledger purge failed (non-fatal):', err instanceof Error ? err.message : String(err));
  }
}

export interface PinDecision {
  /** The codes to pin. */
  codes: string[];
  /**
   * The search was launched from a suggestion, pinned or not. Its text is a
   * table's labels, not a question, and is read as one whole either way.
   */
  picked: boolean;
  /** Rows this account had not opened by name before today, for search_usage_daily. */
  newCodes: number;
}

const IGNORED: PinDecision = { codes: [], picked: false, newCodes: 0 };

/** What to do with the codes this request sent. Never throws. */
export async function resolvePins(
  env: { DB: D1Database; LENSY_DAILY_PIN_CODES?: string },
  grant: { tier: string; staff: boolean; scope: string; user: { sub: string; email: string } | null },
  query: string,
  filters: unknown,
  now: Date = new Date(),
): Promise<PinDecision> {
  const requested = pinnedApplicationCodes(filters);
  if (requested.length === 0) return IGNORED;
  if (grant.staff) return { codes: requested, picked: true, newCodes: 0 };
  if (grant.tier !== 'full') return IGNORED;

  let codes: string[];
  try {
    // The same rows GET /api/applications/names offers: current ones only.
    const { results } = await env.DB.prepare(`
      SELECT a.code, a.Standard, a.Sub_Category, ${APPLICATION_PATH_COLUMNS.map(c => `a.${c}`).join(', ')}
      FROM applications a
      LEFT JOIN standards s ON s.id = a.Standard
      WHERE a.Active = 1 AND (s.status IS NULL OR s.status <> 'Deprecated')
        AND a.code IN (${requested.map(() => '?').join(',')})
    `).bind(...requested).all<ApplicationNameRow>();
    codes = suggestionPins(query, requested, results || []);
  } catch (err) {
    console.error('pinned rows ignored, lookup failed:', err instanceof Error ? err.message : String(err));
    return IGNORED;
  }
  if (codes.length === 0) return IGNORED;

  const allowance = dailyPinAllowance(env);
  // A caller without an account cannot be metered, so there is nothing to spend.
  const account = grant.user?.sub || grant.user?.email;
  if (!account) return { codes: allowance === null ? codes : [], picked: true, newCodes: 0 };
  try {
    const { granted, newCodes } = await reservePins(env, `${grant.scope}:${account}`, codes, allowance, now);
    return { codes: granted ? codes : [], picked: true, newCodes };
  } catch (err) {
    // Including migration 0035 not applied. With the allowance off the ledger
    // only counts, so losing it changes nothing for the reader.
    console.error('pinned-row ledger failed:', err instanceof Error ? err.message : String(err));
    return { codes: allowance === null ? codes : [], picked: true, newCodes: 0 };
  }
}
