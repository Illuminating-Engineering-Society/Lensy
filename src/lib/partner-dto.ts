/**
 * What a partner sees: every wire object of the Partner API's data endpoints,
 * built field by field from an allowlist (contract §1, "DTOs").
 *
 * Nothing here spreads an internal object. A SearchResult carries sequential row
 * codes, chunk ids, scores, up to ten verbatim excerpts and Vitrium links; a
 * `{...result}` in this file would publish all of it, and would publish whatever
 * the next feature adds to it. A new field reaches a partner only by being
 * written out below.
 *
 * Also here: the content keys the disclosure ledger counts by, because they have
 * to be computed over the same facts the DTO prints.
 *
 * Pure apart from hashing: no D1, no clock.
 */

import type { FormattedApplication, IlluminancePlane, SearchResult } from '../types';
import type { SourceDTO, StandardDTO, TermsDTO, Partner, IlluminancePlaneDTO, IlluminanceRecordDTO,
  IlluminanceUnits, OutlineDTO, OutlineEntryDTO, PassageDTO, DefinitionDTO, WithheldDTO } from './partner-types';
import { ATTRIBUTION, DEFAULT_TERMS_VERSION } from './partner-types';
import { sha256Hex } from './partner-keys';
import { buildCiteAs } from './cite-as';
import { formatCitation } from './citations';
import { resolveCommittee } from './committees.js';
import { AUTHORITY_NOTICE, needsAuthorityNotice } from './guardrails';
import { toLibraryUrlOrNull } from './library-url.js';
import { pageLabelFor, parsePageLabels } from './page-labels.js';
import { parseIlluminanceTables, presentIlluminanceTable } from './illuminance-tables.js';
import { DEFINITIONS_STANDARD_FULL, DEFINITIONS_STANDARD_TITLE } from './definitions.js';
import { cleanOutline, outlineFromSectionMap } from './section-titles.js';

// ─── Rows ─────────────────────────────────────────────────────────────────────

/** The `standards` columns a source citation and the entitlement check need. */
export interface StandardSourceRow {
  id: string;
  title: string | null;
  full_designation: string | null;
  status: string | null;
  published_date: string | null;
  vitrium_web_url: string | null;
  page_labels_json?: string | null;
}

/** The `standards` columns the catalogue endpoints may read. */
export interface StandardCatalogRow extends StandardSourceRow {
  year: number | null;
  author: string | null;
  collection: string | null;
  description: string | null;
  page_count: number | null;
  thumbnail_url: string | null;
  buy_url: string | null;
  has_illuminance_tables: number | null;
  illuminance_tables_json?: string | null;
}

export interface DefinitionRow {
  term: string;
  clause: string | null;
  text: string;
  source_url: string | null;
}

/** Curated name for a standard whose D1 row has none (standards-schema.json). */
export type CuratedName = { title: string | null; fullDesignation: string | null } | null;

// ─── Small helpers ────────────────────────────────────────────────────────────

/** Trimmed text, or undefined: JSON.stringify then omits the member. */
function text(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const trimmed = String(value).trim();
  return trimmed || undefined;
}

/** The printed number as stored. Never converted, never rounded; 0 is a value. */
function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function pageNumber(value: unknown): number | undefined {
  return Number.isInteger(value) && (value as number) > 0 ? (value as number) : undefined;
}

function httpsUrl(value: unknown): string | undefined {
  const s = text(value);
  if (!s) return undefined;
  try {
    return new URL(s).protocol === 'https:' ? s : undefined;
  } catch {
    return undefined;
  }
}

/** Drop undefined members, and the object itself when nothing is left. */
function compact<T extends object>(value: T): T | undefined {
  const entries = Object.entries(value).filter(([, v]) => v !== undefined);
  return entries.length > 0 ? Object.fromEntries(entries) as T : undefined;
}

export const collapseWhitespace = (value: unknown): string => String(value ?? '').replace(/\s+/g, ' ').trim();

// ─── Terms, notice, placeholder ───────────────────────────────────────────────

export function termsDTO(partner: Pick<Partner, 'cacheTtlHours' | 'termsVersion'>): TermsDTO {
  return {
    cache_ttl_hours: partner.cacheTtlHours,
    attribution: ATTRIBUTION,
    redistribution_prohibited: true,
    ai_training_prohibited: true,
    terms_version: partner.termsVersion || DEFAULT_TERMS_VERSION,
  };
}

export function withheldDTO(rank: number): WithheldDTO {
  return { rank, withheld: true };
}

