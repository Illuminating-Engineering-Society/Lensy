/**
 * IES Query Expander
 *
 * Two jobs:
 *   1. Clean natural language questions down to their core topic
 *   2. Expand the topic with IES-specific synonyms to improve vector recall
 *
 * Both steps run before the query is embedded, so the vector captures
 * a richer semantic neighborhood than the raw user input alone.
 *
 * Example pipeline:
 *   "how bright should a spa be?"
 *     → clean  → "spa"
 *     → expand → "spa wellness relaxation therapeutic treatment room"
 *     → embed  → finds: Spas, Massage Therapy, Wellness Centers, etc.
 */

// ─── Natural Language Question Patterns ──────────────────────────────────────
// Strips common question prefixes/suffixes, leaving just the space/topic.
// Ordered from most-specific to least-specific to avoid over-stripping.

const QUESTION_PATTERNS = [
  // "how bright should a conference room be?"
  /^how\s+(?:bright|much\s+light|many\s+(?:lux|footcandles?|fc))\s+(?:should|does?|is)\s+(?:(?:an|the|a)\s+)?/i,
  // "what lux/fc/illuminance for an office?"
  /^what\s+(?:are\s+the\s+)?(?:recommended\s+)?(?:lux|fc|footcandles?|illuminance|light\s+levels?|lighting)\s+(?:levels?\s+)?(?:for|in|at)\s+(?:(?:an|the|a)\s+)?/i,
  // "what lighting is recommended for a warehouse?"
  /^what\s+lighting\s+(?:is\s+)?(?:recommended|required|specified)\s+(?:for|in|at)\s+(?:(?:an|the|a)\s+)?/i,
  // "IES lighting recommendations/requirements/standards for X"
  /^(?:ies\s+)?lighting\s+(?:recommendations?|requirements?|standards?|levels?|design)\s+(?:for|in|at|of)\s+(?:(?:an|the|a)\s+)?/i,
  // "recommended illuminance for X" / "required lux for X"
  /^(?:recommended|required|suggested|typical)\s+(?:illuminance|lux|light\s+levels?)\s+(?:for|in|at)\s+(?:(?:an|the|a)\s+)?/i,
  // trailing noise
];

const TRAILING_NOISE = [
  /\s+lighting\s+(?:requirements?|recommendations?|standards?|levels?|design)\s*$/i,
  /\s+(?:illuminance|lux|fc|footcandle)\s+(?:levels?|requirements?|values?)\s*$/i,
  /\s+(?:requirements?|recommendations?)\s*$/i,
  // dangling copula left from "how bright should X be?" patterns
  /\s+be[\s?.!]*$/i,
  /[?!.]+\s*$/,
];

// ─── IES Synonym Dictionary ───────────────────────────────────────────────────
// Keys are lowercase terms to match in the query (substring match).
// Values are additional terms appended to the query string before embedding.
// Chosen to match vocabulary actually used in IES standard table hierarchies.

