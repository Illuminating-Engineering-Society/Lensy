/**
 * Shared vocabulary of the IES Lens Partner API (/api/partner/v1).
 *
 * Everything two partner modules have to agree on lives here: the scopes, the
 * stored partner, the presets, the wire DTOs, the error codes, and — at the end,
 * under MODULE CONTRACTS — the exact signatures of the modules themselves.
 *
 * Two naming rules, so a leak is visible in review:
 *   - camelCase = internal. Never serialized to a partner.
 *   - `…DTO`, snake_case = the wire. Built field by field from an allowlist,
 *     never by spreading an internal object.
 *
 * Every time is epoch SECONDS, passed in as `now`; nothing here reads the clock.
 */

// ─── Scopes (data groups) ─────────────────────────────────────────────────────

export type PartnerScope = 'catalog' | 'outline' | 'definitions' | 'illuminance' | 'passages';

export const ALL_SCOPES: readonly PartnerScope[] = [
  'catalog', 'outline', 'definitions', 'illuminance', 'passages',
];

// ─── Partners and keys ────────────────────────────────────────────────────────

export type PartnerStatus = 'active' | 'suspended';
export type PartnerPreset = 'evaluation' | 'standard' | 'enterprise' | 'custom';

/** The numbers a preset sets. A null BUDGET is unlimited; a quota is never null. */
export interface PartnerLimits {
  ratePerMinute: number;
  dailyRequests: number;
  monthlyRequests: number;
  illumDailyNew: number | null;
  illum30dNew: number | null;
  illumCoverageCap: number | null;
  /** Percent of the standard's Active rows, floored at PER_STANDARD_FLOOR_UNITS. */
  illumPerStandardPct: number | null;
  passageDailyNew: number | null;
  passage30dNew: number | null;
  passageCoverageCap: number | null;
  passagePerStandard: number | null;
  snippetChars: number;
}

/** A small standard still discloses this many units before its % cap applies. */
export const PER_STANDARD_FLOOR_UNITS = 10;

export const PRESETS: Readonly<Record<Exclude<PartnerPreset, 'custom'>, Readonly<PartnerLimits>>> = {
  evaluation: {
    ratePerMinute: 20, dailyRequests: 300, monthlyRequests: 3000,
    illumDailyNew: 15, illum30dNew: 60, illumCoverageCap: 100, illumPerStandardPct: 20,
    passageDailyNew: 20, passage30dNew: 100, passageCoverageCap: 200, passagePerStandard: 10,
    snippetChars: 200,
  },
  standard: {
    ratePerMinute: 60, dailyRequests: 2000, monthlyRequests: 30000,
    illumDailyNew: 40, illum30dNew: 250, illumCoverageCap: 400, illumPerStandardPct: 35,
    passageDailyNew: 60, passage30dNew: 400, passageCoverageCap: 1500, passagePerStandard: 25,
    snippetChars: 280,
  },
  enterprise: {
    ratePerMinute: 120, dailyRequests: 10000, monthlyRequests: 200000,
    illumDailyNew: 100, illum30dNew: 600, illumCoverageCap: 1000, illumPerStandardPct: 60,
    passageDailyNew: 150, passage30dNew: 1200, passageCoverageCap: 5000, passagePerStandard: 60,
    snippetChars: 400,
  },
};

/** One `partners` row. INTERNAL: carries idSalt, which must never be serialized. */
export interface Partner extends PartnerLimits {
  id: string;
  name: string;
  slug: string;
  contactName: string | null;
  contactEmail: string | null;
  status: PartnerStatus;
  preset: PartnerPreset;
  scopes: PartnerScope[];
  /** Licensed standard ids as staff entered them; null = not restricted by id. */
  standardsAllowlist: string[] | null;
  /** Licensed collection names; null = not restricted by collection. */
  collections: string[] | null;
  /** CIDR entries; null or [] = any address. */
  ipAllowlist: string[] | null;
  idSalt: string;
  cacheTtlHours: number;
  termsVersion: string | null;
  /** YYYY-MM-DD, UTC. Coverage and per-standard caps count from this day, inclusive. */
  coverageSince: string;
  autoSuspend: boolean;
  agreementRef: string | null;
  agreementEnds: string | null;
  notes: string | null;
  createdAt: number;
  createdBy: string | null;
  updatedAt: number;
  updatedBy: string | null;
  suspendedAt: number | null;
  suspendedBy: string | null;
  suspendedReason: string | null;
}

