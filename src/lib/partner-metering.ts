/**
 * Partner API metering: request quotas, the disclosure ledger, usage logging.
 *
 * Two properties everything here is built around:
 *
 *  1. THE DATABASE DECIDES. Every cap is checked and spent inside one SQL
 *     statement (or one db.batch(), which D1 runs as a serialized transaction).
 *     Reading a number, comparing it here and writing it back would let
 *     parallel requests all pass on the same reading, which is exactly how a
 *     scripted client would go about it.
 *  2. IT FAILS CLOSED. Unlike search-cap.ts, which meters readers and must never
 *     take search down, consumeRequest and reserveDisclosures let a D1 error
 *     propagate; the API layer answers 503. Only the logging functions swallow
 *     errors, because by then the answer has already been decided.
 */

import {
  DISCLOSURE_KINDS, PER_STANDARD_FLOOR_UNITS, REJECTED_ENDPOINT_PREFIX,
  addDays, utcDay, utcMonth, withPartnerTables,
} from './partner-types';
import type {
  BudgetReason, BudgetRefusal, BudgetStatus, BudgetWindow, CounterSnapshot, DisclosureCandidate, DisclosureKind,
  KindBudgetStatus, Partner, PartnerErrorCode, PartnerMeteringModule, QuotaResult, QuotaWindow,
  RequestLogEntry, ReservationResult, UsageDTO,
} from './partner-types';

// ─── Request quotas ───────────────────────────────────────────────────────────

/** Expired counters linger this long, so a purge cannot race a straggling request. */
const COUNTER_GRACE_SECONDS = 3600;

interface QuotaBucket {
  bucket: string;
  limit: number;
  resetAt: number;
}

function quotaBuckets(partner: Partner, now: number): Record<keyof CounterSnapshot, QuotaBucket> {
  const day = utcDay(now);
  const minute = Math.floor(now / 60);
  const date = new Date(now * 1000);
  return {
    minute: { bucket: `m:${minute}`, limit: partner.ratePerMinute, resetAt: (minute + 1) * 60 },
    day: {
      bucket: `d:${day}`, limit: partner.dailyRequests,
      resetAt: Date.parse(`${addDays(day, 1)}T00:00:00Z`) / 1000,
    },
    month: {
      bucket: `M:${utcMonth(now)}`, limit: partner.monthlyRequests,
      resetAt: Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) / 1000,
    },
  };
}

function snapshot(
  buckets: Record<keyof CounterSnapshot, QuotaBucket>,
  rows: ReadonlyArray<{ bucket: string; count: number }>,
): CounterSnapshot {
  const window = ({ bucket, limit, resetAt }: QuotaBucket): QuotaWindow => {
    const used = rows.find(row => row.bucket === bucket)?.count ?? 0;
    return { used, limit, remaining: Math.max(0, limit - used), resetAt };
  };
  return { minute: window(buckets.minute), day: window(buckets.day), month: window(buckets.month) };
}

/** Current quota windows without counting a request. */
export async function readCounters(env: Env, partner: Partner, now: number): Promise<CounterSnapshot> {
  const buckets = quotaBuckets(partner, now);
  const { results } = await withPartnerTables(() => env.DB
    .prepare('SELECT bucket, count FROM partner_counters WHERE partner_id = ? AND bucket IN (?, ?, ?)')
    .bind(partner.id, buckets.minute.bucket, buckets.day.bucket, buckets.month.bucket)
    .all<{ bucket: string; count: number }>());
  return snapshot(buckets, results);
}

/**
 * Count one request against minute, day and month — all three or none. Were
 * they three statements, a client hammering past its minute limit would burn
 * its month on requests that were never answered.
 */
