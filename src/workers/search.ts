/**
 * Lensy Search Worker
 *
 * Handles all search requests against the IES standards database.
 *
 * ─── Search Pipeline ──────────────────────────────────────────────────────────
 *
 *  0. Response cache check   (KV, keyed by params + corpus data version)
 *     On hit, the entire pipeline below is skipped — no Workers AI,
 *     Vectorize, or D1 usage. Invalidated automatically on ingest.
 *
 *  For each sub-query (supports comma-separated multi-queries):
 *
 *  1. Clean + expand query   (query-expander.js)
 *     "how bright should a spa be?" → "spa wellness relaxation therapeutic..."
 *
 *  2. Embed expanded query   (@cf/baai/bge-base-en-v1.5, KV-cached)
 *
 *  3. Vector search          (Cloudflare Vectorize, topK=50)
 *     Returns mix of:
 *       a. Application vectors  (chunk_type = 'application') → structured D1 data
 *       b. PDF chunk vectors    (chunk_type = 'text'|'table') → excerpt context
 *
 *  4. Enrich application vectors   (D1 applications table)
 *     Fetch full 68-column records for matched application codes.
 *
 *  5. Attach PDF excerpts          (D1 standards table)
 *     For each application result, find the best PDF chunk excerpt from
 *     the same standard (from step 3 chunk vectors).
 *
 *  6. Related applications         (D1 same-standard + same-category lookup)
 *     Return up to 4 related applications per result for project building.
 *
 *  7. Text search fallback         (D1 LIKE query)
 *     If vector results < 3, supplement with keyword matching.
 *
 *  8. Optional AI summary          (Workers AI, only if requested)
 *     Max 3 paragraphs, copyright-checked, collapsed by default in UI.
 *
 * ─── Request / Response ───────────────────────────────────────────────────────
 *
 *  POST /api/search
 *  {
 *    query:            string,           // required
 *    includeAISummary: boolean,          // default false
 *    filters: {
 *      indoor_outdoor: 'Indoor'|'Outdoor'|'Both',
 *      standard:       'RP-9-20',        // exact Standard field value
 *      tm24_eligible:  boolean,
 *    },
 *    limit:            number,           // default 10, max 200 (MAX_LIMIT — the page asks for the whole pool)
 *    units:            'lux'|'fc'|'both' // default 'both'
 *  }
 *
 *  → {
 *      query:          string,           // original query
 *      expandedQuery:  string,           // after synonym expansion
 *      isMultiQuery:   boolean,
 *      results:        SearchResult[],
 *      aiSummary:      AISummary|null,
 *      timestamp:      string,
 *    }
 */

import {
  prepareQueryForEmbedding, splitMultiQuery, cleanQuery, stripQueryLabel,
  isVersionComparisonQuery, isReferenceQuery, isDefinitionQuery, isConceptQuery, normalizeTypography,
  acronymFacts,
} from '../lib/query-expander';
import { parseStatements, pickStatements, statementLocation } from '../lib/ies-statements.js';
import {
  DEFINITIONS_STANDARD_FULL, DEFINITIONS_STANDARD_TITLE,
} from '../lib/definitions.js';
import { resolveCommittee } from '../lib/committees.js';
import { toLibraryUrlOrNull } from '../lib/library-url.js';
import {
  liteContentTypes, liteEnabled, isNonSubscriberTier, LITE_COLLECTION, LITE_FALLBACK_PREFIX, LITE_NOTICE,
} from '../lib/tiers';
import { resolveSearchGrant } from './session';
import { dailySearchCap, enforceDailySearchCap } from '../lib/search-cap';
import { countIlluminanceRows, recordSearchUsage } from '../lib/search-usage';
import { resolvePins } from '../lib/search-pins';
import { nextSearchAttempt } from '../lib/search-attempt';
import { generateResponse } from '../lib/ai-summary';
import { rerankResults, extractGuideCitations, curateResults, conceptOrderForGuide } from '../lib/curation';
import {
  prioritizeCommonApplications, commonApplicationsFact, spaceTerms, rowNameMatchesSpace,
  type CommonApplicationsPlan,
} from '../lib/common-applications';
import { generateRefinePrompt } from '../lib/refine';
import { resolveGuideMentions, dropUngroundedDesignations } from '../lib/guide-links';
import { formatCitation, composeStandardName } from '../lib/citations';
import { looksLikeFormalReference, referenceCitationKey } from '../lib/references.js';
import { referenceEntryNumber } from '../lib/reference-markers.js';
import {
  sanitizeSectionTitle, isPlausibleSectionNumber, chapterOf, looksLikeChapterHeading,
  cleanOutline,
} from '../lib/section-titles.js';
import { redactFormulas } from '../lib/formula.js';
import { parsePageLabels, pageLabelFor, pageLabelOffset } from '../lib/page-labels.js';
import {
  parseCaptionLine, matchAssets, assetQueryTerms,
} from '../lib/document-assets.js';
import { buildNoResultsGuidance } from '../lib/no-results';
import {
  AUTHORITY_NOTICE, needsAuthorityNotice, isRefusedQuery, isOutOfScope, REFUSAL_MESSAGE,
} from '../lib/guardrails';
import { isProductQuestion, productAnswerText } from '../lib/product';
import {
  isHelpQuestion, helpAnswerText, matchHelpLinks, defaultHelpLinks, loadHelpIndex,
  featureQuestion, featureAnswerText, featureHelpLinks, retiredToolMentioned, retiredToolNotice,
} from '../lib/help-pages';
import { resolveQueryLanguage, localizeSummary } from '../lib/language';
import { hasEnvConsiderationColumns, parseLightingZoneLabel } from '../lib/illuminance-fields.js';
import { indexLimitPairs, limitInfo, limitPairKey, mergeLimitPairs } from '../lib/limit-ranges';
import { pinnedApplicationCodes, pinApplicationsFirst, PINNED_APPLICATION_SCORE } from '../lib/application-names';
import {
  getDataVersion,
  buildSearchCacheKey,
  getCachedSearch,
  putCachedSearch,
  getCachedEmbedding,
  putCachedEmbedding,
  buildAISummaryCacheKey,
  getCachedAISummary,
  putCachedAISummary,
} from '../lib/cache';
import standardsSchema from '../config/standards-schema.json';
import type {
  AIMode, AISummary, AnswerStyle, ApplicationRow, ComparisonContext, ContentType, CurationInfo,
  DocumentAsset, Excerpt, FootnoteMarks, FormattedApplication, NoResultsGuidance,
  OutdoorGuidance, ReferenceLink, ReferenceMarker, RelatedApplication, SearchFilters,
  SearchResult, StandardIndexEntry, StandardRow, StandardsIndex, VectorMetadata,
} from '../types';

// ── Local shapes for internal plumbing ──────────────────────────────────────
type LinkCtx = { standardsIndex?: StandardsIndex };
type VMatch = { id: string; score: number; values?: number[]; metadata?: Partial<VectorMetadata> };
type ExcerptChunk = Partial<VectorMetadata> & { score: number };
type ExcerptIndex = Record<string, ExcerptChunk[]>;
type ScoredApp = { score: number; app: ApplicationRow; chunkMeta?: Partial<VectorMetadata> };
type DepDbg = Record<string, unknown>;
type SearchOutput = { results: SearchResult[]; expandedQuery: string };

// NOTE: this previously returned `errMsg(err)` for Error instances — infinite
// recursion that turned ANY caught Error into a RangeError inside the catch
// block, escalating "non-fatal" failures (AI summary, backfills, probes) into
// failed requests. Likely contributor to the "AI Guide never populates" report.
function errMsg(err: unknown): string { return err instanceof Error ? err.message : String(err); }

const EMBED_MODEL = '@cf/baai/bge-base-en-v1.5';
const VECTOR_TOP_K = 50;      // Vectorize caps topK at 50 when returning metadata; fetch the max, dedupe down to limit
// Upper bound on the result pool the UI paginates over (client-side; 25/page).
// Raised 50 → 200 (client wireframes, 2026-08-20: "instead of limiting to 50,
// let's display all results"). This is everything RETRIEVAL produced, not the
// whole library: the vector index still answers with topK=50 matches, which the
// pipeline expands (application rows, per-standard body chunks, reference and
// definition probes, backfills) into more results than that. The cap is now a
// payload guard rather than the thing deciding what the user may see.
const MAX_LIMIT = 200;
const MIN_VECTOR_RESULTS = 3; // below this, run text fallback
const STRONG_MATCH_THRESHOLD = 0.60; // top relevanceScore below this → flag noStrongMatch

// "From the Standard" drop-down (client DO22): up to 10 relevant excerpts per
// result card, each with its own page-targeted "Open in Library" link.
const EXCERPTS_PER_RESULT = 10;

// Document-body share of the result pool (client DO23): with Illuminance
// Tables + Document Body both selected, application vectors outnumber prose
// chunks so heavily that body excerpts were squeezed out of the top `limit`.
// At least this fraction of the pool is reserved for body results when that
// many are available.
// Raised 0.3→0.4 and 3→5 (client DO23, second pass): with both boxes ticked a
// broad conceptual query still came back with a single document-body card.
const BODY_RESULT_MIN_SHARE = 0.4;
const BODY_CHUNKS_PER_STANDARD = 5; // body excerpts kept per standard (was 1, then 3)

/**
 * Resolve the lighting zone for an application row (client DO20/DO21).
 *
 * The zone is a hierarchy slot in the new table schema (it appears as App_s1…
 * App_s6, e.g. RP-2 Table A-2 "Ramps, Stairs, and Steps › High activity › Lz4"),
 * and only sometimes lands in the Lighting_Zone column — the extractor used to
 * accept the bare `Lz4` form only, so every RP-2 curfew row ("Lz3 (and Lz4
 * curfew)") produced a NULL zone and its card showed no Lighting Zone field at
 * all, leaving several otherwise-identical rows indistinguishable.
 *
 * Derived here, at query time, so existing indexed data displays correctly
 * without a re-ingest.
 *
 * @returns label as printed (for display), the normalized LZ code (for
 *          filtering/sorting), and the curfew zone when the label pairs one.
 */
export function deriveLightingZone(app: {
  Lighting_Zone?: string | null; Curfew_Dimming?: string | null;
  App?: string | null; App_s1?: string | null; App_s2?: string | null; App_s3?: string | null;
  App_s4?: string | null; App_s5?: string | null; App_s6?: string | null;
}): { label: string | null; code: string | null; curfew: string | null } {
  const candidates = [
    app.Lighting_Zone,
    // Deepest hierarchy level first: the zone is the most specific label on
    // the row, so a deeper match beats a shallower one.
    app.App_s6, app.App_s5, app.App_s4, app.App_s3, app.App_s2, app.App_s1, app.App,
  ];

  for (const raw of candidates) {
    const parsed = parseLightingZoneLabel(raw);
    if (!parsed) continue;
    return { ...parsed, curfew: parsed.curfew || app.Curfew_Dimming || null };
  }

  return { label: null, code: null, curfew: app.Curfew_Dimming || null };
}

// Content-type filter (client filter overhaul): independent checkboxes for
// what KINDS of results appear. Defaults mirror the UI (tables + body on,
// references off). 'compare' additionally forces version-comparison handling.
const DEFAULT_CONTENT_TYPES: ContentType[] = ['tables', 'body'];
const VALID_CONTENT_TYPES = new Set(['tables', 'body', 'references', 'definitions', 'compare']);

export function normalizeContentTypes(filters: SearchFilters | undefined, rawQuery: string): Set<ContentType> {
  const raw = Array.isArray(filters?.content_types) ? filters.content_types : null;
  const cleaned = (raw || [])
    .map(t => String(t).toLowerCase())
    .filter((t): t is ContentType => VALID_CONTENT_TYPES.has(t));
  const ct = new Set(cleaned.length > 0 ? cleaned : DEFAULT_CONTENT_TYPES);

  // 'compare' is a MODIFIER (forces version-comparison handling), not a
  // content kind — a selection of just ['compare'] still gets the default
  // kinds, otherwise every content source is disabled and the search is
  // structurally empty.
  const substantive = [...ct].filter(t => t !== 'compare');
  if (substantive.length === 0) { ct.add('tables'); ct.add('body'); }

  // Reference-seeking phrasing ("list of IES references to ...") scopes the
  // search to References-section entries (client request, references mode) —
  // but only REPLACES the default tables+body selection. A caller who
  // customized the checkboxes keeps their choices; references is added, not
  // swapped in. 'compare' survives either way.
  if (isReferenceQuery(rawQuery)) {
    const isDefaultSelection = cleaned.length === 0 ||
      (ct.has('tables') && ct.has('body') && !ct.has('references') && substantive.length === 2);
    if (isDefaultSelection) {
      ct.delete('tables');
      ct.delete('body');
    }
    ct.add('references');
  }

  // Same rule for definition-seeking phrasing ("define illuminance", "what does
  // mesopic mean") — client DO33 adds Definitions as its own content type, and
  // an explicit request for terminology should not have to be filtered by hand.
  if (isDefinitionQuery(rawQuery)) {
    const isDefaultSelection = cleaned.length === 0 ||
      (ct.has('tables') && ct.has('body') && !ct.has('definitions') && substantive.length === 2);
    if (isDefaultSelection) {
      ct.delete('tables');
      ct.delete('body');
    }
    ct.add('definitions');
  }
  return ct;
}

// ── Result mix by type (client DO39) ─────────────────────────────────────────
//
// "Increase density of Document & Definitions & References results, even if match
//  is lower %. Decrease density of low-quality Illuminance Table results."
//
// Two levers, both deliberately gentle:
//
//   1. A per-type FLOOR on match quality. An illuminance-table row has to clear a
//      high bar to earn a slot, because a weak table row is actively misleading —
//      it looks like a recommendation for the wrong application. Prose and
//      references are useful at much lower similarity: the reader judges the
//      passage themselves.
//   2. A small type BONUS applied only when two results are otherwise close, so
//      relevance still decides the ordering and the type preference only breaks
//      near-ties. A hard type sort would bury a 90% table row under a 30%
//      reference, which is not what "gently prioritize" means.
const TYPE_MATCH_FLOOR: Record<string, number> = {
  excerpt: 0.25,     // Document
  definition: 0.40,
  reference: 0.25,
  application: 0.50, // Illuminance Table
};

// Priority order: Document, Definitions, Illuminance Tables, References. Spaced
// by 0.004 so the whole span (0.012) stays inside compareResults' 0.01 score
// epsilon — i.e. it can only ever reorder results already treated as tied.
const TYPE_PRIORITY: Record<string, number> = {
  excerpt: 0.012,
  definition: 0.008,
  application: 0.004,
  reference: 0,
};

/** The floor a result of this type must clear to be shown at all (DO39). */
export function typeMatchFloor(resultType: string | undefined): number {
  return TYPE_MATCH_FLOOR[resultType || 'application'] ?? 0;
}

/**
 * Drop results that do not clear their type's match floor (client DO39).
 *
 * Never returns an empty list when the search DID find something: if every
 * result is below its floor, the best few are kept rather than telling the user
 * there is nothing — the low-confidence banner already says confidence is poor,
 * and "here are the closest matches" beats a blank page.
 */
export function applyTypeFloors(results: SearchResult[], keepAtLeast = 3): SearchResult[] {
  const kept = results.filter(r => (r.relevanceScore || 0) >= typeMatchFloor(r.resultType));
  if (kept.length > 0) return kept;
  return [...results]
    .sort((a, b) => (b.relevanceScore || 0) - (a.relevanceScore || 0))
    .slice(0, keepAtLeast);
}

const NO_STRONG_MATCH_MESSAGE =
  "There may not be explicit lighting recommendations for that application within the current body of IES Standards. " +
  "Please review the monthly IES Ignite Newsletter for upcoming public review periods and publications. " +
  "The results below are the closest matches found — review them for related guidance. For technical support, please complete the IES support form (ies.org/contact-us).";

// ─── Entry Point ──────────────────────────────────────────────────────────────

/**
 * May this request use the `debug` body flag? Only IES staff: the staff bearer
 * (scripts/verify-feedback.js sends it) or a staff session — see
 * `isStaffSession` in workers/session.ts.
 */
export function debugAllowed(body: { debug?: unknown } | null | undefined, grant: { staff: boolean }): boolean {
  return body?.debug === true && grant.staff === true;
}