/** The client's AHJ wording, when the query or this record touches a regulated topic. */
export function authorityNotice(query: string, result: SearchResult): string | undefined {
  return needsAuthorityNotice(query, [result]) ? AUTHORITY_NOTICE : undefined;
}

// ─── Source ───────────────────────────────────────────────────────────────────

export interface StandardName {
  designation: string;
  /** '' when the catalogue has no title worth printing. */
  title: string;
}

/** Some rows hold their own id as the title (unread cover); that is not a title. */
export function standardName(
  row: Pick<StandardSourceRow, 'id' | 'title' | 'full_designation'>, curated: CuratedName = null,
): StandardName {
  const title = text(row.title);
  return {
    designation: text(row.full_designation) ?? text(curated?.fullDesignation) ?? row.id,
    title: (title && title !== row.id ? title : text(curated?.title)) ?? '',
  };
}

/** The Lighting Library front page of a standard, without any fragment. */
export function libraryUrl(row: Pick<StandardSourceRow, 'vitrium_web_url'>): string | undefined {
  return httpsUrl(toLibraryUrlOrNull(row.vitrium_web_url))?.split('#')[0];
}

/** `page` is the PDF index, which is what the viewer's #page=N counts in. */
function pageUrl(base: string | undefined, page: number | undefined): string | undefined {
  return base && page ? `${base}#page=${page}` : base;
}

export interface SourceLocator {
  tableRef?: string | null;
  section?: string | null;
  /** PDF page index. */
  page?: number | null;
}

export function sourceDTO(
  row: StandardSourceRow, where: SourceLocator, curated: CuratedName = null,
): SourceDTO {
  const { designation, title } = standardName(row, curated);
  const page = pageNumber(where.page);
  const tableRef = text(where.tableRef);
  const section = text(where.section);
  const pageLabel = text(pageLabelFor(parsePageLabels(row.page_labels_json), page));
  const url = pageUrl(libraryUrl(row), page);

  const cite = buildCiteAs(
    {
      id: row.id, full_designation: designation, title,
      published_date: row.published_date, vitrium_web_url: libraryUrl(row),
    },
    {
      result_type: tableRef ? 'tables' : 'body',
      resource_title: section ? `${designation}, Section ${section}` : null,
      application_name: tableRef ?? null,
      page_number: page ?? null,
      page_label: pageLabel ?? null,
      library_url: url ?? null,
    },
  );
  // No Row_Ref: a row position is an address into the table.
  const citation = cite?.line
    ?? formatCitation({ Standard_Full: designation, Table_Ref: tableRef }, section ?? null, page ?? null, title);

  return {
    standard_id: row.id,
    designation,
    title: title || designation,
    ...compact({ table_ref: tableRef, page, page_label: pageLabel, url }),
    citation,
  };
}

// ─── Illuminance records ──────────────────────────────────────────────────────

const PLANES = ['horizontal', 'vertical', 'task'] as const;
const PATH_LEVELS = ['category', 'sub1', 'sub2', 'sub3', 'sub4', 'sub5', 'sub6'] as const;
/** footnote_marks.levels as stored, by the hierarchy level each column became. */
const LEVEL_COLUMNS: Readonly<Record<string, typeof PATH_LEVELS[number]>> = {
  App: 'category', App_s1: 'sub1', App_s2: 'sub2', App_s3: 'sub3',
  App_s4: 'sub4', App_s5: 'sub5', App_s6: 'sub6',
};
const NOTE_COLUMNS = ['glare', 'uplight', 'controls', 'spectrum'];

/** Does the row print an illuminance in the units asked for? A record without one is not worth a charge. */
export function hasPrintedValue(app: FormattedApplication, units: IlluminanceUnits = 'both'): boolean {
  return PLANES.some(name => {
    const plane = app[name];
    if (!plane) return false;
    const lux = num(plane.lux) ?? num(plane.luxMax);
    const fc = num(plane.fc) ?? num(plane.fcMax);
    return units === 'lux' ? lux !== undefined : units === 'fc' ? fc !== undefined : (lux ?? fc) !== undefined;
  });
}