const SYNONYMS = {
  // ── Healthcare ──
  'spa':             'spa wellness relaxation therapeutic treatment massage',
  'massage':         'massage therapy treatment room spa wellness',
  'patient room':    'patient room hospital bedroom healthcare ward',
  'operating room':  'operating room surgery surgical suite OR sterile',
  'emergency room':  'emergency room ER emergency department trauma bay',
  // "ambulance" must keep surfacing the hospital Building Entrances rows
  // (client regression report DO2: the 7/22 build stopped returning
  // "Emergency department entry" for this term).
  'ambulance':       'ambulance porte cochere emergency department entry hospital healthcare building entrance',
  'emergency department': 'emergency department entry ER emergency room hospital entrance ambulance',
  'porte cochere':   'porte cochere ambulance covered entrance canopy healthcare hospital drive-up',
  'exam room':       'exam room examination clinical healthcare medical office',
  'waiting room':    'waiting room waiting area lobby reception lounge',
  // "For the purpose of IES Lens, hallway = corridor = passage = passageway =
  // circulation" (Dan, Teams 12/03/26). One group, every member and plural
  // expanding to all five — "hallway" used to expand to nothing, so RP-10's
  // "Circulation corridors" rows never reached a "lighting hallway" search.
  // (CIRCULATION_GROUP in common-applications.ts is the same list, for ordering.)
  ...Object.fromEntries(
    ['hallway', 'hallways', 'corridor', 'corridors', 'passage', 'passages', 'passageway', 'passageways', 'circulation']
      .map(term => [term, 'hallway corridor passage passageway circulation']),
  ),

  // ── Office ──
  'open office':     'open office workstation cubicle workspace bullpen',
  'conference room': 'conference room meeting room boardroom collaboration',
  'private office':  'private office executive office enclosed workspace',
  'break room':      'break room lunchroom kitchen cafeteria lounge',
  'copy room':       'copy room mail room reprographics office support',
  'reception':       'reception lobby front desk welcome area entrance',

  // ── Education ──
  'classroom':       'classroom lecture hall school learning educational',
  'library':         'library reading room media center study',
  'gymnasium':       'gymnasium gym fitness sports recreation',

  // ── Retail ──
  'retail':          'retail store shop merchandise display sales floor',
  'fitting room':    'fitting room dressing room changing room',
  'display':         'display merchandise showcase accent retail',

  // ── Industrial / Warehouse ──
  'warehouse':       'warehouse storage distribution industrial facility',
  'loading dock':    'loading dock shipping receiving industrial',
  'assembly':        'assembly line manufacturing production industrial',

  // ── Parking ──
  'parking garage':  'parking garage covered parking structure ramp deck',
  'parking lot':     'parking lot surface parking uncovered outdoor',
  'parking':         'parking garage surface lot covered uncovered',

  // ── Outdoor / Pedestrian (RP-43-25 vocabulary) ──
  // "How do I light the exterior of a downtown store?" (client 10/06/26 #6):
  // the exterior OF a building is its façade, which is the RP-43-25 row the
  // client expected and the embedding never reached from "exterior" alone.
  'exterior of':     'façade facade building exterior outdoor',
  'building exterior': 'façade facade building exterior outdoor',
  'store exterior':  'façade facade storefront building exterior outdoor',
  'storefront':      'storefront façade facade building exterior outdoor',
  'walkway':         'walkway pedestrian path sidewalk footpath promenade common pedestrian',
  'outdoor dining':  'outdoor dining restaurant patio terrace alfresco features perimeters',
  'plaza':           'plaza outdoor public space pedestrian gathering features perimeters',
  'park':            'park recreation outdoor landscape pathway common pedestrian playground',
  'playground':      'playground play area common pedestrian recreation outdoor children',
  'pedestrian':      'pedestrian walkway footpath sidewalk common path special',
  'spectator':       'spectator seating viewing audience stadium arena venue',
  'amphitheater':    'amphitheater grass area outdoor seating performance venue',
  'cycling':         'cycling bicycle bike path mixed cycling pedestrian',
  'mixed-use path':  'mixed cycling pedestrian path bicycle multi-use',
  'building entrance': 'building entrance entry vestibule canopy approach',

  // ── Sports ──
  'skating rink':    'skating rink ice rink hockey rink recreational',
  'basketball':      'basketball gymnasium court sports multipurpose',
  'tennis':          'tennis court racquet sports outdoor recreational',
  'football':        'football field athletic sports stadium turf',
  'baseball':        'baseball field softball diamond sports outdoor',
  'soccer':          'soccer field football pitch athletic outdoor',
  'swimming pool':   'swimming pool natatorium aquatic center indoor outdoor',

  // ── Hospitality ──
  'hotel lobby':     'hotel lobby hospitality guest reception entrance',
  'guest room':      'guest room hotel bedroom hospitality lodging',
  'restaurant':      'restaurant dining food service hospitality',
  'ballroom':        'ballroom banquet event hall function hospitality',

  // ── Residential ──
  'kitchen':         'kitchen residential cooking food prep domestic',
  'bathroom':        'bathroom restroom toilet lavatory residential',
  'living room':     'living room lounge residential common area',
  'bedroom':         'bedroom sleeping residential private',
  'garage':          'garage residential parking indoor vehicle storage',

  // ── Religious / Cultural ──
  'church':          'church sanctuary worship religious chapel',
  'museum':          'museum gallery exhibit cultural display',
  'theater':         'theater auditorium performance arts stage',

  // ── IES Technical Terminology (per IlluminanceTables_Reference_260421) ──
  'veiling':         'veiling reflection contrast specular semi-specular glare task',
  'veiling reflection': 'veiling reflection specular contrast task surface',
  'class of play':   'class of play sports skill level competitive recreational broadcast',
  'uniformity':      'uniformity ratio max min avg coefficient variation distribution',
  'uniformity ratio': 'uniformity ratio UR max min illuminance distribution',
  'coefficient of variation': 'coefficient variation CV statistics standard deviation uniformity',
  'cv':              'coefficient variation CV uniformity standard deviation',
  'ratio basis':     'ratio basis max avg min uniformity calculation plane',
  'task surface':    'task surface TS height visual task work plane',
  'maintained illuminance': 'maintained illuminance target consensus light loss factor LLF',
  'mesopic':         'mesopic adaptation S/P ratio spectrum low light scotopic photopic',
  's/p ratio':       'S/P ratio spectrum mesopic TM-24 light source spectrum adjustment',
  'tm-24':           'TM-24 spectrum adjustment P-Y categories visually demanding tasks',
  'tm24':            'TM-24 spectrum adjustment P-Y categories visually demanding tasks',
  'light loss factor': 'light loss factor LLF dirt depreciation maintenance lumen depreciation RP-36',
  'illuminance category': 'illuminance category A through Y RP-10 Table A-2 letter code',
  'category':        'illuminance category letter code A B C D E F G H I J K L M N O P Q R S T U V W X Y',
  'rp-10':           'RP-10 illuminance categories Table A-2 common applications',
  'lighting zone':   'lighting zone LZ0 LZ1 LZ2 LZ3 LZ4 outdoor environmental ambient',
  'lz0':             'LZ0 lighting zone no ambient lighting natural darkness',
  'lz1':             'LZ1 lighting zone low ambient rural residential',
  'lz2':             'LZ2 lighting zone moderate ambient suburban',
  'lz3':             'LZ3 lighting zone moderately high ambient urban commercial',
  'lz4':             'LZ4 lighting zone high ambient downtown entertainment',
  'glare rating':    'glare rating BUG backlight uplight outdoor luminaire',
  'uplight':         'uplight skyglow light pollution outdoor BUG',
  'spectrum':        'spectrum CCT color temperature S/P ratio circadian',
  'controls':        'controls dimming occupancy daylight tuning curfew',
  'curfew':          'curfew dimming nighttime outdoor lighting reduction',
  'annex a':         'Annex A general notes governing criteria maintained illuminance',
  'general notes':   'general notes governing criteria tolerance age adjustment',
  'task':            'task visual task work plane localized task lighting',
  // NOTE: no 'area' entry on purpose. "area" appears as a suffix in countless
  // space names ("social area", "dining area", "seating area") and expanding
  // it with generic terms (room/space/general/lighting) drowns the actual
  // topic noun — "social area" stopped matching RP-11's "Social areas" rows
  // until the expansion was removed (client feedback).
  'older adults':    'older adults seniors over 65 visually impaired RP-28 illuminance double',
  'seniors':         'seniors older adults over 65 RP-28 illuminance recommendations doubled',
  'security lighting': 'security lighting G-1 minimum maintained safety vehicular',
  'tolerance':       'tolerance ±10 percent acceptable design predicted value',
};