export async function consumeRequest(env: Env, partner: Partner, now: number): Promise<QuotaResult> {
  const buckets = quotaBuckets(partner, now);
  const all = [buckets.minute, buckets.day, buckets.month];

  // The statement only compares against counters that EXIST, so the first
  // request of a window would slip past a limit of 0. (Written as a negation
  // so that NaN refuses too.)
  if (all.every(b => b.limit > 0)) {
    const { results } = await withPartnerTables(() => env.DB.prepare(`
      WITH lim(bucket, cap, exp) AS (VALUES (?2, ?3, ?4), (?5, ?6, ?7), (?8, ?9, ?10))
      INSERT INTO partner_counters (partner_id, bucket, count, expires_at)
      SELECT ?1, bucket, 1, exp FROM lim
      WHERE NOT EXISTS (
        SELECT 1 FROM lim l
        JOIN partner_counters p ON p.partner_id = ?1 AND p.bucket = l.bucket
        WHERE p.count >= l.cap
      )
      ON CONFLICT (partner_id, bucket) DO UPDATE SET count = count + 1
      RETURNING bucket, count
    `).bind(
      partner.id,
      ...all.flatMap(b => [b.bucket, b.limit, b.resetAt + COUNTER_GRACE_SECONDS]),
    ).all<{ bucket: string; count: number }>());
    if (results.length > 0) return { allowed: true, counters: snapshot(buckets, results) };
  }

  const counters = await readCounters(env, partner, now);
  // The longest exhausted window wins: telling a client whose month is spent to
  // come back in 40 seconds only buys another refusal.
  const spent = (window: QuotaWindow) => !(window.used < window.limit);
  const [code, window] = spent(counters.month) ? ['monthly_quota_exceeded', counters.month] as const
    : spent(counters.day) ? ['daily_quota_exceeded', counters.day] as const
      : ['rate_limited', counters.minute] as const;
  return { allowed: false, code, retryAfter: Math.max(1, Math.ceil(window.resetAt - now)), counters };
}

// ─── Disclosure budgets ───────────────────────────────────────────────────────

interface KindCaps {
  daily: number | null;
  rolling30d: number | null;
  coverage: number | null;
}

/**
 * NULL means unlimited in the ledger statement, and D1 binds NaN as NULL. A
 * damaged cap must therefore stop the request here rather than lift the limit.
 */
function checkedCap(value: number | null): number | null {
  if (value !== null && !Number.isFinite(value)) throw new Error('partner budget is not a number');
  return value;
}

function kindCaps(partner: Partner, kind: DisclosureKind): KindCaps {
  return kind === 'illuminance'
    ? {
        daily: checkedCap(partner.illumDailyNew),
        rolling30d: checkedCap(partner.illum30dNew),
        coverage: checkedCap(partner.illumCoverageCap),
      }
    : {
        daily: checkedCap(partner.passageDailyNew),
        rolling30d: checkedCap(partner.passage30dNew),
        coverage: checkedCap(partner.passageCoverageCap),
      };
}

/** `activeRows`: the standard's Active applications rows (illuminance only). */
function perStandardCap(partner: Partner, kind: DisclosureKind, activeRows: number): number | null {
  if (kind === 'passage') return checkedCap(partner.passagePerStandard);
  const pct = checkedCap(partner.illumPerStandardPct);
  // Multiply first: 0.29 * 100 is 28.999… in floating point.
  return pct === null ? null : Math.max(PER_STANDARD_FLOOR_UNITS, Math.floor((pct * activeRows) / 100));
}

function budgetWindow(used: number, cap: number | null): BudgetWindow {
  return { used, cap, remaining: cap === null ? null : Math.max(0, cap - used) };
}

/** Units one partner has been given of one standard, by window. */
interface LedgerRow {
  kind: DisclosureKind;
  standard_id: string;
  daily: number;
  rolling: number;
  coverage: number;
}

/** The first day of the 30-day window that ends today. */
const rollingStart = (day: string): string => addDays(day, -29);

/**
 * Everything a BudgetStatus is made of. Placed at the head of the reservation
 * batch, these describe the ledger exactly as the first upsert finds it.
 */
function statusStatements(
  env: Env, partner: Partner, day: string, standardIds: readonly string[] = [],
): D1PreparedStatement[] {
  const listed = standardIds.length ? ` OR Standard IN (${standardIds.map(() => '?').join(', ')})` : '';
  return [
    env.DB.prepare(`
      SELECT kind, standard_id,
        SUM(CASE WHEN first_seen_day = ?2 THEN units ELSE 0 END) AS daily,
        SUM(CASE WHEN first_seen_day >= ?3 THEN units ELSE 0 END) AS rolling,
        SUM(CASE WHEN first_seen_day >= ?4 THEN units ELSE 0 END) AS coverage
      FROM partner_disclosures
      WHERE partner_id = ?1 AND first_seen_day >= MIN(?3, ?4) AND first_seen_day <= ?2
      GROUP BY kind, standard_id
    `).bind(partner.id, day, rollingStart(day), partner.coverageSince),
    env.DB.prepare(`
      SELECT kind, SUM(returns) AS returned FROM partner_usage_standard_daily
      WHERE partner_id = ? AND day = ? GROUP BY kind
    `).bind(partner.id, day),
    // "+Active": otherwise SQLite picks the index on Active and reads the whole table.
    env.DB.prepare(`
      SELECT Standard AS standard_id, COUNT(*) AS n FROM applications
      WHERE +Active = 1 AND (Standard IN (
        SELECT standard_id FROM partner_disclosures
        WHERE partner_id = ? AND kind = 'illuminance' AND first_seen_day >= ?
      )${listed})
      GROUP BY Standard
    `).bind(partner.id, partner.coverageSince, ...standardIds),
  ];
}
const STATUS_STATEMENTS = 3;