/** What the admin API may return: everything but the salt. */
export type AdminPartner = Omit<Partner, 'idSalt'>;

/** One `partner_keys` row. key_hash is deliberately absent: nothing needs it. */
export interface PartnerKey {
  id: string;
  partnerId: string;
  label: string | null;
  last4: string;
  status: 'active' | 'revoked';
  createdAt: number;
  createdBy: string | null;
  expiresAt: number | null;
  revokedAt: number | null;
  revokedBy: string | null;
  lastUsedAt: number | null;
  lastUsedIp: string | null;
}

export interface PartnerAuditEntry {
  id: number;
  ts: number;
  actor: string;
  partnerId: string;
  action: string;
  detail: unknown;
}

/**
 * Who is calling, and what they may see.
 *
 * `licensed` is resolved EAGERLY by authenticatePartner — plain data, no async
 * accessor for a caller to forget to await. It costs a D1 read only for a
 * partner with an allowlist or collections.
 *
 * `licensed === 'all'` is NOT "every row": deprecated and globally excluded
 * standards are still out. Decide with isEntitledStandard(ctx, row) or
 * isStandardLicensed(env, partner, id) in partner-store.ts, never by reading
 * this field directly.
 */
export interface PartnerContext {
  partner: Partner;
  key: PartnerKey;
  licensed: 'all' | ReadonlySet<string>;
  /** PARTNER_API_EXCLUDED_STANDARDS, lower-cased. */
  excluded: ReadonlySet<string>;
}

export type StandardLicence = 'ok' | 'not_licensed' | 'superseded' | 'unknown';

// ─── Bounded disclosure ───────────────────────────────────────────────────────

export type DisclosureKind = 'illuminance' | 'passage';
export const DISCLOSURE_KINDS: readonly DisclosureKind[] = ['illuminance', 'passage'];

/** One record about to be returned, before the ledger has agreed to it. */
export interface DisclosureCandidate {
  kind: DisclosureKind;
  /** Hash of the content (contract §3) — the ledger key. */
  recordKey: string;
  /** opaqueRecordId(partner.idSalt, kind, recordKey) — what the partner sees. */
  recordId: string;
  standardId: string;
  /** 2 for a merged lower/upper limit pair, otherwise 1. */
  units: number;
  /** applications.code, for staff tracing. Never on the wire. */
  sourceCode: string | null;
}

export type BudgetReason = 'daily' | 'rolling_30d' | 'coverage' | 'per_standard';

/** cap/remaining null = unlimited. remaining is never negative. */
export interface BudgetWindow {
  used: number;
  cap: number | null;
  remaining: number | null;
}

export interface StandardBudget extends BudgetWindow {
  standardId: string;
}

export interface KindBudgetStatus {
  /** New units first seen today (UTC). */
  daily: BudgetWindow;
  /** New units over the last 30 UTC days, today included: first_seen_day >= addDays(today, -29). */
  rolling30d: BudgetWindow;
  /** New units with first_seen_day >= partner.coverageSince. */
  coverage: BudgetWindow;
  /** Standards disclosed from since coverageSince, most used first. */
  perStandard: StandardBudget[];
  /**
   * Records returned today, new or repeat, from partner_usage_standard_daily —
   * the denominator of the high_novelty alert. Logging is deferred, so it can
   * trail by the requests in flight.
   */
  returnedToday: number;
}

export type BudgetStatus = { day: string } & Record<DisclosureKind, KindBudgetStatus>;

/** A budget without room for a record, which can happen below its cap: a limit pair is 2 units. */
export interface BudgetRefusal {
  kind: DisclosureKind;
  budget: BudgetReason;
  standardId: string;
}

