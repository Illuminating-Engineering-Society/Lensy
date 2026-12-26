import { describe, it, expect, vi } from 'vitest';
import { makePartnerTestDb } from './partner-test-db';
import { excludedStandards, resolveLicensedStandards } from './partner-store';
import {
  getOutline, getStandard, listCollections, listStandards, lookupDefinitions, partnerSearchEnv,
  searchIlluminance, searchPassages,
} from './partner-retrieval';

const LIB = 'https://view.protectedpdf.com/';
const std = (id, over = {}) => ({
  id, title: `Practice for ${id}`, full_designation: `ANSI/IES ${id}`, status: 'Active',
  collection: 'Applications', vitrium_web_url: `${LIB}${id.replace(/\W/g, '')}`, ...over,
});
const STANDARDS = [
  std('RP-10-20'), std('RP-8-25+E2', { collection: 'Roadway' }),
  std('LS-1', { full_designation: 'ANSI/IES LS-1-25', collection: 'Practice · Lighting Science Collection' }),
  std('RP-8-22', { status: 'Deprecated', superseded_by: 'RP-8-25+E2' }),
  std('LM-100-24', { title: '100% Output_Test', collection: null }),
  std('ODD-1', { status: null }),
];
const DEFINITIONS = [
  { slug: 'color', term: 'color', clause: '4.1', text: 'The characteristic of light…', source_url: 'https://ies.org/definitions/color/' },
  { slug: 'color-rendering', term: 'color rendering', text: 'Effect of a source…' },
  { slug: 'colorimetry', term: 'Colorimetry', text: 'Measurement of color.' },
  { slug: 'glare', term: 'glare', text: 'The sensation…' },
];

/** Reading the deprecated index at all fails the test that does it. */
function makeEnv(vars = {}) {
  const env = { DB: makePartnerTestDb({ standards: STANDARDS, definitions: DEFINITIONS }), SESSIONS: null, AI: null, VECTORIZE: null, ...vars };
  Object.defineProperty(env, 'VECTORIZE_DEPRECATED', {
    enumerable: true, get() { throw new Error('the deprecated index was touched'); },
  });
  return env;
}

async function context(env, over = {}) {
  const partner = {
    id: 'ptn_a', idSalt: 'ab'.repeat(32), scopes: ['illuminance', 'passages'], snippetChars: 60,
    standardsAllowlist: null, collections: null, ...over,
  };
  return { partner, key: {}, licensed: await resolveLicensedStandards(env, partner), excluded: excludedStandards(env) };
}

let n = 0;
const row = (over = {}, { score = 0.8, ...top } = {}) => ({
  resultType: 'application', relevanceScore: score, excerpt: null, citationPage: 4, relatedApplications: [],
  application: {
    code: `C_${++n}`, category: 'Offices', sub1: `Row ${n}`, sub2: null, sub3: null, fullName: `Offices → Row ${n}`,
    standard: 'RP-10-20', standardFull: 'ANSI/IES RP-10-20', tableRef: 'Table A-1', rowRef: null,
    areaOrTask: 'Area', indoorOutdoor: 'Indoor', horizontal: { category: 'M', lux: 100, fc: 10, avgMaxMin: null, uniformity: null, notes: null },
    vertical: null, task: null, tm24Eligible: false, outdoor: null, footnotes: null, footnoteMarks: null, generalNotes: null, appNotes: null, ...over,
  },
  ...top,
});
const passage = (text, { standard = 'RP-10-20', score = 0.7, ...excerpt } = {}) => ({
  resultType: 'excerpt', relevanceScore: score, relatedApplications: [],
  application: { code: `${standard}-chunk-${++n}`, fullName: standard, standard },
  excerpt: { text, pageNumber: 3, section: null, chunkType: 'text', ...excerpt },
});
const stub = (results) => ({ runSingleSearch: vi.fn(async () => ({ results })) });
const illum = (over = {}) => ({ query: 'office', filters: {}, units: 'both', limit: 5, ...over });
const levels = (set) => set.records.map(r => r.dto.application.path[1]);