interface StatusRows {
  ledger: LedgerRow[];
  returned: Map<string, number>;
  activeRows: Map<string, number>;
}

function statusRows(results: ReadonlyArray<D1Result<unknown>>): StatusRows {
  const returned = results[1].results as Array<{ kind: string; returned: number }>;
  return {
    ledger: results[0].results as LedgerRow[],
    returned: new Map(returned.map(row => [row.kind, row.returned])),
    activeRows: countsByStandard(results[2].results as StandardCount[]),
  };
}

interface StandardCount { standard_id: string; n: number }
const countsByStandard = (rows: StandardCount[]) => new Map(rows.map(row => [row.standard_id, row.n]));

function buildStatus(partner: Partner, day: string, rows: StatusRows): BudgetStatus {
  const [illuminance, passage] = DISCLOSURE_KINDS.map((kind): KindBudgetStatus => {
    const ledger = rows.ledger.filter(row => row.kind === kind);
    const total = (column: 'daily' | 'rolling' | 'coverage') => ledger.reduce((sum, row) => sum + row[column], 0);
    const caps = kindCaps(partner, kind);
    return {
      daily: budgetWindow(total('daily'), caps.daily),
      rolling30d: budgetWindow(total('rolling'), caps.rolling30d),
      coverage: budgetWindow(total('coverage'), caps.coverage),
      perStandard: ledger
        .filter(row => row.coverage > 0)
        .map(row => ({
          standardId: row.standard_id,
          ...budgetWindow(row.coverage, perStandardCap(partner, kind, rows.activeRows.get(row.standard_id) ?? 0)),
        }))
        .sort((a, b) => b.used - a.used || (a.standardId < b.standardId ? -1 : 1)),
      returnedToday: rows.returned.get(kind) ?? 0,
    };
  });
  return { day, illuminance, passage };
}

export async function getBudgetStatus(env: Env, partner: Partner, now: number): Promise<BudgetStatus> {
  const day = utcDay(now);
  const results = await withPartnerTables(() => env.DB.batch(statusStatements(env, partner, day)));
  return buildStatus(partner, day, statusRows(results));
}

/**
 * What one UTC day did to the budgets, for the daily check: the crossings of a
 * past day, rather than "is full now", which would be news again every day.
 */
export async function getDayBudgets(
  env: Env, partner: Partner, day: string,
): Promise<{ before: BudgetStatus; after: BudgetStatus }> {
  const rows = statusRows(await withPartnerTables(() => env.DB.batch(statusStatements(env, partner, day))));
  const inCoverage = day >= partner.coverageSince;
  const before = rows.ledger.map(row => ({
    ...row,
    daily: 0,
    rolling: row.rolling - row.daily,
    coverage: row.coverage - (inCoverage ? row.daily : 0),
  }));
  return { before: buildStatus(partner, day, { ...rows, ledger: before }), after: buildStatus(partner, day, rows) };
}

/**
 * One record. It is written if the partner already has it, or if all four
 * budgets have room for its units; otherwise nothing is written and nothing is
 * returned, which is how the caller learns it is withheld.
 *
 * hits is 1 only on the row's first insert, so RETURNING hits tells a newly
 * charged record from a repeat. first_seen_day never moves: a repeat is free,
 * for good, and is never charged to a later day.
 *
 * INDEXED BY: left to itself SQLite sums over the partner's whole ledger, which
 * is never pruned, instead of over the days that count.
 */