export interface ReservationResult {
  /** recordKeys that may be returned: known already, or newly charged. */
  allowed: ReadonlySet<string>;
  /** The subset of `allowed` charged by THIS request. */
  newKeys: ReadonlySet<string>;
  /** Units charged by this request (a merged pair is 2). */
  newUnits: number;
  /** recordKeys to replace with a {rank, withheld:true} placeholder. */
  withheld: ReadonlySet<string>;
  /** Why something was withheld; null when nothing was. */
  reason: BudgetReason | null;
  /** EVERY budget that refused a record, where `reason` names one; for evaluateInlineAlerts. */
  refusals: readonly BudgetRefusal[];
  /** Read around the reservation, for meta.budget and evaluateInlineAlerts. */
  before: BudgetStatus;
  after: BudgetStatus;
}

// ─── Request quotas ───────────────────────────────────────────────────────────

export interface QuotaWindow {
  used: number;
  limit: number;
  remaining: number;
  /** Epoch seconds at which this window starts over. */
  resetAt: number;
}

export interface CounterSnapshot {
  minute: QuotaWindow;
  day: QuotaWindow;
  month: QuotaWindow;
}

export type QuotaResult =
  | { allowed: true; counters: CounterSnapshot }
  | {
      allowed: false;
      code: 'rate_limited' | 'daily_quota_exceeded' | 'monthly_quota_exceeded';
      /** Seconds until the exhausted window resets, at least 1 (Retry-After). */
      retryAfter: number;
      counters: CounterSnapshot;
    };

// ─── Monitoring ───────────────────────────────────────────────────────────────

/** Rows and results of one standard inside one request, for the per-standard rollup. */
export interface StandardUsage {
  standardId: string;
  kind: DisclosureKind;
  /** Records actually returned (withheld ones do not count). */
  returns: number;
  /** Records charged by this request; a limit pair is ONE record of 2 units. */
  newRecords: number;
  newUnits: number;
}

/** One request that passed authentication and quota. logRequest truncates the free text. */
export interface RequestLogEntry {
  /** The X-Request-Id of the response. */
  id: string;
  ts: number;
  partnerId: string;
  keyId: string;
  /** Route template, never the raw path: "GET /standards/{standard_id}". */
  endpoint: string;
  method: string;
  status: number;
  errorCode: PartnerErrorCode | null;
  query: string | null;
  filters: Record<string, unknown> | null;
  results: number;
  newRecords: number;
  newUnits: number;
  withheld: number;
  ip: string | null;
  country: string | null;
  userAgent: string | null;
  /** hashEndUser(partner.idSalt, X-End-User) — never the raw header. */
  endUserHash: string | null;
  ms: number;
  perStandard: StandardUsage[];
}

/** partner_id of refusals that name no known partner. */
export const UNKNOWN_PARTNER_ID = '-';

/**
 * recordRejected() rolls refusals up under endpoint `rejected:<error code>`
 * with requests = 0 and errors = 1. The code has to be in the key because the
 * daily checks count auth failures and quota refusals from this table, and
 * requests stays 0 so that SUM(requests) is the billable number everywhere.
 */
export const REJECTED_ENDPOINT_PREFIX = 'rejected:';

export type AlertSeverity = 'info' | 'warn' | 'critical';

/**
 * Alerts are deduplicated on (partner, day, kind), so a kind that exists for
 * both data groups carries the group: with a bare 'standard_cap_reached', a
 * passage alert in the morning would swallow the critical illuminance one in
 * the afternoon.
 */
export type AlertKind =
  | `budget_50:${DisclosureKind}`
  | `budget_80:${DisclosureKind}`
  | `budget_100:${DisclosureKind}`
  | `standard_cap_reached:${DisclosureKind}`
  | `high_novelty:${DisclosureKind}`
  | 'quota_exhausted'
  | 'auth_failures'
  | 'shared_ip'
  | 'daily_budget_streak';

/** An alert before it is stored. detail is JSON for staff — no key material. */
export interface AlertDraft {
  kind: AlertKind;
  severity: AlertSeverity;
  detail: Record<string, unknown>;
}

export interface PartnerAlert extends AlertDraft {
  id: number;
  partnerId: string;
  day: string;
  createdAt: number;
  acknowledgedAt: number | null;
  acknowledgedBy: string | null;
}

// ─── Errors ───────────────────────────────────────────────────────────────────

