/**
 * What the Partner API reads: the two searches, the glossary and the catalogue.
 *
 * Every function answers with DTOs a partner is ENTITLED to see; whether they
 * have budget left to see them is partner-metering's question, asked afterwards
 * with the `candidate` each search record carries.
 *
 * The searches reuse runSingleSearch — the retrieval core of /api/search — and
 * never handleSearch, which would bring member tiers, the search log, the AI
 * Guide and the comparison path into the deprecated index with it.
 *
 * Entitlement is decided on the D1 row, record by record, after retrieval. The
 * search pipeline is built to fail open (an unknown standard is admitted, an
 * empty result keeps its best three rows); that is right for a member's screen
 * and wrong here. Any D1 failure throws.
 */

import type { ContentType, SearchFilters, SearchResult } from '../types';
import type { CollectionDTO, DefinitionDTO, DisclosureCandidate, DisclosureKind, IlluminanceRecordDTO,
  IlluminanceSearchInput, OutlineDTO, PartnerContext, PartnerRetrievalModule, PartnerSearchEnv, PassageDTO,
  PassageSearchInput, RetrievedRecord, SearchResultSet, StandardDTO, StandardLookup, StandardRefusal,
  StandardsListInput, StandardsPage } from './partner-types';
import {
  attachSectionTitles, curatedStandardInfo, isProceduralBoilerplate, looksLikeFrontMatter, runSingleSearch,
} from '../workers/search';
import { catalogueIdFor } from './cite-as';
import { DEFINITIONS_STANDARD_ID } from './definitions.js';
import { parseLightingZoneLabel } from './illuminance-fields.js';
import { opaqueRecordId } from './partner-keys';
import { collectionNames, isEntitledStandard, lookupStandardLicence } from './partner-store';
import {
  collapseWhitespace, definitionDTO, hasPrintedValue, illuminanceRecordDTO, illuminanceRecordKey,
  illuminanceUnitCount, outlineDTO, passageDTO, passageRecordKey, standardDTO,
} from './partner-dto';
import type { DefinitionRow, StandardCatalogRow, StandardSourceRow } from './partner-dto';
import { normalizeTypography, stripQueryLabel } from './query-expander';

/** The search core, injectable so tests can supply results. */
export interface RetrievalDeps {
  runSingleSearch: (
    query: string, filters: SearchFilters, limit: number, env: Env, contentTypes: Set<ContentType>,
  ) => Promise<{ results: SearchResult[] }>;
}
const REAL_DEPS: RetrievalDeps = { runSingleSearch };

// ─── The environment the search may see ───────────────────────────────────────

/**
 * Only the bindings runSingleSearch and its helpers read, named one by one. The
 * deprecated index is left OUT — not set to undefined, and not hidden behind a
 * spread that the next binding would slip through.
 */
export function partnerSearchEnv(env: Env): PartnerSearchEnv {
  return {
    DB: env.DB,
    AI: env.AI,
    VECTORIZE: env.VECTORIZE,
    SESSIONS: env.SESSIONS,   // embedding cache
  } as PartnerSearchEnv;
}

/** Vectorize refuses a filter of 2048 bytes or more. */
const MAX_VECTOR_FILTER_BYTES = 2047;

/**
 * The index narrowed to the licensed standards.
 *
 * NOT the entitlement check — that is entitledRows, on D1. This is about recall:
 * the search looks at the 50 nearest vectors of the whole library, and for a
 * partner licensed for a few documents those are usually all someone else's, so
 * filtering afterwards would answer "no results" to a question their documents
 * do answer. A licence too long for the filter falls back to the open query.
 */
function licensedIndex(index: VectorizeIndex, licensed: ReadonlySet<string>): VectorizeIndex {
  const query = async (vector: number[], options: VectorizeQueryOptions = {}) => {
    const filter = (options.filter ?? {}) as Record<string, unknown>;
    if (typeof filter.standard_code === 'string') {
      // The pipeline also probes RP-10 and RP-43 by name; unlicensed rows from
      // there would only take slots from licensed ones.
      if (!licensed.has(filter.standard_code)) return { matches: [], count: 0 };
      return index.query(vector, options);
    }
    const scoped = { ...filter, standard_code: { $in: [...licensed] } };
    if (new TextEncoder().encode(JSON.stringify(scoped)).length > MAX_VECTOR_FILTER_BYTES) {
      return index.query(vector, options);
    }
    return index.query(vector, { ...options, filter: scoped as VectorizeVectorMetadataFilter });
  };
  return { query } as unknown as VectorizeIndex;
}