// ─── Multi-Query Detector ─────────────────────────────────────────────────────

/**
 * Detect if a query contains multiple space types (comma/semicolon separated).
 * Returns an array: single-element for normal queries, multiple for multi-queries.
 *
 * "office lobby, conference room, break room" → ["office lobby", "conference room", "break room"]
 * "spa lighting" → ["spa lighting"]
 */
export function splitMultiQuery(query: string): string[] {
  const trimmed = query.trim();

  // Split on comma or semicolon, filter out empty segments
  const parts = trimmed
    .split(/[,;]/)
    .map(p => p.trim())
    .filter(p => p.length >= 2);

  // Only treat as multi-query if we got 2+ meaningful parts
  if (parts.length >= 2) return parts;
  return [trimmed];
}

// ─── Query Cleaning ───────────────────────────────────────────────────────────

/**
 * Strip natural language question phrasing to extract the core topic.
 * "how bright should a spa be?" → "spa"
 */
/**
 * Fold typographic punctuation to ASCII before any pattern matching.
 *
 * Found in the production search log (2026-07-27): six searches for
 * "What’s new in the latest version of RP-8?" — pasted from a Word/PDF document,
 * so the apostrophe is U+2019 — were NOT recognized as version comparisons,
 * because every intent pattern spells the contraction with a straight quote.
 * The reviewer evaluating the feature was the most likely person to paste rather
 * than type, so the one query shape that mattered most was the one that failed.
 *
 * Smart dashes matter just as much: a pasted "RP‑8" (U+2011) or "RP–8" (en dash)
 * defeats the standard-id patterns that scope a comparison to its family.
 */
