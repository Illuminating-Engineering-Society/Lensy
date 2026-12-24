/**
 * The staff console's side of the IES Lens Partner API (contract §9):
 * onboard a partner, hand out and revoke keys, watch what each one takes, and
 * bill for it.
 *
 *   GET    /api/admin/partners                         list, with usage and budget state
 *   POST   /api/admin/partners                         create from a preset
 *   GET    /api/admin/partners/:id                     one partner, its keys and budgets
 *   PATCH  /api/admin/partners/:id                     limits, scopes, licence, contacts
 *   POST   /api/admin/partners/:id/suspend             { reason }
 *   POST   /api/admin/partners/:id/resume
 *   POST   /api/admin/partners/:id/keys                { label?, expires_in_days? } — token shown ONCE
 *   POST   /api/admin/partners/:id/keys/:keyId/revoke
 *   POST   /api/admin/partners/:id/coverage-reset      { reason }
 *   GET    /api/admin/partners/:id/usage?days=
 *   GET    /api/admin/partners/:id/requests?limit=
 *   GET    /api/admin/partners/:id/coverage
 *   GET    /api/admin/partners/:id/audit?limit=
 *   GET    /api/admin/partners/alerts?status=&partner_id=&limit=
 *   POST   /api/admin/partners/alerts/:id/ack
 *   GET    /api/admin/partners/statement.csv?month=YYYY-MM
 *
 * The dashboard's api() helper reloads the page on 401/403/503, so a business
 * error here is only ever 400, 404, 409 or 422. The gate (requireAdminAccess)
 * supplies the 401/403, including the same-origin check on cookie writes.
 *
 * Partners are serialized through toAdminPartner only: a raw row carries the
 * salt behind every opaque id that partner has been given.
 */

import { requireAdminAccess } from './session';
import { getSsoState } from '../lib/sso';
import { csvCell } from '../lib/collections.js';
import { describeAlert } from '../lib/partner-anomaly';
import { getBudgetStatus, readCounters, readUsage } from '../lib/partner-metering';
import {
  PartnerConflictError, PartnerValidationError, collectionNames, createKey, createPartner,
  excludedStandards, getPartner, listAudit, listKeys, listPartners, resetCoverage, resumePartner,
  revokeKey, suspendPartner, toAdminPartner, updatePartner,
} from '../lib/partner-store';
import type { CreatePartnerInput, PartnerPatch } from '../lib/partner-store';
import {
  UNKNOWN_PARTNER_ID, addDays, isMissingPartnerTable, utcDay,
} from '../lib/partner-types';
import type {
  BudgetWindow, DisclosureKind, KindBudgetStatus, Partner, PartnersAdminModule,
} from '../lib/partner-types';

const USAGE_DAYS_DEFAULT = 30;
const USAGE_DAYS_MAX = 365;
const REQUESTS_DEFAULT = 50;
const REQUESTS_MAX = 200;
const LIST_DEFAULT = 100;
const LIST_MAX = 500;
const KEY_DAYS_MAX = 3650;

/**
 * `now` defaults to the clock here, at the edge, and is passed down from there.
 */
export async function handlePartnersAdmin(
  request: Request, env: Env, url: URL, now: number = Math.floor(Date.now() / 1000),
): Promise<Response> {
  const denied = await requireAdminAccess(request, env);
  if (denied) return denied;

  try {
    return await route(request, env, url, now);
  } catch (err) {
    if (err instanceof PartnerValidationError) {
      return json({ error: err.message, code: 'validation', field: err.field }, 422);
    }
    if (err instanceof PartnerConflictError) {
      return json({ error: err.message, code: 'conflict', field: err.field }, 409);
    }
    if (err instanceof BadRequest) return json({ error: err.message, code: 'invalid_request' }, 400);
    if (isMissingPartnerTable(err)) {
      return json({
        error: 'Migration 0034_partner_api.sql has not been applied.',
        code: 'migration_required', migration_required: true,
      }, 409);
    }
    console.error('partner admin failed:', url.pathname, err instanceof Error ? err.message : String(err));
    return json({ error: 'Partner administration is unavailable. Check the Worker logs.', code: 'internal_error' }, 500);
  }
}