describe('partnerSearchEnv', () => {
  it('has no deprecated index, not even as undefined, and never reads it', () => {
    const safe = partnerSearchEnv(makeEnv({ SECRET: 'x' }));
    expect('VECTORIZE_DEPRECATED' in safe).toBe(false);
    expect(Object.keys(safe).sort()).toEqual(['AI', 'DB', 'SESSIONS', 'VECTORIZE']);
  });

  it('runs the real search on comparison phrasing without the deprecated index', async () => {
    const text = 'Roadway lighting supports the visual task of the driver and of pedestrians crossing at night.';
    const match = (id, meta, score = 0.8) => ({ id, score, metadata: { standard_id: null, page_number: 7, section: null, ...meta } });
    const matches = [
      match('RP825E2_0001', { chunk_type: 'application', application_code: 'RP825E2_0001', standard_code: 'RP-8-25+E2' }),
      match('RP-8-25+E2-chunk-1', { chunk_type: 'text', page_number: 8, standard_id: 'RP-8-25+E2', standard_code: 'RP-8-25+E2', excerpt_text: text }),
      match('RP-8-22-chunk-1', { chunk_type: 'text', standard_id: 'RP-8-22', standard_code: 'RP-8-22', excerpt_text: `Old. ${text}` }, 0.95),
    ];
    const query = vi.fn(async () => ({ matches: matches.map(m => ({ ...m, metadata: { ...m.metadata } })) }));
    const env = makeEnv({
      VECTORIZE: { query }, AI: { run: async () => ({ data: [[0.1]] }) },
      SESSIONS: { get: async () => null, put: async () => {} },
    });
    env.DB.insert('applications', { code: 'RP825E2_0001', App: 'Streets', App_s1: 'Major', Standard: 'RP-8-25+E2', Table_Ref: 'Table 11-1', Page_Number: 7, Hor_Lux: 9, Hor_Fc: 0.9 });
    const ctx = await context(env);
    const asked = 'what changed in RP-8 vs the previous edition';

    const passages = await searchPassages(env, ctx, { query: asked, filters: {}, limit: 5 });
    expect(passages.records.map(r => r.candidate.standardId)).toEqual(['RP-8-25+E2']);
    const rows = await searchIlluminance(env, ctx, illum({ query: asked }));
    expect(rows.records.map(r => r.dto.horizontal.lux)).toEqual([9]);
    expect(query).toHaveBeenCalled();
  });
});