/**
 * The ledger key of an illuminance record: a hash of what the row SAYS.
 *
 * Not applications.code: that is the row's position, and a re-ingest that adds a
 * row above would make the whole table look new and charge the partner for it
 * again. Every member keeps its slot when empty, so two rows cannot collide by
 * shifting a value from one member into the next. `units` is not part of it —
 * asking for the same row in footcandles discloses nothing new.
 *
 * Every row-specific member the DTO prints has to be here: two rows that differ
 * only in one left out would share a key, and the second would be dropped from
 * the answer without a word. Left out on purpose: generalNotes, which belong to
 * the table, not the row. Adding or reordering a member charges every partner
 * again for everything they hold.
 */
export async function illuminanceRecordKey(app: FormattedApplication): Promise<string> {
  const planes = PLANES.flatMap(name => {
    const p = app[name];
    return [p?.lux, p?.luxMax, p?.fc, p?.fcMax, p?.uniformity];
  });
  return sha256Hex([
    app.standard, app.tableRef, app.subCategory,
    ...PATH_LEVELS.map(level => app[level]),
    app.areaOrTask, app.indoorOutdoor, app.outdoor?.lightingZone,
    // RP-6 prints one row per class of play; without it, two classes that share
    // their values would be one record and the second would silently disappear.
    app.classOfPlay,
    ...planes,
    ...PLANES.flatMap(name => {
      const p = app[name];
      return [p?.category, p?.heightM, p?.heightFt, p?.avgMaxMin, p?.cv, p?.ratioBasis, p?.notes];
    }),
    app.veilingRisk, app.limitRange?.qualifier, app.tm24Eligible === true, app.tm24Notes,
    app.outdoor?.curfewDimming, app.outdoor?.maxGlareRating, app.outdoor?.maxUplight,
    app.outdoor?.spectrumGuidance, app.outdoor?.controlsRequired,
    app.footnotes, app.appNotes,
  ].map(collapseWhitespace).join('\0'));
}

/** A merged lower/upper-limit pair is two printed rows. */
export const illuminanceUnitCount = (app: FormattedApplication): number => (app.limitRange ? 2 : 1);

function planeDTO(plane: IlluminancePlane | null, units: IlluminanceUnits): IlluminancePlaneDTO | undefined {
  if (!plane) return undefined;
  const metric = units !== 'fc';
  const imperial = units !== 'lux';
  return compact<IlluminancePlaneDTO>({
    category: text(plane.category),
    lux: metric ? num(plane.lux) : undefined,
    lux_max: metric ? num(plane.luxMax) : undefined,
    fc: imperial ? num(plane.fc) : undefined,
    fc_max: imperial ? num(plane.fcMax) : undefined,
    height_m: metric ? num(plane.heightM) : undefined,
    height_ft: imperial ? num(plane.heightFt) : undefined,
    avg_max_min: text(plane.avgMaxMin),
    uniformity: text(plane.uniformity),
    cv: num(plane.cv),
    ratio_basis: text(plane.ratioBasis),
    notes: text(plane.notes),
  });
}

function noteNumbers(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const numbers = value.filter((n): n is number => Number.isInteger(n));
  return numbers.length > 0 ? numbers : undefined;
}

/**
 * Where the footnote numbers attach. Stored under D1 column names; on the wire a
 * level is the INDEX into application.path (or "sub_category"), so a partner can
 * use it without knowing the table's columns.
 */
function footnoteMarksDTO(app: FormattedApplication): IlluminanceRecordDTO['footnote_marks'] {
  const marks = app.footnoteMarks;
  if (!marks) return undefined;

  const pathIndex = new Map(PATH_LEVELS.filter(level => text(app[level])).map((level, i) => [level, String(i)]));
  const levels: Record<string, number[]> = {};
  for (const [column, refs] of Object.entries(marks.levels ?? {})) {
    const key = column === 'Sub_Category' ? 'sub_category' : pathIndex.get(LEVEL_COLUMNS[column]);
    const numbers = noteNumbers(refs);
    if (key && numbers) levels[key] = numbers;
  }
  const columns: Record<string, number[]> = {};
  for (const name of NOTE_COLUMNS) {
    const numbers = noteNumbers(marks.columns?.[name]);
    if (numbers) columns[name] = numbers;
  }
  return compact({
    levels: Object.keys(levels).length > 0 ? levels : undefined,
    row: noteNumbers(marks.row),
    columns: Object.keys(columns).length > 0 ? columns : undefined,
  });
}