async function route(request: Request, env: Env, url: URL, now: number): Promise<Response> {
  // ['api', 'admin', 'partners', :id | 'alerts' | 'statement.csv', action, sub, subAction]
  const [, , , head, action, sub, subAction, ...rest] = url.pathname.split('/').filter(Boolean);
  const method = request.method;
  const get = method === 'GET';
  const post = method === 'POST';
  const notFound = () => json({ error: 'Not found', code: 'not_found' }, 404);
  if (rest.length) return notFound();

  if (!head) {
    if (get) return listView(env, now);
    return post ? createView(request, env, now) : notFound();
  }
  if (head === 'statement.csv') return get && !action ? statementCsv(env, url) : notFound();
  if (head === 'alerts') {
    if (get && !action) return alertsView(env, url);
    return post && action && sub === 'ack' && !subAction ? ackAlert(request, env, action, now) : notFound();
  }

  const partner = await getPartner(env, head);
  if (!partner) return json({ error: 'No such partner.', code: 'not_found' }, 404);

  if (!action) {
    if (get) return detailView(env, partner, now);
    return method === 'PATCH' ? patchView(request, env, partner, now) : notFound();
  }
  if (action === 'keys' && sub) {
    return post && subAction === 'revoke' ? revokeView(request, env, partner, sub, now) : notFound();
  }
  if (sub) return notFound();

  if (post) {
    switch (action) {
      case 'suspend': return suspendView(request, env, partner, now);
      case 'resume': return resumeView(request, env, partner, now);
      case 'keys': return issueKey(request, env, partner, now);
      case 'coverage-reset': return resetView(request, env, partner, now);
      default: return notFound();
    }
  }
  if (get) {
    switch (action) {
      case 'usage': return usageView(env, url, partner, now);
      case 'requests': return requestsView(env, url, partner);
      case 'coverage': return coverageView(env, partner, now);
      case 'audit':
        return json({ audit: await listAudit(env, partner.id, intParam(url, 'limit', LIST_DEFAULT, LIST_MAX)) });
      default: return notFound();
    }
  }
  return notFound();
}

// ── list and detail ─────────────────────────────────────────────────────────

/** Whole percent, rounded down so 79.9 % never reads as the 80 % alert line. null = unlimited. */
function usedPct({ used, cap }: BudgetWindow): number | null {
  if (cap === null) return null;
  return cap > 0 ? Math.floor((used * 100) / cap) : 100;
}

const budgetPct = (k: KindBudgetStatus) => ({
  daily: usedPct(k.daily), rolling30d: usedPct(k.rolling30d), coverage: usedPct(k.coverage),
});

async function listView(env: Env, now: number): Promise<Response> {
  const today = utcDay(now);
  // These routes work while the public API is dark; the tab says which it is.
  const apiEnabled = env.PARTNER_API === 'on';
  try {
    const partners = await listPartners(env);
    const [usage, keys, calls, alerts] = await env.DB.batch<Record<string, unknown>>([
      env.DB.prepare(
        `SELECT partner_id, SUM(CASE WHEN day = ?1 THEN requests ELSE 0 END) AS today, SUM(requests) AS month
         FROM partner_usage_daily WHERE day >= ?2 AND day <= ?1 GROUP BY partner_id`,
      ).bind(today, `${today.slice(0, 7)}-01`),
      env.DB.prepare(
        `SELECT partner_id, COUNT(*) AS n FROM partner_keys
         WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?) GROUP BY partner_id`,
      ).bind(now),
      // One index lookup per partner; GROUP BY would read the whole request log.
      env.DB.prepare(
        `SELECT id AS partner_id, (SELECT MAX(ts) FROM partner_requests r WHERE r.partner_id = p.id) AS ts
         FROM partners p`,
      ),
      env.DB.prepare(
        'SELECT partner_id, COUNT(*) AS n FROM partner_alerts WHERE acknowledged_at IS NULL GROUP BY partner_id',
      ),
    ]);
    const index = (result: D1Result<Record<string, unknown>>) =>
      new Map(result.results.map(row => [String(row.partner_id), row]));
    const [usageBy, keysBy, callsBy, alertsBy] = [usage, keys, calls, alerts].map(index);

    const rows = await Promise.all(partners.map(async partner => {
      const budgets = await getBudgetStatus(env, partner, now);
      return {
        ...toAdminPartner(partner),
        requestsToday: Number(usageBy.get(partner.id)?.today ?? 0),
        requestsMonth: Number(usageBy.get(partner.id)?.month ?? 0),
        budgetPct: { illuminance: budgetPct(budgets.illuminance), passage: budgetPct(budgets.passage) },
        activeKeys: Number(keysBy.get(partner.id)?.n ?? 0),
        lastCallAt: (callsBy.get(partner.id)?.ts as number | null | undefined) ?? null,
        openAlerts: Number(alertsBy.get(partner.id)?.n ?? 0),
      };
    }));
    return json({
      apiEnabled,
      partners: rows,
      // Alerts about callers no partner could be matched to have no row to sit on.
      unidentifiedAlerts: Number(alertsBy.get(UNKNOWN_PARTNER_ID)?.n ?? 0),
    });
  } catch (err) {
    // The tab must load before the migration is run, and say why it is empty.
    if (isMissingPartnerTable(err)) return json({ migration_required: true, apiEnabled, partners: [] });
    throw err;
  }
}