/**
 * Every error code, its status, and the message a partner sees. The messages
 * are fixed text on purpose: an exception's own message never reaches a caller.
 */
export const PARTNER_ERRORS = {
  invalid_request: { status: 400, message: 'The request is not valid.' },
  invalid_json: { status: 400, message: 'The request body is not valid JSON.' },
  unknown_field: { status: 400, message: 'The request contains a field this endpoint does not accept.' },
  invalid_cursor: { status: 400, message: 'The cursor is not valid. Start again without one.' },
  // One message for missing, malformed, unknown, revoked and expired keys, so
  // the answer never says which key ids exist.
  invalid_key: { status: 401, message: 'A valid API key is required: Authorization: Bearer <key>.' },
  partner_suspended: { status: 403, message: 'API access for this account is suspended. Contact IES.' },
  ip_not_allowed: { status: 403, message: 'This address is not on the allowlist for this account.' },
  scope_not_granted: { status: 403, message: 'This account does not include the scope this endpoint requires.' },
  standard_not_licensed: { status: 403, message: 'This standard is not included in your license.' },
  not_found: { status: 404, message: 'Not found.' },
  method_not_allowed: { status: 405, message: 'This method is not allowed on this endpoint.' },
  standard_superseded: { status: 410, message: 'This edition has been superseded. Only current standards are available.' },
  payload_too_large: { status: 413, message: 'The request body is too large.' },
  unsupported_media_type: { status: 415, message: 'Send the request body as application/json.' },
  query_too_short: { status: 422, message: 'The query is too short.' },
  query_too_long: { status: 422, message: 'The query is too long.' },
  query_refused: { status: 422, message: 'This query cannot be answered. Ask about a lighting application or topic.' },
  rate_limited: { status: 429, message: 'Too many requests. Retry after the time in Retry-After.' },
  daily_quota_exceeded: { status: 429, message: 'The daily request quota is used up.' },
  monthly_quota_exceeded: { status: 429, message: 'The monthly request quota is used up.' },
  internal_error: { status: 500, message: 'Something went wrong. Quote the request_id if you contact IES.' },
  service_unavailable: { status: 503, message: 'The service is temporarily unavailable. Try again shortly.' },
} as const satisfies Record<string, { status: number; message: string }>;

export type PartnerErrorCode = keyof typeof PARTNER_ERRORS;

/** Migration 0034 has not been applied: API → 503, admin → {migration_required:true}. */
export class MigrationRequiredError extends Error {
  constructor() {
    super('Migration 0034_partner_api.sql has not been applied');
    this.name = 'MigrationRequiredError';
  }
}

/** Is this the D1 error for a missing partner table (0034 unapplied)? */
export function isMissingPartnerTable(err: unknown): boolean {
  if (err instanceof MigrationRequiredError) return true;
  return /no such table: (main\.)?partner(s|_\w+)\b/i.test(err instanceof Error ? err.message : String(err));
}

/** Run D1 work; a missing partner table surfaces as MigrationRequiredError, all else as is. */
export async function withPartnerTables<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (isMissingPartnerTable(err)) throw new MigrationRequiredError();
    throw err;
  }
}

// ─── Days ─────────────────────────────────────────────────────────────────────

/** UTC YYYY-MM-DD of an epoch-seconds time. */
export function utcDay(now: number): string {
  return new Date(now * 1000).toISOString().slice(0, 10);
}

/** UTC YYYY-MM of an epoch-seconds time. */
export function utcMonth(now: number): string {
  return utcDay(now).slice(0, 7);
}

/** addDays('2026-03-01', -1) → '2026-02-28'. */
export function addDays(day: string, days: number): string {
  return utcDay(Date.parse(`${day}T00:00:00Z`) / 1000 + days * 86400);
}

// ─── Wire DTOs (contract §1) ──────────────────────────────────────────────────
// Optional = omitted when there is nothing to say; null and '' are never sent
// except where a field's type says so.

export const ATTRIBUTION = '© Illuminating Engineering Society (IES). Used under license.';
/** terms_version for a partner whose row does not name one. */
export const DEFAULT_TERMS_VERSION = '2026-12';

