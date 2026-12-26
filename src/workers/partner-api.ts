/**
 * /api/partner/v1 — the credentialed API for select partners.
 *
 * This file is the whole door: routing, the order of the checks, input
 * validation and the envelopes. What a partner may see is decided in
 * partner-retrieval, how much of it in partner-metering.
 *
 * It is a TERMINAL handler: it always answers and never throws, so a partner
 * request can fall through neither to the static assets nor to the SSO gate, and
 * no exception text reaches the caller. api.ts mounts it before its CORS block —
 * keys belong on a server, so no response here lets a browser page read it.
 *
 * The order of the checks (contract §8) is deliberate:
 *   route → key → burst shield → scope → quota → input → data → budget → log
 * Input is validated only after the quota is spent, so malformed requests are
 * not a free way to probe the API.
 */

import { canonicalRedirect } from './api';
import { isRefusedQuery } from '../lib/guardrails';
import { parseLightingZoneLabel } from '../lib/illuminance-fields.js';
import { normalizeTypography } from '../lib/query-expander';
import { evaluateInlineAlerts, persistAlerts } from '../lib/partner-anomaly';
import { termsDTO, withheldDTO } from '../lib/partner-dto';
import { hashEndUser, newRequestId } from '../lib/partner-keys';
import {
  consumeRequest, getBudgetStatus, logRequest, readCounters, readUsage, recordRejected, reserveDisclosures,
} from '../lib/partner-metering';
import {
  getOutline, getStandard, listCollections, listStandards, lookupDefinitions, searchIlluminance,
  searchPassages, type RetrievalDeps,
} from '../lib/partner-retrieval';
import { authenticatePartner, touchKeyLastUsed } from '../lib/partner-store';
import { isStagingRequest } from '../lib/sso';
import { PARTNER_ERRORS, UNKNOWN_PARTNER_ID } from '../lib/partner-types';
import type {
  BudgetMetaDTO, BudgetWindow, BudgetWindowDTO, CounterSnapshot, DisclosureKind, ErrorEnvelope,
  IlluminanceUnits, KindBudgetDTO, KindBudgetStatus, MeDTO, MetaDTO, PartnerApiModule, PartnerContext,
  PartnerErrorCode, PartnerScope, QuotaWindow, QuotaWindowDTO, RequestLogEntry, SearchResultSet,
  StandardRefusal, StandardUsage, SuccessEnvelope, WithheldDTO,
} from '../lib/partner-types';

const BASE = '/api/partner/v1';
const MAX_BODY_BYTES = 4096;
const QUERY_MIN_CHARS = 2;
const QUERY_MAX_CHARS = 300;
const TEXT_PARAM_MAX_CHARS = 200;
const STANDARD_ID_MAX_CHARS = 100;
const END_USER_MAX_CHARS = 128;
/** The period of both ratelimit bindings (wrangler.toml). */
const SHIELD_PERIOD_SECONDS = 60;
/** Of the refusals behind a tripped shield, one in this many is written, counting for all of them. */
const FLOOD_SAMPLE = 20;

/** For tests only: the router in api.ts never passes it, and no request can. */
export interface PartnerApiDeps {
  /** Epoch MILLISECONDS. */
  clock: () => number;
  /** 0 ≤ n < 1, for the flood sampling. */
  random?: () => number;
  /** undefined = the real search pipeline. */
  retrieval?: RetrievalDeps;
}
const REAL_DEPS: PartnerApiDeps = { clock: () => Date.now() };

// ─── Refusals ─────────────────────────────────────────────────────────────────

interface RefusalExtras {
  /** Fixed text written in this file, in place of the code's general message. */
  message?: string;
  field?: string;
  supersededBy?: string;
}

/** An answer other than 200, thrown from wherever it is decided. */
class Refusal extends Error {
  constructor(readonly code: PartnerErrorCode, readonly extras: RefusalExtras = {}) {
    super(code);
    this.name = 'Refusal';
  }
}

const invalid = (field: string, message: string): Refusal =>
  new Refusal('invalid_request', { field, message });