export function normalizeTypography(query: string): string {
  return String(query || '')
    .replace(/[‘’‚‛′]/g, "'")   // ‘ ’ ‚ ‛ ′
    .replace(/[“”„‟″]/g, '"')   // “ ” „ ‟ ″
    .replace(/[‐‑‒–—―−]/g, '-') // ‐ ‑ ‒ – — ― −
    .replace(/ /g, ' ');                            // non-breaking space
}

/**
 * Drop a pasted prompt LABEL from the front of a query (client DO41).
 *
 * The feedback documents print each example as "Sample Search: What's new in the
 * latest version of rp-8?", and testers paste the whole line. The label is not
 * part of the question: it drags the embedding toward documentation about
 * searching, and — worse — the words in front of "what's new" weaken the
 * version-comparison patterns. Stripping it here means the label can never
 * change the answer, whichever surface the query arrives from.
 *
 * Deliberately requires the colon. A bare leading "search" is a legitimate topic
 * word ("search and rescue lighting"); "Search:" is never anything but a label.
 */
const PASTED_LABEL_RE =
  /^\s*(?:sample|example|demo|suggested)?\s*(?:search(?:es)?|quer(?:y|ies)|question|prompt|goal)\s*:\s*/i;

export function stripQueryLabel(query: string): string {
  const q = normalizeTypography(query);
  const stripped = q.replace(PASTED_LABEL_RE, '');
  // Never strip the query down to nothing — a search for the literal word
  // "Search:" is odd but must not become an empty request.
  return stripped.trim() ? stripped : q;
}

export function cleanQuery(query: string): string {
  // A quotation mark opening or closing the whole query is a paste artefact —
  // the search that produced the "insects" answer was logged as
  // `"Is the bug rating still applicable` (11/19/26) — and it kept every
  // question pattern below, all anchored on the first word, from matching.
  const labelled = stripQueryLabel(query).trim();
  const original = labelled.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim() || labelled;
  let q = original;

  for (const pattern of QUESTION_PATTERNS) {
    q = q.replace(pattern, '');
    if (q !== original) break; // stop after first match
  }

  for (const pattern of TRAILING_NOISE) {
    q = q.replace(pattern, '');
  }

  // Strip leading articles left over
  q = q.replace(/^(a|an|the)\s+/i, '').trim();

  return q || original; // fallback to original if over-stripped
}

// ─── Query Expansion ──────────────────────────────────────────────────────────

/**
 * Photometric and colorimetric SYMBOLS, as a reader types them without the
 * subscript (client 9/30/26 DO#9: "Train Lens to treat 'subscript' the same as
 * normal character in a search prompt … Assume the intent to be the version
 * more prevalent in IES Standards … Searching for 'Rf' … should display the
 * 'Fidelity Index' definition card, followed by results in TM-30 … Instead, it
 * sometimes assumes 'radio frequency'").
 *
 * Each pattern is CASE-SENSITIVE and whole-token, and accepts the forms a
 * keyboard produces for a subscript: "Rf", "R_f", "R f" is NOT accepted (two
 * words), "Rf,hj"/"Rf hj" are. The meaning is the one IES standards use; the
 * AI Guide's system prompt carries the same glossary.
 */