export interface TermsDTO {
  cache_ttl_hours: number;
  attribution: string;
  redistribution_prohibited: true;
  ai_training_prohibited: true;
  terms_version: string;
}

/** null = unlimited. */
export interface BudgetRemainingDTO {
  daily: number | null;
  rolling_30d: number | null;
  coverage: number | null;
}

/** meta.budget — always present on the two search endpoints. */
export interface BudgetMetaDTO {
  limited: boolean;
  reason?: BudgetReason;
  remaining: BudgetRemainingDTO;
}

export interface MetaDTO {
  terms: TermsDTO;
  budget?: BudgetMetaDTO;
  /** GET /standards only; absent on the last page. */
  next_cursor?: string;
}

export interface SuccessEnvelope<T> {
  request_id: string;
  data: T;
  meta: MetaDTO;
}

export interface ErrorEnvelope {
  request_id: string;
  error: {
    code: PartnerErrorCode;
    message: string;
    /** standard_superseded, when the replacement is known. */
    superseded_by?: string;
    /** unknown_field / invalid_request: the offending field. */
    field?: string;
  };
}

export interface SourceDTO {
  standard_id: string;
  designation: string;
  title: string;
  table_ref?: string;
  page?: number;
  page_label?: string;
  url?: string;
  citation: string;
}

export interface IlluminancePlaneDTO {
  category?: string;
  lux?: number;
  lux_max?: number;
  fc?: number;
  fc_max?: number;
  height_m?: number;
  height_ft?: number;
  avg_max_min?: string;
  uniformity?: string;
  cv?: number;
  ratio_basis?: string;
  notes?: string;
}

export interface IlluminanceRecordDTO {
  record_id: string;
  rank: number;
  application: {
    path: string[];
    area_or_task?: string;
    indoor_outdoor?: string;
    sub_category?: string;
    veiling_risk?: string;
    class_of_play?: string;
  };
  horizontal?: IlluminancePlaneDTO;
  vertical?: IlluminancePlaneDTO;
  task?: IlluminancePlaneDTO;
  limit_qualifier?: string;
  tm24?: { eligible: boolean; notes?: string };
  outdoor?: {
    lighting_zone?: string;
    curfew_dimming?: string;
    max_glare_rating?: string;
    max_uplight?: string;
    spectrum_guidance?: string;
    controls_required?: string;
  };
  footnotes?: string;
  footnote_marks?: {
    levels?: Record<string, number[]>;
    row?: number[];
    columns?: Record<string, number[]>;
  };
  general_notes?: string;
  application_notes?: string;
  source: SourceDTO;
  authority_notice?: string;
}

export interface PassageDTO {
  passage_id: string;
  rank: number;
  text: string;
  truncated: boolean;
  formula_omitted: boolean;
  section?: string;
  section_title?: string;
  section_path?: string[];
  source: SourceDTO;
  authority_notice?: string;
}

/** Nothing else, ever: a placeholder must not hint at what it replaces. */
export interface WithheldDTO {
  rank: number;
  withheld: true;
}

export interface DefinitionDTO {
  term: string;
  clause?: string;
  text: string;
  source_url?: string;
  citation: string;
}

export interface CollectionDTO {
  name: string;
  standard_count: number;
}

export interface StandardDTO {
  standard_id: string;
  designation: string;
  title: string;
  year?: number;
  published_date?: string;
  committee?: string;
  collection?: string;
  description?: string;
  page_count?: number;
  cover_url?: string;
  library_url?: string;
  purchase_url?: string;
  has_illuminance_tables: boolean;
  /** GET /standards/{standard_id} only. */
  illuminance_tables?: Array<{ title: string; page_label?: string; url?: string }>;
}

export interface OutlineEntryDTO {
  number?: string;
  title: string;
  page?: number;
  page_label?: string;
  url?: string;
}

export interface OutlineDTO {
  standard: { standard_id: string; designation: string; title: string; library_url?: string };
  entries: OutlineEntryDTO[];
}

export interface QuotaWindowDTO {
  used: number;
  limit: number;
  remaining: number;
  /** Epoch seconds. */
  resets_at: number;
}