async function detailView(env: Env, partner: Partner, now: number): Promise<Response> {
  const [keys, budgets, counters] = await Promise.all([
    listKeys(env, partner.id),
    getBudgetStatus(env, partner, now),
    readCounters(env, partner, now),
  ]);
  return json({ partner: toAdminPartner(partner), keys, budgets, counters });
}

// ── create and change ───────────────────────────────────────────────────────

interface Catalogue {
  /** lower-cased id → stored id and status */
  standards: Map<string, { id: string; status: string | null }>;
  /** lower-cased name → stored spelling */
  collections: Map<string, string>;
}

async function loadCatalogue(env: Env): Promise<Catalogue> {
  const { results } = await env.DB.prepare('SELECT id, status, collection FROM standards')
    .all<{ id: string; status: string | null; collection: string | null }>();
  const catalogue: Catalogue = { standards: new Map(), collections: new Map() };
  for (const row of results) {
    catalogue.standards.set(row.id.toLowerCase(), { id: row.id, status: row.status });
    for (const name of collectionNames(row.collection)) catalogue.collections.set(name.toLowerCase(), name);
  }
  return catalogue;
}

/**
 * A licence entry that matches nothing is not an error anyone would notice: the
 * partner just gets 403s. So ids and collections must exist, and are stored in
 * the catalogue's own spelling. Anything that is not a list of text is left for
 * the store's validation to refuse.
 */
async function checkLicence(env: Env, input: Record<string, unknown>): Promise<string[]> {
  const ids = input.standardsAllowlist;
  const names = input.collections;
  const warnings: string[] = [];
  if (!Array.isArray(ids) && !Array.isArray(names)) return warnings;
  const catalogue = await loadCatalogue(env);
  const excluded = excludedStandards(env);

  const known = <T>(field: string, what: string, entries: unknown[], lookup: Map<string, T>): T[] =>
    entries.map(entry => {
      const found = typeof entry === 'string' ? lookup.get(entry.trim().toLowerCase()) : undefined;
      if (found === undefined) {
        throw new PartnerValidationError(field, `"${String(entry).slice(0, 60)}" is not a known ${what}.`);
      }
      return found;
    });

  if (Array.isArray(ids)) {
    const found = known('standardsAllowlist', 'standard id', ids, catalogue.standards);
    input.standardsAllowlist = found.map(s => s.id);
    for (const s of found) {
      if (s.status !== 'Active') warnings.push(`${s.id} is not a current standard and will not be served.`);
      else if (excluded.has(s.id.toLowerCase())) warnings.push(`${s.id} is excluded from the Partner API and will not be served.`);
    }
  }
  if (Array.isArray(names)) input.collections = known('collections', 'collection', names, catalogue.collections);

  const empty = (v: unknown) => Array.isArray(v) && v.length === 0;
  if (empty(ids) || empty(names)) {
    warnings.push('An empty licence list licenses nothing from that list; use null for no restriction.');
  }
  return warnings;
}

const emailDomain = (email: string | null): string => (email ? email.slice(email.lastIndexOf('@') + 1).toLowerCase() : '');