/**
 * Run work that depends on storage or the search index. Whatever goes wrong
 * there is "try again shortly", never "allowed", and the reason stays in our logs.
 */
async function available<T>(stage: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    console.error('partner_api_unavailable', { stage, detail: err instanceof Error ? err.message : String(err) });
    throw new Refusal('service_unavailable');
  }
}

function toRefusal(requestId: string, err: unknown): Refusal {
  if (err instanceof Refusal) return err;
  console.error('partner_api_error', { request: requestId, detail: err instanceof Error ? err.stack : String(err) });
  return new Refusal('internal_error');
}

/** The value of a lookup, or the refusal it stands for. */
function unwrap<T extends { ok: true }>(answer: T | StandardRefusal): T {
  if (answer.ok) return answer;
  throw new Refusal(answer.code, { supersededBy: answer.supersededBy });
}

// ─── Responses ────────────────────────────────────────────────────────────────

function respond(requestId: string, status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...headers,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Strict-Transport-Security': 'max-age=31536000',
      'X-Request-Id': requestId,
    },
  });
}

function refuse(requestId: string, refusal: Refusal, headers: Record<string, string> = {}): Response {
  const { status, message } = PARTNER_ERRORS[refusal.code];
  const { extras } = refusal;
  const body: ErrorEnvelope = {
    request_id: requestId,
    error: {
      code: refusal.code,
      message: extras.message ?? message,
      ...(extras.supersededBy ? { superseded_by: extras.supersededBy } : {}),
      ...(extras.field ? { field: extras.field } : {}),
    },
  };
  return respond(requestId, status, body, {
    ...headers,
    ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}),
  });
}

const rateHeaders = (minute: Pick<QuotaWindow, 'limit' | 'remaining' | 'resetAt'>): Record<string, string> => ({
  'X-RateLimit-Limit': String(minute.limit),
  'X-RateLimit-Remaining': String(minute.remaining),
  'X-RateLimit-Reset': String(minute.resetAt),
});

// ─── Input ────────────────────────────────────────────────────────────────────

const charCount = (text: string): number => Array.from(text).length;

/** The offending name is echoed so that a typo is easy to find, but not at length. */
const unknownField = (name: string): Refusal => new Refusal('unknown_field', { field: name.slice(0, 64) });

/** The URL's parameters: only the named ones, each at most once. */
function urlParams(url: URL, allowed: readonly string[]): Record<string, string | undefined> {
  const params: Record<string, string | undefined> = {};
  for (const [name, value] of url.searchParams) {
    if (!allowed.includes(name)) throw unknownField(name);
    if (params[name] !== undefined) throw invalid(name, `${name} may be given only once.`);
    params[name] = value;
  }
  return params;
}

function intParam(raw: string | undefined, name: string, min: number, max: number, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = /^\d{1,4}$/.test(raw) ? Number(raw) : NaN;
  if (!(value >= min && value <= max)) throw invalid(name, `${name} must be a whole number from ${min} to ${max}.`);
  return value;
}

/** Blank counts as absent. */
function textParam(raw: string | undefined, name: string): string | undefined {
  const value = raw?.trim();
  if (value && charCount(value) > TEXT_PARAM_MAX_CHARS) {
    throw invalid(name, `${name} may have at most ${TEXT_PARAM_MAX_CHARS} characters.`);
  }
  return value || undefined;
}

/**
 * At most MAX_BODY_BYTES of body. Content-Length only saves reading a body that
 * admits to being too long; the bytes that actually arrive are what is counted.
 */
async function readBody(request: Request): Promise<string> {
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) throw new Refusal('payload_too_large');
  if (!request.body) return '';
  const reader = request.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  // Fatal: a body that is not UTF-8 is not JSON.
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let size = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Refusal('payload_too_large');
    }
    text += decoder.decode(value, { stream: true });
  }
}

type JsonObject = Record<string, unknown>;

function objectWith(value: unknown, allowed: readonly string[], field: string, prefix = ''): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalid(field, `${field} must be a JSON object.`);
  }
  for (const name of Object.keys(value)) if (!allowed.includes(name)) throw unknownField(prefix + name);
  return value as JsonObject;
}