export interface BudgetWindowDTO {
  used: number;
  /** null = unlimited (both). */
  limit: number | null;
  remaining: number | null;
}

export interface KindBudgetDTO {
  daily: BudgetWindowDTO;
  rolling_30d: BudgetWindowDTO;
  coverage: BudgetWindowDTO;
}

export interface MeDTO {
  partner: { id: string; name: string; status: PartnerStatus };
  key: { id: string; label: string | null; expires_at: number | null };
  scopes: PartnerScope[];
  licensed_standards: 'all' | string[];
  limits: {
    rate_per_minute: number;
    daily_requests: number;
    monthly_requests: number;
    snippet_chars: number;
  };
  usage: { minute: QuotaWindowDTO; day: QuotaWindowDTO; month: QuotaWindowDTO };
  budgets: Record<DisclosureKind, KindBudgetDTO>;
  terms: TermsDTO;
}

export interface UsageDTO {
  /** Newest first; days without traffic are left out. */
  days: Array<{
    day: string;
    requests: number;
    errors: number;
    results: number;
    new_records: number;
    withheld: number;
  }>;
  by_endpoint: Array<{
    /** A route template, or `rejected:<error code>` (requests = 0). */
    endpoint: string;
    requests: number;
    errors: number;
    results: number;
    new_records: number;
    withheld: number;
  }>;
}

// ─── Retrieval inputs and results ─────────────────────────────────────────────

export type IlluminanceUnits = 'lux' | 'fc' | 'both';

/** Already validated by the API layer: normalised, length-checked, not refused. */
export interface IlluminanceSearchInput {
  query: string;
  filters: { indoorOutdoor?: 'Indoor' | 'Outdoor'; standardId?: string; lightingZone?: string };
  units: IlluminanceUnits;
  limit: number;
}

/** Already validated by the API layer: normalised, length-checked, not refused. */
export interface PassageSearchInput {
  query: string;
  filters: { standardId?: string };
  limit: number;
}

export interface StandardsListInput {
  collection?: string;
  q?: string;
  limit: number;
  cursor?: string;
}

/**
 * A record ready to go out, WITH what the ledger needs to decide whether it may.
 * dto.rank is already set, so a withheld one becomes {rank: dto.rank, withheld: true}.
 */
export interface RetrievedRecord<T extends { rank: number }> {
  candidate: DisclosureCandidate;
  dto: T;
}

/** Why a named standard cannot be served; maps 1:1 onto the error envelope. */
export interface StandardRefusal {
  ok: false;
  code: 'not_found' | 'standard_not_licensed' | 'standard_superseded';
  supersededBy?: string;
}

export type SearchResultSet<T extends { rank: number }> =
  | { ok: true; records: RetrievedRecord<T>[] }
  | StandardRefusal;

export type StandardLookup<T> = { ok: true; data: T } | StandardRefusal;

export type StandardsPage =
  | { ok: true; data: StandardDTO[]; nextCursor: string | null }
  | { ok: false; code: 'invalid_cursor' };

/** What partner code may hand to the search pipeline: no deprecated index at all. */
export type PartnerSearchEnv = Omit<Env, 'VECTORIZE_DEPRECATED'>;

// ═════════════════════════════════════════════════════════════════════════════
// MODULE CONTRACTS
//
// The signatures the other partner modules implement and call each other by.
// Implementations check themselves against these:
//
//   const _contract: PartnerMeteringModule = { consumeRequest, … };
//
// Shared rules:
//   - A D1 failure THROWS (MigrationRequiredError when 0034 is missing) unless
//     the comment says otherwise. The API layer turns any throw from
//     auth/quota/reservation into 503. Nothing answers "allowed" on an error.
//   - `now` is epoch seconds and always explicit.
// ═════════════════════════════════════════════════════════════════════════════