/** Budgets are per partner record, so one company signed up twice gets two. */
async function domainWarnings(env: Env, partner: Partner): Promise<string[]> {
  const domain = emailDomain(partner.contactEmail);
  if (!domain) return [];
  const others = (await listPartners(env))
    .filter(p => p.id !== partner.id && emailDomain(p.contactEmail) === domain);
  if (!others.length) return [];
  return [
    `Contact email domain ${domain} is also used by: ${others.map(p => p.name).join(', ')}. `
    + 'Each partner record gets its own budgets; confirm these are independent customers.',
  ];
}

async function createView(request: Request, env: Env, now: number): Promise<Response> {
  const body = await readBody(request);
  const actor = await actorOf(request, env);
  const warnings = await checkLicence(env, body);
  const partner = await createPartner(env, body as unknown as CreatePartnerInput, actor, now);
  warnings.push(...await domainWarnings(env, partner));
  return json({ partner: toAdminPartner(partner), warnings }, 201);
}

async function patchView(request: Request, env: Env, current: Partner, now: number): Promise<Response> {
  const body = await readBody(request);
  const actor = await actorOf(request, env);
  const warnings = await checkLicence(env, body);
  // The store refuses any field outside PartnerPatch and audits from → to.
  const partner = await updatePartner(env, current.id, body as PartnerPatch, actor, now);
  if (!partner) return json({ error: 'No such partner.', code: 'not_found' }, 404);
  if (body.contactEmail !== undefined) warnings.push(...await domainWarnings(env, partner));
  return json({ partner: toAdminPartner(partner), warnings });
}

// ── access ──────────────────────────────────────────────────────────────────

/** `changed: false` = already in that state; the first suspension's reason stands. */
async function suspendView(request: Request, env: Env, current: Partner, now: number): Promise<Response> {
  const body = await readBody(request, ['reason']);
  const partner = await suspendPartner(env, current.id, body.reason as string, await actorOf(request, env), now);
  return json({ partner: toAdminPartner(partner!), changed: current.status === 'active' });
}

async function resumeView(request: Request, env: Env, current: Partner, now: number): Promise<Response> {
  const partner = await resumePartner(env, current.id, await actorOf(request, env), now);
  return json({ partner: toAdminPartner(partner!), changed: current.status === 'suspended' });
}

async function resetView(request: Request, env: Env, current: Partner, now: number): Promise<Response> {
  const body = await readBody(request, ['reason']);
  const partner = await resetCoverage(env, current.id, body.reason as string, await actorOf(request, env), now);
  return json({ partner: toAdminPartner(partner!) });
}

/** The only response that ever carries a token: it is not stored, logged or repeatable. */
async function issueKey(request: Request, env: Env, partner: Partner, now: number): Promise<Response> {
  const body = await readBody(request, ['label', 'expires_in_days']);
  const days = body.expires_in_days ?? null;
  if (days !== null && !(typeof days === 'number' && Number.isInteger(days) && days >= 1 && days <= KEY_DAYS_MAX)) {
    throw new PartnerValidationError('expires_in_days', `expires_in_days must be a whole number from 1 to ${KEY_DAYS_MAX}.`);
  }
  const issued = await createKey(env, partner.id, {
    label: body.label as string | null | undefined,
    expiresAt: days === null ? null : now + days * 86400,
  }, await actorOf(request, env), now);
  return json({ key: issued!.key, token: issued!.token }, 201);
}

async function revokeView(request: Request, env: Env, partner: Partner, keyId: string, now: number): Promise<Response> {
  const key = await revokeKey(env, partner.id, keyId, await actorOf(request, env), now);
  return key ? json({ key }) : json({ error: 'This partner has no such key.', code: 'not_found' }, 404);
}

// ── monitoring ──────────────────────────────────────────────────────────────

async function usageView(env: Env, url: URL, partner: Partner, now: number): Promise<Response> {
  const days = intParam(url, 'days', USAGE_DAYS_DEFAULT, USAGE_DAYS_MAX);
  const today = utcDay(now);
  const [usage, byStandard] = await Promise.all([
    readUsage(env, partner.id, days, now),
    env.DB.prepare(
      `SELECT standard_id, kind, SUM(returns) AS returns, SUM(new_records) AS new_records
       FROM partner_usage_standard_daily WHERE partner_id = ? AND day BETWEEN ? AND ?
       GROUP BY standard_id, kind ORDER BY SUM(returns) DESC, standard_id, kind`,
    ).bind(partner.id, addDays(today, 1 - days), today).all(),
  ]);
  return json({ ...usage, by_standard: byStandard.results });
}