describe('searchIlluminance', () => {
  it('asks for tables only, with allowlisted filters, on the safe env', async () => {
    const env = makeEnv();
    const deps = stub([]);
    await searchIlluminance(env, await context(env), illum({
      query: 'Search: office', filters: { indoorOutdoor: 'Indoor', standardId: 'RP-10-20', application_codes: ['C_1'], indoor_outdoor: 'x' },
    }), deps);
    const [query, filters, limit, safe, types] = deps.runSingleSearch.mock.calls[0];
    expect(query).toBe('office');
    expect(filters).toEqual({ indoor_outdoor: 'Indoor', standard: 'RP-10-20' });
    expect(limit).toBeGreaterThan(5);
    expect('VECTORIZE_DEPRECATED' in safe).toBe(false);
    expect([...types]).toEqual(['tables']);
  });

  it('keeps the best rows, not the first of a printed block', async () => {
    const env = makeEnv();
    const results = [row({ sub1: 'a' }, { score: 0.6 }), row({ sub1: 'b' }, { score: 0.61 }), row({ sub1: 'c' }, { score: 0.9 })];
    const set = await searchIlluminance(env, await context(env), illum({ limit: 2 }), stub(results));
    expect(levels(set)).toEqual(['c', 'b']);
    expect(set.records.map(r => r.dto.rank)).toEqual([1, 2]);
    expect(set.records[0].dto.record_id).toBe(set.records[0].candidate.recordId);
    expect(set.records[0].candidate).toMatchObject({ kind: 'illuminance', standardId: 'RP-10-20', units: 1 });
  });

  it('drops weak rows, other card types and rows without a value', async () => {
    const env = makeEnv();
    const results = [
      row({ sub1: 'weak' }, { score: 0.54 }), row({ sub1: 'empty', horizontal: null }),
      row({ sub1: 'prose' }, { resultType: 'excerpt' }), row({ sub1: 'old' }, { isDeprecated: true }), row({ sub1: 'edge' }, { score: 0.55 }),
    ];
    expect(levels(await searchIlluminance(env, await context(env), illum(), stub(results)))).toEqual(['edge']);
  });

  it.each([['0.9', 0], ['0.1', 1], ['', 0], ['nonsense', 0], ['7', 0]])('reads the floor "%s"', async (floor, count) => {
    const env = makeEnv({ PARTNER_FLOOR_ILLUMINANCE: floor });
    const set = await searchIlluminance(env, await context(env), illum(), stub([row({}, { score: 0.3 })]));
    expect(set.records).toHaveLength(count);
  });

  it('returns only standards that are known, current, licensed and not excluded', async () => {
    const results = () => ['RP-10-20', 'RP-8-25+E2', 'RP-8-22', 'ODD-1', 'GHOST-1', null].map(standard => row({ standard }));
    const ids = (set) => set.records.map(r => r.candidate.standardId);
    const open = makeEnv();
    expect(ids(await searchIlluminance(open, await context(open), illum(), stub(results())))).toEqual(['RP-10-20', 'RP-8-25+E2']);
    expect(ids(await searchIlluminance(open, await context(open, { collections: ['Roadway'] }), illum(), stub(results())))).toEqual(['RP-8-25+E2']);
    const excluding = makeEnv({ PARTNER_API_EXCLUDED_STANDARDS: 'rp-10-20' });
    expect(ids(await searchIlluminance(excluding, await context(excluding), illum(), stub(results())))).toEqual(['RP-8-25+E2']);
  });

  it('returns the same content once, and charges a merged pair as two', async () => {
    const env = makeEnv();
    const pair = { limitRange: { lowerCode: 'x', upperCode: 'y', qualifier: 'avg.' } };
    const set = await searchIlluminance(env, await context(env), illum(), stub([row({ sub1: 'a' }), row({ sub1: 'a' }), row({ sub1: 'b', ...pair })]));
    expect(levels(set)).toEqual(['a', 'b']);
    expect(set.records.map(r => r.candidate.units)).toEqual([1, 2]);
  });

  it('finds a lighting zone however it is printed, and none for an unreadable one', async () => {
    const env = makeEnv();
    const ctx = await context(env);
    const zone = (lightingZone) => ({ outdoor: { lightingZone } });
    const results = [row({ sub1: 'a', ...zone('Lz3 (and Lz4 curfew)') }), row({ sub1: 'b', ...zone('LZ4') }), row({ sub1: 'c' })];
    expect(levels(await searchIlluminance(env, ctx, illum({ filters: { lightingZone: 'LZ3' } }), stub(results)))).toEqual(['a']);
    expect(levels(await searchIlluminance(env, ctx, illum({ filters: { lightingZone: 'bright' } }), stub(results)))).toEqual([]);
  });

  it('refuses a named standard with the reason, before searching', async () => {
    const env = makeEnv();
    const ctx = await context(env, { standardsAllowlist: ['RP-10-20'] });
    const deps = stub([]);
    const ask = (standardId) => searchIlluminance(env, ctx, illum({ filters: { standardId } }), deps);
    expect(await ask('RP-8-25+E2')).toEqual({ ok: false, code: 'standard_not_licensed' });
    expect(await ask('RP-8-22')).toEqual({ ok: false, code: 'standard_superseded', supersededBy: 'RP-8-25+E2' });
    expect(await ask('NOPE-1')).toEqual({ ok: false, code: 'not_found' });
    expect(deps.runSingleSearch).not.toHaveBeenCalled();
  });

  it('narrows the vector query to a restricted licence, and only then', async () => {
    const query = vi.fn(async () => ({ matches: ['hit'] }));
    const env = makeEnv({ VECTORIZE: { query } });
    let index;
    const deps = { runSingleSearch: async (_q, _f, _l, safe) => { index = safe.VECTORIZE; return { results: [] }; } };

    await searchIlluminance(env, await context(env), illum(), deps);
    expect(index).toBe(env.VECTORIZE);

    await searchIlluminance(env, await context(env, { collections: ['Roadway'] }), illum(), deps);
    await index.query([1], { topK: 50, filter: { chunk_type: 'text' } });
    expect(query).toHaveBeenLastCalledWith([1], { topK: 50, filter: { chunk_type: 'text', standard_code: { $in: ['RP-8-25+E2'] } } });
    await index.query([1], { filter: { standard_code: 'RP-8-25+E2' } });
    expect(query).toHaveBeenLastCalledWith([1], { filter: { standard_code: 'RP-8-25+E2' } });
    query.mockClear();
    expect((await index.query([1], { filter: { standard_code: 'RP-10-20' } })).matches).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });

  it('does not search for a licence that covers nothing', async () => {
    const env = makeEnv();
    const deps = stub([row()]);
    expect(await searchIlluminance(env, await context(env, { standardsAllowlist: [] }), illum(), deps)).toEqual({ ok: true, records: [] });
    expect(deps.runSingleSearch).not.toHaveBeenCalled();
  });

  it('throws when D1 fails instead of returning unchecked rows', async () => {
    const env = makeEnv();
    const ctx = await context(env);
    env.DB.failWith('down');
    await expect(searchIlluminance(env, ctx, illum(), stub([row()]))).rejects.toThrow();
  });
});