function searchEnvFor(env: Env, ctx: PartnerContext): Env {
  const safe = partnerSearchEnv(env);
  if (ctx.licensed !== 'all') safe.VECTORIZE = licensedIndex(safe.VECTORIZE, ctx.licensed);
  // runSingleSearch is typed for the whole Env; the missing binding is the point.
  return safe as unknown as Env;
}

// ─── Shared rules ─────────────────────────────────────────────────────────────

const DEFAULT_FLOOR = { illuminance: 0.55, passage: 0.45 } as const;
/** The API validates 1..5; this is what holds if it ever does not. */
const MAX_RECORDS = 5;
/** Asked of the pipeline, so that floors, entitlement and dedupe have spares to drop. */
const POOL_SIZE = 20;
/**
 * With a lighting zone most of the pool is dropped, so take all 50 the vector
 * query returns. No higher: the pipeline binds each code, and D1 stops at 100.
 */
const ZONE_POOL_SIZE = 50;

function floorFor(env: Env, kind: DisclosureKind): number {
  const raw = kind === 'illuminance' ? env.PARTNER_FLOOR_ILLUMINANCE : env.PARTNER_FLOOR_PASSAGE;
  // Number('') is 0, which would switch the floor off.
  const value = String(raw ?? '').trim() === '' ? NaN : Number(raw);
  return value >= 0 && value <= 1 ? value : DEFAULT_FLOOR[kind];
}

const recordLimit = (limit: number): number =>
  Number.isFinite(limit) ? Math.min(MAX_RECORDS, Math.max(1, Math.floor(limit))) : 1;

/**
 * Best first. The pipeline groups sibling rows in printed order, which reads
 * well in a list of fifty and is wrong before a cut at three: the row that
 * matched could be the fourth of its block. The sort is stable.
 */
const byRelevance = (results: SearchResult[]): SearchResult[] =>
  [...results].sort((a, b) => (b.relevanceScore || 0) - (a.relevanceScore || 0));

const SOURCE_COLUMNS = 'id, title, full_designation, status, published_date, vitrium_web_url, page_labels_json';
const IDS_PER_READ = 90;   // D1 binds at most 100 parameters

/** The rows of the standards these results come from — only the ones this partner may see. */
async function entitledRows(
  env: Env, ctx: PartnerContext, results: SearchResult[],
): Promise<Map<string, StandardSourceRow>> {
  const ids = [...new Set(results.map(r => r.application?.standard).filter((id): id is string => !!id))];
  const rows = new Map<string, StandardSourceRow>();
  for (let i = 0; i < ids.length; i += IDS_PER_READ) {
    const batch = ids.slice(i, i + IDS_PER_READ);
    const { results: found } = await env.DB.prepare(
      `SELECT ${SOURCE_COLUMNS} FROM standards WHERE id IN (${batch.map(() => '?').join(', ')})`,
    ).bind(...batch).all<StandardSourceRow>();
    for (const row of found) if (isEntitledStandard(ctx, row)) rows.set(row.id, row);
  }
  return rows;
}

/** null when the partner may use the standard they named. */
async function refusalFor(env: Env, ctx: PartnerContext, standardId: string): Promise<StandardRefusal | null> {
  const { licence, supersededBy } = await lookupStandardLicence(env, ctx.partner, standardId);
  switch (licence) {
    case 'ok': return null;
    case 'superseded': return { ok: false, code: 'standard_superseded', ...(supersededBy ? { supersededBy } : {}) };
    case 'not_licensed': return { ok: false, code: 'standard_not_licensed' };
    default: return { ok: false, code: 'not_found' };
  }
}

const nothingLicensed = (ctx: PartnerContext): boolean => ctx.licensed !== 'all' && ctx.licensed.size === 0;

async function candidate(
  ctx: PartnerContext, kind: DisclosureKind, recordKey: string, result: SearchResult, units: number,
): Promise<DisclosureCandidate> {
  return {
    kind,
    recordKey,
    recordId: await opaqueRecordId(ctx.partner.idSalt, kind, recordKey),
    standardId: result.application.standard!,
    units,
    sourceCode: result.application.code || null,
  };
}

// ─── Illuminance ──────────────────────────────────────────────────────────────