async function requestsView(env: Env, url: URL, partner: Partner): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT id, ts, key_id, endpoint, method, status, error_code, query, filters, results, new_units,
            withheld, ip, country, user_agent, end_user_hash, ms
     FROM partner_requests WHERE partner_id = ? ORDER BY ts DESC, id LIMIT ?`,
  ).bind(partner.id, intParam(url, 'limit', REQUESTS_DEFAULT, REQUESTS_MAX)).all<Record<string, unknown>>();
  return json({ requests: results.map(r => ({ ...r, filters: parseJson(r.filters) })) });
}

/** How much of each standard this partner now holds, against its size and its cap. */
async function coverageView(env: Env, partner: Partner, now: number): Promise<Response> {
  const [budgets, sizes] = await Promise.all([
    getBudgetStatus(env, partner, now),
    env.DB.prepare(
      `SELECT Standard AS standard_id, COUNT(*) AS n FROM applications
       WHERE +Active = 1 AND Standard IN (
         SELECT standard_id FROM partner_disclosures WHERE partner_id = ? AND first_seen_day >= ?)
       GROUP BY Standard`,
    ).bind(partner.id, partner.coverageSince).all<{ standard_id: string; n: number }>(),
  ]);
  const rowsOf = new Map(sizes.results.map(r => [r.standard_id, r.n]));
  const kind = (k: KindBudgetStatus) => ({
    total: k.coverage,
    standards: k.perStandard.map(s => ({ ...s, activeRows: rowsOf.get(s.standardId) ?? 0 })),
  });
  return json({
    coverageSince: partner.coverageSince,
    illuminance: kind(budgets.illuminance),
    passage: kind(budgets.passage),
  });
}

// ── alerts ──────────────────────────────────────────────────────────────────

const ALERT_SELECT = `
  SELECT a.id, a.partner_id, p.name AS partner_name, a.day, a.kind, a.severity, a.detail,
         a.created_at, a.acknowledged_at, a.acknowledged_by
  FROM partner_alerts a LEFT JOIN partners p ON p.id = a.partner_id`;

function alertOf(row: Record<string, unknown>) {
  const detail = parseJson(row.detail);
  return {
    id: Number(row.id),
    partnerId: String(row.partner_id),
    partnerName: row.partner_name ?? (row.partner_id === UNKNOWN_PARTNER_ID ? 'Unidentified callers' : null),
    day: String(row.day),
    kind: String(row.kind),
    severity: String(row.severity),
    detail,
    createdAt: Number(row.created_at),
    acknowledgedAt: row.acknowledged_at ?? null,
    acknowledgedBy: row.acknowledged_by ?? null,
    ...describeAlert({ kind: String(row.kind), detail }),
  };
}

async function alertsView(env: Env, url: URL): Promise<Response> {
  const open = url.searchParams.get('status') === 'open';
  const partnerId = url.searchParams.get('partner_id') || null;
  try {
    const { results } = await env.DB.prepare(
      `${ALERT_SELECT}
       WHERE (?1 = 0 OR a.acknowledged_at IS NULL) AND (?2 IS NULL OR a.partner_id = ?2)
       ORDER BY a.created_at DESC, a.id DESC LIMIT ?3`,
    ).bind(open ? 1 : 0, partnerId, intParam(url, 'limit', LIST_DEFAULT, LIST_MAX)).all<Record<string, unknown>>();
    return json({ alerts: results.map(alertOf) });
  } catch (err) {
    if (isMissingPartnerTable(err)) return json({ migration_required: true, alerts: [] });
    throw err;
  }
}

/** Acknowledging twice keeps who did it first. */
async function ackAlert(request: Request, env: Env, rawId: string, now: number): Promise<Response> {
  const id = /^\d+$/.test(rawId) ? Number(rawId) : 0;
  const actor = await actorOf(request, env);
  // Audit first: the update is what stops the condition holding.
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO partner_audit (ts, actor, partner_id, action, detail)
       SELECT ?, ?, partner_id, 'alert.ack', json_object('alert_id', id, 'kind', kind, 'day', day)
       FROM partner_alerts WHERE id = ? AND acknowledged_at IS NULL`,
    ).bind(now, actor, id),
    env.DB.prepare(
      'UPDATE partner_alerts SET acknowledged_at = ?, acknowledged_by = ? WHERE id = ? AND acknowledged_at IS NULL',
    ).bind(now, actor, id),
  ]);
  const row = await env.DB.prepare(`${ALERT_SELECT} WHERE a.id = ?`).bind(id).first<Record<string, unknown>>();
  return row ? json({ alert: alertOf(row) }) : json({ error: 'No such alert.', code: 'not_found' }, 404);
}