async function jsonBody(request: Request, allowed: readonly string[]): Promise<JsonObject> {
  const mediaType = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json') throw new Refusal('unsupported_media_type');
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readBody(request));
  } catch (err) {
    throw err instanceof Refusal ? err : new Refusal('invalid_json');
  }
  return objectWith(parsed, allowed, 'body');
}

/** The search text as the pipeline will see it. */
function searchQuery(value: unknown): string {
  if (typeof value !== 'string') throw invalid('query', 'query is required and must be a string.');
  const query = normalizeTypography(value).trim();
  const length = charCount(query);
  if (length < QUERY_MIN_CHARS) throw new Refusal('query_too_short');
  if (length > QUERY_MAX_CHARS) throw new Refusal('query_too_long');
  if (isRefusedQuery(query)) throw new Refusal('query_refused');
  return query;
}

function bodyLimit(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 5) {
    throw invalid('limit', 'limit must be a whole number from 1 to 5.');
  }
  return value as number;
}

function standardFilter(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const id = typeof value === 'string' ? value.trim() : '';
  if (!id || id.length > STANDARD_ID_MAX_CHARS) {
    throw invalid('filters.standard_id', 'filters.standard_id must be a standard id such as "RP-10-20".');
  }
  return id;
}

// ─── Endpoints ────────────────────────────────────────────────────────────────

/** One authenticated request whose quota is already spent. */
interface Call {
  request: Request;
  env: Env;
  url: URL;
  auth: PartnerContext;
  counters: CounterSnapshot;
  now: number;
  /** The decoded {standard_id} of the path; '' when it could not be decoded. */
  standardId: string;
  retrieval: RetrievalDeps | undefined;
  /**
   * What the caller asked, for the request log. `filters` is set only once it has
   * been validated: a caller could otherwise store any text there.
   */
  asked: { query: string | null; filters: Record<string, unknown> | null };
  defer(work: Promise<unknown>): void;
}

interface Answer {
  data: unknown;
  meta?: Pick<MetaDTO, 'budget' | 'next_cursor'>;
  /** Records returned, for the usage rollup. */
  results: number;
  newRecords?: number;
  newUnits?: number;
  withheld?: number;
  perStandard?: StandardUsage[];
}

const quotaDTO = (w: QuotaWindow): QuotaWindowDTO =>
  ({ used: w.used, limit: w.limit, remaining: w.remaining, resets_at: w.resetAt });
const budgetDTO = (w: BudgetWindow): BudgetWindowDTO => ({ used: w.used, limit: w.cap, remaining: w.remaining });
const kindBudgetDTO = (b: KindBudgetStatus): KindBudgetDTO =>
  ({ daily: budgetDTO(b.daily), rolling_30d: budgetDTO(b.rolling30d), coverage: budgetDTO(b.coverage) });

async function me({ env, url, auth, counters, now }: Call): Promise<Answer> {
  urlParams(url, []);
  const { partner, key, licensed } = auth;
  const budgets = await available('budget', () => getBudgetStatus(env, partner, now));
  const data: MeDTO = {
    partner: { id: partner.id, name: partner.name, status: partner.status },
    key: { id: key.id, label: key.label, expires_at: key.expiresAt },
    scopes: [...partner.scopes],
    licensed_standards: licensed === 'all' ? 'all' : [...licensed].sort(),
    limits: {
      rate_per_minute: partner.ratePerMinute,
      daily_requests: partner.dailyRequests,
      monthly_requests: partner.monthlyRequests,
      snippet_chars: partner.snippetChars,
    },
    usage: { minute: quotaDTO(counters.minute), day: quotaDTO(counters.day), month: quotaDTO(counters.month) },
    budgets: { illuminance: kindBudgetDTO(budgets.illuminance), passage: kindBudgetDTO(budgets.passage) },
    terms: termsDTO(partner),
  };
  return { data, results: 0 };
}

async function usage({ env, url, auth, now, asked }: Call): Promise<Answer> {
  const params = urlParams(url, ['days']);
  const days = intParam(params.days, 'days', 1, 90, 30);
  if (params.days !== undefined) asked.filters = { days };
  return { data: await available('usage', () => readUsage(env, auth.partner.id, days, now)), results: 0 };
}