export const SYMBOL_GLOSSARY: Array<{ re: RegExp; symbol: string; meaning: string; expand: string }> = [
  { re: /(?<![A-Za-z])R_?f(?![A-Za-z])/, symbol: 'Rf', meaning: 'Fidelity Index (TM-30)', expand: 'fidelity index color fidelity color rendition TM-30' },
  { re: /(?<![A-Za-z])R_?g(?![A-Za-z])/, symbol: 'Rg', meaning: 'Gamut Index (TM-30)', expand: 'gamut index color gamut color rendition TM-30' },
  { re: /(?<![A-Za-z])R_?cs(?![A-Za-z])/, symbol: 'Rcs', meaning: 'Local Chroma Shift (TM-30)', expand: 'local chroma shift color rendition TM-30' },
  { re: /(?<![A-Za-z])R_?hs(?![A-Za-z])/, symbol: 'Rhs', meaning: 'Local Hue Shift (TM-30)', expand: 'local hue shift color rendition TM-30' },
  { re: /(?<![A-Za-z])R_?a(?![A-Za-z])/, symbol: 'Ra', meaning: 'CIE General Colour Rendering Index', expand: 'color rendering index CRI general' },
  { re: /(?<![A-Za-z])D_?uv(?![A-Za-z])/, symbol: 'Duv', meaning: 'distance from the Planckian locus', expand: 'Duv chromaticity distance planckian locus correlated color temperature' },
  { re: /(?<![A-Za-z])E_?v(?![A-Za-z])/, symbol: 'Ev', meaning: 'vertical illuminance', expand: 'vertical illuminance' },
  { re: /(?<![A-Za-z])E_?h(?![A-Za-z])/, symbol: 'Eh', meaning: 'horizontal illuminance', expand: 'horizontal illuminance' },
  { re: /(?<![A-Za-z])E_?sc(?![A-Za-z])/, symbol: 'Esc', meaning: 'semicylindrical illuminance', expand: 'semicylindrical illuminance' },
  { re: /(?<![A-Za-z])L_?v(?![A-Za-z])/, symbol: 'Lv', meaning: 'luminance', expand: 'luminance' },
  { re: /(?<![A-Za-z])T_?cp(?![A-Za-z])/, symbol: 'Tcp', meaning: 'correlated color temperature', expand: 'correlated color temperature CCT' },
];

/**
 * ACRONYMS that are also everyday words (Dan, Teams 11/19/26 #1).
 *
 * "Is the bug rating still applicable" was answered: "the bug rating is a
 * measure of the attractiveness of a luminaire to insects". Typed in lower
 * case, "bug" embeds next to insects — the search retrieved a passage on
 * "Insect Attractant Lamps" — and nothing told the model otherwise. BUG is
 * Backlight, Uplight, Glare: the outdoor luminaire rating system of ANSI/IES
 * TM-15, and "incredibly sensitive at the moment, 'politically'".
 *
 * Each entry does two things when its test matches: it EXPANDS the query, so
 * retrieval looks where the acronym lives, and it hands the AI Guide a FACT
 * saying what the letters stand for, so the model is never left to guess a
 * meaning from the everyday word. The test accepts the acronym as printed
 * (case-sensitive) or the everyday spelling beside a word that settles it
 * ("bug rating") — "lighting that attracts fewer bugs" stays an insect
 * question.
 */
export const ACRONYM_GLOSSARY: Array<{ acronym: string; applies: (query: string) => boolean; expand: string; fact: string }> = [
  {
    acronym: 'BUG',
    applies: (q) =>
      /(?<![A-Za-z])BUG(?![A-Za-z])/.test(q)
      || /\bb\.u\.g\b/i.test(q)
      || /\bbug[\s-]+(?:rat(?:ing|ings|ed)|classifications?|values?|system|limits?|requirements?)\b/i.test(q)
      || (/\bbugs?\b/i.test(q) && /\b(?:backlight|uplight|tm-?15|luminaire\s+classification|zonal\s+lumens?)\b/i.test(q)),
    expand: 'BUG rating backlight uplight glare outdoor luminaire classification system zonal lumen TM-15',
    fact: 'In IES standards "BUG" is an ACRONYM: Backlight, Uplight and Glare. A BUG rating describes the optical '
      + 'performance and stray light of an outdoor luminaire, and belongs to the luminaire classification system of '
      + 'ANSI/IES TM-15. It has nothing to do with insects. Never explain a BUG rating in any other terms, and never '
      + 'say what it "measures" beyond what the results or an IES Statement below say.',
  },
];