export async function searchIlluminance(
  env: Env, ctx: PartnerContext, input: IlluminanceSearchInput, deps: RetrievalDeps = REAL_DEPS,
): Promise<SearchResultSet<IlluminanceRecordDTO>> {
  const { indoorOutdoor, standardId, lightingZone } = input.filters;
  if (standardId) {
    const refusal = await refusalFor(env, ctx, standardId);
    if (refusal) return refusal;
  }
  if (nothingLicensed(ctx)) return { ok: true, records: [] };

  // The zone is applied here and not passed on: the pipeline compares it with the
  // Lighting_Zone column, while several standards print the zone as a level of
  // the hierarchy instead, so the column alone misses those rows.
  const zone = lightingZone ? parseLightingZoneLabel(lightingZone)?.code : null;
  // A zone nobody can read must not turn into "any zone".
  if (lightingZone && !zone) return { ok: true, records: [] };

  // Named one by one: application_codes would return exact rows by sequential code.
  const filters: SearchFilters = {
    ...(indoorOutdoor === 'Indoor' || indoorOutdoor === 'Outdoor' ? { indoor_outdoor: indoorOutdoor } : {}),
    ...(standardId ? { standard: standardId } : {}),
  };
  const query = stripQueryLabel(input.query).trim();
  const { results } = await deps.runSingleSearch(
    query, filters, zone ? ZONE_POOL_SIZE : POOL_SIZE, searchEnvFor(env, ctx), new Set<ContentType>(['tables']),
  );

  const floor = floorFor(env, 'illuminance');
  const relevant = byRelevance(results.filter(r =>
    r.resultType === 'application'
    && !r.isDeprecated
    && r.relevanceScore >= floor
    && (!standardId || r.application.standard === standardId)
    && (!zone || parseLightingZoneLabel(r.application.outdoor?.lightingZone)?.code === zone)
    && hasPrintedValue(r.application, input.units)));
  const rows = await entitledRows(env, ctx, relevant);

  const limit = recordLimit(input.limit);
  const seen = new Set<string>();
  const records: RetrievedRecord<IlluminanceRecordDTO>[] = [];
  for (const result of relevant) {
    if (records.length >= limit) break;
    const row = rows.get(result.application.standard ?? '');
    if (!row) continue;
    const recordKey = await illuminanceRecordKey(result.application);
    if (seen.has(recordKey)) continue;
    seen.add(recordKey);
    const c = await candidate(ctx, 'illuminance', recordKey, result, illuminanceUnitCount(result.application));
    records.push({
      candidate: c,
      dto: illuminanceRecordDTO({
        result, row, curated: curatedStandardInfo(row.id),
        recordId: c.recordId, rank: records.length + 1, units: input.units, query,
      }),
    });
  }
  return { ok: true, records };
}

// ─── Passages ─────────────────────────────────────────────────────────────────

/**
 * An illuminance value in prose. Wider than the contract's pattern, never
 * narrower: "300-lux" and "30 foot candles" are the same number.
 */
const ILLUMINANCE_VALUE_RE = /\d[\d,.]*[\s-]*(?:lux|lx|fc|foot[\s-]*candles?)\b/i;

/** Prose of the standard's own body — not its packaging, tables, notes or bibliography. */
function isServablePassage(result: SearchResult): boolean {
  const excerpt = result.excerpt;
  return result.resultType === 'excerpt'
    && !result.isDeprecated
    && excerpt?.chunkType === 'text'
    // Empty when the passage was nothing but a formula: nothing to show or charge for.
    && collapseWhitespace(excerpt.text) !== ''
    && !isProceduralBoilerplate(excerpt.text)
    && !looksLikeFrontMatter(excerpt.text);
}