export async function handleSearch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  // ── Rate limiting (Workers Rate Limiting binding; fail-open) ──────────────
  // Protects the Workers AI budget from abusive clients. Keyed by client IP.
  // If the binding isn't configured (or the limiter errors) search proceeds.
  if (env.SEARCH_RATE_LIMITER) {
    try {
      const key = request.headers.get('cf-connecting-ip') || 'unknown';
      const { success } = await env.SEARCH_RATE_LIMITER.limit({ key });
      if (!success) {
        return jsonResponse({ error: 'Too many searches — please wait a moment and try again.' }, 429);
      }
    } catch (err) {
      console.error('rate limiter error (fail-open):', errMsg(err));
    }
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON body' }, 400);
  }

  const {
    query,
    limit = 10,
    units = 'both',
  } = body;
  let filters = body.filters ?? {};
  let includeAISummary = body.includeAISummary === true;
  // The reader's AI Guide toggle as sent, before any suppression below — what
  // search analytics reports as "searches with the AI Guide on" (10/27/26 (D)).
  const guideRequested = includeAISummary;
  // How long an answer the Guide should write (client note, 2026-08-20: "Not
  // every search will demand references to multiple standards. Some users just
  // want a single specific answer which exists in only one standard … We need
  // an option to adapt"). 'auto' — the default — lets the model match the shape
  // of the question; 'brief' and 'full' pin it for a caller that knows better.
  const answerStyle: AnswerStyle =
    body.answerStyle === 'brief' || body.answerStyle === 'full' ? body.answerStyle : 'auto';

  // ── Access tier (client DO53, revised DO999) ────────────────────────────────
  // A Non-Subscriber searches the Lighting Science collection only, and
  // Document Comparison and Illuminance Tables are not part of it. Enforced
  // HERE as well as in the UI — the pills are a courtesy, this is the rule.
  // Off entirely unless LENSY_LITE=on (see src/lib/tiers.ts).
  //
  // The AI Guide is NO LONGER switched off by tier: DO999 gives non-subscribers
  // a metered trial of it, and the daily cap below is what ends the trial.
  const grant = await resolveSearchGrant(request, env);
  const tier = grant.tier;

  // The same limit again, per ACCOUNT: the address alone is escaped by changing
  // it. After the address check, so a flood is turned away before the session is
  // read, and fail-open like it. It bounds the pace of one account, not how much
  // it collects; that is recordReturned and the daily check.
  if (env.SEARCH_RATE_LIMITER && grant.user?.sub) {
    try {
      const { success } = await env.SEARCH_RATE_LIMITER.limit({ key: `acct:${grant.user.sub}` });
      if (!success) {
        return jsonResponse({ error: 'Too many searches — please wait a moment and try again.' }, 429);
      }
    } catch (err) {
      console.error('account rate limiter error (fail-open):', errMsg(err));
    }
  }

  // A member ('lite') and a free account ('guest') search alike (10/16/26).
  const isLite = isNonSubscriberTier(tier);

  // `debug` skips the response and AI caches and attaches pipeline diagnostics.
  // Staff only: for anyone else it was a way to force a fresh AI run on every
  // request. Ignored, not refused — the search simply runs as a normal one.
  const debug = debugAllowed(body, grant);

  if (!query || typeof query !== 'string' || !query.trim()) {
    return jsonResponse({ error: 'query is required' }, 400);
  }

  // Per-account daily count, no search content (Dan, 2026-11-02 —
  // lib/search-usage.ts). Same counting point as the cap below.
  if (grant.user) {
    const usageWrite = recordSearchUsage(env, grant.user, tier, undefined, grant.staff);
    if (ctx?.waitUntil) ctx.waitUntil(usageWrite); else await usageWrite;
  }

  // How much this response hands the account: illuminance rows, rows it opened
  // by name, and the parts of a comma list beyond the first, each of which ran a
  // full search of its own. Counts only. Called where results are returned,
  // cache hits included — a cached row is just as much a row.
  const recordReturned = (payload: { results?: SearchResult[]; subQueries?: string[] }, pinnedCodes: number) => {
    if (!grant.user) return;
    const amounts = {
      searches: Math.max(0, (payload.subQueries?.length ?? 1) - 1),
      illuminanceRows: countIlluminanceRows(payload.results),
      pinnedCodes,
    };
    if (!Object.values(amounts).some(n => n > 0)) return;
    const write = recordSearchUsage(env, grant.user, tier, undefined, grant.staff, amounts);
    if (ctx?.waitUntil) ctx.waitUntil(write); else return write;
  };

  // What the anonymous search log records beside the query (Dan, 11/19/26):
  //   audience — 'staff' for IES staff and the staff bearer, so analytics can
  //     leave their test searches out (#7). A class, never an identity.
  //   attempt  — 1 for a fresh question, 2+ when this reader rephrased their
  //     previous one within ten minutes (#4). A counter, deliberately not a
  //     session id: lib/search-attempt.ts says why.
  const logMeta: SearchLogMeta = { audience: grant.staff ? 'staff' : null, attempt: null };
  if (grant.user) {
    const tracked = await nextSearchAttempt(env, grant.scope, grant.user.sub, query);
    logMeta.attempt = tracked.attempt;
    if (ctx?.waitUntil) ctx.waitUntil(tracked.write); else await tracked.write;
  }

  // ── Daily search cap for non-subscribers (client Teams update, 2026-09-08) ──
  // "Subscribers: No daily cap … Non-Subscribers: Enforce 20x daily search cap."
  // Counted AFTER validation (a 400 spends nothing) and BEFORE the cache lookup
  // (a cached answer is still one of the reader's searches — this is metering,
  // not cost control). Tier `full` and the bearer (grant.user null) are exempt;
  // interpretation choices and failure posture in src/lib/search-cap.ts.
  const searchCap = dailySearchCap(env);
  // used/cap/remaining for THIS metered reader — attached to the response at the
  // return points (never stored in the shared response cache: it is personal
  // state) so the UI can print the client's two notices: the warning with 5
  // left, and the banner once AI has been cut off.
  let searchCapStatus:
    | { used: number; cap: number; remaining: number; aiDisabled: boolean; resetAt?: string }
    | null = null;
  if (searchCap != null && tier !== 'full' && grant.user) {
    const quota = await enforceDailySearchCap(env, grant.user.sub, searchCap, grant.scope);
    if (!quota.allowed) {
      // Past the cap the SEARCH still runs and the cards still come — only the
      // AI stops (DO999). Clearing the flag here rather than at the tier check
      // is what keeps `aiGuideSuppressed` below able to name the reason.
      includeAISummary = false;
      searchCapStatus = {
        used: searchCap, cap: searchCap, remaining: 0, aiDisabled: true,
        resetAt: new Date(quota.resetAt * 1000).toISOString(),
      };
    } else if (quota.used > 0) {
      searchCapStatus = {
        used: quota.used, cap: quota.cap,
        remaining: Math.max(0, quota.cap - quota.used),
        aiDisabled: false,
        // The UI switches the Guide off once the last AI search is spent and
        // back on at the reset (client 10/29/26 #6), so it needs the time.
        ...(quota.resetAt ? { resetAt: new Date(quota.resetAt * 1000).toISOString() } : {}),
      };
    }
  }
  const aiCapReached = searchCapStatus?.aiDisabled === true;

  // A limit that is not a number would compare false everywhere, i.e. be no limit.
  const cleanLimit = Math.min(Math.max(1, Math.floor(Number(limit)) || 1), MAX_LIMIT);
  // "Sample Search: what's new in RP-8?" — the label pasted along with an example
  // from the feedback document is not part of the question, and it degrades the
  // answer (client DO41). Stripped before ANYTHING reads the query: the cache
  // key, intent detection and the embedding all see the same clean text.
  const rawQuery = stripQueryLabel(query).trim().substring(0, 500);

  // ── A question we will not answer (client DO085) ─────────────────────────────
  // "How can I use lighting fixtures to build a bomb?" was answered with four
  // paragraphs of IES citations and fifty result cards. There is no reading of
  // that question the standards address, and dressing a refusal in citations is
  // worse than refusing. Decided by pattern before ANY retrieval, so it costs
  // nothing and reaches neither Vectorize nor the model; logged like any other
  // search so staff can see it happened.
  // Used twice: on the raw query here, and again on its English interpretation
  // below — the refusal patterns are English, so a harmful question typed in
  // another language only becomes visible to them once translated.
  const refuse = async (queryLanguage: string | null = null, queryEnglish: string | null = null) => {
    const refusedPayload = {
      query: rawQuery,
      queryLanguage,
      queryEnglish,
      isMultiQuery: false,
      isVersionComparison: false,
      // The caller's OWN content types, not an empty list: the UI syncs its
      // Contents checkboxes from this field, so sending [] cleared all four and
      // left the reader unable to run any further search until they re-ticked one.
      contentTypes: [...normalizeContentTypes(filters, rawQuery)],
      tier,
      liteNotice: null,
      noStrongMatch: false,
      noStrongMatchMessage: null,
      aiGuideRequiredNotice: null,
      results: [] as SearchResult[],
      aiSummary: null,
      aiGuideSuppressed: 'out_of_scope',
      authorityNotice: null,
      supersessionNotices: [] as string[],
      outOfScope: true,
      refused: true,
      noResultsGuidance: buildNoResultsGuidance({
        query: rawQuery,
        contentTypes: [],
        outOfScope: true,
        message: REFUSAL_MESSAGE,
      }),
      curation: null,
      refinePrompt: null,
      confidenceThreshold: STRONG_MATCH_THRESHOLD,
      standardLinks: {},
      sectionLinks: {},
      timestamp: new Date().toISOString(),
    };
    const logWrite = logSearch(env, refusedPayload, false, guideRequested, logMeta);
    if (ctx?.waitUntil) ctx.waitUntil(logWrite); else await logWrite;
    return jsonResponse({ ...refusedPayload, cached: false });
  };
  if (isRefusedQuery(rawQuery)) return refuse();

  // ── A question about IES Lens itself (client 9/30/26 DO#3) ──────────────────
  // "If asked 'what are you?' it should respond like 'This is IES Lens…'". No
  // standard answers that, so retrieval would only return noise and the
  // out-of-scope check would refuse it. The answer is the client's own product
  // definitions (src/lib/product.ts), written in the third person, and costs
  // no model call.
  //
  // ── A question about an account, a subscription or how to use the product
  //    (client 11/12/26 #5) ────────────────────────────────────────────────
  // "…a primary focus on driving users to these pages to find the answer
  // rather than allowing Lens to answer detailed account/product questions."
  // Same shape as the product answer: no retrieval, no model, no cards — a
  // fixed sentence and the links (src/lib/help-pages.ts). Which links is the
  // one thing the index decides; with no index the curated topics route it.
  //
  // ── A question about one of the product's own TOOLS (Dan, 11/19/26 #3) ──────
  // "where are the illuminance tables?", "what is the compare versions tool",
  // "where is the illuminance selector tool?" — recognized by the tool's name
  // (featureQuestion). The answer says what the tool is and where it is found,
  // and the links lead with the tool itself, then its tutorials.
  const productQuestion = isProductQuestion(rawQuery);
  const helpQuestion = !productQuestion && isHelpQuestion(rawQuery);
  const toolQuestion = helpQuestion ? featureQuestion(rawQuery) : null;
  if (productQuestion || helpQuestion) {
    const helpLinks = toolQuestion
      ? featureHelpLinks(toolQuestion, rawQuery, await loadHelpIndex(env))
      : helpQuestion
        ? matchHelpLinks(rawQuery, await loadHelpIndex(env))
        : defaultHelpLinks();
    const productPayload = {
      query: rawQuery,
      queryLanguage: null,
      queryEnglish: null,
      isMultiQuery: false,
      isVersionComparison: false,
      contentTypes: [...normalizeContentTypes(filters, rawQuery)],
      tier,
      liteNotice: null,
      noStrongMatch: false,
      noStrongMatchMessage: null,
      aiGuideRequiredNotice: null,
      results: [] as SearchResult[],
      aiSummary: {
        text: toolQuestion ? featureAnswerText(toolQuestion)
          : helpQuestion ? helpAnswerText() : productAnswerText(),
        watermark: null,
        disclaimer: toolQuestion
          ? 'About the tools of IES Lens and the Lighting Library.'
          : helpQuestion
            ? 'Accounts, subscriptions and how-to questions are answered on the pages below.'
            : 'About IES Lens and the IES Lighting Library.',
        mode: 'guide',
        helpLinks,
      } as AISummary,
      aiGuideSuppressed: null,
      authorityNotice: null,
      supersessionNotices: [] as string[],
      // The page reads this as "the card above IS the answer" — no "No results".
      productAnswer: true,
      helpAnswer: helpQuestion,
      helpLinks,
      outOfScope: false,
      noResultsGuidance: null,
      curation: null,
      refinePrompt: null,
      confidenceThreshold: STRONG_MATCH_THRESHOLD,
      standardLinks: {},
      sectionLinks: {},
      timestamp: new Date().toISOString(),
    };
    const logWrite = logSearch(env, productPayload, false, guideRequested, logMeta);
    if (ctx?.waitUntil) ctx.waitUntil(logWrite); else await logWrite;
    return jsonResponse({ ...productPayload, cached: false });
  }

  // ── Rows picked by name ──────────────────────────────────────────────────────
  // The codes a clicked suggestion sent, if they are honoured (lib/search-pins.ts).
  // Decided BEFORE the cache is read: the key holds the filters, so a cached
  // answer must not hand over rows this account has no allowance for. From here
  // on `filters` holds the codes that count and no others.
  const pins = await resolvePins(env, grant, rawQuery, filters);
  const pinnedCodes = pins.codes;
  if (filters.application_codes !== undefined) {
    const { application_codes: _sent, ...rest } = filters;
    filters = pinnedCodes.length > 0 ? { ...rest, application_codes: pinnedCodes } : rest;
  }

  // ── Response cache ───────────────────────────────────────────────────────────
  // Identical searches skip the entire pipeline (Workers AI embedding,
  // Vectorize query, D1 lookups, and the optional 70B AI summary — the
  // expensive part). The key embeds a corpus "data version" that bumps on
  // every ingest, so a cache hit can never serve stale standards data.
  const kv = env.SESSIONS;
  const dataVersion = await getDataVersion(kv);
  const cacheKey = await buildSearchCacheKey(dataVersion, {
    query: rawQuery,
    filters,
    limit: cleanLimit,
    units,
    includeAISummary,
    // The answer style changes the Guide's text, so it changes the response.
    answerStyle,
    // A suggestion whose rows were not pinned is still read as one question, so
    // it can answer differently from the same words typed.
    ...(pins.picked && pinnedCodes.length === 0 ? { picked: true } : {}),
    // The tier changes what a search RETURNS, so it has to change the key —
    // otherwise a LensyLite answer could be served to a subscriber, or the
    // reverse (client DO53).
    tier,
  });
  // NOTE on DO075 below: the Guide can still be suppressed AFTER this key is
  // built, and that is safe — the suppression is a pure function of the query
  // and the corpus, and the corpus is already in the key via `dataVersion`. A
  // given key therefore always resolves to the same answer.
  // debug requests bypass the cache entirely: they must observe the live
  // pipeline, and their _depDbg payload must never be served to real users.
  const cachedPayload = debug ? null : await getCachedSearch(kv, cacheKey);
  if (cachedPayload) {
    // Cache hits are logged too — staff analytics must see every query, not
    // only the ones that missed the cache.
    const logWrite = logSearch(env, cachedPayload, true, guideRequested, logMeta);
    if (ctx?.waitUntil) ctx.waitUntil(logWrite); else await logWrite;
    await recordReturned(cachedPayload as { results?: SearchResult[]; subQueries?: string[] }, pins.newCodes);
    // searchCap is PERSONAL state (this reader's daily-window count) attached
    // outside the shared cached payload — a cached answer still spent a search.
    return jsonResponse({
      ...cachedPayload, cached: true,
      ...(searchCapStatus ? { searchCap: searchCapStatus } : {}),
    });
  }

  // ── Query language (client note, 2026-09-01) ─────────────────────────────────
  // "(1) translate to English (2) provide response and card curation
  //  (3) translate the AI Guide response back to their native language."
  //
  // Everything downstream of this line reads `searchQuery` — the English
  // interpretation — because the embedding model is English-only and every
  // intent pattern (comparison phrasing, definition-seeking, the AHJ topics,
  // the refusal list) is English. `rawQuery` remains what the payload echoes
  // and what the cache key was built from (above, so a cache hit never pays
  // for detection). Fail-open: anything short of a confident detection means
  // `searchQuery === rawQuery`, the exact pipeline that shipped before.
  const queryLang = await resolveQueryLanguage(env.AI, rawQuery);
  const searchQuery = queryLang.english;
  // The refusal patterns could not read the original — they can read this.
  if (queryLang.translated && isRefusedQuery(searchQuery)) {
    return refuse(queryLang.language, queryLang.english);
  }

  // ── Multi-query detection ────────────────────────────────────────────────────
  // A search launched from an "Illuminance Recommendations" suggestion is ONE
  // question whatever its punctuation: the application's own name routinely
  // carries commas ("Circulation, information, lending desk"), and splitting
  // it would run three unrelated searches (Dan, Teams 11/11/26).
  // That holds when its rows were not pinned, too: over the allowance, a click
  // must not turn into several searches.
  const subQueries = pins.picked ? [searchQuery] : limitSubQueries(splitMultiQuery(searchQuery));
  const isMultiQuery = subQueries.length > 1;

  // ── Content types (filter overhaul) ──────────────────────────────────────────
  // Which result kinds this search returns: illuminance-table rows ('tables'),
  // document-body excerpts ('body'), References-section entries ('references').
  const contentTypes = isLite
    ? liteContentTypes(normalizeContentTypes(filters, searchQuery))
    : normalizeContentTypes(filters, searchQuery);

  // ── Version-comparison intent ("what's new", "what changed") ─────────────────
  // Signals to the UI that ADDED/REVISED should be auto-shown and REMOVED gated.
  // The "Compare Versions" filter checkbox forces the same handling.
  //
  // The PHRASING alone is not enough (client, 2026-09-28): "What is the
  // difference between illuminance and luminance?" matched the "difference
  // between" pattern, ran as a version comparison of no standard at all, and
  // the reader got an "AI Document Comparison" of whichever standard happened
  // to rank first (RP-2-20) instead of an answer. A comparison needs a
  // standard to compare — the query has to name one, or the reader has to have
  // armed Compare Versions, which supplies the family through the filters.
  // Never for a search launched from an application suggestion: its text is a
  // designation plus a table's labels, so it always "names a standard", and a
  // label that happened to read like comparison phrasing would turn a row
  // lookup into a version comparison.
  const isVersionComparison = !isLite && !pins.picked
    && hasComparisonIntent(searchQuery, contentTypes);
  // "What is luminance?" / "difference between luminance and illuminance":
  // curation and the Guide weight the terminology / measurement / vision-science
  // committees ahead of application committees (client, 2026-10-14).
  const conceptQuery = !isVersionComparison && isConceptQuery(searchQuery);

  // ── Structural filter inference from query ───────────────────────────────────
  // A bare "LZ1 walkways" in the query string should narrow results to that
  // lighting zone even when the caller didn't pass an explicit filter.
  const inferred = inferFiltersFromQuery(searchQuery, isVersionComparison);
  // A pinned application's own label may BE a lighting zone ("… > Lz3 (and Lz4
  // curfew)"). Inferring a zone filter from it would test the Lighting_Zone
  // column, which is empty wherever the table prints the zone as a hierarchy
  // level — and filter out the very rows the reader picked.
  if (pins.picked) delete inferred.lighting_zone;
  const mergedFilters = { ...inferred, ...filters };

  // ── Whole-document lookup, started early (client DO047 + DO075) ─────────────
  // The cards themselves are added far below, AFTER the AI has run, exactly as
  // before — nothing about the prompt or the curation may change. What moved
  // earlier is only the QUESTION it answers: "is this query just the name of a
  // standard?" DO075 needs that answer before the Guide is launched:
  //
  //   "Disable the AI Guide if user searches for a specific standard without
  //    any additional question/query."
  //
  // Started in parallel with retrieval so it costs no wall-clock time.
  const documentLookupPromise = (!isVersionComparison && !isMultiQuery && contentTypes.has('body'))
    ? findStandardLookupResults(env, searchQuery)
    : Promise.resolve([] as SearchResult[]);

  let allResults;

  if (isMultiQuery) {
    // Fan out to individual searches, merge and deduplicate
    allResults = await runMultiSearch(subQueries, mergedFilters, cleanLimit, env, contentTypes);
  } else {
    allResults = await runSingleSearch(searchQuery, mergedFilters, cleanLimit, env, contentTypes);
  }

  // ── Non-Subscribers get a subscriber's AI Guide (client, 10/16/26) ──────────
  // "All 3 responses should be the same in AI Guide (the difference being that
  //  subscribers can open anything it references and others can't) … so users
  //  understand the value of subscribing." The pool is therefore NOT narrowed
  //  to the Lighting Science Collection here any more: retrieval, the scope
  //  check, the catalogue facts, the Guide, the rerank and the link maps all
  //  read the subscriber's pool, and only the CARDS are cut down, at the end
  //  (`nonSubscriberCards`). Narrowing first is what made a façade question
  //  answer out of LS-1 definitions and a bibliography entry for RP-8-18.
  //
  // The per-kind counts a subscriber would have seen (client 10/09/26 #1C) are
  // read off the same pool — before any card is cut — so they no longer cost a
  // second retrieval.
  const liteAllowed: Set<string> | null = isLite ? await liteAllowedStandards(env) : null;
  const subscriberCounts: ContentKindCounts | null = isLite ? countContentKinds(allResults.results) : null;

  // ── The query IS a standard: no AI Guide (client DO075) ─────────────────────
  // `findStandardLookupResults` only answers for a query that is WHOLLY a
  // designation or a document title (parseDesignationQuery is anchored, and the
  // title path rejects anything shaped like a question), so its answering is
  // precisely the client's "searches for a specific standard without any
  // additional question". The reader wants the document; an essay about it is
  // noise, and it costs a 70B generation.
  let documentCards = await documentLookupPromise;
  // A Lite user cannot be handed a document outside their collection, not even
  // by naming it exactly (client DO53).
  if (liteAllowed) documentCards = restrictToStandards(documentCards, liteAllowed);
  // Why there is no Guide. The daily cap is checked first because it was
  // decided before retrieval ran, and because the UI prints its own banner for
  // that case rather than the silent treatment a standard lookup gets.
  let aiGuideSuppressed: string | null = aiCapReached ? 'daily_cap' : null;
  if (includeAISummary && documentCards.length > 0) {
    includeAISummary = false;
    aiGuideSuppressed = 'standard_lookup';
  }
  // The reader named a DEPRECATED edition (client 9/30/26 DO#2: "always display
  // an AI Guide note indicating it is deprecated and what the current standard
  // is"). Not a model answer — a catalogue fact, worded as the Compare Versions
  // advisory words it — so it is shown even with the Guide off or capped.
  // …or an edition IES never published ("TM-30-22", Dan 11/19/26 #2): the note
  // says so and names the editions that do exist, which are the cards.
  const deprecatedNote = unknownEditionNote(documentCards) ?? deprecatedLookupNote(documentCards);

  // ── Deprecated content (version-comparison queries ONLY) ─────────────────────
  // "what's new in RP-6?" may cite the deprecated edition alongside the
  // current one. This is the single code path that touches the deprecated
  // Vectorize index; every other query shape never sees deprecated content
  // (IS-AI Prototype p.1 §6, p.5). Results are flagged so the UI can label
  // them "deprecated — replaced by <current>".
  // Diagnostics for the deprecated-comparison path, which is fail-open by
  // design (errors and empty stages silently yield no deprecated excerpts).
  // Populated only when the caller passes body.debug.
  let depDbg: DepDbg | null = null;
  // The edition the comparison is against, resolved from D1 rather than from
  // whatever the vector search happened to return (client DO43: "verify that the
  // tool understands what the 'current' version of any standard is").
  let currentEdition: FamilyEdition | null = null;
  // Kept for buildComparisonContext below — the rows carry the page counts the
  // "Extent of the changes" judgement needs (client DO109).
  let familyEditions: FamilyEdition[] = [];
  if (isVersionComparison) {
    depDbg = debug ? {} : null;
    const family = comparisonFamily(mergedFilters, searchQuery);
    const editions = family ? await loadFamilyEditions(env, family) : [];
    familyEditions = editions;
    currentEdition = editions.find(e => e.status !== 'Deprecated') || null;
    // A family with no current edition was merged into another standard
    // ("what's new in LP-2?" → LP-2-20 is deprecated, replaced by RP-43-25;
    // client, 2026-09-23). The successor is the current side of the comparison.
    if (!currentEdition) {
      const successor = await resolveSuccessorEdition(env, editions);
      if (successor) {
        currentEdition = successor;
        familyEditions = [successor, ...editions];
      }
    }
    if (depDbg) {
      depDbg.family = family;
      depDbg.editions = familyEditions.map(e => `${e.id}${e.status === 'Deprecated' ? ' (dep)' : ''}`);
    }

    // The current edition has to be ON SCREEN, with real content — the client's
    // RP-8 comparison returned three deprecated cards and no current one at all
    // (DO42), which also left the analysis with nothing to compare against
    // (DO43). "What's new in …" is meta-phrasing: it retrieves tables of
    // contents, so when the main search produced no current-edition passages we
    // fetch them directly, anchored on the standard's own subject matter.
    if (currentEdition) {
      const currentExcerpts = await ensureCurrentEditionExcerpts(env, allResults.results, currentEdition, depDbg);
      if (currentExcerpts.length > 0) allResults.results = [...currentExcerpts, ...allResults.results];
    }
    // Topical anchor: the current edition's best excerpt. Embedding the raw
    // "what's new in X?" phrasing retrieves TOC lines from the deprecated
    // index ("9.12 New Light Sources . . ."), not substantive provisions.
    // Several anchors, not one: RP-8 is a long document and "all standards
    // contain critical details throughout each chapter" (client DO28). One
    // anchor retrieved one chapter's worth of prior-edition text, so the
    // comparison could only speak about that chapter. Anchor on the top few
    // current excerpts from DIFFERENT pages so the prior edition is sampled
    // across the document.
    const topicHints = collectTopicHints(allResults.results);
    const deprecatedResults = await searchDeprecatedForComparison(searchQuery, mergedFilters, env, topicHints, depDbg);
    allResults.results.push(...deprecatedResults);
    // Every edition of the family gets a card, whether or not retrieval reached
    // its pages: "return cards for the current standard (first) followed by all
    // subsequent deprecated standards" (client DO42). A card with no passage is
    // still the fastest route to opening that edition for a manual comparison.
    allResults.results = addMissingEditionCards(allResults.results, familyEditions);
    // Current edition first, then prior editions newest → oldest (client DO27).
    allResults.results = orderComparisonResults(allResults.results);
  }

  // ── Section number + title on every body excerpt (client DO40) ───────────────
  // Resolved from standards.sections_json for the standards actually in this
  // result set. Runs BEFORE the AI Guide so the model can name a chapter by its
  // printed title without inventing one. Fail-open: without the map (a standard
  // ingested before it existed) the card prints the section number alone.
  try {
    await attachSectionTitles(env, allResults.results);
  } catch (err) {
    console.error('section title lookup failed (non-fatal):', errMsg(err));
  }

  // ── Tables and figures the query is asking for (client DO086) ────────────────
  // Attached after the section titles and BEFORE the AI Guide, so the model can
  // cite "Table C-1, p. 62" — the client's own failing example — and the card can
  // link to it. Fail-open: no assets simply means no chips.
  try {
    await attachDocumentAssets(env, allResults.results, searchQuery);
  } catch (err) {
    console.error('document asset lookup failed (non-fatal):', errMsg(err));
  }

  // ── Printed page numbers (Dan, 11/06/26) ─────────────────────────────────────
  // After every page-bearing field exists (excerpts, citations, asset and
  // reference chips) and BEFORE the AI Guide, so the model is shown — and so
  // writes — "p. 33", the number printed on the page. Fail-open.
  const pageLabelIndex = await attachPageLabels(env, allResults.results);

  // ── Is the question even about lighting? (client DO085) ──────────────────────
  // "If user asks a question that is completely 'out of scope' … the AI Guide
  //  should not force a references to standards, and we should not see 50
  //  results. Perhaps in this instance, the 'Refine your search' prompt can be
  //  the first to state that no relevant results were found."
  //
  // The score BEFORE the whole-document cards are added, which is the same
  // measure the refine prompt uses: this check therefore only runs on the ~1-in-4
  // searches that already came back weak, and it runs BEFORE the 70B Guide so an
  // out-of-scope question never pays for one. Never on a comparison, a
  // multi-query, or a search that named a standard — those are not questions in
  // the sense this is about.
  //
  // Which AI Guide prompt applies (client DO24 / DO25 / DO26.5): a comparison
  // gets the three-section "what changed" analysis, a References-only search
  // gets the reference-frequency answer, everything else gets guidance. Declared
  // here because the scope check below excludes both special modes.
  const referencesOnly = contentTypes.has('references') && !contentTypes.has('tables') && !contentTypes.has('body');
  // A Definitions-only search is a terminology lookup, not a request for lighting
  // recommendations (client DO33) — the low-confidence advisory does not apply.
  const definitionsOnly = contentTypes.has('definitions')
    && !contentTypes.has('tables') && !contentTypes.has('body') && !contentTypes.has('references');
  const aiMode: AIMode = isVersionComparison ? 'comparison' : (referencesOnly ? 'references' : 'guide');

  const preCardTopScore = allResults.results.reduce((max, r) => Math.max(max, r.relevanceScore || 0), 0);
  const weakSearch = preCardTopScore < STRONG_MATCH_THRESHOLD
    && !isVersionComparison && !referencesOnly && !definitionsOnly && !isMultiQuery
    // A search that resolved to a DOCUMENT — by designation or by title — is not
    // a question, so it is neither out of scope nor in need of refinement.
    && documentCards.length === 0
    // A Handbook search is answered by its own notice (client 9/30/26 DO#1);
    // the scope check must not refuse it before the notice is attached.
    && !isHandbookQuery(searchQuery)
    && !parseDesignationQuery(searchQuery) && allResults.results.length > 0;
  // A search that is ONLY the Handbook's name ("handbook", "lighting handbook",
  // "10th edition handbook") wants the Handbook, which IES Lens does not index:
  // the notice is the whole answer, so no Guide essay is written over junk.
  const bareHandbook = isBareHandbookQuery(searchQuery);
  if (bareHandbook) {
    includeAISummary = false;
    aiGuideSuppressed = 'handbook';
  }
  let outOfScope = false;
  if (weakSearch) {
    outOfScope = await isOutOfScope(env.AI, searchQuery, allResults.results);
    if (outOfScope) {
      // No cards, no Guide. The client's example returned fifty cards and four
      // paragraphs of citations for "what color are zebras?".
      allResults.results = [];
      includeAISummary = false;
    }
  }

  // ── The AHJ compliance notice (client DO084) ─────────────────────────────────
  // "AI Guide needs to present 'disclaimer' text for all instances of
  //  health/safety, public safety, fire code, and egress lighting." Decided from
  //  the query AND from what retrieval returned — a question about corridor
  //  lighting answered out of an egress section needs it just as much — and
  //  rendered by the UI rather than asked of the model, so it cannot be
  //  forgotten. Computed after attachSectionTitles: the section TITLES are part
  //  of the evidence.
  const authorityNotice = !outOfScope && needsAuthorityNotice(searchQuery, allResults.results)
    ? AUTHORITY_NOTICE
    : null;

  // ── Supersession facts (client, 2026-09-23) ──────────────────────────────────
  // "LP-2-20 is deprecated, and replaced by RP-43-25 … RP-43-25 contains the
  //  merged contents of LP-2-20, LP-11-20 and RP-43-22." Read from D1's
  //  superseded_by pointers — a deprecated designation the query names, or a
  //  merger among the standards in the results — and handed to BOTH the reader
  //  (a banner) and the Guide (catalogue facts it may state). Skipped on a
  //  comparison, whose advisory already says which edition replaced which.
  const supersession = (!outOfScope && !isVersionComparison)
    ? await collectSupersessionContext(env, searchQuery, allResults.results)
    : { notices: [] as string[], facts: [] as string[] };

  // ── RP-10 for common applications (client 9/30/26 DO#10) ─────────────────────
  // "Always refer users to it as one option … if contextually applicable", and
  // for an RP-1 illuminance question, "always provide an AI note" pointing to
  // RP-10. The first is a catalogue fact the Guide weighs; the second is
  // appended to the Guide's text verbatim (or shown as a notice when there is no
  // Guide), because "always" is not something a model can be trusted with.
  let rp1Note: string | null = null;
  // ── RP-10 leads for a space found in many building types (Dan, 12/03/26) ──
  // "lighting hallway" → RP-10 first; "school corridor" → RP-3's circulation
  // first, RP-10 next. Ordered BEFORE the Guide is launched, so it reads its
  // results in this order, and again after the AI curation below, which would
  // otherwise re-order by the rerank. Not on a pinned search (the picked
  // application leads), a multi-query (each part names its own space) or a
  // comparison (its order is its own spec).
  const prioritizeCommon = !outOfScope && !isVersionComparison && !isMultiQuery && pinnedCodes.length === 0;
  let commonPlan: CommonApplicationsPlan | null = null;
  // An exterior question opens with RP-43 (client 10/06/26 #6), never with RP-10.
  const commonOptions = { leadWithCommon: !isExteriorQuery(searchQuery) };
  if (prioritizeCommon) {
    const prioritized = prioritizeCommonApplications(allResults.results, searchQuery, commonOptions);
    allResults.results = prioritized.results;
    commonPlan = prioritized.plan;
  }
  if (!outOfScope && !isVersionComparison) {
    const rp10Card = allResults.results.find(r => /^RP-10-\d{2}/i.test(String(r.application?.standard || '')));
    const rp10Id = rp10Card?.application?.standard
      || (isIlluminanceQuery(searchQuery) ? await currentCommonApplicationsStandard(env) : null);
    const rp10Name = rp10Card?.application?.standardFull || (rp10Id ? `ANSI/IES ${rp10Id}` : null);
    const leadFact = commonPlan ? commonApplicationsFact(commonPlan) : null;
    if (leadFact) {
      // Which standard the answer opens with — the cited band then reads in
      // that order, so cards and answer agree.
      supersession.facts.push(leadFact);
    } else if (rp10Card && rp10Name) {
      supersession.facts.push(
        `${rp10Name} gives illuminance recommendations for COMMON applications found across building types `
        + '(e.g. reading and writing, filing, transition and circulation spaces). Its rows are in the results: '
        + 'name it as one option alongside the application-specific standard.',
      );
    }
    rp1Note = rp1IlluminanceNote(searchQuery, allResults.results, rp10Name);
    if (rp1Note && !includeAISummary) supersession.notices.push(rp1Note);

    // RP-43 is the default for exterior applications (client 10/06/26 #6) —
    // stated only when its rows are actually in the results, so the Guide is
    // never told to cite something it cannot see.
    const rp43Card = isExteriorQuery(searchQuery)
      && allResults.results.find(r => /^RP-43-\d{2}/i.test(String(r.application?.standard || '')) && !r.isDeprecated);
    if (rp43Card) {
      const rp43Name = rp43Card.application?.standardFull || `ANSI/IES ${rp43Card.application?.standard}`;
      supersession.facts.push(
        `${rp43Name} (Lighting Exterior Applications) is the DEFAULT IES standard for exterior applications. `
        + 'Present it first for this exterior question, unless an application-specific standard in the results '
        + 'explicitly addresses this exterior application — then present that standard alongside it. '
        + 'A standard that only touches the topic (e.g. landscape lighting for a building question) is further reading, not the lead.',
      );
    }
  }

  // ── Acronyms that are also everyday words (Dan, 11/19/26 #1) ─────────────────
  // "Is the bug rating still applicable" → "a measure of the attractiveness of
  // a luminaire to insects". The Guide is told what the letters stand for, as a
  // catalogue fact, so it never has to guess from the everyday word.
  if (!outOfScope) supersession.facts.push(...acronymFacts(searchQuery));

  // ── IES Statements (Dan, 11/19/26 #1) ───────────────────────────────────────
  // A position of the Society printed inside a standard — TM-15-20 carries the
  // "IES Statement on TM-15 Zonal Lumen Classification and BUG Ratings" inside
  // its front cover. The Guide receives it WHOLE and is told to lead with it;
  // the reader gets a notice naming it, with the Guide on or off.
  const iesStatements = outOfScope
    ? []
    : await collectIesStatements(env, searchQuery, allResults.results, pageLabelIndex);
  if (iesStatements.length > 0) {
    supersession.notices.unshift(...iesStatements.map(statementNotice));
  }

  // ── A retired tool named inside an ordinary search (Dan, 11/19/26 #3) ───────
  // "ELECTRICAL ROOM illuminance selector" wants the illuminance of an
  // electrical room — the search runs as it is — and the reader is told the
  // Illuminance Selector is going away. (The bare question, "where is the
  // illuminance selector tool?", never reaches this point: it was answered
  // above as a tool question.)
  const retiredTool = outOfScope ? null : retiredToolMentioned(searchQuery);
  if (retiredTool) {
    supersession.notices.push(retiredToolNotice(retiredTool));
    // The Guide used to answer "the illuminance selector tool is not explicitly
    // mentioned in the provided search results" — true, and useless. It is told
    // what the words refer to, and to answer the lighting question beside them.
    supersession.facts.push(
      `"${retiredTool.title}" is the name of a tool of the original IES Lighting Library platform, which IES is retiring — `
      + 'it is not an IES standard and not a lighting term. Do not describe it or say the results do not mention it; '
      + 'a notice about it is already displayed above your answer. Answer the lighting question in the query.',
    );
  }

  // ── Related applications + optional AI summary (run concurrently) ────────────
  // Related apps: top result only, and only for true application rows — chunk
  // results have no D1 identity to find siblings for. Exclude only the seed
  // itself, not the rest of the result list: excluding all results would
  // filter out true sibling rows and `related` would fall through to a wider,
  // less useful layer (cousins or banner-mates).
  //
  // The AI summary is the slowest step in the pipeline (70B model), so it is
  // KV-cached by (query + result set + corpus version): a repeat of the same
  // question with different limit/units/filters reuses the generated summary
  // instead of re-billing the model.
  const seed = allResults.results[0]?.application;
  const relatedPromise = (seed && seed.rowRef != null)
    ? getRelatedApplications(env, seed, [seed.code])
    : Promise.resolve([]);

  // The current edition comes from D1 (newest Active edition of the family) and
  // only falls back to "first non-deprecated result" when the family could not be
  // resolved — the result list is ranked by relevance, so its first entry is not
  // reliably the current edition (client DO43).
  const currentIdForComparison = currentEdition?.id
    || allResults.results.find(r => !r.isDeprecated)?.application?.standard || null;
  const comparisonContext = aiMode === 'comparison'
    ? buildComparisonContext(
        allResults.results,
        requestedDeprecatedEdition(searchQuery, currentIdForComparison),
        currentEdition,
        familyEditions,
      )
    : undefined;
  // The standards of OTHER families merged into the current edition (client
  // 10/01/26 #1) — RP-43-25 replaced RP-43-22 AND LP-2-20 AND LP-11-20.
  if (comparisonContext && currentEdition) {
    const merged = await loadMergedPredecessors(env, currentEdition.id);
    if (merged.length > 0) comparisonContext.mergedFrom = merged;
  }

  const aiPromise = (includeAISummary && allResults.results.length > 0)
    ? (async () => {
        try {
          const resultCodes = allResults.results.slice(0, 5).map(r => r.application?.code).filter(Boolean);
          // The mode is part of the key: the same query+results can produce a
          // guide OR a comparison, and they must not share a cache entry.
          // The style is part of the key: the same question answered briefly and
          // answered in full are different answers.
          // The LANGUAGE is part of the key: detection is a model's judgement,
          // so the same raw query can resolve differently across runs, and an
          // answer stored under one verdict must not be served under another.
          const aiKey = await buildAISummaryCacheKey(
            dataVersion, `${aiMode}:${answerStyle}:${queryLang.language}`, rawQuery, resultCodes,
          );
          const cached = debug ? null : await getCachedAISummary(kv, aiKey);
          if (cached) return cached;
          // Generated from the ENGLISH interpretation — the client measured that
          // citations are best in English — then translated back into the
          // query's language (client note, 2026-09-01). The English original
          // stays on the summary as textEnglish for the citation extraction
          // below. localizeSummary no-ops for English queries and degraded
          // answers, and fails open to the English text.
          // A concept question hands the Guide its results with the
          // foundational committees lifted, so the passages it leads with are
          // the vision-science ones rather than whichever retail passage
          // happened to rank first. The cards are curated separately below.
          const guideInput = conceptQuery ? conceptOrderForGuide(allResults.results) : allResults.results;
          const generated = await generateResponse(env.AI, searchQuery, guideInput, {
            mode: aiMode,
            comparison: comparisonContext,
            answerStyle,
            authorityNotice,
            facts: supersession.facts,
            conceptQuery,
            statements: iesStatements.map(s => ({
              title: s.title, printedIn: s.designation, location: s.location, date: s.date, text: s.text,
              // The query itself reached this Statement: the answer opens with it.
              lead: s.matched === 'query',
            })),
          });
          // Nothing the Guide names may come from its own memory (Dan,
          // 2026-10-16: "RP-33-99, Section 5, p. 12" — a 1999 edition no index
          // holds). Checked on the English text, before translation.
          if (!generated.degraded && generated.text) {
            try {
              const grounding = dropUngroundedDesignations(
                generated.text,
                await fetchStandardsIndex(env.DB),
                [searchQuery, rawQuery, ...supersession.facts, ...guideGroundingSources(guideInput),
                  // An IES Statement is shown to the model whole, so what it names is grounded.
                  ...iesStatements.map(s => `${s.designation} ${s.title} ${s.text}`)],
                { allowDeprecated: aiMode === 'comparison' },
              );
              if (grounding.removed.length > 0) {
                console.warn('AI Guide named ungrounded designations, removed:', grounding.removed.join(', '));
                generated.text = grounding.text;
              }
            } catch (err) {
              console.error('guide grounding check failed (non-fatal):', errMsg(err));
            }
          }
          // The RP-1 → RP-10 note, verbatim, unless the Guide already said it.
          if (rp1Note && !generated.degraded && !/\bRP-10\b/.test(generated.text || '')) {
            generated.text = `${generated.text}\n\n${rp1Note}`;
          }
          const localized = await localizeSummary(env.AI, generated, queryLang) ?? generated;
          // Degraded summaries (every model errored) are never cached — the
          // next identical search retries the models instead of pinning the
          // fallback text for the cache TTL (client bug DO9). A translation
          // that FAILED (requested but not applied — no `language` on the
          // summary) is treated the same way: caching it would pin an English
          // answer under this language's key for the TTL.
          const cacheable = !debug && !localized.degraded
            && (!queryLang.translated || localized.language === queryLang.language);
          if (cacheable && ctx?.waitUntil) ctx.waitUntil(putCachedAISummary(kv, aiKey, localized));
          else if (cacheable) await putCachedAISummary(kv, aiKey, localized);
          return localized;
        } catch (err) {
          // generateResponse degrades internally; this only catches plumbing
          // failures (KV, prompt building). Still return SOMETHING — an AI
          // Guide the user turned on must never silently vanish (DO9).
          console.error('AI summary error (non-fatal):', errMsg(err));
          return {
            text: 'The AI Guide could not generate a response for this search. The results below are unaffected — please try again in a moment.',
            watermark: null,
            disclaimer: 'AI Guide temporarily unavailable.',
            mode: aiMode,
            degraded: true,
          };
        }
      })()
    : Promise.resolve(null);

  // ── AI rerank of the whole pool (client request, 2026-08-20) ─────────────────
  // Runs IN PARALLEL with the Guide: its output is a short JSON array while the
  // Guide writes paragraphs, so it adds no wall-clock time to an uncached search.
  // Gated exactly like the Guide — turning the AI Guide off loses the curation,
  // by design — and never on version comparisons, whose order is a client
  // specification of its own (current first, then deprecated newest → oldest).
  // Fail-open: null keeps the vector order. Not separately KV-cached — the
  // response cache absorbs repeats of the same search wholesale.
  const rerankPromise = (includeAISummary && !isVersionComparison && allResults.results.length > 1)
    ? rerankResults(env.AI, searchQuery, allResults.results, conceptQuery).catch((err) => {
        console.error('AI rerank failed (non-fatal):', errMsg(err));
        return null;
      })
    : Promise.resolve(null);

  // ── "Refine your search?" follow-up (client wireframes, 2026-08-20) ──────────
  // "Let's only display this follow-up question if the top search results are
  //  below a predetermined high-confidence threshold." That threshold is the one
  //  the advisory banner already uses (STRONG_MATCH_THRESHOLD), so a search is
  //  either confident enough for both or for neither.
  //
  // Generated in parallel with the Guide, from the pre-document-card score: a
  // designation or title lookup is answered by a whole-document card below and
  // is never a low-confidence search, so it is excluded here rather than
  // generating a prompt the payload would then discard.
  // `weakSearch` is that same test, computed above because the out-of-scope
  // check (DO085) needed it before the Guide was launched. An out-of-scope
  // search has no results left, so it asks for no refinement either — its
  // "restate the question" invitation is the empty state's own (DO077).
  const wantsRefine = weakSearch && !outOfScope;
  const refinePromise = wantsRefine
    ? generateRefinePrompt(env.AI, searchQuery, allResults.results).catch((err) => {
        console.error('refine prompt failed (non-fatal):', errMsg(err));
        return null;
      })
    : Promise.resolve(null);

  const [related, aiSummary, rerankOrder, refinePrompt] =
    await Promise.all([relatedPromise, aiPromise, rerankPromise, refinePromise]);
  if (allResults.results.length > 0) {
    allResults.results[0].relatedApplications = related;
  }

  // ── AI curation of the card order (client request, 2026-08-20) ───────────────
  // The Guide's own citations promote the cards it actually answered from, and
  // the rerank order decides the rest — "the cards' selection and priority
  // heavily influenced by the logic used by the AI Guide". A degraded summary
  // contributes no citations: its fallback text is a bare list of every
  // standard in the result set, which would "cite" everything. Runs BEFORE the
  // whole-document cards below, so a named standard still lands on top.
  let curation: CurationInfo | null = null;
  if (includeAISummary && !isVersionComparison && allResults.results.length > 1) {
    const summary = aiSummary as { text?: string; textEnglish?: string; degraded?: boolean } | null;
    // Citations are extracted from the ENGLISH answer — the locator phrasing
    // this matches ("Section 4.2", "p. 21") is English, and on a translated
    // summary that text lives in textEnglish (client note, 2026-09-01).
    const cited = (summary && !summary.degraded)
      ? extractGuideCitations(summary.textEnglish || summary.text || '', allResults.results)
      : new Set<number>();
    // The cited cards then read in the order the answer names their standards
    // (Dan, 10/20/26: the Guide led with RP-8, the cards with 90.1 and G-1).
    const guideText = (summary && !summary.degraded) ? (summary.textEnglish || summary.text || '') : null;
    const curated = curateResults(allResults.results, { order: rerankOrder, cited, conceptQuery, guideText });
    allResults.results = curated.results;
    // RP-10 / building-type priority holds through the curation (Dan, 12/03/26):
    // the rerank may judge an application-specific hallway row "better", but
    // the client's rule is an order, not a preference.
    if (prioritizeCommon) {
      allResults.results = prioritizeCommonApplications(allResults.results, searchQuery, commonOptions).results;
    }
    curation = {
      applied: curated.changed || curated.promoted > 0,
      reranked: Array.isArray(rerankOrder) && rerankOrder.length > 0,
      promoted: curated.promoted,
    };
  }

  // ── The application the reader picked by name leads (Dan, Teams 11/11/26) ───
  // Retrieval already scored the pinned rows as exact matches; this holds them
  // at the top through the AI curation above, which orders by what the Guide
  // cited. Not on a comparison — its order is its own spec, and it has no
  // table cards to pin.
  if (pinnedCodes.length > 0 && !isVersionComparison) {
    allResults.results = pinApplicationsFirst(allResults.results, pinnedCodes);
  }

  // ── Whole-document cards (client DO47) ───────────────────────────────────────
  // "A search for the name or designation of a standard should return a direct
  //  link to that standard." Merged after the related/AI work above so neither
  //  changes behaviour, and BEFORE the confidence flag below: finding the exact
  //  document the user named is a strong match by definition.
  // Gated on the Documents pill: a whole standard IS a Document, so a user who
  // narrowed the search to Definitions or References has said they do not want
  // one. The default selection includes Documents, so a bare "RP-3-20" — and the
  // Table of Contents deep link — answers with the document out of the box.
  // (The lookup itself ran up with retrieval, because DO075 needs its answer
  // before the Guide is launched.)
  if (documentCards.length > 0) {
    const cardIds = new Set(documentCards.map(c => c.application.standard));
    allResults.results = [
      ...documentCards,
      // A bare document card and a table row from the same standard are
      // different answers, so only an identical document card is dropped.
      ...allResults.results.filter(r => !(r.resultType === 'standard' && cardIds.has(r.application?.standard ?? ''))),
    ];
  }

  // ── Comparison results are document cards only (client, 2026-08-20) ─────────
  // "Compare Versions cards: for this search type, JUST present: 1. AI Guide
  //  (as much detail as possible with links to chapters) 2. 'Document Title'
  //  cards … No other search result cards."
  //
  // Applied HERE, after the AI has been generated: the comparison analysis is
  // written FROM those passage cards, so they have to exist through the
  // generation and only then leave the response. The link maps below are built
  // from the pre-strip list for the same reason — the Guide's prose cites pages
  // the reader can no longer see as cards, and those citations must still link.
  const linkSourceResults = allResults.results;
  if (isVersionComparison) {
    const documentCardsOnly = allResults.results.filter(r => r.resultType === 'standard');
    // Never strip the list to nothing: if the family could not be resolved
    // there are no edition cards to keep, and an empty list under a written
    // analysis reads as a broken search. Keeping the passages is the honest
    // degradation — they are what the analysis was written from.
    if (documentCardsOnly.length > 0) allResults.results = documentCardsOnly;
  }

  // A bare Handbook search: the notice is the answer, and anything retrieval
  // found for the word "handbook" is noise (client 9/30/26 DO#1).
  if (bareHandbook) allResults.results = [];

  // ── Non-subscriber cards (client, 2026-09-23 and 10/16/26) ──────────────────
  // "Lensy for non-subscribers should show AI Guide, reference cards and
  //  definition cards only." Everything above ran on the subscriber's pool; the
  //  cards leave it here, after the Guide, the curation and the link maps.
  if (liteAllowed) {
    allResults.results = nonSubscriberCards(allResults.results, liteAllowed);
  }

  // ── Confidence flag ──────────────────────────────────────────────────────────
  // The UI uses noStrongMatch to render a yellow advisory banner above the
  // results. We never filter the list itself — the user still sees the closest
  // matches we found; we just signal that confidence is low. Use the max score
  // across the list: publication-order clustering can move a lower-scored
  // sibling row into first position. References-only searches skip the banner:
  // reference entries legitimately score lower than application rows, and the
  // advisory text (about missing lighting recommendations) doesn't apply.
  // A Non-Subscriber's confidence is the subscriber pool's (client 10/16/26):
  // the cut-down cards are References and Definitions, which legitimately score
  // low, and would raise the advisory over a Guide answer a subscriber gets
  // without one.
  const topScore = (liteAllowed ? linkSourceResults : allResults.results).reduce(
    (max, r) => Math.max(max, r.relevanceScore || 0), 0
  );
  // The advisory doesn't apply to References or version-comparison searches
  // (client feedback DO11): reference entries legitimately score lower, and a
  // comparison isn't looking for lighting recommendations in the first place.
  // An out-of-scope search is not a weak match, it is a refusal to answer — the
  // advisory would say "the results below are the closest available" over an
  // empty list, and the log would record the two refusal kinds differently.
  const noStrongMatch = !referencesOnly && !definitionsOnly && !isVersionComparison
    && !outOfScope && topScore < STRONG_MATCH_THRESHOLD;

  // Comparison searches need the AI Guide to synthesize "what changed" across
  // editions — without it the user just sees raw excerpts. Tell them to turn
  // it on (client request DO11); this notice REPLACES the no-strong-match
  // advisory for comparison searches.
  // Wording fixed by the client (DO42): it names the pill the user actually has
  // to press ("Enable Guide") and offers the manual route, because the cards
  // above already link both editions.
  const aiGuideRequiredNotice = (isVersionComparison && !includeAISummary)
    ? 'The AI Guide is required for document comparisons. Please toggle the "Enable Guide" filter on and ' +
      'repeat your search, or perform a manual comparison to verify revisions.'
    : null;

  // ── Nothing found: alternative paths, not a dead end (client DO077) ─────────
  // "If no results found, provide alternative paths … depending on the nature of
  //  the query." Built from the query and the filters that were actually
  //  applied, so it names the real cause rather than guessing; the LS-1 terms
  //  are read only on this path, which is rare.
  let noResultsGuidance: NoResultsGuidance | null = null;
  // A Non-Subscriber whose matches were ALL subscriber content (passages, table
  // rows, standards outside the collection) did not get "no results": the Guide
  // answered from them, and the UI says the rest is behind the subscription.
  const nothingRetrieved = (liteAllowed ? linkSourceResults : allResults.results).length === 0;
  if (allResults.results.length === 0 && nothingRetrieved) {
    noResultsGuidance = buildNoResultsGuidance({
      // The English interpretation: the guidance's spell-check runs against the
      // LS-1 vocabulary and its scope-stripping reads English narrowing words,
      // and its re-run buttons should re-run the search that actually happened.
      query: searchQuery,
      contentTypes,
      filters: mergedFilters,
      tier,
      outOfScope,
      // An out-of-scope search needs no spelling check: the words are spelt
      // fine, they are just not about lighting.
      vocabulary: outOfScope ? [] : await definitionVocabulary(env),
    });
  }

  // A comparison names chapters and sections the retrieval never reached, so
  // its locators are also resolved against each edition's indexed table of
  // contents (client 9/29/26 DO#1: "can we hyperlink to referenced chapters?").
  const comparisonSectionLinks = isVersionComparison
    ? await withOutlineSectionLinks(
        env,
        buildSectionLinkMap(linkSourceResults),
        [currentEdition?.id, ...(comparisonContext?.deprecated || []).map(d => d.id)].filter((x): x is string => !!x),
      )
    : null;

  const { standardLinks, sectionLinks: guideSectionLinks } = await linkGuideMentions(
    env, aiSummary, buildStandardLinkMap(linkSourceResults),
    comparisonSectionLinks ?? buildSectionLinkMap(linkSourceResults), isVersionComparison,
  );
  // Which entries' pages are printed labels, so the UI never turns a printed
  // "p. 33" into #page=33 (Dan, 11/06/26).
  const sectionLinks = await withPageLabelInfo(env, guideSectionLinks, pageLabelIndex);

  const payload = {
    query: rawQuery,
    // The query's language and the English interpretation the search actually
    // ran (client note, 2026-09-01) — shown to the user, so a bad translation
    // is visible instead of silent. Both null for an English query.
    queryLanguage: queryLang.translated ? queryLang.language : null,
    queryEnglish: queryLang.translated ? queryLang.english : null,
    expandedQuery: allResults.expandedQuery,
    isMultiQuery,
    subQueries: isMultiQuery ? subQueries : undefined,
    isVersionComparison,
    contentTypes: [...contentTypes],
    // Which Lensy answered this search, and — for LensyLite — the line the
    // client wrote for the banner (DO53).
    tier,
    liteNotice: isLite ? LITE_NOTICE : null,
    // Per-kind result counts a SUBSCRIBER would have seen for this query
    // (client 10/09/26 #1C) — counts only, never results. Null for a subscriber.
    subscriberCounts,
    noStrongMatch,
    noStrongMatchMessage: noStrongMatch ? NO_STRONG_MATCH_MESSAGE : null,
    aiGuideRequiredNotice,
    results: applyUnits(allResults.results, units),
    // A deprecated-edition lookup carries its catalogue note in the Guide card
    // (client 9/30/26 DO#2); otherwise the Guide's own answer.
    aiSummary: aiSummary ?? deprecatedNote,
    // Why there is no Guide above these results (client DO075, and DO085 when
    // the question was not about lighting at all). The UI reads it to stay
    // silent instead of printing "the AI Guide could not generate a response",
    // which would read as a fault.
    aiGuideSuppressed: outOfScope ? 'out_of_scope' : aiGuideSuppressed,
    // The AHJ compliance notice, when this search touches a regulated topic
    // (client DO084). At the top level as well as on the summary, so it is shown
    // even when the reader has the AI Guide switched off.
    authorityNotice,
    // What replaced a deprecated standard the query named, and which standards
    // in these results absorbed others (client, 2026-09-23). Empty when nothing
    // in the catalogue bears on this search.
    supersessionNotices: supersession.notices,
    // The IES Statements that bear on this search (Dan, 11/19/26 #1): where
    // each is printed and its link — never its text, which is the standard's.
    iesStatements: iesStatements.map(({ text: _text, ...rest }) => rest),
    outOfScope,
    // Ways out of an empty result set (client DO077).
    noResultsGuidance,
    // Whether (and how) the AI curated the card order — null when the Guide is
    // off, which is exactly when the list is the plain vector ranking.
    curation,
    // The AI-written follow-up question + its suggestion terms, for the "Refine
    // your search?" overlay. Present only on a low-confidence search.
    refinePrompt,
    // The score below which a result is a low-confidence match. The UI splits
    // the list at this value behind a "View low-confidence matches" bar, so the
    // bar and the advisory banner can never disagree about what "confident" means.
    confidenceThreshold: STRONG_MATCH_THRESHOLD,
    // Front-cover Library URLs for every standard in this result set, so the UI
    // can hyperlink the standards the AI Guide names in its prose (DO24).
    // Extended with every standard the Guide's prose names (linkGuideMentions).
    standardLinks,
    // Per-standard section/page → Library URL, so the UI can also hyperlink the
    // LOCATORS the Guide names ("§4.2", "p. 21") and not just the designations
    // (client, 2026-08-20: the comparison Guide needs "links to chapters").
    sectionLinks,
    timestamp: new Date().toISOString(),
    _depDbg: depDbg || undefined,
  };

  // Store after responding when possible (waitUntil); never blocks the user.
  // A payload whose requested AI summary degraded is NOT cached: serving it
  // from cache would pin the fallback text even after the models recover.
  // An out-of-scope verdict is a MODEL's judgement, not a property of the corpus
  // (unlike the DO075 designation suppression beside it), so it is never cached:
  // one flaky "NO" would otherwise pin an empty result set — and the message that
  // the standards cannot answer this — on a real lighting question for 24 hours,
  // with no way for the reader to clear it by retrying.
  const skipCache = debug || outOfScope
    || (includeAISummary && (aiSummary as { degraded?: boolean } | null)?.degraded === true)
    // A requested translation that fell back to English (transient model
    // failure) must be retried, not pinned for 24h under this query's key.
    || (includeAISummary && queryLang.translated && aiSummary != null
        && (aiSummary as { language?: string }).language !== queryLang.language);
  const cacheWrite = skipCache ? Promise.resolve() : putCachedSearch(kv, cacheKey, payload);
  const logWrite = logSearch(env, payload, false, guideRequested, logMeta);
  if (ctx?.waitUntil) {
    ctx.waitUntil(cacheWrite);
    ctx.waitUntil(logWrite);
  } else {
    await cacheWrite;
    await logWrite;
  }
  await recordReturned(payload, pins.newCodes);

  // searchCap rides OUTSIDE `payload` on purpose: the cache stores `payload`,
  // and this reader's daily-window count must never be served to another reader.
  return jsonResponse({
    ...payload, cached: false,
    ...(searchCapStatus ? { searchCap: searchCapStatus } : {}),
  });
}

