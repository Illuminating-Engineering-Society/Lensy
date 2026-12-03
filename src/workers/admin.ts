/**
 * Lensy Admin Endpoints
 *
 * Operations that touch Vectorize directly. Vectorize has no public "list
 * vectors" API; the Worker is the only context with a binding, so anything
 * that needs to walk the index lives here.
 *
 * Auth: requireAdminAccess() — an SSO session with admin rights (the IdP
 * `administrator` role, or a Lensy invite row with role 'admin'), or the
 * LUCIUS_API_SECRET bearer for scripts and cron. See workers/session.ts.
 *
 * Endpoints:
 *   POST /api/admin/scan-orphans
 *     Random-vector probe to discover standard_id values present in
 *     Vectorize that no longer have a row in the D1 standards table.
 *     Read-only; never deletes.
 *
 *   POST /api/admin/delete-orphans
 *     Body: { ids: string[] } — exact vector IDs to delete. Caller must
 *     have built this list from a previous scan-orphans run.
 *
 *   POST /api/admin/flush-cache
 *     Bump the corpus data version, invalidating all cached search
 *     responses. Use after out-of-band data changes (direct D1 writes,
 *     sync-metadata.js) that bypass the ingest endpoints.
 *
 *   GET /api/admin/search-log.csv
 *     Staff-only CSV export of the anonymous search-query log
 *     (?from=&to=&limit=). No user-identifying data by design.
 *
 *   GET /api/admin/index-status
 *     Full-indexing confidence report: per standard, the chunk/page coverage
 *     stats written at ingest time PLUS a live Vectorize spot-check that the
 *     first/middle/last chunk vectors actually exist (?verify=0 to skip).
 *
 *   GET /api/admin/analytics
 *     Aggregates of the anonymous search + interaction logs for the staff
 *     dashboard (?days=30). Computed in SQL — the CSV exports stay the way
 *     to pull raw rows.
 *
 *   GET /api/admin/device-resets
 *     The device-limit reset queue as JSON (the CSV export's dashboard
 *     sibling), with per-status counts.
 */

import { bumpDataVersion, getDataVersion } from '../lib/cache';
import { requireAdminAccess } from './session';
import { readAccessMode, writeAccessMode, parseAccessMode } from '../lib/access-mode';
import { getSsoState, isStagingRequest } from '../lib/sso';
import { sendDeviceResetDecisionEmail } from '../lib/email';
import { readTrendingTopics, refreshTrendingTopics } from '../lib/trending-topics';
import { parseAnalyticsWindow, logScope, hasColumn, type AnalyticsWindow, type SqlScope } from '../lib/analytics-scope';
import { REFERENCES_HEADING_RE } from '../lib/chunker.js';
import { toLibraryUrlOrNull } from '../lib/library-url.js';
import { lookupMemberNumbers } from '../lib/people-lookup';
import { parseIlluminanceTables, presentIlluminanceTable, unlistedTableRefs } from '../lib/illuminance-tables.js';
import { parsePageLabels } from '../lib/page-labels.js';
import type { StandardRow } from '../types';

interface IndexStatusRow {
  id: string; title: string; status: string; indexedAt: string | null;
  chunkCount: number | null; pageCount: number | null; pagesWithChunks: number | null;
  pageCoveragePct: number | null; chunkTypes: Record<string, number> | null;
  applicationRows: number;
  vectorSpotCheck: { probed: number; found: number; missing: string[] } | { error: string } | null;
  /**
   * The illuminance rows' own vectors (id = the row code), first and last row
   * probed. Rows without vectors are unreachable by search — RP-3-26 and
   * RP-4-26 sat that way after a dashboard ingest (Dan, 10/20/26).
   */
  appVectorSpotCheck: { probed: number; found: number; missing: string[] } | { error: string } | null;
  /** Catalogue gaps staff fix in Edit (client 10/15/26 #1). */
  missingLibraryLink: boolean;
  missingPublishedDate: boolean;
  /**
   * A current standard with no Vitrium Doc ID cannot be granted: a webstore
   * lease or a comp is recorded and the reader still cannot open it (2026-10-28).
   */
  missingVitriumDocId: boolean;
  /** The webstore's 3-year-lease page is on record (client 10/15/26 #3). */
  hasLeaseLink: boolean;
  /**
   * Pages that produced no indexed text, from the last ingest (recorded since
   * 2026-10-29; null before — re-ingest to get the list), and the Library link
   * the dashboard opens each one with, so staff can SEE whether a page is a
   * figure or a scan (expected) or ordinary text (a parse problem).
   */
  pagesWithoutChunks: number[] | null;
  libraryUrl: string | null;
  warnings: string[];
}

const EMBED_MODEL = '@cf/baai/bge-base-en-v1.5';
const SCAN_DEFAULT_PASSES = 8;
// Vectorize caps topK at 20 when returnMetadata is 'all', and the scan CANNOT
// drop the metadata — standard_id is the only thing it reads. At 100 every
// query threw, so this endpoint answered 500 for its own default and the orphan
// tool has never run as shipped. Measured 2026-08-29.
const SCAN_TOPK = 20;
// getByIds caps at 20 IDs per call — measured the same way: 20 returns, 25
// throws. The old 100 meant enumerate-ids also 500'd for every input.
const PROBE_BATCH = 20;
// deleteByIds caps at 100 per call — a different limit from getByIds' 20, so the
// two cannot share a constant. Measured 2026-08-29: 100 deletes, 200 throws, and
// at the old 200 this endpoint 500'd for any list longer than that.
const DELETE_BATCH = 100;

/**
 * Vector IDs that have no `standards` row BY DESIGN, and must never be reported
 * as orphans — still less deleted.
 *
 * ANSI/IES LS-1 is the definitions source (client DO33): it is ingested from the
 * ies.org glossary REST collection, not from a PDF, so it has no standards row
 * and its 1,311 `LS-1-DEF-*` vectors match the orphan test exactly. The tool's
 * happy path ends in a delete, and the one thing it pointed at was the whole
 * Definitions content type.
 */
const NON_STANDARD_VECTOR_RE = /^LS-1-DEF-/i;

/**
 * Gate for every admin endpoint: SSO admin session or staff bearer. Returns a
 * Response to short-circuit with, or null when authorized.
 */
const requireAuth = requireAdminAccess;

/**
 * Discover orphan standard_ids in Vectorize.
 *
 * Strategy: Vectorize doesn't let you enumerate IDs, but every chunk vector
 * carries a `standard_id` in its metadata. We run several queries with
 * pseudo-random query vectors and a high topK, union the standard_ids we
 * see, and compare against the D1 standards table. Anything in Vectorize
 * but not in D1 is an orphan.
 *
 * This is heuristic — a standard with very few vectors that all happen to
 * sit far from our random probes can be missed in a single run. The script
 * caller can re-run for higher confidence.
 */