// ── billing statement ───────────────────────────────────────────────────────

const STATEMENT_COLUMNS = [
  'partner', 'partner_id', 'agreement_ref', 'period', 'requests', 'requests_by_endpoint', 'errors',
  'illuminance_new_records', 'illuminance_new_units', 'illuminance_repeat_records',
  'passage_new_records', 'passage_new_units', 'passage_repeat_records', 'withheld',
  'illuminance_coverage_units', 'illuminance_coverage_cap', 'illuminance_coverage_pct',
  'suspensions', 'suspension_detail',
];

type Loose = Record<string, unknown>;

function group(rows: Loose[]): Map<string, Loose[]> {
  const by = new Map<string, Loose[]>();
  for (const row of rows) {
    const id = String(row.partner_id);
    if (!by.has(id)) by.set(id, []);
    by.get(id)!.push(row);
  }
  return by;
}

async function statementCsv(env: Env, url: URL): Promise<Response> {
  const month = url.searchParams.get('month') ?? '';
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new BadRequest('month is required, as YYYY-MM.');
  const first = `${month}-01`;
  // Day 1 plus 31 days always lands in the next month.
  const next = `${addDays(first, 31).slice(0, 7)}-01`;
  const last = addDays(next, -1);
  const start = Date.parse(`${first}T00:00:00Z`) / 1000;
  const end = Date.parse(`${next}T00:00:00Z`) / 1000;

  const partners = (await listPartners(env)).filter(p => p.createdAt < end);
  const [usage, returns, fresh, ledger, audit] = await env.DB.batch<Loose>([
    env.DB.prepare(
      `SELECT partner_id, endpoint, SUM(requests) AS requests, SUM(errors) AS errors, SUM(withheld) AS withheld
       FROM partner_usage_daily WHERE day BETWEEN ? AND ? GROUP BY partner_id, endpoint ORDER BY endpoint`,
    ).bind(first, last),
    env.DB.prepare(
      `SELECT partner_id, kind, SUM(returns) AS returns FROM partner_usage_standard_daily
       WHERE day BETWEEN ? AND ? GROUP BY partner_id, kind`,
    ).bind(first, last),
    env.DB.prepare(
      `SELECT partner_id, kind, COUNT(*) AS records, SUM(units) AS units FROM partner_disclosures
       WHERE first_seen_day BETWEEN ? AND ? GROUP BY partner_id, kind`,
    ).bind(first, last),
    env.DB.prepare(
      `SELECT partner_id, first_seen_day AS day, SUM(units) AS units FROM partner_disclosures
       WHERE kind = 'illuminance' AND first_seen_day <= ? GROUP BY partner_id, first_seen_day`,
    ).bind(last),
    // Suspensions inside the month, and coverage resets made after it began.
    env.DB.prepare(
      `SELECT partner_id, ts, actor, action, detail FROM partner_audit
       WHERE action IN ('partner.suspend', 'partner.coverage_reset') AND ts >= ? ORDER BY id`,
    ).bind(start),
  ]);
  const [usageBy, returnsBy, freshBy, ledgerBy, auditBy] =
    [usage, returns, fresh, ledger, audit].map(r => group(r.results));

  const sum = (rows: Loose[], column: string) => rows.reduce((n, r) => n + Number(r[column] ?? 0), 0);

  const lines = partners.map(partner => {
    const used = usageBy.get(partner.id) ?? [];
    const events = auditBy.get(partner.id) ?? [];
    const kind = (k: DisclosureKind) => {
      const ofKind = (rows: Map<string, Loose[]>) => (rows.get(partner.id) ?? []).filter(r => r.kind === k);
      const records = sum(ofKind(freshBy), 'records');
      return {
        records,
        units: sum(ofKind(freshBy), 'units'),
        // Logging is deferred and can lose a row, so never report a negative.
        repeats: Math.max(0, sum(ofKind(returnsBy), 'returns') - records),
      };
    };
    const illuminance = kind('illuminance');
    const passage = kind('passage');

    // A reset made after the month must not shrink that month's figure: the
    // first such reset recorded the start date that was in force until then.
    const laterReset = events.find(e => e.action === 'partner.coverage_reset' && Number(e.ts) >= end);
    const since = (laterReset ? (parseJson(laterReset.detail) as { from?: string } | null)?.from : undefined)
      ?? partner.coverageSince;
    const coverage = sum((ledgerBy.get(partner.id) ?? []).filter(r => String(r.day) >= since), 'units');
    const cap = partner.illumCoverageCap;

    const suspensions = events.filter(e => e.action === 'partner.suspend' && Number(e.ts) < end);
    const cells: Record<string, unknown> = {
      partner: partner.name,
      partner_id: partner.id,
      agreement_ref: partner.agreementRef,
      period: month,
      requests: sum(used, 'requests'),
      requests_by_endpoint: used.filter(r => Number(r.requests) > 0)
        .map(r => `${String(r.endpoint)}: ${Number(r.requests)}`).join('; '),
      errors: sum(used, 'errors'),
      illuminance_new_records: illuminance.records,
      illuminance_new_units: illuminance.units,
      illuminance_repeat_records: illuminance.repeats,
      passage_new_records: passage.records,
      passage_new_units: passage.units,
      passage_repeat_records: passage.repeats,
      withheld: sum(used, 'withheld'),
      illuminance_coverage_units: coverage,
      // The cap in force today: past caps are in the audit trail, not here.
      illuminance_coverage_cap: cap ?? 'unlimited',
      illuminance_coverage_pct: cap === null || cap <= 0 ? '' : Math.floor((coverage * 100) / cap),
      suspensions: suspensions.length,
      suspension_detail: suspensions.map(e =>
        `${utcDay(Number(e.ts))} by ${String(e.actor)}: ${(parseJson(e.detail) as { reason?: string } | null)?.reason ?? ''}`,
      ).join('; '),
    };
    // csvCell quotes and defuses formulas: names and reasons are free text.
    return STATEMENT_COLUMNS.map(c => csvCell(cells[c])).join(',');
  });

  return new Response([STATEMENT_COLUMNS.join(','), ...lines].join('\r\n'), {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="lens-partner-statement-${month}.csv"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

// ── small helpers ───────────────────────────────────────────────────────────

/** A request that cannot be read at all, as opposed to a value that is refused. */
class BadRequest extends Error {}

/** An empty body is {}. `allowed` refuses a misspelt field rather than ignoring it. */
async function readBody(request: Request, allowed?: readonly string[]): Promise<Record<string, unknown>> {
  const raw = await request.text();
  let body: unknown = {};
  if (raw.trim()) {
    try { body = JSON.parse(raw); } catch { throw new BadRequest('The request body is not valid JSON.'); }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequest('Send a JSON object.');
  const extra = allowed && Object.keys(body).find(k => !allowed.includes(k));
  if (extra) throw new BadRequest(`Unknown field: ${extra.slice(0, 60)}`);
  return body as Record<string, unknown>;
}

/**
 * Who goes in the audit trail. A request with an Authorization header was
 * admitted on that header (requireAdminAccess), so a cookie beside it does not
 * name the actor.
 */
async function actorOf(request: Request, env: Env): Promise<string> {
  if (request.headers.get('authorization')) return 'staff-bearer';
  const sso = await getSsoState(request, env);
  return sso.state === 'ok' ? sso.user.email : 'staff-bearer';
}

/** A positive whole number, clamped; anything else is the default. */
function intParam(url: URL, name: string, fallback: number, max: number): number {
  const n = parseInt(url.searchParams.get(name) ?? '', 10);
  return Number.isFinite(n) && n > 0 ? Math.min(max, n) : fallback;
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return null;
  try { return JSON.parse(value); } catch { return null; }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

const _contract: PartnersAdminModule = { handlePartnersAdmin };
void _contract;