async function collections({ env, url, auth }: Call): Promise<Answer> {
  urlParams(url, []);
  const data = await available('catalogue', () => listCollections(env, auth));
  return { data, results: data.length };
}

async function standards({ env, url, auth, asked }: Call): Promise<Answer> {
  const params = urlParams(url, ['collection', 'q', 'limit', 'cursor']);
  asked.query = params.q ?? null;
  const input = {
    collection: textParam(params.collection, 'collection'),
    q: textParam(params.q, 'q'),
    limit: intParam(params.limit, 'limit', 1, 50, 25),
    cursor: params.cursor,
  };
  const page = await available('catalogue', () => listStandards(env, auth, input));
  if (!page.ok) throw new Refusal(page.code);
  asked.filters = {
    collection: input.collection,
    limit: params.limit === undefined ? undefined : input.limit,
    cursor: input.cursor,
  };
  return {
    data: page.data,
    meta: page.nextCursor ? { next_cursor: page.nextCursor } : {},
    results: page.data.length,
  };
}

async function standard({ env, url, auth, standardId }: Call): Promise<Answer> {
  urlParams(url, []);
  if (!standardId) throw new Refusal('not_found');
  const { data } = unwrap(await available('catalogue', () => getStandard(env, auth, standardId)));
  return { data, results: 1 };
}

async function outline({ env, url, auth, standardId }: Call): Promise<Answer> {
  urlParams(url, []);
  if (!standardId) throw new Refusal('not_found');
  const { data } = unwrap(await available('catalogue', () => getOutline(env, auth, standardId)));
  return { data, results: 1 };
}

async function definitions({ env, url, auth, asked }: Call): Promise<Answer> {
  const params = urlParams(url, ['term', 'limit']);
  asked.query = params.term ?? null;
  const term = textParam(params.term, 'term');
  if (!term) throw invalid('term', 'term is required.');
  const limit = intParam(params.limit, 'limit', 1, 5, 3);
  const data = await available('definitions', () => lookupDefinitions(env, auth, { term, limit }));
  return { data, results: data.length };
}

/**
 * Put search results past the disclosure ledger. Only a record the ledger
 * explicitly allowed goes out; every other one leaves its rank and nothing else.
 */
async function disclose<T extends { rank: number }>(
  { env, auth: { partner }, now, defer }: Call, kind: DisclosureKind, found: SearchResultSet<T>,
): Promise<Answer> {
  const { records } = unwrap(found);
  const ledger = await available('reservation', () =>
    reserveDisclosures(env, partner, records.map(r => r.candidate), now));

  const perStandard = new Map<string, StandardUsage>();
  let results = 0;
  const data = records.map(({ candidate, dto }): T | WithheldDTO => {
    if (!ledger.allowed.has(candidate.recordKey)) return withheldDTO(dto.rank);
    results++;
    const tally = perStandard.get(candidate.standardId)
      ?? { standardId: candidate.standardId, kind, returns: 0, newRecords: 0, newUnits: 0 };
    tally.returns++;
    if (ledger.newKeys.has(candidate.recordKey)) {
      tally.newRecords++;
      tally.newUnits += candidate.units;
    }
    perStandard.set(candidate.standardId, tally);
    return dto;
  });

  const alerts = evaluateInlineAlerts(partner, ledger.before, ledger.after, kind, ledger.refusals);
  if (alerts.length > 0) defer(persistAlerts(env, partner, alerts, now));

  const withheld = records.length - results;
  const { daily, rolling30d, coverage } = ledger.after[kind];
  const budget: BudgetMetaDTO = {
    limited: withheld > 0,
    ...(withheld > 0 && ledger.reason ? { reason: ledger.reason } : {}),
    remaining: { daily: daily.remaining, rolling_30d: rolling30d.remaining, coverage: coverage.remaining },
  };
  return {
    data, meta: { budget }, results, withheld, perStandard: [...perStandard.values()],
    newRecords: ledger.newKeys.size, newUnits: ledger.newUnits,
  };
}