export async function handleAdminScanOrphans(request: Request, env: Env): Promise<Response> {
  const denied = await requireAuth(request, env);
  if (denied) return denied;

  const body = await safeJson(request);
  const passes = Math.min(32, Math.max(1, body?.passes || SCAN_DEFAULT_PASSES));
  // Clamped to the metadata limit, not to what the caller asked for: a larger
  // topK does not return more, it throws.
  const topK = Math.min(SCAN_TOPK, Math.max(10, body?.topK || SCAN_TOPK));

  const validStandards = await fetchValidStandardIds(env.DB);

  const seenStandards = new Map<string, { count: number; sampleIds: Set<string> }>(); // standard_id → …
  const proseTexts = [
    'lighting recommendations',
    'illuminance category',
    'maintained illuminance',
    'general notes annex',
    'sports outdoor pedestrian',
    'parking garage warehouse',
    'office classroom hospital',
    'energy controls daylighting',
  ];

  for (let pass = 0; pass < passes; pass++) {
    // Use varied prose so embeddings cover different parts of the space.
    const text = proseTexts[pass % proseTexts.length];
    const embRes = await env.AI.run(EMBED_MODEL, { text: [text] }) as unknown as { data: number[][] };
    const queryVector = embRes.data[0];

    const result = await env.VECTORIZE.query(queryVector, {
      topK,
      returnMetadata: 'all',
    });

    for (const match of result.matches || []) {
      const stdId = (match.metadata?.standard_id || match.metadata?.standard_code) as string | undefined;
      if (!stdId) continue;
      // A definition vector has no standards row and never will (see
      // NON_STANDARD_VECTOR_RE). Recognised by BOTH its id shape and its
      // chunk_type, because either alone would be one rename away from
      // reporting the glossary as deletable.
      if (NON_STANDARD_VECTOR_RE.test(match.id) || match.metadata?.chunk_type === 'definition') continue;
      let entry = seenStandards.get(stdId);
      if (!entry) {
        entry = { count: 0, sampleIds: new Set() };
        seenStandards.set(stdId, entry);
      }
      entry.count++;
      if (entry.sampleIds.size < 5) entry.sampleIds.add(match.id);
    }
  }

  const summary = [...seenStandards.entries()].map(([stdId, info]) => ({
    standardId: stdId,
    seenInProbes: info.count,
    sampleVectorIds: [...info.sampleIds],
    isOrphan: !validStandards.has(stdId),
    isValid: validStandards.has(stdId),
  })).sort((a, b) => b.seenInProbes - a.seenInProbes);

  const orphans = summary.filter(s => s.isOrphan);

  return jsonResponse({
    passes,
    topK,
    validStandardsInD1: [...validStandards],
    standardsSeenInVectorize: summary.length,
    orphanStandards: orphans.map(o => o.standardId),
    detail: summary,
    note: 'Heuristic scan — re-run for higher confidence. To delete, build a full ID list from `sampleVectorIds` and call /api/admin/delete-orphans.',
  });
}

/**
 * Enumerate which `${prefix}-chunk-N` IDs (N in [0, maxIndex]) actually
 * exist in Vectorize. Used after a scan to build a complete deletion list
 * for a given orphan standard prefix.
 *
 * Body: { prefixes: string[], maxIndex?: number = 600 }
 */
export async function handleAdminEnumerateIds(request: Request, env: Env): Promise<Response> {
  const denied = await requireAuth(request, env);
  if (denied) return denied;
  const body = await safeJson(request);
  const prefixes = Array.isArray(body?.prefixes) ? body.prefixes.filter((p: unknown): p is string => typeof p === 'string') : [];
  const maxIndex = Math.min(2000, Math.max(0, body?.maxIndex ?? 600));
  if (prefixes.length === 0) return jsonResponse({ error: 'prefixes[] required' }, 400);

  // At 20 IDs per call a wide range becomes a lot of subrequests, and a Worker
  // that trips that limit fails with the same opaque 500 this endpoint used to
  // give. Refuse up front, naming the arithmetic, rather than half-answering.
  const batches = prefixes.length * Math.ceil((maxIndex + 1) / PROBE_BATCH);
  if (batches > 400) {
    return jsonResponse({
      error: `That range needs ${batches} Vectorize calls (${PROBE_BATCH} IDs each), which will exceed the Worker's `
           + 'subrequest budget. Narrow maxIndex, or send fewer prefixes per request.',
    }, 400);
  }

  const found: Record<string, string[]> = {};

  for (const prefix of prefixes) {
    found[prefix] = [];
    for (let start = 0; start <= maxIndex; start += PROBE_BATCH) {
      const ids: string[] = [];
      for (let n = start; n < Math.min(start + PROBE_BATCH, maxIndex + 1); n++) {
        ids.push(`${prefix}-chunk-${n}`);
      }
      const res = await env.VECTORIZE.getByIds(ids);
      for (const v of (res || [])) {
        if (v && v.id) found[prefix].push(v.id);
      }
    }
  }

  const totalFound = Object.values(found).reduce((s: number, arr: string[]) => s + arr.length, 0);
  return jsonResponse({ prefixes, maxIndex, totalFound, found });
}

/**
 * Delete an explicit list of vector IDs.
 *
 * The caller is responsible for the list — typically built by enumerating
 * `${standardId}-chunk-N` for N in a known range. We don't infer.
 */
export async function handleAdminDeleteOrphans(request: Request, env: Env): Promise<Response> {
  const denied = await requireAuth(request, env);
  if (denied) return denied;

  const body = await safeJson(request);
  const ids = Array.isArray(body?.ids) ? body.ids.filter((x: unknown): x is string => typeof x === 'string') : [];
  if (ids.length === 0) return jsonResponse({ error: 'ids[] required' }, 400);

  let deleted = 0;
  for (let i = 0; i < ids.length; i += DELETE_BATCH) {
    const batch = ids.slice(i, i + DELETE_BATCH);
    const res = await env.VECTORIZE.deleteByIds(batch);
    deleted += res?.count ?? batch.length;
  }

  // Corpus changed — invalidate all cached search responses.
  await bumpDataVersion(env.SESSIONS);

  return jsonResponse({ requested: ids.length, deleted });
}

/**
 * Staff-only CSV export of the anonymous search log (client request).
 *
 *   GET /api/admin/search-log.csv?from=2026-07-01&to=2026-07-08&limit=10000
 *
 * Columns: created_at, query, result_count, standards_referenced,
 * no_strong_match, cached, then — appended, so existing spreadsheets keep
 * their column positions — tier, ai_guide, audience and attempt:
 *   audience  'staff' for a search by IES staff (11/19/26 #7), else blank
 *   attempt   1 for a fresh question; 2, 3, … when the same reader rephrased
 *             their previous question within ten minutes (11/19/26 #4)
 * The table carries no user-identifying data by design (privacy requirement):
 * attempt is a counter, not an identifier, and no two rows can be linked.
 */
export async function handleAdminSearchLog(request: Request, env: Env): Promise<Response> {
  const denied = await requireAuth(request, env);
  if (denied) return denied;

  const url = new URL(request.url);
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  const limit = Math.min(50000, Math.max(1, parseInt(url.searchParams.get('limit') || '10000', 10) || 10000));

  const baseColumns = ['created_at', 'query', 'result_count', 'standards_referenced', 'no_strong_match', 'cached'];
  // Newest schema first: a database behind on migrations exports what it has.
  const columnSets = [
    [...baseColumns, 'tier', 'ai_guide', 'audience', 'attempt'],
    [...baseColumns, 'tier', 'ai_guide'],
    baseColumns,
  ];
  const bindings: (string | number)[] = [];
  let where = ' WHERE 1=1';
  if (from) { where += ' AND created_at >= ?'; bindings.push(from); }
  if (to) { where += ' AND created_at <= ?'; bindings.push(to); }
  bindings.push(limit);

  let columns = baseColumns;
  let rows: Record<string, unknown>[] = [];
  for (const [i, set] of columnSets.entries()) {
    try {
      const result = await env.DB.prepare(
        `SELECT ${set.join(', ')} FROM search_log${where} ORDER BY created_at DESC LIMIT ?`
      ).bind(...bindings).all<Record<string, unknown>>();
      rows = result.results || [];
      columns = set;
      break;
    } catch (err) {
      if (i === columnSets.length - 1 || !/no such column/i.test(err instanceof Error ? err.message : String(err))) throw err;
    }
  }

  const csv = [
    columns.join(','),
    ...rows.map(r => columns.map(c => csvCell(r[c])).join(',')),
  ].join('\r\n');

  return new Response(csv, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="lensy-search-log.csv"',
    },
  });
}

/**
 * Staff-only CSV export of the anonymous interaction log (client DO078).
 *
 *   GET /api/admin/search-events.csv?from=2026-08-01&to=2026-08-31&event=open_in_library&limit=10000
 *
 * The companion to search-log.csv: that one says what was asked, this one says
 * what was opened. Joining them on `query` is what turns "which cards people
 * click on first" into a measurement — and, once there is enough of it, into a
 * ranking prior. Same privacy contract: the table holds nothing personal.
 */