/** The glossary entries a query calls for. */
export function acronymMatches(query: string): typeof ACRONYM_GLOSSARY {
  const q = normalizeTypography(String(query || ''));
  return ACRONYM_GLOSSARY.filter(entry => entry.applies(q));
}

/** What the AI Guide is told about the acronyms in a query (catalogue facts). */
export function acronymFacts(query: string): string[] {
  return acronymMatches(query).map(entry => entry.fact);
}

/** The expansion words for every symbol the (cased) query contains. */
export function symbolExpansions(query: string): string[] {
  const out: string[] = [];
  for (const g of SYMBOL_GLOSSARY) {
    if (g.re.test(String(query || ''))) out.push(...g.expand.split(/\s+/));
  }
  return out;
}

/**
 * Expand a cleaned query with IES-specific synonyms.
 * Returns the expanded string for embedding.
 *
 * The original query terms always come first so their signal dominates.
 * Synonym terms are appended to widen the semantic neighbourhood.
 */
export function expandQuery(query: string): string {
  const cleaned = cleanQuery(query);
  const lower = cleaned.toLowerCase();

  const expansions = new Set<string>();

  // Symbols that lost their subscript in the search box (client 9/30/26 DO#9).
  // Matched on the CASED text: "Ev" is vertical illuminance, "EV" is an
  // electric vehicle; "Rf" is the TM-30 Fidelity Index, not radio frequency.
  for (const word of symbolExpansions(cleaned)) expansions.add(word.toLowerCase());
  // Acronyms that are also everyday words — "bug rating" (11/19/26 #1).
  for (const entry of acronymMatches(cleaned)) {
    for (const word of entry.expand.split(/\s+/)) expansions.add(word.toLowerCase());
  }

  for (const [term, synonymText] of Object.entries(SYNONYMS)) {
    // Match on whole-word boundary to avoid "spa" matching "space"
    const wordBoundaryRe = new RegExp(`(?:^|\\s)${escapeRegex(term)}(?:\\s|$)`, 'i');
    if (wordBoundaryRe.test(lower)) {
      for (const word of synonymText.split(/\s+/)) {
        expansions.add(word.toLowerCase());
      }
    }
  }

  if (expansions.size === 0) return cleaned;

  // Remove expansion terms that already appear in the query
  const queryWords = new Set(lower.split(/\s+/));
  const newTerms = [...expansions].filter(t => !queryWords.has(t));

  if (newTerms.length === 0) return cleaned;
  return `${cleaned} ${newTerms.join(' ')}`;
}

/**
 * Full pipeline: clean + expand.
 * Use this before embedding a user query.
 */
export function prepareQueryForEmbedding(query: string): string {
  return expandQuery(cleanQuery(query));
}

// ─── Version-Comparison Intent Detection ──────────────────────────────────────