describe('a word no LIKE pattern can hold', () => {
  it.each(['x'.repeat(60), 'é'.repeat(40), '\u{1F4A1}'.repeat(30)])('is cut before the table search (%#)', async (word) => {
    const env = makeEnv();
    const deps = stub([]);
    await searchIlluminance(env, await context(env), illum({ query: `office ${word} desk` }), deps);
    const [first, cut, last] = deps.runSingleSearch.mock.calls[0][0].split(' ');
    expect([first, last]).toEqual(['office', 'desk']);
    const bytes = Buffer.byteLength(cut);
    expect(bytes).toBeGreaterThan(40);
    expect(bytes).toBeLessThanOrEqual(48); // D1 allows 50 with the two "%"
    expect(word.startsWith(cut)).toBe(true);
  });
});

describe('searchPassages', () => {
  const PROSE = 'Glare is reduced when the luminance of the source is kept low relative to its surroundings.';
  const ask = async (env, results, partner = {}, over = {}) =>
    searchPassages(env, await context(env, partner), { query: 'glare', filters: {}, limit: 5, ...over }, stub(results));

  it('returns the opening of body prose, whatever the query', async () => {
    const env = makeEnv();
    const first = await ask(env, [passage(PROSE)]);
    expect(first.records[0].dto).toMatchObject({ rank: 1, text: 'Glare is reduced when the luminance of the source is kept', truncated: true });
    expect((await ask(env, [passage(PROSE)], {}, { query: 'surroundings' })).records[0].dto.text).toBe(first.records[0].dto.text);
    // A longer snippet is the same record: no second charge.
    expect((await ask(env, [passage(PROSE)], { snippetChars: 400 })).records[0].candidate).toMatchObject({
      recordKey: first.records[0].candidate.recordKey, units: 1, kind: 'passage',
    });
  });

  it('drops everything that is not body prose, weak matches and repeats', async () => {
    const env = makeEnv();
    const set = await ask(env, [
      ...['table', 'general_notes', 'application', 'reference', 'definition'].map(chunkType => passage(`${chunkType} ${PROSE}`, { chunkType })),
      passage('ERRATA to this document'), passage('Process for Change to an ANSI/IES Standard'),
      passage('', { formulaOmitted: true }), passage(`weak ${PROSE}`, { score: 0.44 }),
      passage(PROSE), passage(`${PROSE} `), passage(`old ${PROSE}`, { standard: 'RP-8-22' }),
      { ...passage(`ref ${PROSE}`), resultType: 'reference' },
    ]);
    expect(set.records).toHaveLength(1);
  });

  it.each(['300 lux', '300-lux', '30 fc', '1,000 lx', '30 footcandles', '30 foot-candles', '5 foot candle'])(
    'withholds "%s" from a partner without the illuminance scope', async (value) => {
      const env = makeEnv();
      // Past the 60-character cut: judged on the whole passage.
      const results = () => [passage(`${PROSE} Provide ${value} there.`)];
      expect((await ask(env, results(), { scopes: ['passages'] })).records).toHaveLength(0);
      expect((await ask(env, results())).records).toHaveLength(1);
    });

  // As ingested: criteria tables the chunker filed under 'text'.
  const TABLES = [
    '[Section Annex A] Sorting A M P 300 lx @ 0.76 m 30 fc @ 2.5 ft Avg 3:1 Avg:Min L 75 lx @ 1.22 m 7.5 fc @ 4 ft Avg '
      + 'Conferencing Meeting Discourse A P 300 lx @ 0.76 m 30 fc @ 2.5 ft Avg',
    'Broomball IV N 200 lx @ 0.0 m 20 fc @ 0.0 ft Miniature Golf 100 lx@ 0.0 m Horseshoes III 100 lx @ 0.0 m',
  ];
  it.each(TABLES)('never serves a criteria table as prose, whatever the scopes (%#)', async (text) => {
    const env = makeEnv();
    // The next match takes the place, rather than the answer coming up short.
    const set = await ask(env, [passage(text, { score: 0.9 }), passage(PROSE)], {}, { limit: 1 });
    expect(set.records.map(r => r.dto.text)).toEqual(['Glare is reduced when the luminance of the source is kept']);
  });

  it('never serves text from a page that holds table rows', async () => {
    const env = makeEnv();
    const at = (Page_Number, Active = 1, Standard = 'RP-10-20') =>
      env.DB.insert('applications', { code: `P_${++n}`, App: 'Offices', Standard, Page_Number, Active });
    at(3); at(5, 0); at(6, 1, 'RP-8-25+E2');
    const pages = async () => (await ask(env, [3, 5, 6].map(pageNumber => passage(`${pageNumber} ${PROSE}`, { pageNumber }))))
      .records.map(r => r.dto.source.page);
    expect(await pages()).toEqual([5, 6]);
    env.DB.rows('DROP TABLE applications');
    await expect(pages()).rejects.toThrow();
  });

  it('allows one such value in a sentence, for a partner with the illuminance scope', async () => {
    expect((await ask(makeEnv(), [passage(`${PROSE} Provide 300 lx @ 0.76 m.`)])).records).toHaveLength(1);
  });

  it.each([
    'Table 16-5. Recommended Illuminance and Uniformity for Accident Investigation Sites Location Avg. Illuminance, lux (fc) '
      + 'Uniformity Horizontal, ground plane 16 (1.5) 1.5 – 2.0 Vertical, facing shoulder 5 (0.5) 1.5',
    'Freeway, 4.0 (0.4) 6.0 (0.6) 5.0 (0.5)', 'Expressway 6.0 (0.6) 9.0 (0.8)',
    'The average is 16 (1.5) where illuminance matters.', 'Provide 300 (30) lux (fc) on the desk.',
  ])('withholds values whose unit is in the heading, without the scope: %s', async (text) => {
    const env = makeEnv();
    expect((await ask(env, [passage(text)], { scopes: ['passages'] })).records).toHaveLength(0);
    expect((await ask(env, [passage(text)])).records).toHaveLength(1);
  });

  it.each([
    'Boyce P. Illuminance and task. Lighting Res Technol. 1996;25(3):11-20.', 'Rea M. Illuminance. J Illum Eng Soc. 1986; 15 (2) and 16(1).',
    'Section 4 (see 5) covers illuminance.',
  ])('does not take a citation for a value: %s', async (text) => {
    expect((await ask(makeEnv(), [passage(text)], { scopes: ['passages'] })).records).toHaveLength(1);
  });

  it('asks for body text only, on the safe env narrowed to the licence', async () => {
    const query = vi.fn(async () => ({ matches: [] }));
    const env = makeEnv({ VECTORIZE: { query } });
    const deps = stub([]);
    const search = async (partner) => {
      await searchPassages(env, await context(env, partner), { query: 'Search: glare', filters: {}, limit: 5 }, deps);
      return deps.runSingleSearch.mock.lastCall;
    };
    const [text, filters, , open, types] = await search({});
    expect([text, filters, [...types]]).toEqual(['glare', {}, ['body']]);
    expect('VECTORIZE_DEPRECATED' in open).toBe(false);
    expect(open.VECTORIZE).toBe(env.VECTORIZE);

    const [, , , narrow] = await search({ collections: ['Roadway'] });
    expect('VECTORIZE_DEPRECATED' in narrow).toBe(false);
    await narrow.VECTORIZE.query([1], { topK: 5 });
    expect(query).toHaveBeenLastCalledWith([1], { topK: 5, filter: { standard_code: { $in: ['RP-8-25+E2'] } } });
  });

  it('names sections from the standard\'s own index', async () => {
    const env = makeEnv();
    env.DB.rows("UPDATE standards SET sections_json = ? WHERE id = 'RP-10-20'", JSON.stringify({ '3.0': 'Quality of Light', '3.2': 'Glare Control' }));
    const { records } = await ask(env, [passage(PROSE, { section: '3.2' }), passage(`x ${PROSE}`, { section: '1810' })]);
    expect(records[0].dto).toMatchObject({ section: '3.2', section_title: 'Glare Control', section_path: ['3 Quality of Light', '3.2 Glare Control'] });
    expect(records[1].dto).not.toHaveProperty('section');
  });

  it('refuses an unlicensed named standard', async () => {
    const env = makeEnv();
    expect(await ask(env, [], { collections: ['Roadway'] }, { filters: { standardId: 'RP-10-20' } }))
      .toEqual({ ok: false, code: 'standard_not_licensed' });
  });
});