export async function searchPassages(
  env: Env, ctx: PartnerContext, input: PassageSearchInput, deps: RetrievalDeps = REAL_DEPS,
): Promise<SearchResultSet<PassageDTO>> {
  const { standardId } = input.filters;
  if (standardId) {
    const refusal = await refusalFor(env, ctx, standardId);
    if (refusal) return refusal;
  }
  if (nothingLicensed(ctx)) return { ok: true, records: [] };

  const query = stripQueryLabel(input.query).trim();
  const searchEnv = searchEnvFor(env, ctx);
  const { results } = await deps.runSingleSearch(
    query, standardId ? { standard: standardId } : {}, POOL_SIZE, searchEnv, new Set<ContentType>(['body']),
  );

  const floor = floorFor(env, 'passage');
  // Without the illuminance scope, prose is the way around it: judged on the
  // whole passage, so that a value just past the cut also counts.
  const mayShowValues = ctx.partner.scopes.includes('illuminance');
  const relevant = byRelevance(results.filter(r =>
    isServablePassage(r)
    && r.relevanceScore >= floor
    && (!standardId || r.application.standard === standardId)
    && (mayShowValues || !ILLUMINANCE_VALUE_RE.test(r.excerpt!.text))));
  const rows = await entitledRows(env, ctx, relevant);

  const limit = recordLimit(input.limit);
  const seen = new Set<string>();
  const kept: Array<{ result: SearchResult; row: StandardSourceRow; recordKey: string }> = [];
  for (const result of relevant) {
    if (kept.length >= limit) break;
    const row = rows.get(result.application.standard ?? '');
    if (!row) continue;
    const recordKey = await passageRecordKey(row.id, result.excerpt!.text);
    if (seen.has(recordKey)) continue;
    seen.add(recordKey);
    kept.push({ result, row, recordKey });
  }

  await attachSectionTitles(searchEnv, kept.map(k => k.result));
  const records = await Promise.all(kept.map(async ({ result, row, recordKey }, i) => {
    const c = await candidate(ctx, 'passage', recordKey, result, 1);
    return {
      candidate: c,
      dto: passageDTO({
        result, row, curated: curatedStandardInfo(row.id),
        passageId: c.recordId, rank: i + 1, snippetChars: ctx.partner.snippetChars, query,
      }),
    };
  }));
  return { ok: true, records };
}

// ─── Definitions ──────────────────────────────────────────────────────────────

/**
 * The glossary, by term: the exact term first, then terms that start with it.
 *
 * Not filtered by licence — LS-1's definitions are public on ies.org and have a
 * scope of their own — but the global exclusion list still applies. The glossary
 * is filed under its edition ("LS-1-25") and catalogued as "LS-1"; an exclusion
 * of either is one.
 */
export async function lookupDefinitions(
  env: Env, ctx: PartnerContext, input: { term: string; limit: number },
): Promise<DefinitionDTO[]> {
  const catalogueId = catalogueIdFor(DEFINITIONS_STANDARD_ID)!;
  if ([catalogueId, DEFINITIONS_STANDARD_ID].some(id => ctx.excluded.has(id.toLowerCase()))) return [];
  const term = collapseWhitespace(normalizeTypography(input.term));
  if (!term) return [];

  const [{ results }, ls1] = await Promise.all([
    // substr, not LIKE: D1 refuses a LIKE pattern over 50 bytes, and a literal
    // comparison has no wildcards for a caller to put in.
    env.DB.prepare(
      `SELECT term, clause, text, source_url FROM definitions
       WHERE substr(LOWER(term), 1, LENGTH(?1)) = LOWER(?1)
       ORDER BY LOWER(term) <> LOWER(?1), LENGTH(term), term, slug LIMIT ?2`,
    ).bind(term, recordLimit(input.limit)).all<DefinitionRow>(),
    env.DB.prepare(`SELECT ${SOURCE_COLUMNS} FROM standards WHERE id = ?`).bind(catalogueId).first<StandardSourceRow>(),
  ]);
  return results.map(row => definitionDTO(row, ls1));
}

// ─── Catalogue ────────────────────────────────────────────────────────────────

const LIST_COLUMNS = 'id, title, full_designation, status, published_date, vitrium_web_url, year, author, '
  + 'collection, description, page_count, thumbnail_url, buy_url, has_illuminance_tables';
const DETAIL_COLUMNS = `${LIST_COLUMNS}, page_labels_json, illuminance_tables_json`;
const MAX_PAGE_SIZE = 50;

/** Where a stored "/api/covers/<id>" is served from. */
const publicOrigin = (env: Env): string => `https://${env.LENSY_CANONICAL_HOST?.trim() || 'lens.ies.org'}`;

/** The cursor is the last id of the page: opaque by convention, not a secret. */
const CURSOR_PREFIX = 'v1:';