async function illuminanceSearch(call: Call): Promise<Answer> {
  const { request, env, url, auth, asked } = call;
  urlParams(url, []);
  const body = await jsonBody(request, ['query', 'filters', 'units', 'limit']);
  asked.query = typeof body.query === 'string' ? body.query : null;
  const filters = body.filters === undefined
    ? {}
    : objectWith(body.filters, ['indoor_outdoor', 'standard_id', 'lighting_zone'], 'filters', 'filters.');

  const query = searchQuery(body.query);
  const { indoor_outdoor: indoorOutdoor, lighting_zone: lightingZone } = filters;
  if (indoorOutdoor !== undefined && indoorOutdoor !== 'Indoor' && indoorOutdoor !== 'Outdoor') {
    throw invalid('filters.indoor_outdoor', 'filters.indoor_outdoor must be "Indoor" or "Outdoor".');
  }
  // Retrieval answers an unreadable zone with no records, which would read as
  // "IES has no recommendation". Say what is wrong instead.
  const zone = lightingZone === undefined ? undefined : parseLightingZoneLabel(lightingZone)?.code;
  if (lightingZone !== undefined && !zone) {
    throw invalid('filters.lighting_zone', 'filters.lighting_zone must be one of LZ0, LZ1, LZ2, LZ3, LZ4.');
  }
  const units = body.units ?? 'both';
  if (body.units === null || (units !== 'lux' && units !== 'fc' && units !== 'both')) {
    throw invalid('units', 'units must be "lux", "fc" or "both".');
  }
  const input = {
    query,
    filters: { indoorOutdoor, standardId: standardFilter(filters.standard_id), lightingZone: zone } as const,
    units: units as IlluminanceUnits,
    limit: bodyLimit(body.limit, 3),
  };
  // Only what the caller gave, not the defaults.
  asked.filters = {
    indoor_outdoor: indoorOutdoor,
    standard_id: input.filters.standardId,
    lighting_zone: zone,
    units: body.units === undefined ? undefined : input.units,
    limit: body.limit === undefined ? undefined : input.limit,
  };
  return disclose(call, 'illuminance',
    await available('search', () => searchIlluminance(env, auth, input, call.retrieval)));
}

async function passageSearch(call: Call): Promise<Answer> {
  const { request, env, url, auth, asked } = call;
  urlParams(url, []);
  const body = await jsonBody(request, ['query', 'filters', 'limit']);
  asked.query = typeof body.query === 'string' ? body.query : null;
  const filters = body.filters === undefined
    ? {}
    : objectWith(body.filters, ['standard_id'], 'filters', 'filters.');

  const input = {
    query: searchQuery(body.query),
    filters: { standardId: standardFilter(filters.standard_id) },
    limit: bodyLimit(body.limit, 5),
  };
  asked.filters = {
    standard_id: input.filters.standardId,
    limit: body.limit === undefined ? undefined : input.limit,
  };
  return disclose(call, 'passage',
    await available('search', () => searchPassages(env, auth, input, call.retrieval)));
}

// ─── Routes ───────────────────────────────────────────────────────────────────

interface Route {
  method: 'GET' | 'POST';
  /** Below BASE; {standard_id} is one path segment. */
  template: string;
  /** null = any valid key. */
  scope: PartnerScope | null;
  handle: (call: Call) => Promise<Answer>;
}

const ROUTES: readonly Route[] = [
  { method: 'GET', template: '/me', scope: null, handle: me },
  { method: 'GET', template: '/usage', scope: null, handle: usage },
  { method: 'GET', template: '/collections', scope: 'catalog', handle: collections },
  { method: 'GET', template: '/standards', scope: 'catalog', handle: standards },
  { method: 'GET', template: '/standards/{standard_id}', scope: 'catalog', handle: standard },
  { method: 'GET', template: '/standards/{standard_id}/outline', scope: 'outline', handle: outline },
  { method: 'GET', template: '/definitions', scope: 'definitions', handle: definitions },
  { method: 'POST', template: '/illuminance/search', scope: 'illuminance', handle: illuminanceSearch },
  { method: 'POST', template: '/passages/search', scope: 'passages', handle: passageSearch },
];