const RESERVE_SQL = `
  INSERT INTO partner_disclosures
    (partner_id, kind, record_key, record_id, standard_id, units, source_code, first_seen_day, last_seen_day, hits)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, 1
  WHERE EXISTS (
      SELECT 1 FROM partner_disclosures WHERE partner_id = ?1 AND kind = ?2 AND record_key = ?3
    )
    OR (
      (?9 IS NULL OR ?6 + (
        SELECT COALESCE(SUM(units), 0) FROM partner_disclosures INDEXED BY idx_partner_disclosures_day
        WHERE partner_id = ?1 AND kind = ?2 AND first_seen_day = ?8) <= ?9)
      AND (?10 IS NULL OR ?6 + (
        SELECT COALESCE(SUM(units), 0) FROM partner_disclosures INDEXED BY idx_partner_disclosures_day
        WHERE partner_id = ?1 AND kind = ?2 AND first_seen_day >= ?11) <= ?10)
      AND (?12 IS NULL OR ?6 + (
        SELECT COALESCE(SUM(units), 0) FROM partner_disclosures
        WHERE partner_id = ?1 AND kind = ?2 AND first_seen_day >= ?13) <= ?12)
      AND (?14 IS NULL OR ?6 + (
        SELECT COALESCE(SUM(units), 0) FROM partner_disclosures
        WHERE partner_id = ?1 AND kind = ?2 AND standard_id = ?5 AND first_seen_day >= ?13) <= ?14)
    )
  ON CONFLICT (partner_id, kind, record_key) DO UPDATE SET
    hits = hits + 1, last_seen_day = MAX(last_seen_day, excluded.last_seen_day)
  RETURNING record_key, hits
`;

/**
 * Charge the ledger for what is about to be returned. Candidates are taken in
 * the order given, so when a budget runs out mid-list the best ranks win it.
 *
 * An empty list writes nothing but still reads the status, because meta.budget
 * is reported on a search without results too.
 */
export async function reserveDisclosures(
  env: Env, partner: Partner, candidates: readonly DisclosureCandidate[], now: number,
): Promise<ReservationResult> {
  const unique = [...new Map(candidates.map(c => [`${c.kind}:${c.recordKey}`, c])).values()];
  // A record of 0 or -1 units would be free, or refund the budget.
  if (unique.some(c => !Number.isInteger(c.units) || c.units < 1)) {
    throw new Error('disclosure units must be a positive integer');
  }
  if (unique.length === 0) {
    const status = await getBudgetStatus(env, partner, now);
    return {
      allowed: new Set(), newKeys: new Set(), newUnits: 0, withheld: new Set(), reason: null, refusals: [],
      before: status, after: status,
    };
  }

  const day = utcDay(now);
  const illuminated = [...new Set(unique.filter(c => c.kind === 'illuminance').map(c => c.standardId))];

  return withPartnerTables(async () => {
    // The size of a standard moves only when it is re-ingested, so this one
    // number may be read ahead of the transaction; the spending may not.
    const sizes = partner.illumPerStandardPct === null || illuminated.length === 0
      ? new Map<string, number>()
      : countsByStandard((await env.DB.prepare(`
          SELECT Standard AS standard_id, COUNT(*) AS n FROM applications
          WHERE +Active = 1 AND Standard IN (${illuminated.map(() => '?').join(', ')}) GROUP BY Standard
        `).bind(...illuminated).all<StandardCount>()).results);

    const planned = unique.map(candidate => ({
      candidate,
      caps: kindCaps(partner, candidate.kind),
      standardCap: perStandardCap(partner, candidate.kind, sizes.get(candidate.standardId) ?? 0),
    }));

    const results = await env.DB.batch<unknown>([
      ...statusStatements(env, partner, day, illuminated),
      ...planned.map(({ candidate: c, caps, standardCap }) => env.DB.prepare(RESERVE_SQL).bind(
        partner.id, c.kind, c.recordKey, c.recordId, c.standardId, c.units, c.sourceCode, day,
        caps.daily, caps.rolling30d, rollingStart(day), caps.coverage, partner.coverageSince, standardCap,
      )),
    ]);

    const rows = statusRows(results);
    const before = buildStatus(partner, day, rows);

    // The batch is one transaction, so the ledger after it is the ledger before
    // it plus what these statements report. Replaying them gives both `after`
    // and the budget each withheld record ran into, without another read.
    const ledger = rows.ledger.map(row => ({ ...row }));
    const allowed = new Set<string>();
    const newKeys = new Set<string>();
    const withheld = new Set<string>();
    let newUnits = 0;
    let reason: BudgetReason | null = null;
    const refusals = new Map<string, BudgetRefusal>();

    planned.forEach(({ candidate: c, caps, standardCap }, i) => {
      const written = results[STATUS_STATEMENTS + i].results[0] as { hits: number } | undefined;
      if (written) {
        allowed.add(c.recordKey);
        if (written.hits !== 1) return;
        newKeys.add(c.recordKey);
        newUnits += c.units;
        let row = ledger.find(r => r.kind === c.kind && r.standard_id === c.standardId);
        if (!row) {
          row = { kind: c.kind, standard_id: c.standardId, daily: 0, rolling: 0, coverage: 0 };
          ledger.push(row);
        }
        row.daily += c.units;
        row.rolling += c.units;
        if (day >= partner.coverageSince) row.coverage += c.units;
        return;
      }

      withheld.add(c.recordKey);
      const own = ledger.filter(r => r.kind === c.kind);
      const full = (cap: number | null, used: number) => cap !== null && used + c.units > cap;
      const sum = (column: 'rolling' | 'coverage', of = own) => of.reduce((n, r) => n + r[column], 0);
      // Longest-lasting first.
      const refusedBy: BudgetReason[] = [];
      if (full(caps.coverage, sum('coverage'))) refusedBy.push('coverage');
      if (full(standardCap, sum('coverage', own.filter(r => r.standard_id === c.standardId)))) refusedBy.push('per_standard');
      if (full(caps.rolling30d, sum('rolling'))) refusedBy.push('rolling_30d');
      if (full(caps.daily, own.reduce((n, r) => n + r.daily, 0))) refusedBy.push('daily');
      for (const budget of refusedBy) {
        refusals.set(`${c.kind}:${budget}:${c.standardId}`, { kind: c.kind, budget, standardId: c.standardId });
      }
      // One reason per response: that of the best-ranked withheld record and,
      // if several budgets refuse it, the one that lasts longest — "daily"
      // would promise that tomorrow helps.
      reason ??= refusedBy[0] ?? 'daily';
    });

    const after = buildStatus(partner, day, { ...rows, ledger });
    return { allowed, newKeys, newUnits, withheld, reason, refusals: [...refusals.values()], before, after };
  });
}