export async function handleAdminSearchEvents(request: Request, env: Env): Promise<Response> {
  const denied = await requireAuth(request, env);
  if (denied) return denied;

  const url = new URL(request.url);
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  const event = url.searchParams.get('event');
  const limit = Math.min(50000, Math.max(1, parseInt(url.searchParams.get('limit') || '10000', 10) || 10000));

  let sql = `
    SELECT created_at, event, query, standard_id, result_type, position, section,
           page_number, content_types, extra
    FROM search_events WHERE 1=1
  `;
  const bindings: (string | number)[] = [];
  if (from) { sql += ' AND created_at >= ?'; bindings.push(from); }
  if (to) { sql += ' AND created_at <= ?'; bindings.push(to); }
  if (event) { sql += ' AND event = ?'; bindings.push(event); }
  sql += ' ORDER BY created_at DESC LIMIT ?';
  bindings.push(limit);

  let rows: Record<string, unknown>[] = [];
  try {
    const result = await env.DB.prepare(sql).bind(...bindings).all<Record<string, unknown>>();
    rows = result.results || [];
  } catch (err) {
    // The table only exists once migration 0013 has been applied; an empty
    // export is a truer answer than a 500.
    console.error('search event export failed (non-fatal):', err instanceof Error ? err.message : String(err));
  }

  const columns = [
    'created_at', 'event', 'query', 'standard_id', 'result_type', 'position',
    'section', 'page_number', 'content_types', 'extra',
  ];
  const csv = [
    columns.join(','),
    ...rows.map(r => columns.map(c => csvCell(r[c])).join(',')),
  ].join('\r\n');

  return new Response(csv, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="lensy-search-events.csv"',
    },
  });
}

/**
 * Staff-only CSV of searches per account per day (Dan, 2026-11-02; 0028).
 *
 *   GET /api/admin/search-usage.csv?from=2026-11-01&to=2026-11-30&limit=50000
 *
 * Personal (email per row) and content-free: day, email, IES ID, tier,
 * searches. Never joined to search_log — see migration 0028. The IES ID (member
 * number) is read from AuthIES at download time (lib/people-lookup.ts); blank
 * when AuthIES does not know it or cannot be reached.
 */
export async function handleAdminSearchUsage(request: Request, env: Env): Promise<Response> {
  const denied = await requireAuth(request, env);
  if (denied) return denied;

  const url = new URL(request.url);
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  const limit = Math.min(100000, Math.max(1, parseInt(url.searchParams.get('limit') || '50000', 10) || 50000));

  let sql = 'SELECT day, email, person_uuid, tier, searches FROM search_usage_daily WHERE 1=1';
  const bindings: (string | number)[] = [];
  if (from) { sql += ' AND day >= ?'; bindings.push(from.slice(0, 10)); }
  if (to) { sql += ' AND day <= ?'; bindings.push(to.slice(0, 10)); }
  sql += ' ORDER BY day DESC, searches DESC, email LIMIT ?';
  bindings.push(limit);

  let rows: Record<string, unknown>[] = [];
  try {
    const result = await env.DB.prepare(sql).bind(...bindings).all<Record<string, unknown>>();
    rows = result.results || [];
  } catch (err) {
    // Migration 0028 not applied yet: an empty export, not a 500.
    console.error('search usage export failed (non-fatal):', err instanceof Error ? err.message : String(err));
  }

  // Dan, 2026-11-02: "IES ID (account number) would help long-term analytics."
  const memberNumbers = await lookupMemberNumbers(env, request.url, rows.map(r => r.person_uuid as string | null));
  for (const r of rows) {
    r.ies_id = memberNumbers.get(String(r.person_uuid ?? '').toLowerCase()) ?? '';
  }

  const columns = ['day', 'email', 'ies_id', 'tier', 'searches'];
  const csv = [
    columns.join(','),
    ...rows.map(r => columns.map(c => csvCell(r[c])).join(',')),
  ].join('\r\n');

  return new Response(csv, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      // Shane, 2026-11-02: search_usage_YYYYMMDDHHMM.csv (UTC).
      'Content-Disposition': `attachment; filename="search_usage_${exportStamp()}.csv"`,
    },
  });
}

/** YYYYMMDDHHMM in UTC, for export filenames. */
export function exportStamp(now: Date = new Date()): string {
  return now.toISOString().slice(0, 16).replace(/[-T:]/g, '');
}

/**
 * CSV-escape one cell. Also neutralizes spreadsheet formula injection —
 * queries are user-supplied free text, and staff open this file in Excel.
 */
function csvCell(v: unknown): string {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Full-indexing confidence report (client requirement: high confidence that
 * every standard is indexed in its entirety before launch).
 *
 *   GET /api/admin/index-status[?verify=0]
 *
 * Per standard (from D1, populated at ingest):
 *   chunkCount / pageCount / pagesWithChunks / coverage % / chunk-type mix /
 *   application row count / indexed_at
 * Plus a live Vectorize spot-check (verify=1, default): the first, middle and
 * last chunk vector ids are fetched from the correct index (main or
 * deprecated) — any gap means the index and D1 disagree and the standard
 * needs re-ingesting.
 *
 * Warnings flag: missing stats (pre-0006 ingest), page coverage below 60%,
 * zero application rows for a NEW_TABLE-era standard, failed spot-checks.
 */
// ── Two index warnings staff can act on (Dan, 10/29/26: "What's the best way
//    for me to evaluate any 'reference chunk' and 'only % produced chunks'
//    index warnings?") ──────────────────────────────────────────────────────

/**
 * The References heading in a standard's indexed outline: the entry, null when
 * the outline has none, undefined when there is no outline to read.
 */
export function findReferencesHeading(
  outlineJson: string | null | undefined,
): { label: string; page: number | null } | null | undefined {
  let outline: unknown;
  try { outline = outlineJson ? JSON.parse(outlineJson) : null; } catch { return undefined; }
  if (!Array.isArray(outline) || outline.length === 0) return undefined;
  for (const e of outline) {
    if (!e || typeof e.title !== 'string') continue;
    const number = typeof e.number === 'string' ? e.number.trim() : '';
    const title = e.title.trim();
    if (REFERENCES_HEADING_RE.test(title) || REFERENCES_HEADING_RE.test(`${number} ${title}`.trim())) {
      return { label: `${number} ${title}`.trim(), page: typeof e.page === 'number' ? e.page : null };
    }
  }
  return null;
}

/**
 * Zero reference chunks is normal for a standard with no References section,
 * so the outline decides: no References heading → no warning; a heading with
 * nothing indexed under it → a real problem, named with its page (re-ingesting
 * reruns the same reader, so it goes to S-FX, not to a re-ingest). No outline
 * (ingested before 2026-08) → the manual check.
 */
export function referencesWarning(heading: { label: string; page: number | null } | null | undefined): string | null {
  if (heading === null) return null;
  if (heading === undefined) {
    return 'No reference entries indexed. Check the table of contents: no References/Bibliography section means nothing is missing; if it has one, report this standard to S-FX.';
  }
  return `"${heading.label}"${heading.page != null ? ` (p. ${heading.page})` : ''} is in the outline, but none of its entries were indexed — report this standard to S-FX (re-ingesting will not fix it).`;
}

/** "1–4, 12, 30–33" */
export function compactPageList(pages: readonly number[]): string {
  const sorted = [...new Set(pages)].filter(n => Number.isInteger(n)).sort((a, b) => a - b);
  const runs: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    runs.push(i === j ? String(sorted[i]) : `${sorted[i]}–${sorted[j]}`);
    i = j;
  }
  return runs.join(', ');
}

/**
 * Low page coverage is usually fine — covers, figures, full-page tables and
 * scanned pages carry no extractable text — so the warning names the pages
 * to look at. Before the list was recorded, it says how to get it.
 */