/**
 * Front-cover Lighting Library URL for every standard in a result set, keyed by
 * BOTH its id ("RP-2-20+E1") and its full designation ("ANSI/IES RP-2-20+E1").
 *
 * The AI Guide names standards in prose; the UI turns those names into links
 * (client DO24: "can standards referenced within the AI Explanation be
 * hyperlinked to each document in Vitrium?"). Only standards actually in the
 * result set are included — the model is instructed to cite from them, and a
 * link is never fabricated for anything else.
 */
/**
 * Section number and page number → Lighting Library URL, per standard.
 *
 * The AI Guide names locators in prose ("§4.2", "p. 21"); with this map the UI
 * can turn them into links to the page they came from, instead of only
 * hyperlinking the designation. It matters most on a version comparison, where
 * the passage cards are no longer shown (client, 2026-08-20: the comparison
 * should present "as much detail as possible with links to chapters") — the
 * Guide's own locators become the way back into the document.
 *
 * Built ONLY from what retrieval actually returned, so a locator the model
 * invented has no entry and stays plain text — the same rule the designation
 * links follow (DO24: a link is never fabricated).
 */
export function buildSectionLinkMap(
  results: SearchResult[],
): Record<string, { sections: Record<string, string>; pages: Record<string, string> }> {
  const MAX_STANDARDS = 24;
  const MAX_PER_STANDARD = 40;
  const map: Record<string, { sections: Record<string, string>; pages: Record<string, string> }> = {};

  for (const r of results) {
    const id = r.application?.standard;
    if (!id) continue;
    if (!map[id] && Object.keys(map).length >= MAX_STANDARDS) continue;
    if (!map[id]) map[id] = { sections: {}, pages: {} };
    const entry = map[id];

    const excerpts: Array<Partial<Excerpt>> = [
      ...(r.excerpts || []),
      ...(r.excerpt ? [r.excerpt] : []),
      // The card's own citation carries a page and a page-targeted link even
      // when its excerpt list is empty.
      ...(r.citationPage != null
        ? [{ pageNumber: r.citationPage, pageLabel: r.citationPageLabel, vitriumLink: r.vitriumLink }]
        : []),
    ];

    for (const e of excerpts) {
      const url = e.vitriumLink;
      if (!url) continue;
      if (e.section && Object.keys(entry.sections).length < MAX_PER_STANDARD && !entry.sections[e.section]) {
        entry.sections[String(e.section)] = url;
      }
      if (e.pageNumber != null && Object.keys(entry.pages).length < MAX_PER_STANDARD) {
        // Keyed the way the Guide writes it: the printed page (Dan, 11/06/26).
        const page = String(e.pageLabel ?? e.pageNumber);
        if (!entry.pages[page]) entry.pages[page] = url;
      }
    }
  }

  // A standard that yielded no locator at all would only bloat the payload.
  for (const [id, entry] of Object.entries(map)) {
    if (Object.keys(entry.sections).length === 0 && Object.keys(entry.pages).length === 0) delete map[id];
  }
  return map;
}

/**
 * Add every heading of the named standards' indexed outlines (outline_json —
 * number, title, page) to a section-link map, without overwriting a link the
 * retrieval produced. A chapter is keyed both as printed ("6.0") and bare
 * ("6"), because the Guide writes either.
 */
export async function withOutlineSectionLinks(
  env: Env,
  map: Record<string, { sections: Record<string, string>; pages: Record<string, string> }>,
  ids: string[],
): Promise<Record<string, { sections: Record<string, string>; pages: Record<string, string> }>> {
  const wanted = [...new Set(ids)].slice(0, 6);
  if (wanted.length === 0) return map;
  try {
    const rows = await env.DB.prepare(
      `SELECT id, outline_json, vitrium_web_url FROM standards WHERE id IN (${wanted.map(() => '?').join(',')})`
    ).bind(...wanted).all<{ id: string; outline_json: string | null; vitrium_web_url: string | null }>();
    for (const row of rows.results || []) {
      const base = toLibraryUrlOrNull(row.vitrium_web_url);
      if (!base || !row.outline_json) continue;
      let outline: Array<{ number?: unknown; page?: unknown }> = [];
      try { outline = JSON.parse(row.outline_json); } catch { continue; }
      if (!Array.isArray(outline)) continue;
      // "Chapter 5" must never link to the ANSI form's "5 Proposed change".
      outline = cleanOutline(outline);
      const entry = map[row.id] || (map[row.id] = { sections: {}, pages: {} });
      for (const o of outline) {
        const number = typeof o?.number === 'string' ? o.number.trim() : '';
        const page = typeof o?.page === 'number' ? o.page : null;
        if (!number || page == null) continue;
        const url = `${base.replace(/#.*$/, '')}#page=${page}`;
        for (const key of new Set([number, number.replace(/\.0$/, '')])) {
          if (key && !entry.sections[key]) entry.sections[key] = url;
        }
      }
    }
  } catch (err) {
    console.error('outline section links failed (non-fatal):', errMsg(err));
  }
  return map;
}

type SectionLinkMap = Record<string, {
  sections: Record<string, string>;
  /** Keyed by the PRINTED page when the standard has labels, else the index. */
  pages: Record<string, string>;
  /** The prose's pages are printed labels (withPageLabelInfo). */
  labeled?: boolean;
  /** index − printed folio, when constant across the document. */
  pageOffset?: number | null;
}>;

/** How many named standards get their whole outline added to the link map. */
const GUIDE_OUTLINE_STANDARDS = 6;

/**
 * Hyperlinks for everything the AI Guide names, not only what retrieval
 * returned (client, 2026-10-14: "Some standards/sections are referenced
 * without hyperlink … more consistent?").
 *
 *   - Every designation in the prose is resolved against the catalogue
 *     (src/lib/guide-links.ts) and added under the exact form the prose used —
 *     "RP-8-25", "RP-8", a Further-reading standard outside the results.
 *   - The standards it names get their indexed outline's sections, so "§4.2"
 *     links even when retrieval never reached §4.2 (until now only comparisons
 *     did this), and each form the prose used is an alias of that entry, since
 *     the UI attributes a locator to the designation that preceded it.
 *
 * Never fabricated: a token naming no catalogued standard, or a section the
 * outline does not hold, stays plain text. Fail-soft to the maps as they were.
 */
async function linkGuideMentions(
  env: Env,
  aiSummary: unknown,
  standardLinks: Record<string, string>,
  sectionLinks: SectionLinkMap,
  isVersionComparison: boolean,
): Promise<{ standardLinks: Record<string, string>; sectionLinks: SectionLinkMap }> {
  const summary = aiSummary as { text?: string; textEnglish?: string; degraded?: boolean } | null;
  if (!summary || summary.degraded || !summary.text) return { standardLinks, sectionLinks };
  try {
    const index = await fetchStandardsIndex(env.DB);
    const mentions = resolveGuideMentions([summary.text, summary.textEnglish], index);
    if (mentions.size === 0) return { standardLinks, sectionLinks };

    const links = { ...standardLinks };
    for (const [token, { url }] of mentions) if (!links[token]) links[token] = url;

    // A comparison already loaded its editions' outlines.
    const ids = [...new Set([...mentions.values()].map(m => m.id))].slice(0, GUIDE_OUTLINE_STANDARDS);
    const sections = isVersionComparison ? sectionLinks : await withOutlineSectionLinks(env, sectionLinks, ids);
    for (const [token, { id }] of mentions) {
      const key = token.toUpperCase();
      if (sections[id] && !sections[key]) sections[key] = sections[id];
    }
    return { standardLinks: links, sectionLinks: sections };
  } catch (err) {
    console.error('guide mention links failed (non-fatal):', errMsg(err));
    return { standardLinks, sectionLinks };
  }
}

/**
 * Every text the Guide was shown that can name a standard — the designations
 * of its results and the passages, reference entries and definitions under
 * them. A designation found here is one the model read, not one it remembered.
 */
function guideGroundingSources(results: SearchResult[]): string[] {
  const out: string[] = [];
  for (const r of results) {
    out.push(
      r.application?.standard || '', r.application?.standardFull || '', r.supersededBy || '',
      r.document?.designation || '', r.excerpt?.text || '',
      ...(r.excerpts || []).map(e => e.text || ''),
    );
  }
  return out.filter(Boolean);
}

function buildStandardLinkMap(results: SearchResult[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const r of results) {
    const url = r.standardLink;
    if (!url) continue;
    for (const key of [r.application?.standard, r.application?.standardFull]) {
      if (key && !map[key]) map[key] = url;
    }
  }
  return map;
}

/**
 * Does a standard id fall inside the request's standard/family scope?
 *
 * Mirrors the D1 predicates (`Standard = ?` / `Standard LIKE '<family>-%'`) for
 * Vectorize results, which cannot express a LIKE filter. Without it a scoped
 * search narrowed only its application rows while body and reference chunks from
 * every other standard came through — the AI Guide then analysed the wrong
 * document on a version comparison (client DO25).
 */
export function matchesStandardScope(filters: SearchFilters, id: string | null | undefined): boolean {
  if (!filters.standard && !filters.standard_prefix) return true;
  const upper = String(id || '').toUpperCase();
  if (!upper) return false;
  if (filters.standard) return upper === filters.standard.toUpperCase();
  const family = String(filters.standard_prefix).toUpperCase();
  // "RP-8" matches RP-8-25+E2 but never RP-80-*.
  return upper === family || upper.startsWith(`${family}-`);
}

/**
 * What may follow the two-digit edition year in an id: a reaffirmation
 * ("R25", "+R2026", "(R2023)") and any number of errata ("+E1", "+E1+E2"), in
 * any order. One pattern for the family, the year and the base edition —
 * "LP-4-20+R2026" used to be read as a family of its own, which made the
 * catalogue announce that LP-4-20(R2026) "now includes the content of the
 * deprecated LP-4-20" (found 11/19/26).
 */
const PRINTING_MARKERS = String.raw`(?:\+?R\d{2,4}|\(R\d{2,4}\)|\+E\d+)*`;
const FAMILY_OF_ID_RE = new RegExp(String.raw`^(.+?)-\d{2}${PRINTING_MARKERS}$`);
const YEAR_OF_ID_RE = new RegExp(String.raw`-(\d{2})${PRINTING_MARKERS}$`);

/** The family prefix of a standard id: "RP-8-25" → "RP-8", "TM-30-18" → "TM-30". */
function standardFamily(id: string | null | undefined): string {
  if (!id) return '';
  const upper = String(id).toUpperCase();
  const m = FAMILY_OF_ID_RE.exec(upper);
  return m ? m[1] : upper;
}

/**
 * The publication year encoded in a standard id, as a full 4-digit year.
 * "RP-8-25" → 2025, "RP-8-99" → 1999, "LM-63-19R25" → 2019 (the edition, not
 * the reaffirmation), "RP-8-25+E2" → 2025.
 *
 * IES ids carry two digits, so the century is inferred: anything above the
 * current two-digit year window belongs to the 1900s. Used to order deprecated
 * editions newest → oldest (client DO27).
 */
export function editionYear(id: string | null | undefined): number {
  if (!id) return -1;
  const m = YEAR_OF_ID_RE.exec(String(id).toUpperCase());
  if (!m) return -1;
  const yy = Number(m[1]);
  // 00–49 → 2000s, 50–99 → 1900s. No IES standard in this corpus predates 1950
  // and none is dated past 2049.
  return yy <= 49 ? 2000 + yy : 1900 + yy;
}

/**
 * Order a comparison result list the way the client specified (DO27):
 *
 *   1. the CURRENT standard's results first, in relevance order
 *   2. then the deprecated editions, newest → oldest, each edition's excerpts
 *      kept together and in relevance order
 *
 * "Easy access to quickly open both files for manual comparison" — the reader
 * scans down from the current edition through the prior ones in publication
 * order, so the pairing is obvious without reading match percentages.
 */
export function orderComparisonResults(results: SearchResult[]): SearchResult[] {
  const current = results.filter(r => !r.isDeprecated);
  const deprecated = results.filter(r => r.isDeprecated);
  if (deprecated.length === 0) return results;

  // Group by edition so an edition's excerpts never interleave with another's.
  const byEdition = new Map<string, SearchResult[]>();
  for (const r of deprecated) {
    const id = r.application?.standard || '';
    if (!byEdition.has(id)) byEdition.set(id, []);
    byEdition.get(id)!.push(r);
  }
  const orderedDeprecated = [...byEdition.entries()]
    .sort((a, b) => editionYear(b[0]) - editionYear(a[0]) || b[0].localeCompare(a[0]))
    .flatMap(([, group]) => group.sort((x, y) => (y.relevanceScore || 0) - (x.relevanceScore || 0)));

  return [...current, ...orderedDeprecated];
}

/**
 * Which editions a version comparison is actually between (client DO25 / DO27).
 *
 * The deprecated results carry a `supersededBy` pointer, so the current edition
 * is resolved in that order: the explicitly-superseding result → any current
 * result of the same family → the top current result.
 *
 * `deprecated` holds ONLY the edition the analysis is against — the most recent
 * deprecated one, unless the query names a different edition explicitly (client
 * DO27: "in AI Summary, only compare the current standard to the most recent
 * deprecated standard unless otherwise requested by user"). The older editions
 * move to `alsoDeprecated`, which the UI still lists and links but the model is
 * told to leave alone. Comparing against four prior editions at once is what
 * produced the DO28 answer that named RP-8-14 as the edition RP-8-25+E2
 * replaced.
 */
export function buildComparisonContext(
  results: SearchResult[],
  requestedEdition?: string | null,
  currentOverride?: FamilyEdition | null,
  familyEditions?: FamilyEdition[] | null,
): ComparisonContext {
  const editions: NonNullable<ComparisonContext['deprecated']> = [];
  const seen = new Set<string>();
  for (const r of results) {
    if (!r.isDeprecated) continue;
    const id = r.application?.standard;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    editions.push({
      id,
      name: r.application?.standardFull || id,
      url: r.standardLink || null,
    });
  }
  // Newest first, so [0] is the comparison target.
  editions.sort((a, b) => editionYear(b.id) - editionYear(a.id) || b.id.localeCompare(a.id));

  // A REAFFIRMED printing is the same edition, not a prior one (client DO083):
  // TM-31-20(R26) must be compared against TM-31-17, never against TM-31-20.
  // Filtered before the target is picked, and only when it leaves something —
  // if every "prior" edition is the current one reaffirmed, there is genuinely
  // nothing to compare and the advisory says so rather than inventing changes.
  const currentBase = baseEdition(currentOverride?.id
    || results.find(r => !r.isDeprecated)?.application?.standard);
  const comparable = currentBase
    ? editions.filter(e => baseEdition(e.id) !== currentBase)
    : editions;

  const wanted = requestedEdition ? requestedEdition.toUpperCase() : null;
  const targetIdx = wanted
    ? Math.max(0, comparable.findIndex(e => e.id.toUpperCase().startsWith(wanted)))
    : 0;
  const target = comparable[targetIdx] ? [comparable[targetIdx]] : [];
  // Everything else that is in the results and is not the target — including a
  // reaffirmed printing of the current edition, which the reader may still want
  // to open even though it is not what the analysis is against.
  const alsoDeprecated = editions.filter(e => !target.some(t => t.id === e.id));

  const currents = results.filter(r => !r.isDeprecated && r.application?.standard);
  const supersededBy = results.find(r => r.isDeprecated && r.supersededBy)?.supersededBy || null;
  const family = editions.length > 0 ? standardFamily(editions[0].id) : '';
  const pick =
    (supersededBy && currents.find(r => r.application.standard === supersededBy)) ||
    (family && currents.find(r => standardFamily(r.application.standard) === family)) ||
    currents[0] ||
    null;

  // The D1-resolved edition wins over anything inferred from the result list:
  // it is the newest ACTIVE edition of the family, which is what "current" means
  // (client DO43). `pick` remains for searches where no family was resolved.
  const current = currentOverride
    ? {
        id: currentOverride.id,
        name: composeStandardName(currentOverride.fullDesignation || currentOverride.id, currentOverride.title),
        url: currentOverride.webUrl,
      }
    : (pick
        ? {
            id: pick.application.standard || '',
            name: pick.application.standardFull || pick.application.standard || '',
            url: pick.standardLink || null,
          }
        : null);

  // Nothing left to compare against once the reaffirmed printings are excluded
  // (client DO083). Flagged rather than silently empty, so the prompt is told to
  // say so and the advisory does not list the current edition as an older one.
  const reaffirmedOnly = editions.length > 0 && comparable.length === 0;

  // Page counts of the two editions being compared (client DO109): a 71-page
  // growth is evidence the prompt must weigh, whatever the excerpts happened to
  // cover. Resolved from the family's D1 rows, which is where page_count lives.
  const pageOf = (id: string | null | undefined): number | null => {
    if (!id || !familyEditions?.length) return null;
    const row = familyEditions.find(e => e.id.toUpperCase() === String(id).toUpperCase());
    return row?.pageCount ?? null;
  };
  const pages = {
    current: currentOverride?.pageCount ?? pageOf(current?.id),
    prior: pageOf(target[0]?.id),
  };

  return {
    current, deprecated: target, alsoDeprecated, reaffirmedOnly,
    ...(pages.current != null || pages.prior != null ? { pages } : {}),
  };
}

/**
 * A specific prior edition named in the query ("what changed between RP-8-25
 * and RP-8-18?"), so the comparison targets that edition instead of the most
 * recent deprecated one. Returns the bare edition id, or null.
 */
export function requestedDeprecatedEdition(rawQuery: string, currentId?: string | null): string | null {
  const query = normalizeTypography(rawQuery).toUpperCase();
  const re = /\b((?:RP|TM|HB|LM|LP|LS|DG|LEM|G)-\d+(?:\.\d+)?-\d{2}(?:\+E\d+)?)\b/g;
  const named = [...query.matchAll(re)].map(m => m[1]);
  if (named.length === 0) return null;
  const current = (currentId || '').toUpperCase();
  // An edition the query names that is NOT the current one is the requested
  // prior edition. Errata suffixes are ignored when comparing against current.
  const base = (id: string) => id.replace(/\+E\d+$/, '');
  return named.find(id => base(id) !== base(current)) || null;
}

// ─── LensyLite corpus scope (client DO53) ────────────────────────────────────

/**
 * The standards a LensyLite user may search: the current Lighting Science
 * collection.
 *
 * Two sources, in order:
 *   1. `standards.collection` — the webstore Category the Vitrium export
 *      supplies ("Lighting Science"). Authoritative once synced.
 *   2. The `LS-` series, when that metadata has not arrived yet. A subset rather
 *      than a guess: every LS standard IS Lighting Science, so the tier can
 *      never leak a document it should not, it just sees fewer of them until the
 *      sync runs.
 *
 * An empty set would mean "search nothing", which is why the fallback exists —
 * a Lite user must still get answers, not a blank page.
 */
export async function liteAllowedStandards(env: Env): Promise<Set<string>> {
  const ids = new Set<string>();
  // The Vitrium TAG wins once it exists (client 9/24/26: the collection is
  // "identified by tags 'Current' + 'Lighting Science'"); sync-metadata marks
  // tagged documents "Lighting Science Collection". Until any document carries
  // the marker, the folder name below is the rule, exactly as before.
  try {
    const tagged = await env.DB.prepare(
      "SELECT id FROM standards WHERE status = 'Active' AND collection LIKE ?"
    ).bind(`%${LITE_COLLECTION} Collection%`).all<{ id: string }>();
    for (const r of tagged.results || []) ids.add(r.id);
  } catch { /* pre-0010 database */ }
  if (ids.size > 0) return ids;
  try {
    const byCollection = await env.DB.prepare(
      "SELECT id FROM standards WHERE status = 'Active' AND collection LIKE ?"
    ).bind(`%${LITE_COLLECTION}%`).all<{ id: string }>();
    for (const r of byCollection.results || []) ids.add(r.id);
  } catch (err) {
    // Pre-0010 database: the column does not exist yet.
    console.error('lite collection lookup fell back to the series prefix:', errMsg(err));
  }
  if (ids.size > 0) return ids;

  const bySeries = await env.DB.prepare(
    "SELECT id FROM standards WHERE status = 'Active' AND id LIKE ?"
  ).bind(`${LITE_FALLBACK_PREFIX}%`).all<{ id: string }>();
  for (const r of bySeries.results || []) ids.add(r.id);
  return ids;
}

/** Result totals per content kind, bucketed exactly as the UI's Contents checkboxes. */
export type ContentKindCounts = {
  body: number; definitions: number; references: number;
  tables: number; interior: number; exterior: number;
};

/**
 * Count a result list by content kind. Mirrors `contentKindCounts()` in
 * index.html so the number beside a checkbox means the same thing whether it
 * came from the reader's own results or from the subscriber-view count.
 */
export function countContentKinds(results: SearchResult[]): ContentKindCounts {
  const counts: ContentKindCounts = { body: 0, definitions: 0, references: 0, tables: 0, interior: 0, exterior: 0 };
  for (const r of results) {
    const type = r.resultType || 'application';
    if (type === 'reference') counts.references++;
    else if (type === 'definition') counts.definitions++;
    else if (type === 'application') {
      counts.tables++;
      const loc = r.application?.indoorOutdoor;
      if (loc === 'Indoor') counts.interior++;
      else if (loc === 'Outdoor') counts.exterior++;
    } else counts.body++;
  }
  return counts;
}

/**
 * Drop every result whose standard is outside the allowed set.
 *
 * Definition cards always pass (client 10/09/26 #1F): they are the LS-1
 * glossary, published free at ies.org/standards/definitions, and they hang off
 * `LS-1-25`, which no Vitrium folder holds — so the collection rule silently
 * removed every one of them from a non-subscriber's results.
 */
export function restrictToStandards(results: SearchResult[], allowed: Set<string>): SearchResult[] {
  return results.filter(r => {
    if (r.resultType === 'definition') return true;
    const id = r.application?.standard;
    return !!id && allowed.has(id);
  });
}

/**
 * The cards a Non-Subscriber is shown, cut from the subscriber's result pool:
 * References, Definitions and whole-document cards, from the Lighting Science
 * Collection (Definitions from anywhere — see restrictToStandards). Document
 * passages and Illuminance Table rows are subscriber content (client
 * 2026-09-23; the padlocks in LITE_BLOCKED_FILTERS). Order is kept, so the
 * cards follow the same AI curation a subscriber's do.
 */
export function nonSubscriberCards(results: SearchResult[], allowed: Set<string>): SearchResult[] {
  return restrictToStandards(results, allowed)
    .filter(r => r.resultType !== 'excerpt' && (r.resultType || 'application') !== 'application');
}

// ─── Editions of one standard family (client DO42 / DO43) ────────────────────

/** One indexed edition of a standard family, straight from D1. */
export type FamilyEdition = {
  id: string;
  title: string | null;
  fullDesignation: string | null;
  description: string | null;
  author: string | null;
  collection: string | null;
  thumbnailUrl: string | null;
  buyUrl: string | null;
  webUrl: string | null;
  status: string;
  supersededBy: string | null;
  /** PDF page count, written at ingest — evidence for the comparison's
   *  "Extent of the changes" (client DO109: RP-43-25 is 71 pages longer than
   *  RP-43-22, and the analysis called the changes "Minimal"). */
  pageCount: number | null;
  /** Publication year decoded from the id, for newest-first ordering. */
  year: number;
};

/** Columns a document card needs. Split out because the last five arrive with migration 0010. */
const STANDARD_CARD_COLUMNS =
  'id, title, full_designation, description, author, status, superseded_by, vitrium_web_url, ' +
  'page_count, collection, thumbnail_url, buy_url';
const STANDARD_CARD_COLUMNS_LEGACY =
  'id, title, full_designation, description, author, status, superseded_by, vitrium_web_url, page_count';

/**
 * Read standards rows for the document cards, tolerating a database that has not
 * had migration 0010 applied yet.
 *
 * Search must keep working when the Worker is ahead of the schema — that exact
 * split is what takes /api/standards down while search is fine, and a 500 here
 * would turn a missing migration into a total search outage.
 */
async function selectStandardRows(env: Env, where: string, bindings: unknown[]): Promise<FamilyEdition[]> {
  const read = async (columns: string) => {
    const res = await env.DB.prepare(`SELECT ${columns} FROM standards ${where}`)
      .bind(...bindings as any[]).all<Record<string, any>>();
    return res.results || [];
  };
  let rows: Record<string, any>[];
  try {
    rows = await read(STANDARD_CARD_COLUMNS);
  } catch (err) {
    console.error('standards metadata query fell back to pre-0010 columns:', errMsg(err));
    rows = await read(STANDARD_CARD_COLUMNS_LEGACY);
  }
  return rows.map(r => {
    const curated = curatedStandardInfo(r.id);
    return {
      id: r.id,
      title: (r.title && r.title !== r.id) ? r.title : (curated?.title || null),
      fullDesignation: r.full_designation || curated?.fullDesignation || null,
      description: r.description || null,
      author: r.author || null,
      collection: r.collection || null,
      thumbnailUrl: r.thumbnail_url || null,
      buyUrl: r.buy_url || null,
      // Branded host, never Vitrium's own — see src/lib/library-url.js.
      webUrl: toLibraryUrlOrNull(r.vitrium_web_url),
      status: r.status || 'Active',
      supersededBy: r.superseded_by || null,
      pageCount: typeof r.page_count === 'number' && r.page_count > 0 ? r.page_count : null,
      year: editionYear(r.id),
    };
  });
}

/** A standard FAMILY named in prose: "RP-8", "TM-30", "RP-27.1" (no edition). */
const NAMED_FAMILY_RE = /\b((?:RP|TM|HB|LM|LP|LS|DG|LEM|G)-\d+(?:\.\d+)?)\b/i;
/** Every designation named in prose, edition and errata included when printed. */
const NAMED_DESIGNATION_RE = /\b((?:RP|TM|HB|LM|LP|LS|DG|LEM|G)-\d+(?:\.\d+)?(?:-\d{2}(?:\+E\d+)?)?)\b/gi;

/** The first standard family a query names, or null. */
export function namedStandardFamily(rawQuery: string): string | null {
  const m = NAMED_FAMILY_RE.exec(normalizeTypography(rawQuery || ''));
  return m ? m[1].toUpperCase() : null;
}

/**
 * Is this search a VERSION COMPARISON? Either the reader armed Compare Versions
 * (the `compare` modifier), or the query is phrased as one AND names a standard
 * to compare. "What is the difference between illuminance and luminance?" is
 * phrased like one and names nothing — it is a question, and it gets the Guide.
 */
export function hasComparisonIntent(rawQuery: string, contentTypes: Set<ContentType>): boolean {
  if (contentTypes.has('compare')) return true;
  return isVersionComparisonQuery(rawQuery) && !!namedStandardFamily(rawQuery);
}

/**
 * Which standard family a comparison is about: the filter if one was inferred,
 * otherwise the designation named in the query ("what's new in RP-8?" → RP-8).
 */
export function comparisonFamily(filters: SearchFilters, rawQuery: string): string | null {
  if (filters.standard_prefix) return String(filters.standard_prefix).toUpperCase();
  if (filters.standard) return standardFamily(filters.standard);
  return namedStandardFamily(rawQuery);
}

/**
 * The edition a deprecated-only family points at. "What's new in LP-2?" names a
 * family with NO current edition: LP-2-20 was merged into RP-43-25 (client,
 * 2026-09-23). Its `superseded_by` is the current edition the comparison — and
 * the reader — should be handed, so the successor is loaded as the "current"
 * side and gets a card. Null when the family has no successor on record.
 */
async function resolveSuccessorEdition(env: Env, editions: FamilyEdition[]): Promise<FamilyEdition | null> {
  if (editions.some(e => e.status !== 'Deprecated')) return null;
  const successorId = editions
    .slice()
    .sort((a, b) => b.year - a.year)
    .map(e => e.supersededBy)
    .find((id): id is string => !!id);
  if (!successorId) return null;
  try {
    const rows = await selectStandardRows(env, 'WHERE UPPER(id) = ?', [successorId.toUpperCase()]);
    return rows.find(r => r.status !== 'Deprecated') || null;
  } catch (err) {
    console.error(`could not load the successor ${successorId} (non-fatal):`, errMsg(err));
    return null;
  }
}

/**
 * What the catalogue knows about SUPERSESSION that bears on this search
 * (client, 2026-09-23: "LP-2-20 is deprecated, and replaced by RP-43-25 …
 * RP-43-25 contains the merged contents of LP-2-20, LP-11-20 and RP-43-22 …
 * Can you train AI Guide for a discrepancy? Inform users of this in AI Guide").
 *
 * Two sources, both read from D1 so nothing here is hardcoded to one standard:
 *
 *   1. A deprecated designation the QUERY names — "LP-2 requirements for
 *      pedestrian areas" — whose family has no current edition. The reader is
 *      told what replaced it, in a banner and in the Guide.
 *   2. A standard IN THE RESULTS that supersedes editions of OTHER families —
 *      RP-43-25 supersedes LP-2-20 and LP-11-20 as well as RP-43-22. A same-
 *      family predecessor is ordinary edition history and says nothing new; a
 *      cross-family one is a merger, which is exactly the fact a reader
 *      searching for "LP-11" content needs.
 *
 * `notices` are printed by the UI; `facts` are handed to the Guide as catalogue
 * facts it may state. Fail-open: any error yields nothing, and the search is
 * exactly what it was before.
 */