// ─── Logging and rollups ──────────────────────────────────────────────────────

const MAX_QUERY_CHARS = 200;
const MAX_USER_AGENT_CHARS = 120;
const MAX_FILTERS_CHARS = 1000;

/** By code point, so that an emoji is not cut into an invalid half. */
function clip(text: string | null, max: number): string | null {
  return text === null ? null : Array.from(text).slice(0, max).join('');
}

/** Whole or not at all: half a JSON object cannot be read back. */
function filtersJson(filters: Record<string, unknown> | null): string | null {
  if (!filters) return null;
  const json = JSON.stringify(filters);
  return json.length > MAX_FILTERS_CHARS ? '{"truncated":true}' : json;
}

interface UsageDelta {
  requests: number; errors: number; results: number; newRecords: number; newUnits: number; withheld: number;
}

function dailyUpsert(env: Env, partnerId: string, day: string, endpoint: string, d: UsageDelta): D1PreparedStatement {
  return env.DB.prepare(`
    INSERT INTO partner_usage_daily (partner_id, day, endpoint, requests, errors, results, new_records, new_units, withheld)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (partner_id, day, endpoint) DO UPDATE SET
      requests = requests + excluded.requests, errors = errors + excluded.errors,
      results = results + excluded.results, new_records = new_records + excluded.new_records,
      new_units = new_units + excluded.new_units, withheld = withheld + excluded.withheld
  `).bind(partnerId, day, endpoint, d.requests, d.errors, d.results, d.newRecords, d.newUnits, d.withheld);
}

/**
 * Request row + daily rollup + per-standard rollup, in one transaction so the
 * bill and the detail behind it agree. Never throws: the partner already has
 * the answer, and this runs in waitUntil.
 */
export async function logRequest(env: Env, entry: RequestLogEntry): Promise<void> {
  try {
    const day = utcDay(entry.ts);
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO partner_requests
          (id, ts, day, partner_id, key_id, endpoint, method, status, error_code, query, filters,
           results, new_units, withheld, ip, country, user_agent, end_user_hash, ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        entry.id, entry.ts, day, entry.partnerId, entry.keyId, entry.endpoint, entry.method, entry.status,
        entry.errorCode, clip(entry.query, MAX_QUERY_CHARS), filtersJson(entry.filters),
        entry.results, entry.newUnits, entry.withheld, entry.ip, entry.country,
        clip(entry.userAgent, MAX_USER_AGENT_CHARS), entry.endUserHash, Math.round(entry.ms),
      ),
      dailyUpsert(env, entry.partnerId, day, entry.endpoint, {
        requests: 1, errors: entry.status >= 400 ? 1 : 0,
        results: entry.results, newRecords: entry.newRecords, newUnits: entry.newUnits, withheld: entry.withheld,
      }),
      ...entry.perStandard.map(s => env.DB.prepare(`
        INSERT INTO partner_usage_standard_daily (partner_id, day, standard_id, kind, returns, new_records, new_units)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (partner_id, day, standard_id, kind) DO UPDATE SET
          returns = returns + excluded.returns, new_records = new_records + excluded.new_records,
          new_units = new_units + excluded.new_units
      `).bind(entry.partnerId, day, s.standardId, s.kind, s.returns, s.newRecords, s.newUnits)),
    ]);
  } catch (err) {
    console.error('partner_log_error', {
      partner: entry.partnerId, request: entry.id, detail: err instanceof Error ? err.message : 'unknown',
    });
  }
}