const PATTERNS = ROUTES.map(route => ({
  route, pattern: new RegExp(`^${BASE}${route.template.replace('{standard_id}', '([^/]+)')}$`),
}));

/** Decoded once. "+" is a literal plus in a path, so LM-79-19+E1 needs no escaping. */
function decodeStandardId(segment: string | undefined): string {
  try {
    const id = decodeURIComponent(segment ?? '');
    return id.length <= STANDARD_ID_MAX_CHARS ? id : '';
  } catch {
    return '';
  }
}

/** The burst shields sit in front of D1, which holds the real limits: they may fail open. */
async function shieldTripped(limiter: RateLimit | undefined, key: string): Promise<boolean> {
  try {
    return limiter ? !(await limiter.limit({ key })).success : false;
  } catch (err) {
    console.error('partner rate limiter unavailable:', err instanceof Error ? err.message : String(err));
    return false;
  }
}

/**
 * Is this a hostname the API answers on? In production only the canonical one
 * and staging. The Worker also answers on *.workers.dev, where the zone's WAF
 * and rate rules do not apply, and a preview or forgotten route is no place to
 * accept keys. Elsewhere the app's own rule holds, which lets localhost through.
 */
function isApiHost(url: URL, method: string, env: Env): boolean {
  if (env.ENVIRONMENT !== 'production') return canonicalRedirect(url, method, env) === null;
  return isStagingRequest(url.toString())
    || url.hostname === (env.LENSY_CANONICAL_HOST ?? '').trim().toLowerCase();
}