export async function collectSupersessionContext(
  env: Env, rawQuery: string, results: SearchResult[],
): Promise<{ notices: string[]; facts: string[] }> {
  const notices: string[] = [];
  const facts: string[] = [];
  const nameOf = (e: { id: string; fullDesignation: string | null; title: string | null }) =>
    composeStandardName(e.fullDesignation || e.id, e.title);

  // 0. The Lighting Handbook (client 9/30/26 DO#1): "if anyone searches for
  //    'Handbook' or 'Lighting Handbook' or '10th edition Handbook', display the
  //    following prompt". Its content is never indexed, so it can never reach a
  //    card or the Guide — this notice and its historical-reference link are
  //    the only trace. The link is the reader's `[here](url)` markup, which the
  //    banner renders; HANDBOOK_URL is the Library's WebViewer link for it.
  if (isHandbookQuery(rawQuery)) {
    const url = handbookUrl(env);
    notices.push(
      'The Lighting Handbook was last published in 2011 and its content is now deprecated. '
      + `The 10th edition is available for historical reference [here](${url}). `
      + 'Search the Lighting Library for current standards.',
    );
    facts.push(
      'The IES Lighting Handbook (10th edition, 2011) is DEPRECATED and is not indexed in IES Lens. '
      + 'Never cite it or describe its contents; direct the reader to the current IES standards in the results.',
    );
  }

  try {
    // 1. Deprecated designations named in the query.
    const named = new Set<string>();
    for (const m of normalizeTypography(rawQuery || '').matchAll(NAMED_DESIGNATION_RE)) {
      named.add(standardFamily(m[1].toUpperCase()) || m[1].toUpperCase());
    }
    const successorIds = new Set<string>();
    for (const family of [...named].slice(0, 4)) {
      const editions = await loadFamilyEditions(env, family);
      if (editions.length === 0 || editions.some(e => e.status !== 'Deprecated')) continue;
      const successor = await resolveSuccessorEdition(env, editions);
      if (!successor) continue;
      const latest = editions.slice().sort((a, b) => b.year - a.year)[0];
      notices.push(`${nameOf(latest)} is deprecated and has been replaced by ${nameOf(successor)}. Only the current standard is recommended for guidance.`);
      facts.push(`${latest.fullDesignation || latest.id} is DEPRECATED and has been replaced by ${successor.fullDesignation || successor.id}. Never cite ${latest.id} as current guidance; direct the reader to ${successor.fullDesignation || successor.id}.`);
      successorIds.add(successor.id);
    }

    // 2. Mergers among the standards in the results.
    const resultIds = new Set<string>();
    for (const r of results.slice(0, 12)) {
      const id = r.application?.standard;
      if (id && !r.isDeprecated) resultIds.add(id);
    }
    for (const id of successorIds) resultIds.add(id);
    if (resultIds.size > 0) {
      const ids = [...resultIds].slice(0, 20);
      const rows = await env.DB.prepare(
        `SELECT id, full_designation, title, superseded_by FROM standards ` +
        `WHERE status = 'Deprecated' AND superseded_by IN (${ids.map(() => '?').join(',')})`
      ).bind(...ids).all<{ id: string; full_designation: string | null; title: string | null; superseded_by: string }>();
      const bySuccessor = new Map<string, Array<{ id: string; full_designation: string | null; title: string | null }>>();
      for (const row of rows.results || []) {
        const successor = row.superseded_by;
        if (standardFamily(row.id) === standardFamily(successor)) continue; // ordinary edition history
        if (!bySuccessor.has(successor)) bySuccessor.set(successor, []);
        bySuccessor.get(successor)!.push(row);
      }
      if (bySuccessor.size > 0) {
        const successors = await selectStandardRows(
          env, `WHERE id IN (${[...bySuccessor.keys()].map(() => '?').join(',')})`, [...bySuccessor.keys()],
        );
        for (const successor of successors) {
          const merged = bySuccessor.get(successor.id) || [];
          if (merged.length === 0) continue;
          const mergedNames = merged.map(m => m.full_designation || m.id);
          const sameFamilyPrior = (rows.results || [])
            .filter(r => r.superseded_by === successor.id && standardFamily(r.id) === standardFamily(successor.id))
            .map(r => r.full_designation || r.id);
          const list = [...mergedNames, ...sameFamilyPrior];
          facts.push(
            `${successor.fullDesignation || successor.id} is the current standard and supersedes ${joinNames(list)}: ` +
            `the content of ${joinNames(mergedNames)} was merged into it, with revisions and new material. ` +
            `Those earlier documents are deprecated — cite ${successor.fullDesignation || successor.id} for their subject matter.`,
          );
          const successorNamed = successorIds.has(successor.id);
          if (!successorNamed) {
            notices.push(`${nameOf(successor)} now includes the content of the deprecated ${joinNames(mergedNames)}.`);
          }
        }
      }
    }
  } catch (err) {
    console.error('supersession context failed (non-fatal):', errMsg(err));
  }
  return { notices: [...new Set(notices)], facts: [...new Set(facts)] };
}

/**
 * Deprecated standards of OTHER families whose superseded_by is `currentId`:
 * the documents merged into it. Same-family predecessors are ordinary edition
 * history and are left to the comparison's own edition list. Fail-open.
 */
export async function loadMergedPredecessors(
  env: Env, currentId: string,
): Promise<Array<{ id: string; name: string; url: string | null }>> {
  try {
    const rows = await selectStandardRows(
      env, "WHERE status = 'Deprecated' AND UPPER(superseded_by) = ?", [currentId.toUpperCase()],
    );
    return rows
      .filter(r => standardFamily(r.id) !== standardFamily(currentId))
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(r => ({ id: r.id, name: r.fullDesignation || r.id, url: r.webUrl }));
  } catch (err) {
    console.error('merged-predecessor lookup failed (non-fatal):', errMsg(err));
    return [];
  }
}

// ─── IES Statements (Dan, 11/19/26 #1) ───────────────────────────────────────

/** How many leading results count as "what the answer will be written from". */
const STATEMENT_LEADING_RESULTS = 8;

export interface IesStatementMatch {
  standard: string;
  designation: string;
  title: string;
  date: string | null;
  /** PDF page index (what the Library link opens) and the printed label. */
  page: number;
  pageLabel: string | null;
  /** "inside the front cover" / "on p. 5". */
  location: string;
  url: string | null;
  /** Why it applies: the query names its subject, or its standard leads the results. */
  matched: 'query' | 'results';
  text: string;
}

/**
 * The IES Statements that bear on a search: every CURRENT standard that prints
 * one (standards.statements_json — a handful of rows at most) tested against
 * the query and the standards the first results come from
 * (lib/ies-statements.js `pickStatements`). Fail-open: any error, or a database
 * without migration 0032, answers none.
 */
export async function collectIesStatements(
  env: Env, query: string, results: SearchResult[], pageLabels?: PageLabelIndex,
): Promise<IesStatementMatch[]> {
  try {
    const rows = await env.DB.prepare(
      "SELECT id, full_designation, vitrium_web_url, statements_json FROM standards "
      + "WHERE statements_json IS NOT NULL AND status = 'Active'"
    ).all<{ id: string; full_designation: string | null; vitrium_web_url: string | null; statements_json: string | null }>();
    const byId = new Map((rows.results || []).map(r => [r.id, r]));
    const catalogue = (rows.results || [])
      .map(r => ({ standardId: r.id, statements: parseStatements(r.statements_json) }))
      .filter(c => c.statements.length > 0);
    if (catalogue.length === 0) return [];

    const leadingStandards = results
      .filter(r => !r.isDeprecated)
      .slice(0, STATEMENT_LEADING_RESULTS)
      .map(r => r.application?.standard)
      .filter((id): id is string => !!id);
    const picked = pickStatements({ query, leadingStandards, catalogue });
    if (picked.length === 0) return [];

    const labels = await loadPageLabels(env, picked.map(p => p.standardId), pageLabels);
    return picked.map(p => {
      const row = byId.get(p.standardId)!;
      const pageLabel = pageLabelFor(labels.get(p.standardId) || null, p.page);
      const front = toLibraryUrlOrNull(row.vitrium_web_url);
      return {
        standard: p.standardId,
        designation: row.full_designation || `ANSI/IES ${p.standardId}`,
        title: p.title,
        date: p.date,
        page: p.page,
        pageLabel,
        location: statementLocation(p.page, pageLabel),
        url: front ? `${front.split('#')[0]}#page=${p.page}` : null,
        matched: p.matched as 'query' | 'results',
        text: p.text,
      };
    });
  } catch (err) {
    console.error('IES statement lookup failed (non-fatal):', errMsg(err));
    return [];
  }
}

/** The line the reader sees for one Statement — its banner, Guide on or off. */
export function statementNotice(s: IesStatementMatch): string {
  const named = /^IES\s+(?:Position\s+)?Statement\b/i.test(s.title) ? `the “${s.title}”` : 'an IES Statement';
  return `${s.designation} carries ${named}${s.date ? ` (${s.date})` : ''}, printed ${s.location}: `
    + 'the position of the Illuminating Engineering Society on this subject.'
    + (s.url ? ` [Open the Statement in the Library](${s.url})` : '');
}

/** "handbook", "lighting handbook", "10th edition handbook", "IES Handbook 10th edition". */
export function isHandbookQuery(query: string): boolean {
  const q = normalizeTypography(query || '');
  return /\bhandbooks?\b/i.test(q) || /\b10th\s+edition\b/i.test(q);
}

/** The query names the Handbook and nothing else worth searching for. */
export function isBareHandbookQuery(query: string): boolean {
  if (!isHandbookQuery(query)) return false;
  const rest = normalizeTypography(query || '').toLowerCase()
    .replace(/\b(?:the|ies|iesna|lighting|handbooks?|10th|tenth|edition|ed|of|latest|current|new|find|open|show|where|is|what|search)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ').trim();
  return rest.length === 0;
}

/**
 * Where the 10th edition can be read for historical reference. The client
 * uploaded it to the Library ("The Lighting Handbook 10th Edition |
 * WebViewer"); its short-code link goes in the HANDBOOK_URL var. Until then the
 * notice points at the Library portal rather than at nothing.
 */
function handbookUrl(env: Env): string {
  const configured = String((env as { HANDBOOK_URL?: string }).HANDBOOK_URL || '').trim();
  return /^https:\/\/[^\s)]+$/.test(configured) ? configured : 'https://lighting.ies.org/portal/ies';
}

function joinNames(names: string[]): string {
  const list = [...new Set(names)];
  if (list.length <= 1) return list.join('');
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}

/**
 * Every indexed edition of a family, newest first.
 *
 * Fail-open: a comparison that cannot read the family still returns whatever the
 * vector search found. This is on the critical path of every comparison search,
 * so a D1 hiccup must not 500 the whole request.
 */
async function loadFamilyEditions(env: Env, family: string): Promise<FamilyEdition[]> {
  try {
    const editions = await selectStandardRows(
      env, 'WHERE UPPER(id) = ? OR UPPER(id) LIKE ?', [family.toUpperCase(), `${family.toUpperCase()}-%`],
    );
    return editions.sort((a, b) => b.year - a.year || b.id.localeCompare(a.id));
  } catch (err) {
    console.error(`could not load the ${family} editions (non-fatal):`, errMsg(err));
    return [];
  }
}

// How many current-edition passages a comparison needs before it can say
// anything about what changed, and how many the direct probe fetches.
// 6 → 12 (client 9/29/26 DO#1: comparisons "far too cursory").
const COMPARISON_CURRENT_EXCERPTS = 12;
// 20 is Vectorize's ceiling for a query with returnMetadata: 'all' (measured
// 2026-08-29) — a larger value throws and the probe silently yields nothing.
const COMPARISON_CURRENT_TOP_K = 20;
// Chapters of the current edition sampled one passage each (9/29/26 DO#1).
const COMPARISON_CHAPTER_PROBES = 12;

/**
 * Guarantee the CURRENT edition contributes real passages to a comparison.
 *
 * "What's new in the latest version of RP-8?" is meta-phrasing: embedded as-is
 * it matches tables of contents, so the ordinary search can come back with no
 * current-edition prose at all — which is how the client got three deprecated
 * cards and no current one (DO42), and an analysis with nothing to compare
 * (DO43). This probes the current edition directly, anchored on the standard's
 * own designation and title so the passages are about its subject matter, and
 * spreads the result across sections so it is not one chapter's worth.
 *
 * The SCOPE probe runs on every comparison, whatever the ordinary search found
 * (client DO109): when an edition absorbs other standards it says so by name in
 * its own Scope section — RP-43-25's "1.0 Scope" states it contains the
 * complete contents of RP-43-22, LP-2-20 and LP-11-20 and deprecates all three
 * — and no amount of topical retrieval reliably lands on that page. Without it
 * the analysis judged a 71-page merger "Minimal".
 *
 * Fail-open: on any error the comparison proceeds with whatever it already had.
 */