describe('lookupDefinitions', () => {
  const terms = async (env, term, limit = 3) => (await lookupDefinitions(env, await context(env), { term, limit })).map(d => d.term);

  it('puts the exact term first, then prefixes, up to the limit', async () => {
    const env = makeEnv();
    expect(await terms(env, ' COLOR ')).toEqual(['color', 'Colorimetry', 'color rendering']);
    expect(await terms(env, 'color', 1)).toEqual(['color']);
    expect(await terms(env, 'olor')).toEqual([]);
  });

  it('treats wildcards as text and survives a long term', async () => {
    const env = makeEnv();
    expect(await terms(env, '%')).toEqual([]);
    expect(await terms(env, 'c_lor')).toEqual([]);
    expect(await terms(env, 'x'.repeat(200))).toEqual([]);
  });

  it('finds a term however its quotes, dashes and capitals are typed', async () => {
    const env = makeEnv();
    const printed = ['Abbe’s law', 'artificial sky “mirror box”', 'Talbot–Plateau law', 'Éclairage'];
    printed.forEach((term, i) => env.DB.insert('definitions', { slug: `t-${i}`, term, html: 'x', text: 'x' }));
    for (const asked of [...printed, 'Abbe\'s law', 'artificial sky "mirror box"', 'talbot-plateau LAW', 'éclairage']) {
      expect(await terms(env, asked), asked).toHaveLength(1);
    }
  });

  it('cites the LS-1 row although the glossary is filed as LS-1-25', async () => {
    const env = makeEnv();
    const [dto] = await lookupDefinitions(env, await context(env), { term: 'color', limit: 1 });
    expect(dto).toEqual({
      term: 'color', clause: '4.1', text: 'The characteristic of light…', source_url: 'https://ies.org/definitions/color/',
      citation: 'Illuminating Engineering Society. ANSI/IES LS-1-25 Practice for LS-1. New York: IES; 2025, https://ies.org/definitions/color/.',
    });
  });

  it.each(['LS-1', 'ls-1-25'])('honours the global exclusion of %s', async (id) => {
    expect(await terms(makeEnv({ PARTNER_API_EXCLUDED_STANDARDS: id }), 'color')).toEqual([]);
  });
});

