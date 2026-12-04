/**
 * RP-10 priority for illuminance table cards (Dan, Teams 12/03/26).
 *
 * "Can we give RP-10 some higher priority for illuminance table result cards in
 *  general, but particularly if a specific lighting application is not
 *  specified in the query? RP-10 is 'Common Applications' which is basically
 *  our catch-all for lighting in areas that exist in many building types
 *  (hallways, desks, etc).
 *    'lighting hallway' → RP-10 first, followed by other RPs that specify
 *      hallway/corridor/passageway/circulation lighting (RP-28, RP-11, RP-3 …)
 *    'school corridor' → RP-3 circulation lighting first, followed by RP-10,
 *      followed by anything else.
 *  For the purpose of IES Lens, hallway = corridor = passage = passageway =
 *  circulation."
 *
 * Two readings of the query decide the order:
 *
 *   - the BUILDING TYPE it names ("school" → RP-3, "hospital" → RP-29), from a
 *     fixed vocabulary built off the catalogue's own titles; and
 *   - the SPACE it names — whatever is left once the building type and the
 *     filler are gone ("corridor").
 *
 * A card belongs to the space when its own NAME says so: an illuminance row by
 * its hierarchy below the top level (every RP-10 row sits under "Transition
 * Circulation Spaces", so the top level would make a freight elevator a
 * "circulation" match), a passage by its printed section title. That name test
 * is what keeps the rule "contextually applicable": a query naming no space RP-10
 * has ("kiln room", "uniformity ratio") leaves the order exactly as it was.
 *
 * Deterministic on purpose, like the exterior/RP-43 default and the RP-1 note:
 * the rerank and the Guide's citations are a model's judgement, and the client
 * asked for an ordering rule, not a preference.
 */
import type { SearchResult } from '../types';
import { familyOfId } from './guide-links';

export const COMMON_APPLICATIONS_FAMILY = 'RP-10';

// ─── The circulation group ─────────────────────────────────────────────────────

/** "hallway = corridor = passage = passageway = circulation" (Dan, 12/03/26). */
export const CIRCULATION_GROUP = ['hallway', 'corridor', 'passage', 'passageway', 'circulation'];

/**
 * "circulation" is the one member that also names a CATEGORY — RP-10's
 * "Circulation, elevator lobbies" is a lobby, RP-29's "Circulation Areas" holds
 * elevator waiting rooms. Reached only through the group (the reader typed
 * "hallway"), it is a weak match: such cards still lead, behind the corridors.
 * Typed by the reader, it is as strong as any other word.
 */
const WEAK_GROUP_MEMBER = 'circulation';

// ─── Building types → their standard ──────────────────────────────────────────

/**
 * Words that name a building type and the standard that covers it. Families
 * with illuminance tables first; RP-1 (offices) has none, but its prose is still
 * what "office corridor" should open with. Order matters only where one phrase
 * contains another ("nursing home" before "home"): each match is removed from
 * the query before the next family is tried.
 */