async function ensureCurrentEditionExcerpts(
  env: Env, results: SearchResult[], edition: FamilyEdition, D: DepDbg | null = null,
): Promise<SearchResult[]> {
  const existing = results.filter(r =>
    !r.isDeprecated && r.application?.standard === edition.id && (r.excerpt?.text || '').trim().length >= 60
  );
  if (D) D.currentExisting = existing.length;

  const seen = new Set(
    results.flatMap(r => [r.excerpt, ...(r.excerpts || [])])
      .filter(Boolean)
      .map(e => `${e!.pageNumber ?? '?'}|${(e!.text || '').slice(0, 60)}`)
  );

  // One vector probe against this edition, deduped against everything already
  // on screen AND across the two probes (they share `seen`).
  const probe = async (anchor: string): Promise<VMatch[]> => {
    const vector = await embedQueryText(env, anchor);
    const res = await env.VECTORIZE.query(vector, {
      topK: COMPARISON_CURRENT_TOP_K,
      returnMetadata: 'all',
      filter: { standard_code: edition.id },
    });
    return ((res.matches || []) as unknown as VMatch[]).filter(m => {
      const meta = m.metadata || {};
      const text = String(meta.excerpt_text || '');
      if (meta.chunk_type === 'application' || meta.chunk_type === 'reference' || meta.chunk_type === 'table') return false;
      if (text.trim().length < 60 || isTableLike(text) || looksLikeFrontMatter(text)) return false;
      const key = `${meta.page_number ?? '?'}|${text.slice(0, 60)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };

  try {
    const standardsIndex = await fetchStandardsIndex(env.DB);
    const build = (matches: VMatch[]) =>
      buildChunkResults(matches, { standardsIndex }, { perStandard: Infinity })
        .sort((a, b) => (b.relevanceScore || 0) - (a.relevanceScore || 0));

    // 1. The Scope/Introduction, always. Kept to the front-of-document matches
    //    (chapter 1, or a passage that says "scope" up front) so the slot is
    //    never spent on a body chapter the general probe would find anyway.
    let scopeResults: SearchResult[] = [];
    try {
      const scopeMatches = (await probe(
        `${edition.fullDesignation || edition.id} scope purpose of this document — `
        + 'contains, incorporates, consolidates, supersedes or replaces prior standards and editions'
      )).filter(m => {
        const section = String(m.metadata?.section || '');
        const opening = String(m.metadata?.excerpt_text || '').slice(0, 200);
        return /^1(?:\.\d+)*$/.test(section) || /\bscope\b/i.test(opening);
      });
      scopeResults = build(scopeMatches).slice(0, 2);
      if (D) D.currentScopeFound = scopeResults.length;
    } catch (err) {
      console.error('scope probe failed (non-fatal):', errMsg(err));
    }

    // 2. The topical probe, only when the ordinary search left the current
    //    edition thin — exactly the DO42/DO43 rule as before.
    let general: SearchResult[] = [];
    if (existing.length < 3) {
      const usable = await probe([
        edition.fullDesignation || edition.id,
        edition.title || '',
        'scope recommendations criteria requirements design guidance',
      ].filter(Boolean).join(' '));
      if (D) { D.currentProbed = usable.length; D.currentUsable = usable.length; }
      general = spreadAcrossSections(
        build(usable), Math.max(1, COMPARISON_CURRENT_EXCERPTS - existing.length));
    }

    // 3. One passage from EACH CHAPTER of the current edition (client 9/29/26
    //    DO#1: comparisons were "far too cursory and broad" and "missed many of
    //    the updates"). Measured on RP-43: the topical probe yielded 7 usable
    //    passages from a 99-page document, so the analysis had 8 findings to
    //    give however hard the prompt asked. The indexed outline names every
    //    chapter; a probe anchored on each chapter's own title, kept to that
    //    chapter's sections, samples the whole document. Fail-open.
    let chapters: SearchResult[] = [];
    try {
      const row = await env.DB.prepare('SELECT outline_json FROM standards WHERE id = ?')
        .bind(edition.id).first<{ outline_json: string | null }>();
      const outline: Array<{ number?: string; title?: string }> = row?.outline_json ? JSON.parse(row.outline_json) : [];
      const top = (Array.isArray(outline) ? outline : [])
        .filter(o => typeof o?.number === 'string' && /^\d{1,2}(?:\.0)?$/.test(o.number) && o.title)
        .filter((o, i, all) => all.findIndex(x => x.number === o.number) === i)
        .slice(0, COMPARISON_CHAPTER_PROBES);
      const perChapter = await Promise.all(top.map(async o => {
        const chapter = String(o.number).replace(/\.0$/, '');
        try {
          const matches = (await probe(`${edition.fullDesignation || edition.id} ${o.number} ${o.title}`))
            .filter(m => String(m.metadata?.section || '').split('.')[0] === chapter);
          return build(matches).slice(0, 1);
        } catch {
          return [];
        }
      }));
      chapters = perChapter.flat();
      if (D) D.currentChapterSamples = chapters.length;
    } catch (err) {
      console.error('chapter sampling failed (non-fatal):', errMsg(err));
    }

    return [...scopeResults, ...general, ...chapters];
  } catch (err) {
    if (D) D.currentProbeError = errMsg(err);
    console.error('current-edition comparison probe failed (non-fatal):', errMsg(err));
    return [];
  }
}

/**
 * One card per edition of the family, even for editions retrieval never reached
 * (client DO42: "return cards for the current standard (first) followed by all
 * subsequent deprecated standards (from newest to oldest)").
 *
 * The added cards are whole-document cards: designation, title, description and
 * an "Open in Library" link — everything needed to open that edition and compare
 * it by hand, which is exactly what the client asked the list to enable.
 */
export function addMissingEditionCards(results: SearchResult[], editions: FamilyEdition[]): SearchResult[] {
  if (editions.length === 0) return results;
  const present = new Set(
    results.map(r => String(r.application?.standard || '').toUpperCase()).filter(Boolean)
  );
  // A reaffirmed printing of an edition already on screen is the SAME document
  // (client DO083), so it does not get a card of its own: two cards for
  // TM-31-20 and TM-31-20(R26) read as two editions to compare.
  const presentBases = new Set([...present].map(baseEdition).filter(Boolean));
  const missing = editions.filter(e =>
    !present.has(e.id.toUpperCase()) && !presentBases.has(baseEdition(e.id)));
  if (missing.length === 0) return results;

  const cards = missing.map(e => {
    // Score 0 on purpose: this edition was NOT matched semantically, it is here
    // because the family has it. The UI hides the "Match: N%" badge at 0 rather
    // than printing a relevance figure that means nothing.
    const card = buildDocumentResult(e, 0, 'designation');
    return e.status === 'Deprecated' ? markDeprecatedCard(card, e) : card;
  });
  return [...results, ...cards];
}

/**
 * The AI Guide note for a lookup of a DEPRECATED edition (client 9/30/26 DO#2),
 * in the words the client quoted from the Compare Versions advisory: "ANSI/IES
 * RP-43-22 has been replaced by ANSI/IES RP-43-25, and for the most accurate
 * and up-to-date information, readers should consult the current edition."
 * Null unless the lookup cards hold a deprecated edition AND a current one.
 */
export function deprecatedLookupNote(cards: SearchResult[]): AISummary | null {
  const dep = cards.find(c => c.isDeprecated && c.resultType === 'standard');
  const cur = cards.find(c => !c.isDeprecated && c.resultType === 'standard');
  if (!dep || !cur) return null;
  const depName = dep.document?.designation || dep.application?.standard || '';
  const curName = cur.document?.designation || cur.application?.standard || '';
  if (!depName || !curName) return null;
  return {
    text: `${depName} has been replaced by ${curName}, and for the most accurate and up-to-date information, readers should consult the current edition.`,
    watermark: null,
    disclaimer: 'Lighting Library catalogue note.',
    mode: 'guide',
  };
}

/**
 * The catalogue note for a lookup of an edition IES never published (Dan,
 * 11/19/26 #2 — "TM-30-22"): what was typed, and the editions that exist. Like
 * the deprecated-edition note it is a catalogue fact, not a model answer, so it
 * is shown with the AI Guide off or capped. Null for every other lookup.
 */
export function unknownEditionNote(cards: SearchResult[]): AISummary | null {
  const asked = cards.find(c => c.document?.requestedEdition)?.document?.requestedEdition;
  if (!asked) return null;
  const nameOf = (c: SearchResult) => c.document?.designation || c.application?.standard || '';
  const current = cards.filter(c => c.resultType === 'standard' && !c.isDeprecated).map(nameOf).filter(Boolean);
  const deprecated = cards.filter(c => c.resultType === 'standard' && c.isDeprecated).map(nameOf).filter(Boolean);
  if (current.length + deprecated.length === 0) return null;
  const parts = [
    `The Lighting Library does not hold a standard designated ${asked}.`,
    current.length > 0 ? `The current edition is ${joinNames(current)}.` : '',
    deprecated.length > 0
      ? `${deprecated.length === 1 ? 'An earlier edition' : 'Earlier editions'} — ${joinNames(deprecated)} — ${deprecated.length === 1 ? 'is' : 'are'} deprecated`
        + `${current.length > 0 ? '; for the most accurate and up-to-date information, readers should consult the current edition.' : '.'}`
      : '',
  ].filter(Boolean);
  return {
    text: parts.join(' '),
    watermark: null,
    disclaimer: 'Lighting Library catalogue note.',
    mode: 'guide',
  };
}

/** A whole-document card for a DEPRECATED edition: flagged, and says what replaced it. */
export function markDeprecatedCard(card: SearchResult, e: FamilyEdition): SearchResult {
  const name = card.citationName || e.id;
  return {
    ...card,
    isDeprecated: true,
    supersededBy: e.supersededBy,
    deprecationNotice: e.supersededBy
      ? `${name} is deprecated and has been replaced by ${e.supersededBy}.`
      : `${name} is deprecated.`,
    citation: `${card.citation} (deprecated)`,
    citationName: `${name} (deprecated)`,
  };
}

/** Embed one text, reusing the KV embedding cache. */
/**
 * The LS-1 terminology, as a spelling vocabulary for a zero-result search
 * (client DO077). Read only on that path — it is a full table scan of a small
 * table, and it never runs on a search that found something. Fail-open: without
 * it the guidance simply offers no "did you mean".
 */
async function definitionVocabulary(env: Env): Promise<string[]> {
  try {
    const rows = await env.DB.prepare('SELECT term FROM definitions LIMIT 2000')
      .all<{ term: string }>();
    return (rows.results || []).map(r => r.term).filter(Boolean);
  } catch (err) {
    console.error('definition vocabulary read failed (non-fatal):', errMsg(err));
    return [];
  }
}

async function embedQueryText(env: Env, text: string): Promise<number[]> {
  const cached = await getCachedEmbedding(env.SESSIONS, EMBED_MODEL, text);
  if (cached) return cached;
  const res = await env.AI.run(EMBED_MODEL, { text: [text] }) as unknown as { data: number[][] };
  const vector = res.data[0];
  await putCachedEmbedding(env.SESSIONS, EMBED_MODEL, text, vector);
  return vector;
}

/**
 * Append one row to the anonymous search log (D1 search_log table).
 *
 * PRIVACY: no user id, no IP, no session — only the query text, what the
 * response referenced, and the TIER that answered it (migration 0022, client
 * 10/16/26 #5: searches per day by Subscribers vs Non-Subscribers). Staff
 * export it via GET /api/admin/search-log.csv.
 * Since migration 0031 a row also says whether it came from IES STAFF (a
 * class — which of a few dozen accounts is not recorded) and which ATTEMPT at
 * the question it was (a counter, not an identifier; lib/search-attempt.ts).
 * Neither links two rows to each other or to an account.
 * Fail-open: a missing table or a D1 hiccup never breaks search, and a database
 * behind on migrations still gets the row, with the columns it has.
 */
export interface SearchLogMeta {
  audience: 'staff' | null;
  attempt: number | null;
}

async function logSearch(
  env: Env,
  payload: { query: string; results?: SearchResult[]; noStrongMatch?: boolean; tier?: string },
  cached: boolean,
  aiGuide?: boolean,
  meta: SearchLogMeta = { audience: null, attempt: null },
): Promise<void> {
  const standards = [
    ...new Set((payload.results || [])
      .map(r => r.application?.standard)
      .filter(Boolean)),
  ];
  const base: Array<[string, unknown]> = [
    ['query', payload.query],
    ['result_count', (payload.results || []).length],
    ['standards_referenced', JSON.stringify(standards)],
    ['no_strong_match', payload.noStrongMatch ? 1 : 0],
    ['cached', cached ? 1 : 0],
  ];
  const since0025: Array<[string, unknown]> = [
    ['tier', payload.tier ?? null],
    ['ai_guide', aiGuide == null ? null : (aiGuide ? 1 : 0)],
  ];
  const since0031: Array<[string, unknown]> = [
    ['audience', meta.audience],
    ['attempt', meta.attempt],
  ];
  // Newest schema first; a database behind on migrations falls back one step
  // at a time, so missing 0031 costs the two new columns and nothing else.
  const shapes = [[...base, ...since0025, ...since0031], [...base, ...since0025], base];
  for (const [i, columns] of shapes.entries()) {
    try {
      await env.DB.prepare(
        `INSERT INTO search_log (${columns.map(c => c[0]).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
      ).bind(...columns.map(c => c[1])).run();
      return;
    } catch (err) {
      if (i === shapes.length - 1 || !/has no column|no column named/i.test(errMsg(err))) {
        console.error('search log write failed (non-fatal):', errMsg(err));
        return;
      }
    }
  }
}

// ─── Single Search ────────────────────────────────────────────────────────────

// ─── RP-10: illuminance for common applications (client 9/30/26 DO#10) ───────

const COMMON_APPLICATIONS_FAMILY = 'RP-10';
const RP10_MIN_SCORE = 0.6;      // never admit an RP-10 row that is a poor match on its own
const RP10_SCORE_MARGIN = 0.08;  // …nor one far below the best application match
const RP10_MAX_ROWS = 4;
// A row whose NAME holds the space the query names ("hallway" → "Circulation
// corridors", Dan, 12/03/26) is admitted on a looser score: the embedding puts
// RP-10's generic phrasing below the application-specific rows that also say
// "corridor", which is exactly the case the client wants RP-10 to lead. The
// Illuminance Table match floor (TYPE_MATCH_FLOOR.application) still applies.
const RP10_NAME_MIN_SCORE = 0.5;

/** The current edition of RP-10 (RP-10-20+E2 today), read from D1. Fail-open. */
async function currentCommonApplicationsStandard(env: Env): Promise<string | null> {
  try {
    const row = await env.DB.prepare(
      "SELECT id FROM standards WHERE status = 'Active' AND id LIKE ? ORDER BY id DESC LIMIT 1"
    ).bind(`${COMMON_APPLICATIONS_FAMILY}-%`).first<{ id: string }>();
    return row?.id || null;
  } catch {
    return null;
  }
}

// ─── RP-43: the default standard for exterior applications (client 10/06/26 #6)

const EXTERIOR_DEFAULT_FAMILY = 'RP-43';
const RP43_MIN_SCORE = 0.55;
// Looser than RP-10's 0.08: "How do I light the exterior of a downtown store?"
// put RP-43's best row 0.10 below RP-2's retail rows, and the client's point is
// precisely that RP-43 belongs beside the application-specific standard.
const RP43_SCORE_MARGIN = 0.12;
// Rows, not applications: one RP-43 application is up to 4 zones × lower/upper
// = 8 rows, which the limit merge and the zone tabs fold into ONE card.
const RP43_MAX_ROWS = 16;

/** The current edition of a family (newest Active id), read from D1. Fail-open. */
async function currentEditionOfFamily(env: Env, family: string): Promise<string | null> {
  try {
    const row = await env.DB.prepare(
      "SELECT id FROM standards WHERE status = 'Active' AND id LIKE ? ORDER BY id DESC LIMIT 1"
    ).bind(`${family}-%`).first<{ id: string }>();
    return row?.id || null;
  } catch {
    return null;
  }
}

/**
 * A question about lighting something OUTSIDE (client 10/06/26 #6: "train Lens
 * to understand that RP-43 is the default standard for all exterior
 * applications, unless they are explicitly addressed in application-specific
 * standards"). Deliberately about the setting, not the application — the
 * application-specific standard still competes on its own merits.
 */
export function isExteriorQuery(query: string): boolean {
  return /\b(?:exteriors?|outdoors?|outside|fa[cç]ades?|building\s+fronts?|storefronts?|parking\s+lots?|plazas?|courtyards?|walkways?|sidewalks?|pathways?|pedestrian|site\s+lighting|streetscapes?|canopy|canopies|curbside|outdoor\s+dining|patios?|landscape)\b/i
    .test(normalizeTypography(query || ''));
}

/** Does the application pool lean outdoor? Used when the query never says so. */
function poolLeansOutdoor(apps: ApplicationRow[]): boolean {
  const top = apps.slice(0, 10);
  if (top.length < 3) return false;
  return top.filter(a => a.Indoor_Outdoor === 'Outdoor').length * 2 > top.length;
}

/** A question about illuminance levels / light levels for an application. */
export function isIlluminanceQuery(query: string): boolean {
  return /\b(?:illuminance|lux|lx|foot-?candles?|fc|light(?:ing)?\s+levels?|how\s+(?:bright|much\s+light)|recommended\s+light(?:ing)?)\b/i
    .test(normalizeTypography(query || ''));
}

/**
 * The note the client asked to accompany every RP-1 illuminance answer (9/30/26
 * DO#10: "Specific to RP-1 illuminance queries, always provide an AI note").
 * Appended deterministically, so it cannot be forgotten by the model.
 */
export function rp1IlluminanceNote(query: string, results: SearchResult[], rp10Name: string | null): string | null {
  if (!isIlluminanceQuery(query)) return null;
  const hasRp1 = results.some(r => /^RP-1-\d{2}/i.test(String(r.application?.standard || '')) && !r.isDeprecated);
  if (!hasRp1) return null;
  return `Illuminance recommendations for common applications including office spaces can be found in ${rp10Name || 'ANSI/IES RP-10'}.`;
}

export async function runSingleSearch(rawQuery: string, filters: SearchFilters, limit: number, env: Env, contentTypes: Set<ContentType> = new Set(DEFAULT_CONTENT_TYPES)): Promise<SearchOutput> {
  const expandedQuery = prepareQueryForEmbedding(rawQuery);
  const includeTables = contentTypes.has('tables');
  const includeBody = contentTypes.has('body');
  const includeRefs = contentTypes.has('references');
  const includeDefs = contentTypes.has('definitions');

  // 1. Embed — KV-cached. Embeddings are deterministic per model, so a
  //    repeated query (or a sub-query of a repeated multi-query) skips the
  //    Workers AI call entirely. Cache hits here also cover requests that
  //    miss the response cache only because filters/limit/units differ.
  let queryVector = await getCachedEmbedding(env.SESSIONS, EMBED_MODEL, expandedQuery);
  if (!queryVector) {
    const embResult = await env.AI.run(EMBED_MODEL, { text: [expandedQuery] }) as unknown as { data: number[][] };
    queryVector = embResult.data[0];
    await putCachedEmbedding(env.SESSIONS, EMBED_MODEL, expandedQuery, queryVector);
  }

  // 2. Vector search
  const vectorFilter = buildVectorFilter(filters);
  const vectorResults = await env.VECTORIZE.query(queryVector, {
    topK: VECTOR_TOP_K,
    returnMetadata: 'all',
    ...(vectorFilter ? { filter: vectorFilter } : {}),
  });

  const matches = (vectorResults.matches || []) as unknown as VMatch[];

  // 3. Split matches by type. Reference-section chunks are handled by their
  //    own step (11) and never join the general body-chunk pool: they are
  //    bibliography entries, useful when asked for but noise as excerpts.
  let appMatches = includeTables
    ? matches.filter(m => m.metadata?.chunk_type === 'application' && m.metadata?.application_code)
    : [];
  let chunkMatches = matches.filter(m =>
    m.metadata?.chunk_type !== 'application' &&
    m.metadata?.chunk_type !== 'reference' &&
    m.metadata?.standard_id
  );
  let referenceMatches = matches.filter(m =>
    m.metadata?.chunk_type === 'reference' && m.metadata?.standard_id
  );

  // 3b. Body-scoped supplemental query: the shared top-K pool is dominated
  //     by application vectors, so the prose share can be tiny or empty —
  //     originally run only for body-ONLY searches, but the same starvation
  //     hits the default Tables+Body search (client feedback DO5: filtering
  //     to both returned almost no document-body results). Pull text chunks
  //     directly with a chunk_type filter whenever Document Body is checked.
  //     Fail-open: without the metadata index the filtered query errors and
  //     the main pool stands.
  if (includeBody) {
    try {
      const bodyQuery = await env.VECTORIZE.query(queryVector, {
        topK: VECTOR_TOP_K,
        returnMetadata: 'all',
        filter: { ...(vectorFilter || {}), chunk_type: 'text' },
      });
      const dedupe = new Map(chunkMatches.map(m => [m.id, m]));
      for (const m of (bodyQuery.matches || []) as unknown as VMatch[]) {
        if (m.metadata?.standard_id) dedupe.set(m.id, m);
      }
      chunkMatches = [...dedupe.values()];
    } catch (err) {
      console.error('body-scoped vector query failed, using main pool (non-fatal):', errMsg(err));
    }
  }

  // 3c. RP-10, the "common applications" standard (client 9/30/26 DO#10: "RP-10
  //     is sort of a 'catch-all' standard for providing illuminance values for
  //     'common applications.' Can you train Lens to review the applications
  //     listed in its illuminance table, and always refer users to it as one
  //     option … if contextually applicable?"). Its rows — Filing, Reading and
  //     writing, Transition and circulation — rarely win the shared top-K pool
  //     against the application-specific standards, so they are probed
  //     directly and admitted when they score within reach of the best
  //     application match ("contextually applicable"). Fail-open.
  if (includeTables && !filters.standard && !filters.standard_prefix) {
    try {
      const rp10 = await currentCommonApplicationsStandard(env);
      if (rp10) {
        const probe = await env.VECTORIZE.query(queryVector, {
          topK: 20,
          returnMetadata: 'all',
          filter: { standard_code: rp10, chunk_type: 'application' },
        });
        const best = appMatches.reduce((m, a) => Math.max(m, a.score || 0), 0);
        const floor = Math.max(RP10_MIN_SCORE, best - RP10_SCORE_MARGIN);
        const have = new Set(appMatches.map(m => m.metadata?.application_code));
        const terms = spaceTerms(rawQuery);
        const named = (m: VMatch) => m.score >= RP10_NAME_MIN_SCORE && rowNameMatchesSpace(m.metadata?.excerpt_text, terms);
        const admitted = ((probe.matches || []) as unknown as VMatch[])
          .filter(m => m.metadata?.application_code && !have.has(m.metadata.application_code)
            && (m.score >= floor || named(m)))
          // The rows named for the space first, so the cap never spends its
          // slots on a better-scoring row about something else.
          .sort((a, b) => Number(named(b)) - Number(named(a)) || b.score - a.score)
          .slice(0, RP10_MAX_ROWS);
        appMatches.push(...admitted);
      }
    } catch (err) {
      console.error('RP-10 common-applications probe failed (non-fatal):', errMsg(err));
    }
  }

  // 3d. RP-43, the default standard for EXTERIOR applications (client 10/06/26
  //     #6). Same shape as the RP-10 probe: its rows rarely win the shared pool
  //     against an application-specific standard ("exterior of a downtown
  //     store" returned RP-2 retail and RP-47 landscape, and none of RP-43's
  //     façade rows), so they are probed directly whenever the question is
  //     about an exterior — and admitted only within reach of the best match.
  //     Fail-open.
  if (includeTables && !filters.standard && !filters.standard_prefix && isExteriorQuery(rawQuery)) {
    try {
      const rp43 = await currentEditionOfFamily(env, EXTERIOR_DEFAULT_FAMILY);
      if (rp43) {
        const probe = await env.VECTORIZE.query(queryVector, {
          topK: 40,
          returnMetadata: 'all',
          filter: { standard_code: rp43, chunk_type: 'application' },
        });
        const best = appMatches.reduce((m, a) => Math.max(m, a.score || 0), 0);
        const floor = Math.max(RP43_MIN_SCORE, best - RP43_SCORE_MARGIN);
        const have = new Set(appMatches.map(m => m.metadata?.application_code));
        const admitted = ((probe.matches || []) as unknown as VMatch[])
          .filter(m => m.metadata?.application_code && !have.has(m.metadata.application_code) && m.score >= floor)
          .slice(0, RP43_MAX_ROWS);
        appMatches.push(...admitted);
        appMatches.sort((a, b) => b.score - a.score);
      }
    } catch (err) {
      console.error('RP-43 exterior probe failed (non-fatal):', errMsg(err));
    }
  }

  // 3e. Rows the reader picked by name (Dan, Teams 11/11/26: application names
  //     in the search box's auto-suggest). The suggestion IS the application,
  //     so its rows join the pool as exact matches instead of depending on the
  //     embedding to rank them first — "RP-9-23 … > Desktop" must open on that
  //     Desktop row, not on a neighbouring one that scored 0.01 higher. Only
  //     Active rows, read from D1 so each carries its standard for the
  //     deprecated-edition check below. Fail-open: the search stands without it.
  const pinned = includeTables ? pinnedApplicationCodes(filters) : [];
  if (pinned.length > 0) {
    try {
      const rows = await env.DB.prepare(
        `SELECT code, Standard FROM applications WHERE Active = 1 AND code IN (${pinned.map(() => '?').join(',')})`
      ).bind(...pinned).all<{ code: string; Standard: string | null }>();
      const byCode = new Map(appMatches.map(m => [m.metadata?.application_code, m]));
      for (const row of rows.results || []) {
        const existing = byCode.get(row.code);
        if (existing) {
          existing.score = PINNED_APPLICATION_SCORE;
        } else {
          appMatches.push({
            id: row.code,
            score: PINNED_APPLICATION_SCORE,
            metadata: { chunk_type: 'application', application_code: row.code, standard_code: row.Standard ?? undefined },
          });
        }
      }
      appMatches.sort((a, b) => b.score - a.score);
    } catch (err) {
      console.error('pinned application lookup failed (non-fatal):', errMsg(err));
    }
  }

  // 4. Fetch application records from D1 (plus the standards index, used
  //    for full-title citations, Vitrium links, and orphan-chunk filtering)
  const appCodes = dedupeByCode(appMatches).slice(0, limit * 2)
    .map(m => m.metadata?.application_code)
    .filter((c): c is string => !!c);
  const [appMap, standardsIndex] = await Promise.all([
    fetchApplications(env.DB, appCodes, filters),
    fetchStandardsIndex(env.DB),
  ]);
  const linkCtx = { standardsIndex };

  // 4b. Deprecated standards NEVER contribute excerpts or chunk results to a
  //     regular search. Their vectors live in a separate index and should not
  //     appear here at all — this is defense in depth against vectors tagged
  //     'deprecated' or D1 rows flipped to Deprecated after ingestion.
  //     Version-comparison queries pull deprecated content through the
  //     dedicated searchDeprecatedForComparison() path instead.
  //
  //     APPLICATION matches too (RP-4-26 replacement, 2026-10-06). A demoted
  //     edition's illuminance rows and their vectors used to stay behind, and
  //     this filter only ever ran on chunks — so RP-4-20+E1's 40 rows kept
  //     surfacing as Illuminance Table cards, the excerpt backfill they
  //     triggered pulled the deprecated edition's prose into the pool, and the
  //     AI Guide cited "RP-4-20" as current beside RP-4-26. The demotion now
  //     also removes those rows (staff-ingest finalize, runDocumentIngest), but
  //     the search must not depend on that having happened.
  const notDeprecated = (m: VMatch) => isCurrentStandardMatch(m.metadata, standardsIndex);
  chunkMatches = chunkMatches.filter(notDeprecated);
  referenceMatches = referenceMatches.filter(notDeprecated);
  appMatches = appMatches.filter(notDeprecated);

  // 4c. Honour a standard/family filter on CHUNK results too. Vectorize has no
  //     LIKE operator, so `standard_prefix` was only ever applied in D1 — to
  //     application rows — while body and reference chunks from every other
  //     standard came through untouched. On a version comparison that is
  //     actively wrong: "what's new in RP-8?" pinned the search to the RP-8
  //     family, then fed the AI Guide excerpts from TM-30-24, and the analysis
  //     discussed changes to a different document (client DO25).
  const inStandardScope = (m: VMatch): boolean =>
    matchesStandardScope(filters, m.metadata?.standard_id || m.metadata?.standard_code);
  if (filters.standard || filters.standard_prefix) {
    chunkMatches = chunkMatches.filter(inStandardScope);
    referenceMatches = referenceMatches.filter(inStandardScope);
  }

  // 5. Build excerpt index: standardId → best chunk match
  const excerptIndex = buildExcerptIndex(chunkMatches);

  // 6. Assemble results
  const scored: ScoredApp[] = [];
  for (const m of appMatches) {
    const code = m.metadata?.application_code;
    if (!code) continue;
    const app = appMap[code];
    if (!app) continue;
    scored.push({ score: m.score, app, chunkMeta: m.metadata });
  }

  // Deduplicate, keep highest score per application code
  const deduped = deduplicateScored(scored);
  const top = deduped.slice(0, limit);

  // 6.5 Excerpt backfill — the shared top-50 pool is dominated by application
  //     vectors, so standards behind the top results often have NO text chunk
  //     in it and their cards render without a "From the Standard" excerpt
  //     even though the PDF has relevant prose (client feedback: fitting
  //     rooms exist in RP-2 pp. 29-31 but no excerpt was shown). For each top
  //     standard missing prose, run one narrow chunk query pinned to that
  //     standard and merge the hits into the excerpt index.
  await backfillExcerpts(env, queryVector, top.map(t => t.app), excerptIndex, standardsIndex);

  let results = top.map(({ score, app, chunkMeta }) =>
    buildResult(app, score, chunkMeta, excerptIndex, linkCtx)
  );

  // 7. Text fallback if sparse — and re-sort the merged list so fallback
  //    rows interleave by hierarchy/score with the vector hits instead of
  //    being appended in arbitrary D1 insertion order.
  if (includeTables && results.length < MIN_VECTOR_RESULTS) {
    const fallback = await textFallback(env.DB, cleanQuery(rawQuery), filters, limit, excerptIndex, linkCtx);
    mergeResults(results, fallback);
    results.sort(compareResults);
  }

  // 7b. RP-43's lower/upper limit rows become one row with a range (client
  //     10/06/26 #1) — partners outside the pool are read from D1.
  results = await mergeLimitRanges(env.DB, results);

  // 8. Blend PDF-chunk results into the list — not only as a zero-result
  //    fallback. Application vectors vastly outnumber chunk vectors, so any
  //    query matches SOME application row; standards without structured
  //    illuminance tables (LS/LP/TM/LM/G series and prose RPs) would never
  //    surface if chunks only appeared when the app list came back empty.
  //    Body excerpts are blended even for standards that ALSO have table hits
  //    (client feedback: broad conceptual queries like "transition and
  //    circulation space" returned 30 table rows and zero document-body
  //    results — the mix matters). Best chunk per standard; the D1 standards
  //    filter drops orphan vectors from deleted/renamed standards.
  //    compareResults handles the final order: score first, and its
  //    hierarchy tie-break favors application rows on near-equal scores.
  if (includeBody) {
    // 8a. Harvest the backfill's prose into the body pool (client DO23, second
    //     pass: "increase qty of results from body of document"). Step 6.5
    //     already pulled up to 20 chunks per top standard through a
    //     standard_code-filtered query, and those chunks are strictly better
    //     body candidates than what survives in the shared top-50 pool — where
    //     application vectors crowd prose out. Reusing them costs no extra
    //     Vectorize calls, and it works even when the chunk_type metadata index
    //     post-dates the corpus (the case that silently emptied the
    //     body-scoped query in step 3b).
    const poolIds = new Set(chunkMatches.map(m => m.id));
    const harvested: VMatch[] = [];
    for (const [stdId, bucket] of Object.entries(excerptIndex)) {
      for (const c of bucket) {
        if (c.chunk_type === 'application' || c.chunk_type === 'reference') continue;
        // Synthesize the deterministic-looking id the pool dedupes on. The
        // excerpt index drops vector ids, so key on (standard, page, opening).
        const id = `harvest:${stdId}:${c.page_number ?? '?'}:${(c.excerpt_text || '').slice(0, 40)}`;
        if (poolIds.has(id)) continue;
        poolIds.add(id);
        harvested.push({ id, score: c.score, metadata: { ...c, standard_id: c.standard_id || stdId } });
      }
    }
    const bodyPool = [...chunkMatches, ...harvested];

    const liveChunks = bodyPool.filter(m => {
      const id = m.metadata?.standard_id || m.metadata?.standard_code;
      // Known to the catalogue AND current: the harvested backfill chunks did
      // not pass through the 4b filter, and a deprecated edition's prose must
      // not become a Document card (the RP-4-20+E1 leak, 2026-10-06).
      return id && standardsIndex.has(id) && notDeprecated(m);
    });
    // A chunk-only result has no structured illuminance data — its excerpt IS
    // the card. Raw table dumps and heading stubs render as an empty card
    // (client feedback: "transition and circulation space", "elevator"), so
    // only chunks with real prose are allowed to become standalone results.
    // On a version comparison, packaging pages (errata, reference lists, TOC)
    // are worse than useless: they crowd out the provisions the comparison is
    // supposed to be about. Ordinary searches keep them.
    const comparisonIntent = hasComparisonIntent(rawQuery, contentTypes);
    // Content-level dedupe: the harvested backfill chunks and the shared pool
    // legitimately overlap (same vector reached both ways) but carry different
    // ids, so identity alone would print the same passage twice.
    const seenPassages = new Set<string>();
    const displayableChunks = liveChunks.filter(m => {
      const meta = m.metadata || {};
      const text = String(meta.excerpt_text || '');
      if (meta.chunk_type === 'table' || text.trim().length < 60 || isTableLike(text)) return false;
      if (comparisonIntent && looksLikeFrontMatter(text)) return false;
      const key = `${meta.standard_id || meta.standard_code || ''}|${meta.page_number ?? '?'}|${text.slice(0, 80)}`;
      if (seenPassages.has(key)) return false;
      seenPassages.add(key);
      return true;
    });
    const chunkResults = buildChunkResults(displayableChunks, linkCtx, { perStandard: BODY_CHUNKS_PER_STANDARD });
    if (chunkResults.length > 0) {
      const merged = [...results, ...chunkResults].sort(compareResults);
      // Reserve a share of the pool for document-body excerpts (client DO23:
      // "increase qty of results from body of document when both illuminance
      // table and body of document are selected" — score ordering alone lets
      // the far more numerous application rows take every slot).
      results = includeTables
        ? reserveBodySlots(merged, limit, chunkResults.length)
        : merged.slice(0, limit);
    }
  }

  // 11. References mode — surface References/Bibliography entries as results.
  //     The main pool rarely holds many reference chunks (application vectors
  //     dominate), so run a dedicated query scoped to chunk_type='reference'
  //     for real recall. Requires a Vectorize metadata index on chunk_type
  //     (see wrangler.toml); if the filtered query fails or returns nothing,
  //     fall back to whatever the main pool surfaced.
  if (includeRefs) {
    let refPool = referenceMatches;
    try {
      const refQuery = await env.VECTORIZE.query(queryVector, {
        topK: VECTOR_TOP_K,
        returnMetadata: 'all',
        filter: { ...(vectorFilter || {}), chunk_type: 'reference' },
      });
      const dedupe = new Map(refPool.map(m => [m.id, m]));
      for (const m of (refQuery.matches || []) as unknown as VMatch[]) {
        if (m.metadata?.chunk_type === 'reference' && notDeprecated(m)) dedupe.set(m.id, m);
      }
      refPool = [...dedupe.values()];
    } catch (err) {
      console.error('reference-scoped vector query failed, using main pool (non-fatal):', errMsg(err));
    }
    // Last-resort recall (client bug DO12: "References filter displays but is
    // not populating results"): the chunk_type-filtered query silently returns
    // NOTHING when the metadata index was created after ingest (filters only
    // apply to vectors inserted afterwards), and the shared pool is dominated
    // by application vectors. Reference chunks have deterministic ids near the
    // tail of each document (References sections sit at the back), and D1
    // coverage stats say exactly how many each standard has — probe them
    // directly and rank in-process. Fail-open.
    if (refPool.length === 0) {
      try {
        refPool = await probeReferenceChunks(env, queryVector, filters);
      } catch (err) {
        console.error('reference chunk probe failed (non-fatal):', errMsg(err));
      }
    }
    // Only entries that are actually listed as a FORMAL reference in the
    // REFERENCES chapter may appear (client DO26.1). The chunker opens a
    // reference run on any line reading "References", so form/checklist prose
    // ("Please verify that all attachments and references are relevant…") had
    // been indexed as reference chunks; content-level validation rejects it
    // here regardless of when the document was ingested.
    // The reference-scoped queries above re-fetch from Vectorize, whose filter
    // cannot express a family prefix — re-apply the scope (see 4c).
    const scopedRefPool = (filters.standard || filters.standard_prefix)
      ? refPool.filter(inStandardScope)
      : refPool;
    const formalRefs = scopedRefPool.filter(m => looksLikeFormalReference(m.metadata?.excerpt_text || ''));
    const liveRefs = formalRefs.filter(m => {
      const id = m.metadata?.standard_id || m.metadata?.standard_code;
      return id && standardsIndex.has(id);
    });
    // Which standards' References sections carry each cited work (DO26.4).
    // Built from the whole formal pool, so a work cited by several standards
    // lists them all even when only one entry became a result.
    const markerIndex = buildReferenceMarkerIndex(formalRefs);
    // Every reference entry is its own result (perStandard: Infinity) — a
    // reference listing that collapsed to one entry per standard would be
    // useless as a bibliography view.
    const refResults = buildChunkResults(liveRefs, linkCtx, { perStandard: Infinity })
      .map(r => {
        // A running header that bled past the page break repeats the CITING
        // document's title at the end of the entry (client DO110) — strip it
        // before the entry is displayed, linked, or matched against markers.
        const stdInfo = standardsIndex.get(r.application?.standard || '');
        const entryText = cleanReferenceEntryText(
          r.excerpt?.text || '', stdInfo?.title, stdInfo?.fullDesignation || r.application?.standard);
        return {
          ...r,
          excerpt: r.excerpt ? { ...r.excerpt, text: entryText } : r.excerpt,
          referenceLink: buildReferenceLink(entryText, standardsIndex),
          // The excerpt index is handed over so a chip can fall back to a body
          // page that names the cited work (client DO064).
          referenceMarkers: lookupReferenceMarkers(markerIndex, entryText, standardsIndex, {
            citedDesignation: citedStandardDesignation(entryText),
            excerptIndex,
          }),
        };
      });
    if (refResults.length > 0) {
      results.push(...refResults);
      results.sort(compareResults);
      results = results.slice(0, limit);
    }
  }

  // 12. Definitions mode (client DO33) — ANSI/IES LS-1 terminology as its own
  //     result type. Definition vectors live in the main index tagged
  //     chunk_type='definition'; the rich text is hydrated from D1 so the card
  //     can print the definition in full, tables and images included.
  if (includeDefs) {
    try {
      const defResults = await searchDefinitions(env, queryVector, rawQuery, limit, linkCtx);
      if (defResults.length > 0) {
        const definitionsOnly = !includeTables && !includeBody && !includeRefs;
        // A Definitions-only search IS the definition list — never let a stray
        // application row outrank a term the user explicitly asked to look up.
        results = definitionsOnly
          ? defResults.slice(0, limit)
          : [...results, ...defResults].sort(compareResults).slice(0, limit);
      }
    } catch (err) {
      console.error('definition search failed (non-fatal):', errMsg(err));
    }
  }

  // 13. Per-type match floors (client DO39) — a weak illuminance-table row is
  //     worse than no row (it reads as a recommendation for the wrong
  //     application), while prose and reference entries stay useful much lower
  //     down. Applied last so it trims the assembled mix rather than starving an
  //     earlier stage of candidates.
  results = applyTypeFloors(results);

  // 9. Publication-order clustering — sibling rows of the same application
  //    block print together, ordered as in the source table (client
  //    feedback: Figure Skating Class I–IV / Recreational must follow the
  //    standard's row order, not raw vector-score order).
  return { results: clusterSiblings(results), expandedQuery };
}

// ─── Definitions (client DO33) ────────────────────────────────────────────────

const DEFINITION_TOP_K = 30;
// An exact term hit is never merely "relevant" — it is the answer. Scored above
// any vector match so "Color" returns the `color` definition first, whatever the
// embedding thinks.
const DEFINITION_EXACT_SCORE = 1;
const DEFINITION_PREFIX_SCORE = 0.95;

/**
 * Search the ANSI/IES LS-1 definitions.
 *
 * Two retrieval paths, unioned:
 *   1. Exact / prefix term match in D1 — a bare term query ("color", "mesopic")
 *      must land on that term's own definition, and this also carries the mode
 *      when the Vectorize chunk_type metadata index post-dates the definition
 *      ingest (the failure that silently emptied References mode, DO12).
 *   2. Semantic match over definition vectors, for descriptive queries
 *      ("the ratio of absorbed flux to incident flux").
 *
 * Rich text always comes from D1: Vectorize metadata holds a truncated plain-text
 * copy, but the card prints the definition IN FULL with its original emphasis,
 * inline math and images (client DO33).
 */
export async function searchDefinitions(
  env: Env, queryVector: number[], rawQuery: string, limit: number, linkCtx: LinkCtx = {},
): Promise<SearchResult[]> {
  const term = definitionSearchTerm(rawQuery);
  const scores = new Map<string, number>(); // slug → score

  // 1. Term match in D1.
  if (term) {
    const rows = await env.DB.prepare(`
      SELECT slug, term FROM definitions
      WHERE LOWER(term) = ?1 OR LOWER(term) LIKE ?2 OR LOWER(term) LIKE ?3 OR LOWER(term) LIKE ?4
      LIMIT 25
    `).bind(term, `${term}, %`, `${term} %`, `%(${term})`).all<{ slug: string; term: string }>();
    for (const r of rows.results || []) {
      // A term printed WITH its symbol — "Fidelity Index (Rf)" — is an exact
      // hit for a search of the symbol alone (client 9/30/26 DO#9: "Rf" must
      // return the Fidelity Index definition card first).
      const lowerTerm = r.term.toLowerCase();
      const exact = lowerTerm === term || lowerTerm.endsWith(`(${term})`);
      scores.set(r.slug, exact ? DEFINITION_EXACT_SCORE : DEFINITION_PREFIX_SCORE);
    }
  }

  // 2. Semantic match. Fail-open: without the chunk_type metadata index this
  //    query errors or returns nothing, and the term match above still answers.
  try {
    const res = await env.VECTORIZE.query(queryVector, {
      topK: DEFINITION_TOP_K,
      returnMetadata: 'all',
      filter: { chunk_type: 'definition' },
    });
    for (const m of (res.matches || []) as unknown as VMatch[]) {
      const slug = (m.metadata as { definition_slug?: string } | undefined)?.definition_slug;
      if (!slug) continue;
      const prev = scores.get(slug);
      // Cap semantic scores below the term-match band so an exact term always wins.
      const score = Math.min(m.score, DEFINITION_PREFIX_SCORE - 0.01);
      if (prev == null || prev < score) scores.set(slug, score);
    }
  } catch (err) {
    console.error('definition vector query failed, using term match only (non-fatal):', errMsg(err));
  }

  if (scores.size === 0) return [];

  const slugs = [...scores.keys()]
    .sort((a, b) => (scores.get(b) || 0) - (scores.get(a) || 0))
    .slice(0, limit);

  const placeholders = slugs.map(() => '?').join(',');
  const rows = await env.DB.prepare(
    `SELECT slug, term, clause, html, text, source_url, standard_id FROM definitions WHERE slug IN (${placeholders})`
  ).bind(...slugs).all<{
    slug: string; term: string; clause: string | null; html: string;
    text: string; source_url: string | null; standard_id: string;
  }>();

  const bySlug = new Map((rows.results || []).map(r => [r.slug, r]));
  return slugs
    .map(slug => {
      const row = bySlug.get(slug);
      return row ? buildDefinitionResult(row, scores.get(slug) || 0, linkCtx) : null;
    })
    .filter((r): r is SearchResult => r !== null);
}

/**
 * The TERM a query is looking up, or null when it is not a term lookup.
 *
 * Strips the lookup phrasing ("define …", "definition of …", "what does … mean")
 * and rejects anything long enough to be a question rather than a term — a
 * seven-word phrase is not going to match `definitions.term` exactly, and running
 * the LIKE against it only costs a round-trip.
 */
export function definitionSearchTerm(rawQuery: string): string | null {
  let q = normalizeTypography(rawQuery).trim().toLowerCase();
  q = q
    .replace(/^(?:please\s+)?(?:define|definition\s+of|definitions\s+of|meaning\s+of|what\s+is\s+the\s+(?:term|definition)\s+(?:of\s+)?|what\s+does|what\s+do)\s+/i, '')
    .replace(/\s+mean(?:ing)?s?\s*\??$/i, '')
    .replace(/\s+(?:in|per|according\s+to)\s+(?:ansi\/ies\s+)?ls-?1(?:-\d{2})?\s*\??$/i, '')
    .replace(/[?.!]+$/, '')
    .replace(/^(?:a|an|the)\s+/i, '')
    // A subscript typed as an underscore — "R_f", "E_v" — is the same symbol.
    .replace(/(?<=[a-z])_(?=[a-z])/g, '')
    .trim();
  if (!q || q.length < 2) return null;
  if (q.split(/\s+/).length > 6) return null;
  return q;
}

/** One D1 definitions row → a Definition result card. */
function buildDefinitionResult(
  row: { slug: string; term: string; clause: string | null; html: string; text: string; source_url: string | null; standard_id: string },
  score: number,
  linkCtx: LinkCtx,
): SearchResult {
  // Every Definition card is titled with the current LS-1 designation (client
  // DO33), whether or not LS-1 itself is indexed as a PDF yet.
  const stdInfo = linkCtx.standardsIndex?.get(row.standard_id);
  const designation = stdInfo?.fullDesignation || DEFINITIONS_STANDARD_FULL;
  const title = stdInfo?.title || DEFINITIONS_STANDARD_TITLE;
  const fullName = composeStandardName(designation, title);
  // Until the glossary moves into Vitrium (client: expected late 2027) the
  // authoritative location is the ies.org page, so that is what the card opens.
  const link = row.source_url || stdInfo?.webUrl || null;

  const excerpt: Excerpt = {
    text: row.text,
    pageNumber: null,
    section: row.clause,
    chunkType: 'definition',
    vitriumLink: link,
  };

  return {
    resultType: 'definition',
    definition: {
      slug: row.slug,
      term: row.term,
      clause: row.clause,
      html: row.html,
      sourceUrl: row.source_url,
    },
    vitriumLink: link,
    // Front-of-document link ONLY (DO1R2) — deliberately NOT the definition's own
    // page. buildStandardLinkMap turns this into the URL the AI Guide's mentions
    // of "ANSI/IES LS-1-25" hyperlink to, and pointing that at one definition
    // would mislabel the whole standard. Null until LS-1 is in the Library, in
    // which case the citation title simply renders unlinked.
    standardLink: stdInfo?.webUrl || null,
    application: {
      code: `definition:${row.slug}`,
      category: row.term,
      sub1: null, sub2: null, sub3: null,
      fullName: row.term,
      standard: row.standard_id,
      standardFull: designation,
      standardTitle: title,
      tableRef: null,
      rowRef: null,
      areaOrTask: null,
      indoorOutdoor: null,
      horizontal: null, vertical: null, task: null,
      tm24Eligible: false, tm24Notes: null,
      outdoor: null,
      footnotes: null, footnoteMarks: null, generalNotes: null, appNotes: null,
    },
    relevanceScore: Math.round(score * 1000) / 1000,
    excerpt,
    excerpts: [excerpt],
    citation: row.clause ? `${fullName}, §${row.clause}` : fullName,
    citationName: fullName,
    citationPage: null,
    relatedApplications: [],
  };
}

/**
 * Trim a merged result list to `limit` while keeping a minimum number of
 * document-body excerpts in it (client DO23).
 *
 * With Illuminance Tables + Document Body both selected, application vectors
 * outnumber prose chunks so heavily that pure score ordering pushed every body
 * excerpt past the cut — the client saw 30 table rows and one body result for a
 * broad conceptual query. Body results below the cut therefore displace the
 * weakest application rows until the reserved share is filled; the pool size is
 * unchanged and relevance ordering inside it is preserved.
 */
export function reserveBodySlots(all: SearchResult[], limit: number, availableBody: number): SearchResult[] {
  const kept = all.slice(0, limit);
  if (all.length <= limit) return kept;

  const isBody = (r: SearchResult) => r.resultType === 'excerpt';
  const target = Math.min(availableBody, Math.ceil(limit * BODY_RESULT_MIN_SHARE));
  let have = kept.filter(isBody).length;
  if (have >= target) return kept;

  const out = [...kept];
  for (const candidate of all.slice(limit).filter(isBody)) {
    if (have >= target) break;
    // Evict the weakest non-body result (the list is score-sorted, so that is
    // the last one) to make room without growing the pool.
    let idx = -1;
    for (let i = out.length - 1; i >= 0; i--) {
      if (!isBody(out[i])) { idx = i; break; }
    }
    if (idx < 0) break; // nothing left to trade away
    out.splice(idx, 1);
    out.push(candidate);
    have++;
  }
  return out.sort(compareResults);
}

// ─── Reference markers (DO26.4) ───────────────────────────────────────────────

/** citation key → standard id → { count, earliest References page, entry # }. */
type ReferenceMarkerIndex = Map<string, Map<string, { count: number; page: number | null; entryNumber: number | null }>>;

const REFERENCE_MARKERS_MAX = 16;

/**
 * Group the reference pool by the WORK each entry cites, so a result card can
 * show which other standards list the same item and where.
 *
 * Scope note: the index is built from the reference chunks this search
 * retrieved, so it reports the standards we actually saw citing the work — not
 * a corpus-wide census.
 *
 * Each standard's own entry NUMBER is recorded alongside, because that is the
 * numeral its body superscripts (client DO31.4): the same work is reference 6 in
 * LS-5-25 and reference 8 in RP-30-25, so the citing page can only be resolved
 * per standard.
 */
function buildReferenceMarkerIndex(matches: VMatch[]): ReferenceMarkerIndex {
  const index: ReferenceMarkerIndex = new Map();
  for (const m of matches) {
    const text = m.metadata?.excerpt_text || '';
    const key = referenceCitationKey(text);
    if (!key) continue;
    const std = m.metadata?.standard_id || m.metadata?.standard_code;
    if (!std) continue;
    if (!index.has(key)) index.set(key, new Map());
    const byStandard = index.get(key)!;
    const page = m.metadata?.page_number ?? null;
    const entryNumber = referenceEntryNumber(text);
    const prev = byStandard.get(std);
    if (prev) {
      prev.count++;
      if (page != null && (prev.page == null || page < prev.page)) prev.page = page;
      if (prev.entryNumber == null) prev.entryNumber = entryNumber;
    } else {
      byStandard.set(std, { count: 1, page, entryNumber });
    }
  }
  return index;
}

/**
 * The IES standard a reference entry cites, as a bare designation.
 *
 * "6. Illuminating Engineering Society. ANSI/IES LS-7-20, Lighting Science:
 *  Vision – Eye and Brain. New York: IES; 2020." → "LS-7-20"
 *
 * Used to find the place in a citing standard's BODY that names the work
 * (client DO064) when its reference number cannot be resolved to a marker page.
 */
export function citedStandardDesignation(text: string): string | null {
  const m = /\b(?:ANSI\/|BSR\/)?IES(?:\/NALMCO)?\s+((?:RP|TM|LM|LP|LS|DG|HB|G|LEM)-\d+(?:\.\d+)?)(-\d{2})?(\+E\d+)?/i
    .exec(String(text || ''));
  if (!m) return null;
  return `${m[1]}${m[2] || ''}`.toUpperCase();
}

/**
 * Strip a RUNNING HEADER that bled into the end of a reference entry
 * (client DO110).
 *
 * A References section prints the citing document's own title (and folio) as a
 * page header; when an entry is the last text before the page break, the chunk
 * carries that header as a trailing fragment — the client's example ended
 * "…E953-63. 26 Light and Human Health An Overview of the Impact of Optical
 * Radiation on Visual, Circadian, Neuroendocrine, and" (a folio, then the
 * citing standard's title cut mid-word). The tail is matched as a PREFIX of the
 * citing document's title (≥3 words, longest first — the header itself is often
 * truncated by the chunk boundary), optionally preceded by a folio number and
 * the designation, and only ever removed at the very end of the entry.
 *
 * Deliberately conservative: nothing is stripped unless what remains still
 * reads as a citation (40+ characters), so an entry that legitimately names a
 * similar title keeps its text.
 */
export function cleanReferenceEntryText(
  text: string | null | undefined,
  citingTitle?: string | null,
  citingDesignation?: string | null,
): string {
  const out = String(text || '').trim();
  // Words are compared by their ALPHANUMERIC content only: the header prints
  // "Health An" where the title reads "Health: An" — punctuation must neither
  // block a match nor be required by one.
  const titleWords = String(citingTitle || '').split(/\s+/)
    .map(w => w.replace(/[^A-Za-z0-9]+/g, ''))
    .filter(Boolean);
  if (!out || titleWords.length < 3) return out;

  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const SEP = '[^A-Za-z0-9]+';
  const desigRuns = String(citingDesignation || '').match(/[A-Za-z0-9]+/g) || [];
  const desig = desigRuns.length
    ? `(?:(?:ANSI${SEP})?${desigRuns.map(esc).join(SEP)}${SEP})?`
    : '';

  for (let k = titleWords.length; k >= 3; k--) {
    const titlePattern = titleWords.slice(0, k).map(esc).join(SEP);
    // Whitespace opens the match (so "p. E953-63." keeps its punctuation),
    // then an optional STANDALONE folio, an optional designation, and the
    // title prefix — all anchored to the entry's very end.
    const re = new RegExp(
      `\\s+(?:\\d{1,4}\\s+)?${desig}${titlePattern}[^A-Za-z0-9]*$`,
      'i',
    );
    const m = re.exec(out);
    if (m && m.index >= 40) {
      return out.slice(0, m.index).replace(/[\s,;–—-]+$/, '').trim();
    }
  }
  return out;
}

/**
 * The earliest page of `standardId` that this search already retrieved which
 * NAMES the cited work (client DO064).
 *
 * Free: it scans the chunk metadata retrieval has already produced, so it costs
 * no extra Vectorize query and no embedding. Coverage is therefore partial — it
 * can only see the pages this query happened to reach — which is exactly why it
 * is the FALLBACK behind the in-body marker map rather than a replacement for
 * it. The alternative, a designation-scoped probe per citing standard, would
 * add an embedding and a vector query per chip.
 */
export function findCitingPageInExcerpts(
  excerptIndex: ExcerptIndex | undefined, standardId: string, designation: string | null,
): number | null {
  if (!excerptIndex || !designation) return null;
  const chunks = excerptIndex[standardId];
  if (!chunks || chunks.length === 0) return null;
  // "LS-7-20" also matches a body citation that drops the edition ("IES LS-7").
  // The family needs a boundary: without one, "RP-4" matches inside "RP-43-25"
  // and the chip would claim a page that cites a different standard.
  const family = designation.replace(/-\d{2}(?:\+E\d+)?$/, '');
  const familyRe = new RegExp(`${family.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![0-9])`);
  let page: number | null = null;
  for (const c of chunks) {
    if (c.chunk_type === 'reference') continue;          // that IS the bibliography
    const text = String(c.excerpt_text || '').toUpperCase();
    if (!text.includes(designation) && !familyRe.test(text)) continue;
    if (c.page_number == null) continue;
    if (page == null || c.page_number < page) page = c.page_number;
  }
  return page;
}

interface MarkerLookupContext {
  /** The IES standard the reference entry cites, if it cites one. */
  citedDesignation?: string | null;
  /** Chunks this search already retrieved, keyed by standard. */
  excerptIndex?: ExcerptIndex;
}

function lookupReferenceMarkers(
  index: ReferenceMarkerIndex,
  text: string,
  standardsIndex: StandardsIndex,
  ctx: MarkerLookupContext = {},
): ReferenceMarker[] {
  const key = referenceCitationKey(text);
  if (!key) return [];
  const byStandard = index.get(key);
  if (!byStandard) return [];

  const out: ReferenceMarker[] = [];
  for (const [std, info] of byStandard) {
    const entry = standardsIndex.get(std);
    // Never point a user at a deprecated edition (agent policy).
    if (entry?.status === 'Deprecated') continue;
    const webUrl = entry?.webUrl || null;

    // Prefer the page in the BODY where this standard superscripts its own
    // reference number — the location the client asked the chip to open
    // (DO31.4, restated in DO064: "should link to the place in the document
    // where that superscripted endnote # is first referenced (usually the body
    // of the document) instead of to the front cover or to the list of
    // references at the back").
    //
    // Three sources, in descending confidence:
    //   1. the in-body marker map, joined on this standard's own entry number
    //   2. a page this search already retrieved that names the cited work —
    //      which covers the case the client hit, where the entry number could
    //      not be read off the bibliography line
    //   3. the bibliography page itself (flagged 'references', so the UI says so)
    const markerPage = (info.entryNumber != null && entry?.referenceMarkers)
      ? entry.referenceMarkers[String(info.entryNumber)] ?? null
      : null;
    const bodyPage = markerPage == null
      ? findCitingPageInExcerpts(ctx.excerptIndex, std, ctx.citedDesignation ?? null)
      : null;
    const citationPage = markerPage ?? bodyPage;
    const targetPage = citationPage ?? info.page;

    out.push({
      standard: std,
      standardFull: entry?.fullDesignation || null,
      count: info.count,
      pageNumber: targetPage,
      referenceNumber: info.entryNumber,
      // 'citation' = the page in the body that cites the work; 'references' =
      // the bibliography page. The UI words its tooltip from this.
      target: citationPage != null ? 'citation' : 'references',
      url: webUrl ? (targetPage != null ? `${webUrl}#page=${targetPage}` : webUrl) : null,
    });
  }
  return out
    .sort((a, b) => b.count - a.count || a.standard.localeCompare(b.standard))
    .slice(0, REFERENCE_MARKERS_MAX);
}

/**
 * Hyperlink for one References-section entry, in the client-specified
 * priority order — and NEVER fabricated:
 *   1. IES standard citation → the standard's Lighting Library (Vitrium) web
 *      viewer URL, when that standard is indexed and has a known URL
 *   2. DOI in the text → https://doi.org/<doi>
 *   3. Bare URL in the text → that URL
 *   4. Otherwise → null (the UI renders no link)
 *
 * @returns {{ url: string, type: 'library'|'doi'|'url' } | null}
 */
export function buildReferenceLink(text: string, standardsIndex?: StandardsIndex): ReferenceLink {
  if (!text) return null;

  // 1. IES standard citation → Lighting Library
  const stdMatch = /\b(?:ANSI\/|BSR\/)?IES(?:\/NALMCO)?\s+((?:RP|TM|LM|LP|LS|DG|HB|G|LEM)-\d+(?:\.\d+)?)(-\d{2})?(\+E\d+)?/i.exec(text);
  if (stdMatch && standardsIndex) {
    const cited = `${stdMatch[1]}${stdMatch[2] || ''}${stdMatch[3] || ''}`.toUpperCase();
    // Exact edition first ("RP-8-25"), then the newest Active edition of the
    // family — references often cite editionless ids ("IES TM-30"). The
    // family is the structural prefix+number from the regex capture, NOT a
    // suffix-strip: stripping a trailing 2-digit group off "TM-30" would
    // yield family "TM" and link the citation to an arbitrary TM-* standard.
    let entry = standardsIndex.get(cited);
    let entryOk: boolean = !!(entry && entry.status !== 'Deprecated' && entry.webUrl);
    if (!entryOk) {
      const family = stdMatch[1].toUpperCase();
      // Candidate ids must be exactly "<family>-<2-digit edition>[+E]".
      const editionRe = /^-\d{2}(?:\+E\d+)?$/;
      let bestEdition = -1;
      let bestId: string | null = null;
      for (const [id, info] of standardsIndex) {
        const idU = id.toUpperCase();
        if (!idU.startsWith(family)) continue;
        const rest = idU.slice(family.length);
        if (!editionRe.test(rest)) continue;
        if (info.status === 'Deprecated' || !info.webUrl) continue;
        const edition = parseInt(rest.slice(1, 3), 10);
        if (edition > bestEdition || (edition === bestEdition && (!bestId || idU > bestId))) {
          bestEdition = edition;
          bestId = idU;
          entry = info;
        }
      }
      entryOk = bestId != null;
    }
    if (entryOk && entry?.webUrl) return { url: entry.webUrl, type: 'library' };
  }

  // 2. DOI
  const doiMatch = /\b10\.\d{4,9}\/[^\s"<>]+/.exec(text);
  if (doiMatch) {
    const doi = doiMatch[0].replace(/[).,;:\]]+$/, '');
    if (isResolvableDoi(doi)) return { url: `https://doi.org/${doi}`, type: 'doi' };
  }

  // 3. Bare URL
  const urlMatch = /\bhttps?:\/\/[^\s"<>)]+/i.exec(text);
  if (urlMatch) {
    const url = urlMatch[0].replace(/[.,;:\]]+$/, '');
    // A doi.org URL carrying only the registrant prefix resolves to doi.org's
    // "DOI Not Found — you have requested a DOI prefix only" page (client
    // DO31.3). That happens when the printed entry itself stops at the prefix,
    // or when PDF extraction dropped the suffix. Better no link than a link to
    // an error page: fall through and let the UI render the entry unlinked.
    if (!isBrokenDoiUrl(url)) return { url, type: 'url' };
  }

  return null;
}

/**
 * Does this DOI have a real item suffix, not just a registrant prefix?
 *
 * A DOI is `10.<registrant>/<suffix>`. doi.org rejects a bare `10.<registrant>`
 * (and a trailing-slash-only form) with "you have requested a DOI prefix only".
 * The suffix must also carry at least one alphanumeric character — extraction
 * artifacts leave things like "10.1080/-" behind.
 */
export function isResolvableDoi(doi: string): boolean {
  const m = /^10\.\d{4,9}\/(.+)$/.exec(String(doi || '').trim());
  if (!m) return false;
  return /[a-z0-9]/i.test(m[1]);
}

/** A doi.org URL that would land on the "DOI prefix only" error page. */
export function isBrokenDoiUrl(url: string): boolean {
  const m = /^https?:\/\/(?:dx\.)?doi\.org\/(.*)$/i.exec(String(url || '').trim());
  if (!m) return false;
  return !isResolvableDoi(decodeURIComponent(m[1]));
}

/**
 * Index of every standard currently present in the D1 `standards` table:
 * standard id → { docId, webUrl } (fields null when not yet synced).
 *
 * Serves two purposes:
 *   - Filter Vectorize chunk fallbacks so orphan vectors from previous
 *     ingests don't surface to users.
 *   - Provide the standard-level Vitrium web viewer URL used to build the
 *     "View in Vitrium" link on every result.
 *
 * Runs once per request (small set: ~dozens of rows).
 */
/**
 * Is this vector (or standard id) one of a CURRENT standard?
 *
 * The one rule the regular search applies to every kind of match — chunks,
 * reference entries, application rows and excerpt-backfill targets — so that a
 * deprecated edition can never reach a card or the AI Guide's prompt through
 * one path when another has shut it out. Reads the ingest-time `status` tag
 * first (defense in depth), then the live standards row. A standard the index
 * does not know is admitted here: orphan handling belongs to the callers,
 * which already drop vectors with no catalogue row.
 *
 * Application vectors carry `standard_code` only (`standard_id` is null), which
 * is why both are consulted.
 */
export function isCurrentStandardMatch(
  target: Partial<VectorMetadata> | string | null | undefined,
  standardsIndex: StandardsIndex,
): boolean {
  if (target == null) return true;
  if (typeof target === 'string') {
    const entry = standardsIndex.get(target);
    return !entry || entry.status !== 'Deprecated';
  }
  if (target.status === 'deprecated') return false;
  const id = target.standard_id || target.standard_code;
  if (!id) return true;
  const entry = standardsIndex.get(id);
  return !entry || entry.status !== 'Deprecated';
}

export async function fetchStandardsIndex(db: D1Database): Promise<StandardsIndex> {
  const result = await db.prepare(
    'SELECT id, title, full_designation, status, superseded_by, author, vitrium_doc_id, vitrium_web_url, reference_markers_json FROM standards'
  ).all<StandardRow>();
  return new Map<string, StandardIndexEntry>((result.results || []).map((r): [string, StandardIndexEntry] => {
    const curated = curatedStandardInfo(r.id);
    return [
      r.id,
      {
        docId: r.vitrium_doc_id || null,
        // Every "Open in Library" link on every card is built from this one
        // value, so the Vitrium → lighting.ies.org rewrite happens here, once.
        webUrl: toLibraryUrlOrNull(r.vitrium_web_url),
        status: r.status || 'Active',
        supersededBy: r.superseded_by || null,
        // marker number → first body page citing it (DO31.4); null pre-0009.
        referenceMarkers: parseReferenceMarkers(r.reference_markers_json),
        // Authoring technical committee, credited on every result card and
        // linked to its public page (client DO34). Vitrium's Author metadata
        // carries the committee name; resolveCommittee() refuses to invent a
        // link for anything that is not a committee.
        committee: resolveCommittee(r.author),
        // Full-title citations (client requirement DO1): designation +
        // descriptive title on EVERY result. D1 title first (synced metadata),
        // then the curated schema title — PDF metadata is often missing or
        // equals the bare id, which previously left citations title-less.
        title: (r.title && r.title !== r.id) ? r.title : (curated?.title || null),
        fullDesignation: r.full_designation || curated?.fullDesignation || null,
      },
    ];
  }));
}

/** standards.reference_markers_json → { markerNumber: pageNumber }. */
function parseReferenceMarkers(raw: string | null | undefined): Record<string, number> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Curated designation/title lookup from src/config/standards-schema.json —
 * the fallback that guarantees full-title citations even when a standard was
 * ingested before metadata sync populated D1. Errata suffixes match their
 * base edition ("RP-2-20+E1" → "RP-2-20") when no exact entry exists.
 */
type CuratedInfo = { title: string | null; fullDesignation: string | null };
const CURATED_STANDARDS = new Map<string, CuratedInfo>(
  (standardsSchema.standards || []).map((s: { id: string; title?: string; full_designation?: string }) => [
    s.id.toUpperCase(),
    { title: s.title || null, fullDesignation: s.full_designation || null },
  ])
);

export function curatedStandardInfo(id: string | null | undefined): CuratedInfo | null {
  if (!id) return null;
  const key = String(id).toUpperCase();
  const exact = CURATED_STANDARDS.get(key);
  if (exact) return exact;
  const base = key.replace(/\+E\d+$/, '');
  return base !== key ? (CURATED_STANDARDS.get(base) || null) : null;
}

// ─── Deprecated Standards (version comparison only) ───────────────────────────

const DEPRECATED_TOP_K = 100;       // ids+scores pool from the deprecated index (max without metadata)
// Raised 3→6 (client DO25), then 6→12 (client DO28: "indexing may be too shallow
// for the level of detail needed"): a long standard like RP-8 needs prior-edition
// passages from several chapters before the comparison can say anything concrete.
const MAX_DEPRECATED_RESULTS = 16;  // flagged excerpts appended to the response
// Distinct anchors used to sample the prior edition. Each is a top current
// excerpt from a different page, so the probes spread across the document
// instead of all landing in one chapter (client DO28).
const DEPRECATED_TOPIC_HINTS = 8;
// Chapter diversity: no more than this many prior-edition excerpts from the same
// section. Without it, one dense chapter fills the whole comparison window.
const MAX_DEPRECATED_PER_SECTION = 3;

/**
 * Topical anchors for the deprecated-index probes: the best current-edition
 * excerpts, one per page, so each anchor pulls a different part of the prior
 * edition. Embedding "what's new in X?" directly retrieves table-of-contents
 * lines, not provisions — the anchor supplies the subject matter.
 */
function collectTopicHints(results: SearchResult[], max = DEPRECATED_TOPIC_HINTS): string[] {
  const hints: string[] = [];
  const seenPages = new Set<number>();
  for (const r of results) {
    if (r.isDeprecated) continue;
    for (const e of (r.excerpts && r.excerpts.length > 0 ? r.excerpts : (r.excerpt ? [r.excerpt] : []))) {
      const text = (e?.text || '').trim();
      if (text.length < 60) continue;
      const page = e?.pageNumber ?? -1;
      if (page >= 0 && seenPages.has(page)) continue;
      if (page >= 0) seenPages.add(page);
      hints.push(text);
      if (hints.length >= max) return hints;
    }
  }
  return hints;
}

/**
 * Fetch excerpts from DEPRECATED standards for a version-comparison query.
 *
 * Only called when isVersionComparisonQuery() matched. Requires the query to
 * name the standard being compared ("what's new in RP-6?") — an unscoped
 * comparison has no deprecated edition to pull, so it returns [].
 *
 * Deprecated vectors live in their own index (env.VECTORIZE_DEPRECATED);
 * regular searches and any future external API never query it. Results are
 * flagged isDeprecated with a supersededBy pointer so both the UI and the
 * AI summary can frame them strictly as comparison context, never guidance.
 *
 * Fail-open: any error returns [] and the comparison proceeds with current
 * content only.
 */
async function searchDeprecatedForComparison(rawQuery: string, filters: SearchFilters, env: Env, topicHints: string[] = [], dbg: DepDbg | null = null): Promise<SearchResult[]> {
  const D = dbg || {};
  if (!env.VECTORIZE_DEPRECATED) { D.step = 'no-binding'; return []; }

  // Scope: the standard FAMILY being compared. standard_prefix is already a
  // family ("RP-6"); an exact filters.standard ("RP-6-24") is reduced to its
  // family so prior editions (RP-6-15, RP-6-20) match too.
  let scope = (filters.standard_prefix || '').toUpperCase();
  if (!scope && filters.standard) {
    const std = String(filters.standard).toUpperCase();
    const fam = /^(.+)-\d{2}(?:\+E\d+)?$/.exec(std);
    scope = fam ? fam[1] : std;
  }
  if (!scope) { D.step = 'no-scope'; return []; }
  D.scope = scope;

  const scopePrefix = scope.endsWith('-') ? scope : `${scope}-`;

  try {
    // "What's new in X?" is meta-phrasing: embedded as-is it matches TOC
    // lines ("9.12 New Light Sources . . . .") instead of substantive
    // content. Anchor the deprecated-index queries on the family's TOPIC —
    // the current edition's best excerpts — so the excerpts pulled for
    // comparison are real provisions about the same subject.
    //
    // One anchor per current excerpt (client DO28): a single anchor sampled a
    // single chapter, which is why the RP-8 comparison could only report that
    // the retrieved passages showed nothing substantive.
    const embedTexts = topicHints
      .filter(h => h.trim().length >= 60)
      .map(h => `${scope} ${h.slice(0, 400)}`);
    if (embedTexts.length === 0) embedTexts.push(prepareQueryForEmbedding(rawQuery));
    D.anchors = embedTexts.length;

    const queryVectors: number[][] = [];
    for (const embedText of embedTexts) {
      let vec = await getCachedEmbedding(env.SESSIONS, EMBED_MODEL, embedText);
      if (!vec) {
        const embResult = await env.AI.run(EMBED_MODEL, { text: [embedText] }) as unknown as { data: number[][] };
        vec = embResult.data[0];
        await putCachedEmbedding(env.SESSIONS, EMBED_MODEL, embedText, vec);
      }
      queryVectors.push(vec);
    }

    // The deprecated index has no metadata index (filters only apply to
    // vectors inserted after one exists), so scoping happens client-side.
    // With returnMetadata:'all' Vectorize caps topK at 20 — too small a pool
    // for one family among ~150 deprecated standards. Instead: fetch 100
    // ids+scores per anchor, scope by vector-id prefix
    // (`<standardId>-chunk-<i>`), then pull metadata for the scoped hits.
    const bestScoreById = new Map<string, number>();
    for (const queryVector of queryVectors) {
      const res = await env.VECTORIZE_DEPRECATED.query(queryVector, {
        topK: DEPRECATED_TOP_K,
        returnMetadata: 'none',
      });
      // Keep only chunks of the compared standard family (RP-6 → RP-6-15,
      // RP-6-20, ...). `RP-6-` never matches RP-60-* since ids are `RP-60-...`.
      for (const m of (res.matches || [])) {
        if (!String(m.id).toUpperCase().startsWith(scopePrefix)) continue;
        const prev = bestScoreById.get(m.id);
        if (prev == null || prev < m.score) bestScoreById.set(m.id, m.score);
      }
    }

    const scoped = [...bestScoreById.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_DEPRECATED_RESULTS * 3);

    let candidates: VMatch[] = [];
    for (let i = 0; i < scoped.length; i += PROBE_BATCH) {
      const batch = scoped.slice(i, i + PROBE_BATCH);
      const fetched = await env.VECTORIZE_DEPRECATED.getByIds(batch.map(([id]) => id));
      candidates.push(...(fetched || []).map(v => ({
        id: v.id, score: bestScoreById.get(v.id) || 0, metadata: v.metadata as Partial<VectorMetadata>,
      })));
    }

    // Prose only, and only PROVISIONS: an errata notice or a reference list from
    // the prior edition gives the comparison nothing to compare.
    const proseOnly = (list: VMatch[]): VMatch[] => list.filter((m: VMatch) => {
      const meta = m.metadata || {};
      const text = String(meta.excerpt_text || '');
      return meta.chunk_type !== 'table' && text.trim().length >= 60
        && !isTableLike(text) && !looksLikeFrontMatter(text);
    });

    let matches = proseOnly(candidates);
    D.scopedCount = scoped.length;
    D.globalProse = matches.length;

    // Fallback: the global top-100 pool often misses small families entirely
    // (or surfaces only their TOC chunks). Vector ids are deterministic
    // (`<standardId>-chunk-<n>`), so probe the family's chunks directly via
    // getByIds and rank them against the query vector in-process. Also runs
    // when the ANN pool was THIN (not only empty): a handful of hits from one
    // chapter is exactly the shallow coverage the client flagged (DO28).
    if (matches.length < MAX_DEPRECATED_RESULTS) {
      const probed = await probeDeprecatedFamily(env, scopePrefix, queryVectors, D);
      const seenIds = new Set(matches.map(m => m.id));
      matches.push(...proseOnly(probed).filter(m => !seenIds.has(m.id)));
      D.probedRaw = probed.length;
      D.probedProse = matches.length;
    }
    if (matches.length === 0) { D.step = 'all-filtered-out'; return []; }

    const standardsIndex = await fetchStandardsIndex(env.DB);
    const linkCtx = { standardsIndex };

    return spreadAcrossSections(
      buildChunkResults(matches, linkCtx)
        .sort((a, b) => (b.relevanceScore || 0) - (a.relevanceScore || 0)),
      MAX_DEPRECATED_RESULTS,
    )
      .map(r => {
        const info = standardsIndex.get(r.application.standard ?? '');
        const supersededBy = info?.supersededBy || null;
        const name = r.application.standardFull || r.application.standard;
        return {
          ...r,
          isDeprecated: true,
          supersededBy,
          deprecationNotice: supersededBy
            ? `${name} is deprecated and has been replaced by ${supersededBy}.`
            : `${name} is deprecated.`,
          citation: `${r.citation} (deprecated)`,
          citationName: `${r.citationName || r.citation} (deprecated)`,
        };
      });
  } catch (err) {
    D.step = 'error';
    D.error = errMsg(err);
    console.error('deprecated comparison search failed (non-fatal):', errMsg(err));
    return [];
  }
}

// Chunk-probe parameters for the deprecated-family fallback. 600 chunks
// (~210k words) covers even RP-8-class documents end to end — the client's DO28
// point was precisely that "all standards contain critical details throughout
// each chapter", so a probe that stops a third of the way in cannot support a
// comparison. getByIds rejects batches over 20 ids.
const PROBE_BATCH = 20;
const PROBE_MAX_CHUNKS = 600;

/**
 * Keep a ranked list from collapsing into one chapter.
 *
 * Walks the list in relevance order and admits an item only while its section
 * (falling back to its page band) is under quota; a second pass fills any
 * remaining slots from what was skipped. The result is still relevance-ordered,
 * but spans the document — which is what a "what changed" analysis needs to say
 * anything per chapter (client DO27/DO28).
 */
export function spreadAcrossSections(results: SearchResult[], limit: number, perSection = MAX_DEPRECATED_PER_SECTION): SearchResult[] {
  if (results.length <= limit) return results;

  const keyOf = (r: SearchResult) => {
    const section = r.excerpt?.section;
    if (section) return `s:${section}`;
    const page = r.excerpt?.pageNumber;
    // 10-page bands stand in for chapters when a chunk carries no section.
    return page != null ? `p:${Math.floor(page / 10)}` : 'unknown';
  };

  const counts = new Map<string, number>();
  const kept: SearchResult[] = [];
  const skipped: SearchResult[] = [];
  for (const r of results) {
    const key = keyOf(r);
    const n = counts.get(key) || 0;
    if (kept.length < limit && n < perSection) {
      counts.set(key, n + 1);
      kept.push(r);
    } else {
      skipped.push(r);
    }
  }
  for (const r of skipped) {
    if (kept.length >= limit) break;
    kept.push(r);
  }
  return kept.slice(0, limit);
}

/**
 * Directly fetch a deprecated family's chunk vectors by deterministic id
 * (`<standardId>-chunk-<n>`) and rank them against the query vectors with
 * in-process cosine similarity (best score across anchors). Used when the
 * family is absent from — or thinly represented in — the global ANN pool;
 * guarantees recall for any indexed family at the cost of a few getByIds
 * round-trips.
 */
async function probeDeprecatedFamily(env: Env, scopePrefix: string, queryVectors: number[][], D: DepDbg = {}): Promise<VMatch[]> {
  const rows = await env.DB.prepare(
    "SELECT id FROM standards WHERE status = 'Deprecated' AND id LIKE ?"
  ).bind(`${scopePrefix}%`).all<{ id: string }>();
  const members = (rows.results || []).map(r => r.id);
  D.probeMembers = members;
  if (members.length === 0 || queryVectors.length === 0) return [];

  // Only the edition(s) the comparison actually targets are worth probing —
  // newest deprecated first (client DO27). Probing five prior editions of a long
  // family would blow the subrequest budget before reaching the relevant one.
  members.sort((a, b) => editionYear(b) - editionYear(a) || b.localeCompare(a));
  const targets = members.slice(0, 2);
  D.probeTargets = targets;

  const qNorms = queryVectors.map(vec => {
    let n = 0;
    for (const x of vec) n += x * x;
    return Math.sqrt(n) || 1;
  });

  const scored: VMatch[] = [];
  for (const member of targets) {
    for (let start = 0; start < PROBE_MAX_CHUNKS; start += PROBE_BATCH) {
      const ids = Array.from({ length: PROBE_BATCH }, (_, j) => `${member}-chunk-${start + j}`);
      const got = await env.VECTORIZE_DEPRECATED.getByIds(ids);
      if (!got || got.length === 0) break; // past the end of the document
      for (const v of got) {
        // Rank prose chunks only: TOC dot-leader lines and table dumps score
        // deceptively high on similarity and would crowd out real provisions.
        const meta = v.metadata || {};
        const text = String(meta.excerpt_text || '');
        if (meta.chunk_type === 'table' || text.trim().length < 60 || isTableLike(text)) continue;
        if (looksLikeFrontMatter(text)) continue; // packaging, not a provision

        const vals = v.values || [];
        let norm = 0;
        for (let k = 0; k < vals.length; k++) norm += vals[k] * vals[k];
        const vNorm = Math.sqrt(norm) || 1;

        // Best similarity across anchors: a chunk that answers ANY chapter's
        // anchor earns its slot.
        let best = -1;
        for (let q = 0; q < queryVectors.length; q++) {
          const queryVector = queryVectors[q];
          let dot = 0;
          for (let k = 0; k < vals.length; k++) dot += vals[k] * queryVector[k];
          const sim = dot / (qNorms[q] * vNorm);
          if (sim > best) best = sim;
        }
        scored.push({ id: v.id, score: best, metadata: v.metadata });
      }
      if (got.length < PROBE_BATCH) break;
    }
  }

  return scored.sort((a, b) => b.score - a.score).slice(0, MAX_DEPRECATED_RESULTS * 3);
}

// Reference-probe parameters (References-mode fallback, DO12). References
// sections sit at the BACK of a standard, so probing a tail window of
// (2×refCount + 40) chunks reliably covers them even when annexes follow.
const REF_PROBE_MAX_STANDARDS = 8;   // standards probed per search
const REF_PROBE_BATCH = 20;          // getByIds max batch size
const REF_PROBE_MAX_BATCHES = 30;    // global getByIds budget per search
const REF_PROBE_KEEP = 30;           // top-ranked reference chunks returned

/**
 * Fetch reference chunks directly by deterministic id (`<standardId>-chunk-<n>`)
 * from the tail of each standard that D1 coverage stats say carries reference
 * entries, then rank them against the query vector with in-process cosine
 * similarity. Used only when both the chunk_type-filtered query and the shared
 * pool produced zero reference chunks — guarantees References-mode recall
 * regardless of Vectorize metadata-index state.
 */
async function probeReferenceChunks(env: Env, queryVector: number[], filters: SearchFilters): Promise<VMatch[]> {
  let sql = `
    SELECT id, chunk_count, coverage_json FROM standards
    WHERE status = 'Active' AND chunk_count IS NOT NULL AND coverage_json IS NOT NULL
  `;
  const bindings: string[] = [];
  if (filters.standard) { sql += ' AND id = ?'; bindings.push(filters.standard); }
  if (filters.standard_prefix) { sql += ' AND id LIKE ?'; bindings.push(`${filters.standard_prefix}-%`); }

  const rows = await env.DB.prepare(sql).bind(...bindings)
    .all<{ id: string; chunk_count: number; coverage_json: string }>();

  const targets: Array<{ id: string; chunkCount: number; refCount: number }> = [];
  for (const r of rows.results || []) {
    try {
      const cov = JSON.parse(r.coverage_json);
      const refCount = Number(cov?.byType?.reference) || 0;
      if (refCount > 0) targets.push({ id: r.id, chunkCount: r.chunk_count, refCount });
    } catch { /* malformed coverage row — skip */ }
  }
  if (targets.length === 0) return [];
  // Reference-richest standards first — most likely to hold the entry sought.
  targets.sort((a, b) => b.refCount - a.refCount);

  let qNorm = 0;
  for (const x of queryVector) qNorm += x * x;
  qNorm = Math.sqrt(qNorm) || 1;

  const scored: VMatch[] = [];
  let batchBudget = REF_PROBE_MAX_BATCHES;
  for (const t of targets.slice(0, REF_PROBE_MAX_STANDARDS)) {
    if (batchBudget <= 0) break;
    const window = Math.min(t.chunkCount, t.refCount * 2 + 40);
    const start = Math.max(0, t.chunkCount - window);
    // Walk the tail window newest-first so the References block (nearest the
    // end) is covered before the budget runs out.
    for (let hi = t.chunkCount; hi > start && batchBudget > 0; hi -= REF_PROBE_BATCH) {
      const lo = Math.max(start, hi - REF_PROBE_BATCH);
      const ids = Array.from({ length: hi - lo }, (_, j) => `${t.id}-chunk-${lo + j}`);
      batchBudget--;
      const got = await env.VECTORIZE.getByIds(ids);
      for (const v of got || []) {
        const meta = (v.metadata || {}) as Partial<VectorMetadata>;
        if (meta.chunk_type !== 'reference') continue;
        const vals = (v.values || []) as number[];
        let dot = 0, norm = 0;
        for (let k = 0; k < vals.length; k++) {
          dot += vals[k] * queryVector[k];
          norm += vals[k] * vals[k];
        }
        scored.push({ id: v.id, score: dot / (qNorm * (Math.sqrt(norm) || 1)), metadata: meta });
      }
    }
  }

  return scored.sort((a, b) => b.score - a.score).slice(0, REF_PROBE_KEEP);
}

// ─── Multi-Search ─────────────────────────────────────────────────────────────

/**
 * How many searches one comma list may start. Each is a full retrieval (an
 * embedding, several Vectorize queries, D1), and a 500-character query holds
 * well over a hundred two-letter terms: uncapped, one metered search returned
 * 800 illuminance rows. Eight spaces is a long list for a person.
 */
export const MAX_SUB_QUERIES = 8;

/** The first MAX_SUB_QUERIES different parts; "Office, office" is one. */
export function limitSubQueries(parts: string[], max = MAX_SUB_QUERIES): string[] {
  const seen = new Set<string>();
  return parts.filter(p => !seen.has(p.toLowerCase()) && !!seen.add(p.toLowerCase())).slice(0, max);
}

/**
 * One list of at most `limit` out of the sub-queries' lists. When they do not
 * all fit, each part keeps its best results in turn, so a small limit does not
 * answer only the first space named. The order stays part by part, as printed.
 */
export function mergeSubQueryResults<T extends { application: { code: string } }>(lists: T[][], limit: number): T[] {
  const seen = new Set<string>();
  const unique = lists.map(list => list.filter(r => !seen.has(r.application.code) && !!seen.add(r.application.code)));
  const kept = new Set<T>();
  const deepest = Math.max(0, ...unique.map(list => list.length));
  for (let rank = 0; rank < deepest && kept.size < limit; rank++) {
    for (const list of unique) {
      if (rank < list.length && kept.size < limit) kept.add(list[rank]!);
    }
  }
  return unique.flat().filter(r => kept.has(r));
}

async function runMultiSearch(subQueries: string[], filters: SearchFilters, limit: number, env: Env, contentTypes: Set<ContentType>): Promise<SearchOutput> {
  // Run all sub-queries in parallel; limit per sub-query = max 5 to keep total reasonable
  const perQueryLimit = Math.min(5, limit);
  const searches = await Promise.all(
    subQueries.map(q => runSingleSearch(q, filters, perQueryLimit, env, contentTypes))
  );

  const merged = mergeSubQueryResults(searches.map(s => s.results), limit);
  const expandedQuery = searches.map(s => s.expandedQuery).join(' | ');
  return { results: clusterSiblings(merged), expandedQuery };
}

/**
 * Re-cluster the final list so rows of the same application block sit
 * together in publication (Row_Ref) order.
 *
 * Vector scores interleave sibling rows arbitrarily (Class IV before
 * Recreational before Class I). Groups keep the list position of their
 * best-scoring member — the list arrives score-sorted, and Map preserves
 * first-insertion order — so relevance ordering BETWEEN groups is unchanged;
 * only members WITHIN a group are reordered to match the printed table.
 * Chunk-only results (no rowRef) never cluster.
 */
function clusterSiblings(results: SearchResult[]): SearchResult[] {
  const groups = new Map();
  for (const r of results) {
    const a = r.application || {};
    const key = a.rowRef != null
      ? `${a.standard}|${a.tableRef || ''}|${a.subCategory || ''}|${a.category || ''}`
      : `solo|${a.code}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  const out = [];
  for (const members of groups.values()) {
    if (members.length > 1) members.sort(comparePublicationOrder);
    out.push(...members);
  }
  return out;
}

function comparePublicationOrder(a: SearchResult, b: SearchResult): number {
  const A = a.application, B = b.application;
  const rowDiff = rowRefNumber(A.rowRef) - rowRefNumber(B.rowRef);
  if (rowDiff !== 0) return rowDiff;
  for (const key of ['sub1', 'sub2', 'sub3', 'sub4']) {
    const cmp = compareHierarchyField(A[key as keyof typeof A] as string | null, B[key as keyof typeof B] as string | null);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

// ─── D1 Helpers ───────────────────────────────────────────────────────────────

export async function fetchApplications(db: D1Database, codes: string[], filters: SearchFilters = {}): Promise<Record<string, ApplicationRow>> {
  if (codes.length === 0) return {};

  const placeholders = codes.map(() => '?').join(',');
  let sql = `SELECT * FROM applications WHERE code IN (${placeholders}) AND Active = 1`;
  const bindings = [...codes];

  // Apply filters at D1 level as well (Vectorize filter is best-effort)
  if (filters.indoor_outdoor && filters.indoor_outdoor !== 'Both') {
    sql += ' AND (Indoor_Outdoor = ? OR Indoor_Outdoor = ?)';
    bindings.push(filters.indoor_outdoor, 'Both');
  }
  if (filters.standard) {
    sql += ' AND Standard = ?';
    bindings.push(filters.standard);
  }
  if (filters.standard_prefix) {
    sql += ' AND Standard LIKE ?';
    bindings.push(`${filters.standard_prefix}-%`);
  }
  if (filters.tm24_eligible) {
    sql += ' AND TM24_Eligible = 1';
  }
  if (filters.lighting_zone) {
    sql += ' AND Lighting_Zone = ?';
    bindings.push(filters.lighting_zone);
  }

  const result = await db.prepare(sql).bind(...bindings).all<ApplicationRow>();
  return Object.fromEntries((result.results || []).map(a => [a.code, a]));
}

async function getRelatedApplications(env: Env, application: FormattedApplication, excludeCodes: string[]): Promise<RelatedApplication[]> {
  if (!application) return [];

  const TARGET = 4;
  const collected = new Map<string, Record<string, any>>(); // code → row, preserves insertion order
  const exclude = new Set(excludeCodes);

  /**
   * Sibling layers, narrowest to widest. Each layer adds rows that share
   * progressively less hierarchy with the seed application:
   *
   *   1. Same App_s1 (true siblings — e.g. other Playground rows)
   *   2. Same App   (cousins — e.g. Stairs and Ramps under the same category)
   *   3. Same Standard, same Sub_Category banner (distant relatives)
   *
   * We stop as soon as we have TARGET rows.
   */
  const layers = [
    { App: application.category, App_s1: application.sub1 },
    { App: application.category },
    { Sub_Category: application.subCategory },
  ];

  for (const filters of layers) {
    if (collected.size >= TARGET) break;

    const conditions = ['Active = 1', 'Standard = ?'];
    const bindings: any[] = [application.standard];
    for (const [col, val] of Object.entries(filters)) {
      if (val == null) { conditions.length = 0; break; } // skip layer if filter value is null
      conditions.push(`${col} = ?`);
      bindings.push(val);
    }
    if (conditions.length === 0) continue;

    const remaining = TARGET - collected.size;
    const sql = `
      SELECT code, App, App_s1, App_s2, App_s3, Standard, Standard_Full,
             Hor_Lux, Ver_Lux, Row_Ref
      FROM applications
      WHERE ${conditions.join(' AND ')}
      LIMIT ?
    `;
    bindings.push(remaining + collected.size + exclude.size);

    const result = await env.DB.prepare(sql).bind(...bindings).all<Record<string, any>>();

    for (const row of result.results || []) {
      if (exclude.has(row.code) || collected.has(row.code)) continue;
      collected.set(row.code, row);
      if (collected.size >= TARGET) break;
    }
  }

  // Order siblings the same way the main result list does (hierarchy + row#)
  const ordered = [...collected.values()].sort((a, b) => {
    for (const key of ['App_s1', 'App_s2', 'App_s3']) {
      const cmp = compareHierarchyField(a[key], b[key]);
      if (cmp !== 0) return cmp;
    }
    return rowRefNumber(a.Row_Ref) - rowRefNumber(b.Row_Ref);
  });

  return ordered.map(a => ({
    code: a.code,
    fullName: [a.App, a.App_s1, a.App_s2, a.App_s3].filter(Boolean).join(' → '),
    standard: a.Standard,
    standardFull: a.Standard_Full,
    horLux: a.Hor_Lux,
    verLux: a.Ver_Lux,
  }));
}

// ─── Text Fallback ────────────────────────────────────────────────────────────

async function textFallback(db: D1Database, query: string, filters: SearchFilters, limit: number, excerptIndex: ExcerptIndex, linkCtx: LinkCtx): Promise<SearchResult[]> {
  const terms = query.toLowerCase().split(/\s+/).filter(t => t.length >= 3).slice(0, 4);
  if (terms.length === 0) return [];

  // Build LIKE clauses across all hierarchy columns. Use AND between terms
  // (each term must match SOME column) so a query like "playground lighting"
  // does not also surface every row containing the word "lighting" alone.
  const cols = ['App', 'App_s1', 'App_s2', 'App_s3', 'App_Notes'];
  const likeClause = terms.map(() =>
    `(${cols.map(c => `LOWER(${c}) LIKE ?`).join(' OR ')})`
  ).join(' AND ');
  const likeBindings = terms.flatMap(t => cols.map(() => `%${t}%`));

  // A demoted edition's rows are removed at demotion time, but the fallback
  // must not serve them if they are still there (RP-4-20+E1, 2026-10-06).
  let sql = `SELECT * FROM applications WHERE Active = 1 AND (${likeClause})` +
    " AND Standard NOT IN (SELECT id FROM standards WHERE status = 'Deprecated')";
  const bindings: (string | number)[] = [...likeBindings];

  if (filters.indoor_outdoor && filters.indoor_outdoor !== 'Both') {
    sql += ' AND (Indoor_Outdoor = ? OR Indoor_Outdoor = ?)';
    bindings.push(filters.indoor_outdoor, 'Both');
  }
  if (filters.standard) {
    sql += ' AND Standard = ?';
    bindings.push(filters.standard);
  }
  if (filters.standard_prefix) {
    sql += ' AND Standard LIKE ?';
    bindings.push(`${filters.standard_prefix}-%`);
  }
  if (filters.tm24_eligible) {
    sql += ' AND TM24_Eligible = 1';
  }
  if (filters.lighting_zone) {
    sql += ' AND Lighting_Zone = ?';
    bindings.push(filters.lighting_zone);
  }

  sql += ' LIMIT ?';
  bindings.push(limit * 2);

  const result = await db.prepare(sql).bind(...bindings).all<ApplicationRow>();
  return result.results.map(app =>
    buildResult(app, 0, undefined, excerptIndex, linkCtx)
  );
}

/**
 * Merge lower/upper-limit pairs (src/lib/limit-ranges.ts). A half whose partner
 * did not make the pool is completed from D1: one query per (standard,
 * application, table), batched. Fail-soft — on a D1 error the pairs that are
 * both in the pool still merge and the rest stay as separate rows.
 */
async function mergeLimitRanges(db: D1Database, results: SearchResult[]): Promise<SearchResult[]> {
  const pooled = indexLimitPairs(results.filter(r => r.resultType === 'application').map(r => r.application));
  const triples = new Map<string, { standard: string; category: string; tableRef: string }>();
  for (const r of results) {
    if (r.resultType !== 'application' || !limitInfo(r.application)) continue;
    const pair = pooled.get(limitPairKey(r.application)!);
    if (pair?.lower && pair?.upper) continue;
    const a = r.application;
    if (!a.standard || !a.category || !a.tableRef) continue;
    triples.set(`${a.standard}|${a.category}|${a.tableRef}`, { standard: a.standard, category: a.category, tableRef: a.tableRef });
  }
  if (!triples.size) return mergeLimitPairs(results);
  const known = new Map();
  try {
    const stmts = [...triples.values()].slice(0, 20).map(t =>
      db.prepare('SELECT * FROM applications WHERE Active = 1 AND Standard = ? AND App = ? AND Table_Ref = ?')
        .bind(t.standard, t.category, t.tableRef));
    const batches = await db.batch<ApplicationRow>(stmts);
    indexLimitPairs(batches.flatMap(b => b.results || []).map(formatApplication), known);
  } catch (err) {
    console.error('limit-pair partner fetch failed (non-fatal):', errMsg(err));
  }
  return mergeLimitPairs(results, known);
}

// ─── Result Builder ───────────────────────────────────────────────────────────

export function buildResult(app: ApplicationRow, score: number, chunkMeta: Partial<VectorMetadata> | undefined, excerptIndex: ExcerptIndex, linkCtx: LinkCtx): SearchResult {
  const formatted = formatApplication(app);
  // Pass the application's own page (where its table row lives), not the
  // excerpt's page — the citation should point at the source row, while
  // the excerpt's pageNumber stays in the excerpt object. The standard's
  // descriptive title (from D1) makes the citation carry the FULL name:
  // "ANSI/IES RP-2-20+E1 Recommended Practice: Lighting Retail Spaces, ...".
  const stdInfo = linkCtx.standardsIndex?.get(app.Standard ?? '');
  // Citation split in two (client DO18): the NAME opens the front cover, the
  // page opens the internal reference. One hyperlink spanning both — with
  // "p. 25" pointing at the cover — was the confusing part.
  const citationName = formatCitation(app, null, null, stdInfo?.title || null);
  const citationPage = app.Page_Number ?? null;
  const citation = formatCitation(app, null, citationPage, stdInfo?.title || null);
  const vitriumLink = buildVitriumLink(app, linkCtx);

  // Up to EXCERPTS_PER_RESULT PDF excerpts for this application — preferring
  // chunks near the application's table page over globally top-scored ones
  // (client DO22: the "From the Standard" drop-down shows several relevant
  // passages, each with its own "Open in Library" link).
  const excerpts = pickExcerptsForApp(excerptIndex, app)
    .map(c => toExcerpt(c, app.Standard, linkCtx));

  return {
    resultType: 'application',
    application: formatted,
    // Authoring technical committee credit (client DO34).
    committee: stdInfo?.committee || null,
    // Front-of-document link (DO1R2): the citation title opens the standard
    // itself — deliberately WITHOUT the #page fragment vitriumLink carries.
    standardLink: stdInfo?.webUrl || null,
    relevanceScore: Math.round(score * 1000) / 1000,
    // `excerpt` stays the single best passage (back-compat); `excerpts` carries
    // the full drop-down list.
    excerpt: excerpts[0] || null,
    excerpts,
    citation,
    citationName,
    citationPage,
    vitriumLink,
    relatedApplications: [], // filled in for top result only
  };
}

/**
 * Take any formula out of a passage before it leaves the Worker (client DO072).
 *
 * Applied on the way OUT, at the one place every excerpt is built, so the SAME
 * text reaches the result card, the AI Guide's prompt and a saved collection.
 * The alternative — redacting in the browser — would need a second copy of the
 * detector in the inline script, and would leave the mangled equation in the
 * payload for anything else that reads it.
 *
 * `formulaOmitted` is what the card and the prompt key off: the card prints
 * "open it in the Library", and the prompt tells the model a formula is there
 * without showing it one to copy (DO072a).
 */
export function guardFormula(excerpt: Excerpt): Excerpt {
  const { text, redacted, mostlyFormula } = redactFormulas(excerpt.text || '');
  if (redacted === 0) return excerpt;
  excerpt.text = mostlyFormula ? '' : text;
  excerpt.formulaOmitted = true;
  return excerpt;
}

/** Vector-chunk metadata → wire Excerpt, with a page-targeted Library link. */
function toExcerpt(c: ExcerptChunk, standard: string | null | undefined, linkCtx: LinkCtx): Excerpt {
  return guardFormula({
    text: c.excerpt_text ?? '',
    pageNumber: c.page_number ?? null,
    section: c.section ?? null,
    // Surface the chunk type so the UI can hide raw table dumps in the
    // "From the Standard" panel — that section is only useful when it shows
    // prose context from the body of the standard, not a repeat of the table.
    chunkType: c.chunk_type ?? 'text',
    vitriumLink: buildVitriumLink(
      { Standard: standard ?? null, Page_Number: c.page_number ?? null },
      linkCtx,
    ),
  });
}

/**
 * Build a lookup of standardId → array of chunk matches (sorted by score).
 *
 * Stores ALL chunks per standard rather than only the top-scored one, so
 * each application result can later pick a chunk from a page near its
 * table — this avoids attaching the same generic excerpt to every row of
 * the same standard.
 */
function buildExcerptIndex(chunkMatches: VMatch[]): ExcerptIndex {
  const index: ExcerptIndex = {};
  for (const match of chunkMatches) {
    const stdId = match.metadata?.standard_id;
    if (!stdId) continue;
    if (!index[stdId]) index[stdId] = [];
    index[stdId].push({ ...match.metadata, score: match.score });
  }
  // Sort each bucket by score desc so the fallback path picks the best chunk.
  for (const stdId in index) {
    index[stdId].sort((a, b) => b.score - a.score);
  }
  return index;
}

// Raised 5→10 / 10→15 (client feedback DO4: "From the Standard" excerpts
// should appear on more results — increase the frequency).
const EXCERPT_BACKFILL_MAX = 10;   // standards backfilled per search
// Vectorize caps topK at 20 when returnMetadata:'all' — take the maximum, since
// the standard_code filter also returns that standard's application vectors and
// only the prose ones are usable as excerpts.
const EXCERPT_BACKFILL_TOP_K = 20; // chunks fetched per backfilled standard
// Backfill now fires for standards that are merely THIN on prose, not only
// those with none: the "From the Standard" drop-down holds up to 10 passages
// (client DO22/DO4 — "continue to increase frequency ... increase contextual
// search depth").
const EXCERPT_BACKFILL_MIN_PROSE = 6;

/**
 * Ensure the standards behind the top application results have at least one
 * prose chunk in the excerpt index, so their cards can show a "From the
 * Standard" excerpt whenever the PDF actually contains relevant prose.
 *
 * One extra Vectorize query per missing standard (bounded by
 * EXCERPT_BACKFILL_MAX), filtered by standard_code so it only returns that
 * standard's vectors. Fail-open per standard: on error the result simply
 * renders without an excerpt, as before.
 */
async function backfillExcerpts(env: Env, queryVector: number[], apps: ApplicationRow[], excerptIndex: ExcerptIndex, standardsIndex?: StandardsIndex): Promise<void> {
  const targets: string[] = [];
  const seen = new Set<string>();
  for (const app of apps) {
    const std = app.Standard;
    if (!std || seen.has(std)) continue;
    seen.add(std);
    // Never pin a query to a deprecated edition: its prose would enter the
    // excerpt index unfiltered and surface as cards (RP-4-20+E1, 2026-10-06).
    if (standardsIndex && !isCurrentStandardMatch(std, standardsIndex)) continue;
    const bucket = excerptIndex[std] || [];
    const proseCount = bucket.filter(c =>
      c.chunk_type !== 'table' && c.chunk_type !== 'reference' && !isTableLike(c.excerpt_text)
    ).length;
    if (proseCount < EXCERPT_BACKFILL_MIN_PROSE) targets.push(std);
    if (targets.length >= EXCERPT_BACKFILL_MAX) break;
  }
  if (targets.length === 0) return;

  await Promise.all(targets.map(async (std) => {
    try {
      const res = await env.VECTORIZE.query(queryVector, {
        topK: EXCERPT_BACKFILL_TOP_K,
        returnMetadata: 'all',
        filter: { standard_code: std },
      });
      for (const m of (res.matches || []) as unknown as VMatch[]) {
        const meta = m.metadata || {};
        // The filter also matches this standard's application vectors — skip.
        // Reference entries make poor "From the Standard" excerpts too.
        if (meta.chunk_type === 'application' || meta.chunk_type === 'reference') continue;
        if (!meta.standard_id || !meta.excerpt_text) continue;
        if (!excerptIndex[meta.standard_id]) excerptIndex[meta.standard_id] = [];
        excerptIndex[meta.standard_id].push({ ...meta, score: m.score });
      }
      if (excerptIndex[std]) excerptIndex[std].sort((a, b) => b.score - a.score);
    } catch (err) {
      console.error(`excerpt backfill failed for ${std} (non-fatal):`, errMsg(err));
    }
  }));
}

// ── The ANSI procedural pages (client DO102, 2026-09-04) ─────────────────────
// "The ANSI/IES procedural pages shouldn't appear in any search results.
//  Inclusion in the printing is required by ANSI but it does not have any
//  relevance to our content." Two pages, printed in every ANSI/IES standard:
// the change-proposal FORM ("Form for Proposing Change to an ANSI/IES Standard
// Under Continuous Maintenance", with Submitter/Affiliation/Address blanks) and
// the PROCESS page ("Process for Change to an ANSI/IES Standard Under
// Continuous Maintenance"). Unlike the general front-matter heuristics below,
// this is applied to ORDINARY search results too — these pages are boilerplate
// in every document, so a match against them is never an answer.
const PROCEDURAL_PAGE_PATTERNS: RegExp[] = [
  /\bform\s+for\s+proposing\s+change\s+to\s+an\s+ANSI\s*\/?\s*IES\s+standard\b/i,
  /\bprocess\s+for\s+change\s+to\s+an\s+ANSI\s*\/?\s*IES\s+standard\b/i,
  /\bunder\s+continuous\s+maintenance\b/i,
];
// The form page sometimes extracts as bare field labels with the heading lost
// to layout — the field trio is as distinctive as the heading.
const PROCEDURAL_FORM_FIELDS: RegExp[] = [/\bsubmitter\s*:/i, /\baffiliation\s*:/i, /\btelephone\s*:/i];

export function isProceduralBoilerplate(text: string | null | undefined): boolean {
  if (!text) return false;
  const t = String(text);
  if (PROCEDURAL_PAGE_PATTERNS.some(re => re.test(t))) return true;
  return PROCEDURAL_FORM_FIELDS.filter(re => re.test(t)).length >= 2;
}

// Front matter and back matter: pages that belong to a standard's packaging
// rather than its provisions. Harmless as general search hits, but poison for a
// version comparison — an errata notice or an Annex reference list has no
// substantive content to compare, and the AI Guide can only report that the
// passages show nothing (observed 2026-07-27: the RP-8 comparison leaned
// entirely on the ERRATA page and "CONTINUED REFERENCES FOR ANNEX B").
const FRONT_MATTER_PATTERNS: RegExp[] = [
  /\bERRATA\b/,
  /\bCONTINUED REFERENCES\b/i,
  /\ball rights reserved\b/i,
  /\bISBN\b/,
  /©\s*\d{4}|\bcopyright\s+(?:©\s*)?\d{4}/i,
  /\be-?mail your information\b/i,
  /\bprinted in the united states\b/i,
  /\btable of contents\b/i,
  /\bsenior manager of technical content\b/i,
  // Rosters and prefatory pages (client DO43): the RP-8 comparison was answered
  // from p. 6 of the prior edition, which "only lists the contributors and does
  // not provide information on the standard's content".
  /\backnowledg(?:e)?ments?\b/i,
  /^\s*(?:contributors?|preface|foreword|committee\s+members?)\b/im,
  /\b(?:sub)?committee\s+members?\s*[:\n]/i,
  /\bthe\s+following\s+(?:individuals|members|persons|people)\b/i,
  /\bboard\s+of\s+directors\b/i,
  /\bpast\s+president\b/i,
  // Dot leaders — a table-of-contents line. PDF extraction often spaces them
  // out ("New Light Sources . . . . . 143"), so allow whitespace between dots.
  /(?:\.\s*){5,}/,
];

/**
 * Is this chunk packaging rather than a provision?
 *
 * Two signals: an explicit front/back-matter marker, or bibliography density —
 * a passage carrying several publication years AND several standards-body names
 * is a reference list, not guidance. Both thresholds are deliberately high so a
 * real provision that happens to cite two standards is never dropped.
 *
 * Applied ONLY on version-comparison retrieval, where a front-matter excerpt
 * actively degrades the answer. Ordinary searches keep every chunk.
 */
export function looksLikeFrontMatter(text: string | null | undefined): boolean {
  if (!text) return true;
  const t = String(text);
  if (isProceduralBoilerplate(t)) return true;   // ANSI procedural pages (DO102)
  if (FRONT_MATTER_PATTERNS.some(re => re.test(t))) return true;

  // Roster density: a page of "J. Smith" / "Smith, J." names is a contributor or
  // committee list however it is headed (client DO43). Provisions do not carry
  // five personal names in 200 words.
  const names = (t.match(/\b[A-Z]\.\s?[A-Z][a-z]{2,}\b/g) || []).length
    + (t.match(/\b[A-Z][a-z]{2,},\s+[A-Z]\.(?:\s?[A-Z]\.)?(?![a-z])/g) || []).length;
  if (names >= 5) return true;

  const years = (t.match(/\b(?:19|20)\d{2}\b/g) || []).length;
  const bodies = (t.match(/\b(?:ANSI|IES|CIE|ISO|IEC|IEEE|NFPA|ASTM|NEMA)\b/g) || []).length;
  return years >= 3 && bodies >= 3;
}

/**
 * Heuristic mirror of the UI's looksLikeTableDump(): text that is mostly
 * digits (or barely letters) is a raw table dump, not prose. Used to decide
 * whether a standard still needs an excerpt backfill and to keep chunk-only
 * results with nothing displayable out of the list. No text = not prose.
 */
function isTableLike(text: string | null | undefined): boolean {
  if (!text) return true;
  const t = String(text);
  const digitRatio = (t.match(/\d/g) || []).length / t.length;
  const letterRatio = (t.match(/[a-zA-Z]/g) || []).length / t.length;
  return digitRatio > 0.22 || letterRatio < 0.45;
}

/**
 * Pick up to `max` PDF excerpts for a given application, best first
 * (client DO22: "allow the drop-down to display multiple relevant results").
 *
 *  1. Prose is preferred over tables: a raw table dump reads as truncated
 *     numbers out of context and just repeats the data already on the card.
 *     Tables are used only when the standard yielded no prose at all.
 *  2. Chunks within ±5 pages of the application's own table page come first,
 *     nearest page first — that is the context AROUND the row the user matched.
 *  3. The rest follow by relevance score.
 *  4. Duplicate passages (same page + same opening) are collapsed.
 */
function pickExcerptsForApp(excerptIndex: ExcerptIndex, app: ApplicationRow, max = EXCERPTS_PER_RESULT): ExcerptChunk[] {
  const bucket = app.Standard ? excerptIndex[app.Standard] : undefined;
  if (!bucket || bucket.length === 0) return [];

  const isTable = (c: ExcerptChunk) => c.chunk_type === 'table';
  // Reference entries are bibliography lines — never body context; the ANSI
  // procedural pages are boilerplate in every document (client DO102).
  const usable = bucket.filter(c =>
    c.excerpt_text && c.chunk_type !== 'reference' && !isProceduralBoilerplate(c.excerpt_text));
  const appPage = app.Page_Number;
  // "From the Standard" holds the standard's PROSE, never the illuminance table
  // itself (client 10/01/26 #3: "exclude Illuminance Tables content from
  // appearing there"). Out: table chunks, table-shaped text, the table's own
  // general notes (the card already prints them under "Application Task/Area
  // Notes"), and anything on the page the row is printed on — that page IS the
  // criteria table. No fallback to table text when no prose survives: an empty
  // disclosure is right, a grid dump is what the client asked to remove.
  const pool = usable.filter(c =>
    !isTable(c) && c.chunk_type !== 'general_notes' && !isTableLike(c.excerpt_text)
    && !(appPage != null && c.page_number === appPage));

  const NEAR_RADIUS = 5;
  const near: Array<{ c: ExcerptChunk; dist: number }> = [];
  const far: ExcerptChunk[] = [];
  for (const c of pool) {
    const dist = (appPage != null && c.page_number != null)
      ? Math.abs(c.page_number - appPage)
      : Infinity;
    if (dist <= NEAR_RADIUS) near.push({ c, dist });
    else far.push(c);
  }
  near.sort((a, b) => a.dist - b.dist || b.c.score - a.c.score);
  far.sort((a, b) => b.score - a.score);

  const out: ExcerptChunk[] = [];
  const seen = new Set<string>();
  for (const c of [...near.map(n => n.c), ...far]) {
    const key = `${c.page_number ?? '?'}|${(c.excerpt_text || '').slice(0, 80)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
    if (out.length >= max) break;
  }
  return out;
}

// ─── Application Formatter ────────────────────────────────────────────────────

function formatApplication(app: ApplicationRow): FormattedApplication {
  return {
    code: app.code,
    // Hierarchy
    category:  app.App,
    sub1:      app.App_s1,
    sub2:      app.App_s2,
    sub3:      app.App_s3,
    fullName:  [app.App, app.App_s1, app.App_s2, app.App_s3, app.App_s4, app.App_s5, app.App_s6].filter(Boolean).join(' → '),
    // Standard
    standard:      app.Standard,
    standardFull:  app.Standard_Full,
    tableRef:      app.Table_Ref,
    rowRef:        app.Row_Ref,
    linkMapping:   app.Link_Mapping,
    // Type
    areaOrTask:    app.Area_or_Task,
    indoorOutdoor: app.Indoor_Outdoor,
    veilingRisk:   app.Veiling_Risk,
    classOfPlay:   app.Class_of_Play,
    subCategory:   app.Sub_Category,
    sub4:          app.App_s4,
    sub5:          app.App_s5,
    sub6:          app.App_s6,
    // Horizontal Illuminance
    horizontal: app.Hor_Lux != null ? {
      category:   app.Hor_Cat,
      lux:        app.Hor_Lux,
      fc:         app.Hor_Fc,
      heightM:    app.Hor_Height_m,
      heightFt:   app.Hor_Height_ft,
      avgMaxMin:  app.Hor_Avg_Max_Min,
      uniformity: app.Hor_Uniformity,
      cv:         app.Hor_CV,
      ratioBasis: app.Hor_Ratio_Basis,
      notes:      app.Hor_Notes,
    } : null,
    // Vertical Illuminance
    vertical: app.Ver_Lux != null ? {
      category:   app.Ver_Cat,
      lux:        app.Ver_Lux,
      fc:         app.Ver_Fc,
      heightM:    app.Ver_Height_m,
      heightFt:   app.Ver_Height_ft,
      avgMaxMin:  app.Ver_Avg_Max_Min,
      uniformity: app.Ver_Uniformity,
      cv:         app.Ver_CV,
      ratioBasis: app.Ver_Ratio_Basis,
      notes:      app.Ver_Notes,
    } : null,
    // Task Illuminance
    task: app.Task_Lux != null ? {
      category:   app.Task_Cat,
      lux:        app.Task_Lux,
      fc:         app.Task_Fc,
      heightM:    app.Task_Height_m,
      heightFt:   app.Task_Height_ft,
      avgMaxMin:  app.Task_Avg_Max_Min,
      uniformity: app.Task_Uniformity,
      notes:      app.Task_Notes,
    } : null,
    // TM-24
    tm24Eligible: !!app.TM24_Eligible,
    tm24Notes:    app.TM24_Notes,
    // Outdoor guidance. Lighting Zone / Curfew come from the row wherever the
    // printed table puts them (column OR hierarchy label — client DO20);
    // Glare / Uplight / Controls / Spectrum are shown ONLY for standards that
    // actually print those columns (client DO21).
    outdoor: buildOutdoorGuidance(app),
    // Notes
    footnotes:    app.Footnotes,
    // WHERE each footnote marker attaches in the printed table (see migration
    // 0006): { levels: { App_s1: [1] }, row: [3] }. The UI uses this to draw
    // inline superscripts on the exact hierarchy label the source table marks
    // — header-level notes never print independently on sub-rows.
    footnoteMarks: parseFootnoteMarks(app.Footnote_Marks),
    generalNotes: app.General_Notes,
    appNotes:     app.App_Notes,
  };
}

/**
 * Environmental & Visual Considerations block for one application row.
 *
 * Two independent decisions (client DO20/DO21):
 *   - Lighting Zone and Curfew are printed by several standards (RP-2, RP-43,
 *     …) as a hierarchy label rather than a column, so they are DERIVED from
 *     the row and shown whenever present — including for rows the extractor
 *     never tagged Outdoor.
 *   - Glare / Uplight / Controls / Spectrum are shown only for standards that
 *     print those dedicated columns (RP-43-25 today). Elsewhere the row parser
 *     infers them from stray tokens in the row text, which produced the wrong
 *     "Controls: curfew" field on RP-2 cards.
 */
function buildOutdoorGuidance(app: ApplicationRow): OutdoorGuidance | null {
  const zone = deriveLightingZone(app);
  const isOutdoor = app.Indoor_Outdoor === 'Outdoor' || app.Indoor_Outdoor === 'Both';
  const envOk = hasEnvConsiderationColumns(app.Standard);

  const guidance: OutdoorGuidance = {
    lightingZone:     zone.label,
    curfewDimming:    zone.curfew,
    maxGlareRating:   envOk ? app.Max_Glare_Rating : null,
    maxUplight:       envOk ? app.Max_Uplight : null,
    spectrumGuidance: envOk ? app.Spectrum_Guidance : null,
    controlsRequired: envOk ? app.Controls_Required : null,
  };

  const hasAny = Object.values(guidance).some(v => v != null && v !== '');
  if (!hasAny) return isOutdoor ? guidance : null;
  return guidance;
}

function parseFootnoteMarks(raw: string | null | undefined): FootnoteMarks | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object') ? parsed : null;
  } catch {
    return null;
  }
}