export function coverageWarning(pct: number, pagesWithoutChunks: readonly number[] | null): string {
  if (pagesWithoutChunks && pagesWithoutChunks.length > 0) {
    return `Only ${pct}% of pages produced text. No text on pages ${compactPageList(pagesWithoutChunks)} — open them: figures, full-page tables or scans are expected; ordinary text pages mean a parse problem (report to S-FX).`;
  }
  return `Only ${pct}% of pages produced text — re-ingest to record which pages, or open the PDF: figures, full-page tables or scans are expected; ordinary text pages mean a parse problem.`;
}

export async function handleAdminIndexStatus(request: Request, env: Env): Promise<Response> {
  const denied = await requireAuth(request, env);
  if (denied) return denied;

  const url = new URL(request.url);
  const verify = url.searchParams.get('verify') !== '0';

  const [standardsRes, appCountsRes, appEndsRes] = await Promise.all([
    env.DB.prepare(`
      SELECT id, title, full_designation, status, chunk_count, page_count,
             coverage_json, outline_json, indexed_at, vitrium_web_url, published_date, buy_url, vitrium_doc_id
      FROM standards ORDER BY id
    `).all<StandardRow>(),
    env.DB.prepare(`
      SELECT Standard AS standard, COUNT(*) AS n
      FROM applications WHERE Active = 1 GROUP BY Standard
    `).all<{ standard: string; n: number }>(),
    env.DB.prepare(`
      SELECT Standard AS standard, MIN(code) AS first, MAX(code) AS last
      FROM applications WHERE Active = 1 GROUP BY Standard
    `).all<{ standard: string; first: string; last: string }>(),
  ]);
  // "List Illuminance Tables" (Dan, 11/09/26 #2: "make sure the indexing never
  // misses one or misrepresents one"): the curated list beside the tables search
  // actually returns rows from. Separate reads that fail soft — before
  // migration 0030 the columns do not exist and the report must still load.
  const [listedRes, tableRefsRes] = await Promise.all([
    env.DB.prepare('SELECT id, has_illuminance_tables, illuminance_tables_json, page_labels_json FROM standards')
      .all<{ id: string; has_illuminance_tables: number; illuminance_tables_json: string | null; page_labels_json: string | null }>()
      .catch(() => null),
    env.DB.prepare(
      "SELECT Standard AS standard, Table_Ref AS ref FROM applications WHERE Active = 1 AND Table_Ref IS NOT NULL AND Table_Ref <> '' GROUP BY Standard, Table_Ref",
    ).all<{ standard: string; ref: string }>().catch(() => null),
  ]);
  const illuminanceListing = new Map((listedRes?.results || []).map(r => [r.id, r]));
  const searchTableRefs = new Map<string, string[]>();
  for (const r of tableRefsRes?.results || []) {
    if (!searchTableRefs.has(r.standard)) searchTableRefs.set(r.standard, []);
    searchTableRefs.get(r.standard)!.push(r.ref);
  }
  const appEnds = new Map((appEndsRes.results || []).map(r => [r.standard, [r.first, r.last]] as [string, string[]]));

  const appCounts = new Map((appCountsRes.results || []).map(r => [r.standard, r.n] as [string, number]));

  const report: IndexStatusRow[] = [];
  for (const std of standardsRes.results || []) {
    let coverage = null;
    try { coverage = std.coverage_json ? JSON.parse(std.coverage_json) : null; } catch { /* ignore */ }

    const row: IndexStatusRow = {
      id: std.id,
      title: std.title,
      status: std.status,
      indexedAt: std.indexed_at,
      chunkCount: std.chunk_count,
      pageCount: std.page_count,
      pagesWithChunks: coverage?.pagesWithChunks ?? null,
      pageCoveragePct: (std.page_count && coverage?.pagesWithChunks != null)
        ? Math.round((coverage.pagesWithChunks / std.page_count) * 100)
        : null,
      chunkTypes: coverage?.byType ?? null,
      applicationRows: appCounts.get(std.id) || 0,
      vectorSpotCheck: null,
      appVectorSpotCheck: null,
      missingLibraryLink: !String(std.vitrium_web_url ?? '').trim(),
      missingPublishedDate: !String(std.published_date ?? '').trim(),
      // LS-1 is the free ies.org glossary: nothing to grant.
      missingVitriumDocId: std.status !== 'Deprecated' && std.id !== 'LS-1' && !String(std.vitrium_doc_id ?? '').trim(),
      hasLeaseLink: !!String(std.buy_url ?? '').trim(),
      pagesWithoutChunks: Array.isArray(coverage?.pagesWithoutChunks) ? coverage.pagesWithoutChunks : null,
      libraryUrl: toLibraryUrlOrNull(std.vitrium_web_url),
      warnings: [],
    };

    // "Can you program a 'warning' for any entries without a 'lighting library
    // link' or without 'publication date'?" (client 10/15/26 #1). Every status:
    // a deprecated edition is still listed (table view) and opened from version
    // comparisons, so it needs both too. Staff fix them in Edit.
    if (row.missingLibraryLink) {
      row.warnings.push('No Lighting Library link — readers cannot open it from IES Lens. Add it in Edit.');
    }
    if (row.missingPublishedDate) {
      row.warnings.push('No publication date — List Standards falls back to the edition year. Add it in Edit.');
    }
    if (row.missingVitriumDocId) {
      row.warnings.push('No Vitrium Doc ID — a webstore lease or comp of it cannot be granted. Add it in Edit.');
    }

    if (std.chunk_count == null) {
      row.warnings.push('No coverage stats — ingested before migration 0006; re-ingest to record them.');
    }
    if (row.pageCoveragePct != null && row.pageCoveragePct < 60) {
      row.warnings.push(coverageWarning(row.pageCoveragePct, row.pagesWithoutChunks));
    }
    if ((coverage?.byType?.reference ?? 0) === 0 && std.status !== 'Deprecated' && std.chunk_count != null) {
      const warning = referencesWarning(findReferencesHeading(std.outline_json));
      if (warning) row.warnings.push(warning);
    }

    if (std.status !== 'Deprecated' && listedRes) {
      const listing = illuminanceListing.get(std.id);
      const listed = listing ? parseIlluminanceTables(listing.illuminance_tables_json) : [];
      const refs = searchTableRefs.get(std.id) || [];
      if (!listing?.has_illuminance_tables) {
        if (listed.length > 0) {
          row.warnings.push(`List Illuminance Tables: ${listed.length} table(s) pre-filled from the index, awaiting review — check them in Edit and tick "Has illuminance table?" to publish.`);
        } else if (refs.length > 0) {
          row.warnings.push(`Not on List Illuminance Tables, but search returns illuminance rows from ${refs.join(', ')}. Tick "Has illuminance table?" in Edit and add them.`);
        }
      } else {
        const missing = unlistedTableRefs(listed, refs);
        const them = missing.length === 1 ? 'it' : 'them';
        if (missing.length > 0) {
          row.warnings.push(`List Illuminance Tables is missing ${missing.join(', ')} — search returns illuminance rows from ${them}. Add ${them} in Edit.`);
        }
        const labels = parsePageLabels(listing.page_labels_json);
        const moved = listed.filter(t => presentIlluminanceTable(t, labels).stale);
        if (moved.length > 0) {
          row.warnings.push(`List Illuminance Tables: the printed page of ${moved.map(t => `"${t.title}"`).join(', ')} changed after a re-ingest — re-check in Edit.`);
        }
      }
    }

    if (verify && (std.chunk_count ?? 0) > 0) {
      const index = std.status === 'Deprecated' ? env.VECTORIZE_DEPRECATED : env.VECTORIZE;
      if (index) {
        const n = std.chunk_count ?? 0;
        const probeIdxs = [...new Set([0, Math.floor((n - 1) / 2), n - 1])];
        try {
          const got = await index.getByIds(probeIdxs.map(i => `${std.id}-chunk-${i}`));
          const foundIds = new Set((got || []).map((v: { id: string }) => v.id));
          const missing = probeIdxs
            .map(i => `${std.id}-chunk-${i}`)
            .filter(id => !foundIds.has(id));
          row.vectorSpotCheck = { probed: probeIdxs.length, found: probeIdxs.length - missing.length, missing };
          if (missing.length > 0) {
            row.warnings.push(`Vectorize spot-check missing ${missing.length}/${probeIdxs.length} probes — re-ingest this standard.`);
          }
        } catch (err) {
          row.vectorSpotCheck = { error: err instanceof Error ? err.message : String(err) };
        }
      }
    }

    const ends = appEnds.get(std.id);
    if (verify && ends && std.status !== 'Deprecated') {
      const ids = [...new Set(ends.filter(Boolean))];
      try {
        const got = await env.VECTORIZE.getByIds(ids);
        const foundIds = new Set((got || []).map((v: { id: string }) => v.id));
        const missing = ids.filter(id => !foundIds.has(id));
        row.appVectorSpotCheck = { probed: ids.length, found: ids.length - missing.length, missing };
        if (missing.length > 0) {
          row.warnings.push(`Illuminance rows have no search vectors (${missing.length}/${ids.length} probes missing) — search cannot return them. Run "Re-index illuminance rows" in Maintenance.`);
        }
      } catch (err) {
        row.appVectorSpotCheck = { error: err instanceof Error ? err.message : String(err) };
      }
    }

    report.push(row);
  }

  const withWarnings = report.filter(r => r.warnings.length > 0);
  return jsonResponse({
    totals: {
      standards: report.length,
      active: report.filter(r => r.status !== 'Deprecated').length,
      deprecated: report.filter(r => r.status === 'Deprecated').length,
      totalChunks: report.reduce((s, r) => s + (r.chunkCount || 0), 0),
      totalApplicationRows: report.reduce((s, r) => s + r.applicationRows, 0),
      standardsWithWarnings: withWarnings.length,
    },
    warnings: withWarnings.map(r => ({ id: r.id, warnings: r.warnings })),
    standards: report,
  });
}