/** src/lib/partner-metering.ts */
export interface PartnerMeteringModule {
  /** Count one request against minute, day and month — all three or none. */
  consumeRequest(env: Env, partner: Partner, now: number): Promise<QuotaResult>;
  /**
   * Charge the ledger for what is about to be returned, in one db.batch().
   * Duplicate recordKeys are charged once; an empty list charges nothing.
   */
  reserveDisclosures(
    env: Env, partner: Partner, candidates: readonly DisclosureCandidate[], now: number,
  ): Promise<ReservationResult>;
  getBudgetStatus(env: Env, partner: Partner, now: number): Promise<BudgetStatus>;
  /** The budgets as `day` began and as it ended (or stands), for the daily check. */
  getDayBudgets(env: Env, partner: Partner, day: string): Promise<{ before: BudgetStatus; after: BudgetStatus }>;
  /** Request row + daily rollup + per-standard rollup. Deferred by the caller; never throws. */
  logRequest(env: Env, entry: RequestLogEntry): Promise<void>;
  /**
   * Rollup only (see REJECTED_ENDPOINT_PREFIX). `endpoint` is for the console.
   * `count` > 1 when one write stands for several refusals. Never throws.
   */
  recordRejected(
    env: Env, partnerIdOrDash: string, endpoint: string, errorCode: PartnerErrorCode, now: number, count?: number,
  ): Promise<void>;
  /** The last `days` UTC days, today included. */
  readUsage(env: Env, partnerId: string, days: number, now: number): Promise<UsageDTO>;
  /** Current quota windows without counting a request. */
  readCounters(env: Env, partner: Partner, now: number): Promise<CounterSnapshot>;
  /** Cron: partner_requests past 90 days and expired partner_counters, in chunks. */
  purgeOldRequests(env: Env, now: number): Promise<{ requests: number; counters: number }>;
}

/** src/lib/partner-retrieval.ts */
export interface PartnerRetrievalModule {
  /** Built key by key; `'VECTORIZE_DEPRECATED' in result` is false. */
  partnerSearchEnv(env: Env): PartnerSearchEnv;
  /** Entitlement filter, relevance floor and `limit` already applied; nothing charged. */
  searchIlluminance(
    env: Env, ctx: PartnerContext, input: IlluminanceSearchInput,
  ): Promise<SearchResultSet<IlluminanceRecordDTO>>;
  searchPassages(
    env: Env, ctx: PartnerContext, input: PassageSearchInput,
  ): Promise<SearchResultSet<PassageDTO>>;
  lookupDefinitions(
    env: Env, ctx: PartnerContext, input: { term: string; limit: number },
  ): Promise<DefinitionDTO[]>;
  listStandards(env: Env, ctx: PartnerContext, input: StandardsListInput): Promise<StandardsPage>;
  getStandard(env: Env, ctx: PartnerContext, standardId: string): Promise<StandardLookup<StandardDTO>>;
  getOutline(env: Env, ctx: PartnerContext, standardId: string): Promise<StandardLookup<OutlineDTO>>;
  listCollections(env: Env, ctx: PartnerContext): Promise<CollectionDTO[]>;
}

/** src/lib/partner-anomaly.ts */
export interface PartnerAnomalyModule {
  /**
   * Pure: the alerts THIS reservation caused, from ReservationResult.before/after/refusals.
   * quota_exhausted, auth_failures, shared_ip and daily_budget_streak are the
   * daily check's, read from the rollups.
   */
  evaluateInlineAlerts(
    partner: Partner, before: BudgetStatus, after: BudgetStatus, kind: DisclosureKind,
    refusals?: readonly BudgetRefusal[],
  ): AlertDraft[];
  /**
   * Store (UNIQUE dedupes), auto-suspend where the kind calls for it, email new
   * warn/critical ones. Returns only the newly stored drafts. Deferred; never throws.
   */
  persistAlerts(
    env: Env, partner: Partner, drafts: readonly AlertDraft[], now: number,
  ): Promise<AlertDraft[]>;
  /** Cron, over yesterday and today. One partner's failure does not stop the rest. */
  runDailyPartnerChecks(env: Env, now: number): Promise<{ alerts: number; suspended: string[] }>;
}

/** src/workers/partners-admin.ts */
export interface PartnersAdminModule {
  handlePartnersAdmin(request: Request, env: Env, url: URL): Promise<Response>;
}

/** src/workers/partner-api.ts — terminal: always answers, never throws. */
export interface PartnerApiModule {
  handlePartnerApi(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response>;
}