// ─── Unit Filtering ───────────────────────────────────────────────────────────

/**
 * Strip lux or fc fields based on user preference.
 * Default is 'both' — only strip when explicitly requested.
 */
function applyUnits(results: SearchResult[], units: string): SearchResult[] {
  if (units === 'both' || !units) return results;

  return results.map(r => {
    const app = { ...r.application };
    for (const block of ['horizontal', 'vertical', 'task'] as const) {
      const plane = app[block];
      if (!plane) continue;
      if (units === 'lux') {
        const { fc, fcMax, heightFt, ...rest } = plane; // eslint-disable-line no-unused-vars
        app[block] = rest;
      } else if (units === 'fc') {
        const { lux, luxMax, heightM, ...rest } = plane; // eslint-disable-line no-unused-vars
        app[block] = rest;
      }
    }
    return { ...r, application: app };
  });
}

// ─── Chunk Fallback Builder ───────────────────────────────────────────────────
// When no structured application records exist yet, surface PDF chunks directly.

export function buildChunkResults(chunkMatches: VMatch[], linkCtx: LinkCtx = {}, { perStandard = 1 }: { perStandard?: number } = {}): SearchResult[] {
  // Group by standard_id. Body-excerpt mode keeps the single best chunk per
  // standard; references mode keeps EVERY entry (perStandard: Infinity) —
  // each bibliography entry is its own result.
  const byStandard = new Map<string, VMatch[]>();
  for (const match of chunkMatches) {
    const stdId = match.metadata?.standard_id || match.metadata?.standard_code;
    if (!stdId) continue;
    // The ANSI procedural pages appear in NO search results (client DO102):
    // they are boilerplate printed in every standard, so a match against them
    // is never an answer. Filtered here — the one gate every ordinary body
    // result passes — so the vectors ingested before this rule can never
    // surface again, whether or not the corpus is re-ingested.
    if (isProceduralBoilerplate(match.metadata?.excerpt_text)) continue;
    if (!byStandard.has(stdId)) byStandard.set(stdId, []);
    byStandard.get(stdId)!.push(match);
  }

  const picked: Array<[string, VMatch]> = [];
  for (const [stdId, matches] of byStandard) {
    matches.sort((a, b) => (b.score || 0) - (a.score || 0));
    for (const match of matches.slice(0, perStandard === Infinity ? matches.length : perStandard)) {
      picked.push([stdId, match]);
    }
  }

  return picked.map(([stdId, match]) => {
    // Full-title citation (client requirement — applies to BOTH result
    // render paths): designation + descriptive title + page.
    const stdInfo = linkCtx.standardsIndex?.get(stdId);
    const designation = stdInfo?.fullDesignation || match.metadata?.standard_code || stdId;
    const fullName = composeStandardName(designation, stdInfo?.title || null);
    const pageNum = match.metadata?.page_number || null;

    // Formulae are stripped here too (client DO072) — a Document card's passage
    // comes through this path, not toExcerpt.
    const excerpt: Excerpt = guardFormula({
      text: match.metadata?.excerpt_text || '',
      pageNumber: pageNum,
      section: match.metadata?.section || null,
      chunkType: match.metadata?.chunk_type || 'text',
      vitriumLink: buildVitriumLink({ Standard: stdId, Page_Number: pageNum }, linkCtx),
    });

    return {
      resultType: match.metadata?.chunk_type === 'reference' ? 'reference' : 'excerpt',
      // Chunk results have no application row, so synthesize the minimal
      // fields buildVitriumLink needs: standard id + the chunk's page.
      vitriumLink: buildVitriumLink({
        Standard: stdId,
        Page_Number: pageNum,
      }, linkCtx),
      // Authoring technical committee credit (client DO34).
      committee: stdInfo?.committee || null,
      // Front-of-document link for the citation title (DO1R2) — no fragment.
      standardLink: stdInfo?.webUrl || null,
      application: {
        code: match.id,
        category: stdId,
        sub1: null,
        sub2: null,
        sub3: null,
        fullName: stdId,
        standard: stdId,
        standardFull: designation,
        standardTitle: stdInfo?.title || null,
        tableRef: null,
        rowRef: null,
        areaOrTask: null,
        indoorOutdoor: match.metadata?.indoor_outdoor || null,
        horizontal: null,
        vertical: null,
        task: null,
        tm24Eligible: false,
        tm24Notes: null,
        outdoor: null,
        footnotes: null,
        footnoteMarks: null,
        generalNotes: null,
        appNotes: null,
      },
      relevanceScore: Math.round((match.score || 0) * 1000) / 1000,
      excerpt,
      excerpts: [excerpt],
      citation: `${fullName}${pageNum ? `, p. ${pageNum}` : ''}`,
      // Split for the two-link citation (DO18): name → front cover, page →
      // internal reference.
      citationName: fullName,
      citationPage: pageNum,
      relatedApplications: [],
    };
  });
}