async function handle(
  request: Request, env: Env, ctx: ExecutionContext, url: URL, deps: PartnerApiDeps, requestId: string,
): Promise<Response> {
  // Dark, and on a host that is not the API's: nothing is here. Never a
  // redirect, which would invite the client to send its key a second time.
  if (env.PARTNER_API !== 'on') throw new Refusal('not_found');
  if (!isApiHost(url, request.method, env)) throw new Refusal('not_found');
  if (env.ENVIRONMENT === 'production' && url.protocol !== 'https:') {
    throw new Refusal('invalid_request', { message: 'Use https. Replace any key sent over plain http.' });
  }

  const match = PATTERNS.map(({ route, pattern }) => ({ route, path: pattern.exec(url.pathname) })).find(m => m.path);
  if (!match) throw new Refusal('not_found');
  const { route } = match;
  if (request.method !== route.method) {
    return refuse(requestId, new Refusal('method_not_allowed'), { Allow: route.method });
  }

  const startedAt = deps.clock();
  const now = Math.floor(startedAt / 1000);
  const endpoint = `${route.method} ${route.template}`;
  const ip = request.headers.get('cf-connecting-ip');
  const defer = (work: Promise<unknown>): void => {
    ctx.waitUntil(work.catch(err => {
      console.error('partner deferred work failed:', err instanceof Error ? err.message : String(err));
    }));
  };

  // Every such refusal is a D1 write, which a flood must not be able to buy one
  // for one. Within the shield all are recorded; behind it a sample stands for
  // the rest, so the daily auth_failures check still sees the size of it.
  const recordRefusal = (partnerId: string, code: PartnerErrorCode, flooding: boolean): void => {
    if (flooding && (deps.random ?? Math.random)() * FLOOD_SAMPLE >= 1) return;
    defer(recordRejected(env, partnerId, endpoint, code, now, flooding ? FLOOD_SAMPLE : 1));
  };

  // ── Who is calling ─────────────────────────────────────────────────────────
  const auth = await authenticatePartner(env, request, now);
  if (!auth.ok) {
    if (auth.code === 'service_unavailable') throw new Refusal(auth.code);
    // Asked only now: the limiter counts every call it is asked about, and a
    // partner whose key works must not use up the allowance for guessing.
    const flooding = await shieldTripped(env.PARTNER_AUTH_LIMITER, ip ?? 'unknown');
    // Under what was wrong with the key, also when the answer is 429.
    recordRefusal(auth.partnerId ?? UNKNOWN_PARTNER_ID, auth.code, flooding);
    if (flooding) {
      return refuse(requestId, new Refusal('rate_limited'), { 'Retry-After': String(SHIELD_PERIOD_SECONDS) });
    }
    throw new Refusal(auth.code, { message: auth.message });
  }
  const { partner, key } = auth.ctx;
  defer(touchKeyLastUsed(env, key, ip, now));

  if (await shieldTripped(env.PARTNER_RATE_LIMITER, key.id)) {
    recordRefusal(partner.id, 'rate_limited', true);
    return refuse(requestId, new Refusal('rate_limited'), {
      ...rateHeaders({ limit: partner.ratePerMinute, remaining: 0, resetAt: (Math.floor(now / 60) + 1) * 60 }),
      'Retry-After': String(SHIELD_PERIOD_SECONDS),
    });
  }

  if (route.scope && !partner.scopes.includes(route.scope)) {
    defer(recordRejected(env, partner.id, endpoint, 'scope_not_granted', now));
    const { minute } = await available('quota', () => readCounters(env, partner, now));
    return refuse(requestId, new Refusal('scope_not_granted'), rateHeaders(minute));
  }

  const quota = await available('quota', () => consumeRequest(env, partner, now));
  const headers = rateHeaders(quota.counters.minute);
  if (!quota.allowed) {
    defer(recordRejected(env, partner.id, endpoint, quota.code, now));
    return refuse(requestId, new Refusal(quota.code), { ...headers, 'Retry-After': String(quota.retryAfter) });
  }

  // ── From here on the request is billable and always logged ─────────────────
  const asked: Call['asked'] = { query: null, filters: null };
  const standardId = decodeStandardId(match.path![1]);
  if (match.path![1] !== undefined) asked.filters = { standard_id: standardId };
  const endUser = request.headers.get('x-end-user');

  let answer: Answer | null = null;
  let refusal: Refusal | null = null;
  try {
    if (endUser && endUser.length > END_USER_MAX_CHARS) {
      throw invalid('X-End-User', `X-End-User may have at most ${END_USER_MAX_CHARS} characters.`);
    }
    answer = await route.handle({
      request, env, url, auth: auth.ctx, counters: quota.counters, now, standardId,
      retrieval: deps.retrieval, asked, defer,
    });
  } catch (err) {
    refusal = toRefusal(requestId, err);
  }

  const entry: Omit<RequestLogEntry, 'endUserHash'> = {
    id: requestId,
    ts: now,
    partnerId: partner.id,
    keyId: key.id,
    endpoint,
    method: route.method,
    status: refusal ? PARTNER_ERRORS[refusal.code].status : 200,
    errorCode: refusal?.code ?? null,
    query: asked.query,
    filters: asked.filters,
    results: answer?.results ?? 0,
    newRecords: answer?.newRecords ?? 0,
    newUnits: answer?.newUnits ?? 0,
    withheld: answer?.withheld ?? 0,
    ip,
    country: (request.cf?.country as string | undefined) ?? null,
    userAgent: request.headers.get('user-agent'),
    ms: Math.max(0, deps.clock() - startedAt),
    perStandard: answer?.perStandard ?? [],
  };
  // A hash that cannot be made must not cost the log row, which is the bill.
  defer(hashEndUser(partner.idSalt, endUser).catch(() => null)
    .then(endUserHash => logRequest(env, { ...entry, endUserHash })));

  if (refusal) return refuse(requestId, refusal, headers);
  const body: SuccessEnvelope<unknown> = {
    request_id: requestId,
    data: answer!.data,
    meta: { terms: termsDTO(partner), ...answer!.meta },
  };
  return respond(requestId, 200, body, headers);
}

export async function handlePartnerApi(
  request: Request, env: Env, ctx: ExecutionContext, url: URL, deps: PartnerApiDeps = REAL_DEPS,
): Promise<Response> {
  const requestId = newRequestId();
  try {
    return await handle(request, env, ctx, url, deps, requestId);
  } catch (err) {
    return refuse(requestId, toRefusal(requestId, err));
  }
}

const _contract: PartnerApiModule = { handlePartnerApi };
void _contract;