/**
 * Invalidate all cached search responses by bumping the data version.
 * Cheap (one KV write); old entries simply stop being read and expire.
 */
export async function handleAdminFlushCache(request: Request, env: Env): Promise<Response> {
  const denied = await requireAuth(request, env);
  if (denied) return denied;

  await bumpDataVersion(env.SESSIONS);
  const dataVersion = await getDataVersion(env.SESSIONS);

  return jsonResponse({ success: true, dataVersion });
}

/**
 * The staff-only lockdown switch (lib/access-mode.ts).
 *
 * GET  /api/admin/access-mode            → AccessModeState + scope
 * POST /api/admin/access-mode {mode}     → the same, after writing
 *
 * Scoped to the host the dashboard was opened on: toggling on staging never
 * touches production. Takes effect within ~60s (KV edge propagation).
 */
export async function handleAdminAccessMode(request: Request, env: Env): Promise<Response> {
  const denied = await requireAuth(request, env);
  if (denied) return denied;

  const scope = isStagingRequest(request.url) ? 'stg' : 'prod';

  if (request.method === 'POST') {
    let body: { mode?: unknown } = {};
    try { body = await request.json() as { mode?: unknown }; } catch { /* validated below */ }
    const mode = parseAccessMode(body.mode);
    if (!mode) {
      return jsonResponse({ error: "mode must be 'open' or 'staff_only'" }, 400);
    }
    const sso = await getSsoState(request, env);
    const by = sso.state === 'ok' ? sso.user.email : 'script';
    await writeAccessMode(env, scope, mode, by);
    console.log('access_mode_changed', { scope, mode, by });
  }

  const state = await readAccessMode(env, scope, { fresh: true });
  return jsonResponse({ ...state, scope });
}

/**
 * Multipart upload of a large PDF into the PDFS R2 bucket.
 *
 * wrangler caps `r2 object put` at 300 MiB; the R2 binding has no such limit
 * when fed multipart parts. Client: scripts/r2-upload-large.js.
 *
 * POST /api/admin/r2-multipart?action=create&key=<key>
 *   → { uploadId }
 * POST /api/admin/r2-multipart?action=part&key=<key>&uploadId=<id>&partNumber=<n>
 *   (raw part bytes as body; all parts equal size except the last, ≥5 MiB)
 *   → { partNumber, etag }
 * POST /api/admin/r2-multipart?action=complete&key=<key>
 *   Body: { uploadId, parts: [{ partNumber, etag }] } → { key, size }
 * POST /api/admin/r2-multipart?action=abort&key=<key>
 *   Body: { uploadId } → { aborted: true }
 */
export async function handleAdminR2Multipart(request: Request, env: Env): Promise<Response> {
  const denied = await requireAuth(request, env);
  if (denied) return denied;

  const url = new URL(request.url);
  const action = url.searchParams.get('action');
  const key = url.searchParams.get('key') || '';

  // Same namespaces the ingest pipeline writes to — plus the staff dashboard's
  // job staging (ingest-jobs/<jobId>/source.pdf), for files too large for a
  // single-request upload — and the self-hosted tutorial videos and posters
  // (tutorials/<slug>.mp4|.jpg, workers/tutorials.ts). Nothing else is writable.
  if (!/^(standards|deprecated)\/[^/]+\.pdf$|^ingest-jobs\/[^/]+\/source\.pdf$|^tutorials\/[a-z0-9]+(?:-[a-z0-9]+)*\.(?:mp4|jpg)$/.test(key)) {
    return jsonResponse({ error: 'key must be standards/<file>.pdf, deprecated/<file>.pdf, ingest-jobs/<jobId>/source.pdf or tutorials/<slug>.mp4|.jpg' }, 400);
  }

  if (action === 'create') {
    const upload = await env.PDFS.createMultipartUpload(key);
    return jsonResponse({ uploadId: upload.uploadId, key });
  }

  if (action === 'part') {
    const uploadId = url.searchParams.get('uploadId');
    const partNumber = parseInt(url.searchParams.get('partNumber') || '', 10);
    if (!uploadId || !Number.isInteger(partNumber) || partNumber < 1) {
      return jsonResponse({ error: 'uploadId and partNumber (≥1) required' }, 400);
    }
    if (!request.body) return jsonResponse({ error: 'request body (part bytes) required' }, 400);
    const upload = env.PDFS.resumeMultipartUpload(key, uploadId);
    const part = await upload.uploadPart(partNumber, request.body);
    return jsonResponse({ partNumber: part.partNumber, etag: part.etag });
  }

  if (action === 'complete') {
    const body = await safeJson(request);
    if (!body.uploadId || !Array.isArray(body.parts)) {
      return jsonResponse({ error: 'uploadId and parts[] required' }, 400);
    }
    const upload = env.PDFS.resumeMultipartUpload(key, body.uploadId);
    const object = await upload.complete(body.parts);
    return jsonResponse({ key, size: object.size, etag: object.httpEtag });
  }

  if (action === 'abort') {
    const body = await safeJson(request);
    if (!body.uploadId) return jsonResponse({ error: 'uploadId required' }, 400);
    const upload = env.PDFS.resumeMultipartUpload(key, body.uploadId);
    await upload.abort();
    return jsonResponse({ aborted: true });
  }

  return jsonResponse({ error: 'action must be create | part | complete | abort' }, 400);
}

// ─── Search & interaction analytics (staff dashboard, 2026-09-11) ─────────────

/**
 * GET /api/admin/analytics?days=30 — aggregates of the anonymous search log
 * and interaction log for the staff dashboard (/admin#analytics).
 *
 * Everything is computed in SQL so the dashboard never downloads raw rows —
 * the CSV exports above remain the way to pull the underlying data. Same
 * privacy contract as those exports: neither table carries user identity, so
 * there is nothing personal to aggregate. Each table fails soft (missing
 * migration → zeros plus a note), matching the CSV handlers' posture.
 */