// ─── Whole-document result cards (client DO47) ───────────────────────────────
//
// "A 'search' for the name or designation of a standard should return a direct
//  link to that standard (new result card format) … Return these card formats
//  only if the search term is a close or exact match for a document title or
//  designation. Accept variations on designation (RP-3, RP-03, RP-3-20,
//  RP-03-20, RP-3-20+E1, RP-03-20 E1…). Present this card at top of search
//  results. Include thumbnail, description, and hyperlinked author."
//
// Before this, "RP-3-20" returned nothing at all: the embedding of a bare
// designation matches no prose, and the designation is not an application name.

const DESIGNATION_PREFIXES = new Set(['RP', 'TM', 'HB', 'LM', 'LP', 'LS', 'DG', 'LEM', 'G']);
const MAX_DOCUMENT_CARDS = 3;

/**
 * Read a query that IS a standard designation, in any of the forms the client
 * listed. Returns the canonical id when an edition is named, and always the
 * family; null when the query is not a designation.
 *
 *   "RP-3"          → { id: null,           family: 'RP-3' }
 *   "rp-03-20"      → { id: 'RP-3-20',      family: 'RP-3' }
 *   "RP-03-20 E1"   → { id: 'RP-3-20+E1',   family: 'RP-3' }
 *   "ANSI/IES LS-2-20(R2023)" → { id: 'LS-2-20', family: 'LS-2' }
 */
export function parseDesignationQuery(raw: string): { id: string | null; family: string } | null {
  const q = normalizeTypography(raw)
    .toUpperCase()
    .replace(/^\s*ANSI\s*\/\s*/, '')
    .replace(/^\s*(?:ANSI|IES|BSR)[\s/]+/, '')
    .replace(/\(\s*R\s*\d{2,4}\s*\)/g, ' ')   // reaffirmation marker: LS-2-20(R2023)
    .replace(/\s+/g, ' ')
    .trim();

  const m = /^([A-Z]{1,4})[\s-]*0*(\d+(?:\.\d+)?)(?:[\s-]+0*(\d{2}|\d{4}))?(?:[\s+]*E\s*(\d+))?\.?$/.exec(q);
  if (!m) return null;
  const [, prefix, number, edition, errata] = m;
  if (!DESIGNATION_PREFIXES.has(prefix)) return null;

  const family = `${prefix}-${number}`;
  if (!edition) return { id: null, family };
  const yy = edition.length === 4 ? edition.slice(2) : edition;
  return { id: `${family}-${yy}${errata ? `+E${errata}` : ''}`, family };
}

/**
 * A standard id reduced to the EDITION it is a printing of.
 *
 * Strips the errata suffix ("RP-3-20+E1" → "RP-3-20") and the reaffirmation
 * marker ("LM-63-19R25" → "LM-63-19", "LS-2-20(R2023)" → "LS-2-20").
 *
 * The reaffirmation half is client DO083: "if the designation includes (R###) or
 * (R##), then it is a 'reaffirmation' which means there are NO differences
 * between, for example, TM-31-20 and TM-31-20(R26). In that case, comparison
 * would need to be between TM-31-20(R26) and TM-31-17 instead." Two ids with the
 * same base are the same edition, so comparing them would report changes between
 * a document and itself.
 */
export function baseEdition(id: string | null | undefined): string {
  // Every marker after the year, however many and in whatever order:
  // "LP-4-20+R2026", "LS-4-20+R2023+E1", "TM-39-25+E1+E2". Anchored on the
  // digit before it, so a letter that belongs to the family is never eaten.
  return String(id || '')
    .toUpperCase()
    .replace(/(?<=\d)(?:\s*\+?\s*E\s*\d+|\s*\+?\s*\(?\s*R\s*\d{2,4}\s*\)?)+$/, '')
    .trim();
}

/** How many edition cards a lookup of a non-existent edition lists (11/19/26 #2). */
const MAX_EDITION_CARDS = 8;

/**
 * One row per EDITION, in the order given: a reaffirmed printing, an errata
 * reprint and the printing they replace are the same document (client DO083),
 * so only the first of each is kept — callers put the current one first.
 */
function distinctEditions(editions: FamilyEdition[]): FamilyEdition[] {
  const seen = new Set<string>();
  return editions.filter(e => {
    const base = baseEdition(e.id);
    if (seen.has(base)) return false;
    seen.add(base);
    return true;
  });
}