const CONTEXTS: Array<{ family: string; re: RegExp }> = [
  { family: 'RP-29', re: /\b(?:hospitals?|health\s*care|clinics?|clinical|medical|patients?|nursing\s+homes?|long[-\s]term\s+care|ambulatory|surgical)\b/gi },
  { family: 'RP-28', re: /\b(?:seniors?|older\s+adults?|elderly|aging|aged|assisted\s+living|memory\s+care|visually\s+impaired|low\s+vision)\b/gi },
  { family: 'RP-3', re: /\b(?:schools?|classrooms?|educational|education|k-?12|kindergartens?|elementary|colleges?|universit(?:y|ies)|campus(?:es)?|students?|lecture\s+halls?|dormitor(?:y|ies))\b/gi },
  // "IES Lighting Library" is the product, not a library building.
  { family: 'RP-4', re: /\b(?<!lighting\s)(?<!ies\s)librar(?:y|ies)\b/gi },
  { family: 'RP-9', re: /\b(?:hotels?|motels?|hospitality|restaurants?|casinos?|gaming|resorts?|lodging|guest\s+rooms?)\b/gi },
  { family: 'RP-11', re: /\b(?:residential|residences?|homes?|houses?|housing|apartments?|condos?|condominiums?|dwellings?|single[-\s]family|multi[-\s]?family)\b/gi },
  { family: 'RP-2', re: /\b(?:retail|stores?|shops?|shopping|malls?|showrooms?|supermarkets?|grocery|boutiques?)\b/gi },
  { family: 'RP-1', re: /\b(?:offices?)\b/gi },
  { family: 'RP-6', re: /\b(?:sports?|stadiums?|arenas?|athletic|ballparks?|natatoriums?|gymnasiums?|rinks?)\b/gi },
  { family: 'RP-7', re: /\b(?:industrial|factor(?:y|ies)|manufacturing|warehouses?|distribution\s+centers?)\b/gi },
  { family: 'RP-8', re: /\b(?:roadways?|streets?|highways?|intersections?|crosswalks?|parking\s+(?:garages?|lots?|structures?|facilit(?:y|ies)))\b/gi },
  { family: 'RP-30', re: /\b(?:museums?|galler(?:y|ies)|exhibits?|exhibitions?)\b/gi },
  { family: 'RP-37', re: /\b(?:airports?|airfields?|aviation|airside)\b/gi },
  { family: 'RP-40', re: /\b(?:port\s+terminals?|seaports?|marine\s+terminals?|container\s+terminals?)\b/gi },
  { family: 'RP-41', re: /\b(?:theaters?|theatres?|auditoriums?|worship|church(?:es)?|chapels?|sanctuar(?:y|ies)|mosques?|synagogues?|temples?|cathedrals?)\b/gi },
];

/** The product's own names, removed before anything else reads the query. */
const PRODUCT_NAMES_RE = /\b(?:ies\s+)?(?:lighting\s+library|lens)\b/gi;

/** Building-type families the query names, in catalogue order of the list above. */
export function applicationContexts(query: string): string[] {
  return readQuery(query).contexts;
}

// ─── The space ────────────────────────────────────────────────────────────────

/** Words that say nothing about WHICH space: lighting vocabulary, question words, filler. */
const FILLER = new Set([
  'lighting', 'light', 'lit', 'illuminance', 'illumination', 'illuminated', 'lux', 'lx', 'fc',
  'footcandle', 'foot', 'candle', 'level', 'recommended', 'recommendation', 'requirement', 'required',
  'require', 'need', 'needed', 'how', 'what', 'which', 'where', 'when', 'why', 'should', 'would',
  'could', 'can', 'much', 'many', 'bright', 'brightness', 'dim', 'for', 'the', 'a', 'an', 'in', 'of',
  'to', 'at', 'on', 'is', 'are', 'be', 'do', 'doe', 'i', 'we', 'my', 'our', 'me', 'you', 'your',
  'design', 'designing', 'designed', 'guidance', 'guide', 'ies', 'ansi', 'standard', 'rp', 'space',
  'area', 'room', 'best', 'way', 'good', 'typical', 'general', 'value', 'criteria', 'minimum',
  'maximum', 'min', 'max', 'amount', 'and', 'or', 'with', 'without', 'about', 'per', 'this', 'that',
  'it', 'its', 'there', 'from', 'by', 'into', 'interior', 'exterior', 'indoor', 'outdoor', 'type',
  'kind', 'proper', 'appropriate', 'enough', 'use', 'used', 'using', 'provide', 'recommend',
]);

/** "corridors" → "corridor", "libraries" → "library"; "glass" stays. */
function singular(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.endsWith('ss')) return word;
  if (word.length > 3 && word.endsWith('s')) return word.slice(0, -1);
  return word;
}

function tokens(text: string | null | undefined): string[] {
  return String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map(singular);
}

function readQuery(query: string): { contexts: string[]; rest: string } {
  let rest = String(query || '').replace(PRODUCT_NAMES_RE, ' ');
  const contexts: string[] = [];
  for (const { family, re } of CONTEXTS) {
    re.lastIndex = 0;
    if (re.test(rest)) {
      contexts.push(family);
      re.lastIndex = 0;
      rest = rest.replace(re, ' ');
    }
  }
  return { contexts, rest };
}