/**
 * Searches per day, split by the tier that answered (client 10/16/26 #5:
 * "break out the 'Searches per day' graph into Subscribers vs
 * Non-Subscribers"). Rows logged before migration 0022 carry no tier and are
 * neither — the dashboard shows them as Unknown. A database without the column
 * still gets the plain per-day counts.
 */
async function searchesPerDay(env: Env, scope: SqlScope): Promise<{ results?: Record<string, unknown>[] }> {
  try {
    return await env.DB.prepare(`
      SELECT date(created_at) AS day, COUNT(*) AS searches,
             COALESCE(SUM(CASE WHEN tier = 'full' THEN 1 ELSE 0 END), 0) AS subscribers,
             COALESCE(SUM(CASE WHEN tier IN ('lite', 'guest', 'none') THEN 1 ELSE 0 END), 0) AS nonSubscribers
      FROM search_log WHERE ${scope.where}
      GROUP BY day ORDER BY day
    `).bind(...scope.binds).all<Record<string, unknown>>();
  } catch (err) {
    if (!/no such column: tier/i.test(err instanceof Error ? err.message : String(err))) throw err;
    return env.DB.prepare(`
      SELECT date(created_at) AS day, COUNT(*) AS searches
      FROM search_log WHERE ${scope.where}
      GROUP BY day ORDER BY day
    `).bind(...scope.binds).all<Record<string, unknown>>();
  }
}

/**
 * GET /api/admin/analytics — the window and what it counts (Dan, 11/19/26):
 *
 *   ?days=30                              the last N days (1–365), or
 *   ?from=2026-11-04&to=2026-11-06        a custom range of whole UTC days (#6)
 *   ?staff=1                              count IES staff searches too (#7)
 *   ?demo=1                               count the "Try searching for" demos too (#7)
 *
 * By default staff searches and exact copies of the demo searches are left
 * out of every figure, and `searches.excluded` says how many that was. The
 * window and both exclusions are one definition (lib/analytics-scope.ts),
 * shared with the trending topics.
 */