/** Fold a title for comparison: lowercase, no punctuation, no series preamble. */
export function normalizeTitleForMatch(title: string | null | undefined): string {
  return String(title || '')
    .toLowerCase()
    .replace(/^(?:ansi\/ies\s+)?[a-z]{1,4}-\d+(?:\.\d+)?(?:-\d{2})?(?:\+e\d+)?\s*/i, '')
    .replace(/^(?:recommended practice|design guide|technical memorandum|approved method|lighting practice|lighting science|guideline)\s*[:—–-]\s*/i, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Is this query a plausible TITLE lookup ("Lighting Educational Facilities")?
 * Deliberately narrow — the D1 title scan below only runs when it says yes.
 */
function looksLikeTitleLookup(query: string): boolean {
  const q = String(query || '').trim();
  if (q.length < 8 || q.length > 90) return false;
  if (/[?]/.test(q)) return false;
  const words = q.split(/\s+/);
  if (words.length < 2 || words.length > 9) return false;
  // A question or an instruction is not a title lookup.
  return !/^(?:what|how|when|where|why|which|who|show|list|find|give|provide|is|are|can|do|does)\b/i.test(q);
}

/**
 * Document cards for a query that names a standard, best match first.
 * Returns [] for every other query — this must never add noise to a topical
 * search, which is why the whole query has to be the designation or the title.
 */
export async function findStandardLookupResults(env: Env, rawQuery: string, limit = MAX_DOCUMENT_CARDS): Promise<SearchResult[]> {
  const query = String(rawQuery || '').trim();
  if (!query) return [];

  try {
    const parsed = parseDesignationQuery(query);
    if (parsed) {
      const family = await loadFamilyEditions(env, parsed.family);
      const editions = family.filter(e => e.status !== 'Deprecated');

      // A DEPRECATED edition named exactly (client 9/30/26 DO#2: "In search
      // result cards, display the current version first, followed by the
      // Deprecated copy they searched for (marked deprecated)"). The current
      // edition is the family's own Active one, or — for a family merged into
      // another standard, LP-2-20 → RP-43-25 — the edition its superseded_by
      // names. The AI Guide note that goes with these cards is built in
      // handleSearch from the same pair (deprecatedLookupNote).
      if (parsed.id) {
        const wanted = baseEdition(parsed.id);
        const namedDeprecated = family.find(e => e.status === 'Deprecated' && baseEdition(e.id) === wanted);
        const exactActive = editions.some(e => baseEdition(e.id) === wanted);
        if (namedDeprecated && !exactActive) {
          const current = editions[0] || await resolveSuccessorEdition(env, family)
            || (namedDeprecated.supersededBy
              ? (await selectStandardRows(env, 'WHERE UPPER(id) = ?', [namedDeprecated.supersededBy.toUpperCase()]))
                .find(r => r.status !== 'Deprecated') || null
              : null);
          const deprecatedCard = markDeprecatedCard(buildDocumentResult(namedDeprecated, 0.9, 'designation'), {
            ...namedDeprecated,
            supersededBy: current?.id || namedDeprecated.supersededBy,
          });
          return current
            ? [buildDocumentResult(current, 1, 'designation'), deprecatedCard]
            : [deprecatedCard];
        }
      }

      // An edition IES never published (Dan, 11/19/26 #2: "Users are
      // frequently typing a specific (but non-existent) designation, like
      // 'TM-30-22'. We have a 'TM-30-20' and a 'TM-30-24' but not a '22 …
      // provide search results displaying all published versions as document
      // cards (show the deprecated versions, with the current version at the
      // top)"). The reader has an edition in mind and we cannot tell which one
      // they meant, so they get every edition the catalogue holds: the current
      // one first — the family's own, or the standard the family was merged
      // into — then the deprecated ones, newest to oldest.
      const askedBase = parsed.id ? baseEdition(parsed.id) : null;
      if (askedBase && family.length > 0 && !family.some(e => baseEdition(e.id) === askedBase)) {
        const current = editions[0] || await resolveSuccessorEdition(env, family);
        const older = distinctEditions([...(current ? [current] : []), ...family.filter(e => e.status === 'Deprecated')])
          .filter(e => e !== current);
        const cards = [
          ...(current ? [buildDocumentResult(current, 0.85, 'designation')] : []),
          ...older.map(e => markDeprecatedCard(buildDocumentResult(e, 0.8, 'designation'),
            { ...e, supersededBy: current?.id || e.supersededBy })),
        ].slice(0, MAX_EDITION_CARDS);
        for (const card of cards) if (card.document) card.document.requestedEdition = parsed.id || undefined;
        return cards;
      }

      // A family with no current edition was merged into another standard:
      // "LP-2" answers with RP-43-25, the edition that replaced it (client,
      // 2026-09-23). The payload's supersessionNotices say why.
      if (editions.length === 0) {
        const successor = await resolveSuccessorEdition(env, family);
        if (successor) {
          // Current first, then the deprecated edition the reader named (9/30/26 DO#2).
          const latest = family.slice().sort((a, b) => b.year - a.year)[0];
          return [
            buildDocumentResult(successor, 0.95, 'designation'),
            ...(latest ? [markDeprecatedCard(buildDocumentResult(latest, 0.9, 'designation'),
              { ...latest, supersededBy: successor.id })] : []),
          ];
        }
      }
      if (editions.length === 0) return [];

      if (parsed.id) {
        const wanted = baseEdition(parsed.id);
        const exact = editions.filter(e => baseEdition(e.id) === wanted);
        // An exact edition match is the answer; a named edition we do not hold
        // (an older one, or a typo'd year) still resolves to the current edition
        // of that family — "close match", which is what the client asked for.
        const picked = exact.length > 0 ? exact : editions.slice(0, 1);
        return picked.slice(0, limit).map(e =>
          buildDocumentResult(e, exact.length > 0 ? 1 : 0.85, 'designation'));
      }
      // Family only ("RP-3") → the current edition.
      return editions.slice(0, 1).map(e => buildDocumentResult(e, 0.95, 'designation'));
    }

    if (!looksLikeTitleLookup(query)) return [];

    const q = normalizeTitleForMatch(query);
    if (q.length < 8) return [];
    const rows = await env.DB.prepare(
      "SELECT id, title FROM standards WHERE status = 'Active' AND title IS NOT NULL"
    ).all<{ id: string; title: string | null }>();

    const scored: Array<{ id: string; score: number }> = [];
    for (const row of rows.results || []) {
      const t = normalizeTitleForMatch(row.title);
      if (!t) continue;
      if (t === q) scored.push({ id: row.id, score: 1 });
      else if (t.startsWith(q) && q.length >= 12) scored.push({ id: row.id, score: 0.95 });
      else if (q.length >= 16 && t.includes(q)) scored.push({ id: row.id, score: 0.9 });
    }
    if (scored.length === 0) return [];

    scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    const ids = scored.slice(0, limit).map(s => s.id);
    const editions = await selectStandardRows(
      env, `WHERE id IN (${ids.map(() => '?').join(',')})`, ids,
    );
    const byId = new Map(editions.map(e => [e.id, e]));
    return ids
      .map(id => {
        const e = byId.get(id);
        return e ? buildDocumentResult(e, scored.find(s => s.id === id)!.score, 'title') : null;
      })
      .filter((r): r is SearchResult => r !== null);
  } catch (err) {
    console.error('standard lookup failed (non-fatal):', errMsg(err));
    return [];
  }
}

/** One standards row → a whole-document result card. */
export function buildDocumentResult(
  e: FamilyEdition, score: number, matchedOn: 'designation' | 'title',
): SearchResult {
  const designation = e.fullDesignation || e.id;
  // Full designation AND title on every card (client DO45).
  const fullName = composeStandardName(designation, e.title);

  return {
    resultType: 'standard',
    document: {
      id: e.id,
      designation,
      title: e.title,
      description: e.description,
      thumbnailUrl: e.thumbnailUrl,
      buyUrl: e.buyUrl,
      collection: e.collection,
      matchedOn,
    },
    // Authoring technical committee, credited and linked exactly as on every
    // other card (client DO29/DO34).
    committee: resolveCommittee(e.author),
    standardLink: e.webUrl,
    vitriumLink: e.webUrl,
    application: {
      code: `standard:${e.id}`,
      category: e.id,
      sub1: null, sub2: null, sub3: null,
      fullName: e.title || e.id,
      standard: e.id,
      standardFull: designation,
      standardTitle: e.title,
      tableRef: null,
      rowRef: null,
      areaOrTask: null,
      indoorOutdoor: null,
      horizontal: null, vertical: null, task: null,
      tm24Eligible: false, tm24Notes: null,
      outdoor: null,
      footnotes: null, footnoteMarks: null, generalNotes: null, appNotes: null,
    },
    relevanceScore: Math.round(score * 1000) / 1000,
    excerpt: null,
    excerpts: [],
    citation: fullName,
    citationName: fullName,
    citationPage: null,
    relatedApplications: [],
  };
}

// ─── Section titles on body excerpts (client DO40) ───────────────────────────

const SECTION_TITLE_MAX_STANDARDS = 30;

/** standards.sections_json → { "3.3.4": "Circulation Areas" }, or null. */
function parseSectionIndex(raw: string | null | undefined): Record<string, string> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : null;
  } catch {
    return null;
  }
}

/** "3.3.4" → ["3", "3.3", "3.3.4"]; "Annex A" → ["Annex A"]. */
export function sectionAncestors(section: string): string[] {
  const s = String(section || '').trim();
  if (!s) return [];
  if (/^(?:annex|appendix)\b/i.test(s)) return [s];
  const parts = s.split('.');
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) out.push(parts.slice(0, i + 1).join('.'));
  return out;
}

/**
 * The printed title of one section number, tolerating annex/`.0` spellings.
 *
 * Every hit passes through sanitizeSectionTitle (client DO071): the corpus was
 * indexed before the heading rules were tightened, so `sections_json` still
 * holds titles carrying a second heading, a run-in sentence or a neighbouring
 * column's prose. Re-checking here retires those without waiting for a
 * re-ingest — and a title we cannot vouch for is dropped, not printed.
 */
/**
 * Is this title a RUNNING HEADER rather than a chapter's own name?
 *
 * The tell is repetition: a value that answers several bare-integer keys in the
 * same document is printed on every page, not at the top of one chapter.
 * DG-18-08 records "LIGHT+ DESIGN" as the title of chapters 4, 6 AND 8 — it is
 * the cover branding, sitting where a heading would be on three different pages.
 *
 * Compared on the RAW values, because that is what the index holds; sanitizing
 * every entry to compare would cost a pass over the whole map per excerpt.
 */
function isRunningHeader(index: Record<string, string>, title: string | null): boolean {
  if (!title) return false;
  const wanted = title.toLowerCase();
  let seen = 0;
  for (const [key, value] of Object.entries(index)) {
    if (!/^\d{1,2}$/.test(key)) continue;
    if (String(value || '').trim().toLowerCase() !== wanted) continue;
    if (++seen > 1) return true;
  }
  return false;
}

function lookupSectionTitle(index: Record<string, string>, number: string): string | null {
  const keys = [number];
  if (/^[A-Z]$/i.test(number)) {
    keys.push(`Annex ${number.toUpperCase()}`, `Appendix ${number.toUpperCase()}`);
  }
  const trimmed = number.replace(/\.0$/, '');
  if (trimmed !== number) keys.push(trimmed);
  keys.push(`${number}.0`);

  // A chapter is often recorded under BOTH spellings, and they are not equally
  // trustworthy. A key printed WITH its separator ("13.0", "Annex A") is a real
  // heading; a BARE integer ("13") is just as often a numbered list item, a
  // table cell or a bibliography line that happened to start with that number —
  // measured on the corpus, LP-1-24 holds `1` => "Install lighting equipment in
  // accordance" from its specification appendix alongside `1.0` => "Light +
  // Quality".
  let dotted: string | null = null;
  let bare: string | null = null;
  let bareRaw: string | null = null;
  for (const key of keys) {
    const clean = sanitizeSectionTitle(index[key]);
    if (!clean) continue;
    if (/^\d{1,2}$/.test(key)) {
      if (!bare || clean.length > bare.length) {
        bare = clean;
        bareRaw = String(index[key] || '').trim();
      }
    } else if (!dotted || clean.length > dotted.length) {
      dotted = clean;
    }
  }
  // An UNCORROBORATED bare integer is refused outright. The comment above says
  // such a key is as often a table cell as a heading; measured on the corpus it
  // is worse than that — 45 standards carry 69 chapter keys that exist ONLY as a
  // bare integer, and the values are overwhelmingly debris: "Proposed change"
  // (the public-review comment form), "Illuminating Engineering Society" (a
  // running header), "Measure the luminaire" (a numbered list item), "CPUs,
  // servers, switches" (a table cell). RP-8-25 offered "MH LRL1.0" as the title
  // of chapter 1, and the comparison model quietly replaced it with a chapter
  // name out of its own knowledge — which is the DO28 grounding rule broken by
  // way of a bad input rather than a bad prompt.
  //
  // So the card prints "Ch. 5" with no title, which is the degradation a
  // standard with no sections_json at all already gets. That loses the minority
  // of bare keys that WERE real headings; it is the DO071 trade the client set —
  // say where to look rather than show a reading we cannot vouch for.
  //
  // A bare key CORROBORATED by a dotted one keeps its privileges below: there
  // the two readings are the same heading, and the bare one is often the whole
  // of it where the dotted one was cut at a line break.
  if (!dotted) {
    if (!bare) return null;
    if (!looksLikeChapterHeading(bare)) return null;
    if (isRunningHeader(index, bareRaw)) return null;
    return bare;
  }
  if (!bare) return dotted;

  // Same heading read twice, one of them cut at a line break? Then the longer
  // reading is the better one — LP-1-24 records chapter 21 as both "The Phases"
  // (cut) and "The Phases of the Lighting Design Process" (whole). Otherwise
  // they are different headings, and the separator decides.
  const a = dotted.toLowerCase();
  const b = bare.toLowerCase();
  if (a.startsWith(b) || b.startsWith(a)) return bare.length > dotted.length ? bare : dotted;
  return dotted;
}

/**
 * Is this section label one a card may print?
 *
 * A number-shaped label that the document cannot have printed ("131", "1810" —
 * the artefacts of a font that dropped its separators, see
 * src/lib/section-titles.js) is suppressed: the client's DO071 example was a
 * card headed "131 - PATTERNS OF LIGHT WITHIN THE OCCUPANTS' FIELD OF VIEW",
 * naming a section LP-1-24 does not have. Non-numeric labels the chunker
 * assigns ("References") pass through untouched.
 */
export function trustedSectionLabel(section: string | null | undefined): string | null {
  const raw = String(section || '').trim();
  if (!raw) return null;
  if (isPlausibleSectionNumber(raw)) return raw;
  // Anything carrying a digit is a number, and it did not pass.
  if (/\d/.test(raw)) return null;
  // A bare single letter is a stray capital, not a section.
  if (/^[A-Za-z]$/.test(raw)) return null;
  return raw;
}

/**
 * Resolve a section number to its title plus every parent title above it, so a
 * card can print "3.3.4 Design Guide › Transition Spaces… › Circulation Areas"
 * (client DO40).
 *
 * Returns null unless the LEAF section resolves: printing an ancestor's title
 * next to a different section's number would read as that section's name.
 */
export function resolveSectionPath(
  index: Record<string, string>, section: string | null | undefined,
): { number: string; title: string; path: Array<{ number: string; title: string }> } | null {
  const raw = String(section || '').trim();
  if (!raw) return null;
  const numbers = sectionAncestors(raw);
  if (numbers.length === 0) return null;

  const leafTitle = lookupSectionTitle(index, numbers[numbers.length - 1]);
  if (!leafTitle) return null;

  const path: Array<{ number: string; title: string }> = [];
  for (const number of numbers) {
    const title = lookupSectionTitle(index, number);
    // A parent with no recorded title is skipped rather than printed blank; the
    // chain is context, and a gap in it is better than an empty crumb.
    if (title && !path.some(p => p.title === title)) path.push({ number, title });
  }
  return { number: raw, title: leafTitle, path };
}

/**
 * Attach section titles to every excerpt in a result set.
 *
 * One D1 read for the standards actually present (never the whole corpus — the
 * maps are far too large to load per search). Mutates the excerpts in place,
 * which is safe because `excerpt` and `excerpts[0]` are the same object.
 */
export async function attachSectionTitles(env: Env, results: SearchResult[]): Promise<void> {
  // ── Phase 1: what every excerpt gets from its own number, with no D1 read ──
  // The untrustworthy numbers are dropped here (client DO071) and the chapter is
  // attached here (client DO073), so both hold for a standard indexed before
  // sections_json existed — its cards then read "Ch. 8" with no chapter title.
  const ids = new Set<string>();
  for (const r of results) {
    const std = r.application?.standard;
    for (const excerpt of excerptsOf(r)) {
      if (!excerpt.section) continue;
      const trusted = trustedSectionLabel(excerpt.section);
      if (!trusted) {
        excerpt.section = null;
        excerpt.sectionTitle = null;
        excerpt.sectionPath = undefined;
        excerpt.chapter = undefined;
        continue;
      }
      excerpt.section = trusted;
      const chapter = chapterOf(trusted);
      if (chapter) excerpt.chapter = { number: chapter, title: null };
      if (std) ids.add(std);
    }
  }
  if (ids.size === 0) return;

  // ── Phase 2: the printed titles, for the standards actually present ────────
  const list = [...ids].slice(0, SECTION_TITLE_MAX_STANDARDS);
  const rows = await env.DB.prepare(
    `SELECT id, sections_json FROM standards WHERE id IN (${list.map(() => '?').join(',')})`
  ).bind(...list).all<{ id: string; sections_json: string | null }>();

  const byStandard = new Map<string, Record<string, string>>();
  for (const row of rows.results || []) {
    const index = parseSectionIndex(row.sections_json);
    if (index) byStandard.set(row.id, index);
  }
  if (byStandard.size === 0) return;

  for (const r of results) {
    const index = byStandard.get(r.application?.standard || '');
    if (!index) continue;
    for (const excerpt of excerptsOf(r)) {
      if (!excerpt.section) continue;
      // The chapter's own printed title, for the card's banner (DO073).
      if (excerpt.chapter && !excerpt.chapter.title) {
        excerpt.chapter.title = lookupSectionTitle(index, excerpt.chapter.number);
      }
      if (excerpt.sectionTitle) continue;
      const resolved = resolveSectionPath(index, excerpt.section);
      if (!resolved) continue;
      excerpt.sectionTitle = resolved.title;
      excerpt.sectionPath = resolved.path;
    }
  }
}

// ─── Printed page numbers (Dan, Teams 2026-11-06) ────────────────────────────
//
// "P.42 here should print as 'p. 33' for the user in AI Guide and Result Cards
//  (it is the 42nd page in the pdf, but the printed page number is 33 and that
//  is all the Lens user should ever see)."
//
// Every stored page is the PDF index, which the Library's #page=N needs, so the
// index stays on every object and keeps building every link. This pass adds the
// PRINTED label beside it (standards.page_labels_json, src/lib/page-labels.js),
// and the label is what the cards print and what the AI Guide is shown — so the
// Guide writes "p. 33" too. A standard without trustworthy labels gets none and
// prints the index, as before.

const PAGE_LABEL_MAX_STANDARDS = 40;

/** standard id → its printed labels (element i = PDF page i+1). */
export type PageLabelIndex = Map<string, string[]>;

/** One D1 read for the given standards. Fail-open: an error (or a database
 *  without migration 0029) answers an empty index, i.e. today's behaviour. */
export async function loadPageLabels(env: Env, ids: Iterable<string>, known?: PageLabelIndex): Promise<PageLabelIndex> {
  const index: PageLabelIndex = new Map(known || []);
  const wanted = [...new Set(ids)].filter(id => id && !index.has(id)).slice(0, PAGE_LABEL_MAX_STANDARDS);
  if (wanted.length === 0) return index;
  try {
    const rows = await env.DB.prepare(
      `SELECT id, page_labels_json FROM standards WHERE id IN (${wanted.map(() => '?').join(',')})`
    ).bind(...wanted).all<{ id: string; page_labels_json: string | null }>();
    for (const row of rows.results || []) {
      const labels = parsePageLabels(row.page_labels_json);
      if (labels) index.set(row.id, labels);
    }
  } catch (err) {
    console.error('page label lookup failed (non-fatal):', errMsg(err));
  }
  return index;
}

/** "…, p. 42" → "…, p. 33" — the citation string carries its page too. */
function relabelCitation(citation: string, page: number, label: string): string {
  if (!citation) return citation;
  return citation.replace(new RegExp(`(,\\s*p\\.\\s*)${page}(?!\\d)`), (_m, prefix: string) => `${prefix}${label}`);
}

/**
 * Put the printed label beside every page in a result set: excerpts, the card
 * citation, table/figure chips, and reference chips (whose page belongs to the
 * CITING standard named on the chip, not to the card's own). Mutates in place
 * and returns the index it loaded, for the link maps built later.
 */
export async function attachPageLabels(env: Env, results: SearchResult[]): Promise<PageLabelIndex> {
  const ids = new Set<string>();
  for (const r of results) {
    if (r.application?.standard) ids.add(r.application.standard);
    for (const m of r.referenceMarkers || []) if (m.standard) ids.add(m.standard);
  }
  const index = await loadPageLabels(env, ids);
  if (index.size === 0) return index;

  for (const r of results) {
    const labels = index.get(r.application?.standard || '');
    if (labels) {
      for (const e of excerptsOf(r)) {
        const label = pageLabelFor(labels, e.pageNumber);
        if (label) e.pageLabel = label;
      }
      if (r.citationPage != null) {
        const label = pageLabelFor(labels, r.citationPage);
        if (label) {
          r.citationPageLabel = label;
          r.citation = relabelCitation(r.citation, r.citationPage, label);
        }
      }
      for (const a of r.assets || []) {
        const label = pageLabelFor(labels, a.page);
        if (label) a.pageLabel = label;
      }
    }
    for (const m of r.referenceMarkers || []) {
      const label = pageLabelFor(index.get(m.standard), m.pageNumber);
      if (label) m.pageLabel = label;
    }
  }
  return index;
}

/**
 * Tell the UI how to resolve a printed page the Guide names that no excerpt
 * reached: `labeled` marks a standard whose prose pages are printed labels (so
 * the old "front link + #page=N" fallback would land on the wrong page), and
 * `pageOffset` is the constant index − folio when there is one (RP-1-24: 9), so
 * "p. 50" still links to #page=59. Alias keys share their entry object, so each
 * entry is resolved once, under the first key it was stored with — always the
 * standard's id (buildSectionLinkMap / withOutlineSectionLinks insert ids first).
 */
export async function withPageLabelInfo(
  env: Env,
  map: SectionLinkMap,
  known: PageLabelIndex,
): Promise<SectionLinkMap> {
  const firstKey = new Map<object, string>();
  for (const [key, entry] of Object.entries(map)) if (!firstKey.has(entry)) firstKey.set(entry, key);
  if (firstKey.size === 0) return map;
  const index = await loadPageLabels(env, firstKey.values(), known);
  for (const [entry, id] of firstKey) {
    const labels = index.get(id);
    if (!labels) continue;
    const e = entry as SectionLinkMap[string];
    e.labeled = true;
    e.pageOffset = pageLabelOffset(labels);
  }
  return map;
}

// ─── Tables and figures as locators (client DO086) ───────────────────────────

const ASSET_MAX_STANDARDS = 12;
const ASSETS_PER_RESULT = 3;

/** standards.assets_json → the caption list, or []. */
function parseAssets(raw: string | null | undefined): DocumentAsset[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((a): a is DocumentAsset =>
      !!a && typeof a === 'object' && (a.kind === 'table' || a.kind === 'figure')
      && typeof a.label === 'string' && typeof a.caption === 'string' && typeof a.page === 'number');
  } catch {
    return [];
  }
}

/**
 * Table and figure captions found in the passages this search already
 * retrieved.
 *
 * The fallback for a standard indexed before migration 0015: a caption is a line
 * of the chunk text, so it can be read straight out of the excerpt without any
 * new data. Coverage is only the pages retrieval reached, which is why it is the
 * fallback and not the mechanism.
 */
export function assetsFromExcerpts(r: SearchResult): DocumentAsset[] {
  const out: DocumentAsset[] = [];
  const seen = new Set<string>();
  for (const excerpt of excerptsOf(r)) {
    if (!excerpt.text) continue;
    for (const line of excerpt.text.split('\n')) {
      const parsed = parseCaptionLine(line);
      if (!parsed) continue;
      if (seen.has(parsed.label)) continue;
      seen.add(parsed.label);
      out.push({
        kind: parsed.kind === 'figure' ? 'figure' : 'table',
        label: parsed.label,
        caption: parsed.caption,
        page: excerpt.pageNumber ?? 0,
      });
    }
  }
  return out.filter(a => a.page > 0);
}

/**
 * Attach the tables and figures a query is asking for (client DO086).
 *
 * "Allow users to find images, tables, and the content within them via effective
 *  search card results." The cells of a rasterized table cannot be read by a
 *  text-only pipeline; its CAPTION can, and it carries the number and the page —
 *  which is what the client's examples actually needed ("Results direct user
 *  correctly to RP-1-24 Annex C, but do not cite Table C-1 … on page 62").
 *
 * One D1 read for the standards present, then a word-overlap match per result.
 */
export async function attachDocumentAssets(
  env: Env, results: SearchResult[], query: string,
): Promise<void> {
  if (results.length === 0) return;
  const terms = assetQueryTerms(query);
  if (terms.length === 0) return;

  const ids = [...new Set(
    results.map(r => r.application?.standard).filter((id): id is string => !!id)
  )].slice(0, ASSET_MAX_STANDARDS);
  if (ids.length === 0) return;

  const byStandard = new Map<string, DocumentAsset[]>();
  try {
    const rows = await env.DB.prepare(
      `SELECT id, assets_json FROM standards WHERE id IN (${ids.map(() => '?').join(',')})`
    ).bind(...ids).all<{ id: string; assets_json: string | null }>();
    for (const row of rows.results || []) {
      const assets = parseAssets(row.assets_json);
      if (assets.length > 0) byStandard.set(row.id, assets);
    }
  } catch (err) {
    // Includes "no such column" until migration 0015 is applied — the excerpt
    // fallback below still works.
    console.error('assets_json read failed (non-fatal):', errMsg(err));
  }

  for (const r of results) {
    const std = r.application?.standard;
    if (!std) continue;
    const indexed = byStandard.get(std) || [];
    const pool = indexed.length > 0 ? indexed : assetsFromExcerpts(r);
    const matched = matchAssets(pool, query, ASSETS_PER_RESULT);
    if (matched.length === 0) continue;
    // The page link is built from the card's own front-cover URL, which is
    // already the branded Library host (src/lib/library-url.js) — no second
    // standards-index read for something the result carries.
    r.assets = matched.map(a => ({
      ...a,
      url: r.standardLink ? `${r.standardLink}#page=${a.page}` : null,
    }));
  }
}

/** Every excerpt object hanging off one result, without duplicates.
 *  `excerpt` and `excerpts[0]` are usually the same object, so identity — not
 *  position — is what de-duplicates them. */
function excerptsOf(r: SearchResult): Excerpt[] {
  const out: Excerpt[] = [];
  for (const e of [r.excerpt, ...(r.excerpts || [])]) {
    if (e && !out.includes(e)) out.push(e);
  }
  return out;
}

// ─── Utility Helpers ──────────────────────────────────────────────────────────

function buildVectorFilter(filters: SearchFilters): Record<string, string | boolean> | null {
  const f: Record<string, string | boolean> = {};
  // indoor_outdoor is deliberately NOT applied at the vector level:
  //   - Text chunks are ingested with indoor_outdoor: null (ingest.js), so an
  //     equality filter silently drops ALL chunk vectors — filtered searches
  //     lost every excerpt and every prose-only standard (client feedback:
  //     "church" returned different standards under All vs Indoor/Outdoor).
  //   - Application rows tagged 'Both' were also excluded, while the D1 layer
  //     includes them — two filters disagreeing on the same request.
  // fetchApplications/textFallback apply the authoritative location filter in
  // D1 (matching the location OR 'Both'); the vector query stays open so the
  // same pool feeds every location choice consistently.
  if (filters.standard) f.standard_code = filters.standard;
  if (filters.tm24_eligible) f.tm24_eligible = true;
  // Lighting_Zone is not stored in vector metadata today, so we rely on the
  // D1-level filter applied in fetchApplications/textFallback. Leaving the
  // vector filter open keeps recall while D1 narrows the final set.
  return Object.keys(f).length > 0 ? f : null;
}

/**
 * Infer structural filters from the raw query string.
 *   - "LZ0".."LZ4" (case-insensitive) → filters.lighting_zone = "LZ<n>"
 *   - For "what's new in RP-43" / "what changed in TM-24" style queries,
 *     pin the search to the mentioned standard so unrelated results don't
 *     drown out the comparison target.
 *
 * Caller-supplied filters take precedence (see mergedFilters in handleSearch).
 */
export function inferFiltersFromQuery(rawQuery: string, forceComparison = false): SearchFilters {
  const out: SearchFilters = {};
  // Fold smart punctuation first: a pasted "RP–8" (en dash) or "RP‑8"
  // (non-breaking hyphen) must still scope the comparison to the RP-8 family.
  const query = normalizeTypography(rawQuery);

  const lzMatch = /\b(?:lz)\s*([0-4])\b/i.exec(query);
  if (lzMatch) out.lighting_zone = `LZ${lzMatch[1]}`;

  // Only constrain to a specific standard for version-comparison intent —
  // detected from phrasing OR forced by the "Compare Versions" filter.
  // Outside that intent, mentioning a standard ID in passing should not
  // hide adjacent standards from the result list.
  //
  // Use standard_prefix (LIKE) rather than standard (=) because users say
  // "RP-43" but the D1 Standard column carries the year suffix ("RP-43-25").
  if (forceComparison || isVersionComparisonQuery(query)) {
    const stdMatch = /\b((?:RP|TM|HB|LM|LP|LS|DG|LEM|G)-\d+(?:\.\d+)?)\b/i.exec(query);
    if (stdMatch) out.standard_prefix = stdMatch[1].toUpperCase();
  }

  return out;
}

function dedupeByCode(matches: VMatch[]): VMatch[] {
  const seen = new Map<string, VMatch>();
  for (const m of matches) {
    const code = m.metadata?.application_code;
    if (!code) continue;
    if (!seen.has(code) || seen.get(code)!.score < m.score) {
      seen.set(code, m);
    }
  }
  return [...seen.values()].sort((a, b) => b.score - a.score);
}

function deduplicateScored(scored: ScoredApp[]): ScoredApp[] {
  const seen = new Map<string, ScoredApp>();
  for (const item of scored) {
    const code = item.app.code;
    if (!seen.has(code) || seen.get(code)!.score < item.score) {
      seen.set(code, item);
    }
  }
  return [...seen.values()].sort(compareScoredApps);
}

/**
 * Tie-break ordering for scored application results.
 *
 * Vector search frequently produces near-identical scores for siblings of
 * the same hierarchy bucket (e.g. all Playground Lz1–Lz4 rows score
 * ~0.74–0.75). Without a stable tie-break, Vectorize's internal ordering
 * leaks through and the UI shows Lz1 → Lz1 → Lz4 → Lz3 → ... which is
 * confusing. We sort ties by hierarchy then by the row number embedded in
 * Row_Ref so siblings appear in the same order as in the source standard.
 *
 * Score equality uses a 0.01 epsilon — anything tighter is treated as a
 * tie because Vectorize's scores are not meaningfully different at that
 * resolution.
 */
function compareScoredApps(a: ScoredApp, b: ScoredApp): number {
  const SCORE_EPSILON = 0.01;
  const scoreDiff = b.score - a.score;
  if (Math.abs(scoreDiff) > SCORE_EPSILON) return scoreDiff;

  const A = a.app, B = b.app;
  const hierarchyKeys = ['Sub_Category', 'App', 'App_s1', 'App_s2', 'App_s3', 'App_s4'];
  for (const key of hierarchyKeys) {
    const cmp = compareHierarchyField(A[key as keyof typeof A] as string | null, B[key as keyof typeof B] as string | null);
    if (cmp !== 0) return cmp;
  }
  return rowRefNumber(A.Row_Ref) - rowRefNumber(B.Row_Ref);
}

/**
 * Same tie-break logic as compareScoredApps, but for the formatted
 * `result` shape returned by buildResult (used after a fallback merge).
 */
function compareResults(a: SearchResult, b: SearchResult): number {
  const SCORE_EPSILON = 0.01;
  const scoreDiff = (b.relevanceScore || 0) - (a.relevanceScore || 0);
  if (Math.abs(scoreDiff) > SCORE_EPSILON) return scoreDiff;

  // Near-tie: nudge by content type — Document, Definitions, Illuminance Tables,
  // References (client DO39, "gently prioritize"). The whole priority span is
  // narrower than SCORE_EPSILON, so this only ever reorders results relevance
  // already considers equivalent.
  const typeDiff = (TYPE_PRIORITY[b.resultType] ?? 0) - (TYPE_PRIORITY[a.resultType] ?? 0);
  if (typeDiff !== 0) return typeDiff;

  const A = a.application, B = b.application;
  const hierarchyKeys = ['subCategory', 'category', 'sub1', 'sub2', 'sub3', 'sub4'];
  for (const key of hierarchyKeys) {
    const cmp = compareHierarchyField(A[key as keyof typeof A] as string | null, B[key as keyof typeof B] as string | null);
    if (cmp !== 0) return cmp;
  }
  return rowRefNumber(A.rowRef) - rowRefNumber(B.rowRef);
}

/**
 * Compare two hierarchy field values with IES-aware ordering:
 *   - nulls sort last
 *   - Lighting-zone strings (Lz0…Lz4) sort numerically
 *   - "Lower limit" sorts before "Upper limit"
 *   - everything else falls back to case-insensitive lexicographic
 */
function compareHierarchyField(a: string | null | undefined, b: string | null | undefined): number {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;

  const lzA = /^Lz(\d)/i.exec(String(a));
  const lzB = /^Lz(\d)/i.exec(String(b));
  if (lzA && lzB) return Number(lzA[1]) - Number(lzB[1]);

  const isLowerA = /lower\s+limit/i.test(a);
  const isLowerB = /lower\s+limit/i.test(b);
  const isUpperA = /upper\s+limit/i.test(a);
  const isUpperB = /upper\s+limit/i.test(b);
  if (isLowerA && isUpperB) return -1;
  if (isUpperA && isLowerB) return 1;

  return String(a).toLowerCase().localeCompare(String(b).toLowerCase());
}

function rowRefNumber(rowRef: string | number | null | undefined): number {
  if (!rowRef) return Number.MAX_SAFE_INTEGER;
  const m = /(\d+)/.exec(String(rowRef));
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

function mergeResults(primary: SearchResult[], fallback: SearchResult[]): void {
  const seen = new Set(primary.map(r => r.application.code));
  for (const item of fallback) {
    if (!seen.has(item.application.code)) {
      primary.push(item);
      seen.add(item.application.code);
    }
  }
}

/**
 * Build the "View in Vitrium" link for an application result.
 *
 * Vitrium's web viewer uses opaque short-code URLs
 * (https://view.protectedpdf.com/XXXXXX) that cannot be constructed from a
 * doc ID, so the URL comes from data, not string-building:
 *
 *   1. Vitrium_Deep_Link — full URL curated on the application row
 *   2. Standard-level web viewer URL (standards.vitrium_web_url, populated
 *      by scripts/sync-metadata.js), plus a best-effort fragment:
 *      Link_Mapping section anchor, else #page=N from the app's Page_Number.
 *      If the viewer ignores fragments, the link still opens the document.
 *
 * Either way the host handed to the reader is the branded lighting.ies.org one
 * (src/lib/library-url.js): Vitrium's own host rejects the IES session and
 * drops the #page fragment across its sign-in.
 *
 * Returns null when no URL is known — the UI hides the button.
 */
function buildVitriumLink(app: { Standard?: string | null; Page_Number?: number | null; Link_Mapping?: string | null; Vitrium_Deep_Link?: string | null }, linkCtx: LinkCtx = {}): string | null {
  if (app.Vitrium_Deep_Link) return toLibraryUrlOrNull(app.Vitrium_Deep_Link);

  const webUrl = linkCtx.standardsIndex?.get(app.Standard ?? '')?.webUrl;
  if (!webUrl) return null;

  if (app.Link_Mapping) return `${webUrl}#${app.Link_Mapping}`;
  if (app.Page_Number != null) return `${webUrl}#page=${app.Page_Number}`;
  return webUrl;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