/**
 * A request refused before the quota was spent. Rollup only, one row per
 * partner, day and code, so a flood of bad keys cannot fill the database.
 * `count`: how many refusals this one write stands for, when the caller samples.
 */
export async function recordRejected(
  env: Env, partnerIdOrDash: string, endpoint: string, errorCode: PartnerErrorCode, now: number, count = 1,
): Promise<void> {
  try {
    await dailyUpsert(env, partnerIdOrDash, utcDay(now), `${REJECTED_ENDPOINT_PREFIX}${errorCode}`, {
      requests: 0, errors: count, results: 0, newRecords: 0, newUnits: 0, withheld: 0,
    }).run();
  } catch (err) {
    console.error('partner_rejected_log_error', {
      partner: partnerIdOrDash, endpoint, code: errorCode, detail: err instanceof Error ? err.message : 'unknown',
    });
  }
}

/** The last `days` UTC days, today included. */
export async function readUsage(env: Env, partnerId: string, days: number, now: number): Promise<UsageDTO> {
  const today = utcDay(now);
  const from = addDays(today, 1 - Math.max(1, Math.floor(days)));
  const totals = `SUM(requests) AS requests, SUM(errors) AS errors, SUM(results) AS results,
    SUM(new_records) AS new_records, SUM(withheld) AS withheld
    FROM partner_usage_daily WHERE partner_id = ? AND day BETWEEN ? AND ?`;
  const [byDay, byEndpoint] = await withPartnerTables(() => env.DB.batch<unknown>([
    env.DB.prepare(`SELECT day, ${totals} GROUP BY day ORDER BY day DESC`).bind(partnerId, from, today),
    env.DB.prepare(`SELECT endpoint, ${totals} GROUP BY endpoint
      ORDER BY SUM(requests) DESC, SUM(errors) DESC, endpoint`).bind(partnerId, from, today),
  ]));
  return {
    days: byDay.results as UsageDTO['days'],
    by_endpoint: byEndpoint.results as UsageDTO['by_endpoint'],
  };
}

// ─── Retention ────────────────────────────────────────────────────────────────

const REQUEST_RETENTION_DAYS = 90;
const PURGE_CHUNK = 5000;
/** Keeps one cron run finite; a larger backlog continues the next day. */
const PURGE_MAX_CHUNKS = 100;

/** `statement` deletes at most PURGE_CHUNK rows; D1 limits how long one may run. */
async function purgeInChunks(statement: D1PreparedStatement): Promise<number> {
  let total = 0;
  for (let i = 0; i < PURGE_MAX_CHUNKS; i++) {
    const { meta } = await statement.run();
    total += meta.changes;
    if (meta.changes < PURGE_CHUNK) break;
  }
  return total;
}

/** Cron. The rollups and the disclosure ledger are never purged. */
export async function purgeOldRequests(env: Env, now: number): Promise<{ requests: number; counters: number }> {
  return withPartnerTables(async () => {
    const requests = await purgeInChunks(env.DB.prepare(`
      DELETE FROM partner_requests WHERE id IN (SELECT id FROM partner_requests WHERE day < ? LIMIT ${PURGE_CHUNK})
    `).bind(addDays(utcDay(now), -REQUEST_RETENTION_DAYS)));
    const counters = await purgeInChunks(env.DB.prepare(`
      DELETE FROM partner_counters WHERE (partner_id, bucket) IN (
        SELECT partner_id, bucket FROM partner_counters WHERE expires_at < ? LIMIT ${PURGE_CHUNK})
    `).bind(now));
    return { requests, counters };
  });
}

// Fails the typecheck when a signature drifts from what the other modules expect.
const _contract: PartnerMeteringModule = {
  consumeRequest, reserveDisclosures, getBudgetStatus, getDayBudgets, logRequest, recordRejected, readUsage, readCounters,
  purgeOldRequests,
};
void _contract;