/** The space the query names: its words once the building type and the filler are gone. */
export function spaceTerms(query: string): string[] {
  const seen = new Set<string>();
  for (const w of tokens(readQuery(query).rest)) {
    if (w.length < 3 || FILLER.has(w) || /^\d+$/.test(w)) continue;
    seen.add(w);
  }
  return [...seen];
}

/**
 * Everyday words for a space RP-10 files under its own vocabulary. Dan's
 * message names "desks" beside hallways, but RP-10 never prints "desk" for
 * desk work: it is "Reading, Writing › Handwritten work / Print media /
 * Computer, Tablets" (production, 2026-12-04). Ordering and the probe only —
 * not the embedding.
 */
// Words found ONLY in those rows: "print" also names "Copy rooms, print rooms",
// and "reading" the lounges' "Reading areas" — both measured as wrong leads.
const DESK_WORK = ['handwritten', 'tablet', 'paper', 'keyboard'];
const SPACE_ALIASES: Record<string, string[]> = {
  desk: DESK_WORK,
  desktop: DESK_WORK,
  workstation: DESK_WORK,
};

/** Each term with its strength: the reader's own words, the group and the aliases are strong, except a reached "circulation". */
function expandTerms(terms: string[]): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const t of terms) out.set(t, true);
  for (const t of terms) {
    for (const alias of SPACE_ALIASES[t] || []) if (!out.has(alias)) out.set(alias, true);
    if (!CIRCULATION_GROUP.includes(t)) continue;
    for (const g of CIRCULATION_GROUP) if (!out.has(g)) out.set(g, g !== WEAK_GROUP_MEMBER);
  }
  return out;
}

/** The words a card is NAMED by — what the reader reads as "what this card is about". */
function cardName(r: SearchResult): string {
  if (r.resultType === 'application') {
    const a = r.application || ({} as SearchResult['application']);
    const below = [a.sub1, a.sub2, a.sub3, a.sub4, a.sub5, a.sub6].filter(Boolean);
    return below.length > 0 ? below.join(' ') : String(a.category || '');
  }
  if (r.resultType === 'excerpt') {
    const ex = r.excerpt;
    return String(ex?.sectionTitle || ex?.sectionPath?.[ex.sectionPath.length - 1]?.title || '');
  }
  return '';
}

function strengthOf(name: string, terms: string[]): number {
  if (terms.length === 0 || !name) return 0;
  const words = new Set(tokens(name));
  let best = 0;
  for (const [term, strong] of expandTerms(terms)) {
    if (words.has(term)) best = Math.max(best, strong ? 2 : 1);
    if (best === 2) break;
  }
  return best;
}

/** 2 = the card's name holds the space (or a strong synonym); 1 = only a reached "circulation"; 0 = no. */
export function spaceMatchStrength(r: SearchResult, terms: string[]): number {
  return strengthOf(cardName(r), terms);
}

/**
 * For the RP-10 probe, which sees only a vector's embed text: does the row's
 * name hold the space? Strong matches only — the text always carries RP-10's top
 * level, "Transition Circulation Spaces".
 */
export function rowNameMatchesSpace(embedText: string | null | undefined, terms: string[]): boolean {
  return strengthOf(String(embedText || ''), terms) === 2;
}

// ─── The order ────────────────────────────────────────────────────────────────

const familyOf = (r: SearchResult) => familyOfId(String(r.application?.standard || ''));

export interface CommonApplicationsPlan {
  /** Building-type families the query names. */
  contexts: string[];
  /** The query's space words. */
  terms: string[];
  /** Cards of the named building type's standard were moved to the front. */
  contextLed: boolean;
  /** Full designations of those standards, in the order they now appear. */
  contextStandards: string[];
  /** RP-10 table cards were moved up (first, or right after the context standard's). */
  commonLed: boolean;
  /** RP-10's full designation, when it was moved. */
  commonStandard: string | null;
}

export interface CommonApplicationsOutcome {
  results: SearchResult[];
  plan: CommonApplicationsPlan;
}