describe('listStandards', () => {
  const ids = (page) => page.data.map(s => s.standard_id);

  it('lists current standards only, page by page', async () => {
    const env = makeEnv();
    const ctx = await context(env);
    const first = await listStandards(env, ctx, { limit: 3 });
    expect(ids(first)).toEqual(['LM-100-24', 'LS-1', 'RP-10-20']);
    expect(first.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(await listStandards(env, ctx, { limit: 3, cursor: first.nextCursor })).toMatchObject({ data: [{ standard_id: 'RP-8-25+E2' }], nextCursor: null });
    expect((await listStandards(env, ctx, { limit: 4 })).nextCursor).toBeNull();
  });

  it.each(['', 'x', '!!!', 'UlAtMTAtMjA', 'djE6', `${'A'.repeat(301)}`])('rejects the cursor "%s"', async (cursor) => {
    const env = makeEnv();
    expect(await listStandards(env, await context(env), { limit: 3, cursor })).toEqual({ ok: false, code: 'invalid_cursor' });
  });

  it('filters by collection name and by literal text', async () => {
    const env = makeEnv();
    const ctx = await context(env);
    const list = async (input) => ids(await listStandards(env, ctx, { limit: 50, ...input }));
    expect(await list({ collection: 'practice' })).toEqual(['LS-1']);
    expect(await list({ collection: 'Lighting Science Collection' })).toEqual(['LS-1']);
    expect(await list({ collection: 'Pract' })).toEqual([]);
    expect(await list({ q: 'rp-8' })).toEqual(['RP-8-25+E2']);
    expect(await list({ q: '%' })).toEqual(['LM-100-24']);
    expect(await list({ q: 't_t' })).toEqual(['LM-100-24']);
    expect(await list({ q: 'q'.repeat(100) })).toEqual([]);
  });

  it('finds a title however its dashes and capitals are typed', async () => {
    const env = makeEnv();
    env.DB.rows("UPDATE standards SET title = 'Lighting Science: Vision – Perception', full_designation = 'Étude LS-1' WHERE id = 'LS-1'");
    const ctx = await context(env);
    for (const q of ['vision - perception', 'Vision – Perception', 'étude', 'ÉTUDE']) {
      expect(ids(await listStandards(env, ctx, { limit: 50, q })), q).toEqual(['LS-1']);
    }
  });

  it('applies the licence before cutting the page', async () => {
    const env = makeEnv();
    const page = await listStandards(env, await context(env, { collections: ['Roadway'] }), { limit: 1 });
    expect([ids(page), page.nextCursor]).toEqual([['RP-8-25+E2'], null]);
  });

  it('reads named columns, never *', async () => {
    const env = makeEnv();
    const ctx = await context(env);
    await listStandards(env, ctx, { limit: 1 });
    await getStandard(env, ctx, 'RP-10-20');
    await getOutline(env, ctx, 'RP-10-20');
    for (const { sql } of env.DB.queries) expect(sql).not.toMatch(/SELECT \*|r2_key|vitrium_doc_id|statements_json|tables_json(?<!illuminance_tables_json)/);
  });
});

describe('one standard', () => {
  it('serves the detail and the outline', async () => {
    const env = makeEnv();
    env.DB.rows('UPDATE standards SET has_illuminance_tables = 1, illuminance_tables_json = ?, outline_json = ? WHERE id = ?',
      '[{"title":"Table 1","page":2}]', '[{"number":"1.0","title":"Scope","page":2}]', 'RP-8-25+E2');
    const ctx = await context(env);
    const url = 'https://lighting.ies.org/RP825E2#page=2';
    expect((await getStandard(env, ctx, 'RP-8-25+E2')).data).toMatchObject({
      designation: 'ANSI/IES RP-8-25+E2', illuminance_tables: [{ title: 'Table 1', page_label: '2', url }],
    });
    expect((await getOutline(env, ctx, 'RP-8-25+E2')).data).toMatchObject({
      standard: { standard_id: 'RP-8-25+E2' }, entries: [{ number: '1.0', title: 'Scope', page: 2, url }],
    });
  });

  it.each([getStandard, getOutline])('refuses with the reason (%#)', async (read) => {
    const env = makeEnv();
    const ctx = await context(env, { standardsAllowlist: ['RP-10-20'] });
    expect(await read(env, ctx, 'RP-8-22')).toEqual({ ok: false, code: 'standard_superseded', supersededBy: 'RP-8-25+E2' });
    expect(await read(env, ctx, 'LS-1')).toEqual({ ok: false, code: 'standard_not_licensed' });
    expect(await read(env, ctx, 'ODD-1')).toEqual({ ok: false, code: 'not_found' });
  });
});

describe('listCollections', () => {
  it('counts licensed current standards under every name they are filed under', async () => {
    const env = makeEnv();
    expect(await listCollections(env, await context(env))).toEqual([
      { name: 'Applications', standard_count: 1 }, { name: 'Lighting Science Collection', standard_count: 1 },
      { name: 'Practice', standard_count: 1 }, { name: 'Roadway', standard_count: 1 },
    ]);
    expect(await listCollections(env, await context(env, { collections: ['Roadway'] }))).toEqual([{ name: 'Roadway', standard_count: 1 }]);
  });
});