export function illuminanceRecordDTO(input: {
  result: SearchResult;
  row: StandardSourceRow;
  curated?: CuratedName;
  recordId: string;
  rank: number;
  units: IlluminanceUnits;
  query: string;
}): IlluminanceRecordDTO {
  const app = input.result.application;
  const { outdoor } = app;
  return {
    record_id: input.recordId,
    rank: input.rank,
    application: {
      path: PATH_LEVELS.map(level => text(app[level])).filter((level): level is string => !!level),
      ...compact({
        area_or_task: text(app.areaOrTask),
        indoor_outdoor: text(app.indoorOutdoor),
        sub_category: text(app.subCategory),
        veiling_risk: text(app.veilingRisk),
        class_of_play: text(app.classOfPlay),
      }),
    },
    // The notes, footnotes and general notes are not optional extras: IES
    // requires a value to travel with its complete context.
    ...compact({
      horizontal: planeDTO(app.horizontal, input.units),
      vertical: planeDTO(app.vertical, input.units),
      task: planeDTO(app.task, input.units),
      limit_qualifier: text(app.limitRange?.qualifier),
      tm24: { eligible: app.tm24Eligible === true, ...compact({ notes: text(app.tm24Notes) }) },
      outdoor: outdoor ? compact({
        lighting_zone: text(outdoor.lightingZone),
        curfew_dimming: text(outdoor.curfewDimming),
        max_glare_rating: text(outdoor.maxGlareRating),
        max_uplight: text(outdoor.maxUplight),
        spectrum_guidance: text(outdoor.spectrumGuidance),
        controls_required: text(outdoor.controlsRequired),
      }) : undefined,
      footnotes: text(app.footnotes),
      footnote_marks: footnoteMarksDTO(app),
      general_notes: text(app.generalNotes),
      application_notes: text(app.appNotes),
    }),
    // citationPage is the row's own page, not that of an excerpt.
    source: sourceDTO(input.row, { tableRef: app.tableRef, page: input.result.citationPage }, input.curated),
    ...compact({ authority_notice: authorityNotice(input.query, input.result) }),
  };
}

// ─── Passages ─────────────────────────────────────────────────────────────────

/** Ingest stores at most this much of a passage (excerptBudget in workers/ingest.ts). */
const STORED_PASSAGE_LIMIT = 500;

/**
 * The ledger key of a passage. Always the whole text, never the snippet: raising
 * a partner's snippet_chars must not turn every passage they have into a new one.
 * The text arrives with formulae already removed (the search pipeline does it
 * and keeps no original), so that is the form that is hashed.
 */
export async function passageRecordKey(standardId: string, storedText: string): Promise<string> {
  return (await sha256Hex(`${standardId}\0${collapseWhitespace(storedText)}`)).slice(0, 40);
}

/**
 * The opening of a passage, cut at a word boundary.
 *
 * Always the same opening, whatever was asked. A snippet centred on the query
 * would let a series of queries slide a window along the passage and read all of
 * it, while the ledger counted one record.
 */
export function snippetPrefix(storedText: string, maxChars: number): { text: string; truncated: boolean } {
  const full = collapseWhitespace(storedText);
  // An unreadable limit gives nothing rather than everything.
  const max = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0;
  if (full.length <= max) return { text: full, truncated: storedText.length >= STORED_PASSAGE_LIMIT };

  let cut = full.slice(0, max);
  if (full[max] !== ' ') {
    const space = cut.lastIndexOf(' ');
    // One unbroken run longer than the limit: cut it, but not inside a surrogate pair.
    cut = space > 0 ? cut.slice(0, space) : cut.replace(/[\uD800-\uDBFF]$/, '');
  }
  return { text: cut.trimEnd(), truncated: true };
}

/** `result` must have been through attachSectionTitles, which drops section numbers nobody can vouch for. */
export function passageDTO(input: {
  result: SearchResult;
  row: StandardSourceRow;
  curated?: CuratedName;
  passageId: string;
  rank: number;
  snippetChars: number;
  query: string;
}): PassageDTO {
  const excerpt = input.result.excerpt!;
  const snippet = snippetPrefix(excerpt.text, input.snippetChars);
  const path = (excerpt.sectionPath ?? [])
    .map(crumb => [text(crumb.number), text(crumb.title)].filter(Boolean).join(' '))
    .filter(Boolean);
  const section = text(excerpt.section);
  return {
    passage_id: input.passageId,
    rank: input.rank,
    text: snippet.text,
    truncated: snippet.truncated,
    formula_omitted: excerpt.formulaOmitted === true,
    ...compact({
      section,
      section_title: text(excerpt.sectionTitle),
      section_path: path.length > 0 ? path : undefined,
    }),
    source: sourceDTO(input.row, { section, page: excerpt.pageNumber }, input.curated),
    ...compact({ authority_notice: authorityNotice(input.query, input.result) }),
  };
}