function encodeCursor(id: string): string {
  const bytes = new TextEncoder().encode(CURSOR_PREFIX + id);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeCursor(cursor: string): string | null {
  if (cursor.length > 300 || !/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  try {
    const binary = atob(cursor.replace(/-/g, '+').replace(/_/g, '/'));
    const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      .decode(Uint8Array.from(binary, c => c.charCodeAt(0)));
    const id = decoded.startsWith(CURSOR_PREFIX) ? decoded.slice(CURSOR_PREFIX.length) : '';
    // Only what encodeCursor writes; base64 has several spellings of one value.
    return id && encodeCursor(id) === cursor ? id : null;
  } catch {
    return null;
  }
}

/** Current, licensed standards in id order. `collection` matches one name exactly; `q` is a substring. */
export async function listStandards(
  env: Env, ctx: PartnerContext, input: StandardsListInput,
): Promise<StandardsPage> {
  let after = '';
  if (input.cursor !== undefined) {
    const id = decodeCursor(input.cursor);
    if (id === null) return { ok: false, code: 'invalid_cursor' };
    after = id;
  }
  const limit = Number.isFinite(input.limit) ? Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(input.limit))) : 25;
  const q = collapseWhitespace(normalizeTypography(input.q ?? ''));
  const collection = collapseWhitespace(input.collection).toLowerCase();

  // Licence and collection are decided below, not in SQL: one rule for
  // two-name collections, and no 100-parameter ceiling. The whole Active
  // catalogue is ~130 rows. Hence no LIMIT either — it would count rows that
  // are about to be dropped. instr, not LIKE: D1 refuses a LIKE pattern over 50
  // bytes, and "%" in a literal search is just a percent sign.
  const { results } = await env.DB.prepare(
    `SELECT ${LIST_COLUMNS} FROM standards
     WHERE status = 'Active' AND id > ?1
       AND (?2 = '' OR instr(LOWER(id), LOWER(?2)) > 0 OR instr(LOWER(title), LOWER(?2)) > 0
         OR instr(LOWER(full_designation), LOWER(?2)) > 0)
     ORDER BY id`,
  ).bind(after, q).all<StandardCatalogRow>();

  const visible = results.filter(row => isEntitledStandard(ctx, row) && (!collection
    || collapseWhitespace(row.collection).toLowerCase() === collection
    || collectionNames(row.collection).some(name => name.toLowerCase() === collection)));
  const page = visible.slice(0, limit);
  return {
    ok: true,
    data: page.map(row => standardDTO(row, publicOrigin(env), curatedStandardInfo(row.id))),
    nextCursor: visible.length > limit ? encodeCursor(page[page.length - 1].id) : null,
  };
}

export async function getStandard(
  env: Env, ctx: PartnerContext, standardId: string,
): Promise<StandardLookup<StandardDTO>> {
  const refusal = await refusalFor(env, ctx, standardId);
  if (refusal) return refusal;
  const row = await env.DB.prepare(`SELECT ${DETAIL_COLUMNS} FROM standards WHERE id = ?`)
    .bind(standardId).first<StandardCatalogRow>();
  // Checked again: the row can have been demoted between the two reads.
  if (!row || !isEntitledStandard(ctx, row)) return { ok: false, code: 'not_found' };
  return { ok: true, data: standardDTO(row, publicOrigin(env), curatedStandardInfo(row.id), true) };
}

export async function getOutline(
  env: Env, ctx: PartnerContext, standardId: string,
): Promise<StandardLookup<OutlineDTO>> {
  const refusal = await refusalFor(env, ctx, standardId);
  if (refusal) return refusal;
  const row = await env.DB.prepare(
    `SELECT ${SOURCE_COLUMNS}, outline_json, sections_json FROM standards WHERE id = ?`,
  ).bind(standardId).first<StandardSourceRow & { outline_json: string | null; sections_json: string | null }>();
  if (!row || !isEntitledStandard(ctx, row)) return { ok: false, code: 'not_found' };
  return { ok: true, data: outlineDTO(row, curatedStandardInfo(row.id)) };
}

/** The names listStandards accepts as `collection`. A standard filed under two counts in both. */
export async function listCollections(env: Env, ctx: PartnerContext): Promise<CollectionDTO[]> {
  const { results } = await env.DB.prepare(
    "SELECT id, status, collection FROM standards WHERE status = 'Active'",
  ).all<{ id: string; status: string; collection: string | null }>();
  const counts = new Map<string, number>();
  for (const row of results) {
    if (!isEntitledStandard(ctx, row)) continue;
    for (const name of new Set(collectionNames(row.collection))) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts].map(([name, standard_count]) => ({ name, standard_count }))
    .sort((a, b) => a.name.localeCompare(b.name, 'en'));
}

const _contract: PartnerRetrievalModule = {
  partnerSearchEnv, searchIlluminance, searchPassages, lookupDefinitions,
  listStandards, getStandard, getOutline, listCollections,
};
void _contract;