export async function handleAdminAnalytics(request: Request, env: Env): Promise<Response> {
  const denied = await requireAuth(request, env);
  if (denied) return denied;

  const url = new URL(request.url);
  const window = parseAnalyticsWindow(url.searchParams);
  if ('error' in window) return jsonResponse({ error: window.error }, 400);
  const includeStaff = url.searchParams.get('staff') === '1';
  const includeDemos = url.searchParams.get('demo') === '1';
  const [logHasAudience, logHasAttempt, eventsHaveAudience] = await Promise.all([
    hasColumn(env.DB, 'search_log', 'audience'),
    hasColumn(env.DB, 'search_log', 'attempt'),
    hasColumn(env.DB, 'search_events', 'audience'),
  ]);
  const scope = logScope(window, { includeStaff, includeDemos, hasAudience: logHasAudience });
  // Everything in the window, for the "N left out" figures.
  const everything = logScope(window, { includeStaff: true, includeDemos: true, hasAudience: logHasAudience });
  const withoutStaffOnly = logScope(window, { includeStaff: false, includeDemos: true, hasAudience: logHasAudience });

  const searches: Record<string, unknown> = {
    total: 0, cached: 0, noStrongMatch: 0, zeroResults: 0,
    perDay: [], topQueries: [], zeroResultQueries: [],
    excluded: { staff: 0, demo: 0 },
    // Rephrasings of a reader's own previous question (11/19/26 #4).
    retries: { recorded: 0, rephrased: 0, topRephrased: [] },
  };
  try {
    const [totals, perDay, topQueries, zeroResultQueries, allRows, nonStaffRows] = await Promise.all([
      env.DB.prepare(`
        SELECT COUNT(*) AS total,
               COALESCE(SUM(cached), 0) AS cached,
               COALESCE(SUM(CASE WHEN no_strong_match = 1 THEN 1 ELSE 0 END), 0) AS noStrongMatch,
               COALESCE(SUM(CASE WHEN result_count = 0 THEN 1 ELSE 0 END), 0) AS zeroResults
        FROM search_log WHERE ${scope.where}
      `).bind(...scope.binds).first<Record<string, number>>(),
      searchesPerDay(env, scope),
      // Grouped case-insensitively so "RP-6" and "rp-6" read as one query;
      // MIN(query) picks a deterministic representative spelling.
      env.DB.prepare(`
        SELECT MIN(query) AS query, COUNT(*) AS searches,
               COALESCE(SUM(CASE WHEN no_strong_match = 1 THEN 1 ELSE 0 END), 0) AS noStrongMatch,
               MAX(created_at) AS lastSeen
        FROM search_log WHERE ${scope.where}
        GROUP BY LOWER(TRIM(query))
        ORDER BY searches DESC, lastSeen DESC LIMIT 25
      `).bind(...scope.binds).all<Record<string, unknown>>(),
      // What people looked for and did NOT find — the corpus-gap signal.
      env.DB.prepare(`
        SELECT MIN(query) AS query, COUNT(*) AS searches, MAX(created_at) AS lastSeen
        FROM search_log
        WHERE ${scope.where} AND result_count = 0
        GROUP BY LOWER(TRIM(query))
        ORDER BY searches DESC, lastSeen DESC LIMIT 15
      `).bind(...scope.binds).all<Record<string, unknown>>(),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM search_log WHERE ${everything.where}`)
        .bind(...everything.binds).first<{ n: number }>(),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM search_log WHERE ${withoutStaffOnly.where}`)
        .bind(...withoutStaffOnly.binds).first<{ n: number }>(),
    ]);
    Object.assign(searches, totals ?? {});
    searches.perDay = perDay.results || [];
    searches.topQueries = topQueries.results || [];
    searches.zeroResultQueries = zeroResultQueries.results || [];
    // How many searches each exclusion would remove from this window — shown
    // whether or not it is switched on, so the toggle's effect is known.
    const all = allRows?.n || 0;
    const nonStaff = nonStaffRows?.n ?? all;
    const scopedWithDemos = includeStaff ? all : nonStaff;
    const withoutDemos = logScope(window, { includeStaff, includeDemos: false, hasAudience: logHasAudience });
    const kept = await env.DB.prepare(`SELECT COUNT(*) AS n FROM search_log WHERE ${withoutDemos.where}`)
      .bind(...withoutDemos.binds).first<{ n: number }>();
    searches.excluded = { staff: all - nonStaff, demo: scopedWithDemos - (kept?.n ?? scopedWithDemos) };

    if (logHasAttempt) {
      const [counts, rephrased] = await Promise.all([
        env.DB.prepare(`
          SELECT COALESCE(SUM(CASE WHEN attempt IS NOT NULL THEN 1 ELSE 0 END), 0) AS recorded,
                 COALESCE(SUM(CASE WHEN attempt >= 2 THEN 1 ELSE 0 END), 0) AS rephrased
          FROM search_log WHERE ${scope.where}
        `).bind(...scope.binds).first<Record<string, number>>(),
        // The questions readers could not get answered at the first try: the
        // text of each rephrasing, and how far into the retrying it came.
        env.DB.prepare(`
          SELECT MIN(query) AS query, COUNT(*) AS searches, MAX(attempt) AS maxAttempt, MAX(created_at) AS lastSeen
          FROM search_log WHERE ${scope.where} AND attempt >= 2
          GROUP BY LOWER(TRIM(query))
          ORDER BY maxAttempt DESC, searches DESC, lastSeen DESC LIMIT 15
        `).bind(...scope.binds).all<Record<string, unknown>>(),
      ]);
      searches.retries = {
        recorded: counts?.recorded || 0,
        rephrased: counts?.rephrased || 0,
        topRephrased: rephrased.results || [],
      };
    }
  } catch (err) {
    searches.note = `search_log unavailable: ${err instanceof Error ? err.message : String(err)}`;
  }

  const eventScope = logScope(window, {
    includeStaff, hasAudience: eventsHaveAudience, hasQuery: false,
  });
  const events: Record<string, unknown> = { total: 0, byEvent: [], topStandards: [] };
  try {
    const [byEvent, topStandards] = await Promise.all([
      env.DB.prepare(`
        SELECT event, COUNT(*) AS n
        FROM search_events WHERE ${eventScope.where}
        GROUP BY event ORDER BY n DESC
      `).bind(...eventScope.binds).all<{ event: string; n: number }>(),
      env.DB.prepare(`
        SELECT standard_id AS standardId, COUNT(*) AS n
        FROM search_events
        WHERE ${eventScope.where} AND standard_id IS NOT NULL AND standard_id <> ''
        GROUP BY standard_id ORDER BY n DESC LIMIT 15
      `).bind(...eventScope.binds).all<{ standardId: string; n: number }>(),
    ]);
    events.byEvent = byEvent.results || [];
    events.topStandards = topStandards.results || [];
    events.total = (byEvent.results || []).reduce((s, r) => s + (r.n || 0), 0);
  } catch (err) {
    // Table exists only once migration 0013 is applied — zeros, not a 500.
    events.note = `search_events unavailable (migration 0013 applied?): ${err instanceof Error ? err.message : String(err)}`;
  }

  // The AI Guide (client 10/27/26 (D)). Two different questions:
  //   searches — of the searches in the window that recorded the toggle
  //     (migration 0025), how many ran with the Guide on;
  //   accounts — of the accounts that have saved preferences at all, how many
  //     saved the Guide OFF. The Guide is on by default and only an explicit
  //     press is saved, so "no stored choice" means on.
  const aiGuide: Record<string, unknown> = {
    searchesOn: 0, searchesOff: 0, searchesUnrecorded: 0,
    accounts: 0, accountsOff: 0,
  };
  try {
    const [bySearch, byAccount] = await Promise.all([
      env.DB.prepare(`
        SELECT COALESCE(SUM(CASE WHEN ai_guide = 1 THEN 1 ELSE 0 END), 0) AS searchesOn,
               COALESCE(SUM(CASE WHEN ai_guide = 0 THEN 1 ELSE 0 END), 0) AS searchesOff,
               COALESCE(SUM(CASE WHEN ai_guide IS NULL THEN 1 ELSE 0 END), 0) AS searchesUnrecorded
        FROM search_log WHERE ${scope.where}
      `).bind(...scope.binds).first<Record<string, number>>(),
      env.DB.prepare(`
        SELECT COUNT(*) AS accounts,
               COALESCE(SUM(CASE WHEN json_extract(preferences_json, '$.ai_guide') = 0 THEN 1 ELSE 0 END), 0) AS accountsOff
        FROM user_preferences
      `).first<Record<string, number>>(),
    ]);
    Object.assign(aiGuide, bySearch ?? {}, byAccount ?? {});
  } catch (err) {
    aiGuide.note = `AI Guide usage unavailable (migration 0025 applied?): ${err instanceof Error ? err.message : String(err)}`;
  }

  // Unique users (Dan, 12/03/26 #3). Only search_usage_daily knows WHO searched
  // (search_log is anonymous by design), so this is signed-in accounts that ran
  // at least one search in the window's days. Staff follow the page's toggle:
  // the row's own marker (migration 0033) or a staff/admin invitation, which
  // covers the rows written before the marker existed. Demo searches cannot be
  // left out here — this table holds no query text, deliberately.
  const users: Record<string, unknown> = { unique: 0, staffExcluded: 0 };
  try {
    const usageHasStaff = await env.DB.prepare('SELECT staff FROM search_usage_daily LIMIT 1').first()
      .then(() => true, () => false);
    const staffAccounts = `${usageHasStaff
      ? 'SELECT email FROM search_usage_daily WHERE day >= ? AND day <= ? AND staff = 1 UNION '
      : ''}SELECT LOWER(email) FROM invited_users WHERE role IN ('admin', 'staff')`;
    const staffBinds = usageHasStaff ? [window.from, window.to] : [];
    const binds = [...staffBinds, window.from, window.to];
    const row = await env.DB.prepare(`
      SELECT COUNT(DISTINCT email) AS total,
             COUNT(DISTINCT CASE WHEN email NOT IN (${staffAccounts}) THEN email END) AS nonStaff
      FROM search_usage_daily WHERE day >= ? AND day <= ?
    `).bind(...binds).first<{ total: number; nonStaff: number }>();
    const total = row?.total || 0;
    const nonStaff = row?.nonStaff ?? total;
    users.unique = includeStaff ? total : nonStaff;
    users.staffExcluded = includeStaff ? 0 : total - nonStaff;

    // Per day (Dan, 12/03/26 follow-up): accounts that searched that day, and
    // of those, how many searched for the FIRST time ever — the account's
    // earliest row in the whole table, not in the window. Counting began with
    // migration 0028 (`since`), so on the first days every returning reader
    // reads as first-time; the page says so.
    const staffFilter = includeStaff ? '' : ` AND email NOT IN (${staffAccounts})`;
    const filterBinds = includeStaff ? [] : staffBinds;
    const [daily, firsts, since] = await Promise.all([
      env.DB.prepare(`
        SELECT day, COUNT(DISTINCT email) AS users
        FROM search_usage_daily WHERE day >= ? AND day <= ?${staffFilter}
        GROUP BY day ORDER BY day
      `).bind(window.from, window.to, ...filterBinds).all<{ day: string; users: number }>(),
      env.DB.prepare(`
        SELECT first_day AS day, COUNT(*) AS firstTime
        FROM (SELECT email, MIN(day) AS first_day FROM search_usage_daily GROUP BY email)
        WHERE first_day >= ? AND first_day <= ?${staffFilter}
        GROUP BY first_day
      `).bind(window.from, window.to, ...filterBinds).all<{ day: string; firstTime: number }>(),
      env.DB.prepare('SELECT MIN(day) AS since FROM search_usage_daily').first<{ since: string | null }>(),
    ]);
    const firstByDay = new Map((firsts.results || []).map(r => [r.day, Number(r.firstTime) || 0]));
    users.perDay = (daily.results || []).map(r => ({
      day: r.day, users: Number(r.users) || 0, firstTime: firstByDay.get(r.day) || 0,
    }));
    users.firstTime = [...firstByDay.values()].reduce((a, b) => a + b, 0);
    users.since = since?.since || null;
  } catch (err) {
    users.note = `Unique users unavailable (migration 0028 applied?): ${err instanceof Error ? err.message : String(err)}`;
  }

  // Refreshed by the daily cron, not per request — it costs a 70B call.
  const trendingTopics = await readTrendingTopics(env);

  return jsonResponse({
    days: window.days,
    // The days counted, both inclusive (UTC), so the page can label and
    // zero-fill the chart for a custom range as well as a rolling one.
    window: { from: window.from, to: window.to, days: window.days, custom: window.custom },
    filters: {
      includeStaff, includeDemos,
      // False until migration 0031: no row can be told apart as staff yet.
      staffRecorded: logHasAudience,
      attemptsRecorded: logHasAttempt,
    },
    searches, users, events, aiGuide, trendingTopics,
  });
}

/**
 * POST /api/admin/analytics/topics — recompute the AI-grouped trending topics
 * now instead of waiting for the daily cron (first run, or after a busy day).
 */
export async function handleAdminRefreshTopics(request: Request, env: Env): Promise<Response> {
  const denied = await requireAuth(request, env);
  if (denied) return denied;
  // ?from=&to= groups ONE date range — a symposium's days — and returns it
  // without replacing the stored daily ranking (11/19/26 #6).
  const url = new URL(request.url);
  let window: AnalyticsWindow | undefined;
  if (url.searchParams.get('from') || url.searchParams.get('to')) {
    const parsed = parseAnalyticsWindow(url.searchParams);
    if ('error' in parsed) return jsonResponse({ error: parsed.error }, 400);
    window = parsed;
  }
  const topics = await refreshTrendingTopics(env, window);
  if (!topics) {
    return jsonResponse({
      error: window
        ? 'Could not group the searches (no searches in that range, or the model gave no usable answer).'
        : 'Could not group the searches (no searches in the last 30 days, or the model gave no usable answer).',
    }, 502);
  }
  return jsonResponse({ trendingTopics: topics });
}