// ─── Definitions ──────────────────────────────────────────────────────────────

/** `ls1` is the catalogue row of the glossary; null before it is catalogued. */
export function definitionDTO(row: DefinitionRow, ls1: StandardSourceRow | null): DefinitionDTO {
  const sourceUrl = httpsUrl(row.source_url);
  const name = ls1 ? standardName(ls1) : null;
  const cite = buildCiteAs(
    {
      id: ls1?.id ?? 'LS-1',
      full_designation: text(ls1?.full_designation) ?? DEFINITIONS_STANDARD_FULL,
      title: name?.title || DEFINITIONS_STANDARD_TITLE,
      published_date: ls1?.published_date,
      vitrium_web_url: ls1 ? libraryUrl(ls1) : null,
    },
    { result_type: 'definitions', library_url: sourceUrl ?? null },
  );
  return {
    term: row.term,
    ...compact({ clause: text(row.clause) }),
    text: row.text,
    ...compact({ source_url: sourceUrl }),
    citation: cite?.line ?? `${DEFINITIONS_STANDARD_FULL} ${DEFINITIONS_STANDARD_TITLE}`,
  };
}

// ─── Catalogue ────────────────────────────────────────────────────────────────

/** `origin` makes a stored "/api/covers/<id>" absolute. `detail` adds the table list. */
export function standardDTO(
  row: StandardCatalogRow, origin: string, curated: CuratedName = null, detail = false,
): StandardDTO {
  const { designation, title } = standardName(row, curated);
  const library = libraryUrl(row);
  const hasTables = row.has_illuminance_tables === 1;
  let cover: string | undefined;
  try {
    const stored = text(row.thumbnail_url);
    cover = stored ? httpsUrl(new URL(stored, origin).toString()) : undefined;
  } catch { /* an unreadable cover is no cover */ }

  // Titles and pages staff entered, never a value — and never their review note.
  const labels = parsePageLabels(row.page_labels_json);
  const tables = detail && hasTables
    ? parseIlluminanceTables(row.illuminance_tables_json).map(entry => {
      const shown = presentIlluminanceTable(entry, labels);
      return {
        title: shown.title as string,
        ...compact({ page_label: text(shown.label), url: pageUrl(library, pageNumber(shown.page)) }),
      };
    })
    : [];

  return {
    standard_id: row.id,
    designation,
    title: title || designation,
    ...compact({
      year: num(row.year),
      published_date: text(row.published_date),
      // Only a real committee: the column sometimes holds a person's name.
      committee: text(resolveCommittee(row.author)?.name),
      collection: text(row.collection),
      description: text(row.description),
      page_count: num(row.page_count),
      cover_url: cover,
      library_url: library,
      purchase_url: httpsUrl(row.buy_url),
    }),
    has_illuminance_tables: hasTables,
    ...compact({ illuminance_tables: tables.length > 0 ? tables : undefined }),
  };
}

// ─── Outline ──────────────────────────────────────────────────────────────────

function parseJson(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

/** The indexed outline, or the page-less section map of a standard ingested before it existed. */
export function outlineDTO(
  row: StandardSourceRow & { outline_json: string | null; sections_json: string | null },
  curated: CuratedName = null,
): OutlineDTO {
  const { designation, title } = standardName(row, curated);
  const library = libraryUrl(row);
  const labels = parsePageLabels(row.page_labels_json);

  const toEntries = (list: unknown): OutlineEntryDTO[] => (Array.isArray(list) ? list : [])
    .flatMap((entry): OutlineEntryDTO[] => {
      const heading = text(entry?.title);
      if (!heading) return [];
      const page = pageNumber(entry.page);
      return [{
        ...compact({ number: text(entry.number) }),
        title: heading,
        ...compact({
          page,
          page_label: text(pageLabelFor(labels, page)),
          // Without a page there is nowhere to point; a front-page link would mislead.
          url: page ? pageUrl(library, page) : undefined,
        }),
      }];
    });

  const indexed = toEntries(cleanOutline(parseJson(row.outline_json) as any[]));
  const sections = parseJson(row.sections_json);
  return {
    standard: {
      standard_id: row.id, designation, title: title || designation, ...compact({ library_url: library }),
    },
    entries: indexed.length > 0 || Array.isArray(sections)
      ? indexed
      : toEntries(outlineFromSectionMap(sections)),
  };
}