/**
 *   [ pinned definitions ] [ named building type's cards for this space ]
 *   [ RP-10 table cards for this space ] [ everything else, as it was ]
 *
 * RP-10 cards join their band on a strong name match only (see below). Each band and the remainder keep the
 * order they arrived in. Nothing is dropped. A deprecated edition never moves.
 * Returns the SAME array when nothing moved.
 *
 * `leadWithCommon: false` keeps RP-10 where it is — the caller passes it for an
 * EXTERIOR question, whose default standard is RP-43 (client 10/06/26 #6);
 * RP-10's common applications are interior spaces ("moving walkways" is not a
 * sidewalk).
 */
export function prioritizeCommonApplications(
  results: SearchResult[], query: string, { leadWithCommon = true }: { leadWithCommon?: boolean } = {},
): CommonApplicationsOutcome {
  const { contexts } = readQuery(query);
  const terms = spaceTerms(query);
  const plan: CommonApplicationsPlan = {
    contexts, terms, contextLed: false, contextStandards: [], commonLed: false, commonStandard: null,
  };
  if (contexts.length === 0 && terms.length === 0) return { results, plan };

  // DO33: a term-matched LS-1 definition is pinned in front by every ordering.
  const isPinnedDefinition = (r: SearchResult) => r.resultType === 'definition' && (r.relevanceScore || 0) >= 0.95;

  // An RP-10 card moves only on a STRONG name match. RP-10 names its corridors
  // "Circulation corridors", so a row that is merely "circulation" there is a
  // lobby — measured on production, "school corridor" otherwise lifted its
  // "Circulation, elevator lobbies" rows above RP-9 and RP-29 rows that are
  // corridors. The named building type's standard moves on any match: RP-3
  // titles its corridor guidance just "Circulation" (§10.5), and that is the
  // card the client asked to lead.
  const contextBand: SearchResult[] = [];
  const commonBand: SearchResult[] = [];
  const rest: SearchResult[] = [];
  const pinned: SearchResult[] = [];
  for (const r of results) {
    if (isPinnedDefinition(r)) { pinned.push(r); continue; }
    const family = r.isDeprecated ? '' : familyOf(r);
    if (contexts.includes(family) && (r.resultType === 'application' || r.resultType === 'excerpt')
      // A query naming only the building type ("school lighting") wants that
      // standard; with a space named, only its cards for that space lead.
      && (terms.length === 0 || spaceMatchStrength(r, terms) > 0)) {
      contextBand.push(r);
    } else if (leadWithCommon && family === COMMON_APPLICATIONS_FAMILY && r.resultType === 'application'
      && terms.length > 0 && spaceMatchStrength(r, terms) === 2) {
      commonBand.push(r);
    } else {
      rest.push(r);
    }
  }
  if (contextBand.length === 0 && commonBand.length === 0) return { results, plan };

  const designation = (r: SearchResult) => r.application?.standardFull || r.application?.standard || '';
  plan.contextLed = contextBand.length > 0;
  plan.contextStandards = [...new Set(contextBand.map(designation))].filter(Boolean);
  plan.commonLed = commonBand.length > 0;
  plan.commonStandard = plan.commonLed ? designation(commonBand[0]) || null : null;
  return { results: [...pinned, ...contextBand, ...commonBand, ...rest], plan };
}

/**
 * The catalogue fact the AI Guide is handed, so its answer leads with the same
 * standard the cards do (the cited band follows the order the answer names its
 * standards — curation.ts). Null when nothing was moved.
 */
export function commonApplicationsFact(plan: CommonApplicationsPlan): string | null {
  if (!plan.commonLed && !plan.contextLed) return null;
  const rp10 = plan.commonStandard;
  if (plan.contextLed) {
    const named = plan.contextStandards.join(' and ');
    return `The query names a building type covered by ${named}: present ${named} FIRST for this space`
      + (rp10 ? `, then ${rp10} (Lighting Common Applications), the IES catch-all for spaces found in many building types, whose rows for this space are in the results` : '')
      + ', then any other standard.';
  }
  return `The query names a space found in many building types and no building type. ${rp10} (Lighting Common Applications) `
    + 'is the IES catch-all for such spaces and its rows for this space are in the results: present its recommendation FIRST, '
    + 'then the application-specific standards in the results that also cover this space (e.g. for older adults, residences, schools).';
}