// ─── Device-limit reset queue (Vitrium error page, 2026-09-04) ────────────────

/**
 * GET /api/admin/device-resets.csv — the reset-request queue
 * (?status=new|done|dismissed&from=&to=&limit=). Same shape as the other staff
 * CSV exports; unlike them the rows are personal (staff cannot clear a device
 * limit without knowing whose), which is why this stays behind the admin gate.
 */
export async function handleAdminDeviceResets(request: Request, env: Env): Promise<Response> {
  const denied = await requireAuth(request, env);
  if (denied) return denied;

  const url = new URL(request.url);
  const status = url.searchParams.get('status');
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  const limit = Math.min(50000, Math.max(1, parseInt(url.searchParams.get('limit') || '10000', 10) || 10000));

  let sql = `
    SELECT id, created_at, email, name, document_code, document_id, document_title,
           error_code, raw_message, user_note, status, notify_sent, notify_error,
           resolved_at, resolved_by
    FROM device_reset_requests WHERE 1=1
  `;
  const bindings: (string | number)[] = [];
  if (status) { sql += ' AND status = ?'; bindings.push(status); }
  if (from) { sql += ' AND created_at >= ?'; bindings.push(from); }
  if (to) { sql += ' AND created_at <= ?'; bindings.push(to); }
  sql += ' ORDER BY created_at DESC LIMIT ?';
  bindings.push(limit);

  let rows: Record<string, unknown>[] = [];
  try {
    const result = await env.DB.prepare(sql).bind(...bindings).all<Record<string, unknown>>();
    rows = result.results || [];
  } catch (err) {
    // The table only exists once migration 0016 has been applied; an empty
    // export is a truer answer than a 500.
    console.error('device reset export failed (non-fatal):', err instanceof Error ? err.message : String(err));
  }

  const columns = [
    'id', 'created_at', 'email', 'name', 'document_code', 'document_id',
    'document_title', 'error_code', 'raw_message', 'user_note', 'status',
    'notify_sent', 'notify_error', 'resolved_at', 'resolved_by',
  ];
  const csv = [
    columns.join(','),
    ...rows.map(r => columns.map(c => csvCell(r[c])).join(',')),
  ].join('\r\n');

  return new Response(csv, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="library-device-resets.csv"',
    },
  });
}

/**
 * GET /api/admin/device-resets — the reset-request queue as JSON, for the
 * staff dashboard (/admin#resets). Same rows and filters as the CSV export
 * above (?status=&from=&to=&limit=), plus per-status counts so the dashboard
 * chips can be painted without a second request. The rows are personal (staff
 * cannot clear a limit without knowing whose), which is why this too stays
 * behind the admin gate.
 */
export async function handleAdminDeviceResetsList(request: Request, env: Env): Promise<Response> {
  const denied = await requireAuth(request, env);
  if (denied) return denied;

  const url = new URL(request.url);
  const status = url.searchParams.get('status');
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  // A queue view, not an export — the CSV endpoint is the way to pull history.
  const limit = Math.min(2000, Math.max(1, parseInt(url.searchParams.get('limit') || '500', 10) || 500));

  let sql = `
    SELECT id, created_at, email, name, document_code, document_id, document_title,
           error_code, raw_message, user_note, status, notify_sent, notify_error,
           resolved_at, resolved_by
    FROM device_reset_requests WHERE 1=1
  `;
  const bindings: (string | number)[] = [];
  if (status) { sql += ' AND status = ?'; bindings.push(status); }
  if (from) { sql += ' AND created_at >= ?'; bindings.push(from); }
  if (to) { sql += ' AND created_at <= ?'; bindings.push(to); }
  sql += ' ORDER BY created_at DESC LIMIT ?';
  bindings.push(limit);

  const counts: Record<string, number> = { all: 0, new: 0, done: 0, dismissed: 0 };
  let requests: Record<string, unknown>[] = [];
  let note: string | undefined;
  try {
    const [rowsRes, countsRes] = await Promise.all([
      env.DB.prepare(sql).bind(...bindings).all<Record<string, unknown>>(),
      env.DB.prepare(
        'SELECT status, COUNT(*) AS n FROM device_reset_requests GROUP BY status'
      ).all<{ status: string; n: number }>(),
    ]);
    requests = rowsRes.results || [];
    for (const row of countsRes.results || []) {
      counts[row.status] = row.n;
      counts.all += row.n;
    }
  } catch (err) {
    // The table only exists once migration 0016 has been applied; an empty
    // queue is a truer answer than a 500 — same posture as the CSV export.
    note = `device_reset_requests unavailable (migration 0016 applied?): ${err instanceof Error ? err.message : String(err)}`;
  }

  return jsonResponse(note ? { requests, counts, note } : { requests, counts });
}

/**
 * POST /api/admin/device-resets — mark one request handled.
 * Body: { id, status: 'done'|'dismissed'|'new', resolved_by? }
 *
 * The actual reset is the "Clear Use" action in the Vitrium admin app. 'new'
 * is accepted so a mis-click can be undone.
 *
 * 'done' is an approval and 'dismissed' a rejection, and either one emails the
 * READER the client's wording (10/20/26) — but only when the request was still
 * open, so a re-click never mails twice; `notify: false` skips it. The mail
 * is fail-soft: the decision is recorded either way and `readerNotified`
 * says what happened.
 */
export async function handleAdminDeviceResetUpdate(request: Request, env: Env): Promise<Response> {
  const denied = await requireAuth(request, env);
  if (denied) return denied;

  const body = await safeJson(request);
  const id = Number(body.id);
  const status = typeof body.status === 'string' ? body.status : '';
  if (!Number.isInteger(id) || id < 1 || !['done', 'dismissed', 'new'].includes(status)) {
    return jsonResponse({ error: "id and status ('done' | 'dismissed' | 'new') are required" }, 400);
  }
  const resolvedBy = typeof body.resolved_by === 'string' ? body.resolved_by.trim().slice(0, 200) || null : null;

  const before = await env.DB.prepare(
    'SELECT email, name, document_title, status FROM device_reset_requests WHERE id = ?'
  ).bind(id).first<{ email: string; name: string | null; document_title: string | null; status: string }>();
  if (!before) return jsonResponse({ error: 'Request not found' }, 404);

  const result = await env.DB.prepare(`
    UPDATE device_reset_requests
    SET status = ?,
        resolved_at = CASE WHEN ? = 'new' THEN NULL ELSE datetime('now') END,
        resolved_by = CASE WHEN ? = 'new' THEN NULL ELSE ? END
    WHERE id = ?
  `).bind(status, status, status, resolvedBy, id).run();

  if (!result.meta.changes) return jsonResponse({ error: 'Request not found' }, 404);

  let readerNotified: { sent: boolean; error?: string } | null = null;
  if (status !== 'new' && before.status === 'new' && body.notify !== false) {
    const outcome = await sendDeviceResetDecisionEmail(env, {
      to: before.email,
      name: before.name,
      approved: status === 'done',
      documentTitle: before.document_title,
    });
    readerNotified = outcome.sent ? { sent: true } : { sent: false, error: outcome.error };
  }
  return jsonResponse({ updated: true, id, status, readerNotified });
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function fetchValidStandardIds(db: D1Database): Promise<Set<string>> {
  const result = await db.prepare('SELECT id FROM standards').all<{ id: string }>();
  return new Set((result.results || []).map(r => r.id));
}

async function safeJson(request: Request): Promise<any> {
  try { return await request.json(); } catch { return {}; }
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