const VERSION_COMPARE_PATTERNS = [
  /\bwhat(?:'s|\s+is|\s+has)?\s+new\b/i,
  /\bwhat\s+(?:has\s+)?changed\b/i,
  /\bwhat(?:'s|\s+is)?\s+different\b/i,
  /\bdifference[s]?\s+between\b/i,
  /\bcompared?\s+(?:to|with|against)\b/i,
  /\b(?:added|revised|removed)\s+in\b/i,
  /\bversion\s+comparison\b/i,
  /\bupdated?\s+(?:from|since)\b/i,
];

/**
 * Detect if a user query is asking for a "what's new" / version comparison.
 * The search layer can use this to:
 *  - allow indexing of deprecated standards into the result set
 *  - present ADDED/REVISED automatically and gate REMOVED behind opt-in
 *
 * @returns {boolean}
 */
export function isVersionComparisonQuery(query: string): boolean {
  if (!query) return false;
  // Normalize first: a pasted "What’s new …" must behave like a typed one.
  return VERSION_COMPARE_PATTERNS.some(re => re.test(normalizeTypography(query)));
}

// ─── Reference-Seeking Intent Detection ───────────────────────────────────────

// Deliberately narrow: a match REPLACES the user's default content-type
// selection with references-only, so bare prepositional uses of "reference"
// ("reference conditions", "the reference standard for X") must not trigger.
// Each pattern requires either explicit list phrasing, an action verb, or a
// bibliography-specific noun.
const REFERENCE_QUERY_PATTERNS = [
  /\blist\s+of\s+(?:ies\s+)?references?\b/i,
  /\b(?:show|list|provide|give|find|what)\b[^.?!]{0,60}?\breferences\b/i,
  /\breferenced\s+(?:documents?|standards?|publications?|research)\b/i,
  /\bbibliograph(?:y|ies)\b/i,
  /\bcited\s+(?:documents?|works?|research|studies)\b/i,
  /\bworks?\s+cited\b/i,
];

/**
 * Detect a reference-seeking query ("list of IES references to circadian
 * science research"). The search layer scopes these to chunks ingested from
 * the References/Bibliography sections of the standards (chunk_type
 * 'reference') so the user gets the actual reference entries, not body prose
 * that happens to mention the topic.
 *
 * @returns {boolean}
 */
export function isReferenceQuery(query: string): boolean {
  if (!query) return false;
  return REFERENCE_QUERY_PATTERNS.some(re => re.test(normalizeTypography(query)));
}

// ─── Definition-Seeking Intent Detection (client DO33) ────────────────────────

// As narrow as the reference patterns, and for the same reason: a match REPLACES
// the default tables+body selection with definitions-only. "definition" used
// descriptively ("high-definition display", "the definition of the task area in
// §5") must not trigger — every pattern requires either an explicit lookup verb
// or the "definition/meaning OF <term>" construction.
const DEFINITION_QUERY_PATTERNS = [
  /\bdefine\s+\S/i,
  /\b(?:definitions?|meaning)\s+(?:of|for)\b/i,
  /\bwhat\s+(?:does|do)\b[^.?!]{0,60}?\bmean\b/i,
  /\bwhat\s+is\s+(?:the\s+)?(?:term|definition)\b/i,
  /\b(?:LS-?1|nomenclature)\b[^.?!]{0,30}?\b(?:definitions?|terms?|terminology)\b/i,
  /\b(?:defined|definition)\s+in\s+(?:ANSI\/IES\s+)?LS-?1\b/i,
  /\bglossary\b/i,
];

/**
 * Detect a terminology lookup ("define mesopic adaptation", "what does veiling
 * reflection mean"). The search layer scopes these to the ANSI/IES LS-1
 * definitions index (chunk_type 'definition') so the user gets the authoritative
 * definition rather than body prose that happens to use the word.
 */
export function isDefinitionQuery(query: string): boolean {
  if (!query) return false;
  return DEFINITION_QUERY_PATTERNS.some(re => re.test(normalizeTypography(query)));
}

// ─── Concept-question detection (client, 2026-10-14) ──────────────────────────

// Broader than isDefinitionQuery on purpose: this one only WEIGHTS the order
// toward the terminology / measurement / vision-science committees, it never
// replaces the content-kind selection. "What is luminance?" and "difference
// between luminance and illuminance" are concept questions; "what is the
// recommended illuminance for a parking lot" is not — an application named
// after a preposition makes it an application question.
const CONCEPT_QUERY_PATTERNS = [
  /\bdifferen(?:ce|t)\s+between\b/i,
  /\bhow\s+(?:do|does|is|are)\b[^.?!]{0,80}?\b(?:differ|different|related|relate)\b/i,
  /\b(?:vs\.?|versus)\b/i,
  /\bexplain\b/i,
  /^\s*what\s+(?:is|are)\s+(?:an?\s+|the\s+)?(?:(?!for\b|in\b|on\b|at\b|of\s+an?\b|recommended\b|required\b|minimum\b|maximum\b|best\b)[\w-]+\s*){1,4}\??\s*$/i,
];

/**
 * A question about what a term, quantity or concept means, or how two differ.
 * Used to weight curation toward the committees whose scope covers it.
 */
export function isConceptQuery(query: string): boolean {
  if (!query) return false;
  const q = normalizeTypography(query);
  return isDefinitionQuery(q) || CONCEPT_QUERY_PATTERNS.some(re => re.test(q));
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
